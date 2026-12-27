import SwiftUI

// MARK: - AWS
//
// The aws CLI's logins (server/aws.js, Logins.swift): for every profile
// Settings › Sources › AWS reads (each signed in its own way: `aws login` or
// SSO), what's running (EC2, ECS, RDS, EKS) and the CloudWatch alarms that
// are firing, in its region or the regions Settings picks; the header narrows
// to one profile and one region. A profile whose login ended says so above
// the rest, with its Log in again. Counts across the top open their service
// in the console, every row its resource. Read-only.

enum AWSLink {
    static func host(_ r: String) -> String { "https://\(r).console.aws.amazon.com" }
    static func home(_ r: String) -> String { "\(host(r))/console/home?region=\(r)" }
    /// A service's list in the console.
    static func service(_ s: String, _ r: String) -> String {
        switch s {
        case "ec2": return "\(host(r))/ec2/home?region=\(r)#Instances:"
        case "ecs": return "\(host(r))/ecs/v2/clusters?region=\(r)"
        case "lambda": return "\(host(r))/lambda/home?region=\(r)#/functions"
        case "rds": return "\(host(r))/rds/home?region=\(r)#databases:"
        case "eks": return "\(host(r))/eks/home?region=\(r)#/clusters"
        case "s3": return "https://s3.console.aws.amazon.com/s3/buckets?region=\(r)"
        case "alarms": return "\(host(r))/cloudwatch/home?region=\(r)#alarmsV2:?~(state~'ALARM)"
        default: return home(r)
        }
    }
    static func name(_ s: String) -> String {
        ["ec2": "EC2", "ecs": "ECS", "lambda": "Lambda", "rds": "RDS", "eks": "EKS", "s3": "S3", "alarms": "CloudWatch"][s] ?? s
    }
}

struct AWSView: View {
    @Environment(AppModel.self) var model
    @AppStorage("aws.tab") private var tab = "running"
    @AppStorage("aws.region") private var region = ""
    @AppStorage("aws.profile") private var profile = ""

    var feed: JSON { model.aws }
    /// The signed-in profiles the page reads.
    var live: [JSON] { feed["profiles"].array.filter { $0["watched"].bool && $0["signedIn"].bool } }
    /// The ones on screen: the one picked in the header, else all of them.
    var profiles: [String] { let n = live.map(\.["name"].string); return n.contains(profile) ? [profile] : n }
    var regions: [String] { feed["regions"].array.map(\.string) }
    /// The regions on screen: the one picked in the header, else every watched one.
    var shown: [String] { regions.contains(region) ? [region] : regions }
    func items(_ key: String) -> [JSON] {
        let regions = Set(shown), accounts = Set(profiles)
        return feed[key].array.filter { regions.contains($0["region"].string) && accounts.contains($0["profile"].string) }
    }
    /// Watched profiles whose login ended, while others read.
    var signedOut: [JSON] { feed["profiles"].array.filter { $0["watched"].bool && !$0["signedIn"].bool } }

    var body: some View {
        VStack(spacing: 0) {
            PageHeader(title: "AWS", subtitle: subtitle, icon: SourceKind.aws.icon) { actions }
            if let e = model.errors["aws"], !e.isEmpty { ErrorBar(text: e) }
            if feed["signedIn"].bool, let e = serviceErrors { ErrorBar(text: e) }
            if feed["signedIn"].bool { ForEach(signedOut, id: \.self) { AWSSignedOutBar(profile: $0) } }
            content
        }
    }

