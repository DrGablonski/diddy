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

    private static func number(_ value: Any?) -> UInt64? {
        guard let number = value as? NSNumber else { return nil }
        let double = number.doubleValue
        guard double.isFinite, double >= 0, double < 1.8e19 else { return nil }
        return UInt64(double)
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

    let limit: Int
    private(set) var entries: [Entry] = []
    private var nextSeq = 1
    /// Per legacy member device seen in the call: the `created_ts` of its membership when it was
    /// last looked at (nil: it was not in the call then), and the newest key that had arrived by
    /// then (`seq`). Those keys belong to that membership, or to an earlier one.
    private var generations: [CallDevice: (createdTs: UInt64?, seq: Int)] = [:]

    init(limit: Int = ReceivedKeyStore.defaultLimit) { self.limit = limit }

    /// A key arrived: replaces the one of the same device and slot, the oldest goes beyond `limit`.
    mutating func add(userId: String, deviceId: String, memberId: String?, index: Int32, key: Data) {
        entries.removeAll { $0.userId == userId && $0.deviceId == deviceId && $0.index == index }
        entries.append(Entry(userId: userId, deviceId: deviceId, memberId: memberId, index: index, key: key, seq: nextSeq))
        nextSeq += 1
        if entries.count > limit { entries.removeFirst(entries.count - limit) }
    }

    /// The legacy call memberships of the room as read now (device -> `created_ts`). When a
    /// device's membership changed since the last look (it left, or left and joined again with
    /// another `created_ts`), the keys that had arrived by that last look become stale: they
    /// belong to the old membership. Keys that came after it may already be the new one's and stay.
    mutating func observe(members: [CallDevice: UInt64]) {
        let newest = nextSeq - 1
        for device in Set(generations.keys).union(members.keys) {
            let now = members[device]
            if let seen = generations[device], seen.createdTs != now {
                for position in entries.indices
                    where entries[position].userId == device.userId && entries[position].deviceId == device.deviceId
                    && entries[position].seq <= seen.seq {
                    entries[position].stale = true
                }
            }
            generations[device] = (now, newest)
        }
    }

    /// The keys to set now (each identity once per key, oldest key first), marked as set.
    mutating func installs(legacyMembers: Set<CallDevice>, liveKit: Set<String>) -> [Install] {
        var result: [Install] = []
        for position in entries.indices where !entries[position].stale {
            let entry = entries[position]
            let device = CallDevice(userId: entry.userId, deviceId: entry.deviceId)
            let identities = CallKeyLogic.keyIdentities(
                userId: entry.userId, deviceId: entry.deviceId, memberId: entry.memberId,
                legacyMember: legacyMembers.contains(device), liveKit: liveKit
            )
            for identity in identities where !entry.installedFor.contains(identity) {
                entries[position].installedFor.insert(identity)
                result.append(Install(identity: identity, index: entry.index, key: entry.key))
            }
        }
        return result
    }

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
