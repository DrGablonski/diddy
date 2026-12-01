package app.diddy.call

import android.content.Context
import android.content.Intent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import app.diddy.app.DiagLog
import app.diddy.app.Prefs
import app.diddy.app.Sound
import app.diddy.app.Sounds
import app.diddy.matrix.MatrixAccount
import app.diddy.push.CallPush
import app.diddy.util.DiddyError
import app.diddy.util.Http
import app.diddy.util.Json
import app.diddy.util.friendlyMessage
import app.diddy.util.long
import app.diddy.util.obj
import app.diddy.util.str
import com.twilio.audioswitch.AudioDevice
import io.livekit.android.LiveKit
import io.livekit.android.RoomOptions
import io.livekit.android.e2ee.E2EEOptions
import io.livekit.android.e2ee.E2EEState
import io.livekit.android.events.RoomEvent
import io.livekit.android.events.collect
import io.livekit.android.room.Room
import io.livekit.android.room.participant.Participant
import io.livekit.android.room.participant.RemoteParticipant
import io.livekit.android.room.track.CameraPosition
import io.livekit.android.room.track.LocalAudioTrackOptions
import io.livekit.android.audio.AudioBufferCallback
import io.livekit.android.audio.ScreenAudioCapturer
import io.livekit.android.room.track.LocalScreencastVideoTrack
import io.livekit.android.room.track.LocalVideoTrack
import livekit.org.webrtc.ScreenCapturerAndroid
import io.livekit.android.room.track.RemoteAudioTrack
import io.livekit.android.room.track.Track
import io.livekit.android.room.track.VideoTrack
import io.livekit.android.room.track.screencapture.ScreenCaptureParams
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.matrix.rustcomponents.sdk.CallDeclineListener
import org.matrix.rustcomponents.sdk.RtcTransport
import org.matrix.rustcomponents.sdk.TaskHandle
import org.matrix.rustcomponents.sdk.ToDeviceMessage
import org.matrix.rustcomponents.sdk.ToDeviceMessageListener
import java.security.SecureRandom

/** Someone in the call, shaped for the UI (ios CallMember). */
data class CallMember(
    val id: String,
    val userId: String,
    val name: String,
    val avatarUrl: String?,
    val isLocal: Boolean,
    val isSpeaking: Boolean,
    val microphoneOn: Boolean,
    val camera: VideoTrack? = null,
    val screenShare: VideoTrack? = null,
    /** In the call according to Matrix, but not connected to the media server (yet). */
    val isConnecting: Boolean = false,
)

/**
 * A voice channel or call connection (ios CallSession): MatrixRTC membership, LiveKit media and
 * Element Call's per-participant media keys over encrypted to-device messages.
 */
class CallSession(private val context: Context, val account: MatrixAccount, private val matrixRoom: org.matrix.rustcomponents.sdk.Room, val roomName: String) {
    val roomId: String = matrixRoom.id()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    var members by mutableStateOf<List<CallMember>>(emptyList())
        private set
    var state by mutableStateOf("Connecting…")
        private set
    var connected by mutableStateOf(false)
        private set
    var microphoneOn by mutableStateOf(true)
        private set
    var deafened by mutableStateOf(false)
        private set
    var cameraOn by mutableStateOf(false)
        private set
    var screenSharing by mutableStateOf(false)
        private set
    var speakerOn by mutableStateOf(Prefs.bool(SPEAKER_KEY, true))
        private set
    var outgoing by mutableStateOf(OutgoingRing.NONE)
        private set
    var lastError by mutableStateOf<String?>(null)
    /** The participant (LiveKit identity) whose screen share this device shows big; only its sound plays. */
    var watchedShare: String?
        get() = watchedShareState
        set(value) {
            if (value == watchedShareState) return
            watchedShareState = value
            applyVolumes()
        }
    private var watchedShareState by mutableStateOf<String?>(null)

    enum class OutgoingRing { NONE, RINGING, NO_ANSWER }

    /** Set when this phone joins as the computer's camera and microphone (companion). */
    var companion: CompanionRole? = null
        set(value) {
            field = value
            // As the computer's camera only, the microphone starts muted (a wish, not a track state).
            microphoneMuted = CallRules.mutedAtJoin(value?.media?.microphone)
            if (!microphoneReady) microphoneOn = microphoneWanted
        }
    var onCompanionComputerGone: (() -> Unit)? = null
    private var companionJob: Job? = null
    private var companionHeartbeatJob: Job? = null
    private var companionWatch = CallRules.CompanionWatch()
    /** Our own connection is reconnecting: LiveKit has dropped every remote participant meanwhile. */
    private var reconnecting = false
    private var companionSent: CompanionProtocol.Media? = null
    private var companionSendJob: Job? = null

    var onDropped: (() -> Unit)? = null
    var onDeclined: ((String) -> Unit)? = null

    private val keyProvider = BinaryKeyProvider()
    val liveKitRoom: Room = LiveKit.create(context.applicationContext)
    private var encrypted = false
    private var closed = false
    private var leaving = false
    private var ownKey = ByteArray(0)
    private var ownKeyIndex = 0
    private val keyMutex = Mutex()
    /** Authorized call memberships (legacy identity to `created_ts`), without this device. */
    private var keyMembers = emptyMap<String, Long>()
    /** Devices that have our current key, with the membership they had when it was sent. */
    private var keySharedWith = emptyMap<String, Long>()
    /** Every media key others sent us, set for each LiveKit identity it belongs to. */
    private val receivedKeys = CallLogic.ReceivedKeyStore()
    private var keysFrom = emptySet<String>()
    private val missingKeys = CallLogic.MissingKeyWatch()
    private val keyRecovery = CallLogic.KeyRecovery()
    /** Remote tracks that cannot be decrypted (a key slot is missing), from LiveKit's E2EE states. */
    private val keyTrouble = CallLogic.KeyTrouble()
    /** A device with our key left: the new key must be in use soon, or sending pauses. */
    private val rotationGuard = CallLogic.RotationGuard()
    private var rotationWatch: Job? = null
    /** Outgoing media are encrypted with a key nobody has until the new key is in use. */
    private var sendingPaused = false
    private val disconnectedDevices = mutableSetOf<String>()
    private var keysJob: Job? = null
    var encryptionStatus by mutableStateOf("Checking encryption…")
        private set
    private var toDeviceHandle: TaskHandle? = null
    private var declineHandle: TaskHandle? = null
    private var transport: CallLogic.Transport? = null
    private var membershipCreatedTs: Long? = null
    private var membershipEventId: String? = null
    private var eventsJob: Job? = null
    private var refreshJob: Job? = null
    private var ringTimeout: Job? = null
    /** You muted (or the computer did, or this phone is its camera only). Deafen is separate. */
    private var microphoneMuted = false
    /** connect() got to where the microphone may start; before that only the wish changes. */
    private var microphoneReady = false
    private val microphoneMutex = Mutex()
    private val microphoneWanted get() = CallRules.microphoneWanted(microphoneMuted, deafened)
    /** Closed until the microphone is really on and wanted (syncMicrophone). */
    private val voiceGate = VoiceGate().also { it.silenced = true }
    /** Owners of hashed LiveKit identities, from verified media-key messages (CallRules.IdentityBook). */
    private val identityBook = CallRules.IdentityBook()
    /** Every write of our `call.member` goes through here (MembershipWriter). */
    private val membershipToken by lazy { MembershipWriter.token(roomId, stateKey) }
    /** This call, for its notification's Hang Up (CallService). */
    val serial: Int = nextSerial.incrementAndGet()

