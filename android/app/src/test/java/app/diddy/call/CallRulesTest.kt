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

    @Test fun latePermissionOnlyForTheWaitingCall() {
        assertTrue(CallRules.microphoneAfterPermission(waiting = true, closed = false, deafened = false, companionMicrophone = null))
        assertTrue(CallRules.microphoneAfterPermission(waiting = true, closed = false, deafened = false, companionMicrophone = true))
        // Camera only for the computer, muted on purpose (no longer waiting), deafened, or ended.
        assertFalse(CallRules.microphoneAfterPermission(waiting = true, closed = false, deafened = false, companionMicrophone = false))
        assertFalse(CallRules.microphoneAfterPermission(waiting = false, closed = false, deafened = false, companionMicrophone = null))
        assertFalse(CallRules.microphoneAfterPermission(waiting = true, closed = false, deafened = true, companionMicrophone = null))
        assertFalse(CallRules.microphoneAfterPermission(waiting = true, closed = true, deafened = false, companionMicrophone = null))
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
        val received = 1_000_000L
        assertTrue(CompanionProtocol.offerFresh(received, received))
        assertTrue(CompanionProtocol.offerFresh(received, received + CompanionProtocol.OFFER_MAX_AGE_MS - 1))
        assertFalse(CompanionProtocol.offerFresh(received, received + CompanionProtocol.OFFER_MAX_AGE_MS))
        assertFalse(CompanionProtocol.offerFresh(received, received - 1))
    }
}
