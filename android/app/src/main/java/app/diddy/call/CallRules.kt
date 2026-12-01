package app.diddy.call

import java.nio.ByteBuffer

/**
 * Rules of a running call that do not depend on LiveKit (who is heard at which volume, when the
 * microphone may go on, when the phone as the computer's camera leaves). Pure, so the tests can
 * check them; CallSession applies them.
 */
object CallRules {
    // MARK: Playback

    /** The Matrix user of a LiveKit identity: `@user:server:DEVICE`, else the identity itself. */
    fun playbackUser(identity: String?): String? = identity?.let { CallLogic.split(it)?.first ?: it }

    /** What one remote audio track should do: its volume, and whether the server sends it at all. */
    data class Playback(val volume: Double, val enabled: Boolean)

    /**
     * Deafened, as the computer's camera (the call plays on the computer), or your own other device
     * (your own voice, back with a delay): silent. A screen share's sound plays only while you
     * watch that share (#206), at the person's volume (Android has no separate stream volume yet).
     */
    fun playback(
        userId: String?,
        ownUserId: String,
        deafened: Boolean,
        companion: Boolean,
        shareAudio: Boolean,
        watched: Boolean,
        personVolume: Double,
    ): Playback {
        val silenced = deafened || companion || (userId != null && userId == ownUserId)
        if (shareAudio) {
            val on = watched && !silenced
            return Playback(if (on) personVolume else 0.0, on)
        }
        return Playback(if (silenced) 0.0 else personVolume, true)
    }

    // MARK: Microphone

    /**
     * The microphone permission arrived late: switch the microphone on only for the call that was
     * waiting for it, and only when nobody chose otherwise (deafened, or the computer's camera only).
     */
    fun microphoneAfterPermission(waiting: Boolean, closed: Boolean, deafened: Boolean, companionMicrophone: Boolean?): Boolean =
        waiting && !closed && !deafened && companionMicrophone != false

    /**
     * The microphone track and its gate. App sound of a shared screen is mixed into the microphone
     * track (LiveKit 2.30 has no second audio source), so while it plays the track stays on and
     * only the voice part is silenced; otherwise a muted microphone is a muted track.
     */
    data class MicrophoneTrack(val trackOn: Boolean, val voiceSilenced: Boolean)

    fun microphoneTrack(wanted: Boolean, appSound: Boolean, trackPublished: Boolean): MicrophoneTrack =
        MicrophoneTrack(trackOn = wanted || (appSound && trackPublished), voiceSilenced = !wanted)

    /**
     * Capture processing: with app sound in the mix, noise suppression and auto gain would treat
     * music as noise, so they are off while it plays; echo cancellation stays as set.
     */
    data class Capture(val noiseSuppression: Boolean, val echoCancellation: Boolean, val autoGainControl: Boolean)

    fun capture(noiseSuppression: Boolean, voiceProcessing: Boolean, appSound: Boolean): Capture =
        Capture(noiseSuppression && !appSound, voiceProcessing, voiceProcessing && !appSound)

    /** Overwrites the first [bytes] of a capture buffer with silence (8-bit PCM is unsigned). */
    fun silence(buffer: ByteBuffer, bytes: Int, eightBit: Boolean) {
        val end = minOf(bytes, buffer.capacity())
        val value: Byte = if (eightBit) 0x80.toByte() else 0
        for (i in 0 until end) buffer.put(i, value)
    }

    // MARK: Companion

    const val COMPANION_TICK_MS = 5_000L
    /** The computer must show up this soon after the phone joined. */
    const val COMPANION_FIRST_SEEN_MS = 30_000L
    /** Gone this long after it was there (and no leave event came), the phone leaves too. */
    const val COMPANION_MISSING_MS = 30_000L

    /** Whether a LiveKit identity is the given device of a user (`@user:server:DEVICE`). */
    fun isDevice(identity: String?, userId: String, deviceId: String): Boolean {
        val (user, device) = identity?.trim()?.let(CallLogic::split) ?: return false
        return user == userId && device == deviceId
    }

    /** Watching the computer: when it was first seen, and since when it is missing. */
    data class CompanionWatch(val sinceJoinMs: Long = 0, val seen: Boolean = false, val missingMs: Long = 0) {
        fun step(present: Boolean, elapsedMs: Long): CompanionWatch = when {
            present -> CompanionWatch(sinceJoinMs + elapsedMs, seen = true, missingMs = 0)
            else -> copy(sinceJoinMs = sinceJoinMs + elapsedMs, missingMs = if (seen) missingMs + elapsedMs else 0)
        }

        /** Never there within the deadline, or gone too long: the phone must not go on sending alone. */
        val leave: Boolean
            get() = if (seen) missingMs >= COMPANION_MISSING_MS else sinceJoinMs >= COMPANION_FIRST_SEEN_MS
    }
}
