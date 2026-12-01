// Checks for Diddy/Call/RingLogic.swift. Run from the ios folder:
//   swiftc -swift-version 5 Diddy/Call/RingLogic.swift Tools/ring_check/main.swift -o /tmp/ring_check && /tmp/ring_check
import Foundation

var failures = 0
func check(_ condition: Bool, _ message: String, line: Int = #line) {
    if !condition { failures += 1; print("FAIL (line \(line)): \(message)") }
}
typealias R = RingLogic

let start: UInt64 = 1_700_000_000_000
func judge(_ sent: UInt64, sender: String = "@bob:hs", declinedBy: [String] = [], callers: [String] = ["@bob:hs"]) -> R.Verdict {
    R.judge(sentMs: sent, sender: sender, declinedBy: declinedBy, ownUserId: "@me:hs", callers: callers, ringStartedMs: start)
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

if failures > 0 { print("\(failures) ring check(s) failed"); exit(1) }
print("ring checks passed")
