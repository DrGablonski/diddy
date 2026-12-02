//! System audio via a Core Audio process tap (macOS 14.2+).
//!
//! Replaces the former ScreenCaptureKit audio stream: a second ScreenCaptureKit client of the same
//! app broke WebKit's screen-share picker (see system_audio.rs). A process tap talks only to
//! coreaudiod, never to the screen sharing daemon.
//!
//! Setup: a private global stereo tap that excludes Diddy and its WebKit helper processes (so the
//! call participants never hear themselves), a private aggregate device that contains the tap, and
//! an IOProc on that device that hands the interleaved f32 frames to a channel. Permission: the
//! "System Audio Recording" privacy setting (NSAudioCaptureUsageDescription in Info.plist).
//!
//! Both captures watch Core Audio with property listeners: the tap notices new processes of ours
//! (they get excluded live) and output device changes (the helper rebuilds tap and aggregate), the
//! microphone ends its session when its device disappears, the default input moves or the rate
//! changes, so the page reopens it.

use std::{
    collections::BTreeMap,
    ffi::c_void,
    ptr,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
        mpsc::SyncSender,
        Arc, Mutex, Once, PoisonError,
    },
};

use objc2::{
    msg_send, sel, Message,
    rc::{Allocated, Retained},
    runtime::{AnyClass, AnyObject, Sel},
};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSString};

type AudioObjectID = u32;
type OSStatus = i32;
type AudioDeviceIOProcID = *mut c_void;

#[repr(C)]
struct AudioObjectPropertyAddress {
    selector: u32,
    scope: u32,
    element: u32,
}

#[repr(C)]
struct AudioBuffer {
    number_channels: u32,
    data_byte_size: u32,
    data: *mut c_void,
}

#[repr(C)]
struct AudioBufferList {
    number_buffers: u32,
    buffers: [AudioBuffer; 1],
}

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct AudioStreamBasicDescription {
    sample_rate: f64,
    format_id: u32,
    format_flags: u32,
    bytes_per_packet: u32,
    frames_per_packet: u32,
    bytes_per_frame: u32,
    channels_per_frame: u32,
    bits_per_channel: u32,
    reserved: u32,
}

type AudioDeviceIOProc = extern "C" fn(
    device: AudioObjectID,
    now: *const c_void,
    input: *const AudioBufferList,
    input_time: *const c_void,
    output: *mut AudioBufferList,
    output_time: *const c_void,
    client: *mut c_void,
) -> OSStatus;

type AudioObjectPropertyListenerProc = extern "C" fn(
    object: AudioObjectID,
    count: u32,
    addresses: *const AudioObjectPropertyAddress,
    client: *mut c_void,
) -> OSStatus;

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn AudioObjectGetPropertyDataSize(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
    ) -> OSStatus;
    fn AudioObjectGetPropertyData(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
        data: *mut c_void,
    ) -> OSStatus;
    fn AudioObjectSetPropertyData(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: u32,
        data: *const c_void,
    ) -> OSStatus;
    fn AudioObjectAddPropertyListener(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        listener: AudioObjectPropertyListenerProc,
        client: *mut c_void,
    ) -> OSStatus;
    fn AudioObjectRemovePropertyListener(
        id: AudioObjectID,
        address: *const AudioObjectPropertyAddress,
        listener: AudioObjectPropertyListenerProc,
        client: *mut c_void,
    ) -> OSStatus;
    fn AudioHardwareCreateProcessTap(description: *mut AnyObject, tap: *mut AudioObjectID) -> OSStatus;
    fn AudioHardwareDestroyProcessTap(tap: AudioObjectID) -> OSStatus;
    fn AudioHardwareCreateAggregateDevice(description: *const c_void, device: *mut AudioObjectID) -> OSStatus;
    fn AudioHardwareDestroyAggregateDevice(device: AudioObjectID) -> OSStatus;
    fn AudioDeviceCreateIOProcID(
        device: AudioObjectID,
        proc_: AudioDeviceIOProc,
        client: *mut c_void,
        id: *mut AudioDeviceIOProcID,
    ) -> OSStatus;
    fn AudioDeviceDestroyIOProcID(device: AudioObjectID, id: AudioDeviceIOProcID) -> OSStatus;
    fn AudioDeviceStart(device: AudioObjectID, id: AudioDeviceIOProcID) -> OSStatus;
    fn AudioDeviceStop(device: AudioObjectID, id: AudioDeviceIOProcID) -> OSStatus;
}

extern "C" {
    /// Which app is responsible for `pid` (WebKit's helper processes are attributed to the app).
    fn responsibility_get_pid_responsible_for_pid(pid: i32) -> i32;
}

const fn fourcc(code: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*code)
}

const SYSTEM_OBJECT: AudioObjectID = 1;
const SCOPE_GLOBAL: u32 = fourcc(b"glob");
const ELEMENT_MAIN: u32 = 0;
const PROCESS_OBJECT_LIST: u32 = fourcc(b"prs#");
const PROCESS_PID: u32 = fourcc(b"ppid");
const DEFAULT_OUTPUT_DEVICE: u32 = fourcc(b"dOut");
const DEVICE_UID: u32 = fourcc(b"uid ");
const TAP_FORMAT: u32 = fourcc(b"tfmt");
const HARDWARE_DEVICES: u32 = fourcc(b"dev#");
const DEFAULT_INPUT_DEVICE: u32 = fourcc(b"dIn ");
const OBJECT_NAME: u32 = fourcc(b"lnam");
const DEVICE_STREAMS: u32 = fourcc(b"stm#");
const DEVICE_STREAM_FORMAT: u32 = fourcc(b"sfmt");
const SCOPE_INPUT: u32 = fourcc(b"inpt");
const DEVICE_IS_ALIVE: u32 = fourcc(b"livn");
const NOMINAL_SAMPLE_RATE: u32 = fourcc(b"nsrt");
const TAP_DESCRIPTION: u32 = fourcc(b"tdsc");
const HARDWARE_RUN_LOOP: u32 = fourcc(b"rnlp");
const FORMAT_FLAG_IS_FLOAT: u32 = 1;
const FORMAT_FLAG_NON_INTERLEAVED: u32 = 1 << 5;

fn address(selector: u32) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress { selector, scope: SCOPE_GLOBAL, element: ELEMENT_MAIN }
}

