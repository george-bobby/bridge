import AppKit
import SwiftUI

// MARK: - Details panel
//
// The session's properties, links, PR activity and report. One pane: a
// trailing column. Panes side by side: each pane toggles its own, as a column
// when the pane is wide and a drawer docked under it (`DetailsDrawer`)
// otherwise.

extension AppModel {
    /// A project whose Linear team is "none" is off Linear entirely: its
    /// sessions get no issue, status or link affordances.
    func noLinear(_ s: Session) -> Bool { project(s.project)?.noLinear ?? false }

    /// The Linear issue this session is about, when the feed has it: its
    /// link, branch, title or brief names the key.
    func linkedIssue(_ s: Session) -> Issue? { noLinear(s) ? nil : issue(s.issueKey) }

    func issue(_ key: String) -> Issue? {
        _ = linear // observe the feed: the index itself isn't tracked
        return key.isEmpty ? nil : issuesByKey[key]
    }

    /// Where the Status row says its status came from: your pick, its Linear
    /// issue, or nothing to say (its own work).
    func statusSource(_ s: Session) -> String { s.j["statusFrom"].string == "manual" ? "Manual" : s.fromLinear ? "Linear" : "" }

    func loadPRActivity(_ runId: String, url: String, refresh: Bool = false) async {
        guard !url.isEmpty else { return }
        do {
            let out = try await API.get("/api/runs/\(API.q(runId))/pr?url=\(API.q(url))" + (refresh ? "&refresh=1" : ""))
            withAnimation(M.snappy) { prActivity[url] = out["pr"]; prErrors[url] = nil }
        } catch {
            guard !Task.isCancelled else { return }
            withAnimation(M.snappy) { prErrors[url] = error.localizedDescription }
        }
    }
}

extension AppModel {
    /// The session's Linear link: the one you set, else its own, else its issue's from the feed.
    func linearLink(_ s: Session) -> String? {
        if noLinear(s) { return nil }
        if s.linearSet || !s.linearUrl.isEmpty { return s.linearUrl.isEmpty ? nil : s.linearUrl }
        return linkedIssue(s)?.url
    }

    /// Replace the session's hand-set links (`POST /api/runs/:id/links`); the
    /// runs broadcast brings the result back.
    func editLinks(_ s: Session, _ change: (inout [String: JSON]) -> Void) {
        var links = s.links.object
        change(&links)
        var body: [String: Any] = ["prs": links["prs"]?.array.map(\.string) ?? [], "hidden": links["hidden"]?.array.map(\.string) ?? []]
        if let l = links["linear"], !l.isNull { body["linear"] = l.string }
        Task { await act { try await API.post("/api/runs/\(API.q(s.id))/links", body) } }
    }

    func addPR(_ s: Session) {
        guard let url = askText("Add Pull Request", info: "Paste a GitHub pull request link.", button: "Add") else { return }
        guard url.range(of: #"^https://github\.com/[\w.-]+/[\w.-]+/pull/\d+"#, options: .regularExpression) != nil else { return say("That isn't a GitHub pull request link", bad: true) }
        editLinks(s) { l in
            l["hidden"] = .arr((l["hidden"]?.array ?? []).filter { norm($0.string) != norm(url) })
            if !s.prUrls.contains(where: { norm($0) == norm(url) }) { l["prs"] = .arr((l["prs"]?.array ?? []) + [.str(url)]) }
        }
    }

    /// One you added goes; one that came with the work is hidden from now on.
    func removePR(_ s: Session, _ url: String) {
        editLinks(s) { l in
            let added = l["prs"]?.array ?? []
            if added.contains(where: { norm($0.string) == norm(url) }) {
                l["prs"] = .arr(added.filter { norm($0.string) != norm(url) })
            } else {
                l["hidden"] = .arr((l["hidden"]?.array ?? []) + [.str(url)])
            }
        }
    }

    func editLinear(_ s: Session, current: String) {
        if noLinear(s) { return }
        guard let v = askText(current.isEmpty ? "Add Linear Issue" : "Edit Linear Issue", info: "Paste the issue's link or its ID. Leave it empty to remove it.", value: current, button: "Save") else { return }
        var url = v
        if !v.isEmpty && v.range(of: #"^https?://"#, options: .regularExpression) == nil {
            let key = v.uppercased()
            guard key.range(of: #"^[A-Z][A-Z0-9]{1,9}-\d+$"#, options: .regularExpression) != nil, let u = issue(key)?.url ?? linear["org"].nonEmpty.map({ "https://linear.app/\($0)/issue/\(key)" }) else {
                return say("That isn't a Linear issue link or ID", bad: true)
            }
            url = u
        }
        editLinks(s) { $0["linear"] = .str(url) }
    }

    /// A one-line text prompt; nil when cancelled.
    func askText(_ title: String, info: String, value: String = "", button: String) -> String? {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = info
        let f = NSTextField(string: value)
        f.frame = NSRect(x: 0, y: 0, width: 320, height: 24)
        a.accessoryView = f
        a.addButton(withTitle: button)
        a.addButton(withTitle: "Cancel")
        a.window.initialFirstResponder = f
        guard a.runModal() == .alertFirstButtonReturn else { return nil }
        return f.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

struct DetailsPanel: View {
    @Environment(AppModel.self) var model
    let id: String
    var compact = false

    var body: some View {
        ScrollView {
            content
                .padding(.horizontal, compact ? 18.z : 20.z)
                .padding(.vertical, compact ? 14.z : 20.z)
        }
        .scrollIndicators(.never)
        .background(T.panel)
    }

    @ViewBuilder var content: some View {
        let s = model.sessions.first { $0.id == id }
        if compact {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 250.z), spacing: 28.z, alignment: .top)], alignment: .leading, spacing: 22.z) {
                sections(s)
            }
        } else {
            VStack(alignment: .leading, spacing: 26.z) { sections(s) }
        }
    }

    /// A worker's (an orchestrator lives in the panel, with none).
    @ViewBuilder func sections(_ s: Session?) -> some View {
        if let s {
            PropSection(title: "Properties") { PropertyRows(session: s) }
            PropSection(title: "Links", accessory: AnyView(LinksMenu(session: s))) { LinkRows(session: s) }
            if !s.prUrls.isEmpty { PRActivitySection(runId: id, urls: s.prUrls) }
        }
        PlanSection(runId: id)
        let task = model.taskData(id), parsed = task["parsed"]
        if !parsed.isNull && (!parsed["tldr"].string.isEmpty || !parsed["questions"].array.isEmpty || !parsed["actions"].array.isEmpty) {
            PropSection(title: "Report") { ReportView(parsed: parsed, asks: task["asks"]) }
        }
        if let s { NextStep(session: s) }
    }
}

