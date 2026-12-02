//! System-audio capture for screen sharing (macOS only).
//!
//! WebKit's `getDisplayMedia()` cannot capture audio, so the sound is captured natively with a
//! Core Audio process tap (src/audio_tap.rs) and streamed to the page over a loopback WebSocket. The page turns the stream
//! into a `MediaStreamTrack` and hands it to Element Call
//! (see `cinny/src/app/plugins/call/screenShareAudio.ts`).
//!
//! Wire format (server -> page):
//!   1. one text frame: `{"type":"format","sampleRate":48000,"channels":2}`
//!   2. binary frames: interleaved little-endian f32 PCM
//!
//! Security: the socket only listens on 127.0.0.1, requires a random per-launch token (injected
//! into the app's own page, unreadable for other origins) and checks the `Origin` header.
//! A capture session lives exactly as long as its WebSocket connection.
//!
//! History: the audio used to come from a ScreenCaptureKit stream. A second ScreenCaptureKit client
//! of the same app breaks WebKit's screen-share picker: in the app process the NEXT picker choice
//! went to our client instead of WebKit; in a helper process, the helper's exit made the screen
//! sharing daemon (replayd) purge every picker of the bundle (`purgePickersForApplicationBundleID`).
//! Either way the second share hung for 60 s and blocked camera requests meanwhile. A process tap
//! does not involve replayd at all. The capture still runs in a short-lived helper process (this
//! same executable started with `--diddy-system-audio-helper`) so a crash in Core Audio code can
//! never take the app down.
//!
//! Helper wire format (helper stdout -> app): frames of `[kind: u8][len: u32 LE][payload]`,
//! kind 0 = capture running, 1 = error (UTF-8 text), 2 = interleaved f32 PCM. The helper stops
//! when its stdin is closed (the app ends the share or exits).
//!
//! A capture that ends on its own (helper died, device unplugged, output device switch that could
//! not be followed) sends `{"type":"error","message":...}` and closes the socket, so the page
//! stops the shared audio track or reopens the microphone.

use std::{
    fs::OpenOptions,
    io::{BufReader, ErrorKind, Read, Write},
    net::{TcpListener, TcpStream},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self, Receiver, SyncSender, TryRecvError},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

use tungstenite::{
    accept_hdr,
    handshake::server::{ErrorResponse, Request, Response},
    http, Error as WsError, Message, WebSocket,
};

const SAMPLE_RATE: i32 = 48_000;
const CHANNELS: i32 = 2;
pub const HELPER_FLAG: &str = "--diddy-system-audio-helper";
const FRAME_STARTED: u8 = 0;
const FRAME_ERROR: u8 = 1;
const FRAME_PCM: u8 = 2;
/// Upper bound for one frame; a 10 ms stereo f32 chunk at 48 kHz is 3840 bytes.
const MAX_FRAME: usize = 1 << 20;

pub struct AudioBridge {
    pub port: u16,
    pub token: String,
}

impl AudioBridge {
    /// Script injected into the main frame before any page script runs.
    pub fn init_script(&self) -> String {
        format!(
            "Object.defineProperty(window,'__CINNY_SYS_AUDIO__',{{value:Object.freeze({{port:{},token:'{}'}})}});",
            self.port, self.token
        )
    }
}

pub fn log(msg: &str) {
    eprintln!("[system-audio] {msg}");
    if let Some(home) = std::env::var_os("HOME") {
        let dir = std::path::Path::new(&home).join("Library/Logs/Diddy");
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("system-audio.log"))
        {
            let _ = writeln!(f, "{msg}");
        }
    }
}

