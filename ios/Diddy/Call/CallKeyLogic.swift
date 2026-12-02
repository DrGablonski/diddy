import CoreFoundation
import CryptoKit
import Foundation

/// One device in a call: a MatrixRTC membership (`org.matrix.msc3401.call.member`, legacy format).
struct CallDevice: Hashable, Comparable {
    let userId: String
    let deviceId: String

    /// The LiveKit identity of a legacy membership, "@user:server:DEVICE".
    var identity: String { "\(userId):\(deviceId)" }

    static func < (a: CallDevice, b: CallDevice) -> Bool { a.identity < b.identity }
}

/// A `call.member` state event as the SDK hands it over.
struct CallMemberEvent {
    let sender: String
    let stateKey: String
    let contentJson: String
    /// origin_server_ts in ms; nil for stripped state.
    let timestamp: UInt64?
}

/// The rules for the call's media keys, as Element Call 0.20 has them (matrix-js-sdk
/// `RTCEncryptionManager`, one key per device over encrypted to-device messages): who gets our
/// key, when a new one is due, which key slot it goes into, whose LiveKit identity a received key
/// belongs to, and what the call header says about encryption. Foundation and CryptoKit only:
/// Tools/callkeys_check tests it.
enum CallKeyLogic {
    /// Same as matrix-js-sdk's default membership expiry (4 h).
    static let defaultExpiryMs: UInt64 = 4 * 60 * 60 * 1000
    /// Element Call sends a new key first and encrypts with it this much later, so the others
    /// already have it when the first frames arrive.
    static let useKeyDelayMs: UInt64 = 1000
    /// Key slots per participant (LiveKit's key ring, Element Call counts its key index around it).
    static let keyRingSize: Int32 = 256

    // MARK: Memberships

    /// The device of a live membership in this room's call, with its `created_ts`, or nil: left
    /// (empty content), expired, another call or application, no LiveKit focus, or a state key
    /// that belongs to someone other than the sender. The device is the event's sender (checked
    /// by the server) with the `device_id` of the content, like matrix-js-sdk's `CallMembership`.
    static func member(of event: CallMemberEvent, now: UInt64) -> (device: CallDevice, createdTs: UInt64)? {
        guard let data = event.contentJson.data(using: .utf8),
              let content = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              content["application"] as? String == "m.call",
              (content["call_id"] as? String ?? "") == "",
              (content["scope"] as? String ?? "m.room") == "m.room",
              let deviceId = content["device_id"] as? String, !deviceId.isEmpty,
              event.sender.hasPrefix("@"), event.sender.contains(":"),
              ownsStateKey(event.stateKey, sender: event.sender),
              hasLiveKitFocus(content),
              let created = number(content["created_ts"]) ?? event.timestamp
        else { return nil }
        let expires = number(content["expires"]) ?? defaultExpiryMs
        let (end, overflow) = created.addingReportingOverflow(expires)
        guard overflow || end > now else { return nil }
        return (CallDevice(userId: event.sender, deviceId: deviceId), created)
    }

    /// Every live device of the room's call with the `created_ts` of its membership.
    static func members(_ events: [CallMemberEvent], now: UInt64) -> [CallDevice: UInt64] {
        var result: [CallDevice: UInt64] = [:]
        for event in events {
            guard let entry = member(of: event, now: now) else { continue }
            // two state keys for one device (older and newer key format): the newer membership
            result[entry.device] = max(result[entry.device] ?? 0, entry.createdTs)
        }
        return result
    }

    /// Legacy state keys: "_@user:server_DEVICE_m.call", "@user:server_DEVICE" or "@user:server".
    static func ownsStateKey(_ stateKey: String, sender: String) -> Bool {
        stateKey == sender || stateKey.hasPrefix(sender + "_") || stateKey.hasPrefix("_" + sender + "_")
    }

    /// Diddy and Element Call only do LiveKit calls: `focus_active` (or, without it, a preferred
    /// focus) must be LiveKit.
    private static func hasLiveKitFocus(_ content: [String: Any]) -> Bool {
        if let active = content["focus_active"] {
            return (active as? [String: Any])?["type"] as? String == "livekit"
        }
        let preferred = content["foci_preferred"] as? [[String: Any]] ?? []
        return preferred.contains { $0["type"] as? String == "livekit" }
    }

