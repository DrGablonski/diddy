import Foundation

/// Rules of joining, hanging up and sharing in a call, without LiveKit or Matrix (checked by
/// Tools/call_lifecycle_check). CallManager.swift and BroadcastReceiver.swift follow them.

/// Which call request (join or leave) is the latest. A join waits for the last call to end; when
/// another join or a leave came meanwhile, it does not start any more: only the latest one wins.
struct CallRequestGate {
    private(set) var generation = 0

    /// A new request; the ones before it are superseded.
    mutating func next() -> Int {
        generation += 1
        return generation
    }

    func isLatest(_ token: Int) -> Bool { token == generation }
}

/// How a person's sound is played.
enum CallSharePlayback {
    /// The sound of a screen share plays only while you watch that share (#206); until the track
    /// is switched off on the server it would otherwise play at the stream volume for a moment.
    static func volume(isShareAudio: Bool, watched: Bool, voice: Double, stream: Double) -> Double {
        guard isShareAudio else { return voice }
        return watched ? stream : 0
    }
}

/// The sound of other apps stops being shared (it travels in the microphone track, whose own
/// channel in LiveKit's mixer is silent while you are muted).
enum AppSoundEnd {
    enum Plan: Equatable {
        /// Hanging up: the microphone channel stays silent until LiveKit is gone.
        case silence
        /// The microphone is on: its channel comes back up.
        case raiseChannel
        /// Muted: the track goes off first; the channel comes up only once that worked.
        case trackOffThenRaise
    }

    static func plan(closed: Bool, microphoneOn: Bool) -> Plan {
        if closed { return .silence }
        return microphoneOn ? .raiseChannel : .trackOffThenRaise
    }

    /// The channel's volume after switching the track off: a track that is still on keeps it at
    /// 0, or the room would hear a muted person.
    static func volumeAfterTrackOff(succeeded: Bool) -> Float { succeeded ? 1 : 0 }
}

/// When the whole-screen share's receiver reports that the broadcast ended.
enum BroadcastEndRule {
    /// Only an end that came from outside (the extension stopped, the connection broke): after
    /// `stop()` the call already knows, and a late "ended" would end the next share instead.
    static func reportsEnd(stoppedHere: Bool, wasRunning: Bool) -> Bool {
        wasRunning && !stoppedHere
    }
}

/// What may still happen in a call that is connecting while it gets hung up.
enum CallConnectRule {
    /// The joined sound and ringing the room happen only for the call that is still the current
    /// one and not closed.
    static func announcesJoin(isCurrent: Bool, closed: Bool) -> Bool { isCurrent && !closed }
}
