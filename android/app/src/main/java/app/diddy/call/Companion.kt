package app.diddy.call

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import app.diddy.app.AppModel
import app.diddy.app.DiagLog
import app.diddy.matrix.MatrixAccount
import app.diddy.push.Notifications
import app.diddy.util.Json
import app.diddy.util.friendlyMessage
import kotlinx.coroutines.launch
import org.matrix.rustcomponents.sdk.TaskHandle
import org.matrix.rustcomponents.sdk.ToDeviceMessage
import org.matrix.rustcomponents.sdk.ToDeviceMessageListener

/**
 * "Use the phone as Camera & Mic": the computer (desktop app) asks your own phone to join its call
 * as a second device that sends camera, microphone and/or screen and plays no sound. Three
 * encrypted to-device messages between your own devices (ios CompanionProtocol, desktop
 * companion.ts). Pure.
 */
object CompanionProtocol {
    const val REQUEST_TYPE = "app.diddy.call.companion.request"
    const val STATE_TYPE = "app.diddy.call.companion.state"
    const val CONTROL_TYPE = "app.diddy.call.companion.control"
    /** LiveKit attribute of the phone's participant: the device it works for. */
    const val ATTRIBUTE = "diddy.companion_of"
    const val HEARTBEAT_SECONDS = 20
    /** The computer waits this long for an answer (companionProtocol.ts COMPANION_ANSWER_MS). */
    const val OFFER_MAX_AGE_MS = 2 * 60 * 1000L
    /** Clocks of two devices differ a little; `sent_at` is trusted only within this. */
    const val CLOCK_SLACK_MS = 30_000L

    /**
     * The request is too old to answer (ios CompanionProtocol.requestExpired): on this phone longer
     * than the computer waits, or, when the computer said when it sent it, sent longer ago than that
     * (delivered on a late sync). A `sent_at` far in the future comes from a wrong clock and is
     * ignored; requests without one (older computers) count from their arrival only.
     */
    fun requestExpired(request: Request, receivedAt: Long, now: Long): Boolean {
        if (now - receivedAt >= OFFER_MAX_AGE_MS) return true
        val sentAt = request.sentAt ?: return false
        if (sentAt - now > CLOCK_SLACK_MS) return false
        return now - sentAt >= OFFER_MAX_AGE_MS + CLOCK_SLACK_MS
    }

    /** Milliseconds until the request expires (0 when it has), to close the offer on the phone then. */
    fun msLeft(request: Request, receivedAt: Long, now: Long): Long {
        if (requestExpired(request, receivedAt, now)) return 0
        var left = OFFER_MAX_AGE_MS - (now - receivedAt)
        val sentAt = request.sentAt
        if (sentAt != null && sentAt - now <= CLOCK_SLACK_MS) left = minOf(left, OFFER_MAX_AGE_MS + CLOCK_SLACK_MS - (now - sentAt))
        return maxOf(0L, left)
    }

    /**
     * When the computer stops waiting for this request (ms since 1970), kept with the call: the
     * media is checked against it again right before it starts (ios CompanionProtocol.deadline).
     */
    fun deadline(request: Request, receivedAt: Long): Long = receivedAt + msLeft(request, receivedAt, receivedAt)

    /**
     * Camera, microphone or screen of a companion call may start: the computer has not called it
     * off (`end`, also before or while joining), and while the join is pending (not [active] yet:
     * still connecting, the first status not out) it still waits. Ending the last call, a slow
     * connect or the share dialog can outlast the deadline after "Join" was tapped (ios
     * CompanionProtocol.mayStartMedia). Once the companion runs, the watchdog decides instead.
     */
    fun mayStartMedia(deadline: Long, cancelled: Boolean, now: Long, active: Boolean = false): Boolean =
        !cancelled && (active || now < deadline)

    /**
     * How long a joined phone waits for the computer's `confirmed` before it gives up and leaves
     * (the computer stopped waiting, or the messages are lost). Only for computers that said they
     * confirm (`confirms_join`); older ones never do, so their phones start at once.
     */
    const val CONFIRM_WAIT_MS = 20_000L
    /** While waiting, the phone repeats its "joined, waiting" this often (a message may get lost). */
    const val CONFIRM_RESEND_MS = 3_000L

    enum class JoinGate {
        /** Camera, microphone and screen may start. */
        START,
        /** Joined, waiting for the computer's go-ahead: nothing is sent to the call yet. */
        WAIT,
        /** The computer called it off or stopped waiting: leave without starting anything. */
        LEAVE,
    }

