package app.diddy.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
        val store = CallLogic.ReceivedKeyStore(limit = 3)
        store.add(key())
        assertTrue(store.installs(emptySet(), emptySet()).isEmpty())
        assertEquals(listOf("@alice:hs:A1"), store.installs(setOf("@alice:hs:A1"), emptySet()).map { it.identity })
        assertTrue("set once", store.installs(setOf("@alice:hs:A1"), emptySet()).isEmpty())
        assertEquals(listOf(hashed), store.installs(setOf("@alice:hs:A1"), setOf(hashed)).map { it.identity })
        assertEquals(setOf("@alice:hs:A1", hashed), store.keysFrom)
        assertEquals(setOf("@alice:hs:A1"), store.hashedDevices(setOf(hashed)))
        assertTrue(store.hashedDevices(emptySet()).isEmpty())
        store.add(key(byte = 2))
        val again = store.installs(setOf("@alice:hs:A1"), emptySet())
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
}
