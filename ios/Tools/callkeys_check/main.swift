// Checks for the call media key rules (Diddy/Call/CallKeyLogic.swift). Foundation only.
// Run from the ios folder:
//   swiftc -swift-version 5 Diddy/Call/CallKeyLogic.swift Tools/callkeys_check/main.swift -o /tmp/callkeys_check && /tmp/callkeys_check
import Foundation

var failures = 0
func check(_ condition: Bool, _ message: String, line: Int = #line) {
    if !condition { failures += 1; print("FAIL (line \(line)): \(message)") }
}
typealias K = CallKeyLogic

let now: UInt64 = 1_800_000_000_000
let hour: UInt64 = 60 * 60 * 1000

func membership(device: String = "DEV", created: UInt64? = nil, expires: UInt64? = nil,
                application: String = "m.call", callId: String = "", scope: String? = "m.room",
                focus: String? = #"{"type":"livekit","focus_selection":"oldest_membership"}"#,
                preferred: String = #"[{"type":"livekit","livekit_service_url":"https://lk.hs"}]"#) -> String {
    var parts = [
        #""application":"\#(application)""#,
        #""call_id":"\#(callId)""#,
        #""device_id":"\#(device)""#,
        #""foci_preferred":\#(preferred)"#,
    ]
    if let scope { parts.append(#""scope":"\#(scope)""#) }
    if let focus { parts.append(#""focus_active":\#(focus)"#) }
    if let created { parts.append(#""created_ts":\#(created)"#) }
    if let expires { parts.append(#""expires":\#(expires)"#) }
    return "{" + parts.joined(separator: ",") + "}"
}

func event(_ sender: String, _ device: String, content: String? = nil, stateKey: String? = nil,
           ts: UInt64? = now - 1000) -> CallMemberEvent {
    CallMemberEvent(sender: sender, stateKey: stateKey ?? "_\(sender)_\(device)_m.call",
                    contentJson: content ?? membership(device: device), timestamp: ts)
}

let alice = CallDevice(userId: "@alice:hs", deviceId: "A1")
let bob = CallDevice(userId: "@bob:hs", deviceId: "B1")
let meDesk = CallDevice(userId: "@me:hs", deviceId: "DESK")
let mePhone = CallDevice(userId: "@me:hs", deviceId: "PHONE")

// MARK: Memberships

check(alice.identity == "@alice:hs:A1", "LiveKit identity of a legacy member")
let live = K.member(of: event("@alice:hs", "A1"), now: now)
check(live?.device == alice && live?.createdTs == now - 1000, "live membership, created at the event time")
check(K.member(of: event("@alice:hs", "A1", content: "{}"), now: now) == nil, "empty content = left")
check(K.member(of: event("@alice:hs", "A1", content: "not json"), now: now) == nil, "garbage")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", application: "m.other")), now: now) == nil, "other application")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", callId: "abc")), now: now) == nil, "other call in the room")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", scope: "m.user")), now: now) == nil, "other scope")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", scope: nil)), now: now) != nil, "no scope means the room")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "")), now: now) == nil, "no device")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", focus: #"{"type":"jitsi"}"#)), now: now) == nil, "other focus")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", focus: nil)), now: now) != nil, "no active focus, LiveKit preferred")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", focus: nil, preferred: #"[{"type":"jitsi"}]"#)), now: now) == nil, "no LiveKit focus at all")

// expiry: created_ts (or the event time) + expires (4 h by default)
check(K.member(of: event("@alice:hs", "A1", ts: now - 4 * hour - 1), now: now) == nil, "expired after the default 4 h")
check(K.member(of: event("@alice:hs", "A1", ts: now - 4 * hour + 1000), now: now) != nil, "still live just before 4 h")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", created: now - 2 * hour, expires: hour)), now: now) == nil, "own expiry ran out")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", created: now - 5 * hour, expires: 6 * hour)), now: now)?.createdTs == now - 5 * hour,
      "refreshed membership: created_ts counts, expires grew")
check(K.member(of: event("@alice:hs", "A1", ts: nil), now: now) == nil, "no time at all (stripped state)")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", created: now - hour), ts: nil), now: now) != nil, "created_ts without event time")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "A1", created: now, expires: UInt64.max)), now: now) != nil, "huge expiry does not overflow")

// whose membership it is
check(K.member(of: event("@mallory:hs", "A1", stateKey: "_@alice:hs_A1_m.call"), now: now) == nil, "someone else's state key")
check(K.member(of: event("@alice:hs", "A1", stateKey: "@alice:hs_A1"), now: now) != nil, "state key without underscore prefix")
check(K.member(of: event("@alice:hs", "A1", stateKey: "@alice:hs"), now: now) != nil, "user id as state key")
check(K.member(of: event("@alice:hs", "A1", stateKey: "@alice:hs.evil_A1"), now: now) == nil, "a longer user id is someone else")
check(K.member(of: event("alice", "A1", stateKey: "alice"), now: now) == nil, "no user id")
check(K.member(of: event("@alice:hs", "A1", content: membership(device: "X9")), now: now)?.device == CallDevice(userId: "@alice:hs", deviceId: "X9"),
      "the device comes from the content, the user from the sender")