    /**
     * Whether a phone that joined for the computer may start its media (ios CompanionProtocol
     * .joinGate). `end` always leaves. A computer that confirms joins must have said `confirmed`
     * for this request within [CONFIRM_WAIT_MS] of the join: [confirmedAt] is when the
     * confirmation arrived and [joinedAt] / [now] are on the same monotonic clock, so one that came
     * after the wait ran out never counts, however late the gate looks. With an older computer the
     * request's deadline (wall clock, [deadline] against [wallNow]) decides, as before. There is
     * no fallback on seeing the computer in LiveKit.
     */
    fun joinGate(
        confirmsJoin: Boolean, confirmedAt: Long?, cancelled: Boolean, deadline: Long, wallNow: Long, joinedAt: Long, now: Long,
    ): JoinGate {
        if (cancelled) return JoinGate.LEAVE
        if (!confirmsJoin) return if (wallNow < deadline) JoinGate.START else JoinGate.LEAVE
        if (confirmedAt != null && confirmedAt - joinedAt < CONFIRM_WAIT_MS) return JoinGate.START
        return if (now - joinedAt < CONFIRM_WAIT_MS) JoinGate.WAIT else JoinGate.LEAVE
    }

    /**
     * The computer's latest microphone and camera switch for a request, kept while the phone waits
     * for `confirmed`: the computer shows the toggles once the phone said it joined, and the phone
     * applies the last one when its media start. Null: not switched, the request's choice holds.
     */
    data class Wish(val microphone: Boolean? = null, val camera: Boolean? = null) {
        fun merge(control: Control) = Wish(control.microphone ?: microphone, control.camera ?: camera)
    }

    /**
     * Whether the microphone is wished on when the media start: your own choice on this phone
     * during the wait wins over the request and the computer's switches ([requested]: those two).
     * Only the wish: a deafen on the phone stays and keeps the voice off (CallRules.microphoneWanted).
     */
    fun startMicrophone(requested: Boolean, localChoice: Boolean?): Boolean = localChoice ?: requested

    /** The microphone button while waiting for the go-ahead: the wish that applies then, off while deafened. */
    fun waitingMicrophone(requested: Boolean, localChoice: Boolean?, deafened: Boolean): Boolean =
        startMicrophone(requested, localChoice) && !deafened

    /** A request is offered only when the computer has not called it off already (its `end` can overtake it). */
    fun offerAllowed(requestId: String, cancelled: Collection<String>): Boolean = requestId !in cancelled

    /** What starts once the media may: the request's choice, changed by the computer's latest switch. */
    fun startMedia(requested: Media, wish: Wish?): Media =
        Media(camera = wish?.camera ?: requested.camera, microphone = wish?.microphone ?: requested.microphone, screen = requested.screen)

    data class Media(val camera: Boolean, val microphone: Boolean, val screen: Boolean)
    /**
     * [sentAt]: when the computer sent it (`sent_at`, ms since 1970); older computers do not say.
     * [confirmsJoin]: the computer answers a join with `confirmed` (`confirms_join`); media starts only then.
     */
    data class Request(
        val id: String, val roomId: String, val roomName: String, val deviceId: String, val media: Media,
        val sentAt: Long? = null, val confirmsJoin: Boolean = false,
    )
    /** The computer switches microphone or camera, ends it (`end`), or confirms a join (`confirmed`). */
    data class Control(val requestId: String, val microphone: Boolean?, val camera: Boolean?, val end: Boolean, val confirmed: Boolean = false)

    private fun text(value: Any?, max: Int): String? = (value as? String)?.trim()?.takeIf { it.isNotEmpty() && it.length <= max }

    private fun version1(content: Map<String, Any?>) = (content["v"] as? Number)?.toInt() == 1

    fun parseRequest(json: String): Request? {
        val c = Json.obj(json) ?: return null
        if (!version1(c)) return null
        val id = text(c["request_id"], 64) ?: return null
        val roomId = text(c["room_id"], 255)?.takeIf { it.startsWith("!") } ?: return null
        // One device: `*` would send our answers to every device of the account.
        val deviceId = text(c["device_id"], 255)?.takeIf { CallLogic.concreteDevice(it) } ?: return null
        val media = Media(c["camera"] as? Boolean ?: false, c["microphone"] as? Boolean ?: false, c["screen"] as? Boolean ?: false)
        if (!media.camera && !media.microphone && !media.screen) return null
        val sentAt = (c["sent_at"] as? Number)?.toDouble()?.takeIf { it.isFinite() && it > 0 }?.toLong()
        return Request(id, roomId, text(c["room_name"], 200) ?: "", deviceId, media, sentAt, c["confirms_join"] as? Boolean ?: false)
    }

