import AVFoundation
import Foundation
import LiveKit

extension CallSession {
    /// The microphone options of a new call: "Voice processing" in Settings > Calls (echo
    /// cancellation, auto gain and the system's noise suppression). RNNoise is separate.
    static func audioCaptureOptions() -> LiveKit.AudioCaptureOptions {
        let on = CallPrefs.voiceProcessing
        return LiveKit.AudioCaptureOptions(echoCancellation: on, autoGainControl: on, noiseSuppression: on)
    }

    /// Plays everybody at the level you gave them: the volume of a person (0-200 %, 0 when muted
    /// for me) for their voice, the share volume for their screen-share sound, both times the
    /// output volume of the devices menu. Deafened means silence. A share's sound stays at 0 until
    /// you watch that share (#206): switching its track off on the server takes a moment, and a
    /// new track would play meanwhile.
    func applyPlaybackVolumes() {
        // As the computer's camera/microphone the phone stays silent: the call plays on the computer
        // (two devices playing it in one room would echo).
        let master = companion == nil ? extras.outputVolume : 0
        for participant in liveKitRoom.remoteParticipants.values {
            let userId = participant.identity.flatMap { Self.split(identity: $0.stringValue)?.userId }
                ?? participant.identity?.stringValue ?? ""
            // Your own other device (e.g. your computer in the same call) is never played: it is your
            // own voice, back with a delay. Desktop does the same (userVolume.ts).
            let ownDevice = userId == ownUserIdForUI
            let voice = deafened || ownDevice ? 0 : extras.voices.playbackLevel(userId) * master
            let stream = deafened || ownDevice ? 0 : extras.streams.playbackLevel(userId) * master
            let watched = participant.identity.map { watchedShares.contains($0.stringValue) } ?? false
            for publication in participant.audioTracks {
                guard let track = publication.track as? LiveKit.RemoteAudioTrack else { continue }
                track.volume = CallSharePlayback.volume(
                    isShareAudio: publication.source == .screenShareAudio, watched: watched, voice: voice, stream: stream
                )
            }
        }
    }

    // MARK: Input and output devices

    /// The microphones the system offers right now (built-in, headset, Bluetooth, USB).
    static var availableInputs: [AVAudioSessionPortDescription] {
        AVAudioSession.sharedInstance().availableInputs ?? []
    }

    /// The microphone in use.
    static var currentInputUid: String? {
        AVAudioSession.sharedInstance().currentRoute.inputs.first?.uid
    }

    /// The microphone chosen in the devices sheet; nil when the system picks.
    static var preferredInputUid: String? {
        AVAudioSession.sharedInstance().preferredInput?.uid
    }

    /// Picks a microphone for the call (nil: the system's choice).
    static func selectInput(uid: String?) throws {
        let session = AVAudioSession.sharedInstance()
        guard let uid else {
            try session.setPreferredInput(nil)
            return
        }
        guard let port = session.availableInputs?.first(where: { $0.uid == uid }) else {
            throw DiddyError(L("ios.errorsExtra.thisMicrophoneIsNotAvailableAnyMore"))
        }
        try session.setPreferredInput(port)
    }
}
