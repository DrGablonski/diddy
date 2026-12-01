import Foundation

/// Rules of joining, hanging up and sharing in a call, without LiveKit or Matrix (checked by
/// Tools/call_lifecycle_check). CallManager.swift and BroadcastReceiver.swift follow them.

/// Which call request (join or leave) is the latest. A join waits for the last call to end; when
/// another join or a leave came meanwhile, it does not start any more: only the latest one wins.
struct CallRequestGate {
    private(set) var generation = 0

    /// A new request; the ones before it are superseded.
    mutating func next() -> Int {
        generation += 1
        return generation
    }

    func isLatest(_ token: Int) -> Bool { token == generation }
}

/// How a person's sound is played.
enum CallSharePlayback {
    /// The sound of a screen share plays only while you watch that share (#206); until the track
    /// is switched off on the server it would otherwise play at the stream volume for a moment.
    static func volume(isShareAudio: Bool, watched: Bool, voice: Double, stream: Double) -> Double {
        guard isShareAudio else { return voice }
        return watched ? stream : 0
    }
}

/// The sound of other apps stops being shared (it travels in the microphone track, whose own
/// channel in LiveKit's mixer is silent while you are muted).
enum AppSoundEnd {
    enum Plan: Equatable {
        /// Hanging up: the microphone channel stays silent until LiveKit is gone.
        case silence
        /// The microphone is on: its channel stays up (MicChannel).
        case raiseChannel
        /// Muted: the track goes off; the channel follows the wish afterwards (MicChannel).
        case trackOffThenRaise
    }

    static func plan(closed: Bool, microphoneOn: Bool) -> Plan {
        if closed { return .silence }
        return microphoneOn ? .raiseChannel : .trackOffThenRaise
    }
}

/// When the whole-screen share's receiver reports that the broadcast ended.
enum BroadcastEndRule {
    /// Only an end that came from outside (the extension stopped, the connection broke): after
    /// `stop()` the call already knows, and a late "ended" would end the next share instead.
    static func reportsEnd(stoppedHere: Bool, wasRunning: Bool) -> Bool {
        wasRunning && !stoppedHere
    }
}

/// What may still happen in a call that is connecting while it gets hung up.
enum CallConnectRule {
    /// The joined sound and ringing the room happen only for the call that is still the current
    /// one and not closed.
    static func announcesJoin(isCurrent: Bool, closed: Bool) -> Bool { isCurrent && !closed }
}

/// Runs async operations one after another, in the order they came. Used for the call
/// membership writes of one device in one room (`MembershipWrites`) and for the microphone and
/// the shared app sound, whose steps each await LiveKit or the homeserver: without the queue an
/// older step that returns late undoes a newer one (a muted microphone heard again, an old empty
/// membership deleting a new join). An operation must never wait for one queued after it.
@MainActor
final class SerialTaskQueue {
    private var tail: Task<Void, Never>?

    init() {}

    /// Runs `operation` once everything queued before it has finished, and returns its result.
    func run<T>(_ operation: @escaping @MainActor () async -> T) async -> T {
        await enqueue(operation).value
    }

    /// Takes the place in line now (without awaiting anything), runs `operation` in its turn.
    /// For a step whose order matters before its caller can await (the empty membership of
    /// hanging up must be in line before the next call's first write).
    @discardableResult
    func enqueue<T>(_ operation: @escaping @MainActor () async -> T) -> Task<T, Never> {
        let previous = tail
        let task = Task { @MainActor () -> T in
            await previous?.value
            return await operation()
        }
        tail = Task { @MainActor in _ = await task.value }
        return task
    }

    /// Waits for everything queued so far.
    func drain() async {
        await tail?.value
    }
}

/// The membership writes (`org.matrix.msc3401.call.member`) of one account, room and state key,
/// across calls: the first write, the 3-hourly refresh, the fresh membership of the key
/// recovery and the empty one of hanging up go out strictly in order. So a write of a call that
/// ended can never land after the first write of the next call in the same room.
///
/// Each write is bounded (R5): a slow or rate-limiting homeserver (HTTP 429) cannot hold the line
/// for minutes. The SDK gives up after `retryLimit` retries of at most `attemptTimeoutMs` each;
/// the write is never abandoned while it may still land, so the order holds.
@MainActor
enum MembershipWrites {
    private static var queues: [String: SerialTaskQueue] = [:]

