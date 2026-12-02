//! Opt-in soundboard shortcuts on macOS. Like agent_voice_wait, this reads CoreGraphics' hardware
//! key state without an event tap or accessibility permission. A binding exists only during a call.
//! The key is not taken from the focused window: there the page plays the keys this window owns
//! from keydown (a press shorter than one poll is never lost) and ignores this poll's presses,
//! while keys another window owns are left to that window's poll (Q12, one window plays).
//!
//! Every window (connection) has its own bindings, keyed by its label: a call in a second window
//! must not replace the first window's shortcuts, and one window's cleanup must not clear the
//! other's. When two windows bind the same key, the window that bound it last (joined its call
//! last) gets the press; when that window lets go, the other one gets the key back.
//!
//! Typing guard (R6): the key state is read, not taken, so the focused window still types the key.
//! A shortcut that types text (Option + 1 = "¡", see isTypingHotkey in soundboardHotkeys.ts) must
//! then not also play a clip. Every window reports whether a text field of it has the focus
//! (`soundboard_hotkeys_editing`); while one does, presses of typing keys go to no window. That
//! decision sits here, where a press is given to exactly one window, so it also holds when the
//! window that owns the key is another one than the window you type in.
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Clone, PartialEq, Eq, Debug, serde::Deserialize)]
pub struct Hotkey {
    code: String,
    ctrl: bool,
    alt: bool,
    shift: bool,
    meta: bool,
}

#[derive(serde::Serialize, Debug)]
pub struct BindInfo {
    generation: u64,
    seq: u64,
    path: &'static str,
    consumes: bool,
    /// this window gets the presses of the key (it owns it)
    bound: Vec<bool>,
    /// the key is watched natively, for this window or another one that owns it: the page then
    /// leaves the key to this poll also while focused, so a shared key plays in one call only
    native: Vec<bool>,
}

#[derive(serde::Serialize, Debug)]
pub struct WaitAnswer {
    generation: u64,
    seq: u64,
    presses: Vec<usize>,
    /// the keys this window owns now (another window may have bound one later, or let go): the
    /// focused page plays its own keys from keydown and leaves the others to their owner (Q12)
    bound: Vec<bool>,
}

/// The bindings of one window.
#[derive(Default)]
struct Binding {
    /// precedence on a key two windows share: higher = bound later = wins
    rank: u64,
    generation: u64,
    seq: u64,
    keys: Vec<Option<Hotkey>>,
    /// the key types text in a focused text field (decided by the page, isTypingHotkey)
    typing: Vec<bool>,
    previous: Vec<bool>,
}

/// All windows' bindings. Pure logic: the key state comes in as `pressed`, so it can be tested.
#[derive(Default)]
struct Registry {
    /// generations are unique over all windows, so a stale answer never matches a new binding
    generations: u64,
    ranks: u64,
    windows: HashMap<String, Binding>,
    /// windows whose focused element is a text field right now (any window, in a call or not)
    editing: HashSet<String>,
}

impl Registry {
    /// Whether `label` gets presses of `key`: no window that bound later holds the same key.
    fn owns(&self, label: &str, key: &Hotkey) -> bool {
        let Some(mine) = self.windows.get(label) else { return false };
        !self.windows.iter().any(|(other, binding)| {
            other != label && binding.rank > mine.rank && binding.keys.iter().any(|k| k.as_ref() == Some(key))
        })
    }

    fn bind(&mut self, label: &str, keys: Vec<Option<Hotkey>>, typing: Vec<bool>, pressed: impl Fn(&Hotkey) -> bool) -> BindInfo {
        self.generations += 1;
        if keys.is_empty() {
            self.windows.remove(label);
            return BindInfo { generation: self.generations, seq: 0, path: "window", consumes: false, bound: Vec::new(), native: Vec::new() };
        }
        self.ranks += 1;
        let previous = keys.iter().map(|key| key.as_ref().is_some_and(&pressed)).collect();
        let old = self.windows.remove(label);
        let binding = Binding {
            // a window keeps its precedence while it stays bound (changing a clip's key does not steal)
            rank: old.as_ref().map_or(self.ranks, |b| b.rank),
            generation: self.generations,
            seq: old.as_ref().map_or(0, |b| b.seq),
            typing: (0..keys.len()).map(|i| typing.get(i).copied().unwrap_or(false)).collect(),
            keys,
            previous,
        };
        self.windows.insert(label.to_string(), binding);
        let binding = &self.windows[label];
        let bound = binding.keys.iter().map(|key| key.as_ref().is_some_and(|k| self.owns(label, k))).collect();
        // a window that lost every shared key keeps polling: it gets them back when the other lets go
        let any = binding.keys.iter().any(Option::is_some);
        let native = binding.keys.iter().map(Option::is_some).collect();
        BindInfo { generation: binding.generation, seq: binding.seq, path: if any { "poll" } else { "window" }, consumes: false, bound, native }
    }

