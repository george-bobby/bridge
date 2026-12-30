import AppKit
import WebKit

// Where an artifact renders (Artifacts.swift): a web view that reaches its
// own file and four CDNs, nothing else. Each page loads through the
// `bridge-artifact` scheme, whose handler serves exactly one registered file
// (wrapped per format) under a CSP; a content-rule list blocks every loopback
// host and file: URL before a request leaves, so not even an <img> reaches
// Bridge's API; there is no script message handler, so nothing in the page
// reaches the app; and navigation never leaves the document (a clicked web
// link opens in the default browser, unless it points back at this machine).

enum Sandbox {
    static let scheme = "bridge-artifact"
    /// Code from these, read-only: charts and diagrams need libraries, and a
    /// script load can't send anything out (connect-src blocks fetch, XHR and
    /// WebSockets). Codex's Visualize allows the same four.
    static let cdns = "https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com https://esm.sh"
    static let csp = [
        "default-src 'none'",
        "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob: \(cdns)",
        "style-src 'unsafe-inline' \(cdns) https://fonts.googleapis.com",
        "img-src data: blob: \(cdns)",
        "font-src data: \(cdns) https://fonts.gstatic.com",
        "media-src data: blob:",
        "connect-src blob: data:",
        "worker-src blob:",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ].joined(separator: "; ")

    /// Every loopback spelling and file:, blocked for every resource type
    /// (the url-filter has no alternation: one rule each).
    static let rules: String = {
        let filters = ["^file:", "^[a-z]+://localhost", "^[a-z]+://[^/]*\\.localhost", "^[a-z]+://127\\.", "^[a-z]+://0\\.0\\.0\\.0", "^[a-z]+://0[:/]", "^[a-z]+://\\["]
        let list = filters.map { ["trigger": ["url-filter": $0], "action": ["type": "block"]] }
        return String(decoding: (try? JSONSerialization.data(withJSONObject: list)) ?? Data("[]".utf8), as: UTF8.self)
    }()

    /// A link an artifact offers that the default browser may open: a web
    /// link, never one aimed at this machine. The rule list blocks every
    /// loopback resource the page loads itself; a click must not get around
    /// it by handing Bridge's API, or a dev server, to a browser instead.
    static func opensOutside(_ u: URL) -> Bool {
        guard isWebLink(u) else { return false }
        let h = (u.host ?? "").lowercased()
        return !(h == "localhost" || h.hasSuffix(".localhost") || h.hasPrefix("127.") || h == "0.0.0.0" || h == "0" || h == "::1" || h == "[::1]")
    }

    /// Artifacts' own website data: apart from browser tabs' cookies and
    /// storage, and persistent, so a CDN library is fetched once.
    @MainActor static let store = WKWebsiteDataStore(forIdentifier: UUID(uuidString: "5D6F2B8E-1C4A-4E7B-9A31-7C0E2F4B8D16")!)

    @MainActor private static var compiled: Task<WKContentRuleList?, Never>?
    /// The compiled rule list; pages load only once it's in place.
    @MainActor static func ready() async -> WKContentRuleList? {
        if compiled == nil {
            compiled = Task { try? await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "bridge-artifacts", encodedContentRuleList: rules) }
        }
        return await compiled?.value
    }

    @MainActor static func configuration(rules: WKContentRuleList?) -> WKWebViewConfiguration {
        let c = WKWebViewConfiguration()
        c.websiteDataStore = store
        c.setURLSchemeHandler(ArtifactScheme.shared, forURLScheme: scheme)
        if let rules { c.userContentController.add(rules) }
        c.preferences.javaScriptCanOpenWindowsAutomatically = false
        c.preferences.isElementFullscreenEnabled = false
        c.mediaTypesRequiringUserActionForPlayback = .all
        return c
    }
}

