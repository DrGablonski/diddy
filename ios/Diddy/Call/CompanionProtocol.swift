import Foundation

/// "Use iPhone as Camera & Mic": the computer (desktop app) asks your own iPhone to join its call
/// as a second device of yours that sends camera, microphone and/or screen and plays no sound.
/// Three encrypted to-device messages between your own devices (desktop:
/// `cinny/src/app/plugins/call/companion.ts`), no server of our own. Foundation only:
/// Tools/companion_check tests it.
enum CompanionProtocol {
    static let requestType = "app.diddy.call.companion.request"
    static let stateType = "app.diddy.call.companion.state"
    static let controlType = "app.diddy.call.companion.control"
    /// LiveKit attribute of the phone's participant: the device it works for.
    static let attribute = "diddy.companion_of"

    struct Media: Equatable {
        var camera: Bool
        var microphone: Bool
        var screen: Bool
    }

    /// The computer asks: join `roomId` for its device `deviceId` and send `media`.
    struct Request: Equatable, Identifiable {
        var id: String
        var roomId: String
        var roomName: String
        var deviceId: String
        var media: Media
        /// When the computer sent it (`sent_at`, ms since 1970); older computers do not say.
        var sentAtMs: Double? = nil
        /// The computer answers a join with `confirmed` (`confirms_join`): media starts only then.
        var confirmsJoin = false
    }

    /// The computer changes what the phone sends, ends it, or confirms a join (`confirmed`).
    struct Control: Equatable {
        var requestId: String
        var microphone: Bool?
        var camera: Bool?
        var end: Bool
        var confirmed = false
    }

    static func parseRequest(_ json: String) -> Request? {
        guard let content = object(json), (content["v"] as? NSNumber)?.intValue == 1,
              let id = text(content["request_id"], max: 64),
              let roomId = text(content["room_id"], max: 255), roomId.hasPrefix("!"),
              let deviceId = text(content["device_id"], max: 255)
        else { return nil }
        let media = Media(camera: content["camera"] as? Bool ?? false,
                          microphone: content["microphone"] as? Bool ?? false,
                          screen: content["screen"] as? Bool ?? false)
        guard media.camera || media.microphone || media.screen else { return nil }
        let sentAt = (content["sent_at"] as? NSNumber)?.doubleValue
        return Request(id: id, roomId: roomId, roomName: text(content["room_name"], max: 200) ?? "",
                       deviceId: deviceId, media: media,
                       sentAtMs: sentAt.flatMap { $0.isFinite && $0 > 0 ? $0 : nil },
                       confirmsJoin: content["confirms_join"] as? Bool ?? false)
    }

    /// The computer stops waiting for an answer after this long (companion.ts `COMPANION_ANSWER_MS`).
    /// A request answered later would start camera or microphone for nobody.
    static let answerSeconds: Double = 120
    /// Clocks of two devices differ a little; `sent_at` is trusted only within this.
    static let clockSlackSeconds: Double = 30

    /// The request is too old to answer: on this phone longer than the computer waits, or (when the
    /// computer said when it sent it) sent longer ago than that, e.g. delivered on a late sync.
    /// A `sent_at` far in the future comes from a wrong clock and is ignored. Times in seconds.
    static func requestExpired(_ request: Request, receivedAt: Double, now: Double) -> Bool {
        if now - receivedAt >= answerSeconds { return true }
        guard let sentAtMs = request.sentAtMs else { return false }
        let sentAt = sentAtMs / 1000
        if sentAt - now > clockSlackSeconds { return false }
        return now - sentAt >= answerSeconds + clockSlackSeconds
    }

    /// Seconds until the request expires (0 when it has), to close the question on the phone then.
    static func secondsLeft(_ request: Request, receivedAt: Double, now: Double) -> Double {
        if requestExpired(request, receivedAt: receivedAt, now: now) { return 0 }
        var left = answerSeconds - (now - receivedAt)
        if let sentAtMs = request.sentAtMs, sentAtMs / 1000 - now <= clockSlackSeconds {
            left = min(left, answerSeconds + clockSlackSeconds - (now - sentAtMs / 1000))
        }
        return max(0, left)
    }

