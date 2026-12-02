package app.diddy.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Element Call's key rules (matrix-js-sdk RTCEncryptionManager), same cases as ios Tools/callkeys_check. */
class CallKeysTest {
    private fun key(user: String = "@alice:hs", device: String = "A1", member: String? = "uuid-1", index: Int = 0, byte: Int = 1) =
        CallLogic.ReceivedKey(user, device, ByteArray(16) { byte.toByte() }, index, member)

    @Test fun hashedIdentityMatchesElementCall() {
        // Vectors from Node: sha256(JSON.stringify([user, device, member])) in unpadded base64.
        assertEquals("Hv17V92NaaBkd2uOfahwTWtOt1RN0DeX5lJxYE/Jnhw",
            CallLogic.rtcBackendIdentity("@alice:example.org", "DEVICEID", "3f1c3c1e-1f3e-4d7a-9b8a-0f2a8c9b1d2e"))
        assertEquals("Jx+PbRjBUTR4xrK3iqdKcz1CFVcbzXZ3POcf1Bor8n0",
            CallLogic.rtcBackendIdentity("@bö:x.y", "DEV\"1", "a\\b\n"))
        assertEquals("\"a\\u0001\"", CallLogic.jsonString("a\u0001"))
    }

    @Test fun keysMapToTheMembershipsIdentity() {
        val hashed = CallLogic.rtcBackendIdentity("@alice:hs", "A1", "uuid-1")
        assertEquals(listOf("@alice:hs:A1"), CallLogic.keyIdentities("@alice:hs", "A1", "uuid-1", true, emptySet()))
        assertEquals(listOf("@alice:hs:A1"), CallLogic.keyIdentities("@alice:hs", "A1", "uuid-1", false, setOf("@alice:hs:A1")))
        assertEquals(listOf(hashed), CallLogic.keyIdentities("@alice:hs", "A1", "uuid-1", false, setOf(hashed)))
        assertTrue(CallLogic.keyIdentities("@alice:hs", "A1", "uuid-1", false, emptySet()).isEmpty())
        assertTrue("someone else's hashed identity", CallLogic.keyIdentities("@eve:hs", "A1", "uuid-1", false, setOf(hashed)).isEmpty())
    }

    @Test fun heldKeysAreSetOnceTheIdentityIsKnown() {
        val hashed = CallLogic.rtcBackendIdentity("@alice:hs", "A1", "uuid-1")
        val ok: (CallLogic.ReceivedKeyStore.Install) -> Boolean = { true }
        val store = CallLogic.ReceivedKeyStore(limit = 3)
        store.add(key())
        assertTrue(store.apply(emptySet(), emptySet(), ok).isEmpty())
        assertEquals(listOf("@alice:hs:A1"), store.apply(setOf("@alice:hs:A1"), emptySet(), ok).map { it.identity })
        assertTrue("set once", store.apply(setOf("@alice:hs:A1"), emptySet(), ok).isEmpty())
        assertEquals(listOf(hashed), store.apply(setOf("@alice:hs:A1"), setOf(hashed), ok).map { it.identity })
        assertEquals(setOf("@alice:hs:A1", hashed), store.keysFrom)
        store.add(key(byte = 2))
        val again = store.apply(setOf("@alice:hs:A1"), emptySet(), ok)
        assertEquals("a new key in the same slot replaces the old one", 2.toByte(), again.single().key[0])
        store.add(key(index = 1)); store.add(key(user = "@bob:hs", device = "B1", member = null)); store.add(key(user = "@bob:hs", device = "B1", member = null, index = 1))
        assertEquals(3, store.size)
    }