// MARK: properties

struct PropertyRows: View {
    @Environment(AppModel.self) var model
    let session: Session

    var body: some View {
        let s = session
        let task = model.taskData(session.id)
        VStack(alignment: .leading, spacing: 2.z) {
            PropRow(label: "Status") { StatusMenu(session: s) }
            PropRow(label: "Project") {
                Menu {
                    ForEach(model.projects) { p in
                        Button { Task { await model.setProject(s.id, p.id) } } label: { Label(p.name, systemImage: p.id == s.project ? "checkmark" : "folder") }
                    }
                } label: { MenuLabel(text: model.project(s.project)?.name ?? "None") }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            }
            if !s.branch.isEmpty {
                PropRow(label: "Branch") { CopyValue(text: s.branch, what: "Branch name") }
            }
            if let wt = task["meta"]["worktree"].nonEmpty {
                PropRow(label: "Worktree") {
                    CopyValue(text: wt, shown: (wt as NSString).lastPathComponent, what: "Worktree path", reveal: true)
                }
                let w = task["worktree"]
                if !w.isNull && (w["dirty"].bool || w["unpushed"].int > 0) {
                    PropRow(label: "Changes") {
                        Button { model.showTab("changes", of: s.id) } label: {
                            Text([w["dirty"].bool ? "\(w["dirtyFiles"].int) uncommitted" : "", w["unpushed"].int > 0 ? "\(w["unpushed"].int) unpushed" : ""].filter { !$0.isEmpty }.joined(separator: " · "))
                                .font(T.ui(12.5)).foregroundStyle(T.orange)
                        }
                        .buttonStyle(.plain).help("Open the Changes tab")
                    }
                }
            }
        }
    }
}

struct StatusMenu: View {
    @Environment(AppModel.self) var model
    let session: Session

    var body: some View {
        let s = session
        let source = model.statusSource(s)
        // Menu labels drop shapes, so the icon and the source tag sit outside.
        HStack(spacing: 6.z) {
            SessionIcon(session: s, size: 12).frame(width: 14.z)
            Menu { StatusItems(session: s) } label: { MenuLabel(text: s.status.label) }
                .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            if !source.isEmpty {
                Text(source).font(T.ui(10.5, .medium)).foregroundStyle(T.text3)
                    .padding(.horizontal, 5.z).frame(height: 17.z)
                    .background(RoundedRectangle(cornerRadius: 4.z, style: .continuous).stroke(T.line, lineWidth: 1))
            }
        }
        .help(help(s, source))
    }

    /// Linear's own name for the state when it isn't Bridge's word ("Code Review" is In Review).
    func help(_ s: Session, _ source: String) -> String {
        switch source {
        case "Linear": return "Follows its Linear issue" + (s.linearState == s.status.label ? "" : ", which is in \(s.linearState)") + ". A status you pick stays in Bridge."
        case "Manual": return s.linearState.isEmpty ? "Set by hand. Automatic hands it back to its work." : "Set by hand, in Bridge only. Follow Linear hands it back."
        default: return "Pick a status to set it by hand"
        }
    }
}

struct MenuLabel: View {
    let text: String
    var body: some View {
        Text(text).font(T.ui(12.5)).foregroundStyle(T.text)
    }
}

/// A mono value that copies itself on click; the copy glyph shows on hover.
struct CopyValue: View {
    @Environment(AppModel.self) var model
    let text: String
    var shown: String? = nil
    let what: String
    var reveal = false
    @StateObject private var hover = Box(false)
    @StateObject private var copied = Box(false)