    /// A time or duration of a membership (`created_ts`, `expires`) in ms; fractions are cut off.
    /// nil for anything that is not a non-negative finite number within `maxSafeInteger`: never
    /// traps on a value outside `UInt64` (Q1).
    static func number(_ value: Any?) -> UInt64? {
        guard let number = value as? NSNumber, !isBoolean(number) else { return nil }
        let double = number.doubleValue
        guard double.isFinite, double >= 0, double <= Double(maxSafeInteger) else { return nil }
        return UInt64(exactly: double.rounded(.down))
    }

    /// The largest integer JSON carries exactly (2^53 - 1, as in JavaScript and canonical JSON).
    static let maxSafeInteger: UInt64 = 9_007_199_254_740_991

    /// A whole number from received JSON, at most `max`; nil for anything else (a boolean, a
    /// string, negative, fractional, NaN, infinite or too large). Never traps (Q1).
    static func wholeNumber(_ value: Any?, max: UInt64 = maxSafeInteger) -> UInt64? {
        guard let number = value as? NSNumber, !isBoolean(number) else { return nil }
        guard let whole = UInt64(exactly: number.doubleValue), whole <= max else { return nil }
        return whole
    }

    private static func isBoolean(_ number: NSNumber) -> Bool {
        CFGetTypeID(number) == CFBooleanGetTypeID()
    }

    /// `io.element.call.encryption_keys` as received: the key, its slot, the sender's device and
    /// membership id, and when it was sent (`sent_ts`, dropped when it is not a valid time).
    struct KeyMessage: Equatable {
        let key: Data
        let index: Int32
        let deviceId: String
        let memberId: String?
        let sentTs: UInt64?
    }

    static func parseKeyMessage(_ json: String, roomId: String) -> KeyMessage? {
        guard let data = json.data(using: .utf8),
              let content = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              content["room_id"] as? String == roomId,
              let keys = content["keys"] as? [String: Any],
              let keyBase64 = keys["key"] as? String,
              let key = decodeBase64(keyBase64), !key.isEmpty,
              let slot = wholeNumber(keys["index"], max: UInt64(keyRingSize - 1)),
              let member = content["member"] as? [String: Any],
              let device = member["claimed_device_id"] as? String, !device.isEmpty
        else { return nil }
        let sentTs = wholeNumber(content["sent_ts"]).flatMap { $0 > 0 ? $0 : nil }
        return KeyMessage(key: key, index: Int32(slot), deviceId: device, memberId: member["id"] as? String, sentTs: sentTs)
    }

    /// Element Call sends unpadded base64, sometimes URL-safe.
    static func decodeBase64(_ string: String) -> Data? {
        var padded = string.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while padded.count % 4 != 0 { padded += "=" }
        return Data(base64Encoded: padded)
    }

    // MARK: Who gets the key

    /// The to-device recipients (user id -> device ids) for `devices`, without this device. Your
    /// own other devices stay in: the iPhone that is your computer's camera and microphone needs
    /// the computer's key, and the computer the phone's (1.11.0).
    static func recipients(_ devices: [CallDevice], excluding own: CallDevice) -> [String: [String]] {
        var result: [String: [String]] = [:]
        for device in Set(devices).sorted() where device != own {
            result[device.userId, default: []].append(device.deviceId)
        }
        return result
    }

    /// A device that had our current key has left, or left and came back (its membership has
    /// another `created_ts`): it could still decrypt us, so a new key is due for everyone else.
    static func needsNewKey(sharedWith: [CallDevice: UInt64], members: [CallDevice: UInt64]) -> Bool {
        sharedWith.contains { device, created in members[device] != created }
    }

    /// Devices in the call that have not had the current key yet (joined since it was sent).
    static func waitingForKey(sharedWith: [CallDevice: UInt64], members: [CallDevice: UInt64]) -> [CallDevice] {
        members.filter { sharedWith[$0.key] != $0.value }.map(\.key).sorted()
    }

    // MARK: Whose key it is