    fun parseControl(json: String): Control? {
        val c = Json.obj(json) ?: return null
        if (!version1(c)) return null
        val id = text(c["request_id"], 64) ?: return null
        return Control(id, c["microphone"] as? Boolean, c["camera"] as? Boolean, c["end"] as? Boolean ?: false, c["confirmed"] as? Boolean ?: false)
    }

    /**
     * What the phone tells the computer. [awaitingConfirm]: joined, but nothing starts before the
     * computer's `confirmed` (`awaiting_confirm`, sent only when true).
     */
    fun state(requestId: String, deviceId: String, joined: Boolean, media: Media, background: Boolean = false, awaitingConfirm: Boolean = false): String {
        val content = sortedMapOf<String, Any?>(
            "v" to 1, "request_id" to requestId, "device_id" to deviceId, "joined" to joined, "background" to background,
            "camera" to media.camera, "microphone" to media.microphone, "screen" to media.screen,
        )
        if (awaitingConfirm) content["awaiting_confirm"] = true
        return Json.encode(content)
    }

    /** Only your own other devices may ask, and only encrypted (the sender is then attested). */
    fun accepts(sender: String, ownUserId: String, encrypted: Boolean, requestDevice: String, ownDeviceId: String) =
        encrypted && sender == ownUserId && requestDevice != ownDeviceId
}

/**
 * What a call works for when the phone is the computer's camera and microphone. [deadline]: when
 * the computer stops waiting for the answer (ms since 1970). [confirmsJoin]: media starts only
 * after the computer's `confirmed` (CompanionProtocol.joinGate).
 */
data class CompanionRole(
    val requestId: String, val deviceId: String, val media: CompanionProtocol.Media,
    val deadline: Long = Long.MAX_VALUE, val confirmsJoin: Boolean = false,
)

/**
 * The phone side (ios CompanionService): listens on every account for a request of your own
 * computer, offers it, and hands the computer's later commands to the running call.
 */
object CompanionService {
    data class Pending(val accountId: String, val request: CompanionProtocol.Request, val receivedAt: Long = System.currentTimeMillis()) {
        /** The computer stops waiting after a while; an old request is not offered anymore. */
        val fresh: Boolean get() = !CompanionProtocol.requestExpired(request, receivedAt, System.currentTimeMillis())
        val msLeft: Long get() = CompanionProtocol.msLeft(request, receivedAt, System.currentTimeMillis())
    }

    var pending by mutableStateOf<Pending?>(null)
    private val handles = mutableMapOf<String, TaskHandle>()
    /** Requests the computer called off (`end`), also before this phone joined for them. */
    private val cancelled = ArrayDeque<String>()
    /**
     * Requests the computer confirmed (`confirmed`, CompanionProtocol.joinGate), with when the
     * confirmation arrived on the monotonic clock (`SystemClock.elapsedRealtime`).
     */
    private val confirmed = LinkedHashMap<String, Long>()
    /** The computer's latest microphone and camera switch per request (CompanionProtocol.Wish). */
    private val wishes = LinkedHashMap<String, CompanionProtocol.Wish>()

    fun confirmedAt(role: CompanionRole): Long? = confirmed[role.requestId]

    fun wish(role: CompanionRole): CompanionProtocol.Wish? = wishes[role.requestId]

    /** The computer has not called it off and, unless the companion already runs ([active]), still waits. */
    fun mayStartMedia(role: CompanionRole, active: Boolean = false): Boolean =
        CompanionProtocol.mayStartMedia(role.deadline, cancelled.contains(role.requestId), System.currentTimeMillis(), active)

    /** The computer called this request off (`end`). */
    fun isCancelled(role: CompanionRole): Boolean = cancelled.contains(role.requestId)

    fun attach(account: MatrixAccount) {
        if (handles.containsKey(account.id)) return
        handles[account.id] = account.client.subscribeToCustomToDeviceMessages(
            listOf(CompanionProtocol.REQUEST_TYPE, CompanionProtocol.CONTROL_TYPE),
            object : ToDeviceMessageListener {
                override fun onMessage(message: ToDeviceMessage) {
                    account.scope.launch { receive(message, account) }
                }
            },
        )
    }