    var body: some View {
        HStack(spacing: 4.z) {
            Button { copy() } label: {
                HStack(spacing: 6.z) {
                    Text(shown ?? text).font(T.mono(11)).foregroundStyle(hover.v ? T.text : T.text2).lineLimit(1).truncationMode(.middle)
                    Image(systemName: copied.v ? "checkmark" : "doc.on.doc").font(T.ui(10, .medium))
                        .foregroundStyle(copied.v ? T.green : T.text3)
                        .opacity(hover.v || copied.v ? 1 : 0)
                }
            }
            .buttonStyle(.plain)
            .help("\(text)\nClick to copy")
            .layoutPriority(1)
            if reveal {
                Button { revealInFinder(text) } label: {
                    Image(systemName: "folder").font(T.ui(10, .medium)).foregroundStyle(T.text3)
                }
                .buttonStyle(.plain).help("Reveal in Finder").opacity(hover.v ? 1 : 0)
            }
        }
        .hoverBox(hover)
    }

    func copy() {
        copyToPasteboard(text)
        copied.v = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied.v = false }
    }
}

// MARK: links

struct LinkRows: View {
    @Environment(AppModel.self) var model
    let session: Session

    var body: some View {
        let s = session
        let prs = s.prUrls
        VStack(alignment: .leading, spacing: 4.z) {
            ForEach(prs, id: \.self) { url in
                let pr = model.pr(for: url)
                LinkRow(icon: "arrow.triangle.pull", tint: pr?.stateTint ?? T.text3, title: "Pull request", detail: prDetail(url, pr, all: prs), url: url, remove: { model.removePR(s, url) })
            }
            if !prs.isEmpty { PreviewRows(session: s) }
            if let url = model.linearLink(s) {
                let issue = model.linkedIssue(s)
                LinkRow(icon: "circle.lefthalf.filled", tint: issue.map { hexColor($0.stateColor, fallback: $0.status.color) } ?? T.text3, title: "Linear issue", detail: s.issueKey, url: url,
                        edit: { model.editLinear(s, current: url) }, remove: { model.editLinks(s) { $0["linear"] = .str("") } })
            }
            if !s.permalink.isEmpty {
                LinkRow(icon: "number", tint: T.slack, title: "Slack thread", detail: s.channel, url: s.permalink)
            }
            ForEach(model.servers(for: s)) { sv in
                ForEach(sv.ports, id: \.self) { p in
                    LinkRow(icon: "play.circle", tint: T.green, title: "localhost:\(p)", detail: sv.command, url: "http://localhost:\(p)") {
                        StopServerButton(server: sv)
                    }
                }
            }
            if prs.isEmpty && model.linearLink(s) == nil && s.permalink.isEmpty {
                Text("No PR, issue or thread yet").font(T.ui(12)).foregroundStyle(T.text3).frame(height: 24.z)
            }
        }
    }