fn check(status: OSStatus, what: &str) -> Result<(), String> {
    if status == 0 {
        Ok(())
    } else {
        Err(format!("{what} failed ({status})"))
    }
}

fn get_pod<T: Copy + Default>(id: AudioObjectID, selector: u32, what: &str) -> Result<T, String> {
    let mut value = T::default();
    let mut size = std::mem::size_of::<T>() as u32;
    let status = unsafe {
        AudioObjectGetPropertyData(id, &address(selector), 0, ptr::null(), &mut size, &mut value as *mut T as *mut c_void)
    };
    check(status, what)?;
    Ok(value)
}

// --- property listeners ----------------------------------------------------------------------
//
// Core Audio gets a plain number as client data; the callback looks the handler up in a registry.
// Removing a watch takes its handler out of the registry, so a notification that races with the
// removal finds nothing (or still holds its own Arc) and never touches freed memory.

type Handler = Arc<dyn Fn(AudioObjectID, u32) + Send + Sync>;

static WATCH_HANDLERS: Mutex<BTreeMap<usize, Handler>> = Mutex::new(BTreeMap::new());
static NEXT_WATCH: AtomicUsize = AtomicUsize::new(1);

extern "C" fn property_listener(
    object: AudioObjectID,
    count: u32,
    addresses: *const AudioObjectPropertyAddress,
    client: *mut c_void,
) -> OSStatus {
    if addresses.is_null() {
        return 0;
    }
    let handler = WATCH_HANDLERS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&(client as usize))
        .cloned();
    let Some(handler) = handler else { return 0 };
    let addresses = unsafe { std::slice::from_raw_parts(addresses, count as usize) };
    for changed in addresses {
        handler(object, changed.selector);
    }
    0
}

/// By default the HAL delivers notifications on the main run loop. The helper process never runs
/// one, and the app's main thread should not wait for Core Audio, so let the HAL use its own thread.
fn use_hal_notification_thread() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let run_loop: *const c_void = ptr::null();
        let status = unsafe {
            AudioObjectSetPropertyData(
                SYSTEM_OBJECT,
                &address(HARDWARE_RUN_LOOP),
                0,
                ptr::null(),
                std::mem::size_of::<*const c_void>() as u32,
                &run_loop as *const _ as *const c_void,
            )
        };
        if status != 0 {
            crate::system_audio::log(&format!("notification thread setup failed ({status})"));
        }
    });
}

/// The property listeners of one capture. Dropping it removes them.
struct PropertyWatch {
    id: usize,
    registered: Vec<(AudioObjectID, u32)>,
}

impl PropertyWatch {
    fn new(handler: Handler) -> PropertyWatch {
        use_hal_notification_thread();
        let id = NEXT_WATCH.fetch_add(1, Ordering::SeqCst);
        WATCH_HANDLERS.lock().unwrap_or_else(PoisonError::into_inner).insert(id, handler);
        PropertyWatch { id, registered: Vec::new() }
    }

    /// Listens to `selector` (global scope) of `object`. A failure is logged, the capture runs on.
    fn add(&mut self, object: AudioObjectID, selector: u32, what: &str) {
        let status = unsafe {
            AudioObjectAddPropertyListener(object, &address(selector), property_listener, self.id as *mut c_void)
        };
        match check(status, what) {
            Ok(()) => self.registered.push((object, selector)),
            Err(e) => crate::system_audio::log(&format!("listener: {e}")),
        }
    }
}

impl Drop for PropertyWatch {
    fn drop(&mut self) {
        for (object, selector) in self.registered.drain(..) {
            unsafe {
                AudioObjectRemovePropertyListener(object, &address(selector), property_listener, self.id as *mut c_void);
            }
        }
        WATCH_HANDLERS.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.id);
    }
}

/// Why a capture ended on its own (device gone, ...). The first reason wins.
#[derive(Clone, Default)]
pub struct EndSignal(Arc<Mutex<Option<String>>>);

impl EndSignal {
    /// Records `reason` unless an earlier one is there. True when this call recorded it.
    pub fn set(&self, reason: &str) -> bool {
        let mut slot = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if slot.is_some() {
            return false;
        }
        *slot = Some(reason.to_string());
        true
    }

    pub fn reason(&self) -> Option<String> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }
}

/// Process objects of all processes that currently use audio.
fn process_objects() -> Result<Vec<AudioObjectID>, String> {
    let mut size = 0u32;
    check(
        unsafe { AudioObjectGetPropertyDataSize(SYSTEM_OBJECT, &address(PROCESS_OBJECT_LIST), 0, ptr::null(), &mut size) },
        "process list size",
    )?;
    let mut ids = vec![0 as AudioObjectID; size as usize / std::mem::size_of::<AudioObjectID>()];
    check(
        unsafe {
            AudioObjectGetPropertyData(
                SYSTEM_OBJECT,
                &address(PROCESS_OBJECT_LIST),
                0,
                ptr::null(),
                &mut size,
                ids.as_mut_ptr() as *mut c_void,
            )
        },
        "process list",
    )?;
    ids.truncate(size as usize / std::mem::size_of::<AudioObjectID>());
    Ok(ids)
}

/// Asks Core Audio for the default output device. Used as a health probe: when coreaudiod does not
/// answer, this call blocks (forever), and so does WebKit's GPU process, which leaves every web view
/// unpainted (#26). Call it on a thread that may hang.
pub fn probe_default_output() -> Result<AudioObjectID, String> {
    get_pod(SYSTEM_OBJECT, DEFAULT_OUTPUT_DEVICE, "default output device")
}

/// Whether a process belongs to Diddy: the app, this helper, or anything the app is responsible
/// for (WebKit's GPU and WebContent processes).
fn is_ours(pid: i32, responsible: i32, app_pid: i32, own_pid: i32) -> bool {
    pid == app_pid || pid == own_pid || responsible == app_pid
}

/// Process objects of Diddy's processes that currently use audio, sorted.
fn our_process_objects(app_pid: i32) -> Result<Vec<AudioObjectID>, String> {
    let own_pid = std::process::id() as i32;
    let mut ours: Vec<AudioObjectID> = process_objects()?
        .into_iter()
        .filter(|&object| {
            let Ok(pid) = get_pod::<i32>(object, PROCESS_PID, "process pid") else { return false };
            let responsible = unsafe { responsibility_get_pid_responsible_for_pid(pid) };
            is_ours(pid, responsible, app_pid, own_pid)
        })
        .collect();
    ours.sort_unstable();
    Ok(ours)
}