    /// The LiveKit identity Element Call gives a MatrixRTC membership of the newer kind
    /// (`org.matrix.msc4143.rtc.member` with `member.id`, matrix-js-sdk `computeRtcIdentityRaw`):
    /// unpadded base64 of SHA-256 over the JSON array `[user_id, device_id, member.id]`.
    static func rtcBackendIdentity(userId: String, deviceId: String, memberId: String) -> String {
        let json = "[" + [userId, deviceId, memberId].map(jsonString).joined(separator: ",") + "]"
        let digest = SHA256.hash(data: Data(json.utf8))
        var base64 = Data(digest).base64EncodedString()
        while base64.hasSuffix("=") { base64.removeLast() }
        return base64
    }

    /// A string as JavaScript's `JSON.stringify` writes it (what the hash above is taken over).
    static func jsonString(_ string: String) -> String {
        var out = "\""
        for scalar in string.unicodeScalars {
            switch scalar {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            default:
                if scalar.value < 0x20 {
                    out += String(format: "\\u%04x", scalar.value)
                } else {
                    out.unicodeScalars.append(scalar)
                }
            }
        }
        return out + "\""
    }

    /// The LiveKit identities a key from `userId`'s device `deviceId` decrypts, as Element Call
    /// maps it (matrix-js-sdk `RTCEncryptionManager`: the sender's membership decides, the
    /// `member.id` of the key message alone does not; Element Call puts a random one there):
    /// - a legacy membership (`call.member` state event) of that device: "@user:server:DEVICE";
    /// - the same identity when it is already in LiveKit and its membership has not been read yet;
    /// - the hashed identity of `memberId` when someone with it is in LiveKit (a membership of the
    ///   newer kind, which only Element Call reads; the hash covers the sender's user id, so
    ///   nobody can claim someone else's identity with it).
    /// Empty: keep the key until the membership or the participant shows up.
    static func keyIdentities(userId: String, deviceId: String, memberId: String?,
                              legacyMember: Bool, liveKit: Set<String>) -> [String] {
        var result: [String] = []
        let legacy = CallDevice(userId: userId, deviceId: deviceId).identity
        if legacyMember || liveKit.contains(legacy) { result.append(legacy) }
        if let memberId, !memberId.isEmpty {
            let hashed = rtcBackendIdentity(userId: userId, deviceId: deviceId, memberId: memberId)
            if hashed != legacy, liveKit.contains(hashed) { result.append(hashed) }
        }
        return result
    }

    /// The devices the SDK could not send to (`SendToDeviceOutcome.failures`, user id -> device
    /// ids): unknown to it, or encrypting for them failed. The send itself did not throw.
    static func failedDevices(_ failures: [String: [String]]) -> Set<CallDevice> {
        var result = Set<CallDevice>()
        for (userId, deviceIds) in failures {
            for deviceId in deviceIds { result.insert(CallDevice(userId: userId, deviceId: deviceId)) }
        }
        return result
    }

    /// The member devices behind LiveKit identities of the legacy kind (to send our key to them again).
    static func devices(for identities: [String], in members: [CallDevice]) -> [CallDevice] {
        let wanted = Set(identities)
        return Set(members).filter { wanted.contains($0.identity) }.sorted()
    }

    // MARK: Key slots

    /// The slot for a new key. Element Call counts up (0, 1, 2 ... 255, 0) and keeps encrypting
    /// with the old slot until the others have the new key. LiveKit's Swift SDK 2.18 encrypted every
    /// frame with slot 0, whatever index was set (fixed in 2.19), so with `senderFollowsKeyIndex`
    /// off a new key has to replace slot 0, or the old key would stay in use.
    static func nextKeyIndex(after current: Int32, senderFollowsKeyIndex: Bool) -> Int32 {
        guard senderFollowsKeyIndex else { return 0 }
        return (current + 1) % keyRingSize
    }

    /// How long a new key waits after sending before it encrypts. With one slot the old key is
    /// gone at the others the moment the new one arrives, so waiting would only make the gap longer.
    static func useDelayMs(senderFollowsKeyIndex: Bool) -> UInt64 {
        senderFollowsKeyIndex ? useKeyDelayMs : 0
    }

    /// A key that could not be sent goes out again after 5, 10, 20 s, then every 30 s (the
    /// membership check would retry it then anyway).
    static func resendDelayMs(failures: Int) -> UInt64 {
        guard failures > 0 else { return 0 }
        return min(30_000, 5_000 << UInt64(min(failures - 1, 3)))
    }