let members = K.members([
    event("@alice:hs", "A1"),
    event("@bob:hs", "B1", content: "{}"),
    event("@me:hs", "DESK"),
    event("@me:hs", "PHONE", ts: now - 5 * hour),
    event("@alice:hs", "A1", stateKey: "@alice:hs_A1", ts: now - 500),
], now: now)
check(members == [alice: now - 500, meDesk: now - 1000], "left, expired and duplicate devices (newer wins)")

// MARK: Who gets the key

let everyone = [alice, bob, meDesk, mePhone]
let toPhone = K.recipients(everyone, excluding: mePhone)
check(toPhone == ["@alice:hs": ["A1"], "@bob:hs": ["B1"], "@me:hs": ["DESK"]], "everyone but this device, own computer included (1.11.0)")
check(K.recipients([alice, alice], excluding: mePhone) == ["@alice:hs": ["A1"]], "each device once")
check(K.recipients([mePhone], excluding: mePhone).isEmpty, "alone: nobody")
check(K.recipients([meDesk, mePhone, CallDevice(userId: "@me:hs", deviceId: "IPAD")], excluding: mePhone)["@me:hs"] == ["DESK", "IPAD"], "several own devices, sorted")

// a LiveKit participant without a membership is not in `members`, so it never gets the key
let liveKitOnly = CallDevice(userId: "@eve:hs", deviceId: "E1")
check(K.recipients(Array(members.keys), excluding: mePhone)["@eve:hs"] == nil && members[liveKitOnly] == nil, "no membership, no key")

// MARK: Rotation

let shared: [CallDevice: UInt64] = [alice: 10, bob: 20, meDesk: 30]
check(!K.needsNewKey(sharedWith: shared, members: shared), "nobody left")
check(!K.needsNewKey(sharedWith: shared, members: shared.merging([mePhone: 40]) { a, _ in a }), "someone joined: no new key")
check(K.needsNewKey(sharedWith: shared, members: [alice: 10, meDesk: 30]), "bob left")
check(K.needsNewKey(sharedWith: shared, members: [alice: 10, bob: 99, meDesk: 30]), "bob left and came back")
check(K.needsNewKey(sharedWith: shared, members: [alice: 10, bob: 20]), "own computer left: new key too")
check(!K.needsNewKey(sharedWith: [:], members: shared), "first key: nothing to rotate")
check(K.waitingForKey(sharedWith: shared, members: shared.merging([mePhone: 40]) { a, _ in a }) == [mePhone], "the new device gets the current key")
check(K.waitingForKey(sharedWith: [:], members: [bob: 1, alice: 2]) == [alice, bob], "first key: everyone, sorted")
check(K.waitingForKey(sharedWith: shared, members: [alice: 10, bob: 99]) == [bob], "came back: needs it again")
check(K.waitingForKey(sharedWith: shared, members: shared).isEmpty, "everyone has it")

// key slots: LiveKit 2.18 encrypts with slot 0 only, so a new key replaces it, without delay
check(K.nextKeyIndex(after: 0, senderFollowsKeyIndex: false) == 0, "2.18: always slot 0")
check(K.nextKeyIndex(after: 7, senderFollowsKeyIndex: false) == 0, "2.18: back to slot 0")
check(K.useDelayMs(senderFollowsKeyIndex: false) == 0, "2.18: used right away")
check(K.nextKeyIndex(after: 0, senderFollowsKeyIndex: true) == 1, "Element Call: next slot")
check(K.nextKeyIndex(after: 255, senderFollowsKeyIndex: true) == 0, "Element Call: wraps at 256")
check(K.useDelayMs(senderFollowsKeyIndex: true) == 1000, "Element Call: 1 s before use")

// MARK: Call header

check(K.encryption(roomEncrypted: false, remote: ["@a:hs:A"], keysFrom: []) == .off, "unencrypted room")
check(K.encryption(roomEncrypted: true, remote: [], keysFrom: []) == .on, "alone and encrypted")
check(K.encryption(roomEncrypted: true, remote: ["@a:hs:A", "@me:hs:DESK"], keysFrom: ["@a:hs:A", "@me:hs:DESK", "@gone:hs:G"]) == .on, "all keys there")
check(K.encryption(roomEncrypted: true, remote: ["@a:hs:A", "@b:hs:B", "@b:hs:B"], keysFrom: ["@a:hs:A"]) == .waiting(1), "one key missing, counted per device")
check(K.title(.off) == "Not encrypted" && K.title(.on) == "End-to-end encrypted", "titles")
check(K.detail(.waiting(1)).contains("1 device;") && K.detail(.waiting(2)).contains("2 devices"), "detail counts devices")