/// Serves `bridge-artifact://<host>/`: the one artifact registered for that
/// host, as its document. Any other path or host is a 404.
@MainActor
final class ArtifactScheme: NSObject, WKURLSchemeHandler {
    static let shared = ArtifactScheme()
    /// What each host shows: a file (the live one or a version's copy), rendered or as its source.
    var sources: [String: (artifact: Artifact, code: Bool)] = [:]

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, let host = url.host, let s = sources[host], url.path.isEmpty || url.path == "/",
              let doc = ArtifactDocument.build(s.artifact, code: s.code) else {
            let r = HTTPURLResponse(url: task.request.url ?? URL(string: "\(Sandbox.scheme)://none/")!, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/plain"])!
            task.didReceive(r)
            task.didReceive(Data())
            task.didFinish()
            return
        }
        let r = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": doc.mime, "Content-Security-Policy": Sandbox.csp, "Cache-Control": "no-store"])!
        task.didReceive(r)
        task.didReceive(doc.data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

// MARK: - Documents

/// An artifact's file as the page that shows it: HTML as written plus the CSP
/// and Bridge's colors; SVG and images centred on the chat's surface; PDFs as
/// they are; Mermaid and Markdown in a small page that renders them. Self-contained, so Share and Open in
/// Browser hand out the same page (`standalone`).
enum ArtifactDocument {
    /// Pinned, with their hashes: a changed file on the CDN doesn't run.
    static let mermaid = (src: "https://cdn.jsdelivr.net/npm/mermaid@12.4.1/dist/mermaid.min.js", sri: "sha384-z0cuOi4jvuyyFKlaE/uufTDT1IuX+FasUgwIYWcQpTQbzihEruzZs4waB7YMxREO")
    static let marked = (src: "https://cdn.jsdelivr.net/npm/marked@18.4.1/lib/marked.umd.js", sri: "sha384-SJ+I3dJg+sJEce9OVHQmvC9rdBsK1s2PWpTgyRszuNqNkiAqsN0HivO/4vjD7EE9")
    static let highlight = (src: "https://cdn.jsdelivr.net/gh/highlightjs/cdn-release@11.11.1/build/highlight.min.js", sri: "sha384-RH2xi4eIQ/gjtbs9fUXM68sLSi99C7ZWBRX1vDrVv6GQXRibxXLbwO2NGZB74MbU")

    /// The formats with a source to show (Code): the rest are images and PDFs.
    static let textual: Set<String> = ["html", "svg", "mermaid", "markdown"]

    static func build(_ a: Artifact, code: Bool = false) -> (data: Data, mime: String)? {
        guard let data = FileManager.default.contents(atPath: a.path) else { return nil }
        let text = String(decoding: data, as: UTF8.self)
        if code, textual.contains(a.format) { return (page(a.title, body: codeBody(text, format: a.format)), "text/html; charset=utf-8") }
        switch a.format {
        case "pdf": return (data, mime(a.path))
        case "svg", "image":
            let img = "<img class=\"media\" alt=\"\(escape(a.title))\" src=\"data:\(mime(a.path));base64,\(data.base64EncodedString())\">"
            return (page(a.title, body: "<main class=\"media\">\(img)</main>"), "text/html; charset=utf-8")
        case "html": return (Data(inject(text).utf8), "text/html; charset=utf-8")
        case "mermaid": return (page(a.title, body: mermaidBody(text)), "text/html; charset=utf-8")
        case "markdown": return (page(a.title, body: markdownBody(text)), "text/html; charset=utf-8")
        // A file Changes previews (Viewer.swift), not an artifact format.
        case "code": return (page(a.title, body: codeBody(text, format: a.format, language: language(a.path) ?? "plaintext")), "text/html; charset=utf-8")
        case "notebook": return (page(a.title, body: notebookBody(text)), "text/html; charset=utf-8")
        default: return nil
        }
    }

    /// What every page gets first: the CSP (also sent as a header), both
    /// color schemes and Bridge's colors as CSS variables.
    static var head: String {
        "<meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"\(Sandbox.csp)\"><meta name=\"color-scheme\" content=\"light dark\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><style id=\"bridge-theme\">\(palette)</style>"
    }

    /// Bridge's head right after the doctype (before it would switch the page
    /// to quirks mode); the page's own styles still win (`:where` is zero specificity).
    static func inject(_ html: String) -> String {
        if let r = html.range(of: #"^\s*<!doctype[^>]*>"#, options: [.regularExpression, .caseInsensitive]) {
            return String(html[r]) + head + String(html[r.upperBound...])
        }
        return head + html
    }

    /// `T`'s colors as CSS variables, light and dark (the web view follows the
    /// app's appearance through prefers-color-scheme).
    static let palette: String = {
        let names: [(String, NSColor)] = [("bg", NT.panel), ("surface", NT.raised), ("text", NT.text), ("text-2", NT.text2), ("text-3", NT.text3), ("line", NT.line),
                                          ("accent", NT.accent), ("link", NT.link), ("green", NT.green), ("yellow", NT.yellow), ("orange", NT.orange), ("red", NT.red), ("purple", NT.purple)]
        func hex(_ c: NSColor, dark: Bool) -> String {
            var out = "#000000"
            NSAppearance(named: dark ? .darkAqua : .aqua)?.performAsCurrentDrawingAppearance {
                if let s = c.usingColorSpace(.sRGB) {
                    out = String(format: "#%02X%02X%02X", Int((s.redComponent * 255).rounded()), Int((s.greenComponent * 255).rounded()), Int((s.blueComponent * 255).rounded()))
                }
            }
            return out
        }
        let vars = { (dark: Bool) in names.map { "--\($0.0): \(hex($0.1, dark: dark));" }.joined(separator: " ") }
        return ":root { \(vars(false)) --font: -apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif; --mono: ui-monospace, \"SF Mono\", Menlo, monospace; --serif: ui-serif, \"New York\", \"Iowan Old Style\", Georgia, serif; color-scheme: light dark; }"
            + " @media (prefers-color-scheme: dark) { :root { \(vars(true)) } }"
            + " :where(html) { background: var(--bg); color: var(--text); font: 14px/1.55 var(--font); -webkit-font-smoothing: antialiased; }"
    }()

    /// The pages Bridge writes itself (Mermaid, Markdown, SVG and images).
    static let shell = """
    body { margin: 0; }
    a { color: var(--link); }
    main.media { min-height: 100vh; box-sizing: border-box; display: flex; align-items: center; justify-content: center; padding: 32px; }
    img.media { max-width: 100%; max-height: calc(100vh - 64px); }
    .diagram { padding: 32px; overflow-x: auto; text-align: center; }
    .diagram svg { display: inline-block; max-width: none; }
    .diagram::-webkit-scrollbar { height: 8px; }
    .diagram::-webkit-scrollbar-thumb { background: var(--line); border-radius: 4px; }
    .md { max-width: 680px; margin: 0 auto; padding: 48px 48px 96px; font: 16.5px/1.7 var(--serif); color: var(--text); font-kerning: normal; text-rendering: optimizeLegibility; hanging-punctuation: first; overflow-wrap: break-word; }
    .md > :first-child { margin-top: 0; }
    .md h1, .md h2, .md h3, .md h4 { font-family: var(--serif); font-weight: 600; color: var(--text); line-height: 1.25; text-wrap: balance; }
    .md h1 { font-size: 30px; letter-spacing: -0.01em; margin: 0 0 24px; }
    .md h2 { font-size: 22px; margin: 44px 0 14px; }
    .md h3 { font-size: 18px; margin: 32px 0 10px; }
    .md h4 { font-size: 16.5px; margin: 26px 0 8px; }
    .md p { margin: 0 0 18px; text-wrap: pretty; }
    .md ul, .md ol { margin: 0 0 18px; padding-left: 1.5em; }
    .md li { margin: 6px 0; padding-left: 0.2em; }
    .md li > ul, .md li > ol { margin: 6px 0 0; }
    .md li::marker { color: var(--text-3); }
    .md strong { font-weight: 600; }
    .md a { text-decoration-thickness: 1px; text-underline-offset: 2px; }
    .md code { font: 0.84em var(--mono); background: var(--surface); border: 1px solid var(--line); border-radius: 5px; padding: 1px 5px; }
    .md pre { font-size: 13.5px; line-height: 1.6; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 14px 18px; margin: 0 0 22px; overflow-x: auto; }
    .md pre code { font-size: inherit; background: none; border: 0; padding: 0; }
    .md table { display: block; overflow-x: auto; border-collapse: collapse; margin: 6px 0 24px; font: 14.5px/1.5 var(--font); font-variant-numeric: tabular-nums; }
    .md th, .md td { border-bottom: 1px solid var(--line); padding: 9px 20px 9px 0; text-align: left; vertical-align: top; }
    .md th { color: var(--text-2); font-weight: 600; border-bottom-color: var(--text-3); }
    .md tr:last-child td { border-bottom: 0; }
    .md blockquote { margin: 0 0 18px; padding: 2px 0 2px 18px; border-left: 3px solid var(--line); color: var(--text-2); }
    .md blockquote p:last-child { margin-bottom: 0; }
    .md hr { border: 0; border-top: 1px solid var(--line); margin: 40px 0; }
    .md img { max-width: 100%; border-radius: 8px; }
    .md .diagram { padding: 8px 0 24px; text-align: left; }
    .code { display: flex; min-height: 100vh; font: 12.5px/1.6 var(--mono); }
    .code pre { margin: 0; padding: 18px 0 40px; font: inherit; tab-size: 2; }
    .code .gutter { position: sticky; left: 0; flex: none; padding: 18px 14px 40px 20px; text-align: right; color: var(--text-3); background: var(--bg); user-select: none; -webkit-user-select: none; border-right: 1px solid var(--line); }
    .code .src { flex: 1; padding-left: 18px; padding-right: 24px; color: var(--text); }
    .code .src code { font: inherit; background: none; }
    .hljs-comment, .hljs-quote, .hljs-meta { color: var(--text-3); font-style: italic; }
    .hljs-keyword, .hljs-selector-tag, .hljs-built_in, .hljs-doctag { color: var(--purple); }
    .hljs-string, .hljs-regexp, .hljs-addition, .hljs-attr + .hljs-string { color: var(--green); }
    .hljs-number, .hljs-literal, .hljs-symbol, .hljs-bullet { color: var(--orange); }
    .hljs-title, .hljs-section, .hljs-name, .hljs-selector-id, .hljs-selector-class { color: var(--accent); }
    .hljs-attr, .hljs-attribute, .hljs-variable, .hljs-template-variable, .hljs-type, .hljs-property { color: var(--yellow); }
    .hljs-deletion { color: var(--red); }
    .hljs-emphasis { font-style: italic; } .hljs-strong { font-weight: 600; }
    .nb { max-width: 920px; margin: 0 auto; padding: 28px 32px 80px; }
    .nb .nb-md { max-width: none; margin: 0 0 14px; padding: 2px 0 2px 52px; font-size: 15.5px; }
    .nb-cell { display: grid; grid-template-columns: 44px minmax(0, 1fr); column-gap: 8px; margin: 0 0 18px; }
    .nb-count { grid-column: 1; padding-top: 11px; text-align: right; color: var(--text-3); font: 11.5px/1.6 var(--mono); }
    .nb-in { grid-column: 2; margin: 0; padding: 10px 14px; overflow-x: auto; font: 12.5px/1.6 var(--mono); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; }
    .nb-in code { font: inherit; background: none; }
    .nb-out { grid-column: 2; padding: 8px 14px 0; overflow-x: auto; }
    .nb-out pre { margin: 0; font: 12px/1.55 var(--mono); white-space: pre; color: var(--text); }
    .nb-out pre.nb-err { color: var(--red); }
    .nb-out img { max-width: 100%; }
    .nb-html table { border-collapse: collapse; font: 12.5px/1.5 var(--font); font-variant-numeric: tabular-nums; }
    .nb-html th, .nb-html td { border-bottom: 1px solid var(--line); padding: 4px 12px; text-align: right; }
    .bridge-error { margin: 24px 40px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--red); font: 12px/1.5 var(--mono); white-space: pre-wrap; }
    .bridge-note { margin: 24px 40px 0; color: var(--text-3); font-size: 12px; }
    .bridge-source { margin: 12px 40px; padding: 12px 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); font: 12px/1.5 var(--mono); white-space: pre-wrap; }
    """

    static func page(_ title: String, body: String) -> Data {
        Data("<!doctype html><html><head>\(head)<title>\(escape(title))</title><style>\(shell)</style></head><body>\(body)</body></html>".utf8)
    }

    /// Mermaid drawn in Bridge's colors, redrawn when the appearance changes.
    static let diagramJS = """
    const color = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
    let seq = 0;
    function theme() {
      const s = color("--surface"), t = color("--text"), t2 = color("--text-2"), t3 = color("--text-3"), l = color("--line"), bg = color("--bg"), a = color("--accent");
      return { fontFamily: color("--font"), fontSize: "13px", background: bg, primaryColor: s, primaryTextColor: t, primaryBorderColor: t3, secondaryColor: s, secondaryTextColor: t, secondaryBorderColor: t3,
        tertiaryColor: bg, tertiaryTextColor: t, tertiaryBorderColor: l, lineColor: t3, textColor: t, titleColor: t, mainBkg: s, nodeBorder: t3, clusterBkg: bg, clusterBorder: l,
        edgeLabelBackground: bg, noteBkgColor: s, noteTextColor: t, noteBorderColor: l, actorBkg: s, actorBorder: t3, actorTextColor: t, actorLineColor: l, signalColor: t2, signalTextColor: t,
        labelBoxBkgColor: s, labelBoxBorderColor: l, labelTextColor: t, loopTextColor: t, sequenceNumberColor: bg, pie1: a, pie2: color("--green"), pie3: color("--orange"), pie4: color("--purple"),
        pie5: color("--yellow"), pie6: color("--red"), pieStrokeColor: bg, pieOuterStrokeColor: l, pieTitleTextColor: t, pieSectionTextColor: bg, pieLegendTextColor: t, git0: a };
    }
    function note(text) { const n = Object.assign(document.createElement("p"), { className: "bridge-note", textContent: text }); return n; }
    function failure(e) { return Object.assign(document.createElement("pre"), { className: "bridge-error", textContent: String((e && e.message) || e) }); }
    function source(code) { return Object.assign(document.createElement("pre"), { className: "bridge-source", textContent: code }); }
    async function diagram(code, into) {
      if (!window.mermaid) { into.replaceChildren(note("Mermaid didn't load (offline?): its source."), source(code)); return; }
      mermaid.initialize({ startOnLoad: false, theme: "base", themeVariables: theme(), securityLevel: "strict", fontFamily: color("--font"), flowchart: { useMaxWidth: false }, sequence: { useMaxWidth: false }, er: { useMaxWidth: false }, gantt: { useMaxWidth: false }, class: { useMaxWidth: false }, state: { useMaxWidth: false } });
      const id = "bridge-m" + (++seq);
      try { into.innerHTML = (await mermaid.render(id, code)).svg; fit(into); }
      catch (e) { document.getElementById("d" + id)?.remove(); into.replaceChildren(failure(e)); }
    }
    // As drawn, or smaller to fit the pane, but never under 85% (its 13px text stays readable): past that it scrolls (and pinch zooms).
    function fit(box) {
      const svg = box.querySelector("svg"), vb = svg && svg.viewBox.baseVal;
      if (!vb || !vb.width) return;
      const pad = parseFloat(getComputedStyle(box).paddingLeft) + parseFloat(getComputedStyle(box).paddingRight);
      const k = Math.max(0.85, Math.min(1, (box.clientWidth - pad) / vb.width));
      svg.setAttribute("width", vb.width * k);
      svg.setAttribute("height", vb.height * k);
      svg.style.maxWidth = "none";
    }
    addEventListener("resize", () => document.querySelectorAll(".diagram").forEach(fit));
    """

    static func mermaidBody(_ text: String) -> String {
        """
        <main id="out" class="diagram"></main>
        <script src="\(mermaid.src)" integrity="\(mermaid.sri)" crossorigin="anonymous"></script>
        <script>
        \(diagramJS)
        const src = \(js(text));
        const render = () => diagram(src, document.getElementById("out"));
        matchMedia("(prefers-color-scheme: dark)").addEventListener("change", render);
        render();
        </script>
        """
    }

    static func markdownBody(_ text: String) -> String {
        """
        <article id="out" class="md"></article>
        <script src="\(marked.src)" integrity="\(marked.sri)" crossorigin="anonymous"></script>
        <script>
        \(diagramJS)
        const src = \(js(text));
        let loading = null;
        const loadMermaid = () => loading ??= new Promise((done) => {
          const s = Object.assign(document.createElement("script"), { src: \(js(mermaid.src)), integrity: \(js(mermaid.sri)), crossOrigin: "anonymous" });
          s.onload = s.onerror = () => done();
          document.head.append(s);
        });
        async function render() {
          const out = document.getElementById("out");
          if (!window.marked) { out.replaceChildren(note("The Markdown renderer didn't load (offline?): the source."), source(src)); return; }
          out.innerHTML = marked.parse(src, { gfm: true });
          const blocks = [...out.querySelectorAll("pre > code.language-mermaid")];
          if (blocks.length) await loadMermaid();
          for (const b of blocks) {
            const d = Object.assign(document.createElement("div"), { className: "diagram" });
            b.parentElement.replaceWith(d);
            await diagram(b.textContent, d);
          }
        }
        matchMedia("(prefers-color-scheme: dark)").addEventListener("change", render);
        render();
        </script>
        """
    }

    /// Code: the file's source with line numbers, colored by highlight.js in
    /// Bridge's palette once it loads (plain text without it, or past 2 MB).
    static func codeBody(_ text: String, format: String, language: String? = nil) -> String {
        let lang = language ?? ["html": "xml", "svg": "xml", "markdown": "markdown"][format] ?? "plaintext"
        let lines = max(1, text.split(separator: "\n", omittingEmptySubsequences: false).count - (text.hasSuffix("\n") ? 1 : 0))
        let gutter = (1...lines).map(String.init).joined(separator: "\n")
        let light = text.utf8.count <= 2_000_000 && lang != "plaintext"
        return """
        <main class="code"><pre class="gutter" aria-hidden="true">\(gutter)</pre><pre class="src"><code id="src" class="language-\(lang)">\(escape(text))</code></pre></main>
        \(light ? "<script src=\"\(highlight.src)\" integrity=\"\(highlight.sri)\" crossorigin=\"anonymous\"></script><script>window.hljs && hljs.highlightElement(document.getElementById(\"src\"));</script>" : "")
        """
    }

    /// highlight.js's name for a source file's language, from its name or
    /// extension: only languages its default build carries. nil: not code it knows.
    static func language(_ path: String) -> String? {
        let name = (path as NSString).lastPathComponent.lowercased()
        if let l = ["dockerfile": "bash", "makefile": "makefile", "gemfile": "ruby", "rakefile": "ruby"][name] { return l }
        let map: [String: String] = [
            "js": "javascript", "mjs": "javascript", "cjs": "javascript", "jsx": "javascript", "ts": "typescript", "tsx": "typescript", "mts": "typescript",
            "py": "python", "pyi": "python", "swift": "swift", "sh": "bash", "bash": "bash", "zsh": "bash", "fish": "bash", "rb": "ruby", "go": "go", "rs": "rust",
            "java": "java", "kt": "kotlin", "kts": "kotlin", "c": "c", "h": "c", "cc": "cpp", "cpp": "cpp", "cxx": "cpp", "hpp": "cpp", "m": "objectivec", "mm": "objectivec",
            "cs": "csharp", "php": "php", "pl": "perl", "lua": "lua", "r": "r", "sql": "sql", "graphql": "graphql", "gql": "graphql",
            "json": "json", "jsonl": "json", "yaml": "yaml", "yml": "yaml", "toml": "ini", "ini": "ini", "cfg": "ini", "conf": "ini",
            "css": "css", "scss": "scss", "less": "less", "xml": "xml", "plist": "xml", "vue": "xml", "diff": "diff", "patch": "diff", "applescript": "plaintext",
            "txt": "plaintext", "log": "plaintext", "text": "plaintext", "env": "plaintext",
        ]
        return map[(path as NSString).pathExtension.lowercased()]
    }

    /// A Jupyter notebook: Markdown cells through marked, code through
    /// highlight.js, and each cell's outputs (text, images, HTML, errors), in
    /// the sandbox like any page. Without the libraries, its source.
    static func notebookBody(_ text: String) -> String {
        """
        <article id="out" class="nb"></article>
        <script src="\(marked.src)" integrity="\(marked.sri)" crossorigin="anonymous"></script>
        <script src="\(highlight.src)" integrity="\(highlight.sri)" crossorigin="anonymous"></script>
        <script>
        \(diagramJS)
        const src = \(js(text));
        const join = (s) => Array.isArray(s) ? s.join("") : String(s ?? "");
        const plain = (s) => s.replace(/\\x1b\\[[0-9;]*[A-Za-z]/g, "");
        const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
        function output(o) {
          const box = el("div", "nb-out"), d = o.data || {};
          if (o.output_type === "stream") box.append(el("pre", o.name === "stderr" ? "nb-err" : "", plain(join(o.text))));
          else if (o.output_type === "error") box.append(el("pre", "nb-err", plain((o.traceback || []).join("\\n")) || `${o.ename}: ${o.evalue}`));
          else {
            const img = ["image/png", "image/jpeg", "image/gif"].find((k) => d[k]);
            if (img) { const i = el("img"); i.src = `data:${img};base64,${join(d[img]).replace(/\\s/g, "")}`; box.append(i); }
            else if (d["image/svg+xml"]) { const i = el("img"); i.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(join(d["image/svg+xml"])); box.append(i); }
            else if (d["text/html"]) { const h = el("div", "nb-html"); h.innerHTML = join(d["text/html"]); box.append(h); }
            else if (d["text/markdown"] && window.marked) { const m = el("div", "md"); m.innerHTML = marked.parse(join(d["text/markdown"]), { gfm: true }); box.append(m); }
            else if (d["text/plain"]) box.append(el("pre", "", plain(join(d["text/plain"]))));
          }
          return box;
        }
        function render() {
          const out = document.getElementById("out");
          let nb;
          try { nb = JSON.parse(src); } catch (e) { out.replaceChildren(note("Not a notebook Bridge can read: its source."), source(src)); return; }
          const meta = nb.metadata || {};
          const lang = String((meta.language_info || {}).name || (meta.kernelspec || {}).language || "python").toLowerCase();
          out.replaceChildren();
          for (const c of nb.cells || []) {
            const text = join(c.source);
            if (c.cell_type === "markdown") {
              const m = el("div", "md nb-md");
              if (window.marked) m.innerHTML = marked.parse(text, { gfm: true }); else m.append(source(text));
              out.append(m);
              continue;
            }
            const cell = el("div", "nb-cell");
            const code = el("code", "language-" + lang, text);
            const pre = el("pre", "nb-in");
            pre.append(code);
            if (c.cell_type === "code" && window.hljs && hljs.getLanguage(lang)) hljs.highlightElement(code);
            cell.append(el("div", "nb-count", c.cell_type === "code" ? `[${c.execution_count ?? " "}]` : ""), pre);
            for (const o of c.outputs || []) cell.append(output(o));
            out.append(cell);
          }
          if (!out.children.length) out.append(note("This notebook has no cells."));
        }
        render();
        </script>
        """
    }

    /// A string as a JS literal that can't close its <script>.
    static func js(_ s: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: [s], options: [.withoutEscapingSlashes])) ?? Data("[\"\"]".utf8)
        return String(String(decoding: data, as: UTF8.self).dropFirst().dropLast()).replacingOccurrences(of: "</", with: "<\\/")
    }

    static func escape(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
    }

    /// The file Share and Open in Browser hand out: images and PDFs as they
    /// are; HTML, SVG, Mermaid and Markdown as the page Bridge renders (its
    /// colors and CSP in, an SVG as an image, so no script in it runs),
    /// written beside Bridge's caches in a folder of the artifact's own
    /// (server/share.js takes no other). nil if the file is gone or unreadable.
    static func standalone(_ a: Artifact) -> URL? {
        guard FileManager.default.fileExists(atPath: a.path) else { return nil }
        guard textual.contains(a.format) else { return URL(fileURLWithPath: a.path) }
        guard let doc = build(a) else { return nil }
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Bridge/artifacts/\(a.id)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let title = a.title.replacingOccurrences(of: "/", with: "-").trimmingCharacters(in: .whitespaces)
        let name = (title.isEmpty ? (a.name as NSString).deletingPathExtension : title) + ".html"
        let file = dir.appendingPathComponent(name)
        return (try? doc.data.write(to: file)) != nil ? file : nil
    }

    static func mime(_ path: String) -> String {
        switch (path as NSString).pathExtension.lowercased() {
        case "pdf": return "application/pdf"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        default: return "image/jpeg"
        }
    }
}

// MARK: - A live page

/// One open artifact: its web view, kept on the file as the agent edits it
/// (a stat every 0.4s while the tab exists; a change counts once two reads
/// agree, so a half-written file is never shown), reloaded where you were scrolled.
/// It shows the latest or an earlier version (server/artifacts.js keeps a copy
/// per reply that changed it), rendered or as its source (`code`).
@MainActor
final class ArtifactPage: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate {
    struct Version: Hashable {
        let n: Int
        let ts: Double
        let path: String
        /// The file as it is now, changed since the last version kept (a turn editing it).
        var editing = false

