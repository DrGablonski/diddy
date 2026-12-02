// Pure parts of the Linux system-audio helper, without libpulse: the per-application jitter buffer
// and mixer clock, and the decision whether a playback stream belongs to Diddy. Included by
// system-audio.c and by system-audio-test.c (run from tests/systemAudioNative.test.cjs).
#ifndef DIDDY_SYSTEM_AUDIO_MIX_H
#define DIDDY_SYSTEM_AUDIO_MIX_H
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define RATE 48000
#define CHANNELS 2
/** One output block: 10 ms. */
#define BLOCK 480
#define BLOCK_USEC 10000
/** Per application: 200 ms. More is dropped (oldest first). */
#define CAPACITY (RATE / 5)
/** An application starts playing into the mix once this many blocks are buffered... */
#define START_BLOCKS 2
/** ...and one more after each underrun, up to this (bursty producers, e.g. 1024-frame quanta). */
#define MAX_START_BLOCKS 5
/** More queued than this (the producer's clock runs fast): drop back to the start level. */
#define HIGH_WATER_BLOCKS 12
/** A late tick produces at most this many blocks at once (50 ms), then the clock restarts. */
#define MAX_CATCHUP 5

typedef struct {
    float samples[CAPACITY * CHANNELS];
    size_t read, count;
    int playing;
    /** 0 in a zeroed struct means START_BLOCKS. */
    int start_blocks;
    unsigned underruns, trims;
} Jitter;

/** Appends captured frames; NULL is a hole (silence). Non-finite samples become 0. */
static void jitter_push(Jitter *j, const float *samples, size_t frames) {
    for (size_t f = 0; f < frames; f++) {
        if (j->count == CAPACITY) { j->read = (j->read + 1) % CAPACITY; j->count--; }
        size_t dest = ((j->read + j->count) % CAPACITY) * CHANNELS;
        for (int c = 0; c < CHANNELS; c++) {
            float v = samples ? samples[f * CHANNELS + c] : 0;
            j->samples[dest + c] = isfinite(v) ? v : 0;
        }
        j->count++;
    }
}

/**
 * Adds one block of this application to `block`. Returns 1 when it did. An application only plays
 * whole blocks: with less than one queued it pauses, keeps what it has and buffers up again (one
 * block more than before), instead of playing a partial block followed by silence (a crackle).
 */
static int jitter_mix(Jitter *j, float *block) {
    if (j->start_blocks < START_BLOCKS) j->start_blocks = START_BLOCKS;
    if (!j->playing) {
        if (j->count < (size_t)j->start_blocks * BLOCK) return 0;
        j->playing = 1;
    }
    if (j->count < BLOCK) {
        j->playing = 0;
        j->underruns++;
        if (j->start_blocks < MAX_START_BLOCKS) j->start_blocks++;
        return 0;
    }
    if (j->count > (size_t)HIGH_WATER_BLOCKS * BLOCK) {
        size_t keep = (size_t)j->start_blocks * BLOCK;
        j->read = (j->read + j->count - keep) % CAPACITY;
        j->count = keep;
        j->trims++;
    }
    for (size_t f = 0; f < BLOCK; f++) {
        size_t src = ((j->read + f) % CAPACITY) * CHANNELS;
        for (int c = 0; c < CHANNELS; c++) block[f * CHANNELS + c] += j->samples[src + c];
    }
    j->read = (j->read + BLOCK) % CAPACITY;
    j->count -= BLOCK;
    return 1;
}

/**
 * The mixer clock (monotonic microseconds). Returns how many blocks are due at `now` and moves
 * `*deadline` to the next one: missed ticks are caught up, but at most MAX_CATCHUP at once; after a
 * longer stall the clock restarts from now instead of bursting.
 */
static unsigned blocks_due(uint64_t *deadline, uint64_t now) {
    if (now < *deadline) return 0;
    uint64_t due = 1 + (now - *deadline) / BLOCK_USEC;
    if (due > MAX_CATCHUP) {
        *deadline = now + BLOCK_USEC;
        return MAX_CATCHUP;
    }
    *deadline += due * BLOCK_USEC;
    return (unsigned)due;
}

