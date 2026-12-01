package app.diddy.call

import app.diddy.util.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A computer that confirms joins (`confirms_join`); same cases as ios Tools/companion_check (R4). */
class CompanionConfirmTest {
    private val C = CompanionProtocol

    @Test fun confirmationFieldsAreReadAndWritten() {
        val confirming = C.parseRequest("""{"v":1,"request_id":"r","room_id":"!a:b","device_id":"D","camera":true,"confirms_join":true}""")!!
        assertTrue("confirms_join read", confirming.confirmsJoin)
        assertFalse("older computers do not confirm", C.parseRequest("""{"v":1,"request_id":"r","room_id":"!a:b","device_id":"D","camera":true}""")!!.confirmsJoin)
        assertTrue("confirmed read", C.parseControl("""{"v":1,"request_id":"r","confirmed":true}""")!!.confirmed)
        assertFalse("no confirmation by default", C.parseControl("""{"v":1,"request_id":"r"}""")!!.confirmed)
        val waiting = Json.obj(C.state("r", "PHONE", joined = true, media = CompanionProtocol.Media(false, false, false), awaitingConfirm = true))!!
        assertEquals("joined, waiting for the go-ahead", true, waiting["awaiting_confirm"])
        assertEquals(true, waiting["joined"])
        assertEquals("nothing sent yet", false, waiting["microphone"])
        assertEquals(false, waiting["camera"])
        assertEquals(1, (waiting["v"] as Number).toInt())
        val normal = C.state("r", "PHONE", joined = true, media = CompanionProtocol.Media(true, true, false))
        assertFalse("normal states do not carry it", normal.contains("awaiting_confirm"))
    }

    @Test fun joinGateWaitsForTheComputer() {
        assertEquals("joined: wait for the computer", CompanionProtocol.JoinGate.WAIT, C.joinGate(true, confirmed = false, cancelled = false, deadline = 200, joinedAt = 100, now = 101))
        assertEquals("confirmed: media starts", CompanionProtocol.JoinGate.START, C.joinGate(true, confirmed = true, cancelled = false, deadline = 200, joinedAt = 100, now = 102))
        assertEquals("called off: leave", CompanionProtocol.JoinGate.LEAVE, C.joinGate(true, confirmed = true, cancelled = true, deadline = 200, joinedAt = 100, now = 102))
        assertEquals("end before any answer: leave", CompanionProtocol.JoinGate.LEAVE, C.joinGate(true, confirmed = false, cancelled = true, deadline = 200, joinedAt = 100, now = 101))
        assertEquals(CompanionProtocol.JoinGate.WAIT, C.joinGate(true, confirmed = false, cancelled = false, deadline = 200, joinedAt = 100, now = 100 + C.CONFIRM_WAIT_MS - 1))
        assertEquals("no confirmation in time: leave without media", CompanionProtocol.JoinGate.LEAVE,
            C.joinGate(true, confirmed = false, cancelled = false, deadline = 200, joinedAt = 100, now = 100 + C.CONFIRM_WAIT_MS))
        assertEquals("the request's deadline does not cut a confirmed join short", CompanionProtocol.JoinGate.START,
            C.joinGate(true, confirmed = true, cancelled = false, deadline = 200, joinedAt = 100, now = 5_000))
        // An older computer never confirms: the old behaviour, so its phone is never left without media.
        assertEquals("older computer: start at once", CompanionProtocol.JoinGate.START, C.joinGate(false, confirmed = false, cancelled = false, deadline = 200, joinedAt = 100, now = 101))
        assertEquals("older computer: the request's deadline still counts", CompanionProtocol.JoinGate.LEAVE,
            C.joinGate(false, confirmed = false, cancelled = false, deadline = 200, joinedAt = 100, now = 200))
        assertEquals(CompanionProtocol.JoinGate.LEAVE, C.joinGate(false, confirmed = false, cancelled = true, deadline = 200, joinedAt = 100, now = 101))
    }
}