        /// "just now", "2h ago", "on Dec 3".
        static func since(_ ts: Double) -> String {
            let d = Date().timeIntervalSince1970 - ts
            return d < 60 ? "just now" : d < 86400 * 30 ? "\(Fmt.ago(ts)) ago" : "on \(Fmt.ago(ts))"
        }
    }

    /// nil until the rule list is compiled: no page loads without it.
    @Published private(set) var view: WKWebView?
    @Published private(set) var artifact: Artifact
    @Published var missing = false
    @Published var shown = false
    /// Oldest first, the last the file as it is now; one entry until the server has kept two.
    @Published private(set) var versions: [Version] = []
    /// How many of the oldest the server dropped to stay under its size cap (v1 to v<dropped>).
    @Published private(set) var dropped = 0
    /// The version shown, nil for the latest (the live file, followed as it changes).
    @Published private(set) var picked: Int?
    @Published private(set) var code = false
    /// Bumped on every change seen in the file: the versions are read again.
    @Published private(set) var revision = 0
    /// The chat whose server-side versions these are.
    let run: String
    let host: String
    private var stamp: String?
    private var seen: String?
    private var timer: Timer?
    private var scroll: [Double]?

    init(_ a: Artifact, run: String, host: String) {
        artifact = a
        self.run = run
        self.host = host
        super.init()
        Task { await start() }
    }