/// The device clocking the aggregate and the rates the capture was built for.
#[derive(Clone, Copy, Debug, PartialEq)]
struct OutputState {
    device: AudioObjectID,
    device_rate: f64,
    tap_rate: f64,
}

/// The tap must be rebuilt when the default output moved or a rate changed (or cannot be read).
fn output_moved(built_for: OutputState, now: Option<OutputState>) -> bool {
    match now {
        None => true,
        Some(now) => {
            now.device != built_for.device
                || (now.device_rate - built_for.device_rate).abs() > 0.5
                || (now.tap_rate - built_for.tap_rate).abs() > 0.5
        }
    }
}

/// What changed while a tap was being built: compared once its listeners are registered.
/// Unreadable values count as changed, so the helper looks again.
fn start_drift(
    built_for: OutputState,
    output_now: Option<OutputState>,
    excluded: &[AudioObjectID],
    ours_now: Option<&[AudioObjectID]>,
) -> TapChangeSet {
    TapChangeSet {
        processes: ours_now != Some(excluded),
        output: output_moved(built_for, output_now),
    }
}

fn current_output(tap: AudioObjectID) -> Option<OutputState> {
    let device: AudioObjectID = get_pod(SYSTEM_OBJECT, DEFAULT_OUTPUT_DEVICE, "default output device").ok()?;
    let device_rate: f64 = get_pod(device, NOMINAL_SAMPLE_RATE, "output rate").ok()?;
    let format: AudioStreamBasicDescription = get_pod(tap, TAP_FORMAT, "tap format").ok()?;
    Some(OutputState { device, device_rate, tap_rate: format.sample_rate })
}

/// The UID of an output device (the aggregate device is clocked by it).
fn device_uid(device: AudioObjectID) -> Result<Retained<NSString>, String> {
    let mut uid: *const NSString = ptr::null();
    let mut size = std::mem::size_of::<*const NSString>() as u32;
    check(
        unsafe {
            AudioObjectGetPropertyData(device, &address(DEVICE_UID), 0, ptr::null(), &mut size, &mut uid as *mut _ as *mut c_void)
        },
        "output device uid",
    )?;
    // The property returns a +1 CFString, toll-free bridged to NSString.
    unsafe { Retained::from_raw(uid as *mut NSString) }.ok_or_else(|| "output device has no uid".to_string())
}

pub struct TapCapture {
    tap: AudioObjectID,
    device: AudioObjectID,
    proc_id: AudioDeviceIOProcID,
    state: *mut CallbackState,
    pub sample_rate: f64,
    /// kept to change the excluded processes of the live tap
    description: Retained<AnyObject>,
    excluded: Vec<AudioObjectID>,
    output: OutputState,
    changes: Arc<TapChanges>,
    watch: Option<PropertyWatch>,
}

// The raw pointers are only touched again in stop(), after the IOProc has been stopped; the
// description is only used by the thread that owns the capture.
unsafe impl Send for TapCapture {}

/// Set by the listeners, taken by the helper's loop.
#[derive(Default)]
struct TapChanges {
    processes: AtomicBool,
    output: AtomicBool,
}

/// What changed since the last look (see [`TapCapture::take_changes`]).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TapChangeSet {
    /// the list of audio processes changed: a new or restarted process of ours may need excluding
    pub processes: bool,
    /// default output device, its rate or the tap format changed
    pub output: bool,
}

struct CallbackState {
    tx: SyncSender<Vec<u8>>,
}

extern "C" fn io_proc(
    _device: AudioObjectID,
    _now: *const c_void,
    input: *const AudioBufferList,
    _input_time: *const c_void,
    _output: *mut AudioBufferList,
    _output_time: *const c_void,
    client: *mut c_void,
) -> OSStatus {
    if input.is_null() || client.is_null() {
        return 0;
    }
    let state = unsafe { &*(client as *const CallbackState) };
    let list = unsafe { &*input };
    let buffers = unsafe { std::slice::from_raw_parts(list.buffers.as_ptr(), list.number_buffers as usize) };
    let bytes = |b: &AudioBuffer| -> &[u8] {
        if b.data.is_null() {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(b.data as *const u8, b.data_byte_size as usize) }
        }
    };
    let out: Vec<u8> = match buffers {
        [] => return 0,
        // one buffer: interleaved (stereo, or mono that is doubled)
        [only] => match only.number_channels {
            2 => bytes(only).to_vec(),
            1 => bytes(only).chunks_exact(4).flat_map(|s| [s, s].concat()).collect(),
            n if n > 2 => bytes(only).chunks_exact(4 * n as usize).flat_map(|f| f[..8].to_vec()).collect(),
            _ => return 0,
        },
        // one buffer per channel: interleave the first two
        [left, right, ..] => {
            let (l, r) = (bytes(left), bytes(right));
            let frames = l.len().min(r.len()) / 4;
            let mut out = Vec::with_capacity(frames * 8);
            for i in 0..frames {
                out.extend_from_slice(&l[i * 4..i * 4 + 4]);
                out.extend_from_slice(&r[i * 4..i * 4 + 4]);
            }
            out
        }
    };
    // never block the real-time thread: drop the chunk when the reader lags
    let _ = state.tx.try_send(out);
    0
}

