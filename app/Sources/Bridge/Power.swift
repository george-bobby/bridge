import AppKit
import Foundation
import IOKit.ps

/// How hard Bridge may work right now, read from the Mac rather than from a
/// setting: feeds wait longer and fewer chats stay in memory on battery, in
/// Low Power Mode, while the Mac is hot, and while nobody is at it.
///
/// Nothing anyone waits on goes through here: a running turn, the Inbox and
/// notifications arrive over the event stream, which never backs off. The
/// state is read fresh every time, so plugging in, leaving Low Power Mode or
/// coming back to the Mac polls at once (`pollDue`).
@MainActor
enum Power {
    /// `AppModel.pollEvery` is multiplied by this: twice the wait on battery
    /// or while the Mac is hot, three times in Low Power Mode, and twice
    /// again once nobody has touched the Mac for ten minutes.
    static var factor: Double {
        let info = ProcessInfo.processInfo
        var f = 1.0
        if info.isLowPowerModeEnabled || forced.contains("low") {
            f = 3
        } else if info.thermalState == .serious || info.thermalState == .critical || onBattery {
            f = 2
        }
        if away { f *= 2 }
        return f
    }

    /// Whether any Bridge window is on screen: feeds are read for a window
    /// someone can see, never for one behind another app, minimised or on
    /// another Space.
    static var onScreen: Bool { NSApp.occlusionState.contains(.visible) || forced.contains("screen") }

    /// Seconds between the checks for a feed that's due: rarer while backing
    /// off, and rarer still with no window on screen, where nothing is read
    /// at all until one comes back (`didChangeOcclusionState` catches up).
    static var beat: Double {
        guard onScreen else { return 60 }
        return factor > 1 ? 15 : 5
    }

    /// Bytes of chat transcript, as they came over, and chats kept loaded for
    /// switching back to: a quarter of each while backing off.
    static var cacheBytes: Int { factor > 1 ? 16_000_000 : 64_000_000 }
    static var cacheChats: Int { factor > 1 ? 12 : 40 }

    /// No keyboard, mouse or trackpad for ten minutes.
    private static var away: Bool {
        guard let any = CGEventType(rawValue: ~0) else { return false }
        return CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: any) > 600
    }

    /// The Mac's power source, re-read at most every 20 seconds (it costs an
    /// IOKit copy, and `factor` is read on every beat).
    private static var batteryAt = Date.distantPast
    private static var battery = false
    private static var onBattery: Bool {
        if forced.contains("battery") { return true }
        if Date().timeIntervalSince(batteryAt) < 20 { return battery }
        batteryAt = Date()
        guard let blob = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let source = IOPSGetProvidingPowerSourceType(blob)?.takeRetainedValue() as String?
        else { return battery }
        battery = source == kIOPMBatteryPowerKey
        return battery
    }

    /// `BRIDGE_POWER` stands in for what a terminal can't arrange, as a
    /// comma-separated list: `low` Low Power Mode, `battery` a Mac off mains,
    /// `screen` a window on screen (a build started from a session opens on a
    /// Space nobody is looking at, which macOS rightly calls occluded).
    private static let forced = Set((ProcessInfo.processInfo.environment["BRIDGE_POWER"] ?? "").split(separator: ",").map(String.init))
}