    private func start() async {
        let rules = await Sandbox.ready()
        let v = WKWebView(frame: .zero, configuration: Sandbox.configuration(rules: rules))
        v.navigationDelegate = self
        v.uiDelegate = self
        v.underPageBackgroundColor = NT.panel
        v.allowsMagnification = true
        view = v
        stamp = Self.stamp(artifact.path)
        load()
        timer = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.poll() } }
    }

    func follow(_ a: Artifact) {
        guard a != artifact else { return }
        let moved = a.path != artifact.path
        artifact = a
        if moved { stamp = Self.stamp(a.path); load() }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        view?.stopLoading()
        ArtifactScheme.shared.sources[host] = nil
    }

    /// The file on screen: the live one, or the copy of the version picked.
    var shownArtifact: Artifact {
        guard let n = picked, let v = versions.first(where: { $0.n == n }), !v.editing, n != versions.last?.n else { return artifact }
        return artifact.at(v.path)
    }

    func pick(_ n: Int?) {
        let latest = n == nil || n == versions.last?.n
        guard (latest ? nil : n) != picked else { return }
        picked = latest ? nil : n
        scroll = nil
        load()
    }

    func setCode(_ on: Bool) {
        guard on != code else { return }
        code = on
        scroll = nil
        load()
    }

    /// GET …/artifacts/<id>/versions: the copies kept, plus the live file when it moved on since.
    func loadVersions() async {
        guard let j = try? await API.get("/api/runs/\(API.q(run))/artifacts/\(API.q(artifact.id))/versions") else { return }
        var list = j["versions"].array.map { Version(n: $0["n"].int, ts: $0["ts"].double, path: $0["path"].string) }
        if j["changed"].bool || list.isEmpty { list.append(Version(n: (list.last?.n ?? 0) + 1, ts: Date().timeIntervalSince1970, path: artifact.path, editing: j["changed"].bool)) }
        // The newest is always the live file.
        if let last = list.indices.last { list[last] = Version(n: list[last].n, ts: list[last].ts, path: artifact.path, editing: list[last].editing) }
        if dropped != j["dropped"].int { dropped = j["dropped"].int }
        guard list != versions else { return }
        versions = list
        if let n = picked, !list.contains(where: { $0.n == n }) { pick(nil) }
    }

    private func load() {
        let a = shownArtifact
        missing = (picked == nil ? stamp : Self.stamp(a.path)) == nil
        guard !missing, let view else { return }
        ArtifactScheme.shared.sources[host] = (a, code && ArtifactDocument.textual.contains(a.format))
        view.load(URLRequest(url: URL(string: "\(Sandbox.scheme)://\(host)/")!))
    }

    static func stamp(_ path: String) -> String? {
        guard let a = try? FileManager.default.attributesOfItem(atPath: path) else { return nil }
        return "\((a[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0)/\(a[.size] ?? 0)/\(a[.systemFileNumber] ?? 0)"
    }

    private func poll() {
        let now = Self.stamp(artifact.path)
        defer { seen = now }
        guard now != stamp, now == seen else { return }
        stamp = now
        revision += 1
        // An earlier version stays as it is; the latest follows the file.
        if picked == nil { refresh() }
    }

    private func refresh() {
        guard stamp != nil else { missing = true; return }
        guard !missing, let view else { return load() }
        view.evaluateJavaScript("[scrollX, scrollY]") { [weak self] out, _ in
            self?.scroll = out as? [Double]
            self?.load()
        }
    }

    // MARK: Navigation: only its own document

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if url.scheme == Sandbox.scheme, url.host == host, action.targetFrame?.isMainFrame != false { return decisionHandler(.allow) }
        if action.navigationType == .linkActivated, Sandbox.opensOutside(url) { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.navigationType == .linkActivated, let url = action.request.url, Sandbox.opensOutside(url) { NSWorkspace.shared.open(url) }
        return nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let s = scroll, s.count == 2 { webView.evaluateJavaScript("scrollTo(\(s[0]), \(s[1]))") }
        scroll = nil
        shown = true
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }
}