    var subtitle: String {
        let on = live.filter { profiles.contains($0["name"].string) }
        guard let p = on.first else { return "" }
        if on.count > 1 { return "\(on.count) accounts" }
        return [p["alias"].nonEmpty ?? p["account"].string, p["role"].string].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// The services that couldn't be read, and why.
    var serviceErrors: String? {
        let e = feed["errors"].object.sorted { $0.key < $1.key }
        return e.isEmpty ? nil : "Couldn't read " + e.map { "\(AWSLink.name($0.key)): \($0.value.string)" }.joined(separator: "; ")
    }

    @ViewBuilder var actions: some View {
        if feed["signedIn"].bool {
            if live.count > 1 { AWSProfilePicker(profiles: live, profile: $profile) }
            if regions.count > 1 { AWSRegionPicker(regions: regions, region: $region) }
            SlidingTabs(tabs: [
                .init(id: "running", label: "Running"),
                .init(id: "alarms", label: "Alarms", count: items("alarms").count, hot: true),
            ], selection: $tab)
            IconButton(icon: "arrow.up.right", help: "Open the AWS console") { openURL(AWSLink.home(shown.first ?? feed["region"].string)) }
        }
    }

    @ViewBuilder var content: some View {
        if feed.isNull {
            EmptyState(icon: SourceKind.aws.icon, title: model.loading.contains("aws") ? "Loading from AWS…" : "Nothing loaded")
        } else if !feed["signedIn"].bool {
            LoginState(kind: .aws)
        } else {
            AWSSummary(feed: feed, profiles: profiles, regions: shown)
            Hairline()
            if tab == "alarms" { AWSAlarms(alarms: items("alarms"), regions: shown, chip: chip) } else { running }
        }
    }

    var running: some View {
        AWSRunning(
            instances: items("instances").filter { ["running", "pending"].contains($0["state"].string) },
            clusters: items("clusters").filter { $0["tasks"].int + $0["pending"].int > 0 },
            databases: items("databases"),
            kubernetes: items("kubernetes"),
            regions: shown,
            chip: chip
        )
    }

    /// What a row's chip says when more than one profile or region is on screen.
    func chip(_ j: JSON) -> String {
        let p = live.first { $0["name"] == j["profile"] }
        return [profiles.count > 1 ? p?["alias"].nonEmpty ?? j["profile"].string : "", shown.count > 1 ? j["region"].string : ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// A watched profile whose login ended, above the profiles that still read.
struct AWSSignedOutBar: View {
    @Environment(AppModel.self) var model
    let profile: JSON

    var body: some View {
        HStack(spacing: 10.z) {
            Image(systemName: "person.crop.circle.badge.exclamationmark").font(T.ui(12)).foregroundStyle(T.text3)
            Text("\(profile["name"].string) is signed out").font(T.ui(12, .medium)).foregroundStyle(T.text2)
            Text(profile["kind"].string == "sso" ? "SSO\(profile["sso"].nonEmpty.map { " · \($0)" } ?? "")" : profile["login"].string).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1)
            Spacer()
            LoginButton(login: model.awsLogin(profile), small: true)
        }
        .padding(.horizontal, 20.z).frame(height: 40.z)
        .background(T.raised.opacity(0.55))
        .overlay(alignment: .bottom) { Rectangle().fill(T.line).frame(height: 1) }
    }
}

/// Which of the signed-in profiles the AWS page shows; Settings picks the profiles.
struct AWSProfilePicker: View {
    @Environment(AppModel.self) var model
    let profiles: [JSON]
    @Binding var profile: String

    var body: some View {
        let current = profiles.first { $0["name"].string == profile }
        Menu {
            Section("AWS Profile") {
                Button { profile = "" } label: { if current == nil { Label("All Profiles", systemImage: "checkmark") } else { Text("All Profiles") } }
                ForEach(profiles, id: \.self) { p in
                    Button { profile = p["name"].string } label: {
                        let name = "\(p["name"].string) · \(p["alias"].nonEmpty ?? p["account"].string)"
                        if p["name"].string == profile { Label(name, systemImage: "checkmark") } else { Text(name) }
                    }
                }
            }
            Button { model.openSettings(.sources, query: "aws") } label: { Label("Profiles in Settings…", systemImage: "gearshape") }
        } label: {
            PickerChip(text: current?["name"].string ?? "All profiles") { Image(systemName: "person.crop.circle").font(T.ui(11, .medium)) }
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
        .help("Show one profile's account")
    }
}

/// Which of the watched regions the AWS page shows; Settings picks the regions.
struct AWSRegionPicker: View {
    @Environment(AppModel.self) var model
    let regions: [String]
    @Binding var region: String

    var body: some View {
        let current = regions.contains(region) ? region : ""
        Menu {
            Section("AWS Region") {
                Button { region = "" } label: { if current.isEmpty { Label("All Regions", systemImage: "checkmark") } else { Text("All Regions") } }
                ForEach(regions, id: \.self) { r in
                    Button { region = r } label: { if r == current { Label(r, systemImage: "checkmark") } else { Text(r) } }
                }
            }
            Button { model.openSettings(.sources, query: "aws") } label: { Label("Regions in Settings…", systemImage: "gearshape") }
        } label: {
            PickerChip(text: current.isEmpty ? "All regions" : current) { Image(systemName: "globe").font(T.ui(11, .medium)) }
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
        .help("Show one region")
    }
}

/// Counts by service across the profiles and regions on screen, each opening that service in the console.
struct AWSSummary: View {
    let feed: JSON
    let profiles: [String]
    let regions: [String]

    func sum(_ k: String) -> Int? {
        let c = profiles.flatMap { p in regions.map { feed["counts"][p][$0] }.filter { !$0.isNull }.map { $0[k] } }
        return c.allSatisfy(\.isNull) ? nil : c.reduce(0) { $0 + $1.int }
    }
    var buckets: Int? {
        let b = profiles.map { feed["buckets"][$0] }
        return b.allSatisfy(\.isNull) ? nil : b.reduce(0) { $0 + $1.int }
    }
    func n(_ v: Int?) -> String { v.map { "\($0)" } ?? "–" }

    var cells: [(service: String, label: String, value: String, of: String)] {
        [
            ("ec2", "EC2 running", n(sum("running")), sum("instances").map { "of \($0)" } ?? ""),
            ("ecs", "ECS tasks", n(sum("tasks")), sum("services").map { $0 == 1 ? "in 1 service" : "in \($0) services" } ?? ""),
            ("lambda", "Lambda functions", n(sum("functions")), ""),
            ("rds", "RDS databases", n(sum("databases")), ""),
            ("eks", "EKS clusters", n(sum("kubernetes")), ""),
            ("s3", "S3 buckets", n(buckets), ""),
        ]
    }

    var body: some View {
        HStack(alignment: .top, spacing: 28.z) {
            ForEach(cells, id: \.service) { c in
                Button { openURL(AWSLink.service(c.service, regions.first ?? "us-east-1")) } label: {
                    VStack(alignment: .leading, spacing: 3.z) {
                        Text(c.label).font(T.ui(11.5)).foregroundStyle(T.text3)
                        HStack(alignment: .firstTextBaseline, spacing: 4.z) {
                            Text(verbatim: c.value).font(T.mono(14, .medium)).foregroundStyle(T.text)
                            if !c.of.isEmpty { Text(verbatim: c.of).font(T.ui(11.5)).foregroundStyle(T.text3) }
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(Pressable())
                .help(c.service == "s3" ? "Open S3 in the console (every region)" : "Open \(AWSLink.name(c.service)) in the console")
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 20.z).padding(.vertical, 14.z)
    }
}

// A resource can appear under multiple profiles with the same console URL.
private extension JSON {
    var resourceID: String { self["profile"].string + ":" + self["url"].string }
}

/// Running instances, ECS clusters with tasks, databases and Kubernetes clusters.
struct AWSRunning: View {
    let instances: [JSON]
    let clusters: [JSON]
    let databases: [JSON]
    let kubernetes: [JSON]
    let regions: [String]
    let chip: (JSON) -> String

    var body: some View {
        if instances.isEmpty && clusters.isEmpty && databases.isEmpty && kubernetes.isEmpty {
            EmptyState(icon: "checkmark.circle", title: "Nothing running", detail: "No running instances, tasks, databases or clusters in \(regions.joined(separator: ", ")).")
        } else {
            ScrollView {
                LazyVStack(spacing: 0, pinnedViews: [.sectionHeaders]) {
                    group("EC2 instances", instances) { i in
                        AWSRow(title: i["name"].nonEmpty ?? i["id"].string, detail: [i["id"].string, i["zone"].string].joined(separator: " · "), chip: i["type"].string,
                               region: region(i), tint: i["state"].string == "running" ? T.green : T.orange, time: i["launchedAt"].double, url: i["url"].string, copy: ("Copy Instance ID", i["id"].string))
                    }
                    group("ECS clusters", clusters) { c in
                        AWSRow(title: c["name"].string, detail: tasks(c), region: region(c), tint: T.green, url: c["url"].string, copy: ("Copy Cluster Name", c["name"].string))
                    }
                    group("RDS databases", databases) { d in
                        AWSRow(title: d["id"].string, detail: [d["engine"].string, d["size"].string, d["status"].string].filter { !$0.isEmpty }.joined(separator: " · "),
                               region: region(d), tint: AWSRow.tint(d["status"].string), url: d["url"].string, copy: ("Copy Database ID", d["id"].string))
                    }
                    group("EKS clusters", kubernetes) { k in
                        AWSRow(title: k["name"].string, detail: "Kubernetes", region: region(k), tint: T.green, url: k["url"].string, copy: ("Copy Cluster Name", k["name"].string))
                    }
                }
            }
        }
    }

    func region(_ j: JSON) -> String { chip(j) }
    func tasks(_ c: JSON) -> String {
        var parts = [c["tasks"].int == 1 ? "1 task" : "\(c["tasks"].int) tasks", c["services"].int == 1 ? "1 service" : "\(c["services"].int) services"]
        if c["pending"].int > 0 { parts.append("\(c["pending"].int) pending") }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder func group<Row: View>(_ title: String, _ items: [JSON], @ViewBuilder row: @escaping (JSON) -> Row) -> some View {
        if !items.isEmpty {
            Section {
                ForEach(items, id: \.resourceID) { row($0) }
            } header: { GroupHeader(title: title, count: items.count) }
        }
    }
}

/// The CloudWatch alarms firing in the regions on screen.
struct AWSAlarms: View {
    let alarms: [JSON]
    let regions: [String]
    let chip: (JSON) -> String

    var body: some View {
        if alarms.isEmpty {
            EmptyState(icon: "checkmark.seal", title: "No alarms firing", detail: "Nothing in alarm in \(regions.joined(separator: ", ")).")
        } else {
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(alarms, id: \.resourceID) { a in
                        AWSRow(title: a["name"].string, detail: a["metric"].nonEmpty ?? "Composite alarm", note: a["reason"].string, region: chip(a),
                               tint: T.red, time: a["since"].double, url: a["url"].string, copy: ("Copy Alarm Name", a["name"].string))
                    }
                }
            }
        }
    }
}

/// One resource: a state dot, its name and details, a region chip when more
/// than one is on screen, how long ago; opens in the console.
struct AWSRow: View {
    let title: String
    let detail: String
    var note = ""
    var chip = ""
    var region = ""
    let tint: Color
    var time: Double = 0
    let url: String
    var copy: (String, String)? = nil

    static func tint(_ status: String) -> Color {
        switch status {
        case "available": return T.green
        case "stopped", "stopping": return T.text3
        case "failed", "incompatible-parameters", "incompatible-network", "storage-full": return T.red
        default: return T.orange
        }
    }

    var body: some View {
        HoverRow(height: note.isEmpty ? 46 : 58) {
            HStack(spacing: 12.z) {
                Circle().fill(tint).frame(width: 7.z, height: 7.z)
                VStack(alignment: .leading, spacing: 2.z) {
                    Text(title).font(T.ui(13, .medium)).foregroundStyle(T.text).lineLimit(1)
                    Text(detail).font(T.mono(11)).foregroundStyle(T.text3).lineLimit(1).truncationMode(.middle)
                    if !note.isEmpty { Text(note).font(T.ui(12)).foregroundStyle(T.text3).lineLimit(1) }
                }
                Spacer(minLength: 8.z)
                if !chip.isEmpty { Chip(text: chip, mono: true) }
                if !region.isEmpty { Chip(text: region, mono: true) }
                // Wider than the other feeds' 34: an instance launched weeks ago shows its date.
                Text(time > 0 ? Fmt.ago(time / 1000) : "").font(T.ui(11.5)).foregroundStyle(T.text3).lineLimit(1).frame(width: 48.z, alignment: .trailing)
            }
        }
        .onTapGesture { openURL(url) }
        .contextMenu {
            Button { openURL(url) } label: { Label("Open in AWS Console", systemImage: "arrow.up.right") }
            Divider()
            Button { copyToPasteboard(url) } label: { Label("Copy Link", systemImage: "link") }
            if let copy { Button { copyToPasteboard(copy.1) } label: { Label(copy.0, systemImage: "doc.on.doc") } }
        }
    }
}