    /** The shared YouTube video of this call (Watch Together). */
    val watchTogether = WatchTogetherSession(
        account, roomId,
        devices = { watchDevices() },
        isMember = { userId -> members.any { it.userId == userId } || userId in (account.summary(roomId)?.callParticipants ?: emptyList()) },
    )

    private fun watchDevices(): List<WatchDevice> = liveKitRoom.remoteParticipants.values.mapNotNull { participant ->
        participant.identity?.value?.let(CallLogic::split)?.let { (user, device) -> WatchDevice(user, device) }
    }

    private val ownUserId get() = account.userId
    private val ownDeviceId get() = account.deviceId
    private val ownIdentity get() = CallLogic.identity(ownUserId, ownDeviceId)
    /** Our real LiveKit identity (the voice server issues it); keys are set for this one. */
    private val localKeyIdentity get() = liveKitRoom.localParticipant.identity?.value ?: ownIdentity
    private val stateKey get() = CallLogic.stateKey(ownUserId, ownDeviceId)

    // MARK: Connect / disconnect

    /** Left while joining: stop here, disconnect() has already cleaned up. */
    private fun ensureOpen() {
        if (closed) throw kotlinx.coroutines.CancellationException("left while joining")
    }

    suspend fun connect() {
        // An unavailable encryption state is an error, never permission to send plaintext.
        encrypted = matrixRoom.isEncrypted()
        encryptionStatus = if (encrypted) "End-to-end encrypted · checking members" else "Not end-to-end encrypted"
        val chosen = chooseTransport()
        ensureOpen()
        transport = chosen
        state = "Getting voice server access…"
        val token = account.client.requestOpenidToken()
        ensureOpen()
        val sfu = requestSfuConfig(chosen.serviceUrl, token)
        ensureOpen()
        if (encrypted) {
            ownKey = ByteArray(16).also { SecureRandom().nextBytes(it) }
            toDeviceHandle = account.client.subscribeToCustomToDeviceMessages(
                listOf(CallLogic.KEYS_EVENT_TYPE),
                object : ToDeviceMessageListener {
                    override fun onMessage(message: ToDeviceMessage) {
                        scope.launch {
                            rememberKeyOwner(message)
                            receiveKeys(message)
                        }
                    }
                },
            )
        }
        liveKitRoom.setRoomOptions(
            RoomOptions(
                adaptiveStream = true,
                dynacast = true,
                e2eeOptions = if (encrypted) E2EEOptions(keyProvider = keyProvider) else null,
                audioTrackCaptureDefaults = captureOptions(appSound = false),
            ),
        )
        eventsJob = scope.launch { liveKitRoom.events.collect { onEvent(it) } }
        state = "Connecting…"
        liveKitRoom.connect(sfu.first, sfu.second)
        ensureOpen()
        if (encrypted) keyProvider.install(localKeyIdentity, ownKeyIndex, ownKey)
        applySpeaker()
        // Whoever is in the call already: their shares start silent, deafen and own devices apply.
        applyVolumes()
        refreshMembers()
        ensureOpen()
        try {
            sendMembership()
        } catch (e: Exception) {
            throw DiddyError("You do not have permission to join a call in this room. An admin has to allow it.")
        }
        // Left during the membership write: disconnect() takes it back behind this write
        // (MembershipWriter), or the write was dropped.
        ensureOpen()
        if (encrypted) refreshKeys()
        // Read now, not at join time: the permission may have been granted meanwhile. The wish
        // (muted, deafened during "Connecting…", the computer's camera only) decides, not this call.
        // Too late for the computer (it stopped waiting or called it off): the microphone stays off.
        val role = companion
        if (role != null && !CompanionService.mayStartMedia(role)) microphoneMuted = true
        microphoneReady = true
        syncMicrophone()
        ensureOpen()
        connected = true
        state = "Voice connected"
        // As the computer's silent camera, the phone shows no shared video either.
        if (companion == null) watchTogether.start()
        scheduleMembershipRefresh()
        if (encrypted) keysJob = scope.launch {
            while (!closed) {
                delay(5_000)
                refreshKeys()
            }
        }
        refreshMembers()
    }

    suspend fun disconnect() {
        leaving = true
        stopOutgoingRing()
        if (closed) return
        closed = true
        val wasConnected = connected
        members = emptyList()
        connected = false
        microphoneOn = false
        cameraOn = false
        screenSharing = false
        state = "Disconnected"
        refreshJob?.cancel()
        keysJob?.cancel()
        ownKey.fill(0)
        companionJob?.cancel()
        companionHeartbeatJob?.cancel()
        watchTogether.stop()
        toDeviceHandle?.cancel()
        toDeviceHandle = null
        // Stop sending first: microphone, camera, screen and app sound end here, before any
        // network wait below. Room.disconnect() stops and unpublishes every local track at once
        // (no suspending publish lock, unlike setCameraEnabled/setScreenShareEnabled).
        stopAppAudio()
        eventsJob?.cancel()
        runCatching { liveKitRoom.disconnect() }.onFailure { DiagLog.write("call: media disconnect failed: ${it.javaClass.simpleName}") }
        // Then tell the others; these may hang on a slow homeserver without anything going out.
        if (companion != null) runCatching { sendCompanionState(joined = false) }
        // An empty content ends our membership for everyone else. It waits for this call's pending
        // membership writes (join, key recovery), later ones are dropped, and it never clears the
        // membership of a newer call in the same room.
        runCatching {
            MembershipWriter.leave(membershipToken, alsoIfUnwritten = wasConnected || membershipCreatedTs != null) {
                matrixRoom.sendStateEventRaw(CallLogic.MEMBER_EVENT_TYPE, stateKey, "{}")
            }
        }.onFailure { DiagLog.write("call: membership not ended: ${it.javaClass.simpleName}") }
        liveKitRoom.release()
        scope.cancel()
    }

    // MARK: Controls

    suspend fun toggleMicrophone(allowed: Boolean) {
        val enable = !microphoneOn
        if (enable && !allowed) {
            lastError = "Microphone access is off. Allow it for Diddy in Android's settings."
            return
        }
        setMicrophoneWish(enable)
        if (connected) Sounds.play(if (enable) Sound.UNMUTE else Sound.MUTE)
        refreshMembers()
    }

