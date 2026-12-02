//! Windows Agent Voice hotkey. Observes Ctrl + Left Win without consuming the keystrokes.
//! The parent receives only chord transitions, never individual key events.

#[cfg(any(test, windows))]
#[derive(Default)]
struct Chord {
    pressed: [bool; 3],
}

#[cfg(any(test, windows))]
impl Chord {
    fn active(&self) -> bool {
        (self.pressed[0] || self.pressed[1]) && self.pressed[2]
    }

    fn set_key(&mut self, index: usize, down: bool) -> Option<bool> {
        let was_active = self.active();
        self.pressed[index] = down;
        let active = self.active();
        (active != was_active).then_some(active)
    }
}

#[cfg(windows)]
mod windows_shortcut {
    use super::Chord;
    use std::{cell::RefCell, io::Write};
    use windows::Win32::{
        Foundation::{HINSTANCE, LPARAM, LRESULT, WPARAM},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Input::KeyboardAndMouse::{VK_LCONTROL, VK_LWIN, VK_RCONTROL},
            WindowsAndMessaging::{
                CallNextHookEx, GetMessageW, SetWindowsHookExW, UnhookWindowsHookEx, HC_ACTION,
                KBDLLHOOKSTRUCT, LLKHF_UP, MSG, WH_KEYBOARD_LL,
            },
        },
    };

    const KEYS: [u32; 3] = [VK_LCONTROL.0 as u32, VK_RCONTROL.0 as u32, VK_LWIN.0 as u32];

    thread_local! {
        static CHORD: RefCell<Chord> = RefCell::new(Chord::default());
    }

    fn send(line: &[u8]) {
        let mut stdout = std::io::stdout().lock();
        if stdout.write_all(line).and_then(|_| stdout.flush()).is_err() {
            std::process::exit(0);
        }
    }

    unsafe extern "system" fn keyboard(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code == HC_ACTION as i32 {
            // WH_KEYBOARD_LL supplies a valid KBDLLHOOKSTRUCT only for HC_ACTION.
            let event = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
            if let Some(index) = KEYS.iter().position(|key| *key == event.vkCode) {
                let down = event.flags.0 & LLKHF_UP.0 == 0;
                if let Some(active) = CHORD.with(|chord| chord.borrow_mut().set_key(index, down)) {
                    send(if active { b"down\n" } else { b"up\n" });
                }
            }
        }
        // The same chord is allowed to reach the user's dictation application.
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }

    pub fn run() -> windows::core::Result<()> {
        // Exit when Electron closes the parent end of the pipe, including on a crash.
        std::thread::spawn(|| {
            use std::io::Read;
            let _ = std::io::stdin().read(&mut [0]);
            std::process::exit(0);
        });

        unsafe {
            let module = GetModuleHandleW(None)?;
            let hook =
                SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), Some(HINSTANCE(module.0)), 0)?;
            send(b"bound\nup\n");
            let mut message = MSG::default();
            while GetMessageW(&mut message, None, 0, 0).0 > 0 {}
            UnhookWindowsHookEx(hook)?;
        }
        Ok(())
    }
}

#[cfg(windows)]
fn main() {
    if windows_shortcut::run().is_err() {
        println!("error bind-failed");
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    std::process::exit(1);
}

#[cfg(test)]
mod tests {
    use super::Chord;

    #[test]
    fn short_taps_and_repeats_report_only_chord_edges() {
        let mut chord = Chord::default();
        assert_eq!(chord.set_key(0, true), None);
        assert_eq!(chord.set_key(2, true), Some(true));
        assert_eq!(chord.set_key(2, true), None);
        assert_eq!(chord.set_key(2, false), Some(false));
        assert_eq!(chord.set_key(0, false), None);
        assert_eq!(chord.set_key(2, true), None);
        assert_eq!(chord.set_key(0, true), Some(true));
        assert_eq!(chord.set_key(1, true), None);
        assert_eq!(chord.set_key(0, false), None);
        assert_eq!(chord.set_key(1, false), Some(false));
    }
}
