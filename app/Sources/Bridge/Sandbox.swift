import AppKit
import WebKit

// Where an artifact renders (Artifacts.swift): a web view that reaches its
// own file and four CDNs, nothing else. Each page loads through the
// `bridge-artifact` scheme, whose handler serves exactly one registered file
// (wrapped per format) under a CSP; a content-rule list blocks every loopback
// host and file: URL before a request leaves, so not even an <img> reaches
// Bridge's API; there is no script message handler, so nothing in the page
// reaches the app; and navigation never leaves the document (a clicked link
// opens in the default browser).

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
    var sources: [String: Artifact] = [:]

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url, let host = url.host, let a = sources[host], url.path.isEmpty || url.path == "/",
              let doc = ArtifactDocument.build(a) else {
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
/// and Bridge's colors; images and SVG centred on the chat's surface; Mermaid,
/// Markdown and React in a small page that renders them (and re-renders in
/// place, `__bridge.render`, when the file changes). Self-contained, so Open
/// in Browser writes the same page.
enum ArtifactDocument {
    /// Pinned, with their hashes: a changed file on the CDN doesn't run.
    static let mermaid = (src: "https://cdn.jsdelivr.net/npm/mermaid@12.4.1/dist/mermaid.min.js", sri: "sha384-z0cuOi4jvuyyFKlaE/uufTDT1IuX+FasUgwIYWcQpTQbzihEruzZs4waB7YMxREO")
    static let marked = (src: "https://cdn.jsdelivr.net/npm/marked@18.4.1/lib/marked.umd.js", sri: "sha384-SJ+I3dJg+sJEce9OVHQmvC9rdBsK1s2PWpTgyRszuNqNkiAqsN0HivO/4vjD7EE9")
    static let babel = (src: "https://cdn.jsdelivr.net/npm/@babel/standalone@7.29.18/babel.min.js", sri: "sha384-99BKjw+sXZB3AlKSKWjaX4zHo2OWlP2HRaFFZqMcZVFadA35mn4SCPJJ7dPRx1nl")
    static let react = "19.2.9"

    static func build(_ a: Artifact) -> (data: Data, mime: String)? {
        guard let data = FileManager.default.contents(atPath: a.path) else { return nil }
        let text = String(decoding: data, as: UTF8.self)
        switch a.format {
        case "pdf": return (data, "application/pdf")
        case "html": return (Data(inject(text).utf8), "text/html; charset=utf-8")
        case "svg", "image":
            let img = "<img class=\"media\" alt=\"\(escape(a.title))\" src=\"data:\(mime(a.path));base64,\(data.base64EncodedString())\">"
            return (page(a.title, body: "<main class=\"media\">\(img)</main>"), "text/html; charset=utf-8")
        case "mermaid": return (page(a.title, body: mermaidBody(text)), "text/html; charset=utf-8")
        case "markdown": return (page(a.title, body: markdownBody(text)), "text/html; charset=utf-8")
        case "react": return (page(a.title, body: reactBody(text)), "text/html; charset=utf-8")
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
            return html[r] + head + html[r.upperBound...]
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
        return ":root { \(vars(false)) --font: -apple-system, BlinkMacSystemFont, \"SF Pro Text\", \"Helvetica Neue\", sans-serif; --mono: ui-monospace, \"SF Mono\", Menlo, monospace; color-scheme: light dark; }"
            + " @media (prefers-color-scheme: dark) { :root { \(vars(true)) } }"
            + " :where(html) { background: var(--bg); color: var(--text); font: 14px/1.55 var(--font); -webkit-font-smoothing: antialiased; }"
    }()

    /// The pages Bridge writes itself (Mermaid, Markdown, React, images).
    static let shell = """
    body { margin: 0; }
    a { color: var(--link); }
    main.media { min-height: 100vh; box-sizing: border-box; display: flex; align-items: center; justify-content: center; padding: 32px; }
    img.media { max-width: 100%; max-height: calc(100vh - 64px); }
    .diagram { padding: 32px; overflow-x: auto; text-align: center; }
    .diagram svg { display: inline-block; max-width: none; }
    .md { max-width: 760px; margin: 0 auto; padding: 32px 40px 48px; }
    .md h1 { font-size: 20px; font-weight: 600; margin: 0 0 16px; }
    .md h2 { font-size: 16px; font-weight: 600; margin: 28px 0 10px; }
    .md h3 { font-size: 14px; font-weight: 600; margin: 22px 0 8px; }
    .md p, .md ul, .md ol { margin: 0 0 12px; }
    .md li { margin: 3px 0; }
    .md code { font: 12.5px var(--mono); background: var(--surface); border: 1px solid var(--line); border-radius: 4px; padding: 1px 4px; }
    .md pre { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; overflow-x: auto; }
    .md pre code { background: none; border: 0; padding: 0; }
    .md table { border-collapse: collapse; margin: 0 0 16px; font-variant-numeric: tabular-nums; }
    .md th, .md td { border-bottom: 1px solid var(--line); padding: 6px 14px 6px 0; text-align: left; }
    .md th { color: var(--text-2); font-weight: 500; }
    .md blockquote { margin: 0 0 12px; padding-left: 12px; border-left: 2px solid var(--line); color: var(--text-2); }
    .md hr { border: 0; border-top: 1px solid var(--line); margin: 24px 0; }
    .md .diagram { padding: 8px 0 16px; text-align: left; }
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
    // As drawn, or smaller to fit the pane, but never under 60%: past that it scrolls (and pinch zooms).
    function fit(box) {
      const svg = box.querySelector("svg"), vb = svg && svg.viewBox.baseVal;
      if (!vb || !vb.width) return;
      const pad = parseFloat(getComputedStyle(box).paddingLeft) + parseFloat(getComputedStyle(box).paddingRight);
      const k = Math.max(0.6, Math.min(1, (box.clientWidth - pad) / vb.width));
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
        let src = \(js(text));
        const render = (next) => { src = next; return diagram(src, document.getElementById("out")); };
        window.__bridge = { render };
        matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => render(src));
        render(src);
        </script>
        """
    }

    static func markdownBody(_ text: String) -> String {
        """
        <article id="out" class="md"></article>
        <script src="\(marked.src)" integrity="\(marked.sri)" crossorigin="anonymous"></script>
        <script>
        \(diagramJS)
        let src = \(js(text));
        let loading = null;
        const loadMermaid = () => loading ??= new Promise((done) => {
          const s = Object.assign(document.createElement("script"), { src: \(js(mermaid.src)), integrity: \(js(mermaid.sri)), crossOrigin: "anonymous" });
          s.onload = s.onerror = () => done();
          document.head.append(s);
        });
        async function render(next) {
          src = next;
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
        window.__bridge = { render };
        matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => render(src));
        render(src);
        </script>
        """
    }

    /// A component's default export, JSX and TypeScript compiled in the page;
    /// packages imported by name come from esm.sh on the same React.
    static func reactBody(_ text: String) -> String {
        let deps = "?deps=react@\(react),react-dom@\(react)"
        let map: [String: String] = ["react": "https://esm.sh/react@\(react)", "react/jsx-runtime": "https://esm.sh/react@\(react)/jsx-runtime",
                                     "react-dom": "https://esm.sh/react-dom@\(react)\(deps)", "react-dom/client": "https://esm.sh/react-dom@\(react)/client\(deps)"]
        let imports = String(decoding: (try? JSONSerialization.data(withJSONObject: ["imports": map], options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data(), as: UTF8.self)
        return """
        <div id="root"></div>
        <script src="\(babel.src)" integrity="\(babel.sri)" crossorigin="anonymous"></script>
        <script type="importmap">\(imports)</script>
        <script type="module">
        let src = \(js(text));
        const show = (e) => { const p = document.getElementById("bridge-error") || document.body.appendChild(Object.assign(document.createElement("pre"), { id: "bridge-error", className: "bridge-error" })); p.textContent = String((e && e.message) || e); p.hidden = !e; };
        const pinned = new Set(\(js(map.keys.sorted().joined(separator: ","))).split(","));
        const named = (s) => !/^(https?:|blob:|data:|[./])/.test(s) && !pinned.has(s);
        const esm = () => ({ visitor: { "ImportDeclaration|ExportNamedDeclaration|ExportAllDeclaration"(p) { const s = p.node.source; if (s && named(s.value)) s.value = "https://esm.sh/" + s.value + \(js(deps)); } } });
        let React, root, n = 0;
        async function render(next) {
          src = next;
          try {
            if (!window.Babel) throw new Error("The React compiler didn't load (offline?).");
            React ??= await import("react");
            const { createRoot } = await import("react-dom/client");
            const code = Babel.transform(src, { filename: "artifact.tsx", presets: [["react", { runtime: "automatic" }], ["typescript", { isTSX: true, allExtensions: true }]], plugins: [esm] }).code;
            const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
            const mod = await import(url);
            URL.revokeObjectURL(url);
            if (typeof mod.default !== "function") throw new Error("Default-export a React component.");
            class Boundary extends React.Component { constructor(p) { super(p); this.state = { e: null }; } static getDerivedStateFromError(e) { return { e }; } componentDidCatch(e) { show(e); } render() { return this.state.e ? null : this.props.children; } }
            root ??= createRoot(document.getElementById("root"));
            show(null);
            root.render(React.createElement(Boundary, { key: ++n }, React.createElement(mod.default)));
          } catch (e) { show(e); }
        }
        window.__bridge = { render };
        render(src);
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

    static func mime(_ path: String) -> String {
        switch (path as NSString).pathExtension.lowercased() {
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
/// agree, so a half-written file is never shown). Mermaid, Markdown and React
/// re-render in place; the rest reload where you were scrolled.
@MainActor
final class ArtifactPage: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate {
    /// nil until the rule list is compiled: no page loads without it.
    @Published private(set) var view: WKWebView?
    @Published private(set) var artifact: Artifact
    @Published var missing = false
    @Published var shown = false
    let host: String
    private var stamp: String?
    private var seen: String?
    private var timer: Timer?
    private var scroll: [Double]?

    init(_ a: Artifact, host: String) {
        artifact = a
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

    private func load() {
        missing = stamp == nil
        guard !missing, let view else { return }
        ArtifactScheme.shared.sources[host] = artifact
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
        refresh()
    }

    private func refresh() {
        guard stamp != nil else { missing = true; return }
        if missing { return load() }
        if ["mermaid", "markdown", "react"].contains(artifact.format), let data = FileManager.default.contents(atPath: artifact.path) {
            view?.evaluateJavaScript("window.__bridge ? (__bridge.render(\(ArtifactDocument.js(String(decoding: data, as: UTF8.self)))), 1) : 0") { [weak self] out, _ in
                if (out as? Int) != 1 { self?.reload() }
            }
        } else {
            reload()
        }
    }

    private func reload() {
        guard let view else { return }
        view.evaluateJavaScript("[scrollX, scrollY]") { [weak self] out, _ in
            self?.scroll = out as? [Double]
            self?.load()
        }
    }

    // MARK: Navigation: only its own document

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if url.scheme == Sandbox.scheme, url.host == host, action.targetFrame?.isMainFrame != false { return decisionHandler(.allow) }
        if action.navigationType == .linkActivated, isWebLink(url) { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.navigationType == .linkActivated, let url = action.request.url, isWebLink(url) { NSWorkspace.shared.open(url) }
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

    func page(_ run: String, _ a: Artifact) -> ArtifactPage {
        let key = "\(run)/\(a.id)"
        if let p = pages[key] { p.follow(a); return p }
        next += 1
        let p = ArtifactPage(a, host: "a\(next)")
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
