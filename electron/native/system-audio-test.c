// Self-test of the Linux helper's mixer and ownership rules (system-audio-mix.h), no libpulse needed.
// Built and run by tests/systemAudioNative.test.cjs; prints "ok <n>" and exits 0, or names the failure.
#define _POSIX_C_SOURCE 200809L
#include <unistd.h>
#include "system-audio-mix.h"

static int checks;
#define CHECK(condition) do { checks++; if (!(condition)) { \
    fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #condition); return 1; } } while (0)

static Jitter j;
static float frames[CAPACITY * CHANNELS];

static void fill(size_t count, float value) {
    for (size_t i = 0; i < count * CHANNELS; i++) frames[i] = value;
    jitter_push(&j, frames, count);
}
static int mix(float *out) {
    memset(out, 0, sizeof(float) * BLOCK * CHANNELS);
    return jitter_mix(&j, out);
}

static int test_jitter(void) {
    float block[BLOCK * CHANNELS];
    memset(&j, 0, sizeof(j));
    // Waits for two blocks before playing.
    fill(BLOCK + 100, 0.5f);
    CHECK(!mix(block) && block[0] == 0);
    fill(BLOCK - 100, 0.5f);
    CHECK(mix(block) && block[0] == 0.5f && block[BLOCK * CHANNELS - 1] == 0.5f);
    CHECK(j.count == BLOCK);
    CHECK(mix(block));
    // Less than one block: pauses, keeps the partial block, never plays it half.
    fill(100, 0.25f);
    CHECK(!mix(block) && block[0] == 0 && j.count == 100 && j.underruns == 1);
    // Now buffers one block more before playing again.
    CHECK(j.start_blocks == START_BLOCKS + 1);
    fill(2 * BLOCK, 0.25f);
    CHECK(!mix(block));
    fill(BLOCK, 0.25f);
    CHECK(mix(block) && block[0] == 0.25f);
    // The start level is bounded.
    for (int i = 0; i < 20; i++) { j.count = 0; j.playing = 1; mix(block); }
    CHECK(j.start_blocks == MAX_START_BLOCKS);
    // Holes are silence, non-finite samples are zero.
    memset(&j, 0, sizeof(j));
    jitter_push(&j, NULL, 2 * BLOCK);
    frames[0] = NAN; frames[1] = INFINITY;
    jitter_push(&j, frames, 1);
    CHECK(j.samples[2 * BLOCK * CHANNELS] == 0 && j.samples[2 * BLOCK * CHANNELS + 1] == 0);
    // A producer running ahead is cut back to the start level, keeping the newest audio.
    memset(&j, 0, sizeof(j));
    fill((HIGH_WATER_BLOCKS + 2) * BLOCK, 0.1f);
    fill(BLOCK, 0.9f);
    CHECK(mix(block) && j.trims == 1 && block[0] == 0.1f);
    CHECK(j.count == (size_t)(START_BLOCKS - 1) * BLOCK);
    CHECK(mix(block) && block[0] == 0.9f);
    // Capacity overflow drops the oldest frames.
    memset(&j, 0, sizeof(j));
    fill(CAPACITY + 10, 0.3f);
    CHECK(j.count == CAPACITY);
    // Two applications add up.
    Jitter a, b;
    memset(&a, 0, sizeof(a)); memset(&b, 0, sizeof(b));
    for (size_t i = 0; i < 2 * BLOCK * CHANNELS; i++) frames[i] = 0.25f;
    jitter_push(&a, frames, 2 * BLOCK);
    jitter_push(&b, frames, 2 * BLOCK);
    memset(block, 0, sizeof(block));
    CHECK(jitter_mix(&a, block) && jitter_mix(&b, block) && block[7] == 0.5f);
    return 0;
}

static int test_clock(void) {
    uint64_t deadline = 1000000;
    CHECK(blocks_due(&deadline, 999999) == 0 && deadline == 1000000);
    CHECK(blocks_due(&deadline, 1000000) == 1 && deadline == 1010000);
    // 25 ms late: this tick plus two missed ones, and the schedule stays on its grid.
    CHECK(blocks_due(&deadline, 1035000) == 3 && deadline == 1040000);
    // A long stall: at most MAX_CATCHUP blocks, then the clock restarts from now.
    CHECK(blocks_due(&deadline, 2000000) == MAX_CATCHUP && deadline == 2010000);
    return 0;
}

