package app.diddy.call

import io.livekit.android.e2ee.E2EEManager
import io.livekit.android.room.Room
import io.livekit.android.room.participant.Participant
import livekit.org.webrtc.FrameCryptor
import java.lang.reflect.Field

/**
 * Moves the local media senders to another key slot. Element Call sends a new key in the next
 * slot first and encrypts with it about a second later, so everyone has it before the first frame
 * (matrix-js-sdk `RTCEncryptionManager`). LiveKit Android 2.30 sets a sender's key index only when
 * the track is published (`E2EEManager.addRtpSender` reads `KeyProvider.getLatestKeyIndex`) and has
 * no public way to change it later; the frame cryptors sit in a private map of `E2EEManager`
 * (`Map<Pair<trackSid, identity>, FrameCryptor>`). WebRTC's `FrameCryptor.setKeyIndex` itself is
 * public and switches atomically, so this reaches the map by reflection. Without it (another
 * LiveKit version) [supported] is false and the caller keeps one slot: the new key replaces the
 * old one there right after it was sent.
 *
 * The map is kept from R8 by app/proguard-rules.pro (release builds do not minify today).
 */
object SenderKeyIndex {
    private val cryptors: Field? by lazy {
        runCatching {
            E2EEManager::class.java.getDeclaredField("frameCryptors")
                .takeIf { Map::class.java.isAssignableFrom(it.type) }
                ?.apply { isAccessible = true }
        }.getOrNull()
    }

    fun supported(): Boolean = cryptors != null

    /**
     * Whether every sender in `cryptors` moved: each published local track (`publishedTracks`, its
     * track sids) has a cryptor of `identity` and reads `index` back. A map whose entries are not
     * what this expects confirms nothing. Pure, for the tests.
     */
    fun verify(publishedTracks: Set<String>, cryptors: Map<*, *>, identity: String, index: Int, readIndex: (Any) -> Int?): Boolean {
        val found = mutableMapOf<String, Any>()
        for ((key, cryptor) in cryptors) {
            val pair = key as? Pair<*, *> ?: continue
            val owner = (pair.second as? Participant.Identity)?.value ?: pair.second as? String ?: continue
            val trackSid = pair.first as? String ?: continue
            if (owner == identity && cryptor != null) found[trackSid] = cryptor
        }
        return publishedTracks.all { sid -> found[sid]?.let { readIndex(it) == index } == true }
    }

    /**
     * Sets `index` on every sender of `identity` and reads it back. False when the cryptors could
     * not be reached, or a published local track has none or kept another index: the caller then
     * must not count the switch as done.
     */
    fun apply(room: Room, identity: String, index: Int): Boolean {
        val field = cryptors ?: return false
        val manager = room.e2eeManager ?: return false
        return runCatching {
            val map = (field.get(manager) as? Map<*, *>)?.toMap() ?: return false
            for ((key, cryptor) in map) {
                val owner = ((key as? Pair<*, *>)?.second as? Participant.Identity)?.value ?: continue
                if (owner == identity) (cryptor as? FrameCryptor)?.keyIndex = index
            }
            val published = room.localParticipant.trackPublications.values
                .filter { it.track != null }
                .mapTo(mutableSetOf()) { it.sid }
            verify(published, map, identity, index) { (it as? FrameCryptor)?.keyIndex }
        }.getOrDefault(false)
    }
}
