package app.diddy.call

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * The one way to write this device's `call.member` state (join, 3-hour refresh, key recovery,
 * leave). One queue per room and state key, shared by every session of this app:
 * - writes run one after the other, so the leave's empty state comes after the session's
 *   pending writes, never before them;
 * - after a session left, its late writes (a key recovery still running) are dropped, so they
 *   cannot bring the membership back;
 * - once a newer session of the same room has written, an older session's leave is dropped, so
 *   a quick rejoin is not cleared by the old call's `{}`.
 * Android only (ios CallSession has its own ordering).
 */
object MembershipWriter {
    /** One call's writes. */
    class Token internal constructor(internal val slotKey: String) {
        var left = false
            internal set
    }

    private class Slot {
        val mutex = Mutex()
        /** The session whose membership is (or was last) in the room state. */
        var owner: Token? = null
    }

    private val slots = mutableMapOf<String, Slot>()

    private fun slot(key: String): Slot = synchronized(slots) { slots.getOrPut(key) { Slot() } }

    fun token(roomId: String, stateKey: String) = Token("$roomId|$stateKey")

    /** A membership of this session; null (not sent) once it has left. */
    suspend fun <T> write(token: Token, send: suspend () -> T): T? {
        val slot = slot(token.slotKey)
        return slot.mutex.withLock {
            if (!CallRules.membershipWriteAllowed(token.left)) return@withLock null
            // Not cancellable once started: a write cut off by a cancelled job may still reach the
            // server, so the leave must not overtake it.
            val result = withContext(NonCancellable) { send() }
            slot.owner = token
            result
        }
    }

    /**
     * Ends this session's membership: waits for its pending writes, marks it left, and sends the
     * empty state when this session wrote the current one ([alsoIfUnwritten]: also when nobody
     * did), never over a newer session's membership. True when sent.
     */
    suspend fun leave(token: Token, alsoIfUnwritten: Boolean, send: suspend () -> Unit): Boolean {
        val slot = slot(token.slotKey)
        return slot.mutex.withLock {
            token.left = true
            val owner = slot.owner
            if (!CallRules.membershipLeaveAllowed(ownerIsSelf = owner === token, ownerIsNone = owner == null, alsoIfUnwritten)) return@withLock false
            try {
                withContext(NonCancellable) { send() }
            } finally {
                if (slot.owner === token) slot.owner = null
            }
            true
        }
    }
}