    /// "#482"; with several, "#482 · Merged", and the repo when they span repos.
    func prDetail(_ url: String, _ pr: PullRequest?, all: [String]) -> String {
        let n = url.range(of: #"/pull/(\d+)"#, options: .regularExpression).map { String(url[$0].dropFirst(6)) } ?? ""
        guard all.count > 1 else { return "#\(n)" }
        let repo = { (u: String) in u.split(separator: "/").dropFirst(3).first.map(String.init) ?? "" }
        let many = Set(all.map(repo)).count > 1
        return ["\(many ? repo(url) : "")#\(n)", pr?.stateLabel ?? ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// The Links header's "+": add a PR, set the Linear issue, or go back to the automatic one.
struct LinksMenu: View {
    @Environment(AppModel.self) var model
    let session: Session

    var body: some View {
        let s = session
        let linear = model.linearLink(s) ?? ""
        MoreMenu(help: "Add a link", size: B.mini, icon: "plus") {
            Button { model.addPR(s) } label: { Label("Add Pull Request…", systemImage: "arrow.triangle.pull") }
            if !model.noLinear(s) {
                Button { model.editLinear(s, current: linear) } label: { Label(linear.isEmpty ? "Add Linear Issue…" : "Edit Linear Issue…", systemImage: "circle.lefthalf.filled") }
            }
            if s.linearSet || !s.links["hidden"].array.isEmpty || !s.links["prs"].array.isEmpty {
                Divider()
                Button { model.editLinks(s) { $0 = [:] } } label: { Label("Reset Links", systemImage: "arrow.uturn.backward") }
            }
        }
    }
}

/// A link: click opens it, the trailing button copies the URL.
struct LinkRow<Trailing: View>: View {
    let icon: String
    var tint: Color = T.text3
    let title: String
    var detail: String = ""
    let url: String
    /// What a click does instead of opening the URL (a preview opens in Bridge's browser).
    var open: (() -> Void)? = nil
    /// Hover buttons: change the link, or take it off the session.
    var edit: (() -> Void)? = nil
    var remove: (() -> Void)? = nil
    @ViewBuilder var trailing: () -> Trailing
    @StateObject private var hover = Box(false)
    @StateObject private var copied = Box(false)

    var body: some View {
        HStack(spacing: 9.z) {
            Image(systemName: icon).font(T.ui(11, .medium)).foregroundStyle(tint).frame(width: 14.z)
            Text(title).font(T.ui(12.5)).foregroundStyle(hover.v ? T.text : T.text2).lineLimit(1).layoutPriority(1)
            if !detail.isEmpty { Text(detail).font(T.mono(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.tail) }
            Spacer(minLength: 4.z)
            trailing()
            if let edit { hoverButton("pencil", help: "Edit link", action: edit) }
            if let remove { hoverButton("xmark", help: "Remove link", action: remove) }
            Button { copy() } label: {
                Image(systemName: copied.v ? "checkmark" : "link").font(T.ui(10.5, .medium))
                    .foregroundStyle(copied.v ? T.green : T.text2)
                    .frame(width: 22.z, height: 22.z)
                    .background(RoundedRectangle(cornerRadius: 5.z, style: .continuous).fill(T.selected.opacity(hover.v ? 1 : 0)))
            }
            .buttonStyle(Pressable())
            .opacity(hover.v || copied.v ? 1 : 0)
            .help("Copy link")
        }
        .padding(.leading, 8.z).padding(.trailing, 4.z).frame(height: 30.z)
        .background(RoundedRectangle(cornerRadius: 7.z, style: .continuous).fill(hover.v ? T.hover : .clear))
        .contentShape(Rectangle())
        .onTapGesture { if let open { open() } else { openURL(url) } }
        .hoverBox(hover)
        .help(url)
        .padding(.horizontal, -8.z)
    }

    func hoverButton(_ icon: String, help: String, action: @escaping () -> Void) -> some View {
        IconButton(icon: icon, help: help, size: 22, action: action).opacity(hover.v ? 1 : 0)
    }

    func copy() {
        copyToPasteboard(url)
        copied.v = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) { copied.v = false }
    }
}

extension LinkRow where Trailing == EmptyView {
    init(icon: String, tint: Color = T.text3, title: String, detail: String = "", url: String, edit: (() -> Void)? = nil, remove: (() -> Void)? = nil) {
        self.init(icon: icon, tint: tint, title: title, detail: detail, url: url, edit: edit, remove: remove) { EmptyView() }
    }
}

// MARK: PR activity

struct PRActivitySection: View {
    @Environment(AppModel.self) var model
    let runId: String
    /// Every PR the session links; the header picks which one this shows.
    let urls: [String]
    @StateObject private var picked = Box("")
    @StateObject private var loading = Box(false)

    var url: String { urls.contains(picked.v) ? picked.v : urls[0] }

    var body: some View {
        let pr = model.prActivity[url]
        let failed = loading.v ? nil : model.prErrors[url]
        VStack(alignment: .leading, spacing: 12.z) {
            HStack(spacing: 6.z) {
                Text("Pull request").font(T.ui(11.5, .semibold)).foregroundStyle(T.text3)
                if urls.count > 1 { picker }
                Spacer()
            }
            if let failed { LoadError(title: "Couldn't load the pull request", message: failed, compact: true) { Task { await reload(true) } } }
            if let pr {
                PRSummary(pr: pr)
                ChecksSummary(runId: runId, checks: pr["checks"].array)
                if !pr["reviewers"].array.isEmpty { Reviewers(reviewers: pr["reviewers"].array) }
                PRConversation(items: pr["conversation"].array)
            } else if failed == nil {
                VStack(alignment: .leading, spacing: 8.z) {
                    RoundedRectangle(cornerRadius: 4.z).fill(T.raised).frame(height: 12.z)
                    RoundedRectangle(cornerRadius: 4.z).fill(T.raised).frame(width: 160.z, height: 12.z)
                }
            }
        }
        .task(id: url) { await reload(false) }
        .onReload { await reload($0) }
    }

    var picker: some View {
        Menu {
            ForEach(urls, id: \.self) { u in
                Button { withAnimation(M.snappy) { picked.v = u } } label: { Label(label(u), systemImage: u == url ? "checkmark" : "arrow.triangle.pull") }
            }
        } label: { Text(verbatim: "#\(number(url)) ▾").font(T.mono(11)).foregroundStyle(T.text2) }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        .help("Pick which pull request to show")
    }

    func number(_ u: String) -> String { u.range(of: #"/pull/(\d+)"#, options: .regularExpression).map { String(u[$0].dropFirst(6)) } ?? "" }

    func label(_ u: String) -> String {
        let t = model.pr(for: u).map { "#\(number(u)) \($0.title)" } ?? "#\(number(u))"
        return t.count > 60 ? String(t.prefix(59)) + "…" : t
    }

    func reload(_ refresh: Bool) async {
        loading.v = true
        await model.loadPRActivity(runId, url: url, refresh: refresh)
        loading.v = false
    }
}

struct PRSummary: View {
    let pr: JSON

    var body: some View {
        let (label, tint) = state
        VStack(alignment: .leading, spacing: 6.z) {
            Text(pr["title"].string).font(T.ui(12.5, .medium)).foregroundStyle(T.text).lineLimit(2).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6.z) {
                Chip(text: label, icon: label == "Merged" ? "arrow.triangle.merge" : "arrow.triangle.pull", tint: tint)
                if pr["mergeable"].string == "CONFLICTING" { Chip(text: "Conflicts", icon: "exclamationmark.triangle", tint: T.orange) }
                Text(verbatim: "+\(pr["additions"].int)").font(T.mono(11)).foregroundStyle(T.green)
                Text(verbatim: "−\(pr["deletions"].int)").font(T.mono(11)).foregroundStyle(T.red)
                Spacer(minLength: 0)
            }
        }
    }

    var state: (String, Color) {
        switch pr["state"].string {
        case "MERGED": return ("Merged", T.purple)
        case "CLOSED": return ("Closed", T.red)
        default: return pr["draft"].bool ? ("Draft", T.text3) : ("Open", T.green)
        }
    }
}

/// Folded to its summary by default, failing or not (a big repo runs dozens
/// of checks); a click unfolds it, kept per chat.
struct ChecksSummary: View {
    @Environment(AppModel.self) var model
    let runId: String
    let checks: [JSON]
    /// The chats whose checks are unfolded, by run id.
    @AppStorage("details.checksOpen") private var openRaw = ""
    @StateObject private var hover = Box(false)

    var opened: Set<String> { Set(openRaw.split(separator: ",").map(String.init)) }

    /// Unfolded or folded for this chat; a chat that's gone drops out of the list.
    func toggle() {
        let known = Set(model.sessions.map(\.id))
        var set = opened.filter(known.contains)
        if set.contains(runId) { set.remove(runId) } else { set.insert(runId) }
        withAnimation(M.snappy) { openRaw = set.sorted().joined(separator: ",") }
    }

    var body: some View {
        let failed = checks.filter { $0["state"].string == "fail" }
        let pending = checks.filter { $0["state"].string == "pending" }
        let passed = checks.count - failed.count - pending.count
        let expanded = opened.contains(runId)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8.z) {
                headIcon(failed: failed.count, pending: pending.count)
                VStack(alignment: .leading, spacing: 1) {
                    Text(headline(failed: failed.count, pending: pending.count)).font(T.ui(12.5, .medium)).foregroundStyle(T.text)
                    Text(counts(failed: failed.count, pending: pending.count, passed: passed)).font(T.ui(11)).foregroundStyle(T.text3)
                }
                Spacer(minLength: 4.z)
                if !checks.isEmpty {
                    Image(systemName: "chevron.right").font(T.ui(9, .bold)).foregroundStyle(T.text3)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
            }
            .padding(.horizontal, 10.z).frame(height: 44.z)
            .contentShape(Rectangle())
            .onTapGesture { if !checks.isEmpty { toggle() } }
            if expanded && !checks.isEmpty {
                Rectangle().fill(T.line).frame(height: 1)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array((failed + pending + checks.filter { $0["state"].string == "pass" }).enumerated()), id: \.offset) { _, c in
                        CheckRow(check: c)
                    }
                }
                .padding(.vertical, 4.z)
                .transition(.opacity)
            }
        }
        .background(RoundedRectangle(cornerRadius: 9.z, style: .continuous).fill(T.raised.opacity(hover.v ? 0.9 : 0.6)))
        .overlay(RoundedRectangle(cornerRadius: 9.z, style: .continuous).stroke(failed.isEmpty ? T.line : T.red.opacity(0.3), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 9.z, style: .continuous))
        .hoverBox(hover)
    }

    @ViewBuilder func headIcon(failed: Int, pending: Int) -> some View {
        let (icon, tint): (String, Color) = checks.isEmpty ? ("circle.dotted", T.text3) : failed > 0 ? ("xmark.circle.fill", T.red) : pending > 0 ? ("clock.fill", T.yellow) : ("checkmark.circle.fill", T.green)
        Image(systemName: icon).font(T.ui(14)).foregroundStyle(tint)
    }

    func headline(failed: Int, pending: Int) -> String {
        checks.isEmpty ? "No checks" : failed > 0 ? (failed == 1 ? "1 check failing" : "\(failed) checks failing") : pending > 0 ? "Checks running" : "All checks passed"
    }

    func counts(failed: Int, pending: Int, passed: Int) -> String {
        [failed > 0 ? "\(failed) failed" : "", pending > 0 ? "\(pending) running" : "", passed > 0 ? "\(passed) passed" : ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

struct CheckRow: View {
    let check: JSON
    @StateObject private var hover = Box(false)

    var body: some View {
        let st = check["state"].string
        HStack(spacing: 8.z) {
            Image(systemName: st == "fail" ? "xmark.circle.fill" : st == "pending" ? "clock" : "checkmark.circle")
                .font(T.ui(11)).foregroundStyle(st == "fail" ? T.red : st == "pending" ? T.yellow : T.text3)
                .frame(width: 14.z)
            Text(check["name"].string).font(T.ui(12)).foregroundStyle(st == "fail" ? T.text : T.text2).lineLimit(1)
            if let w = check["workflow"].nonEmpty { Text(w).font(T.ui(11)).foregroundStyle(T.text3).lineLimit(1) }
            Spacer(minLength: 4.z)
            if !check["url"].string.isEmpty {
                Image(systemName: "arrow.up.right").font(T.ui(9, .semibold)).foregroundStyle(T.text3).opacity(hover.v ? 1 : 0)
            }
        }
        .padding(.horizontal, 10.z).frame(height: 26.z)
        .background(hover.v ? T.hover : .clear)
        .contentShape(Rectangle())
        .onTapGesture { openURL(check["url"].string) }
        .hoverBox(hover)
    }
}

struct Reviewers: View {
    let reviewers: [JSON]
    var body: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            ForEach(Array(reviewers.enumerated()), id: \.offset) { _, r in
                let (label, icon, tint) = verdict(r["state"].string)
                HStack(spacing: 8.z) {
                    Avatar(name: r["author"].string.replacingOccurrences(of: "-", with: " "), size: 18)
                    Text(r["author"].string).font(T.ui(12, .medium)).foregroundStyle(T.text2).lineLimit(1)
                    Spacer(minLength: 4.z)
                    Label(label, systemImage: icon).font(T.ui(11.5, .medium)).foregroundStyle(tint).labelStyle(.titleAndIcon)
                }
            }
        }
    }

    func verdict(_ s: String) -> (String, String, Color) {
        switch s {
        case "APPROVED": return ("Approved", "checkmark", T.green)
        case "CHANGES_REQUESTED": return ("Changes requested", "arrow.uturn.backward", T.red)
        case "DISMISSED": return ("Dismissed", "minus", T.text3)
        default: return ("Commented", "bubble.left", T.text3)
        }
    }
}

struct PRConversation: View {
    let items: [JSON]
    @StateObject private var all = Box(false)

    var body: some View {
        let shown = all.v ? items : Array(items.suffix(3))
        VStack(alignment: .leading, spacing: 8.z) {
            HStack {
                Text(items.isEmpty ? "No comments yet" : "Activity").font(T.ui(11.5, .medium)).foregroundStyle(T.text3)
                Spacer()
                if items.count > 3 {
                    LinkButton(all.v ? "Show latest" : "Show all \(items.count)") { withAnimation(M.snappy) { all.v.toggle() } }
                }
            }
            ForEach(Array(shown.enumerated()), id: \.offset) { _, c in CommentCard(item: c) }
        }
    }
}

struct CommentCard: View {
    @Environment(AppModel.self) var model
    let item: JSON
    @StateObject private var hover = Box(false)
    @StateObject private var expanded = Box(false)

    var body: some View {
        VStack(alignment: .leading, spacing: 6.z) {
            header
            if let path = item["path"].nonEmpty {
                Text(verbatim: item["line"].int > 0 ? "\(path):\(item["line"].int)" : path)
                    .font(T.mono(10.5)).foregroundStyle(T.text2).lineLimit(1).truncationMode(.head)
                    .padding(.horizontal, 6.z).frame(height: 18.z)
                    .background(RoundedRectangle(cornerRadius: 4.z).fill(T.selected))
            }
            Text(inline(item["body"].string)).font(T.ui(12)).foregroundStyle(T.text2)
                .lineLimit(expanded.v ? nil : 4).fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .onTapGesture { withAnimation(M.snappy) { expanded.v.toggle() } }
        }
        .padding(10.z)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 9.z, style: .continuous).fill(T.raised.opacity(hover.v ? 0.9 : 0.55)))
        .overlay(RoundedRectangle(cornerRadius: 9.z, style: .continuous).stroke(T.lineSoft, lineWidth: 1))
        .hoverBox(hover)
    }

    var header: some View {
        let who = item["author"].string
        let (verb, tint) = verbOf
        return HStack(spacing: 6.z) {
            Avatar(name: who.replacingOccurrences(of: "-", with: " "), size: 16)
            Text(who).font(T.ui(11.5, .semibold)).foregroundStyle(T.text).lineLimit(1)
            Text(verb).font(T.ui(11.5)).foregroundStyle(tint).lineLimit(1)
            Text(Fmt.ago(Fmt.iso(item["at"].string))).font(T.ui(11)).foregroundStyle(T.text3)
            Spacer(minLength: 2.z)
            HStack(spacing: 0) {
                IconButton(icon: "text.quote", help: "Quote in reply", size: B.mini) {
                    model.quoteIntoComposer("\(who) on the PR\(item["path"].nonEmpty.map { " (\($0))" } ?? ""):\n\(item["body"].string)")
                }
                if !item["url"].string.isEmpty { IconButton(icon: "arrow.up.right", help: "Open in GitHub", size: B.mini) { openURL(item["url"].string) } }
            }
            .opacity(hover.v ? 1 : 0)
        }
    }

    var verbOf: (String, Color) {
        switch (item["kind"].string, item["state"].string) {
        case ("review", "APPROVED"): return ("approved", T.green)
        case ("review", "CHANGES_REQUESTED"): return ("requested changes", T.red)
        case ("review", _): return ("reviewed", T.text3)
        case ("inline", _): return ("on the code", T.text3)
        default: return ("commented", T.text3)
        }
    }
}

// MARK: report

/// The worker's report: the TL;DR as Markdown, folded to a few lines, with
/// its questions and action requests as callouts under it, each as the
/// Inbox has it (`asks`, the server's `reportAsks`).
struct ReportView: View {
    let parsed: JSON
    var asks: JSON = .null
    @StateObject private var more = Box(false)
    @StateObject private var full = Box<CGFloat>(0)
    private var folded: CGFloat { 140.z }

