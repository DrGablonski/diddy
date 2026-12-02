package app.diddy.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The third review round of the Android call code (R1–R14). */
class CallReviewRoundThreeTest {
    private val joined = mapOf("type" to "m.room.member", "state_key" to "@a:x", "content" to mapOf("membership" to "join"))
    private val joinedB = mapOf("type" to "m.room.member", "state_key" to "@b:x", "content" to mapOf("membership" to "join"))

    private fun legacy(user: String = "@a:x", device: String = "A", created: Long = 9000) = mapOf(
        "type" to CallLogic.MEMBER_EVENT_TYPE, "sender" to user, "state_key" to CallLogic.stateKey(user, device),
        "origin_server_ts" to created,
        "content" to mapOf("application" to "m.call", "scope" to "m.room", "call_id" to "", "device_id" to device, "expires" to 100_000L),
    )

    private fun rtc(
        user: String = "@b:x", device: String = "B", member: String = "uuid-b", ts: Long = 9000, expiresAt: Long = 20_000,
        slot: String = "m.call#ROOM", sender: String = user,
    ) = CallLogic.Sticky(
        sender, CallLogic.RTC_MEMBER_EVENT_TYPE, expiresAt,
        mapOf(
            "type" to CallLogic.RTC_MEMBER_EVENT_TYPE, "sender" to sender, "origin_server_ts" to ts,
            "content" to mapOf(
                "slot_id" to slot, "application" to mapOf("type" to "m.call"),
                "member" to mapOf("user_id" to user, "device_id" to device, "id" to member),
                "rtc_transports" to listOf(mapOf("type" to "livekit")), "versions" to emptyList<String>(),
                "msc4354_sticky_key" to member,
            ),
        ),
    )

    // R1
    @Test fun voicePassesOnlyWhileOpenedAndWanted() {
        val gate = CallRules.VoiceSwitch()
        assertFalse("closed until a sync opened it", gate.passes)
        gate.wanted = true
        assertFalse(gate.passes)
        gate.opened = true
        assertTrue(gate.passes)
        // Deafen during or after a publish: silent at the next buffer, before any track change.
        gate.wanted = false
        assertFalse(gate.passes)
        gate.wanted = true
        assertTrue("undeafen with the track still on", gate.passes)
    }

    // R2
    @Test fun lateCompanionStartsAreDroppedAfterTheDeadlineAndAfterEnd() {
        assertTrue(CompanionProtocol.mayStartMedia(deadline = 100, cancelled = false, now = 99))
        assertFalse("pending join past the deadline", CompanionProtocol.mayStartMedia(deadline = 100, cancelled = false, now = 100))
        assertTrue("running companion: the watchdog decides", CompanionProtocol.mayStartMedia(deadline = 100, cancelled = false, now = 500, active = true))
        assertFalse("end wins, also while running", CompanionProtocol.mayStartMedia(deadline = 100, cancelled = true, now = 50, active = true))
    }

    // R3
    @Test fun aNewKeyIsDroppedWhenARecipientLeftDuringTheRotation() {
        val sentTo = mapOf("@a:x:A" to 1L, "@b:x:B" to 2L)
        assertTrue(CallLogic.candidateStillValid(sentTo, mapOf("@a:x:A" to 1L, "@b:x:B" to 2L, "@c:x:C" to 3L), emptySet()))
        assertFalse("B left the Matrix call", CallLogic.candidateStillValid(sentTo, mapOf("@a:x:A" to 1L), emptySet()))
        assertFalse("B left the media server", CallLogic.candidateStillValid(sentTo, mapOf("@a:x:A" to 1L, "@b:x:B" to 2L), setOf("@b:x:B")))
        assertFalse("B rejoined with another membership", CallLogic.candidateStillValid(sentTo, mapOf("@a:x:A" to 1L, "@b:x:B" to 5L), emptySet()))
    }

    // R4
    @Test fun partialKeyDeliveryIsTrackedPerDevice() {
        val targets = setOf("@a:x:A", "@a:x:A2", "@b:x:B")
        val delivery = CallLogic.delivery(targets, mapOf("@a:x" to listOf("A2")))
        assertEquals(setOf("@a:x:A", "@b:x:B"), delivery.served)
        assertEquals(setOf("@a:x:A2"), delivery.failed)
        assertTrue("reached some: used, the rest gets it again", CallLogic.rotationUsable(delivery))
        val none = CallLogic.delivery(targets, mapOf("@a:x" to listOf("A", "A2"), "@b:x" to listOf("B")))
        assertTrue(none.served.isEmpty())
        assertFalse("reached nobody: the old key stays", CallLogic.rotationUsable(none))
        assertTrue("nobody to send to", CallLogic.rotationUsable(CallLogic.Delivery(emptySet(), emptySet())))
        // The next round sends the current key to who did not get it (not in keySharedWith).
        val shared = delivery.served.associateWith { 1L }
        val plan = CallLogic.keyPlan(shared, targets.associateWith { 1L }, emptySet())
        assertFalse(plan.rotate)
        assertEquals(setOf("@a:x:A2"), plan.recipients)
    }

