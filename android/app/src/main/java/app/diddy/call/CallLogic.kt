package app.diddy.call

import app.diddy.util.Json
import app.diddy.util.long
import app.diddy.util.obj
import app.diddy.util.objectsLenient
import app.diddy.util.str
import java.security.MessageDigest
import java.util.Base64

/**
 * The MatrixRTC rules of a Diddy call, the same as ios CallSession and Element Call 0.20 (legacy
 * session members `org.matrix.msc3401.call.member`, per-participant media keys over encrypted
 * to-device messages). Pure, so the tests can check them.
 */
object CallLogic {
    const val MEMBER_EVENT_TYPE = "org.matrix.msc3401.call.member"
    const val KEYS_EVENT_TYPE = "io.element.call.encryption_keys"
    const val NOTIFICATION_EVENT_TYPE = "org.matrix.msc4075.rtc.notification"
    const val MEMBERSHIP_EXPIRY_MS = 4L * 60 * 60 * 1000
    const val RING_LIFETIME_MS = 30_000L

    data class Transport(val serviceUrl: String, val alias: String)

    /** One `call.member` state event: its state key, content and when the server got it. */
    data class MemberEvent(val stateKey: String, val content: Map<String, Any?>, val originTs: Long? = null)

    fun stateKey(userId: String, deviceId: String) = "_${userId}_${deviceId}_m.call"

    fun identity(userId: String, deviceId: String) = "$userId:$deviceId"

    /** `@user:server:DEVICE` into user and device; null when it is not one. */
    fun split(identity: String): Pair<String, String>? {
        val index = identity.lastIndexOf(':')
        if (index < 0 || !identity.startsWith("@")) return null
        val userId = identity.substring(0, index)
        val deviceId = identity.substring(index + 1)
        if (!userId.contains(':') || deviceId.isEmpty()) return null
        return userId to deviceId
    }

    /** Joins the voice server the oldest live membership uses (`focus_selection: oldest_membership`). */
    fun oldestTransport(events: List<MemberEvent>, ownStateKey: String, roomId: String, now: Long): Transport? {
        var best: Triple<Long, String, String>? = null
        for (event in events) {
            val content = event.content
            if (content["application"].str() != "m.call") continue
            val focus = content["foci_preferred"].objectsLenient().firstOrNull { it["type"].str() == "livekit" } ?: continue
            val url = focus["livekit_service_url"].str() ?: continue
            // Without created_ts (Element Call, a first join) the membership started when it was sent.
            val created = content["created_ts"].long() ?: event.originTs ?: now
            val expires = content["expires"].long() ?: MEMBERSHIP_EXPIRY_MS
            if (created + expires < now) continue
            if (event.stateKey == ownStateKey) continue
            if (best == null || created < best.first) best = Triple(created, url, focus["livekit_alias"].str() ?: roomId)
        }
        return best?.let { Transport(it.second, it.third) }
    }

    /** Our own membership; `createdTs` is set on refreshes so the original join time stays. */
    fun membershipContent(userId: String, deviceId: String, transport: Transport, now: Long, createdTs: Long?): Map<String, Any?> {
        val created = createdTs ?: now
        val content = linkedMapOf<String, Any?>(
            "application" to "m.call",
            "call_id" to "",
            "scope" to "m.room",
            "device_id" to deviceId,
            "membershipID" to identity(userId, deviceId),
            "expires" to (now - created) + MEMBERSHIP_EXPIRY_MS,
            "focus_active" to mapOf("type" to "livekit", "focus_selection" to "oldest_membership"),
            "foci_preferred" to listOf(mapOf("type" to "livekit", "livekit_service_url" to transport.serviceUrl, "livekit_alias" to transport.alias)),
        )
        if (createdTs != null) content["created_ts"] = created
        return content
    }

    /** Element Call's `rtc.notification`: a ring in a DM, a quiet notice elsewhere. */
    fun notificationContent(membershipEventId: String, isDirect: Boolean, now: Long): Map<String, Any?> = mapOf(
        "m.mentions" to mapOf("user_ids" to emptyList<String>(), "room" to true),
        "notification_type" to if (isDirect) "ring" else "notification",
        "m.relates_to" to mapOf("event_id" to membershipEventId, "rel_type" to "m.reference"),
        "sender_ts" to now,
        "lifetime" to RING_LIFETIME_MS,
        "m.call.intent" to "audio",
    )

    /**
     * Whether a call notification should still ring: only `ring` (DMs), and only until it
     * expires. Without an expiry the sender's time plus the lifetime counts.
     */
    fun ringIsLive(isRing: Boolean, expirationTs: Long, sentTs: Long, now: Long): Boolean {
        if (!isRing) return false
        val end = if (expirationTs > 0) expirationTs else sentTs + RING_LIFETIME_MS
        return now < end
    }