    @Test fun rolloutFollowsElementCall() {
        val shared = mapOf("@a:x:A" to 10L, "@b:x:B" to 20L)
        assertFalse(CallLogic.keyPlan(shared, shared, emptySet()).rotate)
        val joined = CallLogic.keyPlan(shared, shared + ("@c:x:C" to 30L), emptySet())
        assertFalse("a joiner gets the current key", joined.rotate)
        assertEquals(setOf("@c:x:C"), joined.recipients)
        val rejoined = CallLogic.keyPlan(shared, mapOf("@a:x:A" to 10L, "@b:x:B" to 99L), emptySet())
        assertTrue("left and came back: new key", rejoined.rotate)
        assertEquals(setOf("@a:x:A", "@b:x:B"), rejoined.recipients)
        val first = CallLogic.keyPlan(emptyMap(), shared, emptySet())
        assertFalse(first.rotate)
        assertEquals(shared.keys, first.recipients)
        assertEquals(1, CallLogic.nextKeyIndex(0, true))
        assertEquals(0, CallLogic.nextKeyIndex(255, true))
        assertEquals(7, CallLogic.nextKeyIndex(7, false))
        assertEquals(1000L, CallLogic.USE_KEY_DELAY_MS)
    }

    @Test fun missingKeysAreReportedOnceAndRecoveryIsBounded() {
        val watch = CallLogic.MissingKeyWatch(delayMs = 10_000)
        assertTrue(watch.update(setOf("@a:x:A", "@b:x:B"), setOf("@a:x:A"), 0).missing.isEmpty())
        val seen = watch.update(setOf("@a:x:A", "@b:x:B"), setOf("@a:x:A"), 10_000)
        assertEquals(listOf("@b:x:B"), seen.missing)
        assertEquals(listOf("@b:x:B"), seen.waiting)
        val later = watch.update(setOf("@a:x:A", "@b:x:B"), setOf("@a:x:A"), 20_000)
        assertTrue(later.missing.isEmpty())
        assertEquals(listOf("@b:x:B"), later.waiting)
        assertEquals(listOf("@b:x:B"), watch.update(setOf("@b:x:B"), setOf("@b:x:B"), 21_000).arrived)
        assertEquals(setOf("@a:x:A"), CallLogic.devicesFor(listOf("@a:x:A", "hashed", "@e:x:E"), setOf("@a:x:A", "@b:x:B")))

        val recovery = CallLogic.KeyRecovery(gapMs = 60_000, maxAnnounces = 2)
        assertFalse(recovery.shouldAnnounce(0, 0))
        assertTrue(recovery.shouldAnnounce(1, 10_000))
        assertFalse(recovery.shouldAnnounce(1, 69_999))
        assertTrue(recovery.shouldAnnounce(1, 70_000))
        assertFalse("bounded per call", recovery.shouldAnnounce(1, 1_000_000))
    }

    @Test fun onlyMatrixMembershipsGetOurKeyNeverHashedIdentities() {
        val joined = mapOf("type" to "m.room.member", "state_key" to "@a:x", "content" to mapOf("membership" to "join"))
        fun member(user: String, device: String) = mapOf(
            "type" to CallLogic.MEMBER_EVENT_TYPE, "sender" to user, "state_key" to CallLogic.stateKey(user, device),
            "origin_server_ts" to 9000L,
            "content" to mapOf("application" to "m.call", "scope" to "m.room", "call_id" to "", "device_id" to device, "expires" to 1000L),
        )
        val members = CallLogic.keyMembers(listOf(joined, member("@a:x", "A"), member("@a:x", "ME")), 9500, "@a:x:ME")
        assertEquals(mapOf("@a:x:A" to 9000L), members)
        // Bob sent us a key and his hashed identity is at the media server, but he has no membership
        // (left the room): no key for him, and the rotation after he left goes to Alice only.
        val store = CallLogic.ReceivedKeyStore()
        store.add(key(user = "@bob:x", device = "B"))
        store.apply(emptySet(), setOf(CallLogic.rtcBackendIdentity("@bob:x", "B", "uuid-1"))) { true }
        val plan = CallLogic.keyPlan(mapOf("@a:x:A" to 9000L, "@bob:x:B" to 1L), members, emptySet())
        assertTrue(plan.rotate)
        assertEquals(setOf("@a:x:A"), plan.recipients)
    }

