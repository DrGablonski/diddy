//! Windows application-audio capture for screen sharing (Electron shell).
//!
//! Records everything Windows plays except Diddy's own process tree, with the process loopback
//! client (Windows 10 version 2004, build 19041, and later). The call's voices play inside that
//! tree, so the others never hear themselves as an echo.
//!
//! Same protocol as the Linux helper (`native/system-audio.c`, `lib/systemAudio.cjs`):
//! - argument: the PID of Diddy's main process (its whole tree is excluded), or `--probe`
//! - stdout: interleaved stereo 32-bit float PCM at 48 kHz, in blocks of 480 frames (10 ms)
//! - stderr: one line per message, `READY` once capturing, `INFO`/`WARN` for the log,
//!   `ERROR <text>` for a fatal failure (the process then exits)
//!
//! `--probe` starts a capture that excludes the helper itself, records briefly, reports and exits
//! (used by the Windows CI). The helper ends when Diddy's main process ends or stdout closes.

#[cfg(windows)]
mod capture;

/// One line per call, written at once so lines never interleave; control characters are replaced.
pub fn report(level: &str, message: &str) {
    use std::io::Write;
    let clean: String = message.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let mut line = format!("{level} {clean}");
    if level == "READY" {
        line = "READY".to_string();
    }
    line.truncate(500);
    line.push('\n');
    let _ = std::io::stderr().write_all(line.as_bytes());
}

/// Samples in one output block: 480 stereo frames, 10 ms at 48 kHz (`BLOCK_BYTES` in systemAudio.cjs).
pub const BLOCK_SAMPLES: usize = 480 * 2;
/// At most 200 ms waits for the pipe; older audio is dropped rather than delayed.
const MAX_PENDING: usize = BLOCK_SAMPLES * 20;

/// Collects captured packets (any size) and hands out whole little-endian float blocks.
#[derive(Default)]
pub struct Framer {
    pending: std::collections::VecDeque<f32>,
}

impl Framer {
    pub fn push_f32(&mut self, samples: &[f32]) {
        self.pending.extend(samples.iter().map(|s| if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 }));
        self.bound();
    }
    pub fn push_i16(&mut self, samples: &[i16]) {
        self.pending.extend(samples.iter().map(|&s| s as f32 / 32768.0));
        self.bound();
    }
    pub fn push_silence(&mut self, samples: usize) {
        self.pending.extend(std::iter::repeat(0.0).take(samples));
        self.bound();
    }
    #[allow(dead_code)] // used by the Windows capture loop only
    pub fn clear(&mut self) {
        self.pending.clear();
    }
    fn bound(&mut self) {
        if self.pending.len() > MAX_PENDING {
            let drop = self.pending.len() - MAX_PENDING;
            // Keep block alignment of the remaining stereo frames.
            self.pending.drain(..drop + drop % 2);
        }
    }
    pub fn next_block(&mut self) -> Option<Vec<u8>> {
        if self.pending.len() < BLOCK_SAMPLES {
            return None;
        }
        Some(self.pending.drain(..BLOCK_SAMPLES).flat_map(f32::to_le_bytes).collect())
    }
}

/// Blocks waiting for the pipe (160 ms). When Diddy reads too slowly the oldest are dropped, so the
/// capture loop never waits on the pipe (the 20 ms WASAPI buffer would overrun meanwhile).
pub const QUEUE_BLOCKS: usize = 16;

/// Bounded hand-over from the capture loop to the stdout writer thread.
pub struct BlockQueue {
    state: std::sync::Mutex<QueueState>,
    ready: std::sync::Condvar,
    capacity: usize,
}

struct QueueState {
    blocks: std::collections::VecDeque<Vec<u8>>,
    /// The reader went away (write failed) or the capture ended.
    closed: bool,
    dropped: u64,
}