// MARK: Keys that do not arrive

var keyWatch = MissingKeyWatch(delay: 10)
var seen = keyWatch.update(remote: ["@a:hs:A", "@b:hs:B"], keysFrom: ["@a:hs:A"], now: 0)
check(seen.missing.isEmpty && seen.arrived.isEmpty, "nothing reported at once")
seen = keyWatch.update(remote: ["@a:hs:A", "@b:hs:B"], keysFrom: ["@a:hs:A"], now: 9.9)
check(seen.missing.isEmpty, "not before the delay")
seen = keyWatch.update(remote: ["@a:hs:A", "@b:hs:B"], keysFrom: ["@a:hs:A"], now: 10)
check(seen.missing == ["@b:hs:B"], "missing after the delay")
seen = keyWatch.update(remote: ["@a:hs:A", "@b:hs:B"], keysFrom: ["@a:hs:A"], now: 30)
check(seen.missing.isEmpty, "reported once only")
seen = keyWatch.update(remote: ["@a:hs:A", "@b:hs:B"], keysFrom: ["@a:hs:A", "@b:hs:B"], now: 31)
check(seen.arrived == ["@b:hs:B"] && seen.missing.isEmpty, "a late key is reported as arrived")
seen = keyWatch.update(remote: ["@a:hs:A", "@b:hs:B"], keysFrom: ["@a:hs:A", "@b:hs:B"], now: 32)
check(seen.arrived.isEmpty, "arrived once only")
// somebody leaves before the delay and comes back: the wait starts again
seen = keyWatch.update(remote: ["@c:hs:C"], keysFrom: [], now: 40)
seen = keyWatch.update(remote: [], keysFrom: [], now: 45)
seen = keyWatch.update(remote: ["@c:hs:C"], keysFrom: [], now: 46)
check(seen.missing.isEmpty, "a return waits afresh")
seen = keyWatch.update(remote: ["@c:hs:C"], keysFrom: [], now: 56)
check(seen.missing == ["@c:hs:C"], "then reported")
// reported, left, came back without a key: reported again after the delay
seen = keyWatch.update(remote: [], keysFrom: [], now: 60)
seen = keyWatch.update(remote: ["@c:hs:C"], keysFrom: [], now: 61)
seen = keyWatch.update(remote: ["@c:hs:C"], keysFrom: [], now: 71)
check(seen.missing == ["@c:hs:C"], "reported again after leaving and returning")

check(seen.waiting == ["@c:hs:C"], "still waiting, for the recovery")
seen = keyWatch.update(remote: ["@c:hs:C"], keysFrom: [], now: 80)
check(seen.missing.isEmpty && seen.waiting == ["@c:hs:C"], "waiting stays listed, reported once")

// MARK: Whose key it is (matrix-js-sdk CallMembership.rtcBackendIdentity)

// Vectors from Node: sha256(JSON.stringify([user, device, member])) in unpadded base64.
check(K.rtcBackendIdentity(userId: "@alice:example.org", deviceId: "DEVICEID", memberId: "3f1c3c1e-1f3e-4d7a-9b8a-0f2a8c9b1d2e")
      == "Hv17V92NaaBkd2uOfahwTWtOt1RN0DeX5lJxYE/Jnhw", "hashed identity like Element Call")
check(K.rtcBackendIdentity(userId: "@b\u{F6}:x.y", deviceId: "DEV\"1", memberId: "a\\b\n")
      == "Jx+PbRjBUTR4xrK3iqdKcz1CFVcbzXZ3POcf1Bor8n0", "JSON escaping like JSON.stringify")