    fn forget(&mut self, label: &str) {
        self.windows.remove(label);
        self.editing.remove(label);
    }

    /// A window reports whether one of its text fields has the focus.
    fn set_editing(&mut self, label: &str, editing: bool) {
        if editing {
            self.editing.insert(label.to_string());
        } else {
            self.editing.remove(label);
        }
    }

    /// One look at the keys for `label`; presses count only for keys this window owns.
    fn poll(&mut self, label: &str, generation: u64, pressed: impl Fn(&Hotkey) -> bool) -> WaitAnswer {
        let owned: Vec<bool> = match self.windows.get(label) {
            Some(binding) if binding.generation == generation => {
                binding.keys.iter().map(|key| key.as_ref().is_some_and(|k| self.owns(label, k))).collect()
            }
            Some(binding) => return WaitAnswer { generation: binding.generation, seq: binding.seq, presses: Vec::new(), bound: Vec::new() },
            None => return WaitAnswer { generation: 0, seq: 0, presses: Vec::new(), bound: Vec::new() },
        };
        let typing_now = !self.editing.is_empty();
        let binding = self.windows.get_mut(label).expect("checked above");
        let mut presses = Vec::new();
        for index in 0..binding.keys.len() {
            let down = binding.keys[index].as_ref().is_some_and(&pressed);
            // a text field has the focus: the key types there, so it plays nothing (R6)
            let typed = typing_now && binding.typing[index];
            if down && !binding.previous[index] && owned[index] && !typed {
                presses.push(index);
            }
            binding.previous[index] = down;
        }
        if !presses.is_empty() {
            binding.seq += 1;
        }
        WaitAnswer { generation: binding.generation, seq: binding.seq, presses, bound: owned }
    }

    fn generation_of(&self, label: &str) -> u64 {
        self.windows.get(label).map_or(0, |b| b.generation)
    }
}

static STATE: OnceLock<Mutex<Registry>> = OnceLock::new();
fn state() -> &'static Mutex<Registry> { STATE.get_or_init(|| Mutex::new(Registry::default())) }

/// Drops a window's bindings (window closed, or its page loads anew).
pub fn forget_window(label: &str) {
    state().lock().unwrap_or_else(|e| e.into_inner()).forget(label);
}