fn random_token() -> std::io::Result<String> {
    let mut bytes = [0u8; 24];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Start the loopback server. `allowed_origins` are the page origins that may connect.
pub fn spawn(allowed_origins: Vec<String>) -> std::io::Result<AudioBridge> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let token = random_token()?;
    let busy = Arc::new(Busy::default());

    let server_token = token.clone();
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let token = server_token.clone();
            let origins = allowed_origins.clone();
            let busy = busy.clone();
            thread::spawn(move || {
                if let Err(e) = serve(stream, &token, &origins, &busy) {
                    log(&format!("session ended with error: {e}"));
                }
            });
        }
    });

    log(&format!("bridge listening on 127.0.0.1:{port}"));
    Ok(AudioBridge { port, token })
}

/// Running sessions per kind: one screen-share audio, and two microphones (a live device switch
/// opens the new microphone before the old one is closed).
#[derive(Default)]
struct Busy {
    screen: AtomicUsize,
    mic: AtomicUsize,
}

const MAX_SCREEN_SESSIONS: usize = 1;
const MAX_MIC_SESSIONS: usize = 2;

struct BusyGuard<'a>(&'a AtomicUsize);
impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn claim(counter: &AtomicUsize, max: usize) -> Option<BusyGuard<'_>> {
    let previous = counter.fetch_add(1, Ordering::SeqCst);
    if previous >= max {
        counter.fetch_sub(1, Ordering::SeqCst);
        return None;
    }
    Some(BusyGuard(counter))
}

/// How long a new session waits for a slot that a closing session is about to free (the page
/// stops a share and starts the next one before the old socket's close has been noticed).
const CLAIM_WAIT: Duration = Duration::from_millis(750);

#[cfg(test)]
fn claim_within(counter: &AtomicUsize, max: usize, wait: Duration) -> Option<BusyGuard<'_>> {
    claim_until(counter, max, Instant::now() + wait, &mut || false)
}