/// Open artifacts' pages, by chat and artifact: kept while the tab exists.
@MainActor
final class ArtifactStore {
    private var pages: [String: ArtifactPage] = [:]
    private var next = 0

    /// `source`: the chat that showed it, whose versions it has (an orchestrator's opens in another).
    func page(_ run: String, _ a: Artifact, source: String) -> ArtifactPage {
        let key = "\(run)/\(a.id)"
        if let p = pages[key] { p.follow(a); return p }
        next += 1
        let p = ArtifactPage(a, run: source, host: "a\(next)")
        pages[key] = p
        return p
    }

    func existing(_ run: String, _ id: String) -> ArtifactPage? { pages["\(run)/\(id)"] }

    func drop(_ run: String, _ id: String) {
        pages.removeValue(forKey: "\(run)/\(id)")?.stop()
    }
}

// MARK: - Snapshots

/// `cacheDisplay` draws a web view blank (it renders in another process):
/// each visible one's own snapshot, drawn where it sits (BRIDGE_SNAPSHOT_DIR).
@MainActor
enum WebShot {
    static func paint(_ root: NSView, onto rep: NSBitmapImageRep) async {
        for web in webViews(in: root) where web.window != nil && !web.isHiddenOrHasHiddenAncestor && !web.visibleRect.isEmpty {
            guard let img = try? await web.takeSnapshot(configuration: nil) else { continue }
            let r = web.convert(web.bounds, to: root)
            guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else { continue }
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = ctx
            img.draw(in: NSRect(x: r.minX, y: root.isFlipped ? root.bounds.height - r.maxY : r.minY, width: r.width, height: r.height))
            NSGraphicsContext.restoreGraphicsState()
        }
    }

    private static func webViews(in v: NSView) -> [WKWebView] {
        if let w = v as? WKWebView { return [w] }
        return v.subviews.flatMap(webViews)
    }
}