    /// When the computer stops waiting for this request (seconds since 1970): its arrival here plus
    /// `answerSeconds`, or earlier when the computer said when it sent it. Kept with the call, so
    /// the media can be checked against it right before it starts (`mayStartMedia`).
    static func deadline(_ request: Request, receivedAt: Double) -> Double {
        receivedAt + secondsLeft(request, receivedAt: receivedAt, now: receivedAt)
    }

    /// Camera, microphone or screen of a companion call may start: the computer still waits for
    /// the answer and has not called it off. Checked again right before the media starts, since
    /// ending the last call or a slow connect can outlast the deadline after "Join" was tapped.
    static func mayStartMedia(deadline: Double, cancelled: Bool, now: Double) -> Bool {
        !cancelled && now < deadline
    }

    /// How long a joined phone waits for the computer's `confirmed` before it gives up and leaves
    /// (the computer stopped waiting, or the messages are lost). Only for computers that said
    /// they confirm (`confirms_join`); older ones never do, so their phones start at once.
    static let confirmWaitSeconds: Double = 20
    /// While waiting, the phone repeats its "joined, waiting" this often (a lost message).
    static let confirmResendSeconds: Double = 3

    enum JoinGate: Equatable {
        /// Camera, microphone and screen may start.
        case start
        /// Joined, waiting for the computer's go-ahead: nothing is sent yet.
        case wait
        /// The computer called it off or stopped waiting: leave without starting anything.
        case leave
    }

    /// Whether a phone that joined for the computer may start its media (R4). A computer that
    /// confirms joins must have said `confirmed` for this request within `confirmWaitSeconds` of
    /// the join; with an older computer the request's deadline decides, as before.
    /// - `joinedAt`, `now`, `confirmedAt`: `monotonicSeconds` (Q8). A confirmation that arrives
    ///   late, e.g. while the app was suspended, counts by when it arrived, not by when the wait
    ///   loop runs again; the wall clock cannot be set back past the limit either.
    /// - `deadline`, `wallNow`: seconds since 1970, for older computers only.
    static func joinGate(confirmsJoin: Bool, confirmedAt: Double?, cancelled: Bool, deadline: Double, wallNow: Double,
                         joinedAt: Double, now: Double) -> JoinGate {
        if cancelled { return .leave }
        guard confirmsJoin else { return wallNow < deadline ? .start : .leave }
        if let confirmedAt { return confirmedAt - joinedAt < confirmWaitSeconds ? .start : .leave }
        return now - joinedAt < confirmWaitSeconds ? .wait : .leave
    }

    /// Seconds on a clock that only moves forward and keeps counting while the device sleeps
    /// (`ContinuousClock`; `ProcessInfo.systemUptime` stops in sleep). Only differences count.
    static var monotonicSeconds: Double {
        let elapsed = monotonicOrigin.duration(to: ContinuousClock.now).components
        return Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
    }

    private static let monotonicOrigin = ContinuousClock.now

    /// Camera, microphone and screen of a companion call are held back: the computer confirms
    /// joins and has not done so yet. The phone's own controls may not start them either (Q3).
    /// Whether the microphone opens at the confirmed start: the computer asked for it (with its
    /// later switches) and this phone was not deafened meanwhile. A local deafen during the wait
    /// wins over the confirmation (Q9); a local mute cannot happen then, the microphone is held.
    static func microphoneAtStart(requested: Bool, deafened: Bool) -> Bool {
        requested && !deafened
    }

    static func mediaHeld(confirmsJoin: Bool, started: Bool) -> Bool {
        confirmsJoin && !started
    }

    /// The computer's microphone and camera switches that came before the media started: the
    /// latest of each counts at the start (Q3).
    struct ControlWish: Equatable {
        var microphone: Bool?
        var camera: Bool?

        mutating func take(_ control: Control) {
            if let microphone = control.microphone { self.microphone = microphone }
            if let camera = control.camera { self.camera = camera }
        }

        /// What starts: the request, with the computer's later switches.
        func applied(to requested: Media) -> Media {
            Media(camera: camera ?? requested.camera, microphone: microphone ?? requested.microphone, screen: requested.screen)
        }
    }

