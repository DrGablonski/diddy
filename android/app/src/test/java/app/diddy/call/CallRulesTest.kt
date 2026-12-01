package app.diddy.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer

class CallRulesTest {
    private val me = "@me:x"

    private fun play(
        userId: String? = "@a:x",
        deafened: Boolean = false,
        companion: Boolean = false,
        share: Boolean = false,
        watched: Boolean = false,
        volume: Double = 1.5,
    ) = CallRules.playback(userId, me, deafened, companion, share, watched, volume)

    @Test fun voicesPlayAtThePersonsVolume() {
        assertEquals(CallRules.Playback(1.5, true), play())
        // An identity that is not @user:server:DEVICE still gets its volume and the silencing rules.
        assertEquals("someone", CallRules.playbackUser("someone"))
        assertEquals("@a:x", CallRules.playbackUser("@a:x:DEV"))
        assertNull(CallRules.playbackUser(null))
        assertEquals(CallRules.Playback(1.5, true), play(userId = "someone"))
        assertEquals(CallRules.Playback(0.0, true), play(userId = "someone", deafened = true))
        assertEquals(CallRules.Playback(0.0, true), play(userId = null, companion = true))
    }

    @Test fun deafenCompanionAndOwnDevicesAreSilent() {
        assertEquals(0.0, play(deafened = true).volume, 0.0)
        assertEquals(0.0, play(companion = true).volume, 0.0)
        // Your computer in the same call: your own voice, back with a delay.
        assertEquals(0.0, play(userId = me).volume, 0.0)
        assertEquals(0.0, play(userId = me, share = true, watched = true).volume, 0.0)
        assertFalse(play(userId = me, share = true, watched = true).enabled)
    }

    @Test fun shareSoundPlaysOnlyWhileWatched() {
        assertEquals(CallRules.Playback(0.0, false), play(share = true))
        assertEquals(CallRules.Playback(1.5, true), play(share = true, watched = true))
        assertEquals(CallRules.Playback(0.0, false), play(share = true, watched = true, deafened = true))
        assertEquals(CallRules.Playback(0.0, false), play(share = true, watched = true, companion = true))
    }

    @Test fun theMicrophoneWishIsApartFromTheTrack() {
        assertTrue(CallRules.microphoneWanted(muted = false, deafened = false))
        // Deafened during "Connecting…", muted, or the computer's camera only: never opened.
        assertFalse(CallRules.microphoneWanted(muted = false, deafened = true))
        assertFalse(CallRules.microphoneWanted(muted = true, deafened = false))
        assertTrue(CallRules.mutedAtJoin(companionMicrophone = false))
        assertFalse(CallRules.mutedAtJoin(companionMicrophone = true))
        assertFalse(CallRules.mutedAtJoin(companionMicrophone = null))
        // The voice opens only when wanted and the track really went on.
        assertTrue(CallRules.voiceOpen(wanted = true, trackOn = true))
        assertFalse(CallRules.voiceOpen(wanted = true, trackOn = false))
        assertFalse(CallRules.voiceOpen(wanted = false, trackOn = true))
    }

    @Test fun appSoundKeepsTheTrackOnWithTheVoiceSilenced() {
        assertEquals(CallRules.MicrophoneTrack(trackOn = true, voiceSilenced = false), CallRules.microphoneTrack(wanted = true, appSound = false, trackPublished = true))
        assertEquals(CallRules.MicrophoneTrack(trackOn = false, voiceSilenced = true), CallRules.microphoneTrack(wanted = false, appSound = false, trackPublished = true))
        assertEquals(CallRules.MicrophoneTrack(trackOn = true, voiceSilenced = true), CallRules.microphoneTrack(wanted = false, appSound = true, trackPublished = true))
        // Never publish a fresh microphone track just for app sound.
        assertEquals(CallRules.MicrophoneTrack(trackOn = false, voiceSilenced = true), CallRules.microphoneTrack(wanted = false, appSound = true, trackPublished = false))
    }

    @Test fun appSoundTurnsNoiseSuppressionAndGainOff() {
        assertEquals(CallRules.Capture(true, true, true), CallRules.capture(noiseSuppression = true, voiceProcessing = true, appSound = false))
        assertEquals(CallRules.Capture(false, true, false), CallRules.capture(noiseSuppression = true, voiceProcessing = true, appSound = true))
        assertEquals(CallRules.Capture(false, false, false), CallRules.capture(noiseSuppression = false, voiceProcessing = false, appSound = false))
    }