    /** Your choice for the microphone, kept apart from the track; closes at once, opens via syncMicrophone. */
    private suspend fun setMicrophoneWish(on: Boolean) {
        microphoneMuted = !on
        if (on && deafened) {
            deafened = false
            applyVolumes()
        }
        wishChanged()
        syncMicrophone()
    }

    /** The voice stops the moment you no longer want it, even while a track change is pending. */
    private fun wishChanged() {
        if (!microphoneWanted) voiceGate.silenced = true
        // While joining, the button shows the wish; connect() applies it.
        if (!microphoneReady) microphoneOn = microphoneWanted
    }

    suspend fun toggleDeafen() {
        deafened = !deafened
        applyVolumes()
        Sounds.play(if (deafened) Sound.DEAFEN else Sound.UNDEAFEN)
        wishChanged()
        syncMicrophone()
        refreshMembers()
    }

    fun toggleSpeaker() {
        speakerOn = !speakerOn
        Prefs.setBool(SPEAKER_KEY, speakerOn)
        applySpeaker()
    }

    /** Speaker or earpiece; a headset or Bluetooth device always wins. */
    private fun applySpeaker() {
        val handler = liveKitRoom.audioSwitchHandler ?: return
        val devices = handler.availableAudioDevices
        val external = devices.firstOrNull { it is AudioDevice.BluetoothHeadset || it is AudioDevice.WiredHeadset }
        val wanted = external ?: if (speakerOn) devices.firstOrNull { it is AudioDevice.Speakerphone } else devices.firstOrNull { it is AudioDevice.Earpiece }
        handler.selectDevice(wanted)
    }

    suspend fun toggleCamera(allowed: Boolean) {
        if (!cameraOn && !allowed) {
            lastError = "Camera access is off. Allow it for Diddy in Android's settings."
            return
        }
        try {
            liveKitRoom.localParticipant.setCameraEnabled(!cameraOn)
            cameraOn = !cameraOn
            Sounds.play(if (cameraOn) Sound.CAMERA_ON else Sound.CAMERA_OFF)
        } catch (e: Exception) {
            lastError = "The camera could not be started."
        }
        refreshMembers()
    }

    private var front = true

    fun flipCamera() {
        val track = liveKitRoom.localParticipant.getTrackPublication(Track.Source.CAMERA)?.track as? LocalVideoTrack ?: return
        front = !front
        runCatching { track.switchCamera(position = if (front) CameraPosition.FRONT else CameraPosition.BACK) }
    }

    /** Sound of other apps while the screen is shared, mixed into the microphone track. */
    private var screenAudio: ScreenAudioCapturer? = null
    /** Whether the shared screen carries app sound (for the hint in the call screen). */
    var sharingAppAudio by mutableStateOf(false)
        private set

    /** Starts sharing the screen with the permission Android gave (MediaProjection). */
    suspend fun startScreenShare(permission: Intent) {
        try {
            val started = liveKitRoom.localParticipant.setScreenShareEnabled(true, ScreenCaptureParams(permission, onStop = {
                scope.launch { stopScreenShare() }
            }))
            screenSharing = started
            if (started) {
                Sounds.play(Sound.SCREEN_SHARE_STARTED)
                startAppAudio()
            } else {
                lastError = "Screen sharing did not start."
            }
        } catch (e: Exception) {
            lastError = "Screen sharing did not start: ${e.friendlyMessage}"
        }
        refreshMembers()
    }

    /**
     * App sound with the shared screen (AudioPlaybackCapture, Android 10+). Only what Android
     * lets other apps record: media, games and unknown sound, never calls, and never apps that
     * opt out or protected (DRM) content. Diddy's own sound (the call, the soundboard, Watch
     * Together) is left out, so nobody hears themselves back.
     *
     * LiveKit Android 2.30 has one audio source for all local tracks (the microphone of its
     * JavaAudioDeviceModule), so app sound cannot go out as its own SCREEN_SHARE_AUDIO track; it
     * is mixed into the microphone track. While it plays, a muted microphone keeps the track on
     * with its voice part silenced (setMicrophone), and noise suppression and auto gain are off.
     */
    // RECORD_AUDIO is checked right below (CallManager.microphoneAllowed).
    @android.annotation.SuppressLint("MissingPermission")
    private suspend fun startAppAudio() {
        if (android.os.Build.VERSION.SDK_INT < 29 || !CallPrefs.shareAppAudio || companion != null || !CallManager.microphoneAllowed) return
        val track = liveKitRoom.localParticipant.getTrackPublication(Track.Source.SCREEN_SHARE)?.track as? LocalScreencastVideoTrack ?: return
        val projection = (track.capturer as? ScreenCapturerAndroid)?.mediaProjection ?: return
        val capturer = try {
            ScreenAudioCapturer(projection) { builder ->
                builder.addMatchingUsage(android.media.AudioAttributes.USAGE_MEDIA)
                builder.addMatchingUsage(android.media.AudioAttributes.USAGE_GAME)
                builder.addMatchingUsage(android.media.AudioAttributes.USAGE_UNKNOWN)
                builder.excludeUid(android.os.Process.myUid())
            }
        } catch (e: Exception) {
            DiagLog.write("call: app sound not available: ${e.javaClass.simpleName}")
            lastError = "App sound could not be captured; only the screen is shared."
            return
        }
        screenAudio = capturer
        applyCaptureOptions()
        // A muted microphone keeps its track on now, with only the voice silenced.
        syncMicrophone()
        // Shown only when the sound really goes out: the capture runs and the microphone track
        // carrying it is on. Without that track (never started, e.g. joined without permission and
        // deafened since) nothing would be sent; the voice stays gated either way.
        val publication = liveKitRoom.localParticipant.getTrackPublication(Track.Source.MICROPHONE)
        if (screenAudio !== capturer || publication?.track == null || publication.muted) {
            if (screenAudio === capturer) stopAppAudio() else if (android.os.Build.VERSION.SDK_INT >= 29) runCatching { capturer.releaseAudioResources() }
            if (!closed) syncMicrophone()
            lastError = "App sound is not shared: it goes out with your microphone, which is not running. Turn the microphone on once, then share again."
            DiagLog.write("call: app sound not shared, no microphone track")
            return
        }
        sharingAppAudio = true
        DiagLog.write("call: app sound shared with the screen")
    }

    /** Ends app sound; the voice gate stays as it is, so a muted microphone stays silent. */
    private fun stopAppAudio() {
        val capturer = screenAudio ?: return
        screenAudio = null
        sharingAppAudio = false
        attachSoundboard()
        applyCaptureOptions()
        if (android.os.Build.VERSION.SDK_INT >= 29) runCatching { capturer.releaseAudioResources() }
    }

