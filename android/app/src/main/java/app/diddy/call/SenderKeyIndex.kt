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
 * no public way to change it later; the frame cryptors sit in a private map of `E2EEManager`.
 * WebRTC's `FrameCryptor.setKeyIndex` itself is public and switches atomically, so this reaches
 * the map by reflection. Without it (another LiveKit version) [supported] is false and the caller
 * keeps one slot: the new key replaces the old one there right after it was sent.
 */
object SenderKeyIndex {
    private val cryptors: Field? by lazy {
        runCatching {
            E2EEManager::class.java.getDeclaredField("frameCryptors").apply { isAccessible = true }
        }.getOrNull()
    }

    fun supported(): Boolean = cryptors != null

    /** Sets `index` on every sender of `identity`; false when the cryptors could not be reached. */
    fun apply(room: Room, identity: String, index: Int): Boolean {
        val field = cryptors ?: return false
        val manager = room.e2eeManager ?: return false
        return runCatching {
            val map = field.get(manager) as? Map<*, *> ?: return false
            for ((key, cryptor) in map.entries.toList()) {
                val owner = (key as? Pair<*, *>)?.second as? Participant.Identity ?: continue
                if (owner.value != identity) continue
                (cryptor as? FrameCryptor)?.keyIndex = index
            }
            true
        }.getOrDefault(false)
    }
}
