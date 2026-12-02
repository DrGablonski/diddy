package app.diddy.call

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

import java.nio.ByteBuffer

/**
 * Rules of a running call that do not depend on LiveKit (who is heard at which volume, when the
 * microphone may go on, when the phone as the computer's camera leaves). Pure, so the tests can
 * check them; CallSession applies them.
 */
object CallRules {
    // MARK: Playback

    /**
     * The Matrix user of a LiveKit identity: `@user:server:DEVICE`, a hashed identity of the newer
     * kind that [book] knows from a verified key, else the identity itself.
     */
    fun playbackUser(identity: String?, book: IdentityBook? = null): String? =
        identity?.let { device(it, book)?.first ?: it }

    /** User and device of a LiveKit identity, legacy or (verified through [book]) hashed. */
    fun device(identity: String, book: IdentityBook?): Pair<String, String>? =
        CallLogic.split(identity.trim()) ?: book?.owner(identity.trim())

    /**
     * Owners of hashed LiveKit identities (Element Call's newer memberships, CallLogic
     * `rtcBackendIdentity`). Fed only with media-key messages whose Olm sender matched the named
     * device, the same proof the key handling uses: the hash covers that sender, so a hashed
     * identity cannot be claimed for someone else. Bounded.
     */
    class IdentityBook(private val limit: Int = 256) {
        private val owners = LinkedHashMap<String, Pair<String, String>>()

        fun add(userId: String, deviceId: String, memberId: String?) {
            if (memberId.isNullOrEmpty()) return
            val hashed = CallLogic.rtcBackendIdentity(userId, deviceId, memberId)
            owners.remove(hashed)
            owners[hashed] = userId to deviceId
            while (owners.size > limit) owners.remove(owners.keys.first())
        }

        fun owner(identity: String): Pair<String, String>? = owners[identity]
    }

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

    /**
     * Whether a remote track is received at all. Auto-subscribe is off: LiveKit starts an audio
     * track before it reports it (TrackSubscribed), so an unwatched share's sound would play for
     * a moment. Everything else is subscribed as soon as it is announced; a screen share's sound
     * only by the playback rule (while you watch that share).
     */
    fun subscribed(shareAudio: Boolean, playback: Playback?) = !shareAudio || playback?.enabled == true

    // MARK: Microphone

    /**
     * Whether you want your voice to go out, kept apart from the LiveKit track: off when you muted
     * (also as the computer's camera only, or by the computer's command) or deafened. Every start
     * of the microphone reads it again, also after each wait, so deafen during "Connecting…" or a
     * late permission never opens it.
     */
    fun microphoneWanted(muted: Boolean, deafened: Boolean) = !muted && !deafened

    /**
     * The one microphone wish and camera target of a call, and its deafen. Every input changes
     * them in the order it arrives: a tap on this phone, the computer's command, deafen (lifted only
     * by a tap here: Unmute or Undeafen, never by the computer); the
     * request's values ([request]) only while nothing else was set. The buttons show [microphoneShown]
     * and [camera] and their taps switch exactly these, never the LiveKit track (which may still be
     * publishing). CallSession brings LiveKit to [microphoneTarget] / [cameraTarget] in one routine
     * after every change.
     */
    class MediaWishes(microphone: Boolean = true, camera: Boolean = false) {
        var microphone by mutableStateOf(microphone)
            private set
        var camera by mutableStateOf(camera)
            private set
        var deafened by mutableStateOf(false)
            private set
        private var touched = false

        /** The microphone button: the wish, off while deafened. */
        val microphoneShown: Boolean get() = microphoneWanted(muted = !microphone, deafened = deafened)

        /** The request's values (the computer's camera and microphone): only before any other input. */
        fun request(microphone: Boolean, camera: Boolean) {
            if (touched) return
            this.microphone = microphone
            this.camera = camera
        }

        /** Microphone on or off by a tap on this phone. On lifts a deafen, like Unmute. */
        fun wantMicrophone(on: Boolean) {
            touched = true
            microphone = on
            if (on) deafened = false
        }

        /**
         * The computer's microphone command: changes the wish, never a deafen on this phone. The
         * voice then goes out only after you undeafen here.
         */
        fun remoteMicrophone(on: Boolean) {
            touched = true
            microphone = on
        }

        /** A tap on the microphone button: switches what it shows. */
        fun tapMicrophone(): Boolean = (!microphoneShown).also { wantMicrophone(it) }

        fun wantCamera(on: Boolean) {
            touched = true
            camera = on
        }

        /** A tap on the camera button: switches what it shows. */
        fun tapCamera(): Boolean = (!camera).also { wantCamera(it) }

        fun deafen(on: Boolean) {
            touched = true
            deafened = on
        }

        /** What the microphone should be: wished, not deafened, the media may start, and permission. */
        fun microphoneTarget(mediaAllowed: Boolean, permission: Boolean) = microphoneShown && mediaAllowed && permission

        /** What the camera should be. */
        fun cameraTarget(mediaAllowed: Boolean, permission: Boolean) = camera && mediaAllowed && permission
    }

    /** The voice may pass only when it is wanted and the track is really on. */
    fun voiceOpen(wanted: Boolean, trackOn: Boolean) = wanted && trackOn