#[cfg(target_os = "macos")]
mod native {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" { fn CGEventSourceKeyState(state_id: i32, key: u16) -> bool; }
    const HID: i32 = 1;
    fn down(key: u16) -> bool { unsafe { CGEventSourceKeyState(HID, key) } }
    fn code(key: &str) -> Option<u16> {
        Some(match key {
            "KeyA" => 0x00, "KeyS" => 0x01, "KeyD" => 0x02, "KeyF" => 0x03,
            "KeyH" => 0x04, "KeyG" => 0x05, "KeyZ" => 0x06, "KeyX" => 0x07,
            "KeyC" => 0x08, "KeyV" => 0x09, "KeyB" => 0x0B, "KeyQ" => 0x0C,
            "KeyW" => 0x0D, "KeyE" => 0x0E, "KeyR" => 0x0F, "KeyY" => 0x10,
            "KeyT" => 0x11, "Digit1" => 0x12, "Digit2" => 0x13, "Digit3" => 0x14,
            "Digit4" => 0x15, "Digit6" => 0x16, "Digit5" => 0x17, "Digit9" => 0x19,
            "Digit7" => 0x1A, "Digit8" => 0x1C, "Digit0" => 0x1D, "KeyO" => 0x1F,
            "KeyU" => 0x20, "KeyI" => 0x22, "KeyP" => 0x23, "KeyL" => 0x25,
            "KeyJ" => 0x26, "KeyK" => 0x28, "KeyN" => 0x2D, "KeyM" => 0x2E,
            "F1" => 0x7A, "F2" => 0x78, "F3" => 0x63, "F4" => 0x76,
            "F5" => 0x60, "F6" => 0x61, "F7" => 0x62, "F8" => 0x64,
            "F9" => 0x65, "F10" => 0x6D, "F11" => 0x67, "F12" => 0x6F,
            "F13" => 0x69, "F14" => 0x6B, "F15" => 0x71, "F16" => 0x6A,
            "F17" => 0x40, "F18" => 0x4F, "F19" => 0x50, "F20" => 0x5A,
            _ => return None,
        })
    }
    pub fn supported(key: &str) -> bool { code(key).is_some() }
    pub fn pressed(key: &super::Hotkey) -> bool {
        let Some(main) = code(&key.code) else { return false };
        down(main)
            && (down(0x3B) || down(0x3E)) == key.ctrl
            && (down(0x3A) || down(0x3D)) == key.alt
            && (down(0x38) || down(0x3C)) == key.shift
            && (down(0x37) || down(0x36)) == key.meta
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    pub fn supported(_: &str) -> bool { false }
    pub fn pressed(_: &super::Hotkey) -> bool { false }
}

/// A printable key without Ctrl, Option or Command must never capture other apps' typing.
fn usable(key: Hotkey, supported: impl Fn(&str) -> bool) -> Option<Hotkey> {
    let function = key.code.strip_prefix('F').and_then(|n| n.parse::<u8>().ok()).is_some_and(|n| n >= 13);
    if supported(&key.code) && (key.ctrl || key.alt || key.meta || function) { Some(key) } else { None }
}

#[tauri::command]
pub fn soundboard_hotkeys_bind(window: tauri::Window, hotkeys: Vec<Hotkey>, typing: Option<Vec<bool>>) -> BindInfo {
    let keys = hotkeys.into_iter().take(64).map(|key| usable(key, native::supported)).collect();
    // an older page does not send it: no key counts as typing (as before)
    let typing = typing.unwrap_or_default();
    state().lock().unwrap_or_else(|e| e.into_inner()).bind(window.label(), keys, typing, native::pressed)
}

/// The window's focused element is a text field (true) or not any more (false), see R6 above.
#[tauri::command]
pub fn soundboard_hotkeys_editing(window: tauri::Window, editing: bool) {
    state().lock().unwrap_or_else(|e| e.into_inner()).set_editing(window.label(), editing);
}

#[tauri::command]
pub async fn soundboard_hotkeys_wait(window: tauri::Window, after: u64, timeout_ms: Option<u64>) -> WaitAnswer {
    let label = window.label().to_string();
    let fallback = label.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let start = Instant::now();
        let limit = Duration::from_millis(timeout_ms.unwrap_or(25_000).min(25_000));
        let generation = state().lock().unwrap_or_else(|e| e.into_inner()).generation_of(&label);
        let mut owned: Option<Vec<bool>> = None;
        loop {
            let result = state().lock().unwrap_or_else(|e| e.into_inner()).poll(&label, generation, native::pressed);
            // the ownership changed while waiting: the page must know which keys it plays (Q12)
            let moved = owned.as_ref().is_some_and(|o| *o != result.bound);
            if generation == 0 || result.generation != generation || !result.presses.is_empty() || result.seq > after || moved || start.elapsed() >= limit { return result; }
            owned.get_or_insert_with(|| result.bound.clone());
            std::thread::sleep(Duration::from_millis(30));
        }
    }).await.unwrap_or_else(|_| {
        let lock = state().lock().unwrap_or_else(|e| e.into_inner());
        let generation = lock.generation_of(&fallback);
        let seq = lock.windows.get(&fallback).map_or(0, |b| b.seq);
        WaitAnswer { generation, seq, presses: Vec::new(), bound: Vec::new() }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashSet;

    fn key(code: &str) -> Hotkey {
        Hotkey { code: code.to_string(), ctrl: true, alt: false, shift: false, meta: false }
    }

    struct Keyboard(RefCell<HashSet<String>>);
    impl Keyboard {
        fn new() -> Self { Keyboard(RefCell::new(HashSet::new())) }
        fn set(&self, code: &str, down: bool) {
            if down { self.0.borrow_mut().insert(code.to_string()); } else { self.0.borrow_mut().remove(code); }
        }
        fn pressed(&self) -> impl Fn(&Hotkey) -> bool + '_ { move |k: &Hotkey| self.0.borrow().contains(&k.code) }
    }

    #[test]
    fn two_windows_keep_their_own_bindings() {
        let board = Keyboard::new();
        let mut reg = Registry::default();
        let a = reg.bind("main", vec![Some(key("KeyA"))], Vec::new(), board.pressed());
        let b = reg.bind("conn-2", vec![Some(key("KeyB"))], Vec::new(), board.pressed());
        assert_eq!(a.bound, vec![true]);
        assert_eq!(b.bound, vec![true]);
        board.set("KeyA", true);
        assert_eq!(reg.poll("main", a.generation, board.pressed()).presses, vec![0]);
        assert!(reg.poll("conn-2", b.generation, board.pressed()).presses.is_empty());
        // the first window's call ends: the second keeps its key
        reg.bind("main", Vec::new(), Vec::new(), board.pressed());
        assert_eq!(reg.poll("main", a.generation, board.pressed()).generation, 0);
        board.set("KeyB", true);
        assert_eq!(reg.poll("conn-2", b.generation, board.pressed()).presses, vec![0]);
    }

    #[test]
    fn a_shared_key_goes_to_the_window_that_bound_it_last_then_back() {
        let board = Keyboard::new();
        let mut reg = Registry::default();
        let first = reg.bind("main", vec![Some(key("KeyA"))], Vec::new(), board.pressed());
        let second = reg.bind("conn-2", vec![Some(key("KeyC")), Some(key("KeyA"))], Vec::new(), board.pressed());
        assert_eq!(second.bound, vec![true, true]);
        board.set("KeyA", true);
        assert!(reg.poll("main", first.generation, board.pressed()).presses.is_empty());
        assert_eq!(reg.poll("conn-2", second.generation, board.pressed()).presses, vec![1]);
        board.set("KeyA", false);
        // a re-bind of the first window does not steal the key
        let again = reg.bind("main", vec![Some(key("KeyA")), Some(key("KeyD"))], Vec::new(), board.pressed());
        assert_eq!(again.bound, vec![false, true]);
        // the lost key is still watched natively: the focused page leaves it to the poll
        assert_eq!(again.native, vec![true, true]);
        assert_eq!(again.path, "poll");
        // the second window closes: the first gets the key back
        reg.forget("conn-2");
        board.set("KeyA", true);
        assert_eq!(reg.poll("main", again.generation, board.pressed()).presses, vec![0]);
    }

    #[test]
    fn every_answer_tells_which_keys_the_window_owns_now() {
        let board = Keyboard::new();
        let mut reg = Registry::default();
        let first = reg.bind("main", vec![Some(key("KeyA"))], Vec::new(), board.pressed());
        assert_eq!(reg.poll("main", first.generation, board.pressed()).bound, vec![true]);
        // another window binds the same key later: it owns it now
        reg.bind("conn-2", vec![Some(key("KeyA"))], Vec::new(), board.pressed());
        assert_eq!(reg.poll("main", first.generation, board.pressed()).bound, vec![false]);
        reg.forget("conn-2");
        assert_eq!(reg.poll("main", first.generation, board.pressed()).bound, vec![true]);
    }

    #[test]
    fn a_stale_poll_sees_the_new_generation() {
        let board = Keyboard::new();
        let mut reg = Registry::default();
        let old = reg.bind("main", vec![Some(key("KeyA"))], Vec::new(), board.pressed());
        let new = reg.bind("main", vec![Some(key("KeyB"))], Vec::new(), board.pressed());
        assert_ne!(old.generation, new.generation);
        assert_eq!(reg.poll("main", old.generation, board.pressed()).generation, new.generation);
    }

    #[test]
    fn a_typing_key_plays_nothing_while_any_window_types_in_a_text_field() {
        let board = Keyboard::new();
        let mut reg = Registry::default();
        // Option + 1 types "¡" on macOS (typing), Control + 2 does not
        let typing = Hotkey { code: "Digit1".into(), ctrl: false, alt: true, shift: false, meta: false };
        let info = reg.bind("main", vec![Some(typing), Some(key("Digit2"))], vec![true, false], board.pressed());
        // the chat editor of another window (not in a call) has the focus
        reg.set_editing("conn-2", true);
        board.set("Digit1", true);
        board.set("Digit2", true);
        assert_eq!(reg.poll("main", info.generation, board.pressed()).presses, vec![1]);
        // still held when the editor loses the focus: no late press
        reg.set_editing("conn-2", false);
        assert!(reg.poll("main", info.generation, board.pressed()).presses.is_empty());
        board.set("Digit1", false);
        board.set("Digit2", false);
        reg.poll("main", info.generation, board.pressed());
        board.set("Digit1", true);
        assert_eq!(reg.poll("main", info.generation, board.pressed()).presses, vec![0]);
        // a closed window's editing state goes with it
        board.set("Digit1", false);
        reg.poll("main", info.generation, board.pressed());
        reg.set_editing("conn-3", true);
        reg.forget("conn-3");
        board.set("Digit1", true);
        assert_eq!(reg.poll("main", info.generation, board.pressed()).presses, vec![0]);
    }

    #[test]
    fn printable_keys_without_modifiers_are_never_bound() {
        let plain = Hotkey { code: "KeyA".into(), ctrl: false, alt: false, shift: true, meta: false };
        assert!(usable(plain, |_| true).is_none());
        assert!(usable(key("KeyA"), |_| true).is_some());
        let f13 = Hotkey { code: "F13".into(), ctrl: false, alt: false, shift: false, meta: false };
        assert!(usable(f13, |_| true).is_some());
    }
}