impl TapCapture {
    /// Starts capturing everything except `app_pid`, its helpers and this process.
    pub fn start(tx: SyncSender<Vec<u8>>, app_pid: i32) -> Result<TapCapture, String> {
        let class = AnyClass::get(c"CATapDescription")
            .ok_or("system audio needs macOS 14.2 or newer")?;
        let excluded = our_process_objects(app_pid)?;
        crate::system_audio::log(&format!("tap excludes {} of our processes", excluded.len()));
        let excluded_list = process_array(&excluded);

        let description: Retained<AnyObject> = unsafe {
            let allocated: Allocated<AnyObject> = msg_send![class, alloc];
            msg_send![allocated, initStereoGlobalTapButExcludeProcesses: &*excluded_list]
        };
        // An unknown selector raises an Objective-C exception, which aborts this process (that
        // happened with a wrong setter name). So every optional setter is checked first.
        let responds = |selector: Sel| description.class().responds_to(selector);
        unsafe {
            if responds(sel!(setPrivate:)) {
                let _: () = msg_send![&*description, setPrivate: true];
            } else {
                crate::system_audio::log("tap: setPrivate: missing, the tap is visible to other apps");
            }
            if responds(sel!(setName:)) {
                let name = NSString::from_str("Diddy screen share audio");
                let _: () = msg_send![&*description, setName: &*name];
            }
        }
        if !responds(sel!(UUID)) {
            return Err("tap description has no UUID".into());
        }
        let tap_uid: Retained<NSString> = unsafe {
            let uuid: Retained<AnyObject> = msg_send![&*description, UUID];
            msg_send![&*uuid, UUIDString]
        };

        let mut tap: AudioObjectID = 0;
        check(
            unsafe { AudioHardwareCreateProcessTap(Retained::as_ptr(&description) as *mut AnyObject, &mut tap) },
            "create process tap",
        )?;
        let cleanup_tap = |tap| unsafe {
            AudioHardwareDestroyProcessTap(tap);
        };

        let format: AudioStreamBasicDescription = match get_pod(tap, TAP_FORMAT, "tap format") {
            Ok(f) => f,
            Err(e) => {
                cleanup_tap(tap);
                return Err(e);
            }
        };
        crate::system_audio::log(&format!(
            "tap format rate={} channels={} non_interleaved={}",
            format.sample_rate,
            format.channels_per_frame,
            format.format_flags & FORMAT_FLAG_NON_INTERLEAVED != 0
        ));

        let output_device: AudioObjectID = match get_pod(SYSTEM_OBJECT, DEFAULT_OUTPUT_DEVICE, "default output device") {
            Ok(device) => device,
            Err(e) => {
                cleanup_tap(tap);
                return Err(e);
            }
        };
        let output_uid = match device_uid(output_device) {
            Ok(uid) => uid,
            Err(e) => {
                cleanup_tap(tap);
                return Err(e);
            }
        };
        let output = OutputState {
            device: output_device,
            device_rate: get_pod(output_device, NOMINAL_SAMPLE_RATE, "output rate").unwrap_or(0.0),
            tap_rate: format.sample_rate,
        };
        let device = match create_aggregate(&tap_uid, &output_uid) {
            Ok(device) => device,
            Err(e) => {
                cleanup_tap(tap);
                return Err(e);
            }
        };

        let state = Box::into_raw(Box::new(CallbackState { tx }));
        let mut proc_id: AudioDeviceIOProcID = ptr::null_mut();
        let status = unsafe { AudioDeviceCreateIOProcID(device, io_proc, state as *mut c_void, &mut proc_id) };
        if status != 0 {
            unsafe {
                AudioHardwareDestroyAggregateDevice(device);
                drop(Box::from_raw(state));
            }
            cleanup_tap(tap);
            return Err(format!("create io proc failed ({status})"));
        }
        let changes = Arc::new(TapChanges::default());
        let watch = watch_tap(&changes, tap, output_device);
        // A change between the snapshots above and the listeners would otherwise go unnoticed
        // until the next one: compare again now that the listeners run, and hand any difference
        // to the helper's loop like a notification.
        let drift = start_drift(
            output,
            current_output(tap),
            &excluded,
            our_process_objects(app_pid).ok().as_deref(),
        );
        if drift.output {
            changes.output.store(true, Ordering::SeqCst);
        }
        if drift.processes {
            changes.processes.store(true, Ordering::SeqCst);
        }
        if drift != TapChangeSet::default() {
            crate::system_audio::log(&format!("tap: changed while starting {drift:?}"));
        }
        let capture = TapCapture {
            tap,
            device,
            proc_id,
            state,
            sample_rate: format.sample_rate,
            description,
            excluded,
            output,
            changes,
            watch: Some(watch),
        };
        let status = unsafe { AudioDeviceStart(device, proc_id) };
        if status != 0 {
            capture.stop();
            return Err(format!("start audio device failed ({status})"));
        }
        Ok(capture)
    }

    /// What the listeners saw since the last call.
    pub fn take_changes(&self) -> TapChangeSet {
        TapChangeSet {
            processes: self.changes.processes.swap(false, Ordering::SeqCst),
            output: self.changes.output.swap(false, Ordering::SeqCst),
        }
    }

    /// True when the default output device or a rate is no longer what tap and aggregate were
    /// built for. The aggregate is clocked by the old device, so it has to be rebuilt.
    pub fn output_moved(&self) -> bool {
        output_moved(self.output, current_output(self.tap))
    }

    /// Excludes Diddy's processes that started audio (or restarted) after the tap was made.
    /// Returns whether the list changed. An error means the live tap could not be updated; the
    /// caller then rebuilds the tap, which takes a fresh snapshot.
    pub fn update_exclusions(&mut self, app_pid: i32) -> Result<bool, String> {
        let now = our_process_objects(app_pid)?;
        if now == self.excluded {
            return Ok(false);
        }
        if !self.description.class().responds_to(sel!(setProcesses:)) {
            return Err("tap description cannot change its processes".into());
        }
        let list = process_array(&now);
        unsafe {
            let _: () = msg_send![&*self.description, setProcesses: &*list];
        }
        let description = Retained::as_ptr(&self.description);
        check(
            unsafe {
                AudioObjectSetPropertyData(
                    self.tap,
                    &address(TAP_DESCRIPTION),
                    0,
                    ptr::null(),
                    std::mem::size_of::<*const AnyObject>() as u32,
                    &description as *const _ as *const c_void,
                )
            },
            "update tap description",
        )?;
        crate::system_audio::log(&format!("tap now excludes {} of our processes", now.len()));
        self.excluded = now;
        Ok(true)
    }

    pub fn stop(self) {
        let TapCapture { tap, device, proc_id, state, watch, .. } = self;
        // no notification may arrive for a capture that is being torn down
        drop(watch);
        unsafe {
            AudioDeviceStop(device, proc_id);
            AudioDeviceDestroyIOProcID(device, proc_id);
            AudioHardwareDestroyAggregateDevice(device);
            AudioHardwareDestroyProcessTap(tap);
            drop(Box::from_raw(state));
        }
    }
}