impl BlockQueue {
    pub fn new(capacity: usize) -> Self {
        BlockQueue {
            state: std::sync::Mutex::new(QueueState {
                blocks: std::collections::VecDeque::with_capacity(capacity),
                closed: false,
                dropped: 0,
            }),
            ready: std::sync::Condvar::new(),
            capacity: capacity.max(1),
        }
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, QueueState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
    /// Never blocks on the pipe. Returns false once the queue is closed (stdout gone: stop capturing).
    pub fn push(&self, block: Vec<u8>) -> bool {
        let mut state = self.lock();
        if state.closed {
            return false;
        }
        if state.blocks.len() >= self.capacity {
            state.blocks.pop_front();
            state.dropped += 1;
        }
        state.blocks.push_back(block);
        drop(state);
        self.ready.notify_one();
        true
    }
    /// Waits for the next block; None once closed.
    pub fn pop(&self) -> Option<Vec<u8>> {
        let mut state = self.lock();
        loop {
            if state.closed {
                return None;
            }
            if let Some(block) = state.blocks.pop_front() {
                return Some(block);
            }
            state = self.ready.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
    pub fn close(&self) {
        self.lock().closed = true;
        self.ready.notify_all();
    }
    pub fn is_closed(&self) -> bool {
        self.lock().closed
    }
    pub fn dropped(&self) -> u64 {
        self.lock().dropped
    }
}

/// Writes queued blocks to `out` (blocking is fine here) until the queue closes or a write fails;
/// a failed write (Diddy closed the pipe) closes the queue, which tells the capture loop to stop.
pub fn spawn_writer<W: std::io::Write + Send + 'static>(
    queue: std::sync::Arc<BlockQueue>,
    mut out: W,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        while let Some(block) = queue.pop() {
            if out.write_all(&block).and_then(|_| out.flush()).is_err() {
                break;
            }
        }
        queue.close();
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn a_full_queue_drops_the_oldest_blocks_and_never_blocks() {
        let queue = BlockQueue::new(3);
        for i in 0..10u8 {
            assert!(queue.push(vec![i]));
        }
        assert_eq!(queue.dropped(), 7);
        assert_eq!(queue.pop(), Some(vec![7]));
        assert_eq!(queue.pop(), Some(vec![8]));
        assert_eq!(queue.pop(), Some(vec![9]));
        queue.close();
        assert_eq!(queue.pop(), None);
        assert!(!queue.push(vec![1]));
    }

    struct Sink {
        written: Arc<Mutex<Vec<u8>>>,
        fail_after: usize,
    }
    impl std::io::Write for Sink {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            let mut written = self.written.lock().unwrap();
            if written.len() + data.len() > self.fail_after {
                return Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed"));
            }
            written.extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn the_writer_delivers_in_order_and_a_closed_pipe_stops_the_capture() {
        let written = Arc::new(Mutex::new(Vec::new()));
        let queue = Arc::new(BlockQueue::new(QUEUE_BLOCKS));
        let writer = spawn_writer(queue.clone(), Sink { written: written.clone(), fail_after: 4 });
        assert!(queue.push(vec![1, 2]));
        assert!(queue.push(vec![3, 4]));
        assert!(queue.push(vec![5, 6]));
        writer.join().unwrap();
        assert_eq!(*written.lock().unwrap(), vec![1, 2, 3, 4]);
        // what the capture loop sees: stop
        assert!(queue.is_closed());
        assert!(!queue.push(vec![7]));
    }

    #[test]
    fn closing_the_queue_ends_an_idle_writer() {
        let queue = Arc::new(BlockQueue::new(2));
        let writer = spawn_writer(queue.clone(), Sink { written: Arc::new(Mutex::new(Vec::new())), fail_after: usize::MAX });
        queue.close();
        writer.join().unwrap();
    }

    #[test]
    fn packets_of_any_size_become_whole_blocks() {
        let mut framer = Framer::default();
        framer.push_f32(&vec![0.5; 700]);
        assert!(framer.next_block().is_none());
        framer.push_f32(&vec![-0.25; 300]);
        let block = framer.next_block().unwrap();
        assert_eq!(block.len(), BLOCK_SAMPLES * 4);
        assert_eq!(f32::from_le_bytes(block[0..4].try_into().unwrap()), 0.5);
        assert_eq!(f32::from_le_bytes(block[699 * 4..700 * 4].try_into().unwrap()), 0.5);
        assert_eq!(f32::from_le_bytes(block[700 * 4..701 * 4].try_into().unwrap()), -0.25);
        assert!(framer.next_block().is_none());
    }

    #[test]
    fn int16_and_silence_convert_to_float() {
        let mut framer = Framer::default();
        framer.push_i16(&[i16::MIN, 16384]);
        framer.push_silence(BLOCK_SAMPLES - 2);
        let block = framer.next_block().unwrap();
        assert_eq!(f32::from_le_bytes(block[0..4].try_into().unwrap()), -1.0);
        assert_eq!(f32::from_le_bytes(block[4..8].try_into().unwrap()), 0.5);
        assert_eq!(f32::from_le_bytes(block[8..12].try_into().unwrap()), 0.0);
    }

    #[test]
    fn bad_samples_are_clamped_and_backlog_is_bounded() {
        let mut framer = Framer::default();
        framer.push_f32(&[f32::NAN, 3.0]);
        framer.push_silence(MAX_PENDING * 3 + 4);
        assert!(framer.pending.len() <= MAX_PENDING);
        assert_eq!(framer.pending.len() % 2, 0);
        let mut framer = Framer::default();
        framer.push_f32(&[f32::NAN, 3.0]);
        framer.push_silence(BLOCK_SAMPLES - 2);
        let block = framer.next_block().unwrap();
        assert_eq!(f32::from_le_bytes(block[0..4].try_into().unwrap()), 0.0);
        assert_eq!(f32::from_le_bytes(block[4..8].try_into().unwrap()), 1.0);
    }
}

#[cfg(windows)]
fn main() {
    std::process::exit(capture::run(std::env::args().skip(1).collect()));
}

#[cfg(not(windows))]
fn main() {
    report("ERROR", "this helper only runs on Windows");
    std::process::exit(2);
}