    var body: some View {
        VStack(alignment: .leading, spacing: 10.z) {
            let tldr = parsed["tldr"].string
            if !tldr.isEmpty {
                VStack(alignment: .leading, spacing: 4.z) {
                    MarkdownText(text: tldr, size: 12.5, color: NT.text2)
                        .fixedSize(horizontal: false, vertical: true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { full.v = $0 }
                        .frame(maxHeight: more.v || full.v <= folded + 8.z ? nil : folded, alignment: .top)
                        .clipped()
                        .mask(fade)
                    if full.v > folded + 8.z {
                        LinkButton(more.v ? "Show less" : "Show more") { withAnimation(M.snappy) { more.v.toggle() } }
                    }
                }
            }
            ForEach(Array(parsed["questions"].array.enumerated()), id: \.offset) { i, q in
                Callout(icon: "questionmark", title: "Open question", text: q.string, tint: T.orange, ask: item("questions", i))
            }
            ForEach(Array(parsed["actions"].array.enumerated()), id: \.offset) { i, a in
                Callout(icon: "hand.raised.fill", title: "Needs you", text: a.string, tint: T.yellow, ask: item("actions", i), approval: true)
            }
        }
    }

    /// The Inbox's record of the report's `i`th question or action request, or null.
    func item(_ list: String, _ i: Int) -> JSON {
        let all = asks[list].array
        return i < all.count ? all[i] : .null
    }

    var fade: some View {
        let folding = !more.v && full.v > folded + 8
        return LinearGradient(stops: [.init(color: .black, location: 0), .init(color: .black, location: folding ? 0.6 : 1), .init(color: folding ? .clear : .black, location: 1)], startPoint: .top, endPoint: .bottom)
    }
}

/// A report's question or action request as the Inbox has it: open for
/// you, with relay (the orchestrator is settling it), or settled.
enum ReportAsk: Equatable {
    case open, relaying, answered(String, relay: Bool), dismissed(toTodos: Bool)
    /// No Inbox item stands for it (an older report's): only Reply.
    case loose