    @Test fun silenceOverwritesOnlyTheReadBytes() {
        val pcm = ByteBuffer.wrap(byteArrayOf(5, 6, 7, 8, 9, 10))
        pcm.position(3)
        CallRules.silence(pcm, 4, eightBit = false)
        assertEquals(listOf<Byte>(0, 0, 0, 0, 9, 10), pcm.array().toList())
        val eight = ByteBuffer.wrap(byteArrayOf(1, 2))
        CallRules.silence(eight, 10, eightBit = true)
        assertEquals(listOf(0x80.toByte(), 0x80.toByte()), eight.array().toList())
    }

    @Test fun theComputerIsItsOwnDevice() {
        assertTrue(CallRules.isDevice("@me:x:PC", me, "PC"))
        assertTrue(CallRules.isDevice(" @me:x:PC ", me, "PC"))
        assertFalse(CallRules.isDevice("@me:x:PHONE", me, "PC"))
        assertFalse(CallRules.isDevice("@other:x:PC", me, "PC"))
        assertFalse(CallRules.isDevice("PC", me, "PC"))
        assertFalse(CallRules.isDevice(null, me, "PC"))
        assertTrue(CallRules.isDevice("@me:host:8448:PC", "@me:host:8448", "PC"))
    }

    @Test fun companionLeavesWhenTheComputerNeverCameOrIsGone() {
        val tick = CallRules.COMPANION_TICK_MS
        var never = CallRules.CompanionWatch().step(false, 0)
        repeat((CallRules.COMPANION_FIRST_SEEN_MS / tick - 1).toInt()) { never = never.step(false, tick) }
        assertFalse(never.leave)
        assertTrue(never.step(false, tick).leave)

        var seen = CallRules.CompanionWatch().step(true, 0)
        // Long calls never hit the first-seen deadline.
        repeat(100) { seen = seen.step(true, tick) }
        assertFalse(seen.leave)
        repeat((CallRules.COMPANION_MISSING_MS / tick - 1).toInt()) { seen = seen.step(false, tick) }
        assertFalse(seen.leave)
        // Back in time resets it.
        assertFalse(seen.step(true, tick).step(false, tick).leave)
        assertTrue(seen.step(false, tick).leave)
    }

    @Test fun companionOffersExpire() {
        val max = CompanionProtocol.OFFER_MAX_AGE_MS
        val slack = CompanionProtocol.CLOCK_SLACK_MS
        val received = 1_000_000_000L
        fun request(sentAt: Long?) = CompanionProtocol.Request("r", "!a:x", "", "DESK", CompanionProtocol.Media(true, false, false), sentAt)
        // Without sent_at (older computers): the arrival counts, as before.
        val old = request(null)
        assertFalse(CompanionProtocol.requestExpired(old, received, received + max - 1))
        assertTrue(CompanionProtocol.requestExpired(old, received, received + max))
        assertEquals(max, CompanionProtocol.msLeft(old, received, received))
        assertEquals(0L, CompanionProtocol.msLeft(old, received, received + max))
        // Sent long ago, delivered just now on a late sync: dropped on arrival.
        assertTrue(CompanionProtocol.requestExpired(request(received - max - slack), received, received))
        assertFalse(CompanionProtocol.requestExpired(request(received - max - slack + 1), received, received))
        // Sent a minute ago: only the rest of the wait (plus the clock slack) is left.
        assertEquals(max + slack - 60_000, CompanionProtocol.msLeft(request(received - 60_000), received, received))
        // A slightly early clock on the computer is fine; arrival still caps the time left.
        assertEquals(max, CompanionProtocol.msLeft(request(received + slack), received, received))
        // Far in the future: a wrong clock, ignored; the arrival counts.
        val future = request(received + slack + 1)
        assertFalse(CompanionProtocol.requestExpired(future, received, received + max - 1))
        assertEquals(max, CompanionProtocol.msLeft(future, received, received))
    }