check(K.jsonString("a\u{01}") == #""a\u0001""#, "control characters as \\u00XX")

let hashedAlice = K.rtcBackendIdentity(userId: "@alice:hs", deviceId: "A1", memberId: "uuid-1")
check(K.keyIdentities(userId: "@alice:hs", deviceId: "A1", memberId: "uuid-1", legacyMember: true, liveKit: [])
      == ["@alice:hs:A1"], "legacy membership: @user:server:DEVICE, the random member id does not matter")
check(K.keyIdentities(userId: "@alice:hs", deviceId: "A1", memberId: "uuid-1", legacyMember: false, liveKit: ["@alice:hs:A1"])
      == ["@alice:hs:A1"], "membership not read yet, but in LiveKit with the legacy identity")
check(K.keyIdentities(userId: "@alice:hs", deviceId: "A1", memberId: "uuid-1", legacyMember: false, liveKit: [hashedAlice])
      == [hashedAlice], "newer membership: the hashed identity in LiveKit")
check(K.keyIdentities(userId: "@alice:hs", deviceId: "A1", memberId: "uuid-1", legacyMember: false, liveKit: []).isEmpty,
      "nothing known yet: hold the key")
check(K.keyIdentities(userId: "@eve:hs", deviceId: "A1", memberId: "uuid-1", legacyMember: false, liveKit: [hashedAlice]).isEmpty,
      "someone else's hashed identity cannot be claimed")
check(K.devices(for: ["@alice:hs:A1", hashedAlice, "@eve:hs:E1"], in: [alice, bob]) == [alice], "legacy identities to member devices")

var store = ReceivedKeyStore(limit: 3)
let k1 = Data([1]), k2 = Data([2]), k3 = Data([3])
store.add(userId: "@alice:hs", deviceId: "A1", memberId: "uuid-1", index: 0, key: k1)
check(store.installs(legacyMembers: [], liveKit: []).isEmpty, "held until a membership or participant shows up")
check(store.installs(legacyMembers: [alice], liveKit: []) == [ReceivedKeyStore.Install(identity: "@alice:hs:A1", index: 0, key: k1)],
      "installed once the membership is read")
check(store.installs(legacyMembers: [alice], liveKit: []).isEmpty, "set once only")
check(store.installs(legacyMembers: [alice], liveKit: [hashedAlice]) == [ReceivedKeyStore.Install(identity: hashedAlice, index: 0, key: k1)],
      "and for the hashed identity when it appears")
check(store.keysFrom == ["@alice:hs:A1", hashedAlice], "keys from both identities")
check(store.hashedDevices(liveKit: [hashedAlice]) == [alice] && store.hashedDevices(liveKit: []).isEmpty, "hashed member devices get our key")
store.add(userId: "@alice:hs", deviceId: "A1", memberId: "uuid-1", index: 0, key: k2)
check(store.installs(legacyMembers: [alice], liveKit: []) == [ReceivedKeyStore.Install(identity: "@alice:hs:A1", index: 0, key: k2)],
      "a new key in the same slot replaces the old one")
store.add(userId: "@alice:hs", deviceId: "A1", memberId: "uuid-1", index: 1, key: k3)
store.add(userId: "@bob:hs", deviceId: "B1", memberId: nil, index: 0, key: k3)
store.add(userId: "@bob:hs", deviceId: "B1", memberId: nil, index: 1, key: k3)
check(store.entries.count == 3 && store.entries.first?.index == 1 && store.entries.first?.userId == "@alice:hs", "bounded, oldest dropped")

// MARK: Recovery

var recovery = KeyRecovery(gap: 60, maxAnnounces: 2)
check(!recovery.shouldAnnounce(waiting: 0, now: 0), "nobody waiting: nothing")
check(recovery.shouldAnnounce(waiting: 1, now: 10), "first announcement")
check(!recovery.shouldAnnounce(waiting: 1, now: 69), "not within the gap")
check(recovery.shouldAnnounce(waiting: 1, now: 70), "again after the gap")
check(!recovery.shouldAnnounce(waiting: 1, now: 500), "bounded per call")
check(K.resendDelayMs(failures: 1) == 5000 && K.resendDelayMs(failures: 2) == 10_000
      && K.resendDelayMs(failures: 4) == 30_000 && K.resendDelayMs(failures: 50) == 30_000, "send retries back off to 30 s")

// MARK: A rejoin with a new key (S8, R7)

do {
    // A desktop with the legacy identity joins, sends its key, leaves, joins again with a new
    // membership; its new key is lost. The old key must not count as "their key arrived".
    // Times in ms like the real ones: memberships created at t1 and t2, keys carry `sent_ts`.
    let t1: UInt64 = 1_700_000_000_000, t2 = t1 + 60_000
    var keys = ReceivedKeyStore()
    let desk = CallDevice(userId: "@alice:hs", deviceId: "DESK")
    keys.observe(members: [desk: t1])
    keys.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: k1, sentTs: t1 + 200)
    _ = keys.installs(legacyMembers: [desk], liveKit: [desk.identity])
    keys.observe(members: [desk: t1])
    check(keys.keysFrom == [desk.identity], "first membership: its key counts")
    keys.observe(members: [desk: t1])
    check(keys.keysFrom == [desk.identity], "a refresh of the same membership changes nothing")
    keys.observe(members: [desk: t2])
    check(keys.keysFrom.isEmpty, "rejoined (new created_ts), new key lost: the identity is missing a key again")
    check(keys.installs(legacyMembers: [desk], liveKit: [desk.identity]).isEmpty, "the old key is not set again")
    keys.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 1, key: k2, sentTs: t2 + 100)
    _ = keys.installs(legacyMembers: [desk], liveKit: [desk.identity])
    keys.observe(members: [desk: t2])
    check(keys.keysFrom == [desk.identity], "the new membership's key counts")

    // left (observed), then back: everything from before the leave is old
    keys.observe(members: [:])
    keys.observe(members: [desk: t2 + 60_000])
    check(keys.keysFrom.isEmpty, "left and back: earlier keys do not count")

    // R7: the new key arrives before the new membership, and a further read still shows the old
    // membership (the state lags behind the to-device message). The next read must not take the
    // new key for the old membership's.
    var early = ReceivedKeyStore()
    early.observe(members: [desk: t1])
    early.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: k1, sentTs: t1 + 200)
    early.observe(members: [desk: t1])
    early.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 1, key: k2, sentTs: t2 + 50)
    early.observe(members: [desk: t1]) // the intermediate read: old membership, new key already here
    _ = early.installs(legacyMembers: [desk], liveKit: [desk.identity])
    early.observe(members: [desk: t2])
    check(early.keysFrom == [desk.identity], "the early new key counts after the intermediate read")
    check(early.entries.first(where: { $0.index == 1 })?.stale == false, "the new key is the new membership's")
    check(early.entries.first(where: { $0.index == 0 })?.stale == true, "the old key is the old membership's")
    check(early.entries.allSatisfy { !$0.installedFor.isEmpty }, "both keys are set (an old key in its own slot is harmless)")

    // within the clock slack a key counts for the new membership
    var slack = ReceivedKeyStore()
    slack.observe(members: [desk: t1])
    slack.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: k1, sentTs: t2 - 3_000)
    slack.observe(members: [desk: t2])
    _ = slack.installs(legacyMembers: [desk], liveKit: [desk.identity])
    check(slack.keysFrom == [desk.identity], "a sender clock a little behind: the key still counts")

    // a key with a time, arriving while the old membership is shown, is placed by its time at once
    var placed = ReceivedKeyStore()
    placed.observe(members: [desk: t2])
    placed.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: k1, sentTs: t1)
    _ = placed.installs(legacyMembers: [desk], liveKit: [desk.identity])
    check(placed.keysFrom.isEmpty, "a delayed key of an earlier membership does not count")

    // Without sent_ts the read order cannot tell: the same intermediate read keeps the key counted,
    // and LiveKit's decryption state (KeyDecryption) decides what is shown.
    var untimed = ReceivedKeyStore()
    untimed.observe(members: [desk: 100])
    untimed.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: k1)
    untimed.observe(members: [desk: 100])
    untimed.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 1, key: k2)
    untimed.observe(members: [desk: 100])
    _ = untimed.installs(legacyMembers: [desk], liveKit: [desk.identity])
    untimed.observe(members: [desk: 200])
    check(untimed.keysFrom == [desk.identity], "no times: an early new key is not marked stale by the intermediate read")
    untimed.observe(members: [:])
    check(untimed.keysFrom.isEmpty, "no times, left: nothing counts")
    untimed.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 2, key: k3)
    untimed.observe(members: [desk: 300])
    _ = untimed.installs(legacyMembers: [desk], liveKit: [desk.identity])
    check(untimed.keysFrom == [desk.identity], "no times: a key that came after the leave counts for the return")
    check(untimed.entries.filter { !$0.stale }.map(\.index) == [2], "keys from before the leave stay old")
}