    // MARK: What the call header shows

    enum Encryption: Equatable {
        /// The room is not encrypted: the media is not either.
        case off
        /// Encrypted, and a key has arrived from everyone in the call.
        case on
        /// Encrypted, but the keys of this many devices have not arrived yet (cannot hear or see them).
        case waiting(Int)
    }

    /// `remote` are the LiveKit identities of the others in the call (your own other devices
    /// too), `keysFrom` the identities whose key has arrived.
    static func encryption(roomEncrypted: Bool, remote: [String], keysFrom: Set<String>) -> Encryption {
        guard roomEncrypted else { return .off }
        let missing = Set(remote).subtracting(keysFrom).count
        return missing == 0 ? .on : .waiting(missing)
    }

    static func title(_ encryption: Encryption) -> String {
        switch encryption {
        case .off: return "Not encrypted"
        case .on: return "End-to-end encrypted"
        case .waiting: return "Encrypted, keys missing"
        }
    }

    static func detail(_ encryption: Encryption) -> String {
        switch encryption {
        case .off: return "This room is not encrypted, so the call is not either."
        case .on: return "Only the devices in this call can hear and see it. Everyone's key has arrived."
        case .waiting(let count):
            let devices = count == 1 ? "1 device" : "\(count) devices"
            return "Only the devices in this call can hear and see it. Waiting for the key of \(devices); until it arrives you cannot hear or see it."
        }
    }
}

/// The media keys others sent us, kept per device and key slot (newest wins), so each can be set
/// for every LiveKit identity it belongs to, also when the membership or the participant shows
/// up after the key (Element Call holds such keys too). Bounded.
struct ReceivedKeyStore {
    struct Entry: Equatable {
        let userId: String
        let deviceId: String
        let memberId: String?
        let index: Int32
        let key: Data
        var installedFor: Set<String> = []
        /// Arrival order, to tell keys of an earlier membership of the device from newer ones.
        var seq = 0
        /// When the sender sent it (`sent_ts` of the key message, the sender's clock): the explicit
        /// generation of a key. Element Call and Diddy send it; nil for senders that do not.
        var sentTs: UInt64? = nil
        /// How many membership changes of its device had been seen when it arrived. `sent_ts`
        /// orders keys only within one such generation: a device clock set back between two
        /// memberships must not make the new membership's key lose to the old one (Q6).
        var epoch = 0
        /// Sent for an earlier membership of its device (it left, or left and joined again): it
        /// no longer counts as "their key arrived", or a lost new key would never be noticed.
        var stale = false
    }

    struct Install: Equatable {
        let identity: String
        let index: Int32
        let key: Data
    }

    static let defaultLimit = 256
    /// Clocks differ: a key sent up to this long before a membership's `created_ts` may still be
    /// that membership's (`created_ts` can be the server's time when the content has none).
    static let generationSlackMs: UInt64 = 5_000

    let limit: Int
    private(set) var entries: [Entry] = []
    private var nextSeq = 1
    /// Per legacy member device seen in the call: the `created_ts` of its membership (nil: not in
    /// the call), and the newest key that had arrived when that membership was first seen (`seq`).
    private var generations: [CallDevice: (createdTs: UInt64?, firstSeq: Int, epoch: Int)] = [:]

    init(limit: Int = ReceivedKeyStore.defaultLimit) { self.limit = limit }

    /// A key arrived: replaces the one of the same device and slot, the oldest goes beyond `limit`.
    mutating func add(userId: String, deviceId: String, memberId: String?, index: Int32, key: Data, sentTs: UInt64? = nil) {
        let device = CallDevice(userId: userId, deviceId: deviceId)
        var entry = Entry(userId: userId, deviceId: deviceId, memberId: memberId, index: index, key: key,
                          seq: nextSeq, sentTs: sentTs, epoch: generations[device]?.epoch ?? 0)
        // The device's membership is known: a key with its own time is placed at once (one sent
        // before that membership was created is an earlier one's). Without a membership (yet),
        // or without a time, it waits for the next look.
        if sentTs != nil, let createdTs = generations[device]?.createdTs {
            entry.stale = Self.isStale(entry, createdTs: createdTs, firstSeq: nil)
        }
        // A late key must not push out the one already there for the same slot (Q6): after a
        // rejoin the new key of slot 0 may arrive first and the old one later.
        if let existing = entries.first(where: { $0.userId == userId && $0.deviceId == deviceId && $0.index == index }),
           !Self.replaces(entry, existing) {
            return
        }
        entries.removeAll { $0.userId == userId && $0.deviceId == deviceId && $0.index == index }
        entries.append(entry)
        nextSeq += 1
        if entries.count > limit { entries.removeFirst(entries.count - limit) }
    }

