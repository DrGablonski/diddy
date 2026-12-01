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
        val leave = runCatching { MembershipWriter.leave(token, alsoIfUnwritten = false, timeoutMs = 1_000) { hanging.await() } }
        assertTrue(leave.exceptionOrNull() is MembershipWriter.TimedOut)
    }
}