// MARK: LiveKit's decryption state (R7)

do {
    var decryption = KeyDecryption()
    let desk = "@alice:hs:DESK", phone = "@alice:hs:PHONE", bob = "@bob:hs:B"
    decryption.update(identity: desk, track: "TR_a", state: .failing)
    decryption.update(identity: phone, track: "TR_b", state: .decrypting)
    check(decryption.usable(keysFrom: [desk, bob]) == [bob, phone],
          "a key set but its track cannot be decrypted: missing; a track that decrypts: there")
    decryption.update(identity: desk, track: "TR_a", state: .decrypting)
    check(decryption.usable(keysFrom: []) == [desk, phone], "decrypts again: counts")
    decryption.update(identity: desk, track: "TR_v", state: .failing)
    check(!decryption.usable(keysFrom: [desk]).contains(desk), "one failing track is enough")
    decryption.update(identity: desk, track: "TR_v", state: .unknown)
    check(decryption.usable(keysFrom: []).contains(desk), "the failing track went away")
    decryption.retain([bob])
    check(decryption.usable(keysFrom: []).isEmpty, "participants that left are forgotten")
}

// MARK: Missing-key look-again times (S8)

do {
    var watch = MissingKeyWatch(delay: 10)
    _ = watch.update(remote: ["@x:hs:X"], keysFrom: [], now: 100)
    check(watch.pendingChecks(now: 100) == ["@x:hs:X": 110], "look again 10 s after the key went missing")
    check(watch.pendingChecks(now: 110).isEmpty, "due: no longer pending")
    let later = watch.update(remote: ["@x:hs:X"], keysFrom: [], now: 110.1)
    check(later.missing == ["@x:hs:X"], "reported when looked at again on time")
}

