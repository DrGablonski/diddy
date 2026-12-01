// Checks for the rules of joining, hanging up and sharing (Diddy/Call/CallLifecycleLogic.swift).
// Foundation only. Run from the ios folder:
//   swiftc -swift-version 5 Diddy/Call/CallLifecycleLogic.swift Tools/call_lifecycle_check/main.swift -o /tmp/call_lifecycle_check && /tmp/call_lifecycle_check
import Foundation

var failures = 0
func check(_ condition: Bool, _ message: String, line: Int = #line) {
    if !condition { failures += 1; print("FAIL (line \(line)): \(message)") }
}

// MARK: Overlapping joins and leaves

var gate = CallRequestGate()
let first = gate.next()
check(gate.isLatest(first), "a lone join goes ahead")
let second = gate.next()
check(!gate.isLatest(first), "a second join supersedes the first, which waited for the old call")
check(gate.isLatest(second), "the second join goes ahead")
_ = gate.next() // leave
check(!gate.isLatest(second), "a leave meanwhile stops a waiting join")
let third = gate.next()
check(gate.isLatest(third) && third > second, "tokens only grow")

// MARK: Screen-share sound

check(CallSharePlayback.volume(isShareAudio: false, watched: false, voice: 0.8, stream: 0.5) == 0.8, "a voice plays at its volume")
check(CallSharePlayback.volume(isShareAudio: false, watched: true, voice: 0.8, stream: 0.5) == 0.8, "watching changes no voice")
check(CallSharePlayback.volume(isShareAudio: true, watched: false, voice: 0.8, stream: 0.5) == 0, "an unwatched share stays silent")
check(CallSharePlayback.volume(isShareAudio: true, watched: true, voice: 0.8, stream: 0.5) == 0.5, "a watched share plays at the stream volume")
check(CallSharePlayback.volume(isShareAudio: true, watched: true, voice: 0.8, stream: 0) == 0, "deafened (stream 0) stays silent")

// MARK: Sound of other apps ends

check(AppSoundEnd.plan(closed: true, microphoneOn: true) == .silence, "hanging up keeps the channel silent")
check(AppSoundEnd.plan(closed: true, microphoneOn: false) == .silence, "hanging up while muted keeps it silent too")
check(AppSoundEnd.plan(closed: false, microphoneOn: true) == .raiseChannel, "microphone on: channel up")
check(AppSoundEnd.plan(closed: false, microphoneOn: false) == .trackOffThenRaise, "muted: track off before the channel")
check(AppSoundEnd.volumeAfterTrackOff(succeeded: true) == 1, "the track is off: the channel may come up")
check(AppSoundEnd.volumeAfterTrackOff(succeeded: false) == 0, "the track is still on: a muted person stays silent")

// MARK: Broadcast receiver

check(BroadcastEndRule.reportsEnd(stoppedHere: false, wasRunning: true), "the extension stopped: reported")
check(!BroadcastEndRule.reportsEnd(stoppedHere: true, wasRunning: true), "stopped by the call: not reported")
check(!BroadcastEndRule.reportsEnd(stoppedHere: false, wasRunning: false), "reported once only")

// MARK: Connecting while hung up

check(CallConnectRule.announcesJoin(isCurrent: true, closed: false), "a connected call plays joined and rings")
check(!CallConnectRule.announcesJoin(isCurrent: false, closed: false), "a replaced call does not")
check(!CallConnectRule.announcesJoin(isCurrent: true, closed: true), "a closed call does not")

if failures > 0 { print("\(failures) call lifecycle check(s) failed"); exit(1) }
print("call lifecycle checks passed")