/// Waits for a slot until `deadline`, or until `aborted()` says the page gave up (closed socket).
fn claim_until<'a>(
    counter: &'a AtomicUsize,
    max: usize,
    deadline: Instant,
    aborted: &mut dyn FnMut() -> bool,
) -> Option<BusyGuard<'a>> {
    loop {
        if let Some(guard) = claim(counter, max) {
            return Some(guard);
        }
        if Instant::now() >= deadline || aborted() {
            return None;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

/// True once the page closed the socket (or it broke). Uses the socket's short read timeout.
fn page_gone(ws: &mut WebSocket<TcpStream>) -> bool {
    match ws.read() {
        Ok(Message::Close(_)) => true,
        Ok(_) => false,
        Err(WsError::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => false,
        Err(_) => true,
    }
}

#[derive(Debug, PartialEq)]
enum SessionKind {
    /// system audio of other apps (screen sharing)
    Screen,
    /// the microphone `device` (Core Audio name; None = default input)
    Mic { device: Option<String> },
    /// the list of microphone names, then the connection closes
    Devices,
}

#[derive(Debug, PartialEq)]
struct SessionRequest {
    kind: SessionKind,
    /// sample rate the page plays at
    rate: f64,
    /// How long the page still waits for this attempt (its own setup deadline, `budget=` in ms).
    /// Claiming a slot and starting the helper share it, so neither outlasts the page.
    budget: Duration,
}

/// The longest a session may take to start (claim plus helper start), also without a page budget.
const START_BUDGET: Duration = Duration::from_secs(10);

fn percent_decode(value: &str) -> String {
    let hex = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' {
            if let (Some(hi), Some(lo)) = (bytes.get(i + 1).copied().and_then(hex), bytes.get(i + 2).copied().and_then(hex)) {
                out.push(hi << 4 | lo);
                i += 3;
                continue;
            }
        }
        out.push(if b == b'+' { b' ' } else { b });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Reads `mode`, `device` and `rate` from the WebSocket query (the token is checked separately).
fn parse_request(query: &str) -> SessionRequest {
    let mut mode = "screen";
    let mut device = None;
    let mut rate = SAMPLE_RATE as f64;
    let mut budget = START_BUDGET;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        match key {
            "mode" if value == "mic" => mode = "mic",
            "mode" if value == "devices" => mode = "devices",
            "device" => device = Some(percent_decode(value)).filter(|d| !d.is_empty() && d.len() <= 256),
            "rate" => {
                if let Ok(r) = value.parse::<f64>() {
                    if (8_000.0..=192_000.0).contains(&r) {
                        rate = r;
                    }
                }
            }
            "budget" => {
                if let Ok(ms) = value.parse::<u64>() {
                    budget = Duration::from_millis(ms).min(START_BUDGET);
                }
            }
            _ => {}
        }
    }
    let kind = match mode {
        "mic" => SessionKind::Mic { device },
        "devices" => SessionKind::Devices,
        _ => SessionKind::Screen,
    };
    SessionRequest { kind, rate, budget }
}

/// One running capture of either kind.
enum Capture {
    Screen(Helper),
    Mic(crate::audio_tap::MicCapture),
}

impl Capture {
    fn stop(self) {
        match self {
            Capture::Screen(helper) => helper.stop(),
            Capture::Mic(mic) => mic.stop(),
        }
    }

    /// Why the capture ended on its own, if it did.
    fn end_reason(&self) -> Option<String> {
        match self {
            Capture::Screen(helper) => helper.end.reason(),
            Capture::Mic(mic) => mic.end_reason(),
        }
    }
}

/// What the capture delivered since the last look, and whether its sender is gone (the helper's
/// reader thread ends with the helper process).
fn take_ready(rx: &Receiver<Vec<u8>>) -> (Vec<Vec<u8>>, bool) {
    let mut ready = Vec::new();
    loop {
        match rx.try_recv() {
            Ok(buf) => ready.push(buf),
            Err(TryRecvError::Empty) => return (ready, false),
            Err(TryRecvError::Disconnected) => return (ready, true),
        }
    }
}

fn error_message(message: &str) -> String {
    serde_json::json!({ "type": "error", "message": message }).to_string()
}

fn serve(stream: TcpStream, token: &str, origins: &[String], busy: &Busy) -> Result<(), String> {
    let expected = format!("token={token}");
    let mut query = String::new();
    let callback = |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
        let origin_ok = req
            .headers()
            .get("Origin")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|o| origins.iter().any(|a| a == o));
        let token_ok = req
            .uri()
            .query()
            .is_some_and(|q| q.split('&').any(|kv| kv == expected));
        if origin_ok && token_ok {
            query = req.uri().query().unwrap_or_default().to_string();
            Ok(resp)
        } else {
            Err(http::Response::builder()
                .status(403)
                .body(None)
                .expect("static response"))
        }
    };

    let mut ws = accept_hdr(stream, callback).map_err(|e| format!("handshake: {e}"))?;
    let request = parse_request(&query);

    if request.kind == SessionKind::Devices {
        let names = crate::audio_tap::input_device_names();
        let msg = serde_json::json!({ "type": "devices", "inputs": names }).to_string();
        let _ = ws.send(Message::text(msg));
        let _ = ws.close(None);
        return Ok(());
    }

    let tcp = ws.get_mut();
    let _ = tcp.set_nodelay(true);
    let _ = tcp.set_read_timeout(Some(Duration::from_millis(5)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(2)));

    // One deadline for the whole start (the page's remaining setup time): waiting for a slot
    // and starting the helper. A page that gives up closes the socket, which aborts both at once
    // and frees the slot for its next attempt.
    let deadline = Instant::now() + request.budget;
    let claim_deadline = deadline.min(Instant::now() + CLAIM_WAIT);
    let guard = match request.kind {
        SessionKind::Screen => {
            claim_until(&busy.screen, MAX_SCREEN_SESSIONS, claim_deadline, &mut || page_gone(&mut ws))
        }
        SessionKind::Mic { .. } => {
            claim_until(&busy.mic, MAX_MIC_SESSIONS, claim_deadline, &mut || page_gone(&mut ws))
        }
        SessionKind::Devices => None,
    };
    let Some(guard) = guard else {
        let _ = ws.send(Message::text(r#"{"type":"error","message":"busy"}"#));
        let _ = ws.close(None);
        return Ok(());
    };

    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(64);
    // Screen audio arrives at 48 kHz from the helper; the microphone at the device rate.
    let started = match &request.kind {
        SessionKind::Devices => return Ok(()),
        SessionKind::Screen => spawn_helper(tx, deadline, &mut || page_gone(&mut ws))
            .map(|h| (Capture::Screen(h), SAMPLE_RATE as f64)),
        SessionKind::Mic { device } => crate::audio_tap::MicCapture::start(tx, device.as_deref()).map(|m| {
            log(&format!("microphone started device={} rate={}", m.name, m.sample_rate));
            let rate = m.sample_rate;
            (Capture::Mic(m), rate)
        }),
    };
    let (capture, source_rate) = match started {
        Ok(c) => c,
        Err(e) => {
            log(&format!("capture failed to start: {e}"));
            let _ = ws.send(Message::text(error_message(&e)));
            let _ = ws.close(None);
            return Ok(());
        }
    };
    log("capture started");
    let mut resampler = crate::audio_tap::Resampler::new(source_rate, request.rate);

    if let Err(e) = ws.send(Message::text(format!(
        r#"{{"type":"format","sampleRate":{},"channels":{CHANNELS}}}"#,
        request.rate
    ))) {
        // Don't leave the native capture running when the page is already gone.
        return finish(capture, guard, Err(e.to_string()));
    }

    let result = loop {
        // Reading doubles as pacing (5 ms timeout) and notices when the page goes away.
        match ws.read() {
            Ok(Message::Close(_)) => break Ok(()),
            Ok(_) => {}
            Err(WsError::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(WsError::ConnectionClosed | WsError::AlreadyClosed) => break Ok(()),
            Err(e) => break Err(e.to_string()),
        }
        let (ready, disconnected) = take_ready(&rx);
        for buf in ready {
            let buf = resampler.process(&buf);
            if buf.is_empty() {
                continue;
            }
            if let Err(e) = ws.send(Message::binary(buf)) {
                match e {
                    WsError::Io(ref io)
                        if matches!(io.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                    other => return finish(capture, guard, Err(other.to_string())),
                }
            }
        }
        // The capture ended by itself: tell the page, which then stops the track or reopens it.
        let ended = capture
            .end_reason()
            .or_else(|| disconnected.then(|| "capture ended".to_string()));
        if let Some(reason) = ended {
            log(&format!("capture ended: {reason}"));
            let _ = ws.send(Message::text(error_message(&reason)));
            break Ok(());
        }
    };
    let _ = ws.close(None);
    finish(capture, guard, result)
}

fn finish(capture: Capture, guard: BusyGuard<'_>, result: Result<(), String>) -> Result<(), String> {
    // Free the slot before stopping: a helper may take up to 1.5 s to exit, and a share started in
    // that window must not be refused as "busy". Overlapping helpers do not fight: each makes its
    // own tap (random UUID) and an aggregate with a UID unique per helper process and rebuild.
    drop(guard);
    capture.stop();
    log("capture stopped");
    result
}

/// The running helper process of one share.
struct Helper {
    child: Child,
    stdin: Option<ChildStdin>,
    /// set by the reader thread when the helper reports an error or exits
    end: crate::audio_tap::EndSignal,
}

impl Helper {
    /// Closing stdin asks the helper to stop its stream and exit; kill it if it does not.
    fn stop(mut self) {
        drop(self.stdin.take());
        let deadline = Instant::now() + Duration::from_millis(1500);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
                _ => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        log("helper killed after stop timeout");
    }
}

fn read_frame(reader: &mut impl Read) -> std::io::Result<(u8, Vec<u8>)> {
    let mut head = [0u8; 5];
    reader.read_exact(&mut head)?;
    let len = u32::from_le_bytes([head[1], head[2], head[3], head[4]]) as usize;
    if len > MAX_FRAME {
        return Err(std::io::Error::new(ErrorKind::InvalidData, "frame too large"));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok((head[0], payload))
}

fn write_frame(writer: &mut impl Write, kind: u8, payload: &[u8]) -> std::io::Result<()> {
    let len = u32::try_from(payload.len()).map_err(|_| std::io::Error::new(ErrorKind::InvalidInput, "frame too large"))?;
    let mut head = [0u8; 5];
    head[0] = kind;
    head[1..].copy_from_slice(&len.to_le_bytes());
    writer.write_all(&head)?;
    writer.write_all(payload)?;
    writer.flush()
}

/// Waits for the helper's first answer until `deadline`; `aborted()` (the page closed the socket)
/// ends the wait at once, so a canceled share does not hold the slot for the next one.
fn wait_started(
    ready: &mpsc::Receiver<Result<(), String>>,
    deadline: Instant,
    aborted: &mut dyn FnMut() -> bool,
) -> Result<(), String> {
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err("helper did not start in time".into());
        }
        match ready.recv_timeout((deadline - now).min(Duration::from_millis(20))) {
            Ok(result) => return result,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err("helper ended before the capture started".into())
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if aborted() {
            return Err(START_CANCELED.into());
        }
    }
}

const START_CANCELED: &str = "share audio canceled while starting";

/// Starts the helper and waits until its capture runs (or failed). PCM goes into `tx`.
fn spawn_helper(
    tx: SyncSender<Vec<u8>>,
    deadline: Instant,
    aborted: &mut dyn FnMut() -> bool,
) -> Result<Helper, String> {
    let exe = std::env::current_exe().map_err(|e| format!("helper path: {e}"))?;
    let mut child = Command::new(exe)
        .arg(HELPER_FLAG)
        .arg(std::process::id().to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("helper start: {e}"))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or("helper output missing")?;
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);
    let end = crate::audio_tap::EndSignal::default();
    let reader_end = end.clone();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut ready = Some(ready_tx);
        loop {
            match read_frame(&mut reader) {
                Ok((FRAME_STARTED, _)) => {
                    if let Some(r) = ready.take() {
                        let _ = r.send(Ok(()));
                    }
                }
                Ok((FRAME_ERROR, text)) => {
                    let message = String::from_utf8_lossy(&text).into_owned();
                    match ready.take() {
                        Some(r) => {
                            let _ = r.send(Err(message));
                        }
                        None => {
                            log(&format!("helper error: {message}"));
                            reader_end.set(&message);
                        }
                    }
                }
                Ok((FRAME_PCM, pcm)) => {
                    // Never block the reader: if the page can't keep up, drop the chunk.
                    let _ = tx.try_send(pcm);
                }
                Ok(_) => {}
                Err(_) => {
                    match ready.take() {
                        Some(r) => {
                            let _ = r.send(Err("helper ended before the capture started".into()));
                        }
                        // set before `tx` is dropped, so the session sees the reason first
                        None => {
                            reader_end.set("system audio helper ended");
                        }
                    }
                    return;
                }
            }
        }
    });
    let mut helper = Helper { child, stdin, end };
    match wait_started(&ready_rx, deadline, aborted) {
        Ok(()) => Ok(helper),
        Err(e) => {
            helper.stdin.take();
            let _ = helper.child.kill();
            let _ = helper.child.wait();
            Err(e)
        }
    }
}

/// Entry point of the helper process. Returns the exit code when `args` ask for the helper.
pub fn helper_main(args: &[String]) -> Option<i32> {
    if args.get(1).map(String::as_str) != Some(HELPER_FLAG) {
        return None;
    }
    let app_pid = args.get(2).and_then(|p| p.parse::<i32>().ok())?;
    let mut out = std::io::stdout().lock();
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(64);
    let mut capture = match crate::audio_tap::TapCapture::start(tx.clone(), app_pid) {
        Ok(c) => c,
        Err(e) => {
            log(&format!("tap failed: {e}"));
            let _ = write_frame(&mut out, FRAME_ERROR, e.as_bytes());
            return Some(1);
        }
    };
    // the page plays 48 kHz; the tap delivers the output device's rate (often 44.1 kHz)
    let mut resampler = crate::audio_tap::Resampler::new(capture.sample_rate, SAMPLE_RATE as f64);
    if write_frame(&mut out, FRAME_STARTED, &[]).is_err() {
        capture.stop();
        return Some(1);
    }
    // stdin closes when the app ends the share, exits or crashes
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = stop.clone();
    thread::spawn(move || {
        let mut sink = [0u8; 64];
        let mut input = std::io::stdin();
        while matches!(input.read(&mut sink), Ok(n) if n > 0) {}
        stop_flag.store(true, Ordering::SeqCst);
    });
    // Core Audio sends bursts of notifications (AirPods connecting: new default, rate, format),
    // so act once things have settled.
    let mut processes_settle = Settle::new(Duration::from_millis(200));
    let mut output_settle = Settle::new(Duration::from_millis(400));
    while !stop.load(Ordering::SeqCst) {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(pcm) => {
                let pcm = resampler.process(&pcm);
                if !pcm.is_empty() && write_frame(&mut out, FRAME_PCM, &pcm).is_err() {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        let now = Instant::now();
        let changes = capture.take_changes();
        if changes.processes {
            processes_settle.note(now);
        }
        if changes.output {
            output_settle.note(now);
        }
        let mut rebuild = None;
        if output_settle.due(now) && capture.output_moved() {
            rebuild = Some("output device changed".to_string());
        } else if processes_settle.due(now) {
            // a WebKit process of ours started audio or came back with a new pid
            if let Err(e) = capture.update_exclusions(app_pid) {
                rebuild = Some(format!("excluded processes not updated live ({e})"));
            }
        }
        if let Some(why) = rebuild {
            log(&format!("rebuilding the tap: {why}"));
            capture = match rebuild_tap(capture, &tx, app_pid) {
                Ok(c) => c,
                Err(e) => {
                    log(&e);
                    let _ = write_frame(&mut out, FRAME_ERROR, e.as_bytes());
                    return Some(1);
                }
            };
            resampler = crate::audio_tap::Resampler::new(capture.sample_rate, SAMPLE_RATE as f64);
            // The new tap's snapshot covers what was pending. Its own flags (listeners plus the
            // re-check after registering them) are changes after that snapshot: they stay and are
            // taken on the next turn.
            processes_settle.clear();
            output_settle.clear();
        }
    }
    capture.stop();
    Some(0)
}

/// Replaces tap and aggregate (new output device, rate, or processes the live tap could not take).
/// A device that is just connecting may not be ready yet, so a few attempts are made.
fn rebuild_tap(
    old: crate::audio_tap::TapCapture,
    tx: &SyncSender<Vec<u8>>,
    app_pid: i32,
) -> Result<crate::audio_tap::TapCapture, String> {
    old.stop();
    let mut last = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(300));
        }
        match crate::audio_tap::TapCapture::start(tx.clone(), app_pid) {
            Ok(capture) => {
                log(&format!("tap rebuilt rate={}", capture.sample_rate));
                return Ok(capture);
            }
            Err(e) => last = e,
        }
    }
    Err(format!("system audio stopped after an audio device change: {last}"))
}

