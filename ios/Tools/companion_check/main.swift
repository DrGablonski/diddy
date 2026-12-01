// Checks for Diddy/Call/CompanionProtocol.swift. Run from the ios folder:
//   swiftc Diddy/Call/CompanionProtocol.swift Tools/companion_check/main.swift -o /tmp/companion_check && /tmp/companion_check
import Foundation

var failures = 0
func check(_ condition: Bool, _ message: String, line: Int = #line) {
    if !condition { failures += 1; print("FAIL (line \(line)): \(message)") }
}
typealias C = CompanionProtocol

let request = C.parseRequest(#"{"v":1,"request_id":"r1","room_id":"!abc:hs","room_name":" Gaming ","device_id":"DESK","camera":true,"microphone":true,"screen":false}"#)
check(request?.id == "r1" && request?.roomId == "!abc:hs" && request?.deviceId == "DESK", "request read")
check(request?.roomName == "Gaming", "name trimmed")
check(request?.media == C.Media(camera: true, microphone: true, screen: false), "media read")
check(C.parseRequest(#"{"v":2,"request_id":"r","room_id":"!a:b","device_id":"D","camera":true}"#) == nil, "other version refused")
check(C.parseRequest(##"{"v":1,"request_id":"r","room_id":"#alias:b","device_id":"D","camera":true}"##) == nil, "room alias refused")
check(C.parseRequest(#"{"v":1,"request_id":"r","room_id":"!a:b","device_id":"D"}"#) == nil, "nothing to send refused")
check(C.parseRequest("not json") == nil, "garbage refused")
check(C.parseRequest(#"{"v":1,"request_id":"","room_id":"!a:b","device_id":"D","camera":true}"#) == nil, "empty id refused")

let control = C.parseControl(#"{"v":1,"request_id":"r1","microphone":false}"#)
check(control?.requestId == "r1" && control?.microphone == false && control?.camera == nil && control?.end == false, "control read")
check(C.parseControl(#"{"v":1,"request_id":"r1","end":true}"#)?.end == true, "end read")
check(C.parseControl(#"{"request_id":"r1"}"#) == nil, "control without version refused")

let state = C.state(requestId: "r1", deviceId: "PHONE", joined: true, media: C.Media(camera: false, microphone: true, screen: true))
let parsed = (try? JSONSerialization.jsonObject(with: Data(state.utf8))) as? [String: Any]
check(parsed?["joined"] as? Bool == true && parsed?["device_id"] as? String == "PHONE", "state written")
check(parsed?["microphone"] as? Bool == true && parsed?["camera"] as? Bool == false && parsed?["screen"] as? Bool == true, "state media")
check((parsed?["v"] as? NSNumber)?.intValue == 1, "state version")
check(parsed?["background"] as? Bool == false, "state in front by default")
let away = C.state(requestId: "r1", deviceId: "PHONE", joined: true, media: C.Media(camera: true, microphone: true, screen: false), background: true)
let awayParsed = (try? JSONSerialization.jsonObject(with: Data(away.utf8))) as? [String: Any]
check(awayParsed?["background"] as? Bool == true, "state in the background")
check(C.heartbeatSeconds * 3 <= 70, "the phone says it is there well within the computer's 70 s")

check(C.accepts(sender: "@me:hs", ownUserId: "@me:hs", encrypted: true, requestDevice: "DESK", ownDeviceId: "PHONE"), "own other device accepted")
check(!C.accepts(sender: "@other:hs", ownUserId: "@me:hs", encrypted: true, requestDevice: "DESK", ownDeviceId: "PHONE"), "someone else refused")
check(!C.accepts(sender: "@me:hs", ownUserId: "@me:hs", encrypted: false, requestDevice: "DESK", ownDeviceId: "PHONE"), "unencrypted refused")
check(!C.accepts(sender: "@me:hs", ownUserId: "@me:hs", encrypted: true, requestDevice: "PHONE", ownDeviceId: "PHONE"), "own device refused")

// requests the computer no longer waits for
let fresh = C.parseRequest(#"{"v":1,"request_id":"r","room_id":"!a:b","device_id":"D","camera":true,"sent_at":1700000000000}"#)!
check(fresh.sentAtMs == 1_700_000_000_000, "sent_at read")
check(C.parseRequest(#"{"v":1,"request_id":"r","room_id":"!a:b","device_id":"D","camera":true,"sent_at":"x"}"#)?.sentAtMs == nil, "bad sent_at ignored")
let sent = 1_700_000_000.0
check(!C.requestExpired(fresh, receivedAt: sent + 1, now: sent + 60), "a minute old: still open")
check(C.requestExpired(fresh, receivedAt: sent + 1, now: sent + 1 + C.answerSeconds), "open as long as the computer waits")
check(C.requestExpired(fresh, receivedAt: sent + 600, now: sent + 601), "delivered on a late sync: expired")
check(!C.requestExpired(fresh, receivedAt: sent + 20, now: sent + 21), "slightly late delivery is fine")
check(!C.requestExpired(fresh, receivedAt: sent - 3600, now: sent - 3599) , "computer clock an hour ahead: sent_at ignored")
check(C.requestExpired(fresh, receivedAt: sent - 3600, now: sent - 3600 + C.answerSeconds), "then the phone's own time counts")
let undated = C.parseRequest(#"{"v":1,"request_id":"r","room_id":"!a:b","device_id":"D","camera":true}"#)!
check(!C.requestExpired(undated, receivedAt: 100, now: 219), "older computer: phone time, still open")
check(C.requestExpired(undated, receivedAt: 100, now: 220), "older computer: phone time, expired")
check(C.secondsLeft(undated, receivedAt: 100, now: 130) == 90, "seconds left from phone time")
check(C.secondsLeft(fresh, receivedAt: sent + 100, now: sent + 100) == C.answerSeconds + C.clockSlackSeconds - 100, "seconds left from sent_at")
check(C.secondsLeft(fresh, receivedAt: sent + 600, now: sent + 600) == 0, "nothing left when expired")

// is the computer still in the call?
check(C.isComputer(identity: "@me:hs:DESK", ownUserId: "@me:hs", deviceId: "DESK"), "legacy identity matches")
check(!C.isComputer(identity: "@me:hs:PHONE", ownUserId: "@me:hs", deviceId: "DESK"), "other device")
check(C.computerPresent(inLiveKit: true, inMemberships: false, seenInLiveKit: false) == true, "in LiveKit")
check(C.computerPresent(inLiveKit: false, inMemberships: true, seenInLiveKit: true) == false, "left LiveKit, membership lingers: gone")
check(C.computerPresent(inLiveKit: false, inMemberships: true, seenInLiveKit: false) == true, "hashed identity: membership decides")
check(C.computerPresent(inLiveKit: false, inMemberships: false, seenInLiveKit: false) == false, "no membership: gone")
check(C.computerPresent(inLiveKit: false, inMemberships: nil, seenInLiveKit: false) == nil, "unknown")

var watch = C.ComputerWatch(startedAt: 0)
check(!watch.observe(present: false, at: 30), "not there yet")
check(!watch.observe(present: nil, at: 70), "unknown decides nothing")
check(watch.observe(present: false, at: C.ComputerWatch.appearSeconds), "never appeared: leave")
watch = C.ComputerWatch(startedAt: 0)
check(!watch.observe(present: true, at: 5), "there")
check(!watch.observe(present: false, at: 500), "gone, grace starts")
check(!watch.observe(present: true, at: 505), "back after a reconnect")
check(!watch.observe(present: false, at: 600), "gone again")
check(!watch.observe(present: false, at: 609), "within the grace")
check(watch.observe(present: false, at: 610), "gone for the grace: leave")
check(C.ComputerWatch.graceSeconds < 30, "a crashed computer is noticed faster than before")

// S4: an expired request must not start camera or microphone, also when "Join" came in time
do {
    let request = C.Request(id: "r", roomId: "!a:hs", roomName: "", deviceId: "DESK",
                            media: C.Media(camera: true, microphone: true, screen: false), sentAtMs: 1_000_000)
    let deadline = C.deadline(request, receivedAt: 1_100)
    check(deadline == 1_000 + C.answerSeconds + C.clockSlackSeconds, "sent_at decides when it is earlier: \(deadline)")
    check(C.deadline(C.Request(id: "r", roomId: "!a:hs", roomName: "", deviceId: "D", media: request.media), receivedAt: 50) == 50 + C.answerSeconds,
          "without sent_at: from the arrival")
    check(C.mayStartMedia(deadline: deadline, cancelled: false, now: 1_100), "in time: media starts")
    check(!C.mayStartMedia(deadline: deadline, cancelled: false, now: deadline), "the last call's teardown outlasted the deadline: nothing starts")
    check(!C.mayStartMedia(deadline: deadline, cancelled: true, now: 1_100), "the computer called it off: nothing starts")
    let end = C.Control(requestId: "r", microphone: nil, camera: nil, end: true)
    check(C.endsRequest(end, requestId: "r"), "the computer's end for this request")
    check(!C.endsRequest(end, requestId: "other"), "another request's end changes nothing")
    check(!C.endsRequest(C.Control(requestId: "r", microphone: false, camera: nil, end: false), requestId: "r"), "a mute is no end")
}

if failures > 0 { print("\(failures) companion check(s) failed"); exit(1) }
print("companion checks passed")