    // R7
    @Test fun wildcardDevicesNeverGetKeysOrAnswers() {
        assertFalse(CallLogic.concreteDevice("*"))
        assertFalse(CallLogic.concreteDevice(" "))
        assertFalse(CallLogic.concreteDevice("A B"))
        assertTrue(CallLogic.concreteDevice("ABCDEF"))
        assertTrue(CallLogic.authorizedDevices(listOf(joined, legacy(device = "*")), 9500).isEmpty())
        assertEquals(mapOf("@a:x" to listOf("A")), CallLogic.recipients(listOf("@a:x:A", "@a:x:*")))
        assertNull(CompanionProtocol.parseRequest("""{"v":1,"request_id":"r1","room_id":"!a:x","device_id":"*","camera":true}"""))
        assertTrue(WatchProtocol.recipients(listOf(WatchDevice("@b:x", "*")), "@a:x").isEmpty())
    }

    // R8
    @Test fun newerMembershipsGetOurKeyToo() {
        val members = CallLogic.callMembers(listOf(joined, joinedB, legacy()), listOf(rtc()), 9500, "@a:x:ME")
        assertEquals(mapOf("@a:x:A" to 9000L, "@b:x:B" to 9000L), members.devices)
        assertEquals(setOf("@a:x:A"), members.legacy)
        assertEquals(mapOf(CallLogic.rtcBackendIdentity("@b:x", "B", "uuid-b") to "@b:x:B"), members.liveKit)
        fun only(sticky: CallLogic.Sticky, others: List<Map<String, Any?>> = listOf(joined, joinedB)) =
            CallLogic.callMembers(others, listOf(sticky), 9500, "@a:x:ME").devices.keys
        assertTrue("expired", only(rtc(expiresAt = 9500)).isEmpty())
        assertTrue("not in the room", only(rtc(), listOf(joined)).isEmpty())
        assertTrue("another slot", only(rtc(slot = "m.call#other")).isEmpty())
        assertTrue("for someone else", only(rtc(user = "@a:x", sender = "@b:x")).isEmpty())
        assertTrue("all devices", only(rtc(device = "*")).isEmpty())
        assertEquals("the old empty call id", setOf("@b:x:B"), only(rtc(slot = "m.call#")))
        assertTrue("own device", CallLogic.callMembers(listOf(joinedB), listOf(rtc()), 9500, "@b:x:B").devices.isEmpty())
        // A leave is a sticky event with only its key.
        val left = CallLogic.Sticky("@b:x", CallLogic.RTC_MEMBER_EVENT_TYPE, 20_000, mapOf("origin_server_ts" to 9400L, "content" to mapOf("msc4354_sticky_key" to "uuid-b")))
        assertTrue(only(left).isEmpty())
        // A rejoin is a new membership: the device with our key counts as changed.
        val rejoined = CallLogic.callMembers(listOf(joinedB), listOf(rtc(member = "uuid-2", ts = 9400)), 9500, "@a:x:ME").devices
        assertTrue(CallLogic.keyPlan(mapOf("@b:x:B" to 9000L), rejoined, emptySet()).rotate)
    }

    // R9
    @Test fun departuresAndResendsUseTheDeviceMapping() {
        val hashed = CallLogic.rtcBackendIdentity("@b:x", "B", "uuid-b")
        val book = CallRules.IdentityBook()
        assertEquals("@a:x:A", CallLogic.deviceFor("@a:x:A", emptyMap(), book))
        assertEquals("@b:x:B", CallLogic.deviceFor(hashed, mapOf(hashed to "@b:x:B"), book))
        assertNull(CallLogic.deviceFor(hashed, emptyMap(), book))
        book.add("@b:x", "B", "uuid-b")
        assertEquals("from a verified key", "@b:x:B", CallLogic.deviceFor(hashed, emptyMap(), book))
        // A hashed device with our key left the media server: it is away by its device, so a rotation follows.
        val plan = CallLogic.keyPlan(mapOf("@b:x:B" to 1L, "@a:x:A" to 1L), mapOf("@b:x:B" to 1L, "@a:x:A" to 1L), setOf(CallLogic.deviceFor(hashed, emptyMap(), book)!!))
        assertTrue(plan.rotate)
        assertEquals(setOf("@a:x:A"), plan.recipients)
        // Resends reach hashed identities through the mapping, but only member devices.
        assertEquals(setOf("@b:x:B"), CallLogic.devicesFor(listOf(hashed, "@e:x:E"), setOf("@b:x:B"), emptyMap(), book))
        val eve = CallLogic.rtcBackendIdentity("@e:x", "E", "u")
        CallRules.IdentityBook().also { it.add("@e:x", "E", "u") }.let { eveBook ->
            assertTrue("a verified key never authorizes", CallLogic.devicesFor(listOf(eve), setOf("@b:x:B"), emptyMap(), eveBook).isEmpty())
        }
    }

