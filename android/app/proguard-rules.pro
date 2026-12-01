# Diddy app rules. Release builds do not minify today (isMinifyEnabled = false), so these only
# matter if R8 is ever switched on.

# SenderKeyIndex (app/diddy/call/SenderKeyIndex.kt) reads LiveKit's private sender cryptor map by
# reflection to move published tracks to a new media key slot. Keep the field and its name.
-keepclassmembers class io.livekit.android.e2ee.E2EEManager {
    private final java.util.Map frameCryptors;
}
