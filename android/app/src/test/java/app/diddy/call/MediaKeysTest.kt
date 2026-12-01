package app.diddy.call

import app.diddy.util.Json
import org.junit.Assert.*
import org.junit.Test

class MediaKeysTest {
    private fun member(device: String = "D", created: Long = 9000, expires: Long = 1000) = mapOf(
        "type" to CallLogic.MEMBER_EVENT_TYPE, "sender" to "@a:x", "state_key" to CallLogic.stateKey("@a:x", device),
        "origin_server_ts" to created,
        "content" to mapOf("application" to "m.call", "scope" to "m.room", "call_id" to "", "device_id" to device, "expires" to expires),
    )
    private val joined = mapOf("type" to "m.room.member", "state_key" to "@a:x", "content" to mapOf("membership" to "join"))

    @Test fun onlyJoinedUnexpiredMatrixDevicesAreAuthorized() {
        assertEquals(setOf("@a:x:D"), CallLogic.authorizedDevices(listOf(joined, member()), 9500))
        assertTrue(CallLogic.authorizedDevices(listOf(member()), 9500).isEmpty())
        assertTrue(CallLogic.authorizedDevices(listOf(joined, member()), 10000).isEmpty())
        assertTrue(CallLogic.authorizedDevices(listOf(joined, member(created = 1000000)), 9500).isEmpty())
        assertTrue(CallLogic.authorizedDevices(listOf(joined, member(expires = -1)), 9500).isEmpty())
    }

    @Test fun mediaKeysRejectInvalidIndicesSizesAndClaimedIdentity() {
        val valid = CallLogic.keysContent("!r:x", "@a:x", "D", ByteArray(16), 255, 1)
        assertNotNull(CallLogic.parseKeys(Json.encode(valid), "@a:x", "!r:x"))
        val other = CallLogic.parseKeys(Json.encode(valid), "@b:x", "!r:x")!!
        // The authenticated sender defines the identity; the claimed member ID is validated
        // against its current Matrix membership before installation (Element uses random IDs).
        assertEquals("@b:x:D", other.participantId)
        assertNotEquals(other.participantId, other.memberId)
        assertNull(CallLogic.parseKeys(Json.encode(valid + ("keys" to mapOf("index" to 256, "key" to java.util.Base64.getEncoder().encodeToString(ByteArray(16))))), "@a:x", "!r:x"))
        assertNull(CallLogic.parseKeys(Json.encode(valid + ("keys" to mapOf("index" to 0, "key" to "eA=="))), "@a:x", "!r:x"))
        assertNull(CallLogic.parseKeys(Json.encode(valid + ("session" to mapOf("application" to "other"))), "@a:x", "!r:x"))
    }

    @Test fun leavingMatrixRotatesEvenWhenTheSfuStillListsTheDevice() {
        val before = mapOf("@a:x:D" to 1L, "@b:x:E" to 2L)
        val plan = CallLogic.keyPlan(before, mapOf("@a:x:D" to 1L), emptySet())
        assertTrue(plan.rotate)
        assertEquals(setOf("@a:x:D"), plan.recipients)
    }

    @Test fun joiningSfuWithoutAMatrixMembershipNeverReceivesKeys() {
        // LiveKit identities are no input at all: only memberships get our key.
        val allowed = mapOf("@a:x:D" to 1L)
        val plan = CallLogic.keyPlan(allowed, allowed, emptySet())
        assertFalse(plan.rotate)
        assertTrue(plan.recipients.isEmpty())
        val leftSfu = CallLogic.keyPlan(allowed, allowed, setOf("@a:x:D"))
        assertTrue("left the media server: new key", leftSfu.rotate)
        assertTrue(leftSfu.recipients.isEmpty())
    }

    @Test fun elementCallKeysWithRandomMemberIdsAreKept() {
        // Element Call 0.20 (legacy mode) sends a random member.id; its membership says "@a:x:D".
        val content = CallLogic.keysContent("!r:x", "@a:x", "D", ByteArray(16), 3, 1) +
            ("member" to mapOf("claimed_device_id" to "D", "id" to "6f7c2d1e-uuid"))
        val received = CallLogic.parseKeys(Json.encode(content), "@a:x", "!r:x")!!
        val store = CallLogic.ReceivedKeyStore()
        store.add(received)
        assertEquals(listOf("@a:x:D"), store.apply(setOf("@a:x:D"), emptySet()) { true }.map { it.identity })
    }
}
