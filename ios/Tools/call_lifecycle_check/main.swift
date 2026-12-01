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

// MARK: One step at a time (SerialTaskQueue)

/// A tiny stand-in for the homeserver / LiveKit: what was done, in order.
@MainActor final class Log { var steps: [String] = [] }

func sleepMs(_ ms: UInt64) async { try? await Task.sleep(nanoseconds: ms * 1_000_000) }

do {
    let queue = SerialTaskQueue()
    let log = Log()
    // The slow, older step is queued first; the quick newer one must not overtake it.
    async let slow: Int = queue.run { log.steps.append("slow start"); await sleepMs(80); log.steps.append("slow end"); return 1 }
    await sleepMs(5)
    async let quick: Int = queue.run { log.steps.append("quick"); return 2 }
    let results = await (slow, quick)
    check(results.0 == 1 && results.1 == 2, "every step returns its own result")
    check(log.steps == ["slow start", "slow end", "quick"], "a newer step waits for the older one: \(log.steps)")
    await queue.drain()
}

// S1: muted, "Share system sound" off and quickly on again. The stop's last step (channel up after
// the track went off) must come before the new start silences the channel and opens the track.
do {
    let queue = SerialTaskQueue()
    @MainActor final class Mixer { var channel: Float = 0; var trackOn = true; var heardMuted = false
        func check() { if trackOn && channel > 0 { heardMuted = true } } }
    let mixer = Mixer()
    let microphoneOn = false
    async let stop: Void = queue.run {
        mixer.channel = 0; mixer.check()
        await sleepMs(60) // setMicrophone(enabled: false) takes long
        mixer.trackOn = false; mixer.check()
        mixer.channel = MicChannel.volume(closed: false, microphoneOn: microphoneOn, trackRunsForAppSound: false) ?? mixer.channel
        mixer.check()
    }
    await sleepMs(5)
    async let start: Void = queue.run {
        mixer.channel = 0; mixer.check()
        await sleepMs(10) // setMicrophone(enabled: true)
        mixer.trackOn = true; mixer.check()
        mixer.channel = MicChannel.volume(closed: false, microphoneOn: microphoneOn, trackRunsForAppSound: true) ?? mixer.channel
        mixer.check()
    }
    _ = await (stop, start)
    check(!mixer.heardMuted, "a muted microphone is never heard while app sound restarts")
    check(mixer.trackOn && mixer.channel == 0, "app sound runs again, the muted channel is silent")
}

check(MicChannel.volume(closed: true, microphoneOn: true, trackRunsForAppSound: true) == nil, "hanging up: the teardown owns the channel")
check(MicChannel.volume(closed: false, microphoneOn: true, trackRunsForAppSound: true) == 1, "microphone on: channel up")
check(MicChannel.volume(closed: false, microphoneOn: false, trackRunsForAppSound: true) == 0, "muted with app sound: silent")
check(MicChannel.volume(closed: false, microphoneOn: false, trackRunsForAppSound: false) == 1, "muted, track off: channel up for later")

// MARK: Membership writes (S2)

// Key recovery writes a fresh membership, the homeserver is slow. You hang up and join the same room
// again. The old call's empty membership and the new call's first write must land after it.
do {
    let queue = MembershipWrites.queue(accountId: "a", roomId: "!r:hs", stateKey: "_@me:hs_DEV_m.call")
    check(queue === MembershipWrites.queue(accountId: "a", roomId: "!r:hs", stateKey: "_@me:hs_DEV_m.call"), "one queue per account, room and state key")
    check(queue !== MembershipWrites.queue(accountId: "a", roomId: "!other:hs", stateKey: "_@me:hs_DEV_m.call"), "another room has its own")
    @MainActor final class Server { var membership = "{}" }
    let server = Server()
    var old = MembershipRetraction()
    async let recovery: Void = queue.run { old.willWrite(); await sleepMs(80); server.membership = "old-fresh" }
    await sleepMs(5)
    // hang up: after the media stopped, the empty one goes after every pending write
    async let hangUp: Void = queue.run { if old.takeRetraction() { server.membership = "{}" } }
    await sleepMs(5)
    async let rejoin: Void = queue.run { server.membership = "new" }
    _ = await (recovery, hangUp, rejoin)
    check(server.membership == "new", "the new join's membership stays: \(server.membership)")
    check(!old.takeRetraction(), "the old call takes its membership back only once")
}

do {
    var never = MembershipRetraction()
    check(!never.takeRetraction(), "nothing written: nothing to take back")
    never.willWrite()
    check(never.takeRetraction(), "written: taken back")
}

// MARK: Recovery-key shield (S3)

check(ScreenShield.raised(sharing: false, starting: true, stopping: false, broadcast: false), "raised before the capture starts")
check(ScreenShield.raised(sharing: false, starting: false, stopping: true, broadcast: false), "kept until the stop is confirmed")
check(ScreenShield.raised(sharing: false, starting: false, stopping: false, broadcast: true), "the whole-screen share")
check(!ScreenShield.raised(sharing: false, starting: false, stopping: false, broadcast: false), "lowered after a failed start or a stop")

if failures > 0 { print("\(failures) call lifecycle check(s) failed"); exit(1) }
print("call lifecycle checks passed")