    /**
     * The voice gate on the microphone track, read on the audio thread for every buffer. It sits on
     * the track before LiveKit starts it (the first publish starts capture inside
     * `setMicrophoneEnabled`). [opened]: the last settled microphone sync let the voice through;
     * [wanted]: the wish right now, set the moment mute, deafen or the computer's command changes
     * it. The voice passes only when both say so, so a deafen during a publish or after a
     * settled sync silences it at the next buffer without waiting for the track change.
     */
    class VoiceSwitch {
        @Volatile var opened = false
        @Volatile var wanted = false
        val passes: Boolean get() = opened && wanted
    }

    /**
     * App sound of a shared screen: LiveKit's ScreenAudioCapturer opens its AudioRecord only in the
     * first audio callback and releases it after a read error, without telling anyone. So the
     * indicator is tied to what really arrives: [confirmed] after the first captured buffer,
     * [failed] after [missLimit] callbacks in a row without one (before or after the start).
     * Called on the audio thread; [step] returns a change to report, else null.
     */
    class AppSoundWatch(private val missLimit: Int = 150) {
        enum class Change { CONFIRMED, FAILED }

        private var misses = 0
        @Volatile var confirmed = false
            private set
        @Volatile var failed = false
            private set

        fun step(captured: Boolean): Change? {
            if (captured) {
                misses = 0
                if (confirmed && !failed) return null
                confirmed = true
                failed = false
                return Change.CONFIRMED
            }
            if (failed) return null
            if (++misses < missLimit) return null
            failed = true
            confirmed = false
            return Change.FAILED
        }
    }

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

    /**
     * Brings something that switches with a suspending call (the camera) to [target], read anew
     * after every switch, so a command that came meanwhile wins and an older value read before is
     * never applied. Stops when it matches, when the target is null, when a switch changed nothing
     * (no permission, an error), or after [maxSteps].
     */
    suspend fun reconcile(target: () -> Boolean?, current: () -> Boolean, maxSteps: Int = 4, switch: suspend () -> Unit) {
        repeat(maxSteps) {
            val wanted = target() ?: return
            val before = current()
            if (before == wanted) return
            switch()
            if (current() == before) return
        }
    }

    // MARK: Notification

    /** A Hang Up from a call's notification ends only that call (an unbound one ends nothing). */
    fun hangUpMatches(notificationSerial: Int, runningSerial: Int) = notificationSerial != 0 && notificationSerial == runningSerial

    /** Request code of a call's Hang Up: its own per call, apart from the app's other codes (< 1000). */
    fun hangUpRequestCode(serial: Int) = 1_000 + Math.floorMod(serial, 1_000_000)

    // MARK: Membership

    /** A membership write of a session that has left is dropped (MembershipWriter). */
    fun membershipWriteAllowed(left: Boolean) = !left

    /**
     * A request for a state key that had timed out ended after a newer one was started
     * (MembershipWriter): it may have landed last, so the newest intent is written once more. A
     * session's membership only while that session has not left (its `{}` follows, or followed).
     */
    fun rewriteNewest(endedSeq: Long, newestSeq: Long, newestIsLeave: Boolean, newestLeft: Boolean) =
        endedSeq < newestSeq && (newestIsLeave || !newestLeft)

    /** The newest membership request is kept only while timed-out ones still run (MembershipWriter). */
    fun releaseNewest(lateRequests: Int) = lateRequests <= 0

    /** The leave's empty state: over our own membership, or none, never over a newer session's. */
    fun membershipLeaveAllowed(ownerIsSelf: Boolean, ownerIsNone: Boolean, alsoIfUnwritten: Boolean) =
        ownerIsSelf || (ownerIsNone && alsoIfUnwritten)

    // MARK: Companion

    const val COMPANION_TICK_MS = 5_000L
    /** The computer must show up this soon after the phone joined. */
    const val COMPANION_FIRST_SEEN_MS = 30_000L
    /** Gone this long after it was there (and no leave event came), the phone leaves too. */
    const val COMPANION_MISSING_MS = 30_000L

    /** Whether a LiveKit identity is the given device of a user (legacy, or hashed via [book]). */
    fun isDevice(identity: String?, userId: String, deviceId: String, book: IdentityBook? = null): Boolean {
        val (user, device) = identity?.let { device(it, book) } ?: return false
        return user == userId && device == deviceId
    }

    /**
     * A participant left. While our own connection reconnects, LiveKit drops every remote
     * participant for a moment (Room.onFullReconnecting): that is not the computer leaving.
     */
    fun companionLeftNow(isComputer: Boolean, computerStillThere: Boolean, reconnecting: Boolean) =
        isComputer && !computerStillThere && !reconnecting

    /** Watching the computer: when it was first seen, and since when it is missing. */
    data class CompanionWatch(val sinceJoinMs: Long = 0, val seen: Boolean = false, val missingMs: Long = 0) {
        /** [elapsedMs] from a monotonic clock; time while reconnecting is not passed in. */
        fun step(present: Boolean, elapsedMs: Long): CompanionWatch = when {
            present -> CompanionWatch(sinceJoinMs + elapsedMs, seen = true, missingMs = 0)
            else -> copy(sinceJoinMs = sinceJoinMs + elapsedMs, missingMs = if (seen) missingMs + elapsedMs else 0)
        }

        /** Never there within the deadline, or gone too long: the phone must not go on sending alone. */
        val leave: Boolean
            get() = if (seen) missingMs >= COMPANION_MISSING_MS else sinceJoinMs >= COMPANION_FIRST_SEEN_MS
    }
}