fn process_array(objects: &[AudioObjectID]) -> Retained<NSArray<NSNumber>> {
    let numbers: Vec<Retained<NSNumber>> = objects.iter().map(|&o| NSNumber::new_u32(o)).collect();
    NSArray::from_retained_slice(&numbers)
}

/// Listens for new audio processes, default output changes, and rate changes of the output
/// device and the tap. The callbacks only set flags; the helper's loop does the work.
fn watch_tap(changes: &Arc<TapChanges>, tap: AudioObjectID, output_device: AudioObjectID) -> PropertyWatch {
    let flags = changes.clone();
    let mut watch = PropertyWatch::new(Arc::new(move |_object, selector| {
        if selector == PROCESS_OBJECT_LIST {
            flags.processes.store(true, Ordering::SeqCst);
        } else {
            flags.output.store(true, Ordering::SeqCst);
        }
    }));
    watch.add(SYSTEM_OBJECT, PROCESS_OBJECT_LIST, "process list listener");
    watch.add(SYSTEM_OBJECT, DEFAULT_OUTPUT_DEVICE, "default output listener");
    watch.add(output_device, NOMINAL_SAMPLE_RATE, "output rate listener");
    watch.add(output_device, DEVICE_IS_ALIVE, "output alive listener");
    watch.add(tap, TAP_FORMAT, "tap format listener");
    watch
}

fn create_aggregate(tap_uid: &NSString, output_uid: &NSString) -> Result<AudioObjectID, String> {
    let s = NSString::from_str;
    let yes = NSNumber::new_bool(true);
    let no = NSNumber::new_bool(false);
    let any = |o: &NSString| -> Retained<AnyObject> { unsafe { Retained::cast_unchecked(o.retain()) } };
    let any_n = |o: &NSNumber| -> Retained<AnyObject> { unsafe { Retained::cast_unchecked(o.retain()) } };

    let tap_entry: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::from_retained_objects(
        &[&*s("uid"), &*s("drift")],
        &[any(tap_uid), any_n(&yes)],
    );
    let sub_device: Retained<NSDictionary<NSString, AnyObject>> =
        NSDictionary::from_retained_objects(&[&*s("uid")], &[any(output_uid)]);
    let taps = NSArray::from_retained_slice(&[tap_entry]);
    let subs = NSArray::from_retained_slice(&[sub_device]);
    // unique per helper process and per rebuild, so an aggregate that is still being torn down
    // never collides with its successor
    static AGGREGATES: AtomicU32 = AtomicU32::new(0);
    let aggregate_uid = s(&format!(
        "app.diddy.desktop.tap.{}.{}",
        std::process::id(),
        AGGREGATES.fetch_add(1, Ordering::SeqCst)
    ));

    let description: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::from_retained_objects(
        &[
            &*s("name"),
            &*s("uid"),
            &*s("master"),
            &*s("private"),
            &*s("stacked"),
            &*s("tapautostart"),
            &*s("subdevices"),
            &*s("taps"),
        ],
        &[
            any(&s("Diddy screen share audio")),
            any(&aggregate_uid),
            any(output_uid),
            any_n(&yes),
            any_n(&no),
            any_n(&yes),
            unsafe { Retained::cast_unchecked(subs) },
            unsafe { Retained::cast_unchecked(taps) },
        ],
    );
    let mut device: AudioObjectID = 0;
    check(
        unsafe { AudioHardwareCreateAggregateDevice(Retained::as_ptr(&description) as *const c_void, &mut device) },
        "create aggregate device",
    )?;
    Ok(device)
}

// --- microphone --------------------------------------------------------------------------------
//
// WebKit opens every microphone through Apple's voice processing unit (VPIO), even with
// echoCancellation:false. VPIO ducks all other apps' audio to ~18 % and rebuilds the audio device
// for ~0.7 s, which is the music "stutter" on joining a call, unmuting and switching microphones.
// With voice processing switched off in Diddy, the microphone is read here straight from the
// device (HAL, no VPIO) and streamed to the page like the system audio.

fn input_address(selector: u32) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress { selector, scope: SCOPE_INPUT, element: ELEMENT_MAIN }
}

fn object_name(id: AudioObjectID) -> Option<String> {
    let mut name: *const NSString = ptr::null();
    let mut size = std::mem::size_of::<*const NSString>() as u32;
    let status = unsafe {
        AudioObjectGetPropertyData(id, &address(OBJECT_NAME), 0, ptr::null(), &mut size, &mut name as *mut _ as *mut c_void)
    };
    if status != 0 {
        return None;
    }
    let name = unsafe { Retained::from_raw(name as *mut NSString) }?;
    Some(name.to_string())
}

fn has_input(id: AudioObjectID) -> bool {
    let mut size = 0u32;
    let status = unsafe { AudioObjectGetPropertyDataSize(id, &input_address(DEVICE_STREAMS), 0, ptr::null(), &mut size) };
    status == 0 && size > 0
}

/// The input device whose name equals `wanted` (WebKit's device labels are the Core Audio names),
/// otherwise the system default input. The flag says whether the default was taken.
fn find_input_device(wanted: Option<&str>) -> Result<(AudioObjectID, bool), String> {
    if let Some(wanted) = wanted.map(str::trim).filter(|w| !w.is_empty()) {
        let mut size = 0u32;
        if unsafe { AudioObjectGetPropertyDataSize(SYSTEM_OBJECT, &address(HARDWARE_DEVICES), 0, ptr::null(), &mut size) } == 0 {
            let mut ids = vec![0 as AudioObjectID; size as usize / std::mem::size_of::<AudioObjectID>()];
            let status = unsafe {
                AudioObjectGetPropertyData(SYSTEM_OBJECT, &address(HARDWARE_DEVICES), 0, ptr::null(), &mut size, ids.as_mut_ptr() as *mut c_void)
            };
            if status == 0 {
                ids.truncate(size as usize / std::mem::size_of::<AudioObjectID>());
                if let Some(id) = ids.into_iter().find(|&id| has_input(id) && object_name(id).as_deref() == Some(wanted)) {
                    return Ok((id, false));
                }
            }
        }
        crate::system_audio::log("microphone not found by name, using the default input");
    }
    Ok((get_pod(SYSTEM_OBJECT, DEFAULT_INPUT_DEVICE, "default input device")?, true))
}