    suspend fun stopScreenShare() {
        if (!screenSharing) return
        stopAppAudio()
        // Without app sound a muted microphone is a muted track again.
        if (!closed) syncMicrophone()
        runCatching { liveKitRoom.localParticipant.setScreenShareEnabled(false) }
        screenSharing = false
        Sounds.play(Sound.SCREEN_SHARE_STOPPED)
        refreshMembers()
    }

    /** Voice processing of the microphone track as set, minus what would damage app sound. */
    private fun captureOptions(appSound: Boolean): LocalAudioTrackOptions {
        val rule = CallRules.capture(CallPrefs.noiseSuppression, CallPrefs.voiceProcessing, appSound)
        return LocalAudioTrackOptions(noiseSuppression = rule.noiseSuppression, echoCancellation = rule.echoCancellation, autoGainControl = rule.autoGainControl)
    }

    private fun applyCaptureOptions() {
        val track = liveKitRoom.localParticipant.getTrackPublication(Track.Source.MICROPHONE)?.track as? io.livekit.android.room.track.LocalAudioTrack ?: return
        track.applyOptions(captureOptions(appSound = screenAudio != null))
            .onFailure { DiagLog.write("call: capture options not applied: ${it.javaClass.simpleName}") }
    }

    /** Volume of one person, 0 to 2 (remembered per user like on desktop). */
    fun setVolume(userId: String, volume: Double) {
        CallPrefs.setVolume(userId, volume)
        applyVolumes()
    }

    /**
     * Plays everybody by CallRules.playback: deafened, as the computer's camera and for your own
     * other devices (also with hashed identities, CallRules.IdentityBook) nothing; a screen share's
     * sound only while you watch it. Applied on every participant, publication and subscription
     * event. Deafen and the companion's silence also mute the whole output, so a track LiveKit
     * starts before it reports it (TrackSubscribed) is never heard.
     */
    private fun applyVolumes() {
        if (closed) return
        runCatching { liveKitRoom.setSpeakerMute(deafened || companion != null) }
        for (participant in liveKitRoom.remoteParticipants.values) {
            for ((publication, track) in participant.audioTrackPublications) applyPlayback(participant, publication, track)
        }
    }

    /** The playback rule for one audio publication; also called with the track of a new subscription. */
    private fun applyPlayback(participant: Participant, publication: io.livekit.android.room.track.TrackPublication, track: Track?) {
        if (closed || publication.kind != Track.Kind.AUDIO) return
        val identity = participant.identity?.value
        val userId = CallRules.playbackUser(identity, identityBook) ?: participant.sid.value
        val watched = watchedShareState
        val watching = watched != null && (identity ?: participant.sid.value) == watched
        val shareAudio = publication.source == Track.Source.SCREEN_SHARE_AUDIO
        val rule = CallRules.playback(userId, ownUserId, deafened, companion != null, shareAudio, watching, CallPrefs.volume(userId))
        (track as? RemoteAudioTrack)?.setVolume(rule.volume)
        // An unwatched share's sound is not even received; watching subscribes it again.
        val remote = publication as? io.livekit.android.room.track.RemoteTrackPublication ?: return
        if (shareAudio && remote.isDesired != rule.enabled) remote.setSubscribed(rule.enabled)
    }

    /**
     * Notes who owns a hashed LiveKit identity, from a media-key message whose Olm sender is the
     * device it names (the same check as receiveKeys). Read-only use of the key parser.
     */
    private fun rememberKeyOwner(message: ToDeviceMessage) {
        if (closed || message.eventType != CallLogic.KEYS_EVENT_TYPE) return
        val received = CallLogic.parseKeys(message.content, message.senderId, roomId) ?: return
        val encryption = message.encryptionInfo ?: return
        if (encryption.senderId != message.senderId || encryption.senderDeviceId != received.deviceId) return
        identityBook.add(received.userId, received.deviceId, received.memberId)
        applyVolumes()
    }

    // MARK: MatrixRTC

    private suspend fun chooseTransport(): CallLogic.Transport {
        state = "Finding voice server…"
        // The room state from the server carries origin_server_ts, which memberships without
        // created_ts need; the SDK's copy is the fallback.
        val parsed = runCatching {
            account.clientRequestArray("/_matrix/client/v3/rooms/${MatrixAccount.pathComponent(roomId)}/state")
                .filter { it["type"].str() == CallLogic.MEMBER_EVENT_TYPE }
                .mapNotNull { event ->
                    val key = event["state_key"].str() ?: return@mapNotNull null
                    val content = event["content"].obj() ?: return@mapNotNull null
                    CallLogic.MemberEvent(key, content, event["origin_server_ts"].long())
                }
        }.getOrNull() ?: runCatching { matrixRoom.stateEvents(uniffi.ruma_events.StateEventType.CallMember) }.getOrDefault(emptyList())
            .mapNotNull { event -> Json.obj(event.contentJson)?.let { CallLogic.MemberEvent(event.stateKey, it) } }
        CallLogic.oldestTransport(parsed, stateKey, roomId, System.currentTimeMillis())?.let { return it }
        val transports = runCatching { account.client.discoverRtcTransports() }.getOrNull() ?: emptyList()
        for (transport in transports) {
            if (transport is RtcTransport.LiveKit) {
                val url = transport.serviceUrl ?: transport.url ?: continue
                return CallLogic.Transport(url, roomId)
            }
        }
        throw DiddyError("Your homeserver does not offer a MatrixRTC voice server (MSC4143 rtc_foci / LiveKit). Voice channels need one, like on the desktop app.")
    }

    private suspend fun requestSfuConfig(serviceUrl: String, token: org.matrix.rustcomponents.sdk.OpenIdToken): Pair<String, String> {
        val body = mapOf(
            "room" to roomId,
            "openid_token" to mapOf(
                "access_token" to token.accessToken,
                "token_type" to token.tokenType,
                "matrix_server_name" to token.matrixServerName,
                "expires_in" to token.expiresInSeconds.toLong(),
            ),
            "device_id" to ownDeviceId,
        )
        val answer = Http.request(serviceUrl.trimEnd('/') + "/sfu/get", method = "POST", json = body)
        if (answer.status !in 200..299) throw DiddyError("The voice server refused access (${answer.status}). ${answer.text.take(200)}")
        val json = answer.json ?: throw DiddyError("The voice server answered something unexpected.")
        val url = json["url"].str() ?: throw DiddyError("The voice server sent no address.")
        val jwt = json["jwt"].str() ?: throw DiddyError("The voice server sent no access token.")
        return url to jwt
    }

    /** Join, refresh and key recovery: one at a time, dropped after the leave (MembershipWriter). */
    private suspend fun sendMembership() {
        val transport = transport ?: return
        MembershipWriter.write(membershipToken) {
            val now = System.currentTimeMillis()
            val content = CallLogic.membershipContent(ownUserId, ownDeviceId, transport, now, membershipCreatedTs)
            membershipEventId = matrixRoom.sendStateEventRaw(CallLogic.MEMBER_EVENT_TYPE, stateKey, Json.encode(content))
            if (membershipCreatedTs == null) membershipCreatedTs = now
        }
    }