    @Test fun ourOwnReconnectIsNotEveryoneLeaving() {
        val before = setOf("@a:x:A", "@b:x:B", "@c:x:C")
        // After the full reconnect LiveKit restored A and B from the join response; C really left.
        assertEquals(setOf("@c:x:C"), CallLogic.awayAfterReconnect(emptySet(), before, setOf("@a:x:A", "@b:x:B")))
        assertEquals("one that was away is back", emptySet<String>(), CallLogic.awayAfterReconnect(setOf("@d:x:D"), before, before + "@d:x:D"))
    }

    @Test fun theRosterKeepsWhoWasThereWhileConnected() {
        val roster = CallLogic.ConnectedRoster()
        roster.update(setOf("@a:x:A", "@b:x:B"), connected = true, reconnecting = false)
        // LiveKit set RECONNECTING and emptied its list before Reconnecting reached us.
        roster.update(emptySet(), connected = false, reconnecting = false)
        roster.update(emptySet(), connected = true, reconnecting = true)
        assertEquals(setOf("@a:x:A", "@b:x:B"), roster.last)
        // B left the media server during that window: it counts as gone after the reconnect.
        assertEquals(setOf("@b:x:B"), CallLogic.awayAfterReconnect(emptySet(), roster.last, setOf("@a:x:A")))
    }

    // R10
    @Test fun pausingNeverMovesNewSendersBackToTheBlindedSlot() {
        val slots = CallLogic.SenderSlots()
        slots.installed("me", 0, current = true)
        slots.installed("me", 1, current = false)
        slots.use("me", 1)
        // The pause timer fires while the switch is verified: it blinds slot 0 only.
        slots.installed("me", 0, current = false)
        assertEquals(1, slots.latest("me"))
    }

    // R11
    @Test fun aRemovedTrackNoLongerCountsAsMissingAKey() {
        val trouble = CallLogic.KeyTrouble()
        trouble.update("@b:x:B", "TR_screen", failing = true)
        trouble.update("@b:x:B", "TR_voice", failing = true)
        trouble.forget("@b:x:B", "TR_screen")
        assertEquals(setOf("@b:x:B"), trouble.identities)
        // The voice track was unpublished without an event we saw: the subscribed tracks decide.
        trouble.retainTracks(mapOf("@b:x:B" to setOf("TR_camera")))
        assertTrue(trouble.identities.isEmpty())
        assertEquals(setOf("@b:x:B"), trouble.usableKeys(setOf("@b:x:B")))
    }

    // R13
    @Test fun appSoundIsShownOnlyWhileItIsCaptured() {
        val watch = CallRules.AppSoundWatch(missLimit = 3)
        assertNull(watch.step(false))
        assertNull(watch.step(false))
        assertEquals("never started", CallRules.AppSoundWatch.Change.FAILED, watch.step(false))
        val running = CallRules.AppSoundWatch(missLimit = 3)
        assertEquals(CallRules.AppSoundWatch.Change.CONFIRMED, running.step(true))
        assertNull(running.step(true))
        assertNull("a short read", running.step(false))
        assertNull(running.step(true))
        repeat(2) { assertNull(running.step(false)) }
        assertEquals("released after a read error", CallRules.AppSoundWatch.Change.FAILED, running.step(false))
        assertFalse(running.confirmed)
    }

    // R14
    @Test fun onlyWatchedShareSoundIsSubscribed() {
        val watched = CallRules.playback("@b:x", "@a:x", false, false, shareAudio = true, watched = true, personVolume = 1.0)
        val unwatched = CallRules.playback("@b:x", "@a:x", false, false, shareAudio = true, watched = false, personVolume = 1.0)
        assertTrue(CallRules.subscribed(shareAudio = true, playback = watched))
        assertFalse(CallRules.subscribed(shareAudio = true, playback = unwatched))
        assertTrue("voice and video always", CallRules.subscribed(shareAudio = false, playback = null))
    }
}