/// Names of all input devices (the native microphone list for the device menu).
pub fn input_device_names() -> Vec<String> {
    let mut size = 0u32;
    if unsafe { AudioObjectGetPropertyDataSize(SYSTEM_OBJECT, &address(HARDWARE_DEVICES), 0, ptr::null(), &mut size) } != 0 {
        return Vec::new();
    }
    let mut ids = vec![0 as AudioObjectID; size as usize / std::mem::size_of::<AudioObjectID>()];
    let status = unsafe {
        AudioObjectGetPropertyData(SYSTEM_OBJECT, &address(HARDWARE_DEVICES), 0, ptr::null(), &mut size, ids.as_mut_ptr() as *mut c_void)
    };
    if status != 0 {
        return Vec::new();
    }
    ids.truncate(size as usize / std::mem::size_of::<AudioObjectID>());
    let default = get_pod::<AudioObjectID>(SYSTEM_OBJECT, DEFAULT_INPUT_DEVICE, "default input").ok();
    let mut names: Vec<(bool, String)> = ids
        .into_iter()
        .filter(|&id| has_input(id))
        .filter_map(|id| object_name(id).map(|n| (Some(id) == default, n)))
        // hide the private aggregate devices Core Audio and Diddy create
        .filter(|(_, n)| !n.is_empty() && !n.starts_with("CADefaultDeviceAggregate") && !n.starts_with("Diddy "))
        .collect();
    // the default input first
    names.sort_by(|a, b| b.0.cmp(&a.0));
    names.into_iter().map(|(_, n)| n).collect()
}

struct MicState {
    tx: SyncSender<Vec<u8>>,
}

/// Channel 0 of the device input, written as interleaved stereo f32 (both sides the same).
extern "C" fn mic_proc(
    _device: AudioObjectID,
    _now: *const c_void,
    input: *const AudioBufferList,
    _input_time: *const c_void,
    _output: *mut AudioBufferList,
    _output_time: *const c_void,
    client: *mut c_void,
) -> OSStatus {
    if input.is_null() || client.is_null() {
        return 0;
    }
    let state = unsafe { &*(client as *const MicState) };
    let list = unsafe { &*input };
    let buffers = unsafe { std::slice::from_raw_parts(list.buffers.as_ptr(), list.number_buffers as usize) };
    let Some(first) = buffers.first() else { return 0 };
    if first.data.is_null() || first.number_channels == 0 {
        return 0;
    }
    let channels = first.number_channels as usize;
    let data = unsafe { std::slice::from_raw_parts(first.data as *const u8, first.data_byte_size as usize) };
    let mut out = Vec::with_capacity(data.len() / channels * 2);
    for frame in data.chunks_exact(4 * channels) {
        out.extend_from_slice(&frame[..4]);
        out.extend_from_slice(&frame[..4]);
    }
    let _ = state.tx.try_send(out);
    0
}

pub struct MicCapture {
    device: AudioObjectID,
    proc_id: AudioDeviceIOProcID,
    state: *mut MicState,
    pub sample_rate: f64,
    pub name: String,
    end: EndSignal,
    watch: Option<PropertyWatch>,
}

/// What a microphone session is bound to.
#[derive(Clone, Copy, Debug)]
struct MicBinding {
    device: AudioObjectID,
    /// the default input was asked for (or the named device was missing)
    follows_default: bool,
    rate: f64,
}

/// A change Core Audio reported, with the value read afterwards (None: could not be read).
#[derive(Clone, Copy, Debug, PartialEq)]
enum MicEvent {
    Alive(Option<bool>),
    DefaultInput(Option<AudioObjectID>),
    Rate(Option<f64>),
}

/// Whether a change ends the session. Ending closes the WebSocket; the page then reports the
/// track as ended and the call opens the microphone again (on the device that is there now).
fn mic_end_reason(binding: &MicBinding, event: MicEvent) -> Option<&'static str> {
    match event {
        // a device that cannot even be asked is gone
        MicEvent::Alive(Some(false) | None) => Some("microphone disconnected"),
        MicEvent::DefaultInput(Some(id)) if binding.follows_default && id != binding.device => {
            Some("default microphone changed")
        }
        MicEvent::Rate(Some(rate)) if (rate - binding.rate).abs() > 0.5 => Some("microphone sample rate changed"),
        _ => None,
    }
}

/// What changed while the microphone was being opened, read once its listeners run. The values
/// are what Core Audio says now (None: could not be read).
fn mic_start_drift(
    binding: &MicBinding,
    alive: Option<bool>,
    default_input: Option<AudioObjectID>,
    stream_rate: Option<f64>,
) -> Option<&'static str> {
    [MicEvent::Alive(alive), MicEvent::DefaultInput(default_input), MicEvent::Rate(stream_rate)]
        .into_iter()
        .find_map(|event| mic_end_reason(binding, event))
}

fn watch_mic(binding: MicBinding, end: EndSignal) -> PropertyWatch {
    let device = binding.device;
    let mut watch = PropertyWatch::new(Arc::new(move |_object, selector| {
        let event = match selector {
            DEVICE_IS_ALIVE => MicEvent::Alive(get_pod::<u32>(device, DEVICE_IS_ALIVE, "alive").ok().map(|v| v != 0)),
            DEFAULT_INPUT_DEVICE => MicEvent::DefaultInput(get_pod(SYSTEM_OBJECT, DEFAULT_INPUT_DEVICE, "default input").ok()),
            NOMINAL_SAMPLE_RATE => MicEvent::Rate(get_pod(device, NOMINAL_SAMPLE_RATE, "rate").ok()),
            _ => return,
        };
        if let Some(reason) = mic_end_reason(&binding, event) {
            if end.set(reason) {
                crate::system_audio::log(&format!("microphone session ends: {reason}"));
            }
        }
    }));
    watch.add(device, DEVICE_IS_ALIVE, "microphone alive listener");
    watch.add(device, NOMINAL_SAMPLE_RATE, "microphone rate listener");
    if binding.follows_default {
        watch.add(SYSTEM_OBJECT, DEFAULT_INPUT_DEVICE, "default input listener");
    }
    watch
}

unsafe impl Send for MicCapture {}

