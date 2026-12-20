//! The desktop guard: a test that drives real input or opens real windows
//! holds a [`DesktopGuard`] as its first statement and leaves the desktop as
//! it found it, or fails with `TEST LEAK`. The test files that share one
//! desktop include this file as a module (`#[path = "support/desktop_guard.rs"]`).

#![allow(dead_code)]

use std::thread;
use std::time::{Duration, Instant};

use enigo::{Direction, Enigo, Keyboard, Mouse, Settings};

use docent_desktop_lib::capture::win32_bindings::HWND;

/// Asks the system to put `hwnd` in front, the way that is not refused when
/// this process is not itself in front. Whether it took is the caller's to
/// read.
pub fn ask_for_foreground(hwnd: HWND) {
    use docent_desktop_lib::capture::win32_bindings::{AttachThreadInput, GetCurrentThreadId};
    use docent_desktop_lib::capture::win32_bindings::{
        BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow,
    };
    unsafe {
        let our_thread = GetCurrentThreadId();
        let fg = GetForegroundWindow();
        let fg_thread = GetWindowThreadProcessId(fg, None);
        let attached = fg_thread != 0 && fg_thread != our_thread;
        if attached {
            let _ = AttachThreadInput(our_thread, fg_thread, true);
        }
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        if attached {
            let _ = AttachThreadInput(our_thread, fg_thread, false);
        }
    }
}

/// The title of `hwnd`, as far as 255 characters.
pub fn window_title(hwnd: HWND) -> String {
    use docent_desktop_lib::capture::win32_bindings::GetWindowTextW;
    let mut title = [0u16; 256];
    let len = unsafe { GetWindowTextW(hwnd, windows_core::PWSTR(title.as_mut_ptr()), 256) };
    String::from_utf16_lossy(&title[..len.max(0) as usize])
}

/// Whether the system holds `hwnd` hidden though it counts as shown
/// ("cloaked"), or `None` where that could not be read.
fn is_cloaked(hwnd: HWND) -> Option<bool> {
    windows_core::link!("dwmapi.dll" "system" fn DwmGetWindowAttribute(hwnd : HWND, attribute : u32, value : *mut core::ffi::c_void, size : u32) -> i32);
    /// `DWMWA_CLOAKED`.
    const CLOAKED: u32 = 14;
    let mut cloaked = 0u32;
    let read =
        unsafe { DwmGetWindowAttribute(hwnd, CLOAKED, (&mut cloaked as *mut u32).cast(), 4) };
    (read >= 0).then_some(cloaked != 0)
}

/// A window's class name; empty where it has none to give.
fn class_of(hwnd: HWND) -> String {
    use docent_desktop_lib::capture::win32_bindings::GetClassNameW;
    let mut class = [0u16; 256];
    let len = unsafe { GetClassNameW(hwnd, windows_core::PWSTR(class.as_mut_ptr()), 256) };
    String::from_utf16_lossy(&class[..len.max(0) as usize])
}

/// Whether a window of this class, in another program, is shown and hidden by
/// where the pointer rests and not by anything a test opened: the system's
/// tooltip control (`tooltips_class32`) and the shadow the system draws
/// under a pop-up (`SysShadow`). The guard puts the pointer back where the test found it,
/// and what the program under it shows for that is not the test's (seen on
/// docent#1144: a shadow left shown at a place the test never touched).
pub fn comes_and_goes_by_itself(class: &str) -> bool {
    matches!(class, "tooltips_class32" | "SysShadow")
}

/// A window that differs from when the guard was made: its handle, whether
/// it is of this process, and its class.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seen {
    pub hwnd: isize,
    pub own: bool,
    pub class: String,
}

/// What [`sort_out`] makes of the windows that differ.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SortedOut {
    /// Shown now and not before, of this process: each is a leak.
    pub own: Vec<Seen>,
    /// Shown now and not before, of another process, and counted.
    pub others: Vec<Seen>,
    /// Shown before, still there and not shown now, and counted.
    pub gone: Vec<Seen>,
    /// Of another process and of a class that comes and goes by itself
    /// ([`comes_and_goes_by_itself`]): not counted, shown or hidden.
    pub passed_over: Vec<Seen>,
}

/// Sorts the windows shown now and not before (`new`) and those shown before
/// and hidden now (`hidden`) into what the guard counts and what it passes
/// over. A window of this process is always counted.
pub fn sort_out(new: Vec<Seen>, hidden: Vec<Seen>) -> SortedOut {
    let mut sorted = SortedOut::default();
    for seen in new {
        if seen.own {
            sorted.own.push(seen);
        } else if comes_and_goes_by_itself(&seen.class) {
            sorted.passed_over.push(seen);
        } else {
            sorted.others.push(seen);
        }
    }
    for seen in hidden {
        if !seen.own && comes_and_goes_by_itself(&seen.class) {
            sorted.passed_over.push(seen);
        } else {
            sorted.gone.push(seen);
        }
    }
    sorted
}