    /// Whether `incoming` takes the slot of `existing` (same device and slot):
    /// - a key of an earlier membership never replaces one of the current membership;
    /// - within one membership generation (no change of the device's membership seen between the
    ///   two arrivals) and with both times known, a key sent earlier never replaces one sent later;
    /// - otherwise the newest arrival wins, as on main and in Element Call: across an observed
    ///   leave and rejoin the newer generation's key wins, whatever the sender's clock said (Q6).
    static func replaces(_ incoming: Entry, _ existing: Entry) -> Bool {
        if incoming.stale, !existing.stale { return false }
        if incoming.epoch == existing.epoch, let new = incoming.sentTs, let old = existing.sentTs, new < old { return false }
        return true
    }

    /// Whether a key belongs to an earlier membership of its device than the one with `createdTs`
    /// (nil: the device is not in the call; then every key of it is old).
    /// - With `sent_ts` (the explicit generation) the times decide: sent before the membership was
    ///   created (beyond the clock slack) is old, sent after it is this membership's, whatever
    ///   order the key and the membership were read in.
    /// - Without it, only a key that had arrived before the previous membership was first seen
    ///   (`firstSeq`) is surely old. Any other key may be the new one: it counts, and LiveKit's
    ///   decryption state (KeyDecryption) tells whether it really works.
    static func isStale(_ entry: Entry, createdTs: UInt64?, firstSeq: Int?) -> Bool {
        guard let createdTs else { return true }
        if let sent = entry.sentTs { return sent &+ generationSlackMs < createdTs }
        guard let firstSeq else { return entry.stale }
        return entry.seq <= firstSeq
    }

    /// The legacy call memberships of the room as read now (device -> `created_ts`). When a
    /// device's membership changed (it left, or left and joined again with another `created_ts`),
    /// its keys are placed again (`isStale`). A read that still shows the old membership while a
    /// new key has arrived (the state lags behind the to-device message) does not make that key
    /// the old membership's.
    mutating func observe(members: [CallDevice: UInt64]) {
        let newest = nextSeq - 1
        for device in Set(generations.keys).union(members.keys) {
            let now = members[device]
            let seen = generations[device]
            if let seen, seen.createdTs == now { continue }
            for position in entries.indices
                where entries[position].userId == device.userId && entries[position].deviceId == device.deviceId {
                entries[position].stale = Self.isStale(entries[position], createdTs: now, firstSeq: seen?.firstSeq)
            }
            generations[device] = (now, newest, (seen?.epoch ?? 0) + 1)
        }
    }

    /// The keys to set now (each identity once per key, oldest key first), marked as set. A key of
    /// an earlier membership is set only into a slot that holds no key of the current membership
    /// for that identity (Q6): it may still decrypt when a sender's clock is far off, but it never
    /// replaces a valid one. It does not count in `keysFrom`.
    mutating func installs(legacyMembers: Set<CallDevice>, liveKit: Set<String>) -> [Install] {
        var result: [Install] = []
        for position in entries.indices {
            let entry = entries[position]
            let device = CallDevice(userId: entry.userId, deviceId: entry.deviceId)
            let identities = CallKeyLogic.keyIdentities(
                userId: entry.userId, deviceId: entry.deviceId, memberId: entry.memberId,
                legacyMember: legacyMembers.contains(device), liveKit: liveKit
            )
            for identity in identities where !entry.installedFor.contains(identity) {
                let slot = SlotKey(identity: identity, index: entry.index)
                if entry.stale, let held = slots[slot], !held.stale, held.seq != entry.seq { continue }
                entries[position].installedFor.insert(identity)
                slots[slot] = (entry.seq, entry.stale)
                result.append(Install(identity: identity, index: entry.index, key: entry.key))
            }
        }
        return result
    }