    private fun scheduleMembershipRefresh() {
        refreshJob?.cancel()
        refreshJob = scope.launch {
            while (true) {
                delay(3L * 60 * 60 * 1000)
                runCatching { sendMembership() }
            }
        }
    }

    /** The microphone permission came while this call asked for it (CallOverlay); the wish decides. */
    suspend fun microphonePermissionGranted() {
        if (closed) return
        if (lastError?.startsWith("Microphone access is off") == true) lastError = null
        syncMicrophone()
        refreshMembers()
    }

    /**
     * Brings the microphone track and the voice gate to what you want. App sound mixed into the
     * microphone track keeps the track on with only the voice silenced. Each pass reads the wish
     * again after the track change (a suspension: deafen, mute or the computer's command may come
     * meanwhile), and the gate opens only at the end, when wish, permission and track agree.
     */
    private suspend fun syncMicrophone() = microphoneMutex.withLock {
        var passes = 0
        while (microphoneReady && !closed && passes++ < 4) {
            val wanted = microphoneWanted
            val allowed = CallManager.microphoneAllowed
            val appSound = screenAudio != null
            val target = wanted && allowed
            val published = liveKitRoom.localParticipant.getTrackPublication(Track.Source.MICROPHONE) != null
            val rule = CallRules.microphoneTrack(target, appSound, published)
            if (rule.voiceSilenced) voiceGate.silenced = true
            attachSoundboard()
            val done = try {
                liveKitRoom.localParticipant.setMicrophoneEnabled(rule.trackOn)
            } catch (e: kotlinx.coroutines.CancellationException) { throw e
            } catch (e: Exception) {
                DiagLog.write("call: microphone not switched: ${e.friendlyMessage}")
                false
            }
            // A track published just now gets the gate and the mixers too.
            attachSoundboard()
            if (closed) break
            if (microphoneWanted != wanted || CallManager.microphoneAllowed != allowed || (screenAudio != null) != appSound) continue
            val trackOn = rule.trackOn && done
            val open = CallRules.voiceOpen(target, trackOn)
            voiceGate.silenced = !open
            microphoneOn = open
            when {
                wanted && !allowed -> lastError = "Microphone access is off. You can listen, and allow it in Android's settings."
                rule.trackOn && !done -> lastError = "The microphone could not be started."
            }
            if (trackOn) applyCaptureOptions()
            return@withLock
        }
        // Not settled: never leave the voice open against the wish.
        if (!microphoneWanted || closed) voiceGate.silenced = true
    }

    // MARK: Companion

    /** Joined as the computer's camera and microphone: say so, start the camera, watch the computer. */
    suspend fun startCompanion() {
        val role = companion ?: return
        DiagLog.write("companion: joined for another own device")
        runCatching { liveKitRoom.localParticipant.updateAttributes(mapOf(CompanionProtocol.ATTRIBUTE to role.deviceId)) }
        // Right before the camera: the computer may have stopped waiting or called it off.
        if (!CompanionService.mayStartMedia(role)) {
            DiagLog.write("companion: the computer stopped waiting, nothing started")
            companionComputerGone()
            return
        }
        applyVolumes()
        if (role.media.camera && !cameraOn) toggleCamera(CallManager.cameraAllowed)
        companionSent = CompanionProtocol.Media(cameraOn, microphoneOn, screenSharing)
        sendCompanionState(joined = true)
        // The heartbeat runs on its own, so a slow homeserver never holds up the watchdog.
        companionHeartbeatJob = scope.launch {
            while (true) {
                delay(CompanionProtocol.HEARTBEAT_SECONDS * 1000L)
                sendCompanionState(joined = true)
            }
        }
        companionJob = scope.launch {
            // Never there within 30 s (a stale offer, the computer left meanwhile), or gone for
            // 30 s without a leave event: the phone must not go on sending on its own. Measured on a
            // monotonic clock; time while our own connection reconnects does not count.
            companionWatch = CallRules.CompanionWatch().step(computerPresent(role), 0)
            var last = android.os.SystemClock.elapsedRealtime()
            while (true) {
                delay(CallRules.COMPANION_TICK_MS)
                val now = android.os.SystemClock.elapsedRealtime()
                val elapsed = now - last
                last = now
                if (ownConnectionReconnecting) continue
                companionWatch = companionWatch.step(computerPresent(role), elapsed)
                if (companionWatch.leave) {
                    DiagLog.write(if (companionWatch.seen) "companion: the computer left the call, leaving too" else "companion: the computer never joined the call, leaving")
                    companionComputerGone()
                    return@launch
                }
            }
        }
    }

    private val ownConnectionReconnecting get() = reconnecting || liveKitRoom.state == Room.State.RECONNECTING

    private fun computerPresent(role: CompanionRole, except: Participant? = null): Boolean =
        liveKitRoom.remoteParticipants.values.any { it !== except && CallRules.isDevice(it.identity?.value, ownUserId, role.deviceId, identityBook) }

    private fun companionComputerGone() {
        if (closed || leaving) return
        companionJob?.cancel()
        companionHeartbeatJob?.cancel()
        onCompanionComputerGone?.invoke()
    }

    /** The computer left the media server: leave at once, unless only our own connection is reconnecting. */
    private fun companionParticipantLeft(participant: Participant) {
        val role = companion ?: return
        if (!connected) return
        val isComputer = CallRules.isDevice(participant.identity?.value, ownUserId, role.deviceId, identityBook)
        if (!CallRules.companionLeftNow(isComputer, computerPresent(role, except = participant), ownConnectionReconnecting)) return
        DiagLog.write("companion: the computer left the call, leaving too")
        companionComputerGone()
    }

    /** After our own reconnect: who is there now decides again (the missing time starts from here). */
    private fun companionReconnected() {
        val role = companion ?: return
        companionWatch = companionWatch.step(computerPresent(role), 0)
    }

    /** The computer switched the microphone or camera. */
    suspend fun applyCompanionControl(control: CompanionProtocol.Control) {
        // A wish, also while the microphone waits for its permission or the call is still joining.
        control.microphone?.let { on ->
            if (on && !CallManager.microphoneAllowed) lastError = "Microphone access is off. Allow it for Diddy in Android's settings."
            else setMicrophoneWish(on)
        }
        control.camera?.let { if (it != cameraOn) toggleCamera(CallManager.cameraAllowed) }
    }