/// A window by its handle, class, title and process, and whether the system holds it
/// hidden though it counts as shown ("cloaked", as a closed Start menu is),
/// for a failure message that has to say which window was in the way.
pub fn describe_window(hwnd: HWND) -> String {
    let cloaked = match is_cloaked(hwnd) {
        None => "unknown",
        Some(false) => "no",
        Some(true) => "yes",
    };
    let mut rect = docent_desktop_lib::capture::win32_bindings::RECT::default();
    let (visible, has_rect) = unsafe {
        (
            docent_desktop_lib::capture::win32_bindings::IsWindowVisible(hwnd).as_bool(),
            docent_desktop_lib::capture::win32_bindings::GetWindowRect(hwnd, &mut rect).as_bool(),
        )
    };
    let mut process = 0u32;
    unsafe {
        docent_desktop_lib::capture::win32_bindings::GetWindowThreadProcessId(
            hwnd,
            Some(&mut process),
        )
    };
    format!(
        "window {:#x}, class {:?}, title {:?}, process {}, cloaked {}, visible {}, at {}",
        hwnd.0 as usize,
        class_of(hwnd),
        window_title(hwnd),
        process,
        cloaked,
        if visible { "yes" } else { "no" },
        if has_rect {
            format!(
                "{},{} to {},{}",
                rect.left, rect.top, rect.right, rect.bottom
            )
        } else {
            "unknown".to_string()
        },
    )
}

/// Every top-level window, shown or not, in the system's top-to-bottom
/// order.
fn top_level_windows() -> Vec<HWND> {
    use docent_desktop_lib::capture::win32_bindings::{EnumWindows, LPARAM};
    unsafe extern "system" fn collect(hwnd: HWND, found: LPARAM) -> windows_core::BOOL {
        let found = &mut *(found.0 as *mut Vec<HWND>);
        found.push(hwnd);
        true.into()
    }
    let mut found: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(collect), LPARAM(&mut found as *mut Vec<HWND> as isize));
    }
    found
}

/// The top-level windows a person could see now: shown, not cloaked, and
/// with an area.
fn windows_on_the_desktop() -> std::collections::BTreeSet<isize> {
    use docent_desktop_lib::capture::win32_bindings::{GetWindowRect, IsWindowVisible, RECT};
    top_level_windows()
        .into_iter()
        .filter(|&hwnd| unsafe {
            let mut rect = RECT::default();
            IsWindowVisible(hwnd).as_bool()
                && is_cloaked(hwnd) != Some(true)
                && GetWindowRect(hwnd, &mut rect).as_bool()
                && rect.right > rect.left
                && rect.bottom > rect.top
        })
        .map(|hwnd| hwnd.0 as isize)
        .collect()
}

/// Every shown top-level window, cloaked or not, each as [`describe_window`]
/// describes it, in the system's top-to-bottom order: for a setup failure
/// that has to say which windows there were.
pub fn describe_shown_windows() -> Vec<String> {
    use docent_desktop_lib::capture::win32_bindings::IsWindowVisible;
    top_level_windows()
        .into_iter()
        .filter(|&hwnd| unsafe { IsWindowVisible(hwnd) }.as_bool())
        .map(describe_window)
        .collect()
}

/// The modifier keys and mouse buttons the system holds as pressed now, by
/// name.
fn keys_held_down() -> Vec<&'static str> {
    use docent_desktop_lib::capture::win32_bindings::GetAsyncKeyState;
    [
        (0x10, "Shift"),
        (0x11, "Ctrl"),
        (0x12, "Alt"),
        (0x5B, "left Win"),
        (0x5C, "right Win"),
        (0x01, "left mouse button"),
        (0x02, "right mouse button"),
        (0x04, "middle mouse button"),
    ]
    .into_iter()
    .filter(|&(code, _)| unsafe { GetAsyncKeyState(code) } < 0)
    .map(|(_, name)| name)
    .collect()
}