    @Test fun companionRequestsCarrySentAt() {
        fun parse(extra: String) = CompanionProtocol.parseRequest("""{"v":1,"request_id":"r1","room_id":"!a:x","device_id":"DESK","camera":true$extra}""")!!
        assertEquals(1_700_000_000_123L, parse(""","sent_at":1700000000123""").sentAt)
        assertNull(parse("").sentAt)
        assertNull(parse(""","sent_at":"soon"""").sentAt)
        assertNull(parse(""","sent_at":-5""").sentAt)
    }

    /** S4: "Join" came in time, but ending the last call or connecting outlasted the computer's wait. */
    @Test fun companionMediaStartsOnlyWhileTheComputerWaits() {
        val request = CompanionProtocol.Request("r", "!a:x", "", "DESK", CompanionProtocol.Media(true, true, false), 1_000_000L)
        val receivedAt = 1_100_000L
        val deadline = CompanionProtocol.deadline(request, receivedAt)
        // sent_at decides when it ends earlier than the arrival plus the computer's wait
        assertEquals(1_000_000L + CompanionProtocol.OFFER_MAX_AGE_MS + CompanionProtocol.CLOCK_SLACK_MS, deadline)
        val noSentAt = request.copy(sentAt = null)
        assertEquals(50L + CompanionProtocol.OFFER_MAX_AGE_MS, CompanionProtocol.deadline(noSentAt, 50L))
        assertTrue(CompanionProtocol.mayStartMedia(deadline, cancelled = false, now = receivedAt + 1_000))
        assertFalse("the teardown outlasted the deadline", CompanionProtocol.mayStartMedia(deadline, cancelled = false, now = deadline))
        assertFalse("the computer answered with end", CompanionProtocol.mayStartMedia(deadline, cancelled = true, now = receivedAt + 1_000))
        // a role from before this change (no deadline) only stops on the computer's end
        val role = CompanionRole("r", "DESK", request.media)
        assertTrue(CompanionProtocol.mayStartMedia(role.deadline, cancelled = false, now = Long.MAX_VALUE - 1))
    }

    @Test fun hashedIdentitiesResolveThroughVerifiedKeys() {
        val book = CallRules.IdentityBook()
        val hashed = CallLogic.rtcBackendIdentity(me, "PC", "member-1")
        assertNull(CallRules.device(hashed, book))
        assertEquals(hashed, CallRules.playbackUser(hashed, book))
        book.add(me, "PC", "member-1")
        book.add("@a:x", "PHONE", null)
        assertEquals(me to "PC", CallRules.device(hashed, book))
        assertEquals(me, CallRules.playbackUser(hashed, book))
        // Your own other device in hash mode stays silent; the computer counts as present.
        assertEquals(0.0, play(userId = CallRules.playbackUser(hashed, book)).volume, 0.0)
        assertTrue(CallRules.isDevice(hashed, me, "PC", book))
        assertFalse(CallRules.isDevice(hashed, me, "PHONE", book))
        assertFalse(CallRules.isDevice(hashed, me, "PC"))
        // Legacy identities need no book.
        assertEquals("@a:x" to "PHONE", CallRules.device("@a:x:PHONE", null))
        val small = CallRules.IdentityBook(limit = 1)
        small.add(me, "PC", "m1")
        small.add(me, "PC", "m2")
        assertNull(small.owner(CallLogic.rtcBackendIdentity(me, "PC", "m1")))
        assertEquals(me to "PC", small.owner(CallLogic.rtcBackendIdentity(me, "PC", "m2")))
    }

    @Test fun ownReconnectIsNotTheComputerLeaving() {
        assertTrue(CallRules.companionLeftNow(isComputer = true, computerStillThere = false, reconnecting = false))
        assertFalse(CallRules.companionLeftNow(isComputer = true, computerStillThere = false, reconnecting = true))
        assertFalse(CallRules.companionLeftNow(isComputer = true, computerStillThere = true, reconnecting = false))
        assertFalse(CallRules.companionLeftNow(isComputer = false, computerStillThere = false, reconnecting = false))
    }

    @Test fun hangUpEndsOnlyItsOwnCall() {
        assertTrue(CallRules.hangUpMatches(7, 7))
        assertFalse(CallRules.hangUpMatches(6, 7))
        assertFalse(CallRules.hangUpMatches(0, 7))
        assertTrue(CallRules.hangUpRequestCode(7) != CallRules.hangUpRequestCode(8))
        assertTrue(CallRules.hangUpRequestCode(1) >= 1_000)
        assertTrue(CallRules.hangUpRequestCode(-5) >= 1_000)
    }

    @Test fun membershipLeaveNeverClearsANewerCall() {
        assertTrue(CallRules.membershipWriteAllowed(left = false))
        assertFalse(CallRules.membershipWriteAllowed(left = true))
        assertTrue(CallRules.membershipLeaveAllowed(ownerIsSelf = true, ownerIsNone = false, alsoIfUnwritten = false))
        assertTrue(CallRules.membershipLeaveAllowed(ownerIsSelf = false, ownerIsNone = true, alsoIfUnwritten = true))
        assertFalse(CallRules.membershipLeaveAllowed(ownerIsSelf = false, ownerIsNone = true, alsoIfUnwritten = false))
        assertFalse(CallRules.membershipLeaveAllowed(ownerIsSelf = false, ownerIsNone = false, alsoIfUnwritten = true))
    }
}
