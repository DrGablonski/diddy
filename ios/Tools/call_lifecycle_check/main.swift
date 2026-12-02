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
        mixer.channel = MicChannel.volume(closed: false, wanted: microphoneOn) ?? mixer.channel
        mixer.check()
    }
    await sleepMs(5)
    async let start: Void = queue.run {
        mixer.channel = 0; mixer.check()
        await sleepMs(10) // setMicrophone(enabled: true)
        mixer.trackOn = true; mixer.check()
        mixer.channel = MicChannel.volume(closed: false, wanted: microphoneOn) ?? mixer.channel
        mixer.check()
    }
    _ = await (stop, start)
    check(!mixer.heardMuted, "a muted microphone is never heard while app sound restarts")
    check(mixer.trackOn && mixer.channel == 0, "app sound runs again, the muted channel is silent")
}

check(MicChannel.volume(closed: true, wanted: true) == nil, "hanging up: the teardown owns the channel")
check(MicChannel.volume(closed: false, wanted: true) == 1, "wanted: channel up")
check(MicChannel.volume(closed: false, wanted: false) == 0, "muted or deafened: silent, also with the track on for app sound")

// R1: an unmute is running (LiveKit is slow to open the track) and Deafen is tapped meanwhile.
// The wish turns off and the channel goes silent at once; the unmute's step, when it returns,
// opens the channel only for the wish as it is then; the deafen's step closes the track.
@MainActor final class Mic {
    var wish = MicWish(wanted: false)
    var channel: Float = 0
    var trackOn = false
    var heardUnwanted = false
    func observe() { if trackOn && channel > 0 && !wish.wanted { heardUnwanted = true } }
    /// The switch the call makes: the wish at once (outside the queue), then the queued step.
    func request(_ on: Bool) -> Int {
        let token = wish.set(on)
        if !on { channel = MicChannel.volume(closed: false, wanted: false) ?? channel }
        observe()
        return token
    }
    func step(openMs: UInt64) async {
        let enable = wish.wanted
        await sleepMs(openMs) // setMicrophone(enabled:)
        trackOn = enable; observe()
        channel = MicChannel.volume(closed: false, wanted: wish.wanted) ?? channel
        observe()
    }
}

do {
    let queue = SerialTaskQueue()
    let mic = Mic()
    _ = mic.request(true)
    async let unmute: Void = queue.run { await mic.step(openMs: 80) }
    await sleepMs(10)
    _ = mic.request(false) // Deafen
    check(mic.channel == 0, "deafen silences the channel at once, not after the running unmute")
    async let deafen: Void = queue.run { await mic.step(openMs: 10) }
    _ = await (unmute, deafen)
    check(!mic.heardUnwanted, "the older unmute never makes the microphone heard after deafen")
    check(!mic.trackOn && mic.channel == 0, "deafened: track off, channel silent")
    _ = mic.request(true)
    await queue.run { await mic.step(openMs: 5) }
    check(mic.trackOn && mic.channel == 1, "undeafen: the channel opens after the track")
}

do {
    // R1, join: the join's microphone start goes through the same queue and wish. Muted while the
    // call still connects: the start step finds the wish off and opens nothing.
    let queue = SerialTaskQueue()
    let mic = Mic()
    _ = mic.request(true) // the join wants the microphone
    _ = mic.request(false) // muted before its turn
    await queue.run { await mic.step(openMs: 5) }
    check(!mic.trackOn && mic.channel == 0 && !mic.heardUnwanted, "muted during the join: nothing opens")
}

do {
    var wish = MicWish(wanted: false)
    let first = wish.set(true)
    wish.failed(token: first, inEffect: false)
    check(!wish.wanted, "a failed unmute falls back to off")
    let older = wish.set(true)
    wish.set(false)
    wish.failed(token: older, inEffect: true)
    check(!wish.wanted, "a failure of an older switch does not undo a newer wish")
}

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

// R5: you hang up and join the same room again at once. The old call's empty membership takes
// its place in line when hanging up begins (before its media stopped and before the companion
// sign-off, which may hang); the new call does not wait for it, and its first write still lands last.
do {
    let queue = MembershipWrites.queue(accountId: "a", roomId: "!r5:hs", stateKey: "_@me:hs_DEV_m.call")
    @MainActor final class Server { var membership = "old"; var log: [String] = [] }
    let server = Server()
    var retraction = MembershipRetraction()
    retraction.willWrite()
    let mediaStopped = Task { @MainActor in await sleepMs(30); server.log.append("media stopped") }
    // beginClosing: in line at once, waits for the media inside its turn
    let empty = queue.enqueue {
        await mediaStopped.value
        if retraction.takeRetraction() { await sleepMs(40); server.membership = "{}"; server.log.append("{}") }
    }
    // the companion sign-off of the old call hangs; the new call starts after the media stopped
    await mediaStopped.value
    server.log.append("new call starts")
    await queue.run { server.membership = "new"; server.log.append("new") }
    await empty.value
    check(server.membership == "new", "an old {} never clears the newer call's membership: \(server.membership)")
    check(server.log == ["media stopped", "new call starts", "{}", "new"], "order: \(server.log)")
}
check(MembershipWrites.retryLimit <= 3 && MembershipWrites.attemptTimeoutMs * (MembershipWrites.retryLimit + 1) <= 60_000,
      "a membership write is bounded (no minutes-long wait behind a slow homeserver)")