    fun detach(accountId: String) {
        handles.remove(accountId)?.cancel()
        if (pending?.accountId == accountId) pending = null
    }

    private fun receive(message: ToDeviceMessage, account: MatrixAccount) {
        when (message.eventType) {
            CompanionProtocol.REQUEST_TYPE -> {
                val request = CompanionProtocol.parseRequest(message.content)
                if (request == null || !CompanionProtocol.accepts(message.senderId, account.userId, message.encryptionInfo != null, request.deviceId, account.deviceId)) {
                    DiagLog.write("companion: ignored a request (not from an own device, or not encrypted)")
                    return
                }
                if (!CompanionProtocol.offerAllowed(request.id, cancelled)) {
                    // Its `end` overtook it in transit: the computer no longer waits for it.
                    DiagLog.write("companion: ignored a request the computer had already called off")
                    return
                }
                val offer = Pending(account.id, request)
                if (!offer.fresh) {
                    // Delivered after the computer stopped waiting (e.g. on a late sync).
                    DiagLog.write("companion: ignored an expired request")
                    return
                }
                DiagLog.write("companion: request from another own device")
                pending = offer
                Notifications.announceCompanion(account, request.roomId, request.roomName, offer.msLeft)
            }
            CompanionProtocol.CONTROL_TYPE -> {
                if (message.senderId != account.userId || message.encryptionInfo == null) return
                val control = CompanionProtocol.parseControl(message.content) ?: return
                if (control.end) {
                    // Also the computer's answer to a join it no longer waited for: a join on its
                    // way does not start, and an open offer closes.
                    cancelled.addLast(control.requestId)
                    while (cancelled.size > 32) cancelled.removeFirst()
                    if (pending?.request?.id == control.requestId) {
                        DiagLog.write("companion: the computer called the request off")
                        pending = null
                    }
                }
                if (control.confirmed && !control.end && control.requestId !in confirmed) {
                    confirmed[control.requestId] = android.os.SystemClock.elapsedRealtime()
                    while (confirmed.size > 32) confirmed.remove(confirmed.keys.first())
                }
                if (control.microphone != null || control.camera != null) {
                    wishes[control.requestId] = (wishes.remove(control.requestId) ?: CompanionProtocol.Wish()).merge(control)
                    while (wishes.size > 32) wishes.remove(wishes.keys.first())
                }
                val session = CallManager.current ?: return
                if (session.companion?.requestId != control.requestId) return
                if (control.end) {
                    DiagLog.write("companion: the computer ended it")
                    AppModel.scope.launch { CallManager.leave(only = session) }
                    return
                }
                // A plain `confirmed` is read by the waiting call itself (CallSession.startCompanion);
                // a switch before the media started is kept above and applied at the start.
                if (control.microphone == null && control.camera == null) return
                AppModel.scope.launch { session.applyCompanionControl(control) }
            }
        }
    }

    /** "Join": joins the call as camera, microphone and/or screen of the computer. */
    fun accept(media: CompanionProtocol.Media) {
        val current = pending ?: return
        if (!current.fresh) {
            pending = null
            CallManager.error = "Your computer stopped waiting. Ask again from the computer."
            return
        }
        val account = AppModel.accounts.firstOrNull { it.id == current.accountId } ?: return
        pending = null
        val role = CompanionRole(
            current.request.id, current.request.deviceId, media,
            CompanionProtocol.deadline(current.request, current.receivedAt), current.request.confirmsJoin,
        )
        val name = current.request.roomName.ifEmpty { account.summary(current.request.roomId)?.name ?: "Call" }
        AppModel.scope.launch { CallManager.join(account, current.request.roomId, name, present = true, companion = role) }
    }

    /** "Not now": tells the computer, so it stops waiting. */
    fun decline() {
        val current = pending ?: return
        val account = AppModel.accounts.firstOrNull { it.id == current.accountId } ?: return
        pending = null
        val content = CompanionProtocol.state(current.request.id, account.deviceId, false, CompanionProtocol.Media(false, false, false))
        account.scope.launch {
            runCatching { account.client.sendEncryptedToDeviceMessage(CompanionProtocol.STATE_TYPE, mapOf(account.userId to listOf(current.request.deviceId)), content) }
                .onFailure { DiagLog.write("companion: decline not sent (${it.friendlyMessage})") }
        }
    }
}
