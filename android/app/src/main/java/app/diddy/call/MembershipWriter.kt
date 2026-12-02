package app.diddy.call

import kotlin.coroutines.ContinuationInterceptor
import kotlin.coroutines.EmptyCoroutineContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.launch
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
 *   only that long. The leave runs outside the call switch (CallManager), after media stopped;
 * - a request that timed out is not abandoned: it may still reach the server after a newer one.
 *   It goes on in the background; when it ends after a newer request for the key was started,
 *   the newest intent (a session's membership, or `{}` once it left) is written once more
 *   (CallRules.rewriteNewest), so the state key ends up as the last call wants it.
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

    /** The newest request started for a state key: what the key should hold. */
    private class Intent(val seq: Long, val token: Token, val leave: Boolean, val send: suspend () -> Unit)

    private class Slot {
        val mutex = Mutex()
        /** The session whose membership is (or may be) in the room state: the last one that started a write. */
        @Volatile var owner: Token? = null
        var started = 0L
        /**
         * The newest request, kept only while a timed-out one still runs and could make a rewrite
         * necessary: its closure holds the whole call session, which must not outlive the call.
         */
        var newest: Intent? = null
        /** Requests that timed out and have not ended yet. */
        var late = 0

        /** No late request is left that could call for a rewrite: let the newest intent go. */
        fun release() {
            if (CallRules.releaseNewest(late)) newest = null
        }
    }

    /** Requests that timed out and still run (they may yet reach the server). */
    private val strays = CoroutineScope(SupervisorJob())

    private val slots = mutableMapOf<String, Slot>()

    private fun slot(key: String): Slot = synchronized(slots) { slots.getOrPut(key) { Slot() } }

    fun token(roomId: String, stateKey: String) = Token("$roomId|$stateKey")

    /** Whether a request for this state key is still kept for a rewrite (tests). */
    internal fun holdsIntent(roomId: String, stateKey: String): Boolean = slot("$roomId|$stateKey").newest != null

    /** The session left: writes it has not started are dropped from now on (no waiting). */
    fun markLeft(token: Token) {
        token.left = true
    }

    /**
     * Sends one request (the slot is locked): it becomes the newest intent, runs in its own job on
     * the caller's dispatcher, and is waited for [timeoutMs]. Past that it goes on, and its late
     * end is checked against the newest intent ([lateEnd]).
     */
    private suspend fun <T> request(
        slot: Slot, token: Token, leave: Boolean, timeoutMs: Long, background: CoroutineScope, send: suspend () -> T,
    ): T {
        val seq = ++slot.started
        slot.newest = Intent(seq, token, leave) { send() }
        val dispatcher = currentCoroutineContext()[ContinuationInterceptor] ?: EmptyCoroutineContext
        // Failures are kept in the result, never cancel the scope.
        val running: Deferred<Result<T>> = background.async(dispatcher) { runCatching { send() } }
        return withContext(NonCancellable) {
            val result = try {
                withTimeout(timeoutMs) { running.await() }
            } catch (e: TimeoutCancellationException) {
                slot.late++
                background.launch(dispatcher) {
                    running.await()
                    lateEnd(slot, seq, timeoutMs, background)
                }
                throw TimedOut()
            }
            // Ended in time (answered or failed): nothing of it can land later.
            slot.release()
            result.getOrThrow()
        }
    }

    /** A timed-out request ended: when a newer one was started meanwhile, the newest intent is written again. */
    private suspend fun lateEnd(slot: Slot, seq: Long, timeoutMs: Long, background: CoroutineScope) {
        slot.mutex.withLock {
            slot.late--
            val newest = slot.newest
            if (newest != null &&
                CallRules.rewriteNewest(endedSeq = seq, newestSeq = newest.seq, newestIsLeave = newest.leave, newestLeft = newest.token.left)
            ) {
                runCatching { request(slot, newest.token, newest.leave, timeoutMs, background, newest.send) }
            }
            slot.release()
        }
    }

    /** A membership of this session; null (not sent) once it has left. Throws when it failed or timed out. */
    suspend fun <T> write(
        token: Token, timeoutMs: Long = REQUEST_TIMEOUT_MS, background: CoroutineScope = strays, send: suspend () -> T,
    ): T? {
        val slot = slot(token.slotKey)
        return slot.mutex.withLock {
            if (!CallRules.membershipWriteAllowed(token.left)) return@withLock null
            // Ours from here on: even without an answer the homeserver may have stored it.
            slot.owner = token
            request(slot, token, leave = false, timeoutMs, background, send)
        }
    }

    /**
     * Ends this session's membership: waits for its pending writes, marks it left, and sends the
     * empty state when this session started the current one ([alsoIfUnwritten]: also when nobody
     * did), never over a newer session's membership. True when sent.
     */
    suspend fun leave(
        token: Token,
        alsoIfUnwritten: Boolean,
        timeoutMs: Long = REQUEST_TIMEOUT_MS,
        background: CoroutineScope = strays,
        send: suspend () -> Unit,
    ): Boolean {
        val slot = slot(token.slotKey)
        return slot.mutex.withLock {
            token.left = true
            val owner = slot.owner
            if (!CallRules.membershipLeaveAllowed(ownerIsSelf = owner === token, ownerIsNone = owner == null, alsoIfUnwritten)) return@withLock false
            try {
                request(slot, token, leave = true, timeoutMs, background, send)
            } finally {
                if (slot.owner === token) slot.owner = null
            }
            true
        }
    }
}