// MARK: Keys that did not reach a device (S7)

do {
    let a = CallDevice(userId: "@a:hs", deviceId: "A"), b = CallDevice(userId: "@b:hs", deviceId: "B")
    check(K.failedDevices(["@a:hs": ["A"], "@b:hs": ["B", "B2"]]) == [a, b, CallDevice(userId: "@b:hs", deviceId: "B2")],
          "the SDK's per-device failures")
    check(K.failedDevices([:]).isEmpty, "no failures: everyone served")
    var queue = KeyResendQueue()
    queue.failed([a, b], key: k1, index: 3)
    queue.served([b], key: k1)
    check(queue.pending.keys.sorted() == [a], "served on retry: off the list")
    queue.failed([b], key: k2, index: 4)
    let batches = queue.take(members: [a, b], validKeys: [k1, k2])
    check(batches == [KeyResendQueue.Batch(key: k1, index: 3, devices: [a]), KeyResendQueue.Batch(key: k2, index: 4, devices: [b])],
          "each device gets the key and slot that was meant for it")
    check(queue.isEmpty, "taken")
    queue.failed([a, b], key: k1, index: 3)
    check(queue.take(members: [b], validKeys: [k1]) == [KeyResendQueue.Batch(key: k1, index: 3, devices: [b])], "a device that left gets nothing")
    queue.failed([a], key: k1, index: 3)
    check(queue.take(members: [a], validKeys: [k2]).isEmpty, "a key replaced since goes to nobody (the rollout sends the new one)")
    queue.failed([a], key: k1, index: 3)
    queue.failed([a], key: k2, index: 4)
    check(queue.take(members: [a], validKeys: [k1, k2]) == [KeyResendQueue.Batch(key: k2, index: 4, devices: [a])], "the newest key for a device wins")
}

// MARK: A rotation that does not get out (R2, R6)

do {
    let a = CallDevice(userId: "@a:hs", deviceId: "A"), b = CallDevice(userId: "@b:hs", deviceId: "B")
    var made = 0
    func newKey() -> Data { made += 1; return Data([UInt8(made)]) }
    var rotation = KeyRotation(currentIndex: 4)
    check(rotation.needed(now: 1_000), "a rotation starts its deadline")
    check(!rotation.needed(now: 2_000), "only once")
    check(!rotation.shouldPause(now: 4_999) && rotation.shouldPause(now: 5_000), "sending pauses after 4 s without the new key in use")
    let members: [CallDevice: UInt64] = [a: 10, b: 20]
    let first = rotation.prepare(members: members, senderFollowsKeyIndex: true, newKey: newKey)
    check(first.pending.index == 5 && !first.replaced, "the next slot")
    // R6: the send reached nobody (but the homeserver may have taken it)
    rotation.sent(key: first.pending.key, tried: [a, b], served: [], members: members)
    check(!rotation.canActivate(members: members), "reached nobody: not used yet")
    check(KeyResendQueue().isEmpty && rotation.unserved(members) == [a, b], "both still need it")
    let retry = rotation.prepare(members: members, senderFollowsKeyIndex: true, newKey: newKey)
    check(retry.pending.key == first.pending.key && retry.pending.index == 5 && !retry.replaced,
          "the retry sends the same bytes in the same slot")
    rotation.sent(key: retry.pending.key, tried: [a], served: [a], members: members)
    check(rotation.unserved(members) == [b], "a has it now")
    check(rotation.canActivate(members: members), "reached someone: used")
    check(rotation.resendDelayMs(failures: 4) == 5_000, "retried every 5 s while due")
    rotation.activated()
    check(!rotation.isNeeded && !rotation.shouldPause(now: 99_000), "in use: no pause")
    check(rotation.resendDelayMs(failures: 4) == 30_000, "back to the normal back-off")

    // a device the pending key went to leaves: replaced deliberately, in a fresh slot
    _ = rotation.needed(now: 10_000)
    let second = rotation.prepare(members: members, senderFollowsKeyIndex: true, newKey: newKey)
    check(second.pending.index == 6, "slots are not reused")
    rotation.sent(key: second.pending.key, tried: [a, b], served: [b], members: members)
    let without = rotation.prepare(members: [a: 10], senderFollowsKeyIndex: true, newKey: newKey)
    check(without.replaced && without.pending.index == 7 && without.pending.key != second.pending.key,
          "b, who may hold it, left: a new key in the next slot")
    let rejoined = rotation.prepare(members: [a: 11], senderFollowsKeyIndex: true, newKey: newKey)
    check(rejoined.replaced == false, "not sent to anyone yet: kept, even when a member changed")

    // the device came back: no rotation needed any more; the slot stays used up
    rotation.dropped()
    check(!rotation.isNeeded && rotation.pending == nil, "dropped")
    _ = rotation.needed(now: 20_000)
    check(rotation.prepare(members: members, senderFollowsKeyIndex: true, newKey: newKey).pending.index == 8,
          "a dropped key's slot is never filled with other bytes")
    var empty = KeyRotation(currentIndex: 0)
    _ = empty.needed(now: 0)
    _ = empty.prepare(members: [:], senderFollowsKeyIndex: true, newKey: newKey)
    check(empty.canActivate(members: [:]), "nobody left to send to: used at once")
}