    init(_ a: JSON, mine: Bool, relayed: Bool) {
        if mine { self = .open; return }
        if relayed { self = .relaying; return }
        switch a["state"].string {
        case "answered": self = .answered(a["answer"].string, relay: a["relay"].bool)
        case "dismissed": self = .dismissed(toTodos: a["toTodos"].bool)
        case "open", "deferred": self = a["held"].bool ? .relaying : .open
        default: self = .loose
        }
    }
}

/// A question or an ask from the report: a quiet card with a colored tag and
/// the text selectable. Open, Reply answers it from the composer and Dismiss
/// (an approval's Decline) closes it; with relay or settled, it says so, with
/// the answer (settled, the question alone), and only Copy is left.
struct Callout: View {
    @Environment(AppModel.self) var model
    let icon: String
    let title: String
    let text: String
    let tint: Color
    var ask: JSON = .null
    var approval = false
    @StateObject private var hover = Box(false)

    var state: ReportAsk {
        let id = ask["id"].string
        return id.isEmpty ? .loose : ReportAsk(ask, mine: model.asks.contains { $0["id"].string == id }, relayed: model.relaying.contains { $0["id"].string == id })
    }

    /// The tag: icon, words and color, by where it stands.
    var tag: (String, String, Color) {
        switch state {
        case .open, .loose: return (icon, title, tint)
        case .relaying: return ("arrow.triangle.swap", "With relay", T.accent)
        case .answered(_, let relay): return ("checkmark", approval ? (relay ? "Approved by relay" : "Approved") : (relay ? "Answered by relay" : "Answered"), T.green)
        case .dismissed(let later): return (later ? "checklist" : "xmark", later ? "Moved to To-dos" : approval ? "Declined" : "Dismissed", T.text3)
        }
    }