// Fake namespace: PIDs 100..199 are Diddy's tree, 200..299 other visible processes, the rest unknown.
static PidPlace fake_place(long pid, void *context) {
    (void)context;
    if (pid >= 100 && pid < 200) return PID_IN_TREE;
    if (pid >= 200 && pid < 300) return PID_OUTSIDE;
    return PID_UNKNOWN;
}

// Fake binaries: PID 150 runs "diddy", 160 "pacat", 170 and 171 (in the tree) and 272 (outside)
// cannot be read, 270 is pipewire-pulse, 271 pipewire (pipewire-pulse linked to it), the rest "other".
static int fake_runs(long pid, const char *binary) {
    if (pid == 170 || pid == 171 || pid == 272) return -1;
    const char *runs = pid == 150 ? "diddy" : pid == 160 ? "pacat" : pid == 270 ? "pipewire-pulse"
        : pid == 271 ? "pipewire" : "other";
    return !strcmp(binary, runs);
}

/** An Owner from the six pulse facts, with the two pipewire-pulse sandbox markers given apart. */
static Owner marked(const char *access, const char *portal_app, const char *app_id, const char *pid,
                    const char *sec_pid, const char *binary, const char *machine_id, const char *host) {
    return (Owner){ app_id, pid, sec_pid, binary, machine_id, host, access, portal_app };
}