    private struct SlotKey: Hashable {
        let identity: String
        let index: Int32
    }

    /// What was set last per LiveKit identity and slot: which entry, and whether it was stale then.
    private var slots: [SlotKey: (seq: Int, stale: Bool)] = [:]

    /// Every identity a key of its current membership has been set for.
    var keysFrom: Set<String> {
        entries.reduce(into: Set<String>()) { if !$1.stale { $0.formUnion($1.installedFor) } }
    }

    /// Devices behind hashed identities that are in LiveKit now. Their membership (the newer kind)
    /// is not readable here, but the key they sent and the identity the voice server gave them
    /// show they are in this call: they get our key too.
    func hashedDevices(liveKit: Set<String>) -> Set<CallDevice> {
        var result = Set<CallDevice>()
        for entry in entries {
            let device = CallDevice(userId: entry.userId, deviceId: entry.deviceId)
            guard let memberId = entry.memberId, !memberId.isEmpty else { continue }
            let hashed = CallKeyLogic.rtcBackendIdentity(userId: entry.userId, deviceId: entry.deviceId, memberId: memberId)
            if hashed != device.identity, liveKit.contains(hashed) { result.insert(device) }
        }
        return result
    }
}

/// LiveKit's own word on the keys (`E2EEState` of each remote track): a track that decrypts means
/// we have the slot its sender uses now; `missing_key` / `decryption_failed` mean we do not, even
/// when a key of theirs is set (a rotation's key message got lost, or a key was placed in the
/// wrong membership). For legacy identities, whose key messages carry no membership of their own,
/// this decides what the call header shows and whom the key recovery asks.
struct KeyDecryption {
    enum State: Equatable { case decrypting, failing, unknown }

    private var tracks: [String: [String: State]] = [:]

    /// A remote track's E2EE state changed.
    mutating func update(identity: String, track: String, state: State) {
        if state == .unknown {
            tracks[identity]?[track] = nil
            if tracks[identity]?.isEmpty == true { tracks[identity] = nil }
        } else {
            tracks[identity, default: [:]][track] = state
        }
    }

    /// Forgets participants that left.
    mutating func retain(_ remote: Set<String>) {
        tracks = tracks.filter { remote.contains($0.key) }
    }

    var failing: Set<String> { Set(tracks.filter { $0.value.values.contains(.failing) }.keys) }
    var decrypting: Set<String> { Set(tracks.filter { $0.value.values.contains(.decrypting) }.keys) }

    /// Whose media we can really decrypt: a key of their current membership set, or a track that
    /// decrypts; never someone with a track LiveKit cannot decrypt.
    func usable(keysFrom: Set<String>) -> Set<String> {
        keysFrom.union(decrypting).subtracting(failing)
    }
}

/// Notices people whose media key does not arrive: you neither hear nor see them until it does.
/// Logged once per device after `delay`, with the identities whose keys did arrive, so a lost key
/// message and an identity that does not match the key's sender can be told apart in the
/// diagnostics log. `waiting` drives KeyRecovery.
struct MissingKeyWatch {
    static let defaultDelay: TimeInterval = 10

    let delay: TimeInterval
    private var since: [String: TimeInterval] = [:]
    private var reported: Set<String> = []

    init(delay: TimeInterval = MissingKeyWatch.defaultDelay) { self.delay = delay }

    /// `remote` are the LiveKit identities in the call now, `keysFrom` those whose key arrived.
    /// Returns the identities missing a key for `delay` (each once) and reported ones whose key
    /// has arrived since.
    /// Returns the identities missing a key for `delay` (each once), all identities missing one
    /// for `delay` or longer (`waiting`), and reported ones whose key has arrived since.
    mutating func update(remote: Set<String>, keysFrom: Set<String>, now: TimeInterval) -> (missing: [String], waiting: [String], arrived: [String]) {
        let notYet = remote.subtracting(keysFrom)
        since = since.filter { notYet.contains($0.key) }
        var missing: [String] = []
        var waiting: [String] = []
        for identity in notYet.sorted() {
            let start = since[identity] ?? now
            since[identity] = start
            guard now - start >= delay else { continue }
            waiting.append(identity)
            if !reported.contains(identity) {
                reported.insert(identity)
                missing.append(identity)
            }
        }
        let arrived = reported.intersection(keysFrom).sorted()
        // Left the call: a later return is watched afresh.
        reported = reported.subtracting(keysFrom).intersection(remote)
        return (missing, waiting, arrived)
    }