    var body: some View {
        let (glyph, label, color) = tag
        VStack(alignment: .leading, spacing: 8.z) {
            HStack(spacing: 6.z) {
                Image(systemName: glyph).font(T.ui(10, .semibold)).foregroundStyle(color)
                    .frame(width: 18.z, height: 18.z)
                    .background(Circle().fill(color.opacity(0.14)))
                Text(label).font(T.ui(11.5, .semibold)).foregroundStyle(T.text)
                Spacer(minLength: 0)
            }
            RichText(markdown: shown, size: 12.5, color: NT.text2)
            note
            buttons.padding(.top, 2.z)
        }
        .padding(12.z)
        .background(RoundedRectangle(cornerRadius: 10.z, style: .continuous).fill(hover.v ? T.hover : T.raised.opacity(0.7)))
        .overlay(RoundedRectangle(cornerRadius: 10.z, style: .continuous).stroke(T.line, lineWidth: 1))
        .hoverBox(hover)
    }

    /// Settled, its question alone: the why and the options are done with.
    var shown: String {
        switch state {
        case .answered, .dismissed: return text.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? text
        default: return text
        }
    }

    /// The answer it got, or what relay is doing with it.
    @ViewBuilder var note: some View {
        switch state {
        case .answered(let answer, _) where !answer.isEmpty && !approval:
            Text(inline("Answer: \(answer)")).font(T.ui(12.5, .medium)).foregroundStyle(T.text).fixedSize(horizontal: false, vertical: true)
        case .relaying:
            Text("The orchestrator is settling it; anything it leaves comes to your Inbox.").font(T.ui(12)).foregroundStyle(T.text3).fixedSize(horizontal: false, vertical: true)
        default: EmptyView()
        }
    }