// MARK: A late old key in the same slot (Q6)

do {
    let t1: UInt64 = 1_700_000_000_000, t2 = t1 + 60_000
    let desk = CallDevice(userId: "@alice:hs", deviceId: "DESK")
    let kOld = Data([0xA1]), kNew = Data([0xB2])

    // rejoin read first: the new key of slot 0 arrives, then the old one of slot 0 late
    var read = ReceivedKeyStore()
    read.observe(members: [desk: t1])
    read.observe(members: [desk: t2])
    read.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kNew, sentTs: t2 + 100)
    let first = read.installs(legacyMembers: [desk], liveKit: [desk.identity])
    read.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kOld, sentTs: t1 + 200)
    check(read.entries.filter { $0.index == 0 }.map(\.key) == [kNew], "the late old key does not replace the valid one")
    check(first.map(\.key) == [kNew] && read.installs(legacyMembers: [desk], liveKit: [desk.identity]).isEmpty,
          "the old key is never set over the new one")
    check(read.keysFrom == [desk.identity], "their key still counts")

    // membership not read yet: both keys carry times, the later send keeps the slot
    var unread = ReceivedKeyStore()
    unread.observe(members: [desk: t1])
    unread.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kNew, sentTs: t2 + 100)
    unread.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kOld, sentTs: t1 + 200)
    check(unread.entries.filter { $0.index == 0 }.map(\.key) == [kNew], "an earlier send never replaces a later one")
    unread.observe(members: [desk: t2])
    _ = unread.installs(legacyMembers: [desk], liveKit: [desk.identity])
    check(unread.keysFrom == [desk.identity], "and it counts once the new membership is read")

    // a real new key for the slot still replaces the old one
    var forward = ReceivedKeyStore()
    forward.observe(members: [desk: t1])
    forward.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kOld, sentTs: t1 + 200)
    _ = forward.installs(legacyMembers: [desk], liveKit: [desk.identity])
    forward.observe(members: [desk: t2])
    forward.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kNew, sentTs: t2 + 100)
    let again = forward.installs(legacyMembers: [desk], liveKit: [desk.identity])
    check(again == [ReceivedKeyStore.Install(identity: desk.identity, index: 0, key: kNew)], "the new membership's key takes the slot")

    // a stale key with no time does not push out a valid one with a time either
    var mixed = ReceivedKeyStore()
    mixed.observe(members: [desk: t2])
    mixed.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kNew, sentTs: t2 + 100)
    mixed.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kOld, sentTs: t1)
    check(mixed.entries.map(\.key) == [kNew], "stale against valid: the valid one stays")
    check(ReceivedKeyStore.replaces(ReceivedKeyStore.Entry(userId: "u", deviceId: "d", memberId: nil, index: 0, key: kOld),
                                    ReceivedKeyStore.Entry(userId: "u", deviceId: "d", memberId: nil, index: 0, key: kNew)),
          "no times, same membership: the newest arrival wins")
}

// MARK: A device clock set back between two memberships (round 5, Q6)

do {
    let desk = CallDevice(userId: "@alice:hs", deviceId: "DESK")
    let kOld = Data([0xC1]), kNew = Data([0xD2])
    // The desk's clock ran 10 min ahead while its first key was sent, then it was corrected; it
    // left and joined again. Its new slot-0 key has the smaller sent_ts but belongs to the new
    // membership and must take the slot.
    let ahead: UInt64 = 1_700_000_600_000, t1: UInt64 = 1_700_000_000_000, t2 = t1 + 60_000
    var keys = ReceivedKeyStore()
    keys.observe(members: [desk: t1])
    keys.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kOld, sentTs: ahead)
    _ = keys.installs(legacyMembers: [desk], liveKit: [desk.identity])
    keys.observe(members: [:])
    keys.observe(members: [desk: t2])
    keys.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kNew, sentTs: t2 + 100)
    check(keys.entries.filter { $0.index == 0 }.map(\.key) == [kNew], "after an observed rejoin the new key takes the slot, despite its smaller sent_ts")
    check(keys.installs(legacyMembers: [desk], liveKit: [desk.identity]) == [ReceivedKeyStore.Install(identity: desk.identity, index: 0, key: kNew)],
          "and it is set")
    check(keys.keysFrom == [desk.identity], "their key counts")

    // a rejoin seen only as a new created_ts (no leave in between) counts the same
    var direct = ReceivedKeyStore()
    direct.observe(members: [desk: t1])
    direct.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kOld, sentTs: ahead)
    direct.observe(members: [desk: t2])
    direct.add(userId: "@alice:hs", deviceId: "DESK", memberId: nil, index: 0, key: kNew, sentTs: t2 + 100)
    check(direct.entries.map(\.key) == [kNew], "a new generation's key wins")
}