    /// Identities whose key is missing, but not yet for `delay`, with when they will be: the call
    /// looks again then, also when nothing else happens in the call (no 30 s wait).
    func pendingChecks(now: TimeInterval) -> [String: TimeInterval] {
        since.compactMapValues { start in start + delay > now ? start + delay : nil }
    }
}

/// What can be done about a key that does not arrive. Element Call cannot be asked for a key:
/// it sends its key when a membership appears or changes its `created_ts` (matrix-js-sdk
/// `RTCEncryptionManager` treats that as a rejoin), and never again otherwise. So, for someone
/// whose key is missing (MissingKeyWatch):
/// 1. our own key goes to their device once more (their key message may be lost the other way too);
/// 2. our membership is sent anew with a fresh `created_ts`, which every Element Call and Diddy
///    in the call answers with its key. At most `maxAnnounces` times per call, `gap` apart.
struct KeyRecovery {
    static let defaultGap: TimeInterval = 60
    static let defaultMaxAnnounces = 3

    let gap: TimeInterval
    let maxAnnounces: Int
    private(set) var announces = 0
    private var last: TimeInterval?

    init(gap: TimeInterval = KeyRecovery.defaultGap, maxAnnounces: Int = KeyRecovery.defaultMaxAnnounces) {
        self.gap = gap
        self.maxAnnounces = maxAnnounces
    }

    /// Whether to send our membership anew now, with `waiting` people missing a key for a while.
    mutating func shouldAnnounce(waiting: Int, now: TimeInterval) -> Bool {
        guard waiting > 0, announces < maxAnnounces else { return false }
        if let last, now - last < gap { return false }
        announces += 1
        last = now
        return true
    }
}

/// Media keys that did not reach a device (the send threw, or the SDK listed the device under
/// `SendToDeviceOutcome.failures`), kept with the key and slot that was meant for it, so the retry
/// sends exactly that key. The normal distribution would skip a device that is already marked as
/// served (the key recovery's resend goes to such devices).
struct KeyResendQueue {
    struct Pending: Hashable {
        let key: Data
        let index: Int32
    }

    struct Batch: Equatable {
        let key: Data
        let index: Int32
        let devices: [CallDevice]
    }

    private(set) var pending: [CallDevice: Pending] = [:]

    var isEmpty: Bool { pending.isEmpty }

    /// Not delivered: try again with this key (a newer key for the device replaces an older one).
    mutating func failed(_ devices: Set<CallDevice>, key: Data, index: Int32) {
        for device in devices { pending[device] = Pending(key: key, index: index) }
    }

    /// Delivered: nothing to retry for these with this key.
    mutating func served(_ devices: Set<CallDevice>, key: Data) {
        for device in devices where pending[device]?.key == key { pending[device] = nil }
    }

    /// Takes what to send again now, one batch per key: only devices still in the call, only keys
    /// still in use (`validKeys`: the current key, and one being rolled out). The rest is dropped:
    /// a device that left needs nothing, and a newer key goes to everyone with its rollout.
    mutating func take(members: Set<CallDevice>, validKeys: [Data]) -> [Batch] {
        var groups: [Pending: [CallDevice]] = [:]
        for (device, item) in pending where members.contains(device) && validKeys.contains(item.key) {
            groups[item, default: []].append(device)
        }
        pending = [:]
        return groups.map { Batch(key: $0.key.key, index: $0.key.index, devices: $0.value.sorted()) }
            .sorted { $0.index < $1.index }
    }
}

/// A key rotation that is due because a device that had our key left (or left and joined again).
///
/// - The new key is fixed once made: its bytes and slot stay the same on every retry, and the
///   devices it was sent to are remembered with the membership they had (R6). A homeserver that
///   took a send whose answer got lost must never see other bytes for the same slot.
/// - It is replaced deliberately only when a device it was sent to left in turn (that device may
///   hold it); the replacement goes into the next slot. Slots are never reused for other bytes
///   until the ring wraps.
/// - Until the new key is in use the departed device could still decrypt us. After `pauseAfterMs`
///   without that, sending pauses (R2): our active slot gets a random key nobody has, and the
///   rotation is retried every `retryMs`. Using the new key ends the pause; a device that comes
///   back (the rotation is no longer needed) gets the real key back into the slot.
struct KeyRotation {
    static let pauseAfterMs: UInt64 = 4_000
    static let retryMs: UInt64 = 5_000