    /// The computer's `end` for this request: a call that runs for it, or is about to, ends.
    static func endsRequest(_ control: Control, requestId: String) -> Bool {
        control.end && control.requestId == requestId
    }

    static func parseControl(_ json: String) -> Control? {
        guard let content = object(json), (content["v"] as? NSNumber)?.intValue == 1,
              let id = text(content["request_id"], max: 64) else { return nil }
        return Control(requestId: id, microphone: content["microphone"] as? Bool,
                       camera: content["camera"] as? Bool, end: content["end"] as? Bool ?? false,
                       confirmed: content["confirmed"] as? Bool ?? false)
    }

    /// While connected the phone says it is there this often, also when nothing changed: the
    /// computer takes its own microphone and camera back when it hears nothing for 70 seconds.
    static let heartbeatSeconds: UInt64 = 20

    /// What the phone tells the computer: joined or not, what it sends right now, and whether
    /// Diddy is in the background (iOS pauses the camera there). `awaitingConfirm`: joined, but
    /// nothing starts before the computer's `confirmed` (`awaiting_confirm`, only sent when true).
    static func state(requestId: String, deviceId: String, joined: Bool, media: Media, background: Bool = false,
                      awaitingConfirm: Bool = false) -> String {
        var content: [String: Any] = [
            "v": 1,
            "request_id": requestId,
            "device_id": deviceId,
            "joined": joined,
            "background": background,
            "camera": media.camera,
            "microphone": media.microphone,
            "screen": media.screen,
        ]
        if awaitingConfirm { content["awaiting_confirm"] = true }
        guard let data = try? JSONSerialization.data(withJSONObject: content, options: [.sortedKeys]) else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }

    /// The computer's LiveKit identity in Element Call's legacy mode: "@you:server:DEVICE".
    static func isComputer(identity: String, ownUserId: String, deviceId: String) -> Bool {
        identity == "\(ownUserId):\(deviceId)"
    }

    /// Whether the computer is in the call right now, from what this phone can see: its LiveKit
    /// participant (when its identity is the legacy one) and its Matrix call membership (`nil`:
    /// not readable right now). Once the computer was found in LiveKit, LiveKit decides: a crashed
    /// computer keeps its membership for a while, but leaves LiveKit. Until then (an identity
    /// this phone cannot map, e.g. a hashed one) the membership decides. `nil`: unknown.
    static func computerPresent(inLiveKit: Bool, inMemberships: Bool?, seenInLiveKit: Bool) -> Bool? {
        if inLiveKit { return true }
        if seenInLiveKit { return false }
        return inMemberships
    }

    /// When this phone leaves because its computer is not in the call (any more): never appeared
    /// within `appearSeconds` after joining, or gone for `graceSeconds` after it was there. The
    /// grace covers a short reconnect of the computer. Times in seconds.
    struct ComputerWatch: Equatable {
        static let appearSeconds: Double = 60
        static let graceSeconds: Double = 10

        let startedAt: Double
        private(set) var seen = false
        private(set) var missingSince: Double?

        init(startedAt: Double) {
            self.startedAt = startedAt
        }

        /// One look at the call (`present` nil: unknown, nothing changes). True: leave now.
        mutating func observe(present: Bool?, at now: Double) -> Bool {
            guard let present else { return false }
            if present {
                seen = true
                missingSince = nil
                return false
            }
            guard seen else { return now - startedAt >= Self.appearSeconds }
            let since = missingSince ?? now
            missingSince = since
            return now - since >= Self.graceSeconds
        }
    }

    /// Only your own other devices may ask, and only encrypted (the sender is then attested).
    static func accepts(sender: String, ownUserId: String, encrypted: Bool, requestDevice: String, ownDeviceId: String) -> Bool {
        encrypted && sender == ownUserId && requestDevice != ownDeviceId
    }

    private static func object(_ json: String) -> [String: Any]? {
        guard let data = json.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    private static func text(_ value: Any?, max: Int) -> String? {
        guard let string = value as? String else { return nil }
        let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= max else { return nil }
        return trimmed
    }
}
