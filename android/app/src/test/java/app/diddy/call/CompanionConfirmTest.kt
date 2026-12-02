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
        assertEquals("joined: wait for the computer", CompanionProtocol.JoinGate.WAIT, C.joinGate(true, confirmedAt = null, cancelled = false, deadline = 200, wallNow = 101, joinedAt = 100, now = 101))
        assertEquals("confirmed: media starts", CompanionProtocol.JoinGate.START, C.joinGate(true, confirmedAt = 102, cancelled = false, deadline = 200, wallNow = 102, joinedAt = 100, now = 102))
        assertEquals("called off: leave", CompanionProtocol.JoinGate.LEAVE, C.joinGate(true, confirmedAt = 102, cancelled = true, deadline = 200, wallNow = 102, joinedAt = 100, now = 102))
        assertEquals("end before any answer: leave", CompanionProtocol.JoinGate.LEAVE, C.joinGate(true, confirmedAt = null, cancelled = true, deadline = 200, wallNow = 101, joinedAt = 100, now = 101))
        assertEquals(CompanionProtocol.JoinGate.WAIT, C.joinGate(true, confirmedAt = null, cancelled = false, deadline = 200, wallNow = 100 + C.CONFIRM_WAIT_MS - 1, joinedAt = 100, now = 100 + C.CONFIRM_WAIT_MS - 1))
        assertEquals("no confirmation in time: leave without media", CompanionProtocol.JoinGate.LEAVE,
            C.joinGate(true, confirmedAt = null, cancelled = false, deadline = 200, wallNow = 100 + C.CONFIRM_WAIT_MS, joinedAt = 100, now = 100 + C.CONFIRM_WAIT_MS))
        assertEquals("the request's deadline does not cut a confirmed join short", CompanionProtocol.JoinGate.START,
            C.joinGate(true, confirmedAt = 102, cancelled = false, deadline = 200, wallNow = 5_000, joinedAt = 100, now = 5_000))
        // An older computer never confirms: the old behaviour, so its phone is never left without media.
        assertEquals("older computer: start at once", CompanionProtocol.JoinGate.START, C.joinGate(false, confirmedAt = null, cancelled = false, deadline = 200, wallNow = 101, joinedAt = 100, now = 101))
        assertEquals("older computer: the request's deadline still counts", CompanionProtocol.JoinGate.LEAVE,
            C.joinGate(false, confirmedAt = null, cancelled = false, deadline = 200, wallNow = 200, joinedAt = 100, now = 200))
        assertEquals(CompanionProtocol.JoinGate.LEAVE, C.joinGate(false, confirmedAt = null, cancelled = true, deadline = 200, wallNow = 101, joinedAt = 100, now = 101))
    }

    @Test fun aConfirmationAfterTheWaitNeverCounts() {
        val joinedAt = 1_000L
        val late = joinedAt + C.CONFIRM_WAIT_MS + 5
        // It arrived after the 20 s, and the next look comes even later: still leave.
        assertEquals(CompanionProtocol.JoinGate.LEAVE,
            C.joinGate(true, confirmedAt = late, cancelled = false, deadline = Long.MAX_VALUE, wallNow = 0, joinedAt = joinedAt, now = late + 200))
        // One that arrived in time counts, also when the look comes after the 20 s.
        assertEquals(CompanionProtocol.JoinGate.START,
            C.joinGate(true, confirmedAt = joinedAt + C.CONFIRM_WAIT_MS - 1, cancelled = false, deadline = 0, wallNow = 5, joinedAt = joinedAt, now = late + 200))
    }

    @Test fun switchesDuringTheWaitApplyAtTheStart() {
        val requested = CompanionProtocol.Media(camera = true, microphone = true, screen = false)
        assertEquals("nothing switched", requested, C.startMedia(requested, null))
        var wish = CompanionProtocol.Wish()
        wish = wish.merge(CompanionProtocol.Control("r", microphone = false, camera = null, end = false))
        wish = wish.merge(CompanionProtocol.Control("r", microphone = null, camera = false, end = false))
        wish = wish.merge(CompanionProtocol.Control("r", microphone = null, camera = true, end = false))
        assertEquals("the latest switch wins", CompanionProtocol.Media(camera = true, microphone = false, screen = false), C.startMedia(requested, wish))
        assertEquals("a confirmation alone changes nothing", wish, wish.merge(CompanionProtocol.Control("r", null, null, end = false, confirmed = true)))
    }

    @Test fun aLocalDeafenOrChoiceDuringTheWaitWins() {
        // The computer confirms a request with the microphone; you deafened on the phone meanwhile.
        val start = C.startMedia(CompanionProtocol.Media(camera = false, microphone = true, screen = false), null)
        val wished = C.startMicrophone(start.microphone, localChoice = null)
        assertTrue(wished)
        assertFalse("the deafen stays: no voice", CallRules.microphoneWanted(muted = !wished, deafened = true))
        // Your own tap on this phone during the wait beats the request and the computer's switch.
        val desk = CompanionProtocol.Wish(microphone = true)
        assertFalse(C.startMicrophone(C.startMedia(CompanionProtocol.Media(false, true, false), desk).microphone, localChoice = false))
        assertTrue(C.startMicrophone(false, localChoice = true))
    }

    @Test fun theWishIsKeptWithoutPermissionAndOpensWhenItComes() {
        // Confirmed while Android's permission dialog is still open: the wish is stored anyway.
        val wished = C.startMicrophone(true, localChoice = null)
        val wanted = CallRules.microphoneWanted(muted = !wished, deafened = false)
        assertTrue(wanted)
        assertFalse("no permission yet: closed", CallRules.voiceOpen(wanted && false, trackOn = false))
        assertTrue("permission granted: the same wish opens it", CallRules.voiceOpen(wanted && true, trackOn = true))
    }

    @Test fun theCameraFollowsTheNewestTargetNotAStaleOne() = kotlinx.coroutines.test.runTest {
        // The start wants the camera off; while that switch runs, the computer turns it on.
        var camera = true
        var target: Boolean? = false
        val switches = mutableListOf<Boolean>()
        CallRules.reconcile(target = { target }, current = { camera }) {
            camera = !camera
            switches += camera
            if (switches.size == 1) target = true
        }
        assertEquals("on again: the command that came meanwhile wins", listOf(false, true), switches)
        assertTrue(camera)
        // A switch that changes nothing (no permission) stops instead of looping.
        var tries = 0
        CallRules.reconcile(target = { true }, current = { false }) { tries++ }
        assertEquals(1, tries)
    }

    @Test fun theMicButtonSwitchesTheStoredWishWhileWaiting() {
        // The request has no microphone; you tap the button on, then off again before `confirmed`.
        var choice: Boolean? = null
        repeat(2) {
            val shown = C.waitingMicrophone(requested = false, localChoice = choice, deafened = false)
            choice = !shown
        }
        assertEquals(false, choice)
        assertFalse("nothing goes out at the go-ahead", C.startMicrophone(false, choice))
        assertFalse("deafened: shown off", C.waitingMicrophone(requested = true, localChoice = null, deafened = true))
    }

    @Test fun anOlderLocalTapNeverOverridesANewerCommand() = kotlinx.coroutines.test.runTest {
        // You turn the camera on here (the target is set before anything suspends); during the
        // slow start the computer turns it on, then off.
        var camera = false
        var target: Boolean? = true
        var calls = 0
        CallRules.reconcile(target = { target }, current = { camera }) {
            camera = !camera
            if (++calls == 1) {
                target = true
                target = false
            }
        }
        assertFalse("the newest command, off, wins", camera)
    }

    @Test fun aRequestWhoseEndOvertookItIsNotOffered() {
        assertFalse(C.offerAllowed("r1", listOf("r0", "r1")))
        assertTrue(C.offerAllowed("r2", listOf("r0", "r1")))
    }
}
