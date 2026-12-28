import AppKit
import SwiftUI

/// Settings › Changelog: every pull request merged into Bridge, newest first,
/// from GitHub (`GET /api/changelog`): one row each, its description folded
/// under it. In a Settings search, one row that opens it.
struct Changelog: View {
    @Environment(AppModel.self) var model
    let q: String
    @StateObject private var data = Box(JSON.null)
    @StateObject private var unfolded = Box(Set<Int>())
    /// The latest load's number: an older one that answers later is dropped.
    @StateObject private var gen = Box(0)

    var body: some View {
        if q.isEmpty { list } else { results }
    }

    @ViewBuilder var results: some View {
        SSection(title: "Merged pull requests") {
            if Prefs.hit(q, SettingsPane.changelog.words) {
                SRow(title: "Changelog", detail: "Every pull request merged into Bridge") {
                    Button("Open") { model.openSettings(.changelog) }.buttonStyle(LButton(small: true))
                }
            }
        }
    }

    var list: some View {
        VStack(alignment: .leading, spacing: 14.z) {
            Text("What each pull request merged into Bridge changed, newest first, from \(data.v["repo"].nonEmpty ?? "GitHub").").font(T.ui(13)).foregroundStyle(T.text3)
            if let e = data.v["error"].nonEmpty {
                LoadError(title: "Couldn't load the changelog", message: e) { Task { await load(refresh: true) } }
            } else if data.v.isNull {
                ProgressView().controlSize(.small.z).frame(maxWidth: .infinity).padding(30.z)
            } else {
                VStack(spacing: 0) {
                    ForEach(data.v["prs"].array, id: \.self) { pr in entry(pr) }
                }
                .card(radius: 10)
            }
        }
        .task { await load() }
        .onReload { await load(refresh: $0) }
    }

    func load(refresh: Bool = false) async {
        gen.v += 1
        let mine = gen.v
        let out: JSON
        do { out = try await API.get("/api/changelog\(refresh ? "?refresh=1" : "")") } catch { out = .obj(["error": .str(error.localizedDescription)]) }
        if mine == gen.v { data.v = out }
    }

    func entry(_ pr: JSON) -> some View {
        let n = pr["number"].int, open = unfolded.v.contains(n)
        return VStack(alignment: .leading, spacing: 0) {
            HoverRow(height: 40) {
                HStack(spacing: 10.z) {
                    Image(systemName: "chevron.right").font(T.ui(10, .semibold)).foregroundStyle(T.text3)
                        .rotationEffect(.degrees(open ? 90 : 0))
                    Text(verbatim: "#\(n)").font(T.mono(11.5)).foregroundStyle(T.text3)
                    Text(pr["title"].string).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                    Spacer(minLength: 8.z)
                    Text(Fmt.day(pr["mergedAt"].double)).font(T.ui(11.5)).foregroundStyle(T.text3)
                }
            }
            .onTapGesture { withAnimation(M.snappy) { if open { unfolded.v.remove(n) } else { unfolded.v.insert(n) } } }
            if open {
                VStack(alignment: .leading, spacing: 10.z) {
                    if !pr["body"].string.isEmpty { MarkdownText(text: pr["body"].string, size: 13) }
                    LinkButton("Open in GitHub") { openURL(pr["url"].string) }
                }
                .padding(.horizontal, 40.z).padding(.top, 4.z).padding(.bottom, 16.z)
                .transition(.opacity)
            }
        }
    }
}