    /** The to-device message with our media key. */
    fun keysContent(roomId: String, userId: String, deviceId: String, key: ByteArray, index: Int, now: Long): Map<String, Any?> = mapOf(
        "keys" to mapOf("index" to index, "key" to Base64.getEncoder().encodeToString(key)),
        "room_id" to roomId,
        "member" to mapOf("claimed_device_id" to deviceId, "id" to identity(userId, deviceId)),
        "session" to mapOf("call_id" to "", "application" to "m.call", "scope" to "m.room"),
        "sent_ts" to now,
    )

    /**
     * A key someone sent us for this room: the authenticated sender, the claimed device and
     * `member.id` (Element Call puts a random one there; only memberships of the newer kind use
     * it, see [keyIdentities]).
     */
    data class ReceivedKey(val userId: String, val deviceId: String, val key: ByteArray, val index: Int, val memberId: String?) {
        /** The legacy LiveKit identity, "@user:server:DEVICE". */
        val participantId get() = identity(userId, deviceId)
    }

    /** A key someone sent us for this room. Which LiveKit identity it is for: [keyIdentities]. */
    fun parseKeys(json: String, senderId: String, roomId: String): ReceivedKey? {
        val content = Json.obj(json) ?: return null
        if (content["room_id"].str() != roomId) return null
        val keys = content["keys"].obj() ?: return null
        val key = decodeBase64(keys["key"].str() ?: return null) ?: return null
        if (key.size != 16 && key.size != 32) return null
        val index = keys["index"].long()?.takeIf { it in 0..255 }?.toInt() ?: return null
        val device = content["member"].obj()?.get("claimed_device_id").str() ?: return null
        if (device.isBlank()) return null
        val claimedId = content["member"].obj()?.get("id").str()
        val session = content["session"].obj() ?: return null
        if (session["application"].str() != "m.call" || session["scope"].str() != "m.room" || session["call_id"].str() != "") return null
        return ReceivedKey(senderId, device, key, index, claimedId)
    }