do {
    var never = MembershipRetraction()
    check(!never.takeRetraction(), "nothing written: nothing to take back")
    never.willWrite()
    check(never.takeRetraction(), "written: taken back")
}

// MARK: Recovery-key shield (S3)

check(ScreenShield.raised(sharing: false, starting: true, stopping: false, capturing: false), "raised before the capture starts")
check(ScreenShield.raised(sharing: false, starting: false, stopping: true, capturing: false), "kept until the stop is confirmed")
check(ScreenShield.raised(sharing: false, starting: false, stopping: false, capturing: true), "a capture path still runs")
check(!ScreenShield.raised(sharing: false, starting: false, stopping: false, capturing: false), "lowered after a failed start or a stop")

// R3: "Only Diddy" runs; the broadcast extension connects from Control Center meanwhile. It may
// not publish a second track, and its end must not lower the shield while "Only Diddy" goes on.
do {
    var paths = ScreenCapturePaths()
    check(paths.mayStart(.inApp) && paths.mayStart(.broadcast), "nothing runs: either may start")
    paths.began(.inApp)
    check(!paths.mayStart(.broadcast), "one capture path at a time: the extension does not publish")
    check(paths.mayStart(.inApp), "the same path may start again (a restart overlapping its own stop)")
    // even if both ran (an older build, a race), the end of one keeps the shield for the other
    paths.began(.broadcast)
    paths.ended(.broadcast)
    check(paths.anyRunning && ScreenShield.raised(sharing: false, starting: false, stopping: false, capturing: paths.anyRunning),
          "the broadcast ended, Only Diddy still runs: secrets stay hidden")
    paths.ended(.inApp)
    check(!paths.anyRunning, "every path confirmed its end: the shield may go")
    paths.ended(.inApp)
    check(!paths.anyRunning && paths.running.isEmpty, "an extra end changes nothing")
    paths.began(.broadcast); paths.began(.broadcast); paths.ended(.broadcast)
    check(paths.isRunning(.broadcast), "counted: one of two publishes still runs")
}

// Q4: "Only Diddy" tapped twice while the first start still closes a waiting broadcast sheet.
// Serialized and reserved before the first await, the share counts once, and one stop clears it.
do {
    @MainActor final class Share {
        var paths = ScreenCapturePaths()
        var liveKitSharing = false
        var receiverWaiting = true
        func step(_ wantOn: Bool) async {
            let sharingNow = liveKitSharing || paths.isRunning(.inApp)
            guard let enable = ScreenCapturePaths.inAppSwitch(wantOn: wantOn, sharingNow: sharingNow) else { return }
            if enable {
                guard paths.mayStart(.inApp) else { return }
                paths.began(.inApp)
                if receiverWaiting { await sleepMs(40); receiverWaiting = false } // endBroadcast
                await sleepMs(10) // setScreenShare(true)
                liveKitSharing = true
            } else {
                await sleepMs(10)
                liveKitSharing = false
                paths.ended(.inApp)
            }
        }
    }
    let queue = SerialTaskQueue()
    let share = Share()
    async let first: Void = queue.run { await share.step(true) }
    await sleepMs(5)
    async let second: Void = queue.run { await share.step(true) }
    _ = await (first, second)
    check(share.paths.running[.inApp] == 1, "two Starts count the one share once: \(share.paths.running)")
    check(!share.paths.mayStart(.broadcast), "the whole screen stays blocked while it runs")
    await queue.run { await share.step(false) }
    check(!share.paths.anyRunning && share.paths.mayStart(.broadcast), "one Stop clears it: shield and block go")
    check(ScreenCapturePaths.inAppSwitch(wantOn: true, sharingNow: false) == true, "start")
    check(ScreenCapturePaths.inAppSwitch(wantOn: false, sharingNow: true) == false, "stop")
    check(ScreenCapturePaths.inAppSwitch(wantOn: true, sharingNow: true) == nil, "a second start does nothing")
}

// Round 5, Q3: the computer taps camera On and Off while the companion start brings the camera
// up. With toggles the On queued a second start and the Off was dropped (cameraOn still false),
// so the track kept sending while the computer showed it off. Absolute wishes, set before any
// await and applied one at a time, end where the last switch says; the display is the track.
do {
    @MainActor final class Camera {
        var wanted = false
        var trackOn = false
        var shown = false
        var starts = 0
        let queue = SerialTaskQueue()
        func set(_ on: Bool) async {
            wanted = on
            await queue.run { await self.follow() }
        }
        func follow() async {
            let want = wanted
            if want != trackOn {
                if want { starts += 1 }
                await sleepMs(want ? 40 : 5) // setCamera(enabled:)
                trackOn = want
            }
            shown = trackOn
        }
    }
    let camera = Camera()
    camera.wanted = true // the companion start's target, before its first await
    async let start: Void = camera.queue.run { await sleepMs(20); await camera.follow() } // microphone first
    await sleepMs(5)
    async let on: Void = camera.set(true)
    await sleepMs(5)
    async let off: Void = camera.set(false)
    _ = await (start, on, off)
    check(!camera.trackOn, "the computer's last switch (off) wins: no camera is sent")
    check(camera.shown == camera.trackOn, "what is shown is what the track does")
    check(camera.starts <= 1, "never a second start of the same camera")
}

if failures > 0 { print("\(failures) call lifecycle check(s) failed"); exit(1) }
print("call lifecycle checks passed")
