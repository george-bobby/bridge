import SwiftUI

// MARK: - The chat's task list
//
// Every ask the chat was given and how far it got: Bridge's own list
// (server/plan.js), fed by the agent's to-do tool (Claude's TodoWrite, Devin's
// todo_write, Cursor's todo tool, Codex's update_plan) and `bridge plan`; an
// orchestrator's item for a worker ticks once that worker is Done. It comes
// with the chat's summary and ticks itself as the agent marks items done.
// Shown as a chip over the composer.

struct PlanItem: Identifiable, Hashable {
    let id: String
    let text: String
    let status: String
    var worker: String = ""
    var done: Bool { status == "completed" }
    var active: Bool { status == "in_progress" }
    var cancelled: Bool { status == "cancelled" }
}

struct Plan: Equatable {
    var items: [PlanItem] = []
    var done: Int { items.filter { $0.done || $0.cancelled }.count }
    var total: Int { items.count }
    var active: PlanItem? { items.first(where: \.active) }
    var finished: Bool { total > 0 && done == total }
    var progress: Double { total == 0 ? 0 : Double(done) / Double(total) }
}

extension AppModel {
    /// The chat's task list, as its summary carries it.
    func plan(_ runId: String) -> Plan {
        let list = sessions.first { $0.id == runId }?.j["plan"].array ?? []
        return Plan(items: list.map { PlanItem(id: $0["id"].string, text: $0["text"].string, status: $0["status"].nonEmpty ?? "pending", worker: $0["worker"].string) })
    }
}

/// A small progress ring: an arc filling as items are ticked.
struct PlanRing: View {
    let progress: Double
    var size: CGFloat = 14
    var body: some View {
        ZStack {
            Circle().stroke(T.line, lineWidth: 2)
            Circle().trim(from: 0, to: progress).stroke(progress >= 1 ? T.green : T.accent, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                .rotationEffect(.degrees(-90))
            if progress >= 1 { Image(systemName: "checkmark").font(T.ui(size * 0.45, .bold)).foregroundStyle(T.green) }
        }
        .frame(width: size.z, height: size.z)
        .animation(M.snappy, value: progress)
    }
}

struct PlanRow: View {
    let item: PlanItem
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9.z) {
            Group {
                if item.done { Image(systemName: "checkmark.circle.fill").foregroundStyle(T.green) }
                else if item.cancelled { Image(systemName: "xmark.circle").foregroundStyle(T.text3) }
                else if item.active { Image(systemName: "circle.dotted.circle").foregroundStyle(T.accent) }
                else { Image(systemName: "circle").foregroundStyle(T.text3) }
            }
            .font(T.ui(12.5))
            Text(item.text)
                .font(T.ui(12.5, item.active ? .medium : .regular))
                .foregroundStyle(item.done || item.cancelled ? T.text3 : T.text)
                .strikethrough(item.done || item.cancelled, color: T.text3)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .animation(M.snappy, value: item.status)
    }
}

/// "3/10 tasks" over the composer; click for the whole list.
struct PlanPill: View {
    @Environment(AppModel.self) var model
    let runId: String
    @StateObject private var open = Box(false)
    @ObservedObject private var data = ComposerData.shared

    var body: some View {
        let plan = model.plan(runId)
        if plan.total > 0 {
            Button { open.v.toggle() } label: {
                HStack(spacing: 6.z) {
                    PlanRing(progress: plan.progress, size: 12)
                    Text(verbatim: "\(plan.done)/\(plan.total) tasks").monospacedDigit()
                    Image(systemName: "chevron.up").font(T.ui(8.5, .bold)).foregroundStyle(T.text3)
                        .rotationEffect(.degrees(open.v ? 180 : 0))
                }
            }
            .buttonStyle(LButton(small: true))
            .help("The agent's task list: ticks itself as it works")
            .popover(isPresented: $open.v, arrowEdge: .top) { PlanPanel(plan: plan).frame(width: 440.z) }
            .animation(M.snappy, value: plan)
            .transition(.opacity)
            .onChange(of: data.snapshotOpen) {
                if data.snapshotOpen == "plan" { open.v = true }
                else if open.v && !data.snapshotOpen.isEmpty { open.v = false }
            }
        }
    }
}

struct PlanPanel: View {
    let plan: Plan
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8.z) {
                PlanRing(progress: plan.progress, size: 16)
                Text("Tasks").font(T.ui(13, .semibold))
                Text(verbatim: "\(plan.done) of \(plan.total) done").font(T.ui(12)).foregroundStyle(T.text3).monospacedDigit()
                Spacer()
            }
            .padding(.horizontal, 14.z).padding(.vertical, 11.z)
            Hairline()
            ScrollView {
                VStack(alignment: .leading, spacing: 9.z) {
                    ForEach(plan.items) { PlanRow(item: $0) }
                }
                .padding(14.z)
            }
            .frame(maxHeight: 380.z)
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