/// Fires once `delay` has passed since the last noted change.
struct Settle {
    delay: Duration,
    since: Option<Instant>,
}

impl Settle {
    fn new(delay: Duration) -> Self {
        Settle { delay, since: None }
    }

    fn note(&mut self, now: Instant) {
        self.since = Some(now);
    }

    fn clear(&mut self) {
        self.since = None;
    }

    /// True once per settled burst.
    fn due(&mut self, now: Instant) -> bool {
        match self.since {
            Some(t) if now.duration_since(t) >= self.delay => {
                self.since = None;
                true
            }
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helper_frames_round_trip_and_reject_oversized_lengths() {
        let mut buf = Vec::new();
        write_frame(&mut buf, FRAME_STARTED, &[]).unwrap();
        write_frame(&mut buf, FRAME_PCM, &[1, 2, 3, 4]).unwrap();
        write_frame(&mut buf, FRAME_ERROR, b"denied").unwrap();
        let mut reader = std::io::Cursor::new(buf);
        assert_eq!(read_frame(&mut reader).unwrap(), (FRAME_STARTED, vec![]));
        assert_eq!(read_frame(&mut reader).unwrap(), (FRAME_PCM, vec![1, 2, 3, 4]));
        assert_eq!(read_frame(&mut reader).unwrap(), (FRAME_ERROR, b"denied".to_vec()));
        assert!(read_frame(&mut reader).is_err());

        let mut huge = vec![FRAME_PCM];
        huge.extend_from_slice(&u32::MAX.to_le_bytes());
        assert!(read_frame(&mut std::io::Cursor::new(huge)).is_err());
    }

    #[test]
    fn bridge_requests_choose_mode_device_and_rate_safely() {
        assert_eq!(
            parse_request("token=x"),
            SessionRequest { kind: SessionKind::Screen, rate: 48_000.0, budget: START_BUDGET }
        );
        assert_eq!(
            parse_request("token=x&mode=mic&device=EarPods%20(USB)&rate=44100"),
            SessionRequest { kind: SessionKind::Mic { device: Some("EarPods (USB)".into()) }, rate: 44_100.0, budget: START_BUDGET }
        );
        assert_eq!(parse_request("token=x&mode=devices").kind, SessionKind::Devices);
        // absurd rates and empty names fall back to the defaults
        assert_eq!(
            parse_request("mode=mic&device=&rate=5"),
            SessionRequest { kind: SessionKind::Mic { device: None }, rate: 48_000.0, budget: START_BUDGET }
        );
        // the page's remaining setup time bounds the start, never beyond START_BUDGET
        assert_eq!(parse_request("budget=4200").budget, Duration::from_millis(4200));
        assert_eq!(parse_request("budget=999999").budget, START_BUDGET);
        assert_eq!(parse_request("budget=-1").budget, START_BUDGET);
        // broken escapes never panic
        assert_eq!(percent_decode("a%2"), "a%2");
        assert_eq!(percent_decode("%zz%41"), "%zzA");
        assert_eq!(percent_decode("Mic%C3%A9"), "Micé");
    }

    #[test]
    fn session_limits_are_per_kind_and_released() {
        let busy = Busy::default();
        let screen = claim(&busy.screen, MAX_SCREEN_SESSIONS);
        assert!(screen.is_some());
        assert!(claim(&busy.screen, MAX_SCREEN_SESSIONS).is_none());
        let a = claim(&busy.mic, MAX_MIC_SESSIONS);
        let b = claim(&busy.mic, MAX_MIC_SESSIONS);
        assert!(a.is_some() && b.is_some());
        assert!(claim(&busy.mic, MAX_MIC_SESSIONS).is_none());
        drop(a);
        assert!(claim(&busy.mic, MAX_MIC_SESSIONS).is_some());
        drop(screen);
        assert!(claim(&busy.screen, MAX_SCREEN_SESSIONS).is_some());
    }

    #[test]
    fn only_the_helper_flag_starts_the_helper() {
        let normal: Vec<String> = vec!["diddy".into()];
        assert_eq!(helper_main(&normal), None);
        let other: Vec<String> = vec!["diddy".into(), "--connection-id".into(), "x".into()];
        assert_eq!(helper_main(&other), None);
        // the flag without a valid app pid does not start a capture either
        let bad: Vec<String> = vec!["diddy".into(), HELPER_FLAG.into(), "nope".into()];
        assert_eq!(helper_main(&bad), None);
    }

    #[test]
    fn a_capture_whose_sender_is_gone_is_noticed_after_its_last_chunks() {
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(4);
        assert_eq!(take_ready(&rx), (vec![], false));
        tx.send(vec![1]).unwrap();
        tx.send(vec![2]).unwrap();
        assert_eq!(take_ready(&rx), (vec![vec![1], vec![2]], false));
        // the helper died: its reader thread drops the sender
        tx.send(vec![3]).unwrap();
        drop(tx);
        assert_eq!(take_ready(&rx), (vec![vec![3]], true));
        assert_eq!(take_ready(&rx), (vec![], true));
    }

    #[test]
    fn end_messages_are_valid_json_for_the_page() {
        let msg: serde_json::Value = serde_json::from_str(&error_message("helper \"x\" ended")).unwrap();
        assert_eq!(msg["type"], "error");
        assert_eq!(msg["message"], "helper \"x\" ended");
    }

    #[test]
    fn a_new_session_waits_briefly_for_a_slot_that_is_being_freed() {
        let busy = Busy::default();
        let held = claim(&busy.screen, MAX_SCREEN_SESSIONS).unwrap();
        // nobody frees it: "busy" after the wait
        let start = Instant::now();
        assert!(claim_within(&busy.screen, MAX_SCREEN_SESSIONS, Duration::from_millis(60)).is_none());
        assert!(start.elapsed() >= Duration::from_millis(60));
        thread::scope(|scope| {
            scope.spawn(move || {
                thread::sleep(Duration::from_millis(50));
                drop(held);
            });
            assert!(claim_within(&busy.screen, MAX_SCREEN_SESSIONS, Duration::from_secs(2)).is_some());
        });
    }

    #[test]
    fn a_closed_socket_aborts_a_helper_start_and_a_slot_wait_at_once() {
        let (_tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);
        let start = Instant::now();
        let mut polls = 0;
        let result = wait_started(&rx, start + Duration::from_secs(10), &mut || {
            polls += 1;
            polls >= 3
        });
        assert_eq!(result, Err(START_CANCELED.to_string()));
        assert!(start.elapsed() < Duration::from_secs(1));
        let busy = Busy::default();
        let _held = claim(&busy.screen, MAX_SCREEN_SESSIONS).unwrap();
        let start = Instant::now();
        assert!(claim_until(&busy.screen, MAX_SCREEN_SESSIONS, start + Duration::from_secs(10), &mut || true).is_none());
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_helper_start_ends_at_the_shared_deadline_or_with_its_answer() {
        let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);
        let start = Instant::now();
        assert_eq!(
            wait_started(&rx, start + Duration::from_millis(60), &mut || false),
            Err("helper did not start in time".to_string())
        );
        assert!(start.elapsed() >= Duration::from_millis(60));
        tx.send(Err("tap failed".into())).unwrap();
        assert_eq!(wait_started(&rx, start + Duration::from_secs(10), &mut || false), Err("tap failed".to_string()));
        tx.send(Ok(())).unwrap();
        assert_eq!(wait_started(&rx, start + Duration::from_secs(10), &mut || false), Ok(()));
        drop(tx);
        assert!(wait_started(&rx, start + Duration::from_secs(10), &mut || false).is_err());
    }

    #[test]
    fn settle_fires_once_after_the_last_change_of_a_burst() {
        let t0 = Instant::now();
        let ms = Duration::from_millis;
        let mut settle = Settle::new(ms(400));
        assert!(!settle.due(t0 + ms(1000)));
        settle.note(t0);
        settle.note(t0 + ms(300));
        assert!(!settle.due(t0 + ms(500)));
        assert!(settle.due(t0 + ms(700)));
        assert!(!settle.due(t0 + ms(800)));
        settle.note(t0 + ms(900));
        settle.clear();
        assert!(!settle.due(t0 + ms(2000)));
    }
}
