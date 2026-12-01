package app.diddy.call

import io.livekit.android.e2ee.BaseKeyProvider
import io.livekit.android.e2ee.KeyProvider
import livekit.org.webrtc.FrameCryptorKeyDerivationAlgorithm

/** Matrix supplies binary keys. Keep LiveKit's index bookkeeping without converting bytes to text. */
class BinaryKeyProvider(
    private val delegate: KeyProvider = BaseKeyProvider(
        ratchetWindowSize = 10, enableSharedKey = false, keyRingSize = 256,
        keyDerivationAlgorithm = FrameCryptorKeyDerivationAlgorithm.HKDF,
    ),
) : KeyProvider by delegate {
    private val indices = mutableMapOf<String, Int>()
    override fun getLatestKeyIndex(participantId: String) = indices[participantId] ?: 0
    /**
     * Sets a key. `current` makes `index` the one new senders of `participantId` start with
     * (LiveKit reads it when a track is published); false for a key that is used later.
     */
    fun install(participantId: String, index: Int, key: ByteArray, current: Boolean = true) {
        check(rtcKeyProvider.setKey(participantId, index, key)) { "Could not install a call encryption key." }
        if (current) indices[participantId] = index
    }

    /** New senders of `participantId` start with the key at `index` (see SenderKeyIndex for live ones). */
    fun use(participantId: String, index: Int) {
        indices[participantId] = index
    }
}