// MARK: A recipient leaves during the rotation (Q5)

do {
    let a = CallDevice(userId: "@a:hs", deviceId: "A"), b = CallDevice(userId: "@b:hs", deviceId: "B")
    var rotation = KeyRotation(currentIndex: 0)
    _ = rotation.needed(now: 0)
    let members: [CallDevice: UInt64] = [a: 10, b: 20]
    let made = rotation.prepare(members: members, senderFollowsKeyIndex: true, newKey: { Data([9]) })
    rotation.sent(key: made.pending.key, tried: [a, b], served: [a, b], members: members)
    check(rotation.stillValid(members: members), "everyone it went to is still there: use it")
    check(!rotation.stillValid(members: [a: 10]), "b left after it got the key: not used")
    check(!rotation.stillValid(members: [a: 10, b: 21]), "b left and joined again: not used either")
    check(rotation.stillValid(members: [a: 10, b: 20, CallDevice(userId: "@c:hs", deviceId: "C"): 30]),
          "someone new joined: still fine (they get it with the next round)")
    let replaced = rotation.prepare(members: [a: 10], senderFollowsKeyIndex: true, newKey: { Data([10]) })
    check(replaced.replaced && replaced.pending.index == 2, "the next round makes a new key in the next slot")
}

// MARK: Numbers from received JSON (Q1)

do {
    // a finite, positive sent_ts beyond UInt64 crashed the app (UInt64(Double) traps)
    func message(_ extra: String, index: String = "0") -> K.KeyMessage? {
        K.parseKeyMessage(#"{"room_id":"!r:hs","keys":{"index":"# + index + #","key":"AQID"},"member":{"claimed_device_id":"D","id":"m"}"# + extra + "}",
                          roomId: "!r:hs")
    }
    check(message(#","sent_ts":1e30"#)?.sentTs == nil && message(#","sent_ts":1e30"#) != nil, "sent_ts beyond UInt64: dropped, the key stays")
    check(message(#","sent_ts":1.8446744073709552e19"#)?.sentTs == nil, "sent_ts at 2^64: dropped")
    check(message(#","sent_ts":-5"#)?.sentTs == nil && message(#","sent_ts":0"#)?.sentTs == nil, "negative or zero: dropped")
    check(message(#","sent_ts":1700000000000.5"#)?.sentTs == nil, "fractional: dropped")
    check(message(#","sent_ts":true"#)?.sentTs == nil && message(#","sent_ts":"1"#+#"7""#)?.sentTs == nil, "boolean or string: dropped")
    check(message(#","sent_ts":1700000000000"#)?.sentTs == 1_700_000_000_000, "a real time is kept")
    check(message("", index: "255")?.index == 255 && message("", index: "256") == nil, "slots 0...255 only")
    check(message("", index: "4294967299") == nil, "a slot beyond Int32 is not cut down to a small one")
    check(message("", index: "1e30") == nil && message("", index: "-1") == nil && message("", index: "1.5") == nil, "odd slots refused")
    check(message("", index: "true") == nil, "a boolean is no slot")
    check(message("")?.key == Data([1, 2, 3]) && message("")?.deviceId == "D", "the rest read")
    check(K.parseKeyMessage(#"{"room_id":"!other:hs","keys":{"index":0,"key":"AQID"},"member":{"claimed_device_id":"D"}}"#, roomId: "!r:hs") == nil,
          "another room's key")
    check(K.number(1e30) == nil && K.number(-1) == nil && K.number(Double.infinity) == nil && K.number(true) == nil, "membership numbers never trap")
    check(K.number(1_700_000_000_000.7) == 1_700_000_000_000, "membership times: fraction cut off")
    let huge = CallMemberEvent(sender: "@a:hs", stateKey: "_@a:hs_A_m.call",
                               contentJson: #"{"application":"m.call","call_id":"","scope":"m.room","device_id":"A","focus_active":{"type":"livekit"},"created_ts":1e300,"expires":1e300}"#,
                               timestamp: 5)
    check(K.member(of: huge, now: 10)?.createdTs == 5, "an absurd created_ts falls back to the event's time, no crash")
}

if failures > 0 { print("\(failures) call key check(s) failed"); exit(1) }
print("call key checks passed")
