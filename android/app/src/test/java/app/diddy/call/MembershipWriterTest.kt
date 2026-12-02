package app.diddy.call

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MembershipWriterTest {
    private var room = 0
    private fun newRoom() = "!r${++room}-${System.nanoTime()}:x"

    @Test fun leaveWaitsForPendingWritesAndDropsLaterOnes() = runTest {
        val roomId = newRoom()
        val token = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        val log = mutableListOf<String>()
        val release = CompletableDeferred<Unit>()
        // A key recovery write is on its way when the call is hung up.
        val recovery = launch { MembershipWriter.write(token) { release.await(); log += "recovery" } }
        testScheduler.runCurrent()
        val leave = launch { MembershipWriter.leave(token, alsoIfUnwritten = true) { log += "{}" } }
        testScheduler.runCurrent()
        assertEquals(emptyList<String>(), log)
        release.complete(Unit)
        recovery.join()
        leave.join()
        assertEquals(listOf("recovery", "{}"), log)
        // A recovery started after the leave never brings the membership back.
        assertNull(MembershipWriter.write(token) { log += "late" })
        assertEquals(listOf("recovery", "{}"), log)
    }

    @Test fun oldLeaveDoesNotClearAQuickRejoin() = runTest {
        val roomId = newRoom()
        val old = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        val rejoin = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        val log = mutableListOf<String>()
        MembershipWriter.write(old) { log += "old join" }
        MembershipWriter.write(rejoin) { log += "new join" }
        assertFalse(MembershipWriter.leave(old, alsoIfUnwritten = true) { log += "old {}" })
        assertEquals(listOf("old join", "new join"), log)
        assertTrue(MembershipWriter.leave(rejoin, alsoIfUnwritten = false) { log += "new {}" })
        assertEquals(listOf("old join", "new join", "new {}"), log)
    }

    @Test fun unwrittenSessionsLeaveOnlyWhenAsked() = runTest {
        val roomId = newRoom()
        val token = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        assertFalse(MembershipWriter.leave(token, alsoIfUnwritten = false) { error("not sent") })
        val other = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        assertTrue(MembershipWriter.leave(other, alsoIfUnwritten = true) {})
        // A different room or device is a different queue.
        val elsewhere = MembershipWriter.token(newRoom(), "_@me:x_D_m.call")
        assertEquals("ok", MembershipWriter.write(elsewhere) { "ok" })
    }

    @Test fun joinWithoutAnswerIsStillTakenBack() = runTest {
        val roomId = newRoom()
        val token = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        // The homeserver stored the join, but the answer got lost.
        val failed = runCatching { MembershipWriter.write(token) { throw java.io.IOException("connection reset") } }
        assertTrue(failed.isFailure)
        val log = mutableListOf<String>()
        // Not connected, no created_ts: the leave still sends {} because a write started.
        assertTrue(MembershipWriter.leave(token, alsoIfUnwritten = false) { log += "{}" })
        assertEquals(listOf("{}"), log)
    }

    @Test fun uncertainOldJoinNeverClearsANewerCall() = runTest {
        val roomId = newRoom()
        val old = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        runCatching { MembershipWriter.write(old) { throw java.io.IOException("lost") } }
        MembershipWriter.markLeft(old)
        val rejoin = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        MembershipWriter.write(rejoin) { "join" }
        assertFalse(MembershipWriter.leave(old, alsoIfUnwritten = true) { error("must not clear the newer call") })
    }

    @Test fun slowHomeserverIsBoundedAndLateWritesAreDropped() = runTest {
        val roomId = newRoom()
        val token = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        val hanging = CompletableDeferred<Unit>()
        val result = runCatching { MembershipWriter.write(token, timeoutMs = 1_000) { hanging.await() } }
        assertTrue(result.exceptionOrNull() is MembershipWriter.TimedOut)
        // Hung up: a recovery that had not started yet is dropped at once, without the queue.
        MembershipWriter.markLeft(token)
        assertNull(MembershipWriter.write(token) { error("dropped") })
        // The timed-out join may have landed: the leave takes it back, bounded too.
        val leave = runCatching { MembershipWriter.leave(token, alsoIfUnwritten = false, timeoutMs = 1_000, background = backgroundScope) { hanging.await() } }
        assertTrue(leave.exceptionOrNull() is MembershipWriter.TimedOut)
    }

    /** The state key as the homeserver has it: the content of the last PUT it applied. */
    private class Server {
        var state = ""
        val log = mutableListOf<String>()
        fun put(content: String) {
            state = content
            log += content
        }
    }

    @Test fun aLateLeaveOfTheOldCallIsFollowedByTheNewJoinAgain() = runTest {
        val roomId = newRoom()
        val server = Server()
        val old = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        MembershipWriter.write(old, background = this) { server.put("A join") }
        val oldLeaveArrives = CompletableDeferred<Unit>()
        // The old call's {} hangs past the timeout; the hang-up goes on regardless.
        val leave = runCatching {
            MembershipWriter.leave(old, alsoIfUnwritten = true, timeoutMs = 1_000, background = this) { oldLeaveArrives.await(); server.put("{}") }
        }
        assertTrue(leave.exceptionOrNull() is MembershipWriter.TimedOut)
        // A companion call joins the same room right after; its join is stored first.
        val rejoin = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        MembershipWriter.write(rejoin, background = this) { server.put("B join") }
        assertEquals("B join", server.state)
        // Now the old {} lands and clears it; once it returned, B's membership is written again.
        oldLeaveArrives.complete(Unit)
        testScheduler.advanceUntilIdle()
        assertEquals(listOf("A join", "B join", "{}", "B join"), server.log)
        assertEquals("B join", server.state)
    }

    @Test fun aLateMembershipWriteAfterHangUpIsClearedAgain() = runTest {
        val roomId = newRoom()
        val server = Server()
        val call = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        MembershipWriter.write(call, background = this) { server.put("B join") }
        // A membership write (key recovery, a refresh) is on its way and times out.
        val lateWriteArrives = CompletableDeferred<Unit>()
        val write = runCatching {
            MembershipWriter.write(call, timeoutMs = 1_000, background = this) { lateWriteArrives.await(); server.put("B join again") }
        }
        assertTrue(write.exceptionOrNull() is MembershipWriter.TimedOut)
        // Hung up: the {} goes out after the queue is free.
        MembershipWriter.markLeft(call)
        assertTrue(MembershipWriter.leave(call, alsoIfUnwritten = false, background = this) { server.put("{}") })
        assertEquals("{}", server.state)
        // The homeserver applies the late write after the {}: the call shows up again ...
        lateWriteArrives.complete(Unit)
        testScheduler.advanceUntilIdle()
        // ... until the newest intent, the {}, is written once more.
        assertEquals(listOf("B join", "{}", "B join again", "{}"), server.log)
        assertEquals("{}", server.state)
    }

    @Test fun aLateRequestThatWasTheNewestWritesNothingMore() = runTest {
        val roomId = newRoom()
        val server = Server()
        val call = MembershipWriter.token(roomId, "_@me:x_D_m.call")
        val arrives = CompletableDeferred<Unit>()
        runCatching { MembershipWriter.write(call, timeoutMs = 1_000, background = this) { arrives.await(); server.put("join") } }
        arrives.complete(Unit)
        testScheduler.advanceUntilIdle()
        assertEquals(listOf("join"), server.log)
        assertTrue(CallRules.rewriteNewest(endedSeq = 1, newestSeq = 2, newestIsLeave = true, newestLeft = true))
        assertFalse("its {} follows", CallRules.rewriteNewest(endedSeq = 1, newestSeq = 2, newestIsLeave = false, newestLeft = true))
        assertFalse(CallRules.rewriteNewest(endedSeq = 2, newestSeq = 2, newestIsLeave = false, newestLeft = false))
    }

    @Test fun nothingOfAnEndedCallIsKeptOnceItsRequestsEnded() = runTest {
        val roomId = newRoom()
        val key = "_@me:x_D_m.call"
        val call = MembershipWriter.token(roomId, key)
        MembershipWriter.write(call, background = this) { "join" }
        assertFalse("answered in time: no rewrite can be needed", MembershipWriter.holdsIntent(roomId, key))
        val arrives = CompletableDeferred<Unit>()
        runCatching { MembershipWriter.write(call, timeoutMs = 1_000, background = this) { arrives.await() } }
        assertTrue("a timed-out write may still land", MembershipWriter.holdsIntent(roomId, key))
        MembershipWriter.markLeft(call)
        MembershipWriter.leave(call, alsoIfUnwritten = false, background = this) {}
        assertTrue(MembershipWriter.holdsIntent(roomId, key))
        arrives.complete(Unit)
        testScheduler.advanceUntilIdle()
        // The rewrite of the {} ran; then the session's closures are let go.
        assertFalse(MembershipWriter.holdsIntent(roomId, key))
    }
}