    private suspend fun sendCompanionState(joined: Boolean) {
        val role = companion ?: return
        val background = !androidx.lifecycle.ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)
        val content = CompanionProtocol.state(role.requestId, ownDeviceId, joined && !closed, CompanionProtocol.Media(cameraOn, microphoneOn, screenSharing), background)
        try {
            account.client.sendEncryptedToDeviceMessage(CompanionProtocol.STATE_TYPE, mapOf(ownUserId to listOf(role.deviceId)), content)
        } catch (e: Exception) {
            DiagLog.write("companion: state not sent: ${e.friendlyMessage}")
        }
    }

    /**
     * Soundboard clips, and app sound while the screen is shared, are mixed into the microphone
     * track, after the voice gate (which silences the voice while you are muted).
     */
    private fun attachSoundboard() {
        val track = liveKitRoom.localParticipant.getTrackPublication(Track.Source.MICROPHONE)?.track as? io.livekit.android.room.track.LocalAudioTrack
        val app = screenAudio
        track?.setAudioBufferCallback(MixedAudio(listOfNotNull(voiceGate, ClipMixer, app)))
    }

    // MARK: Ringing others

    private val someoneElseIsHere: Boolean
        get() = liveKitRoom.remoteParticipants.isNotEmpty() || (account.summary(roomId)?.callParticipants?.any { it != ownUserId } ?: false)

    /** Rings the other person in a DM (or notifies a group) when you are the first one here. */
    suspend fun notifyRoom() {
        val eventId = membershipEventId ?: return
        if (account.isVoiceChannel(roomId) || someoneElseIsHere) return
        val summary = account.summary(roomId) ?: return
        val content = CallLogic.notificationContent(eventId, summary.isDirect, System.currentTimeMillis())
        val notificationId = runCatching { matrixRoom.sendRaw(CallLogic.NOTIFICATION_EVENT_TYPE, Json.encode(content)) }.getOrNull() ?: return
        if (!summary.isDirect || leaving) return
        outgoing = OutgoingRing.RINGING
        Sounds.startRingback()
        scope.launch { CallPush.notify(account, roomId) }
        val me = ownUserId
        declineHandle = runCatching {
            matrixRoom.subscribeToCallDeclineEvents(notificationId, object : CallDeclineListener {
                override fun call(declinerUserId: String) {
                    if (declinerUserId == me) return
                    scope.launch {
                        if (outgoing == OutgoingRing.NONE) return@launch
                        stopOutgoingRing()
                        onDeclined?.invoke(declinerUserId)
                    }
                }
            })
        }.getOrNull()
        ringTimeout = scope.launch {
            delay(CallLogic.RING_LIFETIME_MS)
            if (outgoing != OutgoingRing.RINGING) return@launch
            stopOutgoingRing()
            outgoing = OutgoingRing.NO_ANSWER
            Sounds.play(Sound.NO_ANSWER)
        }
    }

    private fun stopOutgoingRing() {
        ringTimeout?.cancel()
        declineHandle?.cancel()
        declineHandle = null
        if (outgoing == OutgoingRing.RINGING) Sounds.stopLoop()
        outgoing = OutgoingRing.NONE
    }

    // MARK: Media keys

    /** Our key in slot `index` to the member devices (legacy identities); false when not sent. */
    private suspend fun sendKey(key: ByteArray, index: Int, identities: Set<String>): Boolean {
        if (!encrypted || key.isEmpty()) return false
        val recipients = CallLogic.recipients(identities.toList())
        if (recipients.isEmpty()) return true
        val content = CallLogic.keysContent(roomId, ownUserId, ownDeviceId, key, index, System.currentTimeMillis())
        return try {
            account.client.sendEncryptedToDeviceMessage(CallLogic.KEYS_EVENT_TYPE, recipients, Json.encode(content))
            true
        } catch (e: kotlinx.coroutines.CancellationException) { throw e
        } catch (e: Exception) {
            DiagLog.write("call: media key not sent: ${e.friendlyMessage}")
            false
        }
    }

    private val liveIdentities get() = liveKitRoom.remoteParticipants.values.mapNotNull { it.identity?.value }.toSet()

    /**
     * Element Call's key rollout (matrix-js-sdk RTCEncryptionManager, see CallLogic.keyPlan): reads
     * the memberships, sets received keys, sends our key to devices that joined, or a new key to
     * everyone when a device with our key left. Runs every 5 s, so a key that did not go out is
     * tried again then.
     */
    private suspend fun refreshKeys() = keyMutex.withLock {
        if (closed || !encrypted) return@withLock
        try {
            val events = account.clientRequestArray("/_matrix/client/v3/rooms/${MatrixAccount.pathComponent(roomId)}/state")
            if (closed) return@withLock
            // Only Matrix memberships get our key (CallLogic.keyMembers); hashed LiveKit identities
            // only tell which participant a received key belongs to.
            val members = CallLogic.keyMembers(events, System.currentTimeMillis(), ownIdentity)
            keyMembers = members
            applyReceivedKeys()
            val plan = CallLogic.keyPlan(keySharedWith, members, disconnectedDevices)
            if (plan.rotate) {
                noteRotationNeeded()
                rolloutNewKey(plan.recipients.associateWith { members.getValue(it) })
            } else if (rotationGuard.since != null) {
                // The device came back before a new key was due (e.g. a short reconnect): the
                // current key is fine again, also for the slot a pause had blinded.
                if (sendingPaused) keyProvider.install(localKeyIdentity, ownKeyIndex, ownKey)
                rotationFinished()
            }
            if (!plan.rotate && plan.recipients.isNotEmpty()) {
                if (sendKey(ownKey, ownKeyIndex, plan.recipients)) keySharedWith = keySharedWith + plan.recipients.associateWith { members.getValue(it) }
                else lastError = "Could not share the call encryption key. Retrying…"
            }
            encryptionStatus = if (sendingPaused) CallLogic.SENDING_PAUSED_STATUS else "End-to-end encrypted"
            noteMissingKeys()
        } catch (e: kotlinx.coroutines.CancellationException) { throw e
        } catch (_: Exception) {
            // Unknown is not "everyone left": keep what we know, try again in 5 s.
            applyReceivedKeys()
            encryptionStatus = "End-to-end encrypted · member/key check failed"
            lastError = "Could not verify call members or share encryption keys. Retrying…"
        }
    }

    /**
     * A new key for `recipients`, like Element Call: next slot, sent first, used 1 s later, so the
     * others have it before the first frame. The old key keeps encrypting meanwhile (the device that
     * left can still decrypt for that long, as with Element Call). Without a way to move LiveKit's
     * senders to another slot (SenderKeyIndex) the new key replaces the current slot right after
     * it was sent.
     */
    private suspend fun rolloutNewKey(recipients: Map<String, Long>) {
        val canSwitch = SenderKeyIndex.supported()
        val index = CallLogic.nextKeyIndex(ownKeyIndex, canSwitch)
        val key = ByteArray(16).also { SecureRandom().nextBytes(it) }
        val identity = localKeyIdentity
        if (canSwitch) keyProvider.install(identity, index, key, current = false)
        DiagLog.write("call: new media key (index $index) for ${recipients.size} device(s)")
        if (!sendKey(key, index, recipients.keys)) {
            // The old key stays; the next round (5 s) tries again. Past RotationGuard's deadline
            // sending pauses meanwhile (pauseSending).
            lastError = "Could not share the new call encryption key. Retrying…"
            return
        }
        keySharedWith = recipients
        if (canSwitch) delay(CallLogic.USE_KEY_DELAY_MS)
        if (closed) return
        try {
            if (canSwitch) {
                keyProvider.use(identity, index)
                if (!SenderKeyIndex.apply(liveKitRoom, identity, index)) {
                    delay(200)
                    check(SenderKeyIndex.apply(liveKitRoom, identity, index)) { "Could not switch to the new call encryption key." }
                }
            } else {
                keyProvider.install(identity, index, key)
            }
        } catch (e: kotlinx.coroutines.CancellationException) { throw e
        } catch (e: Exception) {
            lastError = "Call ended because its encryption key could not be changed."
            onDropped?.invoke()
            return
        }
        ownKey.fill(0)
        ownKey = key
        ownKeyIndex = index
        rotationFinished()
    }

    /**
     * A device with our key left. Element Call (and iOS) keep encrypting with the old key until the
     * new one is out, however long sending it fails; here, past CallLogic.RotationGuard's deadline,
     * outgoing media pause instead (pauseSending) while the rotation is retried.
     */
    private fun noteRotationNeeded() {
        rotationGuard.needed(System.currentTimeMillis())
        if (rotationWatch?.isActive == true) return
        rotationWatch = scope.launch {
            delay(rotationGuard.deadlineMs)
            if (!closed && rotationGuard.shouldPause(System.currentTimeMillis())) pauseSending()
        }
    }

    /**
     * Pauses outgoing media without touching the microphone or camera state: the current key slot
     * gets a random key nobody has, so nobody (the departed device included) can decrypt what we
     * send. Tracks published meanwhile start in that slot too. The finished rotation moves the
     * senders to the new key (or replaces this slot) and so ends the pause.
     */
    private fun pauseSending() {
        if (sendingPaused || closed) return
        val blind = ByteArray(16).also { SecureRandom().nextBytes(it) }
        try {
            keyProvider.install(localKeyIdentity, ownKeyIndex, blind)
        } catch (e: Exception) {
            DiagLog.write("call: could not pause sending: ${e.message}")
            lastError = "Call ended because its encryption key could not be changed."
            onDropped?.invoke()
            return
        } finally {
            blind.fill(0)
        }
        sendingPaused = true
        DiagLog.write("call: new media key not in use after ${rotationGuard.deadlineMs / 1000} s, sending paused")
        encryptionStatus = CallLogic.SENDING_PAUSED_STATUS
        lastError = "Others cannot hear or see you until the call's new encryption key is delivered. Retrying…"
        scope.launch { refreshKeys() }
    }

    private fun rotationFinished() {
        rotationGuard.done()
        rotationWatch?.cancel()
        rotationWatch = null
        if (!sendingPaused) return
        sendingPaused = false
        DiagLog.write("call: new media key in use, sending resumed")
        encryptionStatus = "End-to-end encrypted"
        lastError = null
    }

    private fun receiveKeys(message: ToDeviceMessage) {
        if (closed || message.eventType != CallLogic.KEYS_EVENT_TYPE) return
        val received = CallLogic.parseKeys(message.content, message.senderId, roomId) ?: return
        val encryption = message.encryptionInfo ?: return
        if (encryption.senderId != message.senderId || encryption.senderDeviceId != received.deviceId) return
        receivedKeys.add(received)
        applyReceivedKeys()
        // Not placed yet (membership not read): read the memberships now instead of in 5 s.
        if (received.participantId !in keyMembers) scope.launch { refreshKeys() }
    }

    /**
     * Sets every received key for the identities it belongs to now (CallLogic.keyIdentities). A key
     * the native provider refused stays unset and is tried again next time.
     */
    private fun applyReceivedKeys() {
        receivedKeys.apply(keyMembers.keys, liveIdentities) { install ->
            runCatching { keyProvider.install(install.identity, install.index, install.key) }
                .onFailure { DiagLog.write("call: media key of ${install.identity} not set: ${it.message}") }
                .isSuccess
        }
        keysFrom = receivedKeys.keysFrom
    }

    /** LiveKit's decryption state of a remote track: a missing slot counts as a missing key. */
    private fun onTrackE2EEState(event: RoomEvent.TrackE2EEStateEvent) {
        if (event.participant == liveKitRoom.localParticipant) return
        val identity = event.participant.identity?.value ?: return
        val failing = event.state == E2EEState.MISSING_KEY || event.state == E2EEState.DECRYPTION_FAILED
        keyTrouble.update(identity, event.publication.sid, failing)
    }

    /**
     * Keys that do not arrive (CallLogic.MissingKeyWatch): logged, our key goes to that device once
     * more, and a fresh membership asks everyone for theirs again (CallLogic.KeyRecovery, bounded).
     */
    private suspend fun noteMissingKeys() {
        if (!connected || closed) return
        val now = System.currentTimeMillis()
        val live = liveIdentities
        keyTrouble.retain(live)
        // A key of theirs is set, but not the slot they encrypt with: missing as well.
        val usable = keyTrouble.usableKeys(keysFrom)
        val seen = missingKeys.update(live, usable, now)
        for (identity in seen.missing) {
            val why = if (identity in keysFrom) "their current key slot is missing" else "no key"
            DiagLog.write("call: $why from $identity after ${missingKeys.delayMs / 1000} s; usable keys from: ${usable.sorted().joinToString()}")
        }
        for (identity in seen.arrived) DiagLog.write("call: media key from $identity arrived late")
        val again = CallLogic.devicesFor(seen.missing, keyMembers.keys)
        if (again.isNotEmpty()) sendKey(ownKey, ownKeyIndex, again)
        if (!keyRecovery.shouldAnnounce(seen.waiting.size, now)) return
        DiagLog.write("call: asking for media keys again (fresh membership ${keyRecovery.announces}/${keyRecovery.maxAnnounces}), missing: ${seen.waiting.joinToString()}")
        // Without created_ts the membership counts from now: Element Call and Diddy treat it as a
        // rejoin and send us their key.
        val previous = membershipCreatedTs
        membershipCreatedTs = null
        try {
            sendMembership()
        } catch (e: kotlinx.coroutines.CancellationException) { throw e
        } catch (e: Exception) {
            if (membershipCreatedTs == null) membershipCreatedTs = previous
            DiagLog.write("call: fresh membership failed: ${e.friendlyMessage}")
        }
    }

    // MARK: Events and members

    private fun onEvent(event: RoomEvent) {
        if (closed) return
        when (event) {
            is RoomEvent.ParticipantConnected -> {
                event.participant.identity?.value?.let { disconnectedDevices.remove(it) }
                if (encrypted && connected) scope.launch { refreshKeys() }
                if (connected && !deafened) Sounds.play(Sound.USER_JOINED)
                applyVolumes()
            }
            is RoomEvent.ParticipantDisconnected -> {
                if (encrypted && connected) {
                    // The departed device knows our key: the next round sends a new one to everyone
                    // else and switches to it 1 s later (CallLogic.keyPlan, rolloutNewKey).
                    event.participant.identity?.value?.let { identity ->
                        disconnectedDevices.add(identity)
                        // Had our key: the new one must be in use soon (pauseSending otherwise).
                        if (identity in keySharedWith) noteRotationNeeded()
                    }
                    scope.launch { refreshKeys() }
                }
                if (connected && !deafened && !leaving) Sounds.play(Sound.USER_LEFT)
            }
            // The rule goes on this very track first: the flow list applyVolumes reads may lag.
            is RoomEvent.TrackSubscribed -> {
                applyPlayback(event.participant, event.publication, event.track)
                applyVolumes()
            }
            is RoomEvent.TrackE2EEStateEvent -> onTrackE2EEState(event)
            // A new share's sound is unsubscribed as soon as it is announced (autoSubscribe is on),
            // and set to silent the moment its track arrives (TrackSubscribed above).
            is RoomEvent.TrackPublished -> applyVolumes()
            is RoomEvent.Disconnected -> if (!leaving) {
                DiagLog.write("call: disconnected (${event.reason})")
                onDropped?.invoke()
            }
            is RoomEvent.Reconnecting -> {
                reconnecting = true
                state = "Reconnecting…"
            }
            is RoomEvent.Reconnected -> {
                reconnecting = false
                state = "Voice connected"
                applyVolumes()
                companionReconnected()
            }
            else -> {}
        }
        if (event is RoomEvent.ParticipantDisconnected) companionParticipantLeft(event.participant)
        refreshMembers()
    }

    fun refreshMembers() {
        if (closed) return
        val result = mutableListOf<CallMember>()
        result += member(liveKitRoom.localParticipant, true)
        liveKitRoom.remoteParticipants.values.sortedBy { it.identity?.value ?: "" }.forEach { result += member(it, false) }
        // Whoever Matrix says is in the call but LiveKit has not delivered yet.
        val unreadable = liveKitRoom.remoteParticipants.values.any { p -> p.identity?.value?.let(CallLogic::split) == null }
        if (!unreadable) {
            val present = result.map { it.userId }.toSet()
            for (userId in account.summary(roomId)?.callParticipants ?: emptyList()) {
                if (userId in present) continue
                result += CallMember("matrix:$userId", userId, account.name(userId), account.profiles[userId]?.avatarUrl, false, false, true, isConnecting = true)
            }
        }
        val merged = onePerPerson(result)
        account.resolveProfiles(merged.map { it.userId }, roomId)
        if (merged != members) members = merged
        if (outgoing != OutgoingRing.NONE && someoneElseIsHere) stopOutgoingRing()
        // The computer hears at once what this phone sends now.
        if (companion != null && connected) {
            val media = CompanionProtocol.Media(cameraOn, microphoneOn, screenSharing)
            if (media != companionSent) {
                companionSent = media
                companionSendJob?.cancel()
                companionSendJob = scope.launch {
                    delay(300)
                    sendCompanionState(joined = true)
                }
            }
        }
        if (watchedShare != null && merged.none { it.id == watchedShare && it.screenShare != null }) watchedShare = null
    }

    private fun member(participant: Participant, isLocal: Boolean): CallMember {
        val identity = participant.identity?.value ?: if (isLocal) ownIdentity else participant.sid.value
        val userId = CallRules.playbackUser(identity, identityBook) ?: identity
        var camera: VideoTrack? = null
        var screen: VideoTrack? = null
        for ((publication, track) in participant.videoTrackPublications) {
            if (publication.muted) continue
            val video = track as? VideoTrack ?: continue
            when (publication.source) {
                Track.Source.SCREEN_SHARE -> screen = video
                Track.Source.CAMERA -> camera = video
                else -> {}
            }
        }
        val known = account.profiles[userId]
        return CallMember(
            id = identity,
            userId = userId,
            name = known?.name ?: participant.name?.ifEmpty { null } ?: account.name(userId),
            avatarUrl = known?.avatarUrl,
            isLocal = isLocal,
            isSpeaking = participant.isSpeaking,
            microphoneOn = if (isLocal) microphoneOn else participant.isMicrophoneEnabled,
            camera = camera,
            screenShare = screen,
        )
    }

    companion object {
        const val SPEAKER_KEY = "call.speakerOn"
        private val nextSerial = java.util.concurrent.atomic.AtomicInteger()

        /** One tile per person: a second device of the same person adds its video. */
        fun onePerPerson(members: List<CallMember>): List<CallMember> {
            val order = mutableListOf<String>()
            val byUser = mutableMapOf<String, CallMember>()
            for (member in members) {
                val known = byUser[member.userId]
                if (known == null) {
                    order += member.userId
                    byUser[member.userId] = member
                    continue
                }
                val memberFirst = if ((known.screenShare == null) != (member.screenShare == null)) member.screenShare != null else member.isLocal && !known.isLocal
                val primary = if (memberFirst) member else known
                val other = if (memberFirst) known else member
                byUser[member.userId] = primary.copy(
                    camera = primary.camera ?: other.camera,
                    screenShare = primary.screenShare ?: other.screenShare,
                    isSpeaking = primary.isSpeaking || other.isSpeaking,
                    microphoneOn = primary.microphoneOn || other.microphoneOn,
                    isConnecting = primary.isConnecting && other.isConnecting,
                )
            }
            return order.mapNotNull { byUser[it] }
        }
    }
}

/** Silences the voice part of the microphone track; the mixers after it add their sound. */
private class VoiceGate : AudioBufferCallback {
    @Volatile var silenced = false

    override fun onBuffer(buffer: java.nio.ByteBuffer, audioFormat: Int, channelCount: Int, sampleRate: Int, bytesRead: Int, captureTimeNs: Long): Long {
        if (silenced) CallRules.silence(buffer, bytesRead, audioFormat == android.media.AudioFormat.ENCODING_PCM_8BIT)
        return captureTimeNs
    }
}

/** Several mixers on one microphone track (LiveKit takes one): each adds its sound in turn. */
private class MixedAudio(private val parts: List<AudioBufferCallback>) : AudioBufferCallback {
    override fun onBuffer(buffer: java.nio.ByteBuffer, audioFormat: Int, channelCount: Int, sampleRate: Int, bytesRead: Int, captureTimeNs: Long): Long {
        var time = captureTimeNs
        for (part in parts) {
            buffer.rewind()
            time = part.onBuffer(buffer, audioFormat, channelCount, sampleRate, bytesRead, time)
        }
        return time
    }
}
