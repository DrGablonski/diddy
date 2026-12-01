package app.diddy.call

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

/**
 * The one way to write this device's `call.member` state (join, 3-hour refresh, key recovery,
 * leave). One queue per room and state key, shared by every session of this app:
 * - writes run one after the other, so the leave's empty state comes after the session's
 *   pending writes, never before them;
 * - after a session left ([markLeft], at once on hang-up), its late writes (a key recovery still
 *   running) are dropped, so they cannot bring the membership back;
 * - a write counts as ours from the moment it starts: a join the homeserver stored while its
 *   answer got lost (an error, a timeout) is still taken back by the leave;
 * - once a newer session of the same room has started a write, an older session's leave is
 *   dropped, so a quick rejoin is not cleared by the old call's `{}`;
 * - every request is bounded ([REQUEST_TIMEOUT_MS]), so a slow homeserver holds up this queue
 *   only that long. The leave runs outside the call switch (CallManager), after media stopped.
 * Android only (ios CallSession has its own ordering).
 */
object MembershipWriter {
    /** A homeserver that has not answered by then is given up on (the result is uncertain). */
    const val REQUEST_TIMEOUT_MS = 15_000L

    /** The request was given up after [REQUEST_TIMEOUT_MS]; it may still have reached the server. */
    class TimedOut : Exception("The homeserver did not answer in time.")

    /** One call's writes. */
    class Token internal constructor(internal val slotKey: String) {
        @Volatile var left = false
            internal set
    }

    private class Slot {
        val mutex = Mutex()
        /** The session whose membership is (or may be) in the room state: the last one that started a write. */
        var owner: Token? = null
    }

    private val slots = mutableMapOf<String, Slot>()

    private fun slot(key: String): Slot = synchronized(slots) { slots.getOrPut(key) { Slot() } }

    fun token(roomId: String, stateKey: String) = Token("$roomId|$stateKey")

    /** The session left: writes it has not started are dropped from now on (no waiting). */
    fun markLeft(token: Token) {
        token.left = true
    }

    /** Runs [send] bounded; cut off by the timeout, not by a cancelled caller (it may reach the server). */
    private suspend fun <T> bounded(timeoutMs: Long, send: suspend () -> T): T = withContext(NonCancellable) {
        try {
            withTimeout(timeoutMs) { send() }
        } catch (e: TimeoutCancellationException) {
            throw TimedOut()
        }
    }

    /** A membership of this session; null (not sent) once it has left. Throws when it failed or timed out. */
    suspend fun <T> write(token: Token, timeoutMs: Long = REQUEST_TIMEOUT_MS, send: suspend () -> T): T? {
        val slot = slot(token.slotKey)
        return slot.mutex.withLock {
            if (!CallRules.membershipWriteAllowed(token.left)) return@withLock null
            // Ours from here on: even without an answer the homeserver may have stored it.
            slot.owner = token
            bounded(timeoutMs, send)
        }
    }

    /**
     * Ends this session's membership: waits for its pending writes, marks it left, and sends the
     * empty state when this session started the current one ([alsoIfUnwritten]: also when nobody
     * did), never over a newer session's membership. True when sent.
     */
    suspend fun leave(token: Token, alsoIfUnwritten: Boolean, timeoutMs: Long = REQUEST_TIMEOUT_MS, send: suspend () -> Unit): Boolean {
        val slot = slot(token.slotKey)
        return slot.mutex.withLock {
            token.left = true
            val owner = slot.owner
            if (!CallRules.membershipLeaveAllowed(ownerIsSelf = owner === token, ownerIsNone = owner == null, alsoIfUnwritten)) return@withLock false
            try {
                bounded(timeoutMs, send)
            } finally {
                if (slot.owner === token) slot.owner = null
            }
            true
        }
    }
}