// ---- Ownership: never capture Diddy itself (the call would echo back to the others). ----

typedef enum { PID_IN_TREE, PID_OUTSIDE, PID_UNKNOWN } PidPlace;
/** Where `pid` is relative to Diddy's process tree, as far as this PID namespace can tell. */
typedef PidPlace (*PidLookup)(long pid, void *context);
/** Whether process `pid` runs `binary` (basename): 1 yes, 0 no, -1 cannot tell. */
typedef int (*PidBinary)(long pid, const char *binary);

/** What the sound server says about a playback stream (any field may be NULL). */
typedef struct {
    const char *app_id;      // application.id
    const char *pid;         // application.process.id: as the client sees itself (its PID namespace)
    const char *sec_pid;     // pipewire.sec.pid: from the socket credentials (the server's namespace)
    const char *binary;      // application.process.binary
    const char *machine_id;  // application.process.machine_id
    const char *host;        // application.process.host
    const char *access;      // pipewire.client.access: "flatpak" when pipewire-pulse found a Flatpak peer
    const char *portal_app;  // pipewire.access.portal.app_id: the same, newer PipeWire
} Owner;

/** The same facts about Diddy, as seen by the helper (Diddy's own namespace). */
typedef struct {
    const char *binary, *machine_id, *host;
    /**
     * Whether credential PIDs (pipewire.sec.pid, from the server's namespace) can be looked up
     * here: 1 when the helper runs in the top PID namespace like the sound server, 0 when it runs
     * in a nested one (a sandboxed Diddy: those numbers mean other processes here), -1 unknown.
     */
    int credentials;
} Self;

static long parse_pid(const char *text) {
    if (!text || !*text) return 0;
    char *end;
    long pid = strtol(text, &end, 10);
    return *end || pid <= 0 ? 0 : pid;
}

/** Entries of an "NSpid:" value (after the colon): how many PID namespaces a process is in. */
static int nspid_levels(const char *value) {
    int levels = 0, in_number = 0;
    for (const char *c = value; *c && *c != '\n'; c++) {
        int digit = *c >= '0' && *c <= '9';
        if (digit && !in_number) levels++;
        in_number = digit;
    }
    return levels;
}

static int differs(const char *a, const char *b) { return a && *a && b && *b && strcmp(a, b) != 0; }

/**
 * Whether process `pid` is the sound server's pulse proxy: 1 yes, 0 no, -1 cannot tell. That is
 * pipewire-pulse, or a pipewire process running the pulse module (pipewire-pulse is often a link to
 * the pipewire binary, and /proc/<pid>/exe names the target).
 */
static int is_sound_server(long pid, PidBinary runs) {
    int pulse = runs(pid, "pipewire-pulse"), pipewire = runs(pid, "pipewire");
    if (pulse == 1 || pipewire == 1) return 1;
    return pulse < 0 || pipewire < 0 ? -1 : 0;
}

/**
 * pipewire-pulse checked the client's socket peer and found a Flatpak app (it copies these client
 * properties onto every stream of the client). Such a client reports PIDs of its own namespace.
 */
static int sandboxed_client(const Owner *o) {
    return (o->access && !strcmp(o->access, "flatpak")) || (o->portal_app && *o->portal_app);
}

/**
 * NULL when the stream may be captured, else why not. Fails closed for Diddy's own tree; a PID this
 * namespace cannot see (Flatpak or Snap apps report PIDs of their own namespace, and a sandboxed
 * Diddy sees none of the host's) no longer excludes a stream unless nothing else tells it apart.
 */