/// Closes a window of this process from whichever thread the guard is
/// dropped on: the close message reaches the thread that owns the window,
/// which destroys it. Waits up to two seconds for that thread to answer.
fn close_own_window(hwnd: HWND) {
    use docent_desktop_lib::capture::win32_bindings::{
        SendMessageTimeoutW, LPARAM, SMTO_ABORTIFHUNG, WM_CLOSE, WPARAM,
    };
    unsafe {
        let _ = SendMessageTimeoutW(
            hwnd,
            WM_CLOSE as u32,
            WPARAM(0),
            LPARAM(0),
            SMTO_ABORTIFHUNG as u32,
            2000,
            None,
        );
    }
}

/// A test that holds one as its first statement leaves the desktop as it
/// found it, or fails.
///
/// The tests of a file run one at a time in one process, and every file's
/// process shares one desktop, so what
/// one leaves behind is what the next starts on: a window over the next
/// test's window (docent#1012) or a key still held. When the test ends without a failure of its own, the guard
/// fails it, with `TEST LEAK`, if
///
/// - a window of this process that was not there before is still shown,
/// - after three seconds, any other window that was not there before is
///   still shown, or a window that was shown before still exists and is
///   not shown, or
/// - a modifier key or a mouse button is still held down.
///
/// A window of another process of class `tooltips_class32` or `SysShadow`
/// is counted in neither direction ([`comes_and_goes_by_itself`]); the guard
/// prints the ones it passed over when it ends.
///
/// The three seconds are also what keeps the next test from starting on a
/// desktop that is still on its way back: the guard returns when the
/// windows are as they were.
///
/// It also makes the test's own start: the desktop itself is put in front
/// before the windows are counted, so no test starts under a system surface
/// an earlier one left in front.
///
/// At the end, failed or not, it first puts back what it can, so the next
/// test does not pay: it moves the mouse pointer back to where it was, puts
/// the desktop in front again, releases the held keys and closes the
/// windows of this process.
pub struct DesktopGuard {
    before: std::collections::BTreeSet<isize>,
    /// Where the mouse pointer was.
    pointer: (i32, i32),
    /// The window that was in front before the guard put the desktop there.
    front: isize,
}

/// Puts the desktop itself in front, as a click on it does, and waits up to
/// a second for that. A test starts and ends here, so none starts under a
/// taskbar, a Start menu or a tray pop-up that an earlier test left in front
/// (the taskbar in front stays above every window and shows its pop-ups).
pub fn put_the_desktop_in_front() {
    use docent_desktop_lib::capture::win32_bindings::GetForegroundWindow;
    windows_core::link!("user32.dll" "system" fn GetShellWindow() -> HWND);
    unsafe {
        let desktop = GetShellWindow();
        if desktop.0.is_null() || GetForegroundWindow() == desktop {
            return;
        }
        ask_for_foreground(desktop);
        let asked = Instant::now();
        while GetForegroundWindow() != desktop && asked.elapsed() < Duration::from_secs(1) {
            thread::sleep(Duration::from_millis(50));
        }
    }
}

/// The mouse pointer's place on the screen, read and set without input:
/// the application itself binds neither call, so the tests declare them.
fn pointer_place() -> (i32, i32) {
    use docent_desktop_lib::capture::win32_bindings::POINT;
    windows_core::link!("user32.dll" "system" fn GetCursorPos(point : *mut POINT) -> windows_core::BOOL);
    let mut point = POINT { x: 0, y: 0 };
    unsafe {
        let _ = GetCursorPos(&mut point);
    }
    (point.x, point.y)
}

fn put_pointer_at(place: (i32, i32)) {
    windows_core::link!("user32.dll" "system" fn SetCursorPos(x : i32, y : i32) -> windows_core::BOOL);
    unsafe {
        let _ = SetCursorPos(place.0, place.1);
    }
}

impl DesktopGuard {
    pub fn new() -> Self {
        let front = unsafe {
            docent_desktop_lib::capture::win32_bindings::GetForegroundWindow().0 as isize
        };
        put_the_desktop_in_front();
        Self {
            before: windows_on_the_desktop(),
            pointer: pointer_place(),
            front,
        }
    }

    /// The windows shown now that were not shown before, as those of this
    /// process and those of others, and the windows shown before that still
    /// exist and are not shown now, as [`sort_out`] counts them.
    fn difference(&self) -> (Vec<HWND>, Vec<HWND>, Vec<HWND>) {
        let sorted = self.sorted_out();
        let handles = |windows: Vec<Seen>| -> Vec<HWND> {
            windows
                .into_iter()
                .map(|seen| HWND(seen.hwnd as *mut _))
                .collect()
        };
        (
            handles(sorted.own),
            handles(sorted.others),
            handles(sorted.gone),
        )
    }