/// The device's input stream format (the rate the IOProc delivers at).
fn input_format(device: AudioObjectID) -> Result<AudioStreamBasicDescription, String> {
    let mut value = AudioStreamBasicDescription::default();
    let mut size = std::mem::size_of::<AudioStreamBasicDescription>() as u32;
    check(
        unsafe {
            AudioObjectGetPropertyData(device, &input_address(DEVICE_STREAM_FORMAT), 0, ptr::null(), &mut size, &mut value as *mut _ as *mut c_void)
        },
        "microphone format",
    )?;
    Ok(value)
}

/// How often a microphone start is retried when the device changed while it was being opened.
const MIC_START_ATTEMPTS: usize = 3;

enum MicOpen {
    Ready(MicCapture),
    /// device, default input or rate changed between reading them and listening for changes
    Moved(&'static str),
}

impl MicCapture {
    pub fn start(tx: SyncSender<Vec<u8>>, wanted: Option<&str>) -> Result<MicCapture, String> {
        // Without microphone permission Core Audio delivers silence instead of an error. Refuse
        // then, so the page falls back to WebKit's microphone (which also shows the system prompt).
        if let Some(class) = AnyClass::get(c"AVCaptureDevice") {
            let media_type = NSString::from_str("soun"); // AVMediaTypeAudio
            let status: isize = unsafe { msg_send![class, authorizationStatusForMediaType: &*media_type] };
            const AUTHORIZED: isize = 3;
            if status != AUTHORIZED {
                return Err(format!("microphone permission not granted (status {status})"));
            }
        }
        let mut last = "";
        for _ in 0..MIC_START_ATTEMPTS {
            match Self::open(tx.clone(), wanted)? {
                MicOpen::Ready(capture) => return Ok(capture),
                MicOpen::Moved(reason) => {
                    crate::system_audio::log(&format!("microphone changed while opening ({reason}), trying again"));
                    last = reason;
                }
            }
        }
        Err(format!("microphone kept changing while opening ({last})"))
    }

    fn open(tx: SyncSender<Vec<u8>>, wanted: Option<&str>) -> Result<MicOpen, String> {
        let (device, follows_default) = find_input_device(wanted)?;
        let format = input_format(device)?;
        if format.format_flags & FORMAT_FLAG_IS_FLOAT == 0 || format.bits_per_channel != 32 {
            return Err(format!("unsupported microphone format flags={} bits={}", format.format_flags, format.bits_per_channel));
        }
        // non-interleaved devices deliver channel 0 in the first buffer: mic_proc handles both
        let name = object_name(device).unwrap_or_default();
        // Listen before starting, then compare again: a change between the reads above and the
        // listeners would otherwise keep the old device or rate until the next notification.
        let end = EndSignal::default();
        let binding = MicBinding { device, follows_default, rate: format.sample_rate };
        let watch = watch_mic(binding, end.clone());
        let drift = mic_start_drift(
            &binding,
            get_pod::<u32>(device, DEVICE_IS_ALIVE, "microphone alive").ok().map(|v| v != 0),
            get_pod(SYSTEM_OBJECT, DEFAULT_INPUT_DEVICE, "default input").ok(),
            input_format(device).ok().map(|f| f.sample_rate),
        );
        if let Some(reason) = drift {
            drop(watch);
            return Ok(MicOpen::Moved(reason));
        }
        let state = Box::into_raw(Box::new(MicState { tx }));
        let mut proc_id: AudioDeviceIOProcID = ptr::null_mut();
        let status = unsafe { AudioDeviceCreateIOProcID(device, mic_proc, state as *mut c_void, &mut proc_id) };
        if status != 0 {
            unsafe { drop(Box::from_raw(state)) };
            return Err(format!("microphone io proc failed ({status})"));
        }
        let capture = MicCapture {
            device,
            proc_id,
            state,
            sample_rate: format.sample_rate,
            name,
            end,
            watch: Some(watch),
        };
        let status = unsafe { AudioDeviceStart(device, proc_id) };
        if status != 0 {
            capture.stop();
            return Err(format!("microphone start failed ({status})"));
        }
        Ok(MicOpen::Ready(capture))
    }

    /// Set when the device disappeared, the followed default input moved or the rate changed.
    pub fn end_reason(&self) -> Option<String> {
        self.end.reason()
    }

    pub fn stop(self) {
        let MicCapture { device, proc_id, state, watch, .. } = self;
        drop(watch);
        unsafe {
            AudioDeviceStop(device, proc_id);
            AudioDeviceDestroyIOProcID(device, proc_id);
            drop(Box::from_raw(state));
        }
    }
}

/// Linear resampler for interleaved stereo f32 frames (the page plays 48 kHz).
pub struct Resampler {
    step: f64,
    pos: f64,
    pending: Vec<[f32; 2]>,
}

impl Resampler {
    pub fn new(input_rate: f64, output_rate: f64) -> Self {
        Resampler { step: input_rate / output_rate, pos: 0.0, pending: Vec::new() }
    }

    pub fn is_passthrough(&self) -> bool {
        (self.step - 1.0).abs() < 1e-9
    }