    /// Retries of one membership write after the first try (Rust SDK `RequestConfigOverride`).
    nonisolated static let retryLimit: UInt64 = 2
    /// One attempt of a membership write, in ms.
    nonisolated static let attemptTimeoutMs: UInt64 = 10_000

    static func key(accountId: String, roomId: String, stateKey: String) -> String {
        "\(accountId)\n\(roomId)\n\(stateKey)"
    }

    static func queue(accountId: String, roomId: String, stateKey: String) -> SerialTaskQueue {
        let key = key(accountId: accountId, roomId: roomId, stateKey: stateKey)
        if let queue = queues[key] { return queue }
        let queue = SerialTaskQueue()
        queues[key] = queue
        return queue
    }
}

/// When a call's membership is taken back: once, after the media stopped and after every write
/// that was started, and only if a write was started at all (it may have arrived even when it
/// failed, e.g. a timeout).
struct MembershipRetraction {
    private(set) var written = false
    private(set) var retracted = false

    /// A write goes out now.
    mutating func willWrite() { written = true }

    /// True exactly once, when the empty membership is due.
    mutating func takeRetraction() -> Bool {
        guard written, !retracted else { return false }
        retracted = true
        return true
    }
}

/// What the person wants from the microphone (mute, deafen, push-to-talk, the join's start), apart
/// from what LiveKit has done so far. Set at once, before anything is awaited; every queued switch
/// applies the wish as it is when its turn comes, so an older unmute still running cannot leave
/// the microphone open after a newer mute or deafen.
struct MicWish {
    private(set) var wanted: Bool
    private(set) var generation = 0

    init(wanted: Bool = true) { self.wanted = wanted }

    /// A new wish; returns its token.
    @discardableResult
    mutating func set(_ on: Bool) -> Int {
        wanted = on
        generation += 1
        return generation
    }

    /// The switch for `token` failed: when nothing newer was wished, the wish falls back to what
    /// is in effect (so the channel does not stay open for a track that is off, or the other way).
    mutating func failed(token: Int, inEffect: Bool) {
        if token == generation { wanted = inEffect }
    }
}

/// The microphone's own channel in LiveKit's mixer (`micVolume`). It is lowered at once when the
/// wish turns off (outside the queue of switches), and raised only after a LiveKit call returned,
/// from the wish as it is then. The sound of other apps shares the microphone track, so this
/// channel is what keeps a muted microphone out while that sound goes on.
enum MicChannel {
    /// nil: hanging up, the teardown owns the channel. Otherwise open only while wanted.
    static func volume(closed: Bool, wanted: Bool) -> Float? {
        if closed { return nil }
        return wanted ? 1 : 0
    }
}

/// The two ways this device can send its screen: LiveKit's in-app capture ("Only Diddy", or
/// ScreenCaptureKit) and the broadcast extension (the whole screen). Only one may run at a time,
/// and each counts from the moment it starts capturing until its end is confirmed (the in-app
/// capture stopped, the extension's track unpublished), so the recovery-key shield holds until
/// every path is over (R3).
struct ScreenCapturePaths {
    enum Path: Hashable { case inApp, broadcast }

    private(set) var running: [Path: Int] = [:]

    /// `path` may start: no other path runs (the same path may overlap with its own end).
    func mayStart(_ path: Path) -> Bool {
        running.allSatisfy { $0.key == path }
    }

    func isRunning(_ path: Path) -> Bool { running[path] != nil }

    var anyRunning: Bool { !running.isEmpty }

    mutating func began(_ path: Path) {
        running[path, default: 0] += 1
    }

    /// What a queued Start or Stop of the in-app share does when its turn comes: true starts,
    /// false stops, nil does nothing (a second Start finds the share running or reserved, a Stop
    /// finds it stopped). With the start counted before its first await, the same share is never
    /// counted twice (Q4).
    static func inAppSwitch(wantOn: Bool, sharingNow: Bool) -> Bool? {
        wantOn == sharingNow ? nil : wantOn
    }

    /// One start of `path` has ended for sure.
    mutating func ended(_ path: Path) {
        guard let count = running[path] else { return }
        running[path] = count > 1 ? count - 1 : nil
    }
}

/// The screen may go out: secrets (the recovery key) stay hidden. Raised before the capture
/// starts (LiveKit starts it inside `setScreenShare` before the publish returns) and kept until
/// the share stopped for sure or failed to start, on every capture path (ScreenCapturePaths).
enum ScreenShield {
    static func raised(sharing: Bool, starting: Bool, stopping: Bool, capturing: Bool) -> Bool {
        sharing || starting || stopping || capturing
    }
}