    /// Every window that differs from when the guard was made, sorted by
    /// [`sort_out`].
    fn sorted_out(&self) -> SortedOut {
        use docent_desktop_lib::capture::win32_bindings::{GetWindowThreadProcessId, IsWindow};
        let seen = |&hwnd: &isize| {
            let handle = HWND(hwnd as *mut _);
            let mut process = 0u32;
            unsafe { GetWindowThreadProcessId(handle, Some(&mut process)) };
            Seen {
                hwnd,
                own: process == std::process::id(),
                class: class_of(handle),
            }
        };
        let now = windows_on_the_desktop();
        let new = now.difference(&self.before).map(seen).collect();
        let hidden = self
            .before
            .difference(&now)
            // A window that no longer exists is not counted: tooltips and
            // notices of other programs come and go by themselves.
            .filter(|&&hwnd| unsafe { IsWindow(Some(HWND(hwnd as *mut _))).as_bool() })
            .map(seen)
            .collect();
        sort_out(new, hidden)
    }

    /// Teardown for a test that opened one of the system's own surfaces (the
    /// Start menu, a taskbar or tray pop-up): presses Escape, for up to five
    /// seconds, until the windows of other processes are as they were when
    /// the guard was made. Called after the capture has stopped, so the keys
    /// are not part of what the test reads. What is still different after
    /// that, the guard reports when it is dropped.
    pub fn close_what_the_system_opened(&self, enigo: &mut Enigo) {
        let waited = Instant::now();
        loop {
            let (_, others, gone) = self.difference();
            if (others.is_empty() && gone.is_empty()) || waited.elapsed() >= Duration::from_secs(5)
            {
                return;
            }
            eprintln!("[desktop guard] pressing Escape to close what the system opened");
            let _ = enigo.key(enigo::Key::Escape, Direction::Click);
            thread::sleep(Duration::from_millis(500));
        }
    }
}

impl Drop for DesktopGuard {
    fn drop(&mut self) {
        let mut leaks: Vec<String> = Vec::new();

        // Nearly every test moves the pointer, and where it rests decides
        // which tooltips and hover pop-ups the next test starts under. It is
        // put back, not counted as a leak.
        put_pointer_at(self.pointer);

        // The same goes for the window in front.
        put_the_desktop_in_front();

        let held = keys_held_down();
        if !held.is_empty() {
            leaks.push(format!("held down: {}", held.join(", ")));
            if let Ok(mut enigo) = Enigo::new(&Settings::default()) {
                for key in [
                    enigo::Key::Shift,
                    enigo::Key::Control,
                    enigo::Key::Alt,
                    enigo::Key::Meta,
                ] {
                    let _ = enigo.key(key, Direction::Release);
                }
                for button in [
                    enigo::Button::Left,
                    enigo::Button::Right,
                    enigo::Button::Middle,
                ] {
                    let _ = enigo.button(button, Direction::Release);
                }
            }
        }

        // A window on its way out is given time to go; one of this process
        // has no such excuse, the test's own teardown has run by now.
        let (own, _, _) = self.difference();
        for &hwnd in &own {
            leaks.push(format!(
                "left shown by this process: {}",
                describe_window(hwnd)
            ));
            close_own_window(hwnd);
        }
        let waited = Instant::now();
        let (others, gone) = loop {
            let (_, others, gone) = self.difference();
            if (others.is_empty() && gone.is_empty()) || waited.elapsed() >= Duration::from_secs(3)
            {
                break (others, gone);
            }
            thread::sleep(Duration::from_millis(100));
        };
        for hwnd in others {
            leaks.push(format!("left shown: {}", describe_window(hwnd)));
        }
        for hwnd in gone {
            leaks.push(format!("no longer shown: {}", describe_window(hwnd)));
        }
        // Said, so a sighting shows whose window it was; not a leak.
        for seen in self.sorted_out().passed_over {
            eprintln!(
                "[desktop guard] not counted, another program's tooltip or shadow: {}",
                describe_window(HWND(seen.hwnd as *mut _))
            );
        }

        if !leaks.is_empty() && thread::panicking() {
            // The test has failed already; what it left is still said.
            eprintln!(
                "[desktop guard] the failed test also left:\n  {}",
                leaks.join("\n  ")
            );
        }
        if !leaks.is_empty() && !thread::panicking() {
            let front =
                unsafe { docent_desktop_lib::capture::win32_bindings::GetForegroundWindow() };
            leaks.push(format!("in front now: {}", describe_window(front)));
            leaks.push(format!(
                "in front before the test: {}",
                describe_window(HWND(self.front as *mut _))
            ));
            panic!(
                "TEST LEAK: the test did not leave the desktop as it found it:\n  {}",
                leaks.join("\n  ")
            );
        }
    }
}