    var buttons: some View {
        HStack(spacing: 6.z) {
            if state == .open || state == .loose {
                Button { model.quoteIntoComposer(text) } label: { Label("Reply", systemImage: "arrowshape.turn.up.left").font(T.ui(11.5, .medium)) }
                    .buttonStyle(LButton())
                    .help("Quote this in the composer to answer it")
            }
            Button { copyToPasteboard(text); model.say("Copied") } label: { Image(systemName: "doc.on.doc").font(T.ui(11)) }
                .buttonStyle(LButton(square: true))
                .help("Copy")
            if state == .open || state == .relaying {
                Button { Task { await model.decide(ask["id"].string, action: "dismiss") } } label: { Label(approval ? "Decline" : "Dismiss", systemImage: "xmark").font(T.ui(11.5, .medium)) }
                    .buttonStyle(LButton())
                    .help(approval ? "Don't make this write" : "Close it: it leaves your Inbox, and the session isn't told")
            }
        }
    }
}

// MARK: next step

struct NextStep: View {
    @Environment(AppModel.self) var model
    let session: Session

    var body: some View {
        let s = session
        // A Slack chat nothing has run on yet. A worker carries on from the
        // composer, and Archive removes its worktree.
        if !s.isTask && !s.worked {
            PropSection(title: "Next step") {
                Button { Task { await model.start(s.id) } } label: { Label("Start a worker", systemImage: "play.fill").frame(maxWidth: .infinity) }.buttonStyle(LButton(.primary))
            }
        }
    }
}

struct PropSection<Content: View>: View {
    let title: String
    var accessory: AnyView? = nil
    @ViewBuilder let content: () -> Content
    var body: some View {
        VStack(alignment: .leading, spacing: 10.z) {
            HStack(spacing: 6.z) {
                Text(title).font(T.ui(11.5, .semibold)).foregroundStyle(T.text3)
                if let accessory { Spacer(minLength: 0); accessory }
            }
            content()
        }
    }
}

struct PropRow<Content: View>: View {
    let label: String
    @ViewBuilder let content: () -> Content
    var body: some View {
        HStack(alignment: .center, spacing: 6.z) {
            Text(label).font(T.ui(12.5)).foregroundStyle(T.text3).frame(width: 74.z, alignment: .leading)
            content().foregroundStyle(T.text)
            Spacer(minLength: 0)
        }
        .frame(minHeight: 28.z)
    }
}

// MARK: - Drawer

/// A split pane's details when it's too narrow for the column: docked
/// under the pane, a strip with the essentials that unfolds into the panel.
struct DetailsDrawer: View {
    @Environment(AppModel.self) var model
    let id: String
    let open: Bool
    let toggle: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            Rectangle().fill(T.line).frame(height: 1)
            DrawerStrip(id: id, open: open, toggle: toggle)
            if open {
                Rectangle().fill(T.lineSoft).frame(height: 1)
                DetailsPanel(id: id, compact: true)
                    .frame(height: 248.z)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .background(T.panel)
        .clipped()
        .animation(M.snappy, value: open)
    }
}

struct DrawerStrip: View {
    @Environment(AppModel.self) var model
    let id: String
    let open: Bool
    let toggle: () -> Void
    @StateObject private var hover = Box(false)
    var body: some View {
        let s = model.sessions.first { $0.id == id }
        HStack(spacing: 10.z) {
            Text("Details").font(T.ui(12, .semibold)).foregroundStyle(T.text2).fixedSize()
            if let s {
                // Narrow, the issue key goes first, then the status's word.
                ViewThatFits(in: .horizontal) {
                    facts(s, label: true, key: true)
                    facts(s, label: true, key: false)
                    facts(s, label: false, key: false)
                }
            }
            Spacer(minLength: 4.z)
            Image(systemName: "chevron.up").font(T.ui(9.5, .bold)).foregroundStyle(hover.v ? T.text : T.text3)
                .rotationEffect(.degrees(open ? 180 : 0))
        }
        .padding(.horizontal, 14.z).frame(height: 32.z)
        .background(hover.v ? T.hover.opacity(0.6) : Color.clear)
        .contentShape(Rectangle())
        .onTapGesture(perform: toggle)
        .hoverBox(hover)
        .help(open ? "Fold the details" : "Unfold the details")
    }

    func facts(_ s: Session, label: Bool, key: Bool) -> some View {
        return HStack(spacing: 10.z) {
            HStack(spacing: 5.z) {
                SessionIcon(session: s, size: 11)
                if label { Text(s.status.label).font(T.ui(11.5)).foregroundStyle(T.text2) }
            }
            if let pr = s.prUrls.lazy.compactMap(model.pr(for:)).first {
                HStack(spacing: 4.z) {
                    Image(systemName: "arrow.triangle.pull").font(T.ui(9.5, .semibold)).foregroundStyle(T.text3)
                    Text(verbatim: "#\(pr.number)").font(T.mono(11)).foregroundStyle(T.text2)
                    ChecksIcon(pr: pr).font(T.ui(10.5))
                }
            }
            if key && !s.issueKey.isEmpty && !model.noLinear(s) { Text(s.issueKey).font(T.mono(11)).foregroundStyle(T.text3) }
        }
        .fixedSize()
    }
}