    @Test fun aKeyIsMarkedSetOnlyWhenTheProviderTookIt() {
        val store = CallLogic.ReceivedKeyStore()
        store.add(key())
        assertTrue(store.apply(setOf("@alice:hs:A1"), emptySet()) { false }.isEmpty())
        assertTrue("refused: not counted", store.keysFrom.isEmpty())
        assertEquals(listOf("@alice:hs:A1"), store.apply(setOf("@alice:hs:A1"), emptySet()) { true }.map { it.identity })
        assertEquals(setOf("@alice:hs:A1"), store.keysFrom)
    }

    @Test fun aMissingKeySlotCountsAsAMissingKey() {
        val trouble = CallLogic.KeyTrouble()
        val keysFrom = setOf("@a:x:A", "@b:x:B")
        trouble.update("@b:x:B", "TR_audio", failing = true)
        trouble.update("@b:x:B", "TR_video", failing = true)
        assertEquals(setOf("@a:x:A"), trouble.usableKeys(keysFrom))
        // slot 0 of Bob is set, but his rotation key (slot 1) never came: recovery starts after the delay
        val watch = CallLogic.MissingKeyWatch(delayMs = 10_000)
        watch.update(setOf("@a:x:A", "@b:x:B"), trouble.usableKeys(keysFrom), 0)
        assertEquals(listOf("@b:x:B"), watch.update(setOf("@a:x:A", "@b:x:B"), trouble.usableKeys(keysFrom), 10_000).missing)
        trouble.update("@b:x:B", "TR_audio", failing = false)
        assertEquals("one track still fails", setOf("@a:x:A"), trouble.usableKeys(keysFrom))
        trouble.update("@b:x:B", "TR_video", failing = false)
        assertEquals(keysFrom, trouble.usableKeys(keysFrom))
        assertEquals(listOf("@b:x:B"), watch.update(setOf("@a:x:A", "@b:x:B"), trouble.usableKeys(keysFrom), 11_000).arrived)
        trouble.update("@c:x:C", "TR_x", failing = true)
        trouble.retain(setOf("@a:x:A"))
        assertTrue("left participants are forgotten", trouble.identities.isEmpty())
    }

    @Test fun aRotationThatDoesNotFinishPausesSending() {
        val guard = CallLogic.RotationGuard(deadlineMs = 4_000)
        assertFalse(guard.shouldPause(0))
        guard.needed(1_000)
        guard.needed(3_000)
        assertFalse("counted from the first need", guard.shouldPause(4_999))
        assertTrue(guard.shouldPause(5_000))
        guard.done()
        assertFalse(guard.shouldPause(60_000))
        assertNull(guard.since)
    }

    @Test fun senderSwitchIsConfirmedOnlyWhenEveryPublishedTrackMoved() {
        val me = io.livekit.android.room.participant.Participant.Identity("@me:x:ME")
        val cryptors = mapOf<Any, Any>(("TR_audio" to me) to 3, ("TR_video" to me) to 3, ("TR_other" to io.livekit.android.room.participant.Participant.Identity("@b:x:B")) to 0)
        val read: (Any) -> Int? = { it as Int }
        assertTrue(SenderKeyIndex.verify(setOf("TR_audio", "TR_video"), cryptors, "@me:x:ME", 3, read))
        assertTrue("nothing published: nothing to move", SenderKeyIndex.verify(emptySet(), cryptors, "@me:x:ME", 3, read))
        assertFalse("a published track without a cryptor", SenderKeyIndex.verify(setOf("TR_audio", "TR_screen"), cryptors, "@me:x:ME", 3, read))
        assertFalse("kept another index", SenderKeyIndex.verify(setOf("TR_audio"), mapOf<Any, Any>(("TR_audio" to me) to 2), "@me:x:ME", 3, read))
        assertFalse("entries of an unknown shape confirm nothing", SenderKeyIndex.verify(setOf("TR_audio"), mapOf<Any, Any>("TR_audio" to 3), "@me:x:ME", 3, read))
    }
}