static int test_ownership(void) {
    Self self = { "diddy", "machine-a", "host-a", 1 };
    Owner o;
#define OWNER(...) (o = marked(NULL, NULL, __VA_ARGS__), exclusion(&o, &self, fake_place, fake_runs, NULL))
#define MARKED(...) (o = marked(__VA_ARGS__), exclusion(&o, &self, fake_place, fake_runs, NULL))
    // Diddy's own capture streams and tree: never.
    CHECK(OWNER("app.diddy.desktop.capture", "250", NULL, "x", NULL, NULL) != NULL);
    CHECK(OWNER(NULL, "150", NULL, "chrome", NULL, NULL) != NULL);
    // Sandboxed Diddy: the credentials PID is the host's, the reported one is Diddy's.
    CHECK(OWNER(NULL, "150", "900001", "diddy", NULL, NULL) != NULL);
    // ...and either PID in the tree is enough.
    CHECK(OWNER(NULL, "250", "150", "firefox", NULL, NULL) != NULL);
    // A visible process outside the tree: captured.
    CHECK(OWNER(NULL, "250", NULL, "firefox", NULL, NULL) == NULL);
    // Flatpak app (own PID namespace): pipewire.sec.pid places it outside.
    CHECK(OWNER(NULL, "2", "260", "spotify", NULL, NULL) == NULL);
    // Flatpak app without credentials, PID not visible here: other binary, captured.
    CHECK(OWNER(NULL, "900002", NULL, "spotify", "machine-a", "host-a") == NULL);
    // Sandboxed Diddy, host app not visible: captured.
    CHECK(OWNER(NULL, "900003", "900004", "vlc", NULL, NULL) == NULL);
    // Not visible and Diddy's binary name: fail closed.
    CHECK(OWNER(NULL, "900005", NULL, "diddy", "machine-a", "host-a") != NULL);
    // Unless it plays on another machine or container.
    CHECK(OWNER(NULL, "900005", NULL, "diddy", "machine-b", NULL) == NULL);
    CHECK(OWNER(NULL, "900005", NULL, "diddy", NULL, "host-b") == NULL);
    // Nothing known: fail closed (as before).
    CHECK(OWNER(NULL, NULL, NULL, NULL, NULL, NULL) != NULL);
    CHECK(OWNER(NULL, "garbage", NULL, NULL, NULL, NULL) != NULL);
    Self unknown = { "", "machine-a", "host-a", 1 };
    o = marked(NULL, NULL, NULL, "900006", NULL, "spotify", NULL, NULL);
    CHECK(exclusion(&o, &unknown, fake_place, fake_runs, NULL) != NULL);
    // S11: a sandboxed foreign app in the shared host namespace. Its credentials place it outside
    // Diddy; the PID it reports for itself (its own namespace) collides with one of Diddy's.
    CHECK(OWNER(NULL, "150", "260", "org.example.Player", NULL, NULL) == NULL);
    // A proxy (pipewire-pulse, PID 270) connects for Diddy's own audio process: the reported PID
    // is in the tree and runs the binary the stream names, so it stays excluded.
    CHECK(OWNER(NULL, "160", "270", "pacat", NULL, NULL) != NULL);
    CHECK(OWNER(NULL, "150", "270", "diddy", NULL, NULL) != NULL);
    CHECK(OWNER(NULL, "170", "270", "diddy", NULL, NULL) != NULL);
    // The same proxy for a foreign client whose own PID collides with one of Diddy's.
    CHECK(OWNER(NULL, "160", "270", "firefox", NULL, NULL) == NULL);
    CHECK(OWNER(NULL, "150", "270", NULL, NULL, NULL) == NULL);
    // R2: the proxy can also be pipewire itself (pipewire-pulse linked to the pipewire binary).
    CHECK(OWNER(NULL, "160", "271", "pacat", NULL, NULL) != NULL);
    CHECK(OWNER(NULL, "160", "271", "firefox", NULL, NULL) == NULL);
    // R2 (a): a foreign Flatpak app behind pipewire-pulse whose own PID and binary collide with a
    // Diddy child process: pipewire-pulse marks it as a Flatpak client, so it is captured.
    CHECK(MARKED("flatpak", NULL, NULL, "160", "270", "pacat", NULL, NULL) == NULL);
    CHECK(MARKED(NULL, "org.example.Player", NULL, "160", "270", "pacat", NULL, NULL) == NULL);
    CHECK(MARKED("unrestricted", NULL, NULL, "160", "270", "pacat", NULL, NULL) != NULL);
    // R2 (a): the same collision from a direct PipeWire client: its own credentials place it.
    CHECK(OWNER(NULL, "160", "260", "pacat", NULL, NULL) == NULL);
    // R2 (b): a process in the tree whose data cannot be read is not a match by itself ...
    CHECK(OWNER(NULL, "171", "270", "pacat", NULL, NULL) == NULL);
    // ... only Diddy's own binary name still excludes it.
    CHECK(OWNER(NULL, "171", "270", "diddy", NULL, NULL) != NULL);
    // A credential process that cannot be read counts as a possible proxy: verified as above.
    CHECK(OWNER(NULL, "160", "272", "pacat", NULL, NULL) != NULL);
    CHECK(OWNER(NULL, "160", "272", "firefox", NULL, NULL) == NULL);
    // Credentials that do not resolve here: the reported PID still decides.
    CHECK(OWNER(NULL, "150", "900007", "org.example.Player", NULL, NULL) != NULL);
    CHECK(OWNER(NULL, "250", "900007", "org.example.Player", NULL, NULL) == NULL);
    // A nested (sandboxed) Diddy: credential PIDs mean other processes here and are not used.
    Self nested = { "diddy", "machine-a", "host-a", 0 };
    o = marked(NULL, NULL, NULL, "150", "260", "diddy", NULL, NULL);
    CHECK(exclusion(&o, &nested, fake_place, fake_runs, NULL) != NULL);
    o = marked(NULL, NULL, NULL, "250", "150", "firefox", NULL, NULL);
    CHECK(exclusion(&o, &nested, fake_place, fake_runs, NULL) == NULL);
    // Namespace unknown: either PID in the tree excludes, as before.
    Self unsure = { "diddy", "machine-a", "host-a", -1 };
    o = marked(NULL, NULL, NULL, "150", "260", "x", NULL, NULL);
    CHECK(exclusion(&o, &unsure, fake_place, fake_runs, NULL) != NULL);
    o = marked(NULL, NULL, NULL, "250", "150", "x", NULL, NULL);
    CHECK(exclusion(&o, &unsure, fake_place, fake_runs, NULL) != NULL);
    // "NSpid:" values
    CHECK(nspid_levels("\t4242\n") == 1);
    CHECK(nspid_levels("\t4242\t17\n") == 2);
    CHECK(nspid_levels("") == 0);
    // The real /proc walk: this process is inside its parent's tree, init is not.
    long root = getppid();
    CHECK(proc_place(getpid(), &root) == PID_IN_TREE);
    long self_root = getpid();
    CHECK(proc_place(1, &self_root) == PID_OUTSIDE);
    CHECK(proc_runs(getpid(), "definitely-not-this-binary") == 0);
    CHECK(proc_place(0x7ffffff0, &self_root) == PID_UNKNOWN);
    return 0;
}

int main(void) {
    if (test_jitter() || test_clock() || test_ownership()) return 1;
    printf("ok %d\n", checks);
    return 0;
}
