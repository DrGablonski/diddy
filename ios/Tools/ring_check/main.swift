// Checks for Diddy/Call/RingLogic.swift. Run from the ios folder:
//   swiftc -swift-version 5 Diddy/Call/RingLogic.swift Tools/ring_check/main.swift -o /tmp/ring_check && /tmp/ring_check
import Foundation

var failures = 0
func check(_ condition: Bool, _ message: String, line: Int = #line) {
    if !condition { failures += 1; print("FAIL (line \(line)): \(message)") }
}
typealias R = RingLogic

let start: UInt64 = 1_700_000_000_000
let ringing = R.Generation(eventIds: ["$member2"], createdMs: start - 1_000)
func judge(_ sent: UInt64, sender: String = "@bob:hs", declinedBy: [String] = [], callers: [String] = ["@bob:hs"],
           reference: String? = "$member2", generation: R.Generation? = ringing) -> R.Verdict {
    R.judge(sentMs: sent, sender: sender, declinedBy: declinedBy, ownUserId: "@me:hs", callers: callers, ringStartedMs: start,
            reference: reference, generation: generation)
}

check(judge(start - 2_000) == .belongs, "sent just before the ringing: this call")
check(judge(start + 5_000) == .belongs, "sent after the state arrived: this call")
check(judge(start - 3_600_000) == .ignore, "an hour old: an earlier call, ignored, does not end the ringing")
check(judge(start - 3_600_000, declinedBy: ["@me:hs"]) == .ignore, "an earlier call you declined: still ignored")
check(judge(start - R.maximumAgeMs) == .belongs, "at the limit: still this call")
check(judge(start - R.maximumAgeMs - 1) == .ignore, "just past the limit: earlier call")
check(judge(start, declinedBy: ["@me:hs"]) == .declined, "declined on another device: stop")
check(judge(start, declinedBy: ["@other:hs"]) == .belongs, "someone else's decline does not count")
check(judge(start, sender: "@carol:hs") == .ignore, "from someone not in the call")
check(judge(start, sender: "@me:hs", callers: ["@bob:hs", "@me:hs"]) == .ignore, "your own notification")

// S6: Bob calls, you decline on another device; Bob calls again 40 s later. The new notification
// is not readable yet, the old declined one is: it must not end the new ring.
let firstCall: UInt64 = start - 40_000
check(judge(firstCall + 500, declinedBy: ["@me:hs"], reference: "$member1") == .ignore,
      "the declined notification of the earlier call (another membership) ends nothing")
check(judge(firstCall + 500, declinedBy: ["@me:hs"], reference: nil) == .ignore,
      "without a reference: sent long before the ringing membership was created, an earlier call")
check(judge(start + 300, declinedBy: ["@me:hs"], reference: "$member2") == .declined, "the new call declined elsewhere: stop")
check(judge(start + 300, reference: "$member2") == .belongs, "the new call's notification is the one to decline")
check(judge(firstCall + 500, declinedBy: ["@me:hs"], reference: "$member1", generation: nil) == .ignore,
      "memberships unreadable: a decline cannot be matched and is passed over")
check(judge(start, reference: nil, generation: nil) == .belongs, "memberships unreadable: an undeclined one can still be declined here")
check(judge(start - 5_000, reference: nil) == .belongs, "no reference, sent within the slack of the membership: this call")
check(judge(start, reference: "$x", generation: R.Generation(eventIds: [], createdMs: start - 1_000)) == .belongs,
      "membership without event id: the time decides")

// R8: Bob calls, you decline on another device, Bob calls again 5 s later. The old notification
// has no usable reference and shows up first: within the time slack it must still end nothing.
let quickFirst: UInt64 = start - 5_000
check(judge(quickFirst + 200, declinedBy: ["@me:hs"], reference: nil) == .ignore,
      "a fast callback: an old decline without a reference does not end the new ring")
check(judge(start + 300, declinedBy: ["@me:hs"], reference: nil) == .ignore,
      "a decline without a reference is never clearly this call's: the ring goes on")
check(judge(start, declinedBy: ["@me:hs"], reference: "$x", generation: R.Generation(eventIds: [], createdMs: start - 1_000)) == .ignore,
      "memberships without event ids: a decline cannot be tied to this call")
check(judge(quickFirst + 200, reference: nil) == .belongs, "an undeclined one within the slack can still be the one to decline")

check(R.reference(originalJson: #"{"content":{"m.relates_to":{"rel_type":"m.reference","event_id":"$m1"}}}"#) == "$m1", "reference read")
check(R.reference(originalJson: #"{"content":{"m.relates_to":{"rel_type":"m.thread","event_id":"$m1"}}}"#) == nil, "other relations are not")
check(R.reference(originalJson: nil) == nil && R.reference(originalJson: "{") == nil, "nothing readable")

if failures > 0 { print("\(failures) ring check(s) failed"); exit(1) }
print("ring checks passed")
