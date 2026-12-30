import SwiftUI

// MARK: - The agent's task list
//
// What the agent said it would do and how far it got: the latest to-do list
// it wrote (Claude's TodoWrite, Devin's todo_write, Cursor's todo tool, Codex's
// update_plan), replayed in order so Cursor's merges land. Ticks itself as the
// agent marks items done. Shown as a chip over the composer.

struct PlanItem: Identifiable, Hashable {
    let id: String
    let text: String
    let status: String
    var done: Bool { status == "completed" || status == "done" }
    var active: Bool { status == "in_progress" || status == "in-progress" || status == "active" }
    var cancelled: Bool { status == "cancelled" || status == "canceled" }
}

struct Plan: Equatable {
    var items: [PlanItem] = []
    var done: Int { items.filter { $0.done || $0.cancelled }.count }
    var total: Int { items.count }
    var active: PlanItem? { items.first(where: \.active) }
    var finished: Bool { total > 0 && done == total }
    var progress: Double { total == 0 ? 0 : Double(done) / Double(total) }

    static let tools: Set<String> = ["TodoWrite", "todo_write", "update_plan"]

    /// Every to-do call's input in these messages, in order.
    static func calls(_ messages: [JSON]) -> [String] {
        messages.filter { $0["role"].string == "assistant" }.flatMap { m in
            m["steps"].array.filter { $0["kind"].string == "tool" && tools.contains($0["name"].string) }.map { $0["raw"].string }
        }
    }

    /// The plan as of the last of these to-do calls (server/pages.js sends
    /// the ones before the loaded messages that still count).
    static func replay(_ calls: [String]) -> Plan {
        var items: [PlanItem] = []
        for call in calls {
            let raw = JSON.parse(text: call)
            if raw.isNull { continue }
            let list = raw["todos"].array.isEmpty ? raw["plan"].array : raw["todos"].array
            let next = list.enumerated().compactMap { i, t -> PlanItem? in
                let text = (t["content"].nonEmpty ?? t["step"].nonEmpty ?? t["title"].nonEmpty ?? t["activeForm"].string).trimmingCharacters(in: .whitespacesAndNewlines)
                let id = t["id"].nonEmpty ?? text
                if text.isEmpty && t["id"].nonEmpty == nil { return nil }
                return PlanItem(id: id, text: text, status: (t["status"].nonEmpty ?? "pending").lowercased())
            }
            if raw["merge"].bool {
                // Cursor updates items by id and appends new ones.
                for n in next {
                    if let i = items.firstIndex(where: { $0.id == n.id }) {
                        items[i] = PlanItem(id: n.id, text: n.text.isEmpty ? items[i].text : n.text, status: n.status)
                    } else { items.append(n) }
                }
            } else if !next.isEmpty || raw["todos"].isNull == false {
                items = next
            }
        }
        return Plan(items: items)
    }
}

extension AppModel {
    /// A list kept with `bridge plan` wins; else the agent's own to-do tool's.
    func plan(_ runId: String) -> Plan {
        let kept = sessions.first { $0.id == runId }?.task["plan"].array ?? []
        if !kept.isEmpty {
            return Plan(items: kept.enumerated().map { i, t in PlanItem(id: "\(i)", text: t["text"].string, status: t["status"].nonEmpty ?? "pending") })
        }
        return box(runId).plan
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
