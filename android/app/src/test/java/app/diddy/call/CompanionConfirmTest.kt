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

    /** Confirmed (or an older computer), the permission given: what LiveKit is brought to. */
    private fun CallRules.MediaWishes.afterGoAhead() = microphoneTarget(mediaAllowed = true, permission = true) to cameraTarget(mediaAllowed = true, permission = true)

    @Test fun nothingStartsBeforeTheGoAheadWhateverIsWished() {
        val media = CallRules.MediaWishes().also { it.request(microphone = true, camera = true) }
        assertFalse(media.microphoneTarget(mediaAllowed = false, permission = true))
        assertFalse(media.cameraTarget(mediaAllowed = false, permission = true))
        assertEquals(true to true, media.afterGoAhead())
    }

    @Test fun inputsCountInTheOrderTheyCome() {
        // Q3: during the wait you turn the camera off here, then the computer turns it on.
        val media = CallRules.MediaWishes().also { it.request(microphone = true, camera = true) }
        media.tapCamera()
        assertFalse(media.camera)
        media.wantCamera(true)
        assertTrue("the button shows the newer command", media.camera)
        assertTrue("at the go-ahead the newer command wins", media.afterGoAhead().second)
        // And the other way round: the computer first, your tap after it.
        val other = CallRules.MediaWishes().also { it.request(microphone = true, camera = false) }
        other.wantCamera(true)
        other.tapCamera()
        assertFalse(other.afterGoAhead().second)
    }

    @Test fun theRequestCountsOnlyBeforeAnyOtherInput() {
        val media = CallRules.MediaWishes()
        media.tapMicrophone()
        media.request(microphone = true, camera = true)
        assertFalse("your tap came first", media.microphone)
        assertFalse(media.camera)
    }

    @Test fun aDeafenDuringTheWaitWinsOverTheRequest() {
        val media = CallRules.MediaWishes().also { it.request(microphone = true, camera = false) }
        media.deafen(true)
        assertFalse("deafened: shown off", media.microphoneShown)
        assertFalse("no voice at the go-ahead", media.afterGoAhead().first)
        // Only a tap here (Unmute) turns it on again.
        media.wantMicrophone(true)
        assertFalse(media.deafened)
        assertTrue(media.afterGoAhead().first)
    }

    @Test fun theComputerNeverLiftsADeafenOnThePhone() {
        val media = CallRules.MediaWishes().also { it.request(microphone = false, camera = false) }
        media.deafen(true)
        // The computer turns the microphone on, during the wait or after the go-ahead.
        media.remoteMicrophone(true)
        assertTrue("still deafened", media.deafened)
        assertTrue("the wish is kept", media.microphone)
        assertFalse("shown off", media.microphoneShown)
        assertFalse("no voice", media.afterGoAhead().first)
        // Undeafen here: now the computer's wish opens it.
        media.deafen(false)
        assertTrue(media.afterGoAhead().first)
        // A muted phone too: the computer's "on" wins only as a wish, deafen still decides.
        media.deafen(true)
        media.remoteMicrophone(false)
        media.remoteMicrophone(true)
        assertFalse(media.afterGoAhead().first)
    }

    @Test fun theWishIsKeptWithoutPermissionAndOpensWhenItComes() {
        val media = CallRules.MediaWishes().also { it.request(microphone = true, camera = false) }
        assertFalse("no permission yet: closed", media.microphoneTarget(mediaAllowed = true, permission = false))
        assertTrue("permission granted: the same wish opens it", media.microphoneTarget(mediaAllowed = true, permission = true))
    }

    @Test fun theMicButtonSwitchesTheWishNotTheTrack() {
        // Q6: confirmed, the wish is on, LiveKit still publishes (the track is off). Tapping the
        // button shown as on turns the wish off; tapping again before the go-ahead too.
        val media = CallRules.MediaWishes().also { it.request(microphone = true, camera = false) }
        assertTrue(media.microphoneShown)
        assertFalse(media.tapMicrophone())
        assertFalse("no voice after the publish", media.afterGoAhead().first)
        // On and off again while waiting: off.
        val waiting = CallRules.MediaWishes().also { it.request(microphone = false, camera = false) }
        waiting.tapMicrophone()
        waiting.tapMicrophone()
        assertFalse(waiting.microphone)
    }

    @Test fun aTapDuringThePublishIsAppliedAfterIt() = kotlinx.coroutines.test.runTest {
        // The routine starts the microphone; while LiveKit publishes, you tap it off.
        val media = CallRules.MediaWishes().also { it.request(microphone = true, camera = false) }
        var trackOn = false
        val switches = mutableListOf<Boolean>()
        CallRules.reconcile(target = { media.microphoneTarget(mediaAllowed = true, permission = true) }, current = { trackOn }) {
            trackOn = !trackOn
            switches += trackOn
            if (switches.size == 1) media.tapMicrophone()
        }
        assertEquals("published, then taken back at once", listOf(true, false), switches)
        // Same for the camera: on here, then the computer says on and off during the slow start.
        var cameraOn = false
        media.tapCamera()
        var calls = 0
        CallRules.reconcile(target = { media.cameraTarget(mediaAllowed = true, permission = true) }, current = { cameraOn }) {
            cameraOn = !cameraOn
            if (++calls == 1) {
                media.wantCamera(true)
                media.wantCamera(false)
            }
        }
        assertFalse("the newest command, off, wins", cameraOn)
        // A switch that changes nothing (no permission) stops instead of looping.
        var tries = 0
        CallRules.reconcile(target = { true }, current = { false }) { tries++ }
        assertEquals(1, tries)
    }

    @Test fun aRequestWhoseEndOvertookItIsNotOffered() {
        assertFalse(C.offerAllowed("r1", listOf("r0", "r1")))
        assertTrue(C.offerAllowed("r2", listOf("r0", "r1")))
    }
}