    /**
     * The LiveKit identity Element Call gives a membership of the newer kind
     * (`org.matrix.msc4143.rtc.member` with `member.id`, matrix-js-sdk `computeRtcIdentityRaw`):
     * unpadded base64 of SHA-256 over the JSON array `[user_id, device_id, member.id]`.
     */
    fun rtcBackendIdentity(userId: String, deviceId: String, memberId: String): String {
        val json = listOf(userId, deviceId, memberId).joinToString(",", "[", "]") { jsonString(it) }
        val digest = MessageDigest.getInstance("SHA-256").digest(json.toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().withoutPadding().encodeToString(digest)
    }

    /** A string as JavaScript's `JSON.stringify` writes it. */
    fun jsonString(text: String): String {
        val out = StringBuilder("\"")
        for (c in text) {
            when {
                c == '"' -> out.append("\\\"")
                c == '\\' -> out.append("\\\\")
                c == '\b' -> out.append("\\b")
                c == '\u000C' -> out.append("\\f")
                c == '\n' -> out.append("\\n")
                c == '\r' -> out.append("\\r")
                c == '\t' -> out.append("\\t")
                c < ' ' -> out.append("\\u").append(c.code.toString(16).padStart(4, '0'))
                else -> out.append(c)
            }
        }
        return out.append('"').toString()
    }

    /**
     * The LiveKit identities a key from `userId`'s device `deviceId` decrypts, as Element Call maps
     * it (matrix-js-sdk `RTCEncryptionManager`: the sender's membership decides; the key message's
     * `member.id` alone does not):
     * - a legacy membership of that device: "@user:server:DEVICE";
     * - the same identity when it is already in LiveKit and its membership was not read yet;
     * - the hashed identity of `memberId` when someone with it is in LiveKit (a membership of the
     *   newer kind; the hash covers the authenticated sender, so it cannot name someone else).
     * Empty: the key waits until the membership or the participant shows up. Receiving a key only
     * lets us decrypt its sender; who gets OUR key is decided by memberships ([keyPlan]).
     */
    fun keyIdentities(userId: String, deviceId: String, memberId: String?, legacyMember: Boolean, liveKit: Set<String>): List<String> {
        val result = mutableListOf<String>()
        val legacy = identity(userId, deviceId)
        if (legacyMember || legacy in liveKit) result += legacy
        if (!memberId.isNullOrEmpty()) {
            val hashed = rtcBackendIdentity(userId, deviceId, memberId)
            if (hashed != legacy && hashed in liveKit) result += hashed
        }
        return result
    }

    /** Only current Matrix memberships authorize media keys. SFU identities alone never do. */
    fun authorizedDevices(events: List<Map<String, Any?>>, now: Long) = authorizedMemberships(events, now).keys

    /**
     * Who may get our key: the live call memberships of joined room members, without this device.
     * Only Matrix decides; a LiveKit identity (also a hashed one that matches a received key) never
     * adds anyone, so a device that left the room cannot get a new key from the media server.
     */
    fun keyMembers(events: List<Map<String, Any?>>, now: Long, ownIdentity: String): Map<String, Long> =
        authorizedMemberships(events, now) - ownIdentity

    /** The live call memberships (legacy identity to `created_ts`) of joined room members. */
    fun authorizedMemberships(events: List<Map<String, Any?>>, now: Long): Map<String, Long> {
        val joined = events.filter { it["type"] == "m.room.member" && it["content"].obj()?.get("membership") == "join" }
            .mapNotNull { it["state_key"].str() }.toSet()
        return events.filter { it["type"] == MEMBER_EVENT_TYPE }.mapNotNull { event ->
            val sender = event["sender"].str()?.takeIf { it in joined } ?: return@mapNotNull null
            val content = event["content"].obj() ?: return@mapNotNull null
            if (content["application"] != "m.call" || content["scope"] != "m.room" || content["call_id"] != "") return@mapNotNull null
            val device = content["device_id"].str()?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val created = content["created_ts"].long() ?: event["origin_server_ts"].long() ?: return@mapNotNull null
            val expires = content["expires"].long()?.takeIf { it > 0 } ?: return@mapNotNull null
            if (created > now + 60_000 || now - created >= expires) return@mapNotNull null
            identity(sender, device) to created
        }.toMap()
    }

    /**
     * Who gets our key and whether a new one is due, as Element Call's rollout
     * (matrix-js-sdk `RTCEncryptionManager`) with one stricter rule:
     * - `sharedWith`: devices that have our current key, with the `created_ts` they had then;
     * - `members`: authorized memberships now (identity to `created_ts`);
     * - `away`: identities that left the media server but still have a membership.
     * A device with our key that left (Matrix or the media server) or came back with another
     * membership could still decrypt us: new key for everyone present. Otherwise the devices that
     * joined get the current key.
     */
    data class KeyPlan(val recipients: Set<String>, val rotate: Boolean)
    fun keyPlan(sharedWith: Map<String, Long>, members: Map<String, Long>, away: Set<String>): KeyPlan {
        val present = members - away
        val rotate = sharedWith.any { (device, created) -> present[device] != created }
        if (rotate) return KeyPlan(present.keys, true)
        return KeyPlan(present.filter { (device, created) -> sharedWith[device] != created }.keys, false)
    }

    const val KEY_RING_SIZE = 256
    /** Element Call sends a new key first and encrypts with it this much later. */
    const val USE_KEY_DELAY_MS = 1000L

    /** Element Call counts key slots up (0, 1 ... 255, 0); one slot when the sender cannot switch. */
    fun nextKeyIndex(current: Int, senderCanSwitch: Boolean) = if (senderCanSwitch) (current + 1) % KEY_RING_SIZE else current

    /** Devices (legacy identities) behind LiveKit identities of the legacy kind, to resend our key to. */
    fun devicesFor(identities: Collection<String>, members: Set<String>) = identities.filter { it in members }.toSet()

    /** Standard or URL-safe base64, with or without padding. */
    fun decodeBase64(text: String): ByteArray? {
        var padded = text.replace('-', '+').replace('_', '/')
        while (padded.length % 4 != 0) padded += "="
        return runCatching { Base64.getDecoder().decode(padded) }.getOrNull()
    }

    /**
     * The media keys others sent us, per device and key slot (newest wins), so each can be set for
     * every LiveKit identity it belongs to, also when the membership or the participant shows up
     * after the key (Element Call holds such keys too). Bounded.
     */
    class ReceivedKeyStore(private val limit: Int = 256) {
        data class Install(val identity: String, val index: Int, val key: ByteArray)

        private class Entry(val key: ReceivedKey, val installedFor: MutableSet<String> = mutableSetOf())

        private val entries = ArrayList<Entry>()

        val size get() = entries.size

        fun add(key: ReceivedKey) {
            entries.removeAll { it.key.userId == key.userId && it.key.deviceId == key.deviceId && it.key.index == key.index }
            entries += Entry(key)
            while (entries.size > limit) entries.removeAt(0)
        }

        /**
         * Sets the keys due now (each identity once per key, oldest first) with `install`, and
         * marks only those it reports as set: a failed native call is tried again next time.
         * Returns the keys set.
         */
        fun apply(legacyMembers: Set<String>, liveKit: Set<String>, install: (Install) -> Boolean): List<Install> {
            val result = mutableListOf<Install>()
            for (entry in entries) {
                val k = entry.key
                for (identity in CallLogic.keyIdentities(k.userId, k.deviceId, k.memberId, k.participantId in legacyMembers, liveKit)) {
                    if (identity in entry.installedFor) continue
                    val item = Install(identity, k.index, k.key)
                    if (install(item)) {
                        entry.installedFor += identity
                        result += item
                    }
                }
            }
            return result
        }

        /** Identities with at least one key set (not necessarily the slot they encrypt with: [KeyTrouble]). */
        val keysFrom: Set<String> get() = entries.flatMapTo(mutableSetOf()) { it.installedFor }

        fun clear() = entries.clear()
    }

    /**
     * Remote tracks LiveKit cannot decrypt (`E2EEState.MISSING_KEY` / `DECRYPTION_FAILED`): the
     * sender encrypts with a slot we have no key for, e.g. the key message of a rotation got lost
     * while an older key of theirs is set. Per identity and track, until the track decrypts again
     * or goes away; such identities count as missing a key for [MissingKeyWatch].
     */
    class KeyTrouble {
        private val tracks = mutableMapOf<String, MutableSet<String>>()

        /** A track's E2EE state changed; `failing` for a missing key or failed decryption. */
        fun update(identity: String, trackSid: String, failing: Boolean) {
            if (failing) {
                tracks.getOrPut(identity) { mutableSetOf() } += trackSid
            } else {
                val set = tracks[identity] ?: return
                set -= trackSid
                if (set.isEmpty()) tracks -= identity
            }
        }

        /** Forgets participants that left. */
        fun retain(remote: Set<String>) {
            tracks.keys.retainAll(remote)
        }

        val identities: Set<String> get() = tracks.keys.toSet()

        /** Whose key we really have: a key set, and none of their tracks failing to decrypt. */
        fun usableKeys(keysFrom: Set<String>): Set<String> = keysFrom - tracks.keys
    }

    /** The call header while [RotationGuard] holds outgoing media back. */
    const val SENDING_PAUSED_STATUS = "End-to-end encrypted · sending paused until the new key is delivered"

    /**
     * A device with our key left, so a new key is due (Element Call rotates too, see [keyPlan]). Until
     * the new key is in use the departed device could still decrypt us, also when sending the new
     * key keeps failing. After `deadlineMs` without a finished rotation outgoing media pause
     * ([shouldPause]); the rotation goes on being retried and ends the pause ([done]).
     */
    class RotationGuard(val deadlineMs: Long = 4_000) {
        var since: Long? = null
            private set

        /** A rotation is needed from `now` on (kept if one was needed already). */
        fun needed(now: Long) {
            if (since == null) since = now
        }

        fun shouldPause(now: Long): Boolean = since?.let { now - it >= deadlineMs } ?: false

        /** The new key is in use. */
        fun done() {
            since = null
        }
    }

    /**
     * People whose media key does not arrive (you neither hear nor see them). Reported once per
     * identity after `delayMs`; `waiting` lists everyone missing one that long (for [KeyRecovery]).
     */
    class MissingKeyWatch(val delayMs: Long = 10_000) {
        data class Seen(val missing: List<String>, val waiting: List<String>, val arrived: List<String>)

        private val since = mutableMapOf<String, Long>()
        private var reported = setOf<String>()

        fun update(remote: Set<String>, keysFrom: Set<String>, now: Long): Seen {
            val notYet = remote - keysFrom
            since.keys.retainAll(notYet)
            val missing = mutableListOf<String>()
            val waiting = mutableListOf<String>()
            for (identity in notYet.sorted()) {
                val start = since.getOrPut(identity) { now }
                if (now - start < delayMs) continue
                waiting += identity
                if (identity !in reported) {
                    reported = reported + identity
                    missing += identity
                }
            }
            val arrived = reported.intersect(keysFrom).sorted()
            reported = (reported - keysFrom).intersect(remote)
            return Seen(missing, waiting, arrived)
        }
    }

    /**
     * Element Call cannot be asked for a key: it sends one when a membership appears or changes its
     * `created_ts` (a rejoin to matrix-js-sdk). So for missing keys our membership is sent anew,
     * at most `maxAnnounces` times per call and `gapMs` apart; every Element Call and Diddy in the
     * call answers with its key.
     */
    class KeyRecovery(val gapMs: Long = 60_000, val maxAnnounces: Int = 3) {
        var announces = 0
            private set
        private var last: Long? = null

        fun shouldAnnounce(waiting: Int, now: Long): Boolean {
            if (waiting <= 0 || announces >= maxAnnounces) return false
            last?.let { if (now - it < gapMs) return false }
            announces++
            last = now
            return true
        }
    }

    /** Devices to send our key to, from LiveKit identities. */
    fun recipients(identities: List<String>): Map<String, List<String>> {
        val result = linkedMapOf<String, MutableList<String>>()
        for (identity in identities) {
            val (user, device) = split(identity) ?: continue
            result.getOrPut(user) { mutableListOf() } += device
        }
        return result
    }
}