static const char *exclusion(const Owner *o, const Self *self, PidLookup where, PidBinary runs, void *context) {
    static const char *tree = "part of Diddy's process tree";
    if (o->app_id && !strncmp(o->app_id, "app.diddy.desktop", 17)) return "Diddy's own stream";
    long credential = parse_pid(o->sec_pid), reported = parse_pid(o->pid);
    if (credential && self->credentials == 1) {
        // The kernel's word, in this very namespace: it decides when it resolves. The PID a
        // sandboxed app reports for itself belongs to its own namespace and may collide with one
        // of Diddy's (it must not exclude a foreign app the credentials place elsewhere).
        PidPlace place = where(credential, context);
        if (place == PID_IN_TREE) return tree;
        if (place == PID_OUTSIDE) {
            // A direct client: its credentials decide (S11), whatever PID it reports for itself.
            int server = is_sound_server(credential, runs);
            if (server == 0) return NULL;
            // pipewire-pulse creates the streams of its pulse clients on its own connection, so the
            // credentials are the proxy's (R2). It does not publish the pulse client's socket
            // credentials (0.3.48 up to current versions), only whether that client is a Flatpak:
            // then the reported PID is from the app's own namespace and says nothing here.
            if (sandboxed_client(o)) return NULL;
            // Otherwise the reported PID is the real client (Chromium's audio process), in this
            // namespace like the proxy. It counts only when that process runs the binary the stream
            // names. Process data that cannot be read is its own case: only Diddy's binary name
            // excludes then. A credential process that cannot be read (-1) is handled the same way.
            if (reported && where(reported, context) == PID_IN_TREE && o->binary && *o->binary) {
                int match = runs(reported, o->binary);
                if (match == 1) return tree;
                if (match < 0 && self->binary && *self->binary && !strcmp(o->binary, self->binary))
                    return "process data unreadable, binary is Diddy's";
            }
            return NULL;
        }
    } else if (credential && self->credentials < 0) {
        // Namespace unknown: either PID in the tree excludes (fail closed).
        if (where(credential, context) == PID_IN_TREE) return tree;
    }
    if (reported) {
        PidPlace place = where(reported, context);
        if (place == PID_IN_TREE) return tree;
        if (place == PID_OUTSIDE) return NULL;
    }
    // Not visible here. A stream of another machine or container cannot be Diddy's.
    if (differs(o->machine_id, self->machine_id) || differs(o->host, self->host)) return NULL;
    if (!o->binary || !*o->binary || !self->binary || !*self->binary)
        return "owner unknown (no visible process, no binary name)";
    if (!strcmp(o->binary, self->binary)) return "process not visible here, binary is Diddy's";
    return NULL;
}

/** PidBinary over /proc: the basename of /proc/<pid>/exe, else the (15-char) comm name. */
static int proc_runs(long pid, const char *binary) {
    char path[64], target[4096];
    snprintf(path, sizeof(path), "/proc/%ld/exe", pid);
    ssize_t n = readlink(path, target, sizeof(target) - 1);
    if (n > 0) {
        target[n] = 0;
        // A replaced binary reads "<path> (deleted)".
        char *deleted = strstr(target, " (deleted)");
        if (deleted && !deleted[10]) *deleted = 0;
        const char *base = strrchr(target, '/');
        return !strcmp(base ? base + 1 : target, binary);
    }
    snprintf(path, sizeof(path), "/proc/%ld/comm", pid);
    FILE *file = fopen(path, "r");
    if (!file) return -1;
    char comm[64] = { 0 };
    int read = fgets(comm, sizeof(comm), file) != NULL;
    fclose(file);
    if (!read) return -1;
    comm[strcspn(comm, "\n")] = 0;
    return !strncmp(comm, binary, 15);
}

/** Walks /proc parents from `pid`. `context` points to the root PID (long) of Diddy's tree. */
static PidPlace proc_place(long pid, void *context) {
    long root = *(const long *)context;
    for (int depth = 0; depth < 128; depth++) {
        if (pid == root) return PID_IN_TREE;
        if (pid <= 1) return PID_OUTSIDE;
        char path[64], line[512];
        snprintf(path, sizeof(path), "/proc/%ld/status", pid);
        FILE *file = fopen(path, "r");
        if (!file) return PID_UNKNOWN;
        long parent = -1;
        while (fgets(line, sizeof(line), file))
            if (sscanf(line, "PPid: %ld", &parent) == 1) break;
        fclose(file);
        if (parent < 0 || parent == pid) return PID_UNKNOWN;
        if (!parent) return PID_OUTSIDE; // A process at the root of this PID namespace.
        pid = parent;
    }
    return PID_UNKNOWN;
}

#endif