    /// Takes interleaved stereo f32 bytes, returns interleaved stereo f32 bytes at the output rate.
    pub fn process(&mut self, input: &[u8]) -> Vec<u8> {
        if self.is_passthrough() {
            return input.to_vec();
        }
        for frame in input.chunks_exact(8) {
            let l = f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]);
            let r = f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]);
            self.pending.push([l, r]);
        }
        let mut out = Vec::new();
        while self.pos + 1.0 < self.pending.len() as f64 {
            let i = self.pos.floor() as usize;
            let t = (self.pos - i as f64) as f32;
            let (a, b) = (self.pending[i], self.pending[i + 1]);
            for c in 0..2 {
                out.extend_from_slice(&(a[c] + (b[c] - a[c]) * t).to_le_bytes());
            }
            self.pos += self.step;
        }
        let consumed = (self.pos.floor() as usize).min(self.pending.len());
        self.pending.drain(..consumed);
        self.pos -= consumed as f64;
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stereo(frames: usize) -> Vec<u8> {
        (0..frames)
            .flat_map(|i| {
                let v = (i as f32 / frames as f32).to_le_bytes();
                [v, v].concat()
            })
            .collect()
    }

    #[test]
    fn resampling_44100_to_48000_keeps_the_duration() {
        let mut r = Resampler::new(44_100.0, 48_000.0);
        let mut produced = 0usize;
        // one second in 10 ms chunks
        for _ in 0..100 {
            produced += r.process(&stereo(441)).len() / 8;
        }
        assert!((47_900..=48_000).contains(&produced), "{produced}");
    }

    #[test]
    fn same_rate_is_passed_through_unchanged() {
        let mut r = Resampler::new(48_000.0, 48_000.0);
        let input = stereo(480);
        assert_eq!(r.process(&input), input);
    }

    #[test]
    fn interpolated_values_stay_between_their_neighbours() {
        let mut r = Resampler::new(44_100.0, 48_000.0);
        let out = r.process(&stereo(1000));
        for frame in out.chunks_exact(4) {
            let v = f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]);
            assert!((0.0..=1.0).contains(&v));
        }
    }

    #[test]
    fn a_microphone_session_ends_when_its_device_goes_away() {
        let named = MicBinding { device: 70, follows_default: false, rate: 48_000.0 };
        let default = MicBinding { device: 70, follows_default: true, rate: 48_000.0 };
        for binding in [named, default] {
            assert_eq!(mic_end_reason(&binding, MicEvent::Alive(Some(true))), None);
            assert_eq!(mic_end_reason(&binding, MicEvent::Alive(Some(false))), Some("microphone disconnected"));
            // a device that cannot be asked any more is gone as well
            assert_eq!(mic_end_reason(&binding, MicEvent::Alive(None)), Some("microphone disconnected"));
        }
    }

    #[test]
    fn only_a_session_on_the_default_input_follows_default_changes() {
        let named = MicBinding { device: 70, follows_default: false, rate: 48_000.0 };
        let default = MicBinding { device: 70, follows_default: true, rate: 48_000.0 };
        // AirPods become the default input
        assert_eq!(mic_end_reason(&named, MicEvent::DefaultInput(Some(91))), None);
        assert_eq!(mic_end_reason(&default, MicEvent::DefaultInput(Some(91))), Some("default microphone changed"));
        // a notification without a real change, or one that cannot be read, keeps the session
        assert_eq!(mic_end_reason(&default, MicEvent::DefaultInput(Some(70))), None);
        assert_eq!(mic_end_reason(&default, MicEvent::DefaultInput(None)), None);
    }

    #[test]
    fn a_rate_change_ends_the_microphone_session() {
        let binding = MicBinding { device: 70, follows_default: false, rate: 48_000.0 };
        assert_eq!(mic_end_reason(&binding, MicEvent::Rate(Some(48_000.0))), None);
        assert_eq!(mic_end_reason(&binding, MicEvent::Rate(None)), None);
        assert_eq!(mic_end_reason(&binding, MicEvent::Rate(Some(44_100.0))), Some("microphone sample rate changed"));
    }

    #[test]
    fn the_tap_is_rebuilt_only_when_the_output_really_moved() {
        let built = OutputState { device: 50, device_rate: 48_000.0, tap_rate: 48_000.0 };
        assert!(!output_moved(built, Some(built)));
        // AirPods connected: another device, often another rate
        assert!(output_moved(built, Some(OutputState { device: 60, ..built })));
        assert!(output_moved(built, Some(OutputState { device_rate: 44_100.0, ..built })));
        assert!(output_moved(built, Some(OutputState { tap_rate: 24_000.0, ..built })));
        // unreadable state: rebuild (and report an error if that fails)
        assert!(output_moved(built, None));
    }

    #[test]
    fn diddy_processes_are_recognised_by_pid_or_responsibility() {
        let (app, helper) = (100, 200);
        assert!(is_ours(100, 1, app, helper));
        assert!(is_ours(200, 1, app, helper));
        // a WebKit GPU or WebContent process, also after a restart with a new pid
        assert!(is_ours(4711, 100, app, helper));
        assert!(!is_ours(300, 300, app, helper));
    }

    #[test]
    fn the_first_end_reason_wins() {
        let end = EndSignal::default();
        assert_eq!(end.reason(), None);
        let seen_by_listener = end.clone();
        assert!(seen_by_listener.set("microphone disconnected"));
        assert!(!end.set("microphone sample rate changed"));
        assert_eq!(end.reason().as_deref(), Some("microphone disconnected"));
    }

    #[test]
    fn a_microphone_that_changed_while_opening_is_opened_again() {
        let named = MicBinding { device: 70, follows_default: false, rate: 48_000.0 };
        let default = MicBinding { device: 70, follows_default: true, rate: 48_000.0 };
        // nothing changed
        assert_eq!(mic_start_drift(&default, Some(true), Some(70), Some(48_000.0)), None);
        // AirPods became the default input before the listener ran
        assert_eq!(mic_start_drift(&default, Some(true), Some(91), Some(48_000.0)), Some("default microphone changed"));
        assert_eq!(mic_start_drift(&named, Some(true), Some(91), Some(48_000.0)), None);
        // the rate moved, or the device vanished
        assert_eq!(mic_start_drift(&named, Some(true), Some(70), Some(44_100.0)), Some("microphone sample rate changed"));
        assert_eq!(mic_start_drift(&named, Some(false), Some(70), Some(48_000.0)), Some("microphone disconnected"));
        assert_eq!(mic_start_drift(&named, None, None, None), Some("microphone disconnected"));
        // an unreadable default or rate alone is no reason to reopen
        assert_eq!(mic_start_drift(&default, Some(true), None, None), None);
    }

    #[test]
    fn a_tap_that_changed_while_starting_is_flagged_for_the_helper() {
        let built = OutputState { device: 50, device_rate: 48_000.0, tap_rate: 48_000.0 };
        let ours = [3, 9];
        assert_eq!(start_drift(built, Some(built), &ours, Some(&ours)), TapChangeSet::default());
        // a WebKit process started audio in the window
        assert_eq!(
            start_drift(built, Some(built), &ours, Some(&[3, 9, 12])),
            TapChangeSet { processes: true, output: false }
        );
        // the output moved in the window
        assert_eq!(
            start_drift(built, Some(OutputState { device: 60, ..built }), &ours, Some(&ours)),
            TapChangeSet { processes: false, output: true }
        );
        // nothing readable: look again
        assert_eq!(start_drift(built, None, &ours, None), TapChangeSet { processes: true, output: true });
    }
}