    struct Pending: Equatable {
        let key: Data
        let index: Int32
        /// Devices it was sent to (also when the send failed: it may have arrived), with the
        /// `created_ts` of their membership then.
        var sentTo: [CallDevice: UInt64] = [:]
        /// Devices it surely reached.
        var served: Set<CallDevice> = []
    }

    private(set) var pending: Pending?
    /// Since when (ms) a rotation is needed and not done.
    private(set) var neededSince: UInt64?
    /// The newest slot handed out (in use or pending).
    private(set) var lastIndex: Int32

    init(currentIndex: Int32) { lastIndex = currentIndex }

    var isNeeded: Bool { neededSince != nil }

    /// A rotation is needed from `now` on; true when it was not before (start the deadline then).
    mutating func needed(now: UInt64) -> Bool {
        guard neededSince == nil else { return false }
        neededSince = now
        return true
    }

    func shouldPause(now: UInt64) -> Bool {
        guard let neededSince else { return false }
        return now >= neededSince && now - neededSince >= Self.pauseAfterMs
    }

    /// The pending key for `members`, made with `newKey` when there is none or the one there may
    /// be held by a device that left since it was sent. `replaced` tells which.
    mutating func prepare(members: [CallDevice: UInt64], senderFollowsKeyIndex: Bool,
                          newKey: () throws -> Data) rethrows -> (pending: Pending, replaced: Bool) {
        if let pending, !pending.sentTo.contains(where: { members[$0.key] != $0.value }) {
            return (pending, false)
        }
        let replaced = pending != nil
        let index = CallKeyLogic.nextKeyIndex(after: lastIndex, senderFollowsKeyIndex: senderFollowsKeyIndex)
        let made = Pending(key: try newKey(), index: index)
        lastIndex = index
        pending = made
        return (made, replaced)
    }

    /// Who still needs the pending key: members it did not surely reach.
    func unserved(_ members: [CallDevice: UInt64]) -> [CallDevice] {
        guard let pending else { return [] }
        return members.keys.filter { !pending.served.contains($0) }.sorted()
    }

    /// A send of the pending key `key` went out: `tried` it may have reached, `served` it reached.
    mutating func sent(key: Data, tried: Set<CallDevice>, served: Set<CallDevice>, members: [CallDevice: UInt64]) {
        guard pending?.key == key else { return }
        for device in tried { pending?.sentTo[device] = members[device] }
        pending?.served.formUnion(served)
    }

    /// The pending key may still be used with the memberships as they are now: everyone it was
    /// sent to still has the membership it had then (Android `candidateStillValid`). A recipient
    /// that left during the rotation may hold it: it is replaced, never activated (Q5).
    func stillValid(members: [CallDevice: UInt64]) -> Bool {
        guard let pending else { return false }
        return pending.sentTo.allSatisfy { members[$0.key] == $0.value }
    }

    /// The pending key may be used: it reached someone, or there is nobody to send it to.
    func canActivate(members: [CallDevice: UInt64]) -> Bool {
        guard let pending else { return false }
        let present = Set(members.keys)
        return !pending.served.isDisjoint(with: present) || present.isSubset(of: pending.served)
    }

    /// The pending key is in use now.
    mutating func activated() {
        pending = nil
        neededSince = nil
    }

    /// No rotation is needed any more (the device came back with the same membership). The
    /// pending key's slot stays used up.
    mutating func dropped() {
        pending = nil
        neededSince = nil
    }

    /// The retry delay for key sends: the back-off of `CallKeyLogic.resendDelayMs`, at most
    /// `retryMs` while a rotation is due.
    func resendDelayMs(failures: Int) -> UInt64 {
        let delay = CallKeyLogic.resendDelayMs(failures: failures)
        return isNeeded ? min(delay, Self.retryMs) : delay
    }
}
