import SwiftUI

// The archive dialog: every "Archive…" (the session menu, wherever it shows)
// asks here first. "Delete the worktree" is on by default when Bridge
// made the worktree and deleting it loses nothing; with uncommitted or unpushed
// work it starts off and says what would go, so ticking it is the confirmation.
// A checkout Bridge didn't make (main checkout, adopted, imported) has no box.

/// The chat being archived and what the server said about its worktree.
struct ArchiveAsk: Equatable {
    let id: String
    let title: String
    var loaded = false
    var owned = false
    var path = ""
    var branch = ""
    var reason = ""
    var dirtyFiles = 0
    var unpushed = 0

    var risky: Bool { dirtyFiles > 0 || unpushed > 0 }
    /// "3 uncommitted changes and 2 unpushed commits".
    var loss: String {
        [dirtyFiles > 0 ? "\(dirtyFiles) uncommitted change\(dirtyFiles == 1 ? "" : "s")" : "",
         unpushed > 0 ? "\(unpushed) unpushed commit\(unpushed == 1 ? "" : "s")" : ""]
            .filter { !$0.isEmpty }.joined(separator: " and ")
    }

    mutating func fill(_ w: JSON) {
        loaded = true
        owned = w["owned"].bool
        path = w["path"].string
        branch = w["branch"].string
        reason = w["reason"].string
        dirtyFiles = w["dirty"].bool ? max(1, Int(w["dirtyFiles"].double)) : 0
        unpushed = Int(w["unpushed"].double)
    }
}

struct ArchiveSheet: View {
    @Environment(AppModel.self) var model
    let ask: ArchiveAsk
    @StateObject private var delete = Box(true)
    @StateObject private var busy = Box(false)

    var deleting: Bool { ask.owned && delete.v }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 6.z) {
                HStack(spacing: 8.z) {
                    Image(systemName: "archivebox").font(T.ui(13, .medium)).foregroundStyle(T.text2)
                    Text(verbatim: "Archive \u{201C}\(ask.title.count > 48 ? String(ask.title.prefix(47)) + "…" : ask.title)\u{201D}?")
                        .font(T.ui(14, .semibold)).foregroundStyle(T.text).lineLimit(1)
                }
                Text("Its open questions and to-dos are dismissed. The chat is kept under Sessions › Archived.")
                    .font(T.ui(12.5)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 18.z).padding(.top, 16.z).padding(.bottom, 14.z)
            worktree
            Hairline()
            buttons
        }
        .frame(width: 440.z)
        .floatingPanel()
        .onChange(of: ask.loaded, initial: true) { _, _ in delete.v = ask.owned && !ask.risky }
        .onKeyPress(.escape) { model.archiveAsk = nil; return .handled }
    }

    @ViewBuilder var worktree: some View {
        if !ask.loaded {
            HStack(spacing: 8.z) {
                ProgressView().controlSize(.small.z)
                Text("Checking the worktree…").font(T.ui(12)).foregroundStyle(T.text3)
            }
            .padding(.horizontal, 18.z).padding(.bottom, 14.z)
        } else if ask.owned {
            VStack(alignment: .leading, spacing: 8.z) {
                Toggle(isOn: $delete.v) { Text("Delete the worktree").font(T.ui(13, .medium)).foregroundStyle(T.text) }
                    .toggleStyle(.checkbox)
                Text(verbatim: ask.path).font(T.mono(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
                    .padding(.leading, 22.z)
                if ask.risky {
                    HStack(alignment: .top, spacing: 8.z) {
                        Image(systemName: "exclamationmark.triangle.fill").font(T.ui(11)).foregroundStyle(T.orange).padding(.top, 1)
                        Text(verbatim: "It has \(ask.loss).\(ask.dirtyFiles > 0 ? " Deleting the worktree loses the uncommitted changes." : "")\(ask.unpushed > 0 ? " The branch keeps its commits, but they aren't on the remote." : "")")
                            .font(T.ui(12)).foregroundStyle(T.text2).fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(10.z)
                    .background(RoundedRectangle(cornerRadius: 8.z, style: .continuous).fill(T.orange.opacity(0.1)))
                    .overlay(RoundedRectangle(cornerRadius: 8.z, style: .continuous).stroke(T.orange.opacity(0.3), lineWidth: 1))
                } else {
                    Text(verbatim: "The branch\(ask.branch.isEmpty ? "" : " \(ask.branch)") stays.").font(T.ui(12)).foregroundStyle(T.text3).padding(.leading, 22.z)
                }
            }
            .padding(.horizontal, 18.z).padding(.bottom, 14.z)
        } else if !ask.path.isEmpty {
            Label(ask.reason.isEmpty ? "Its folder stays on disk" : "Its folder stays: \(ask.reason)", systemImage: "folder")
                .font(T.ui(12)).foregroundStyle(T.text3).lineLimit(2)
                .padding(.horizontal, 18.z).padding(.bottom, 14.z)
        }
    }

    var buttons: some View {
        HStack(spacing: 8.z) {
            Spacer()
            Button("Cancel") { model.archiveAsk = nil }.buttonStyle(LButton())
            Button(deleting ? "Archive and delete" : "Archive") {
                busy.v = true
                Task {
                    await model.setArchived(ask.id, true, deleteWorktree: deleting, force: deleting && ask.risky)
                    busy.v = false
                    model.archiveAsk = nil
                }
            }
            .buttonStyle(LButton(deleting && ask.risky ? .danger : .primary))
            .keyboardShortcut(.defaultAction)
            .disabled(!ask.loaded || busy.v)
        }
        .padding(.horizontal, 14.z).padding(.vertical, 12.z)
    }
}
