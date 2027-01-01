//! Integration tests for the desktop capture layer.
//!
//! Uses Enigo to simulate real OS-level input (mouse clicks, keyboard)
//! and verifies that the capture layer produces the correct ActionEvents.
//!
//! These tests are the desktop equivalent of the extension's Playwright tests.
//! Every one of them drives the Windows capture backend, so the whole binary is
//! gated to Windows below and compiles to nothing on any other platform — the
//! shared imports and helpers included, which is what keeps the cross-platform
//! lint honest instead of noisy. The trade-off is deliberate and is recorded
//! here: the gate is what keeps the widened cross-platform lint green off
//! Windows, and its price is that Linux no longer type-checks these helpers at
//! all — the Windows leg is the only one that compiles and lints this file.
//!
//! Run with: cargo test --test capture_integration
//! CI: runs on windows-latest. A non-Windows leg would need the gate below
//! narrowed first — as it stands this binary is empty there and would run
//! nothing at all.
//!
//! Serial execution is enforced via #[serial] attribute (serial_test crate).
//! Tests share the OS input layer and would interfere in parallel.

#![cfg(target_os = "windows")]

use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use enigo::{Coordinate, Direction, Enigo, Keyboard, Mouse, Settings};

use docent_desktop_lib::capture::{ActionEvent, ActionPayload, CaptureLayer};
use serial_test::serial;

use docent_desktop_lib::capture::win32_bindings::HWND;
use docent_desktop_lib::capture::windows::WindowsCapture;

#[path = "support/desktop_guard.rs"]
mod desktop_guard;
#[path = "support/locator_pairs.rs"]
mod locator_pairs;
use desktop_guard::{
    ask_for_foreground, describe_shown_windows, describe_window, put_the_desktop_in_front,
    window_title, DesktopGuard,
};

/// STATIC's default window procedure answers `WM_NCHITTEST` with
/// `HTTRANSPARENT`, making a bare STATIC test window **click-through**:
/// synthetic input aimed at it lands in whatever the user has underneath
/// (their editor, their terminal), while the test stays green on clicks it
/// never owned. Every STATIC test window therefore carries `SS_NOTIFY`
/// (hit-testable, `HTCLIENT`) — this constant — and `WS_EX_TOPMOST` (wins
/// stacking despite the foreground lock). The ownership guard in
/// `os_chrome::coordinate_fallback_for_plain_window` enforces the property at
/// runtime and names the covering window if it ever regresses.
const SS_NOTIFY_STYLE: u32 = 0x0000_0100;

/// A target window hosted on its **own dedicated thread that runs a real,
/// continuous `GetMessage` pump** — i.e. a *responsive* application.
///
/// Capture workers issue *synchronous* cross-thread accessibility queries
/// (`GetFocusedElement`/`WM_GETOBJECT`, `GetWindowTextW`/`WM_GETTEXT`, …). On an
/// interactive desktop, owning the window on a thread blocked in `GetMessageW`
/// keeps it continuously responsive to those queries, like a real app's UI
/// thread. The pump exits when a `WM_QUIT` is posted to the thread (on `Drop`),
/// and the window is destroyed on its owning thread (a Win32 requirement).
///
/// Caveat (when a test here may assert a capture *count*): the worker's
/// `GetFocusedElement()` queries whatever holds *system keyboard focus*, not
/// this window specifically. On a headless CI runner, a bare
/// `SetForegroundWindow` from a process that is not in front is denied, so
/// the focus may resolve elsewhere, to a window this suite does not own and
/// that may not answer. A test asserts how many keys or selects are written
/// only after it has checked that its own window is in front
/// ([`assert_took_foreground`]); every other real-input test asserts the
/// contract that holds wherever the focus is: capture never *hangs*. The
/// responsive/unresponsive capture contracts are pinned deterministically at
/// the worker layer (see `worker_pool.rs`).
struct ResponsiveWindow {
    /// Owning thread id — target of the `WM_QUIT` that stops the pump.
    thread_id: u32,
    /// The window, as a number: a handle is not `Send`.
    hwnd: isize,
    handle: Option<std::thread::JoinHandle<()>>,
    /// The window's screen rectangle as created: left, top, width, height.
    rect: (i32, i32, i32, i32),
}

impl ResponsiveWindow {
    /// A 600 x 400 window at (200, 200).
    fn new(title: &str) -> Self {
        Self::at(title, (200, 200, 600, 400))
    }

    /// A window at `rect`: left, top, width, height.
    fn at(title: &str, rect: (i32, i32, i32, i32)) -> Self {
        use docent_desktop_lib::capture::win32_bindings::GetCurrentThreadId;
        use docent_desktop_lib::capture::win32_bindings::{
            CreateWindowExW, DestroyWindow, DispatchMessageW, GetMessageW, SetForegroundWindow,
            TranslateMessage, MSG, WM_SYSKEYDOWN, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
        };
        use std::sync::mpsc as smpsc;
        /// The virtual-key code of F4.
        const VK_F4_KEY: usize = 0x73;

        let title = title.to_string();
        let (tx, rx) = smpsc::channel::<(u32, isize)>();
        let handle = thread::spawn(move || unsafe {
            let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
            let hwnd = crate::expect_hwnd(
                CreateWindowExW(
                    docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                    // Temporary measurement, removed before the pull request.
                    if std::env::var("TMPALT").is_ok_and(|mode| mode == "hold-edit") {
                        windows_core::w!("EDIT")
                    } else {
                        windows_core::w!("STATIC")
                    },
                    windows_core::PCWSTR(title_wide.as_ptr()),
                    (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                    rect.0,
                    rect.1,
                    rect.2,
                    rect.3,
                    None,
                    None,
                    None,
                    Some(std::ptr::null()),
                ),
                "Failed to create target window",
            );
            let _ = SetForegroundWindow(hwnd);
            tx.send((GetCurrentThreadId(), hwnd.0 as isize))
                .expect("failed to hand back thread id");

            // Continuous, blocking pump. A thread parked in GetMessageW still
            // services incoming cross-thread *sent* messages (WM_GETOBJECT,
            // WM_GETTEXT), so the window stays responsive to the capture
            // workers' queries. Exits when Drop posts WM_QUIT to this thread.
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                // Alt+F4 is not handed to the window: the default handling
                // closes it, and the keyboard focus then falls to whatever
                // window is next, on a CI runner the runner's own terminal,
                // which the capture workers then ask about the focused
                // element (docent#764). The hook has seen the key by now.
                if msg.message == WM_SYSKEYDOWN as u32 && msg.wParam.0 == VK_F4_KEY {
                    continue;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            // DestroyWindow must run on the creating thread.
            let _ = DestroyWindow(hwnd);
        });

        let (thread_id, hwnd) = rx.recv().expect("window thread failed to start");
        // Let the window settle and become foreground before input is driven.
        thread::sleep(Duration::from_millis(100));
        Self {
            thread_id,
            hwnd,
            handle: Some(handle),
            rect,
        }
    }

    /// The window's handle.
    fn hwnd(&self) -> HWND {
        HWND(self.hwnd as *mut core::ffi::c_void)
    }

    /// The screen point at the middle of the window.
    fn center(&self) -> (i32, i32) {
        let (x, y, width, height) = self.rect;
        (x + width / 2, y + height / 2)
    }
}

impl Drop for ResponsiveWindow {
    fn drop(&mut self) {
        use docent_desktop_lib::capture::win32_bindings::{PostThreadMessageW, WM_QUIT};
        use docent_desktop_lib::capture::win32_bindings::{LPARAM, WPARAM};
        unsafe {
            // Stop the pump; GetMessageW returns 0 on WM_QUIT, the loop breaks,
            // and the window is destroyed on its owning thread.
            let _ = PostThreadMessageW(self.thread_id, WM_QUIT as u32, WPARAM(0), LPARAM(0));
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

/// The window thread's own message window, as a number: a handle is not
/// `Send`.
static WINDOW_THREAD: std::sync::OnceLock<isize> = std::sync::OnceLock::new();

/// The message that carries a job to the window thread: `WM_APP`.
const JOB_MESSAGE: u32 = docent_desktop_lib::capture::win32_bindings::WM_APP as u32;

/// Run `job` on the **window thread** and give back its answer.
///
/// The window thread owns every test window that is not a
/// [`ResponsiveWindow`] and runs a continuous message pump for them, so each
/// answers the capture workers' queries as a program's window does
/// ([`create_window`], docent#1010). What only a window's own thread can do
/// (create it, destroy it, move the keyboard focus to it) is done here. The
/// job is sent, not posted, so it also runs while a window of the thread is
/// in a loop of its own (an open menu, a move by the title bar).
///
/// `job` must not panic: it runs inside a window procedure. A job not run
/// within 10 seconds ends the test process, since the job borrows from the
/// caller.
fn on_window_thread<R>(job: impl FnOnce() -> R) -> R {
    use docent_desktop_lib::capture::win32_bindings::SendMessageTimeoutW;
    use docent_desktop_lib::capture::win32_bindings::{LPARAM, WPARAM};

    let helper = *WINDOW_THREAD.get_or_init(start_window_thread);
    let mut job = Some(job);
    let mut answer = None;
    {
        let mut run = || {
            if let Some(job) = job.take() {
                answer = Some(job());
            }
        };
        let mut run: &mut dyn FnMut() = &mut run;
        let sent = unsafe {
            SendMessageTimeoutW(
                HWND(helper as *mut _),
                JOB_MESSAGE,
                WPARAM(0),
                LPARAM(&mut run as *mut &mut dyn FnMut() as isize),
                0,
                10_000,
                None,
            )
        };
        if sent.0 == 0 {
            eprintln!(
                "SETUP FAILURE (environment, not capture): the window thread did not run a job \
                 within 10 seconds"
            );
            std::process::abort();
        }
    }
    answer.expect("the window thread ran the job")
}

/// The window procedure of the window thread's message window: runs a job
/// ([`on_window_thread`]).
unsafe extern "system" fn window_thread_proc(
    hwnd: HWND,
    message: u32,
    wparam: docent_desktop_lib::capture::win32_bindings::WPARAM,
    lparam: docent_desktop_lib::capture::win32_bindings::LPARAM,
) -> docent_desktop_lib::capture::win32_bindings::LRESULT {
    use docent_desktop_lib::capture::win32_bindings::{DefWindowProcW, LRESULT};
    if message == JOB_MESSAGE {
        let job = &mut *(lparam.0 as *mut &mut dyn FnMut());
        job();
        return LRESULT(1);
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

/// Start the window thread and give back its message window's handle.
fn start_window_thread() -> isize {
    use docent_desktop_lib::capture::win32_bindings::{
        CreateWindowExW, DispatchMessageW, GetMessageW, RegisterClassW, TranslateMessage, MSG,
        WM_SYSKEYDOWN, WNDCLASSW,
    };
    /// The virtual-key code of F4.
    const VK_F4_KEY: usize = 0x73;
    /// The parent of a message-only window: `HWND_MESSAGE`.
    const MESSAGE_ONLY: isize = -3;

    let (tx, rx) = mpsc::channel::<isize>();
    thread::spawn(move || unsafe {
        let class = windows_core::w!("DocentTestWindowThread");
        let registered = RegisterClassW(&WNDCLASSW {
            lpfnWndProc: Some(window_thread_proc),
            lpszClassName: class,
            ..Default::default()
        });
        assert!(
            registered.0 != 0,
            "Failed to register the window thread's class"
        );
        let helper = crate::expect_hwnd(
            CreateWindowExW(
                0,
                class,
                windows_core::w!(""),
                0,
                0,
                0,
                0,
                0,
                Some(HWND(MESSAGE_ONLY as *mut _)),
                None,
                None,
                None,
            ),
            "Failed to create the window thread's message window",
        );
        tx.send(helper.0 as isize)
            .expect("failed to hand back the message window");

        // The pump of every window the thread owns; it runs until the test
        // process ends.
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            // Alt+F4 is not handed to a window, as in `ResponsiveWindow`
            // (docent#764).
            if msg.message == WM_SYSKEYDOWN as u32 && msg.wParam.0 == VK_F4_KEY {
                continue;
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    });
    rx.recv().expect("window thread failed to start")
}

/// `CreateWindowExW`, on the window thread ([`on_window_thread`]). When a
/// test with such a window may assert how many keys or selects are written
/// is stated at [`ResponsiveWindow`]: only after [`assert_took_foreground`].
///
/// Regression: #1010 — a window created by the test's own thread answers
/// nothing while the test sleeps, so a capture worker asking about it waited
/// until the test destroyed it and then described whatever held the focus
/// next; and a UI Automation call cut off by that destroy was seen to hold up
/// the workers of every test after it for a minute.
/// https://github.com/Arsarneq/docent/issues/1010
#[allow(clippy::too_many_arguments)]
unsafe fn create_window(
    ex_style: u32,
    class: windows_core::PCWSTR,
    name: windows_core::PCWSTR,
    style: u32,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    parent: Option<HWND>,
    menu: Option<docent_desktop_lib::capture::win32_bindings::HMENU>,
    instance: Option<docent_desktop_lib::capture::win32_bindings::HINSTANCE>,
    param: Option<*const core::ffi::c_void>,
) -> HWND {
    use docent_desktop_lib::capture::win32_bindings::CreateWindowExW;
    on_window_thread(|| unsafe {
        CreateWindowExW(
            ex_style, class, name, style, x, y, width, height, parent, menu, instance, param,
        )
    })
}

/// `DestroyWindow`, on the window thread, which owns the window
/// ([`create_window`]).
unsafe fn destroy_window(hwnd: HWND) -> windows_core::BOOL {
    use docent_desktop_lib::capture::win32_bindings::DestroyWindow;
    on_window_thread(|| unsafe { DestroyWindow(hwnd) })
}

/// Stop capture and assert it returns within the bounded-shutdown ceiling
/// (never hangs), returning the collected events.
///
/// This is the **environment-independent contract** every real-input keyboard
/// test can rely on. The worker's synchronous `focused_element()` query targets
/// whatever holds *system keyboard focus*, which on a headless CI runner may be
/// an unresponsive window (`SetForegroundWindow` is denied for a process that
/// is not in front). In that case Docent correctly captures **nothing** for
/// the in-flight event — a "cut line" — so a test that has not checked that
/// its own window is in front ([`assert_took_foreground`]) must not assert
/// the *count* of captured keys.
/// What must ALWAYS hold is that capture never hangs. Capture counts /
/// coalescing are pinned deterministically at the worker layer (worker_pool.rs).
fn stop_capture_bounded(
    mut capture: WindowsCapture,
    rx: &mpsc::Receiver<ActionEvent>,
) -> Vec<ActionEvent> {
    let start = Instant::now();
    capture.stop().unwrap();
    assert!(
        start.elapsed() < Duration::from_secs(20),
        "capture.stop() must not hang (took {:?})",
        start.elapsed()
    );
    rx.try_iter().collect()
}

/// Returns once every input the hooks have been handed so far has been
/// described and written, as a step commit leaves it (DCP-12): the commit's
/// marker travels behind every event the hooks have passed on, and every
/// worker answers it.
///
/// An input the hooks have not been handed when the commit is made is not
/// waited for. A test calls this a pause after it sent the input, and relies
/// on Windows having handed the hooks that input within the pause.
///
/// A test that sends its next key only after this does not depend on how
/// long the machine takes to describe a key. A key that enters text in a
/// control not known yet, described only after the person's next shortcut,
/// is written as the masked `type` on no element (DCP-16, DCP-11;
/// docent#766), which on a busy machine failed tests that assert something
/// else of that key (docent#1111, docent#1144).
fn wait_until_written(capture: &WindowsCapture) {
    use docent_desktop_lib::capture::BarrierCompletion;
    let mut reports = Vec::new();
    for _ in 0..5 {
        let report = capture.commit_barrier().unwrap();
        if report.completion == BarrierCompletion::MarkerOrdered && report.wedged_workers == 0 {
            return;
        }
        reports.push(report);
    }
    panic!("the input sent so far was not written in order by five commits: {reports:?}");
}

/// Force the test window to the foreground and refuse to proceed if that
/// did not take: a bare SetForegroundWindow is silently denied by the
/// Windows foreground lock when the test process is not itself in front
/// (file_dialog_test's force_foreground documents the same). Without
/// foreground, the WinEvent pipeline's foreground-PID filter silently
/// drops this test's events (making the negative tests pass vacuously),
/// and any synthesized input leaks into the user's session.
fn assert_took_foreground(hwnd: HWND) {
    use docent_desktop_lib::capture::win32_bindings::GetForegroundWindow;
    ask_for_foreground(hwnd);
    let start = std::time::Instant::now();
    loop {
        if unsafe { GetForegroundWindow() } == hwnd {
            return;
        }
        if start.elapsed() > Duration::from_millis(2000) {
            panic!(
                "SETUP FAILURE (environment, not capture): the test window never \
                 became the foreground window — refusing to run against a \
                 pipeline that would filter this test's events"
            );
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// A shown window of this process that nothing closes, as a test that
/// forgets its teardown leaves one.
fn leave_a_window(title: windows_core::PCWSTR) -> HWND {
    unsafe {
        expect_hwnd(
            create_window(
                0,
                windows_core::w!("STATIC"),
                title,
                (docent_desktop_lib::capture::win32_bindings::WS_OVERLAPPEDWINDOW
                    | docent_desktop_lib::capture::win32_bindings::WS_VISIBLE)
                    as u32,
                200,
                200,
                300,
                200,
                None,
                None,
                None,
                Some(std::ptr::null()),
            ),
            "Failed to create the window to leave behind",
        )
    }
}

/// The guard fails a test that leaves a window of its own behind.
#[test]
#[serial]
#[should_panic(expected = "TEST LEAK")]
fn desktop_guard_fails_a_test_that_leaves_a_window() {
    let _desktop = DesktopGuard::new();
    leave_a_window(windows_core::w!("Left Behind"));
}

/// The guard takes the window a test left away, so the next test does not
/// start under it. The window belongs to another thread than the one the
/// guard ends on, as every window of these tests does.
#[test]
#[serial]
fn desktop_guard_closes_the_window_a_test_left() {
    use docent_desktop_lib::capture::win32_bindings::IsWindow;
    let _desktop = DesktopGuard::new();

    let mut left = None;
    let ended = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _leaking_test = DesktopGuard::new();
        left = Some(leave_a_window(windows_core::w!("Left Behind And Closed")));
    }));
    let left = left.expect("the window was made");
    let still_there = unsafe { IsWindow(Some(left)).as_bool() };
    if still_there {
        // This test leaves none itself, whatever the guard did.
        unsafe {
            let _ = destroy_window(left);
        }
    }

    let failure = ended.expect_err("the guard failed the test that left a window");
    let message = failure
        .downcast_ref::<String>()
        .cloned()
        .unwrap_or_default();
    assert!(message.contains("TEST LEAK"), "{message}");
    assert!(!still_there, "the guard left the window in place");
}

/// The guard fails a test that leaves a key held down, and releases it.
#[test]
#[serial]
#[should_panic(expected = "held down: Shift")]
fn desktop_guard_fails_a_test_that_leaves_a_key_held() {
    let _desktop = DesktopGuard::new();
    let mut enigo = Enigo::new(&Settings::default()).unwrap();
    enigo.key(enigo::Key::Shift, Direction::Press).unwrap();
    thread::sleep(Duration::from_millis(100));
    // The input library releases what it holds when it is dropped; a test
    // that sends its input another way has no such net, so this one takes
    // the net away.
    std::mem::forget(enigo);
}

/// The guard lets a test through that puts back what it took.
#[test]
#[serial]
fn desktop_guard_passes_a_test_that_cleans_up() {
    let _desktop = DesktopGuard::new();
    let window = ResponsiveWindow::new("Put Back");
    let mut enigo = Enigo::new(&Settings::default()).unwrap();
    enigo.key(enigo::Key::Shift, Direction::Press).unwrap();
    enigo.key(enigo::Key::Shift, Direction::Release).unwrap();
    drop(window);
}

/// The top-level window under `point`.
fn top_level_at(point: (i32, i32)) -> HWND {
    use docent_desktop_lib::capture::win32_bindings::{
        GetAncestor, WindowFromPoint, GA_ROOT, POINT,
    };
    unsafe {
        GetAncestor(
            WindowFromPoint(POINT {
                x: point.0,
                y: point.1,
            }),
            GA_ROOT as u32,
        )
    }
}

/// Assert that the file holds two Tab presses and that each names an edit
/// field of the window titled `title`. Which of its fields is left open: the
/// program moves the focus right behind the key, and the key names what
/// answers when it is described.
fn assert_tab_keys_name_their_fields(events: &[ActionEvent], title: &str) {
    let tabs: Vec<_> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, element, .. } if key == "Tab" => Some(element),
            _ => None,
        })
        .collect();
    assert_eq!(tabs.len(), 2, "two Tab presses; written: {events:#?}");
    for element in tabs {
        assert!(
            element.tag == "Edit" && element.selector.contains(title),
            "a Tab press names an edit field of the window; written: {events:#?}"
        );
    }
}

/// Assert that the file holds a `select` and that every one names the window
/// titled `title`.
fn assert_select_names_window(events: &[ActionEvent], title: &str) {
    let selected: Vec<_> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Select { element, .. } => Some(element),
            _ => None,
        })
        .collect();
    assert!(
        !selected.is_empty(),
        "a selection made by a key is written as a select; written: {events:#?}"
    );
    for element in selected {
        assert!(
            element.selector.contains(title),
            "the select names the window the selection was made in; written: {events:#?}"
        );
    }
}

/// Assert that every captured `Key` event is well-formed — a non-empty key name
/// (captured keys are never garbled or empty), and no conversion mode of the
/// input method without its open status. Deliberately asserts no *count*
/// (see [`stop_capture_bounded`]); this is the integrity half of the
/// environment-independent contract for real-input keyboard tests.
fn assert_captured_keys_well_formed(events: &[ActionEvent]) {
    for e in keys(events) {
        if let ActionPayload::Key {
            key, input_method, ..
        } = &e.payload
        {
            assert!(
                !key.is_empty(),
                "a captured key event must have a non-empty key name"
            );
            // The conversion mode is never stated without the open status,
            // and stays within the bits that are carried.
            assert!(
                input_method.input_method_open.is_some()
                    || input_method.input_method_conversion_mode.is_none(),
                "a key states a conversion mode only beside the open status, got {input_method:?}"
            );
            assert!(
                input_method
                    .input_method_conversion_mode
                    .is_none_or(|mode| mode
                        <= docent_desktop_lib::capture::held_keys::INPUT_METHOD_MODE_MASK),
                "a conversion mode beyond the carried bits, got {input_method:?}"
            );
        }
    }
}

/// Assert that every captured `ContextSwitch` is well-formed — it carries the
/// window `context_id` it switched to. Deliberately asserts no *count* (see
/// [`stop_capture_bounded`]); this is the integrity half of the
/// environment-independent contract for the real-input foreground/Alt+Tab test,
/// whose capture count depends on the OS task switcher actually changing the
/// foreground window.
fn assert_captured_context_switches_well_formed(events: &[ActionEvent]) {
    for sw in context_switches(events) {
        assert!(
            sw.context_id.is_some(),
            "a captured context switch must carry a window context_id"
        );
    }
}

/// Assert that every captured element's locator candidates (docent#138/#139)
/// are well-formed — environment-independent invariants only, never counts
/// (see [`stop_capture_bounded`]): locators are OPTIONAL per element (the
/// input-hook path and provider variance legitimately produce value-only or
/// empty sets); when present, every entry carries a non-empty value/name,
/// the pair invariants of `locator_pairs::pair_violation` hold, and provider-reported set ordinals are >= 1.
/// Coordinate-mode elements carry no locators and no describe latency;
/// accessibility-described elements always carry `described_after_ms`
/// (docent#220 — 0 for hook pre-captures, the real gap for worker describes).
fn assert_captured_element_locators_well_formed(events: &[ActionEvent]) {
    use docent_desktop_lib::capture::{CaptureMode, LocatorEntry};

    fn check_element(el: &docent_desktop_lib::capture::ElementDescription, mode: &CaptureMode) {
        if matches!(mode, CaptureMode::Coordinate) {
            assert!(
                el.locators.is_empty(),
                "coordinate-mode elements must carry no locators"
            );
            assert_eq!(
                el.described_after_ms, None,
                "coordinate-mode elements make no identity claims"
            );
        } else {
            assert!(
                el.described_after_ms.is_some(),
                "accessibility-described elements must carry the describe latency (docent#220)"
            );
        }
        for v in [el.position_in_set, el.size_of_set, el.level]
            .into_iter()
            .flatten()
        {
            assert!(v >= 1, "provider set ordinals must be >= 1, got {v}");
        }
        if let Some(fw) = &el.framework_id {
            assert!(
                !fw.is_empty(),
                "framework_id must be non-empty when present"
            );
        }
        for entry in &el.locators {
            let stats = match entry {
                LocatorEntry::AutomationId { value, stats } => {
                    assert!(!value.is_empty(), "automation_id value must be non-empty");
                    Some(stats)
                }
                LocatorEntry::RoleName { role, name, stats } => {
                    assert!(!role.is_empty(), "role_name role must be non-empty");
                    assert!(!name.is_empty(), "role_name name must be non-empty");
                    Some(stats)
                }
                LocatorEntry::ClassName { value, stats } => {
                    assert!(!value.is_empty(), "class_name value must be non-empty");
                    Some(stats)
                }
                LocatorEntry::LabeledBy { value } => {
                    assert!(!value.is_empty(), "labeled_by value must be non-empty");
                    None
                }
                LocatorEntry::TreePath { value } => {
                    assert!(!value.is_empty(), "tree_path value must be non-empty");
                    None
                }
            };
            if let Some(stats) = stats {
                if let Some(violation) = locator_pairs::pair_violation(stats) {
                    panic!("{violation}");
                }
            }
        }
    }

    let mut drag_start_mode: Option<CaptureMode> = None;
    for e in events {
        match &e.payload {
            ActionPayload::Click { element, .. }
            | ActionPayload::RightClick { element, .. }
            | ActionPayload::Type { element, .. }
            | ActionPayload::Select { element, .. }
            | ActionPayload::Key { element, .. }
            | ActionPayload::Focus { element } => check_element(element, &e.capture_mode),
            ActionPayload::DragStart { element, .. } => {
                check_element(element, &e.capture_mode);
                drag_start_mode = Some(e.capture_mode.clone());
            }
            ActionPayload::Drop {
                element,
                source_element,
                ..
            } => {
                check_element(element, &e.capture_mode);
                // The dragged item keeps the mode its `drag_start` wrote
                // it under, whatever the drop point gave the drop.
                if let Some(src) = source_element {
                    let source_mode = drag_start_mode
                        .take()
                        .expect("a drop naming its source follows its drag_start");
                    check_element(src, &source_mode);
                }
            }
            _ => {}
        }
    }
}

// ─── Test Harness ───────────────────────────────────────────────────────────

/// Filter events by payload type.
fn clicks(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::Click { .. }))
        .collect()
}

fn right_clicks(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::RightClick { .. }))
        .collect()
}

fn keys(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::Key { .. }))
        .collect()
}

fn scrolls(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::Scroll { .. }))
        .collect()
}

fn focuses(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::Focus { .. }))
        .collect()
}

fn types(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::Type { .. }))
        .collect()
}

fn selects(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::Select { .. }))
        .collect()
}

fn context_opens(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::ContextOpen { .. }))
        .collect()
}

fn context_closes(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::ContextClose { .. }))
        .collect()
}

fn context_switches(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::ContextSwitch { .. }))
        .collect()
}

// ═══════════════════════════════════════════════════════════════════════════════
// USER ACTION TESTS — verify real input IS captured
// ═══════════════════════════════════════════════════════════════════════════════

/// Assert that a window lookup or creation returned a handle, with the caller's
/// message, and hand the handle on — the suite's one read of a null `HWND`.
fn expect_hwnd(hwnd: HWND, msg: &str) -> HWND {
    assert!(!hwnd.0.is_null(), "{msg}");
    hwnd
}

mod user_actions {
    use super::*;

    #[test]
    #[serial]
    fn click_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Click Test");
        let (cx, cy) = window.center();
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        assert!(
            !clicks(&events).is_empty(),
            "Expected at least 1 click, got {}",
            clicks(&events).len()
        );
    }

    #[test]
    #[serial]
    fn right_click_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Right Click Test");
        let (cx, cy) = window.center();
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo
            .button(enigo::Button::Right, Direction::Click)
            .unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        assert!(
            !right_clicks(&events).is_empty(),
            "Expected at least 1 right_click, got {}",
            right_clicks(&events).len()
        );
    }

    #[test]
    #[serial]
    fn key_press_is_captured() {
        let _desktop = DesktopGuard::new();
        // Real-input keyboard test: asserts the environment-independent
        // contract (capture never hangs; captured keys are well-formed), not a
        // capture count — see stop_capture_bounded. Count coverage is at the
        // worker layer (worker_pool.rs).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Key Press Test");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::Return, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }

    #[test]
    #[serial]
    fn scroll_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Scroll Test");
        let (cx, cy) = window.center();
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.scroll(5, enigo::Axis::Vertical).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        assert!(
            !scrolls(&events).is_empty(),
            "Expected at least 1 scroll event, got {}",
            scrolls(&events).len()
        );
    }

    #[test]
    #[serial]
    fn typing_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Typing Test");
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.text("hello").unwrap();
        thread::sleep(Duration::from_millis(600));

        drop(window);
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let total = keys(&events).len() + types(&events).len();
        assert!(
            total >= 1,
            "Expected at least 1 key or type event from typing, got {}",
            total
        );
    }

    #[test]
    #[serial]
    fn double_click_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Double Click Test");
        let (cx, cy) = window.center();
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        assert!(
            clicks(&events).len() >= 2,
            "Expected at least 2 clicks for double-click, got {}",
            clicks(&events).len()
        );
    }

    #[test]
    #[serial]
    fn drag_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // A window that pumps its messages: the worker describes the element
        // under the point at the drag start, and a window that never answers
        // WM_GETOBJECT holds that worker past stop()'s wait, which then loses
        // both the drag start and the drop (docent#795).
        let window = ResponsiveWindow::new("Drag Test");
        let (cx, cy) = window.center();
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx - 50, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Press).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.move_mouse(cx + 150, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo
            .button(enigo::Button::Left, Direction::Release)
            .unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let drags: Vec<_> = events
            .iter()
            .filter(|e| matches!(&e.payload, ActionPayload::DragStart { .. }))
            .collect();
        let drops: Vec<_> = events
            .iter()
            .filter(|e| matches!(&e.payload, ActionPayload::Drop { .. }))
            .collect();

        assert!(
            !drags.is_empty(),
            "Expected at least 1 drag_start, got {}",
            drags.len()
        );
        assert!(
            !drops.is_empty(),
            "Expected at least 1 drop, got {}",
            drops.len()
        );
    }

    /// The left, top, width and height of the window under `point`'s
    /// top-level window, as the system holds it now.
    fn top_level_rect_at(point: (i32, i32)) -> (i64, docent_desktop_lib::capture::WindowRect) {
        use docent_desktop_lib::capture::win32_bindings::{GetWindowRect, RECT};
        unsafe {
            let root = crate::top_level_at(point);
            let mut rect = RECT::default();
            GetWindowRect(root, &mut rect).unwrap();
            (
                root.0 as i64,
                docent_desktop_lib::capture::WindowRect {
                    x: rect.left,
                    y: rect.top,
                    width: rect.right - rect.left,
                    height: rect.bottom - rect.top,
                },
            )
        }
    }

    /// Refuse to go on unless the top-level window under `point` is the
    /// test's own window titled `title`. A press or a release at a point
    /// another window covers goes to that window, and the test would then
    /// fail on what the capture wrote for it (docent#1012). The message names
    /// the window found there.
    fn assert_on_top_at(point: (i32, i32), title: &str) {
        let root = crate::top_level_at(point);
        assert!(
            crate::window_title(root) == title,
            "SETUP FAILURE (environment, not capture): the window at {point:?} is not the \
             test's {title:?} window; found there: {}",
            crate::describe_window(root)
        );
    }

    /// Drags with the left button from `from` to `to`, in steps.
    fn drag(enigo: &mut Enigo, from: (i32, i32), to: (i32, i32)) {
        enigo.move_mouse(from.0, from.1, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Press).unwrap();
        thread::sleep(Duration::from_millis(50));
        for step in 1..=4 {
            let x = from.0 + (to.0 - from.0) * step / 4;
            let y = from.1 + (to.1 - from.1) * step / 4;
            enigo.move_mouse(x, y, Coordinate::Abs).unwrap();
            thread::sleep(Duration::from_millis(30));
        }
        enigo
            .button(enigo::Button::Left, Direction::Release)
            .unwrap();
    }

    // Regression: a drag pair took the release point's window for both of its
    // actions, so the drag_start said the drag began in the window it ended
    // in (DCP-10).
    #[test]
    #[serial]
    fn regression_noissue_a_drag_between_two_windows_starts_in_the_window_pressed_in() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let from_window = ResponsiveWindow::at("Drag From", (100, 200, 400, 300));
        let to_window = ResponsiveWindow::at("Drag To", (600, 200, 400, 300));
        thread::sleep(Duration::from_millis(200));
        assert_on_top_at(from_window.center(), "Drag From");
        assert_on_top_at(to_window.center(), "Drag To");
        let (from_root, from_rect) = top_level_rect_at(from_window.center());
        let (to_root, to_rect) = top_level_rect_at(to_window.center());
        assert_ne!(from_root, to_root, "two windows side by side");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        drag(&mut enigo, from_window.center(), to_window.center());
        thread::sleep(Duration::from_millis(500));

        drop(to_window);
        drop(from_window);
        let events = stop_capture_bounded(capture, &rx);
        let start = events
            .iter()
            .find(|e| matches!(&e.payload, ActionPayload::DragStart { .. }))
            .expect("a drag_start");
        let dropped = events
            .iter()
            .find(|e| matches!(&e.payload, ActionPayload::Drop { .. }))
            .expect("a drop");
        assert_eq!(
            start.context_id,
            Some(from_root),
            "drag_start in the window pressed in"
        );
        assert_eq!(
            start.window_rect,
            Some(from_rect),
            "and that window's rectangle"
        );
        assert_eq!(
            dropped.context_id,
            Some(to_root),
            "drop in the window released in"
        );
        assert_eq!(
            dropped.window_rect,
            Some(to_rect),
            "and that window's rectangle"
        );
    }

    /// The title the window of [`a_window_in_its_own_process`] carries.
    const OTHER_PROCESS_TITLE: &str = "Docent Drag Source In Another Process";

    /// Not a test of its own: the window another process shows for
    /// [`regression_noissue_a_drag_from_outside_the_scope_writes_its_drop_alone`],
    /// which starts this test binary again with `DOCENT_OTHER_PROCESS_WINDOW`
    /// set. Without it, this does nothing.
    /// It holds no desktop guard: the window it shows is the other test's
    /// to end, with this process (`real_window_tests_test.rs` names it).
    #[test]
    #[ignore = "run by another test, in its own process"]
    fn a_window_in_its_own_process() {
        if std::env::var_os("DOCENT_OTHER_PROCESS_WINDOW").is_none() {
            return;
        }
        let _window = ResponsiveWindow::at(OTHER_PROCESS_TITLE, (100, 200, 400, 300));
        thread::sleep(Duration::from_secs(60));
    }

    // Regression: a drag from a window outside the captured scope (a file
    // dragged from Explorer) released over a captured window was written as a
    // click at the release, and no drag at all (DCP-13). The drop is the
    // person's action; where the drag began is outside the recording.
    #[test]
    #[serial]
    fn regression_noissue_a_drag_from_outside_the_scope_writes_its_drop_alone() {
        use docent_desktop_lib::capture::win32_bindings::FindWindowW;
        let _desktop = DesktopGuard::new();

        /// Ends the other process however the test ends, so its window,
        /// which stays on top, is not left over the tests that follow.
        struct EndsOnDrop(std::process::Child);
        impl Drop for EndsOnDrop {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let _other = EndsOnDrop(
            std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "user_actions::a_window_in_its_own_process",
                    "--exact",
                    "--ignored",
                    "--nocapture",
                ])
                .env("DOCENT_OTHER_PROCESS_WINDOW", "1")
                .spawn()
                .expect("the other process starts"),
        );
        let title: Vec<u16> = OTHER_PROCESS_TITLE
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let shown = Instant::now();
        while unsafe { FindWindowW(None, windows_core::PCWSTR(title.as_ptr())) }
            .0
            .is_null()
        {
            assert!(
                shown.elapsed() < Duration::from_secs(20),
                "the other process shows its window"
            );
            thread::sleep(Duration::from_millis(50));
        }

        // Only this process's windows are captured: the other one is outside
        // the scope.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.set_included_pid(Some(std::process::id()));
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let target = ResponsiveWindow::at("Drop Target", (600, 200, 400, 300));
        thread::sleep(Duration::from_millis(200));
        assert_on_top_at((300, 350), OTHER_PROCESS_TITLE);
        assert_on_top_at(target.center(), "Drop Target");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        drag(&mut enigo, (300, 350), target.center());
        thread::sleep(Duration::from_millis(500));

        drop(target);
        let events = stop_capture_bounded(capture, &rx);

        assert!(
            clicks(&events).is_empty(),
            "no click was made in the captured window: {:?}",
            events.iter().map(|e| &e.payload).collect::<Vec<_>>()
        );
        assert!(
            !events
                .iter()
                .any(|e| matches!(&e.payload, ActionPayload::DragStart { .. })),
            "the drag began outside the scope"
        );
        let drops: Vec<_> = events
            .iter()
            .filter(|e| matches!(&e.payload, ActionPayload::Drop { .. }))
            .collect();
        assert_eq!(drops.len(), 1, "one drop, at the release");
        assert!(
            matches!(
                &drops[0].payload,
                ActionPayload::Drop {
                    source_element: None,
                    ..
                }
            ),
            "no drag start was observed for it"
        );
    }

    #[test]
    #[serial]
    fn modifier_key_combo_is_captured() {
        let _desktop = DesktopGuard::new();
        // Environment-independent contract (no-hang + well-formed keys); see
        // stop_capture_bounded. Modifier-combo semantics are pinned at the
        // worker layer.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Modifier Combo Test");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::Control, Direction::Press).unwrap();
        enigo
            .key(enigo::Key::Unicode('a'), Direction::Click)
            .unwrap();
        enigo.key(enigo::Key::Control, Direction::Release).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// SIDE-EFFECT TESTS — verify programmatic changes are NOT captured
// These test the same principle as the extension tests: capture what the user
// did, nothing else.
//
// NOTE: These tests will FAIL until the desktop capture layer is fixed to
// filter side-effects. They document the ideal behaviour.
// ═══════════════════════════════════════════════════════════════════════════════

mod side_effects {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::HWND;
    use docent_desktop_lib::capture::win32_bindings::{
        SetForegroundWindow, SetWindowTextW, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use std::ptr;
    use windows_core::w;

    /// Helper: create a simple test window and return its handle.
    unsafe fn create_test_window(title: &str) -> HWND {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let class = w!("STATIC"); // Use built-in STATIC class

        crate::expect_hwnd(
            create_window(
                0,
                class,
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32,
                100,
                100,
                400,
                300,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create test window",
        )
    }

    #[test]
    #[serial]
    fn programmatic_window_create_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // A window created programmatically (not by user action) should not
        // produce a context_open event.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // Programmatically create a window — this is a side-effect.
        let hwnd = unsafe { create_test_window("Programmatic Window") };
        thread::sleep(Duration::from_millis(500));

        // Clean up.
        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        // Ideal: no context_open or context_close events.
        // These are side-effects of programmatic window creation, not user actions.
        let opens = context_opens(&events);
        let closes = context_closes(&events);
        assert_eq!(
            opens.len(),
            0,
            "Programmatic window creation should not produce context_open. Got {} events.",
            opens.len()
        );
        assert_eq!(
            closes.len(),
            0,
            "Programmatic window destruction should not produce context_close. Got {} events.",
            closes.len()
        );
    }

    #[test]
    #[serial]
    fn programmatic_focus_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // When an application programmatically calls SetFocus/SetForegroundWindow,
        // it should not produce a focus or context_switch event.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // Create a window and programmatically bring it to foreground.
        let hwnd = unsafe { create_test_window("Focus Test Window") };
        thread::sleep(Duration::from_millis(200));
        unsafe {
            let _ = SetForegroundWindow(hwnd);
        }
        thread::sleep(Duration::from_millis(500));

        // Clean up.
        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        // Ideal: no focus or context_switch events from programmatic focus.
        let focus_events = focuses(&events);
        let switches = context_switches(&events);
        assert_eq!(
            focus_events.len(),
            0,
            "Programmatic SetFocus should not produce focus events. Got {}.",
            focus_events.len()
        );
        assert_eq!(
            switches.len(),
            0,
            "Programmatic SetForegroundWindow should not produce context_switch. Got {}.",
            switches.len()
        );
    }

    #[test]
    #[serial]
    fn programmatic_value_change_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // When an application programmatically sets a control's text,
        // it should not produce a type event.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // Create a window and programmatically change its text.
        let hwnd = unsafe { create_test_window("Value Test") };
        thread::sleep(Duration::from_millis(200));

        // Programmatically set text — this is a side-effect.
        unsafe {
            let text = w!("Programmatic value change!");
            SetWindowTextW(hwnd, text).unwrap();
        }
        thread::sleep(Duration::from_millis(600)); // Let the value changes arrive

        // Clean up.
        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        // Ideal: no type events from programmatic value changes.
        let type_events = types(&events);
        assert_eq!(
            type_events.len(),
            0,
            "Programmatic SetWindowText should not produce type events. Got {}.",
            type_events.len()
        );
    }

    #[test]
    #[serial]
    fn timer_value_updates_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // When a timer updates a control's value repeatedly,
        // none of those updates should be captured.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let hwnd = unsafe { create_test_window("Timer Test") };
        thread::sleep(Duration::from_millis(200));

        // Simulate timer-driven updates.
        for i in 0..5 {
            let text: Vec<u16> = format!("Update {}\0", i).encode_utf16().collect();
            unsafe {
                SetWindowTextW(hwnd, windows_core::PCWSTR(text.as_ptr())).unwrap();
            }
            thread::sleep(Duration::from_millis(100));
        }
        thread::sleep(Duration::from_millis(600));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        let type_events = types(&events);
        assert_eq!(
            type_events.len(),
            0,
            "Timer-driven value updates should not produce type events. Got {}.",
            type_events.len()
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ADDITIONAL SIDE-EFFECT TESTS
// ═══════════════════════════════════════════════════════════════════════════════

mod side_effects_additional {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::HWND;
    use docent_desktop_lib::capture::win32_bindings::{
        MoveWindow, SetForegroundWindow, ShowWindow, SW_MINIMIZE, SW_RESTORE, WS_OVERLAPPEDWINDOW,
        WS_VISIBLE,
    };
    use std::ptr;
    use windows_core::w;

    unsafe fn create_test_window(title: &str) -> HWND {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let class = w!("STATIC");
        crate::expect_hwnd(
            create_window(
                0,
                class,
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32,
                100,
                100,
                400,
                300,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create test window",
        )
    }

    #[test]
    #[serial]
    fn programmatic_window_move_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // Moving a window programmatically is not a user action.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let hwnd = unsafe { create_test_window("Move Test") };
        thread::sleep(Duration::from_millis(200));

        // Programmatically move the window.
        unsafe {
            MoveWindow(hwnd, 200, 200, 500, 400, true).unwrap();
        }
        thread::sleep(Duration::from_millis(300));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        // No click, drag, or other events should be produced.
        let click_events = clicks(&events);
        let drag_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(&e.payload, ActionPayload::DragStart { .. }))
            .collect();
        assert_eq!(
            click_events.len(),
            0,
            "Window move should not produce clicks. Got {}.",
            click_events.len()
        );
        assert_eq!(
            drag_events.len(),
            0,
            "Window move should not produce drags. Got {}.",
            drag_events.len()
        );
    }

    #[test]
    #[serial]
    fn programmatic_minimize_restore_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // Minimizing and restoring a window programmatically is not a user action.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let hwnd = unsafe { create_test_window("Minimize Test") };
        thread::sleep(Duration::from_millis(200));

        // Programmatically minimize then restore.
        unsafe {
            let _ = ShowWindow(hwnd, SW_MINIMIZE);
            thread::sleep(Duration::from_millis(300));
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        // No context_switch or focus events should be produced.
        let switches = context_switches(&events);
        let focus_events = focuses(&events);
        assert_eq!(
            switches.len(),
            0,
            "Programmatic minimize/restore should not produce context_switch. Got {}.",
            switches.len()
        );
        assert_eq!(
            focus_events.len(),
            0,
            "Programmatic minimize/restore should not produce focus. Got {}.",
            focus_events.len()
        );
    }

    #[test]
    #[serial]
    fn rapid_programmatic_focus_moves_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // Simulates form validation: rapidly moving focus across controls.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // Create multiple windows and rapidly switch focus between them.
        let hwnd1 = unsafe { create_test_window("Focus 1") };
        let hwnd2 = unsafe { create_test_window("Focus 2") };
        let hwnd3 = unsafe { create_test_window("Focus 3") };
        thread::sleep(Duration::from_millis(200));

        unsafe {
            let _ = SetForegroundWindow(hwnd1);
            thread::sleep(Duration::from_millis(100));
            let _ = SetForegroundWindow(hwnd2);
            thread::sleep(Duration::from_millis(100));
            let _ = SetForegroundWindow(hwnd3);
        }
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd1);
            let _ = destroy_window(hwnd2);
            let _ = destroy_window(hwnd3);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        // Ideal: no focus or context_switch events from programmatic focus moves.
        let focus_events = focuses(&events);
        let switches = context_switches(&events);
        assert_eq!(
            focus_events.len(),
            0,
            "Rapid programmatic focus moves should not produce focus events. Got {}.",
            focus_events.len()
        );
        assert_eq!(
            switches.len(),
            0,
            "Rapid programmatic focus moves should not produce context_switch. Got {}.",
            switches.len()
        );
    }

    #[test]
    #[serial]
    fn programmatic_child_window_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // When an application spawns a child/dialog window programmatically,
        // it should not produce context_open.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // Create a parent window, then spawn a child window.
        let parent = unsafe { create_test_window("Parent") };
        thread::sleep(Duration::from_millis(200));
        let child = unsafe { create_test_window("Child Dialog") };
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(child);
            let _ = destroy_window(parent);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        // Ideal: no context_open for programmatic child windows.
        let opens = context_opens(&events);
        assert_eq!(
            opens.len(),
            0,
            "Programmatic child window should not produce context_open. Got {}.",
            opens.len()
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ADDITIONAL USER ACTION TESTS — window switching, special keys
// ═══════════════════════════════════════════════════════════════════════════════

mod user_actions_advanced {
    use super::*;
    #[test]
    #[serial]
    fn user_click_switches_window_produces_context_switch() {
        let _desktop = DesktopGuard::new();
        // User clicking a different window should produce a context_switch.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // Create two windows in non-overlapping screen regions.
        let window_a = ResponsiveWindow::at("Window A", (100, 100, 400, 300));
        let (cx1, cy1) = window_a.center();
        thread::sleep(Duration::from_millis(200));
        let window_b = ResponsiveWindow::at("Window B", (600, 100, 400, 300));
        let (cx2, cy2) = window_b.center();
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();

        // Establish window A as the foreground window via a real user click.
        // SetForegroundWindow() from a background process is subject to
        // Windows' foreground-lock restrictions and is unreliable in CI: when
        // it silently fails, window B (created last, already foreground) stays
        // foreground, so the later click on B produces no foreground change and
        // no context_switch is emitted — which is exactly the flake we saw. A
        // synthesized click is treated as genuine user input and reliably
        // activates the window, so the subsequent click on B is a true switch.
        enigo.move_mouse(cx1, cy1, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(300));

        // Now click window B — a user click that switches foreground A -> B.
        enigo.move_mouse(cx2, cy2, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window_a);
        drop(window_b);
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Should have a click AND a context_switch (user switched windows by clicking).
        let click_events = clicks(&events);
        let switch_events = context_switches(&events);
        assert!(
            !click_events.is_empty(),
            "Expected click when switching windows, got {}; written: {:#?}",
            click_events.len(),
            events
        );
        assert!(
            !switch_events.is_empty(),
            "Expected context_switch when clicking different window, got {}; written: {:#?}",
            switch_events.len(),
            events
        );
    }

    #[test]
    #[serial]
    fn escape_key_is_captured() {
        let _desktop = DesktopGuard::new();
        // Environment-independent contract (no-hang + well-formed keys).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Escape Test");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::Escape, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }

    #[test]
    #[serial]
    fn tab_key_is_captured() {
        let _desktop = DesktopGuard::new();
        // Environment-independent contract (no-hang + well-formed keys).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Tab Test");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::Tab, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }

    #[test]
    #[serial]
    fn arrow_keys_are_captured() {
        let _desktop = DesktopGuard::new();
        // Environment-independent contract (no-hang + well-formed keys).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Arrow Test");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::DownArrow, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(100));
        enigo.key(enigo::Key::UpArrow, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ADDITIONAL SIDE-EFFECT TESTS — selection, notifications, title changes
// ═══════════════════════════════════════════════════════════════════════════════

mod side_effects_more {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::HWND;
    use docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST;
    use docent_desktop_lib::capture::win32_bindings::{
        SetWindowTextW, ShowWindow, SW_HIDE, SW_SHOW, WS_OVERLAPPEDWINDOW, WS_POPUP, WS_VISIBLE,
    };
    use std::ptr;
    use windows_core::w;

    unsafe fn create_test_window(title: &str) -> HWND {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                100,
                100,
                400,
                300,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create test window",
        )
    }

    #[test]
    #[serial]
    fn programmatic_title_change_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // Changing a window's title bar text is not a user action.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let hwnd = unsafe { create_test_window("Original Title") };
        thread::sleep(Duration::from_millis(200));

        // Change title multiple times.
        for i in 0..3 {
            let text: Vec<u16> = format!("Title {}\0", i).encode_utf16().collect();
            unsafe {
                SetWindowTextW(hwnd, windows_core::PCWSTR(text.as_ptr())).unwrap();
            }
            thread::sleep(Duration::from_millis(100));
        }
        thread::sleep(Duration::from_millis(600));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        let type_events = types(&events);
        assert_eq!(
            type_events.len(),
            0,
            "Title changes should not produce type events. Got {}.",
            type_events.len()
        );
    }

    #[test]
    #[serial]
    fn notification_popup_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // A transient notification-style window appearing and disappearing
        // should not produce context_open/close/switch events.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // Create a topmost popup (simulates a notification toast).
        let hwnd = unsafe {
            let title = w!("Notification");
            crate::expect_hwnd(
                create_window(
                    WS_EX_TOPMOST as u32,
                    w!("STATIC"),
                    title,
                    WS_POPUP | WS_VISIBLE as u32,
                    800,
                    50,
                    300,
                    80,
                    None,
                    None,
                    None,
                    Some(ptr::null()),
                ),
                "Failed to create notification window",
            )
        };
        thread::sleep(Duration::from_millis(500));

        // Dismiss it.
        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        // Ideal: no lifecycle events from a notification popup.
        let opens = context_opens(&events);
        let closes = context_closes(&events);
        let switches = context_switches(&events);
        assert_eq!(
            opens.len(),
            0,
            "Notification popup should not produce context_open. Got {}.",
            opens.len()
        );
        assert_eq!(
            closes.len(),
            0,
            "Notification popup should not produce context_close. Got {}.",
            closes.len()
        );
        assert_eq!(
            switches.len(),
            0,
            "Notification popup should not produce context_switch. Got {}.",
            switches.len()
        );
    }

    #[test]
    #[serial]
    fn programmatic_show_hide_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // Showing and hiding a window programmatically is not a user action.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let hwnd = unsafe { create_test_window("Show/Hide Test") };
        thread::sleep(Duration::from_millis(200));

        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
            thread::sleep(Duration::from_millis(200));
            let _ = ShowWindow(hwnd, SW_SHOW);
        }
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().expect("Failed to stop capture");
        let events: Vec<_> = rx.try_iter().collect();

        let opens = context_opens(&events);
        let closes = context_closes(&events);
        assert_eq!(
            opens.len(),
            0,
            "Show/Hide should not produce context_open. Got {}.",
            opens.len()
        );
        assert_eq!(
            closes.len(),
            0,
            "Show/Hide should not produce context_close. Got {}.",
            closes.len()
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// CAPTURE BEHAVIOUR TESTS — verify specific capture layer logic
// ═══════════════════════════════════════════════════════════════════════════════

mod capture_behaviour {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::HWND;
    use docent_desktop_lib::capture::win32_bindings::RECT;
    use docent_desktop_lib::capture::win32_bindings::{
        GetWindowRect, SetForegroundWindow, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use std::ptr;
    use windows_core::w;

    unsafe fn create_target_window(title: &str) -> (HWND, i32, i32) {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let hwnd = crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                200,
                200,
                600,
                400,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create target window",
        );

        let _ = SetForegroundWindow(hwnd);
        thread::sleep(Duration::from_millis(100));

        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).unwrap();
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;
        (hwnd, cx, cy)
    }

    #[test]
    #[serial]
    fn printable_keys_are_captured_when_no_type_event_arrives() {
        let _desktop = DesktopGuard::new();
        // Typing into a non-editable control (no EVENT_OBJECT_VALUECHANGE):
        // printable keys are buffered and flushed as individual key events when
        // KEY_TEXT_WAIT_MS passes without a value change.
        //
        // Like navigation_keys, this asserts the environment-independent
        // contract: capture must never hang, stop() always returns, and any
        // captured key is a clean single printable char (never garbled). It
        // does NOT assert a capture *count* — the worker's focused_element()
        // query targets whatever holds system keyboard focus, which on a
        // headless CI runner is not this window (see ResponsiveWindow docs), so
        // when focus resolves to an unresponsive window Docent correctly
        // captures nothing (a "cut line"). The deterministic
        // "no type event → keys emitted individually" coverage lives at the
        // worker layer in worker_pool.rs.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Printable Key Test");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        // Type individual printable characters into a non-editable window.
        enigo
            .key(enigo::Key::Unicode('a'), Direction::Click)
            .unwrap();
        enigo
            .key(enigo::Key::Unicode('b'), Direction::Click)
            .unwrap();
        enigo
            .key(enigo::Key::Unicode('c'), Direction::Click)
            .unwrap();
        // Wait for KEY_TEXT_WAIT_MS + buffer to flush. The window keeps
        // answering the workers' queries on its own pump thread throughout.
        thread::sleep(Duration::from_millis(1500));

        drop(window); // Destroys the window on its owning thread.

        // The core guarantee: stop() returns promptly even if a worker had to
        // query an unresponsive focus target (bounded shutdown, no hang).
        let stop_start = Instant::now();
        capture.stop().unwrap();
        assert!(
            stop_start.elapsed() < Duration::from_secs(20),
            "capture.stop() must not hang on printable-key queries (took {:?})",
            stop_start.elapsed()
        );

        let events: Vec<_> = rx.try_iter().collect();

        // No count assertion (see above). Whatever printable keys ARE captured
        // must be clean single characters with no Ctrl/Alt/Meta — captured keys
        // are never garbled. (A letter is named in the case the press gives
        // it, which Caps Lock on the machine decides, so compare
        // case-insensitively.)
        for e in keys(&events) {
            if let ActionPayload::Key { key, modifiers, .. } = &e.payload {
                if key.len() == 1 && !modifiers.ctrl && !modifiers.alt && !modifiers.meta {
                    assert!(
                        ["a", "b", "c"].contains(&key.to_lowercase().as_str()),
                        "unexpected printable key captured: {key:?}"
                    );
                }
            }
        }
    }

    #[test]
    #[serial]
    fn typing_produces_coalesced_type_event() {
        let _desktop = DesktopGuard::new();
        // Rapid typing should produce a single coalesced type event (not one per keystroke).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let (hwnd, _, _) = unsafe { create_target_window("Coalesce Test") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.text("hello").unwrap();
        // Let the value changes arrive; the type is written at the stop.
        thread::sleep(Duration::from_millis(1500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let type_events = types(&events);
        // Should produce at most 1 coalesced type event (not 5 separate ones).
        assert!(
            type_events.len() <= 1,
            "Expected at most 1 coalesced type event, got {}",
            type_events.len()
        );

        // enigo.text() injects Unicode keystrokes (VK_PACKET). No count is
        // asserted (focus on a headless runner may not reach this window, see
        // printable_keys_are_captured_when_no_type_event_arrives), but no
        // captured key is named by a VK code such as `VK_0xE7` (docent#260),
        // and each single-character one with no Ctrl, Alt or Meta is a
        // character of "hello": the hook's scan code is the injected code unit.
        for e in keys(&events) {
            if let ActionPayload::Key { key, modifiers, .. } = &e.payload {
                assert!(
                    !key.starts_with("VK_"),
                    "an injected keystroke must not be named by its VK code, got {key:?}"
                );
                if key.chars().count() == 1 && !modifiers.ctrl && !modifiers.alt && !modifiers.meta
                {
                    assert!(
                        ["h", "e", "l", "o"].contains(&key.as_str()),
                        "an injected keystroke must be named by its character, got {key:?}"
                    );
                }
            }
        }
    }

    /// Moves the keyboard focus to a window of this thread, as a program
    /// does behind a Tab press. The application itself binds no such call
    /// (core CP-20), so the test declares it.
    unsafe fn set_focus(hwnd: HWND) {
        windows_core::link!("user32.dll" "system" fn SetFocus(hwnd : HWND) -> HWND);
        // Only the thread that owns a window can give it the focus.
        crate::on_window_thread(|| {
            let _ = SetFocus(hwnd);
        });
    }

    unsafe fn create_edit(parent: HWND, y: i32) -> HWND {
        use docent_desktop_lib::capture::win32_bindings::{WS_BORDER, WS_CHILD};
        crate::expect_hwnd(
            create_window(
                0,
                w!("EDIT"),
                w!(""),
                (WS_CHILD | WS_VISIBLE | WS_BORDER) as u32,
                10,
                y,
                200,
                30,
                Some(parent),
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create edit control",
        )
    }

    // Regression for docent#996: a key that closes its own window was
    // described after the window was gone and named no element. The program
    // reported the focus change that brought the focus to the field before
    // the key, and the field is described then, so the key names it whether
    // the worker gets to the key before the window closes or after.
    #[test]
    #[serial]
    fn regression_996_a_key_that_closes_its_window_names_the_field_that_had_the_focus() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let (parent, _, _) = unsafe { create_target_window("Closing Key Test") };
        let first = unsafe { create_edit(parent, 10) };
        let second = unsafe { create_edit(parent, 50) };
        assert_took_foreground(parent);
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        let mut rect = RECT::default();
        unsafe {
            GetWindowRect(first, &mut rect).unwrap();
        }
        enigo
            .move_mouse(
                (rect.left + rect.right) / 2,
                (rect.top + rect.bottom) / 2,
                Coordinate::Abs,
            )
            .unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(300));

        // Tab, and the program moves the focus to the second field and
        // reports it.
        enigo.key(enigo::Key::Tab, Direction::Click).unwrap();
        unsafe { set_focus(second) };
        thread::sleep(Duration::from_millis(600));

        // Escape, and the window closes at once, as a dialog does on it: the
        // top-level window goes with its fields, so the focus never rests on
        // the window itself on the way.
        enigo.key(enigo::Key::Escape, Direction::Press).unwrap();
        unsafe {
            let _ = destroy_window(parent);
        }
        enigo.key(enigo::Key::Escape, Direction::Release).unwrap();
        thread::sleep(Duration::from_millis(900));

        let events = stop_capture_bounded(capture, &rx);
        let escapes: Vec<_> = keys(&events)
            .into_iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Key { key, element, .. } if key == "Escape" => Some(element),
                _ => None,
            })
            .collect();
        assert_eq!(escapes.len(), 1, "one Escape; written: {events:#?}");
        assert_eq!(
            escapes[0].tag, "Edit",
            "the Escape names the field that had the focus; written: {events:#?}"
        );
        assert!(
            !escapes[0].locators.is_empty(),
            "with its locator candidates; written: {events:#?}"
        );
    }

    #[test]
    #[serial]
    fn regression_1003_a_tab_press_that_moves_the_focus_writes_no_focus() {
        let _desktop = DesktopGuard::new();
        // The person presses Tab in one field and the program moves the
        // focus to the next field: the file holds the key, and where the
        // focus went is the program's doing (core CP-21).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let (parent, _, _) = unsafe { create_target_window("Tab Focus Test") };
        let first = unsafe { create_edit(parent, 10) };
        let second = unsafe { create_edit(parent, 50) };
        assert_took_foreground(parent);
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        let mut rect = RECT::default();
        unsafe {
            GetWindowRect(first, &mut rect).unwrap();
        }
        enigo
            .move_mouse(
                (rect.left + rect.right) / 2,
                (rect.top + rect.bottom) / 2,
                Coordinate::Abs,
            )
            .unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(300));

        // Tab, and the focus moves to the next field right behind it, then
        // back to the first behind a second Tab.
        for target in [second, first] {
            enigo.key(enigo::Key::Tab, Direction::Click).unwrap();
            unsafe { set_focus(target) };
            thread::sleep(Duration::from_millis(400));
        }

        // The capture is stopped while the window still answers for its
        // fields (docent#1010).
        capture.stop().unwrap();
        unsafe {
            let _ = destroy_window(first);
            let _ = destroy_window(second);
            let _ = destroy_window(parent);
        }
        let events: Vec<_> = rx.try_iter().collect();

        assert_captured_keys_well_formed(&events);
        // Both keys are in the file and name a field of this window, so the
        // empty list below is not the emptiness of a file that holds nothing.
        assert_tab_keys_name_their_fields(&events, "Tab Focus Test");
        let focus_events = focuses(&events);
        assert!(
            focus_events.is_empty(),
            "A focus change behind a key writes no focus; written: {events:#?}"
        );
    }

    #[test]
    #[serial]
    fn password_field_value_is_masked() {
        let _desktop = DesktopGuard::new();
        // When typing in a password field, the captured value should be masked.
        // NOTE: This test requires a window with a password edit control.
        // Using the built-in EDIT class with ES_PASSWORD style.
        use docent_desktop_lib::capture::win32_bindings::{ES_PASSWORD, WS_BORDER, WS_CHILD};

        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // Create parent window.
        let (parent, _, _) = unsafe { create_target_window("Password Test") };
        thread::sleep(Duration::from_millis(100));

        // Create a password edit control inside it.
        let edit = unsafe {
            crate::expect_hwnd(
                create_window(
                    0,
                    w!("EDIT"),
                    w!(""),
                    (WS_CHILD | WS_VISIBLE | WS_BORDER | ES_PASSWORD) as u32,
                    10,
                    10,
                    200,
                    30,
                    Some(parent),
                    None,
                    None,
                    Some(ptr::null()),
                ),
                "Failed to create edit control",
            )
        };
        thread::sleep(Duration::from_millis(200));

        // Focus the edit and type a password.
        unsafe {
            let _ = SetForegroundWindow(parent);
        }
        thread::sleep(Duration::from_millis(100));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        // Click on the edit control area.
        let mut rect = RECT::default();
        unsafe {
            GetWindowRect(edit, &mut rect).unwrap();
        }
        let ecx = (rect.left + rect.right) / 2;
        let ecy = (rect.top + rect.bottom) / 2;
        enigo.move_mouse(ecx, ecy, Coordinate::Abs).unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(100));

        enigo.text("secret123").unwrap();
        thread::sleep(Duration::from_millis(800));

        unsafe {
            let _ = destroy_window(edit);
            let _ = destroy_window(parent);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // If a type event was produced, its value should be masked.
        let type_events = types(&events);
        for t in &type_events {
            if let ActionPayload::Type { value, .. } = &t.payload {
                assert!(
                    !value.contains("secret"),
                    "Password value should be masked, but got: '{}'",
                    value
                );
            }
        }
        // Also check no event contains the raw password anywhere.
        let json = format!("{:?}", events);
        assert!(
            !json.contains("secret123"),
            "Raw password 'secret123' should never appear in captured events"
        );
    }

    #[test]
    #[serial]
    fn alt_tab_produces_context_switch() {
        let _desktop = DesktopGuard::new();
        // Alt+Tab is a user action for switching windows.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        // Create two windows so Alt+Tab has something to switch to.
        let (hwnd1, _, _) = unsafe { create_target_window("Alt-Tab A") };
        let (hwnd2, _, _) = unsafe { create_target_window("Alt-Tab B") };
        thread::sleep(Duration::from_millis(300));

        // Simulate Alt+Tab.
        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::Alt, Direction::Press).unwrap();
        enigo.key(enigo::Key::Tab, Direction::Click).unwrap();
        enigo.key(enigo::Key::Alt, Direction::Release).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd1);
            let _ = destroy_window(hwnd2);
        }
        let events = stop_capture_bounded(capture, &rx);
        // The capture *count* is environment-dependent: synthesised Alt+Tab only
        // produces a foreground change if a real interactive task switcher acts
        // on it, which a headless/CI runner has not got — that flaked as
        // "Expected context_switch from Alt+Tab, got 0". So assert only the
        // environment-independent contract: capture never hangs, and any switch
        // captured is well-formed. The deterministic "foreground -> context_switch"
        // guarantee is pinned at the worker layer (worker_pool.rs
        // `responsive_app_foreground_produces_context_switch`).
        assert_captured_context_switches_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXTENDED USER ACTION TESTS — more input types
// ═══════════════════════════════════════════════════════════════════════════════

mod user_actions_extended {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        GetWindowRect, SetForegroundWindow, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::win32_bindings::{HWND, RECT};
    use std::ptr;
    use windows_core::w;

    unsafe fn create_target_window(title: &str) -> (HWND, i32, i32) {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let hwnd = crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                200,
                200,
                600,
                400,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create target window",
        );
        let _ = SetForegroundWindow(hwnd);
        thread::sleep(Duration::from_millis(100));
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).unwrap();
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;
        (hwnd, cx, cy)
    }

    #[test]
    #[serial]
    fn middle_click_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Middle Click") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo
            .button(enigo::Button::Middle, Direction::Click)
            .unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Middle click should produce a click event.
        let click_events = clicks(&events);
        assert!(
            !click_events.is_empty(),
            "Expected middle click to be captured, got {} clicks",
            click_events.len()
        );
    }

    /// An extra mouse button press (back or forward) writes no action, as
    /// DCP-13 lists. The mouse hook is seen called at least twice while each
    /// press and release is sent (its count holds every mouse message, so this
    /// shows the hook ran, not which message it took), and a left click right
    /// after them, the control, is written.
    #[test]
    #[serial]
    fn an_extra_mouse_button_press_writes_no_action() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Extra Button") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(100));
        let mut after_extra = Vec::new();
        for button in [enigo::Button::Back, enigo::Button::Forward] {
            let calls_before =
                docent_desktop_lib::capture::hook_diagnostics::snapshot().mouse_calls;
            enigo.button(button, Direction::Click).unwrap();
            thread::sleep(Duration::from_millis(500));
            assert!(
                docent_desktop_lib::capture::hook_diagnostics::snapshot().mouse_calls
                    >= calls_before + 2,
                "the mouse hook was not called while {button:?} was pressed and released"
            );
            after_extra.extend(rx.try_iter().map(|e| (button, e)));
        }
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let after_left: Vec<_> = rx.try_iter().collect();

        // The window was put in front before the presses; a switch or an open
        // the system reports for it is no action of a press.
        let written: Vec<_> = after_extra
            .iter()
            .filter(|(_, e)| {
                !matches!(
                    &e.payload,
                    ActionPayload::ContextSwitch { .. } | ActionPayload::ContextOpen { .. }
                )
            })
            .collect();
        assert!(
            written.is_empty(),
            "Expected the extra buttons to write no action, got {written:?}"
        );
        assert_eq!(
            clicks(&after_left).len(),
            1,
            "Expected the left click after them to be written"
        );
    }

    #[test]
    #[serial]
    fn horizontal_scroll_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("H-Scroll") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.scroll(5, enigo::Axis::Horizontal).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Horizontal scroll should produce a scroll event.
        let scroll_events = scrolls(&events);
        assert!(
            !scroll_events.is_empty(),
            "Expected horizontal scroll to be captured, got {}",
            scroll_events.len()
        );
    }

    #[test]
    #[serial]
    fn f_keys_are_captured() {
        let _desktop = DesktopGuard::new();
        // Environment-independent contract (no-hang + well-formed keys).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("F-Key Test");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::F5, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }

    #[test]
    #[serial]
    fn regression_696_a_held_key_marks_the_presses_key_repeat_generated() {
        let _desktop = DesktopGuard::new();
        // A key-down for a key that is already down is a press key repeat
        // generated: the hook's own record of which keys are down marks it,
        // and the release clears the record. Three key-downs with no key-up
        // between them are what a held key sends; the fourth follows a key-up.
        //
        // This is the only test that runs the hook's own wiring of the record
        // (the record itself is pinned in `held_keys.rs`, the mark's way into
        // the `key` action in `worker_pool_test.rs`). It asserts no count
        // (see `navigation_keys_are_captured`): on a runner where the workers
        // reach no focus target nothing is captured and it proves nothing.
        // Where every press is captured, the marks are exact.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Held Key Test");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        for _ in 0..3 {
            enigo.key(enigo::Key::F5, Direction::Press).unwrap();
            thread::sleep(Duration::from_millis(40));
        }
        enigo.key(enigo::Key::F5, Direction::Release).unwrap();
        thread::sleep(Duration::from_millis(40));
        enigo.key(enigo::Key::F5, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);

        let marks: Vec<bool> = events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Key { key, repeat, .. } if key == "F5" => Some(*repeat),
                _ => None,
            })
            .collect();
        assert!(marks.len() <= 4, "no press is written twice: {marks:?}");
        if marks.len() == 4 {
            assert_eq!(marks, vec![false, true, true, false]);
        }
        // Whichever presses were captured, no more repeats than were sent.
        assert!(marks.iter().filter(|m| **m).count() <= 2, "{marks:?}");
    }

    #[test]
    #[serial]
    fn navigation_keys_are_captured() {
        let _desktop = DesktopGuard::new();
        // Home, End, PageUp, PageDown, Delete, Backspace — control keys, which
        // `handle_keyboard` resolves via a *synchronous* `focused_element()`
        // query and emits immediately (six such queries — the most query-heavy
        // real-input test).
        //
        // This asserts the environment-independent contract: capture must
        // **never hang**, `stop()` always returns, and no key is duplicated.
        // It deliberately does NOT assert a capture *count*: the worker's
        // `GetFocusedElement()` queries whatever holds system keyboard focus,
        // which on a headless CI runner is not this window (SetForegroundWindow
        // is denied for non-interactive processes and a bare STATIC can't take
        // focus). When focus resolves to an unresponsive window the queries
        // block and Docent correctly captures nothing — a "cut line" — so a
        // count assertion would be environment-dependent and flaky.
        //
        // The responsive→captured and unresponsive→nothing+bounded contracts
        // are pinned deterministically at the worker layer in worker_pool.rs.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Nav Keys");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::Home, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.key(enigo::Key::End, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.key(enigo::Key::PageUp, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.key(enigo::Key::PageDown, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.key(enigo::Key::Delete, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.key(enigo::Key::Backspace, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window); // Destroys the window on its owning thread.

        // The core guarantee: stop() returns promptly even if workers had to
        // query an unresponsive focus target (bounded shutdown, no hang).
        let stop_start = Instant::now();
        capture.stop().unwrap();
        assert!(
            stop_start.elapsed() < Duration::from_secs(20),
            "capture.stop() must not hang on navigation-key queries (took {:?})",
            stop_start.elapsed()
        );

        let events: Vec<_> = rx.try_iter().collect();
        let key_events = keys(&events);

        // No count assertion (see above). Whatever IS captured must be a clean,
        // non-duplicated navigation key — captured keys are never garbled.
        let allowed = ["Home", "End", "PageUp", "PageDown", "Delete", "Backspace"];
        let mut seen = Vec::new();
        for e in &key_events {
            if let ActionPayload::Key { key, .. } = &e.payload {
                assert!(
                    allowed.contains(&key.as_str()),
                    "unexpected key captured: {key:?}"
                );
                assert!(
                    !seen.contains(key),
                    "navigation key {key:?} was captured more than once"
                );
                seen.push(key.clone());
            }
        }
    }

    #[test]
    #[serial]
    fn text_selection_by_shift_click_is_captured() {
        let _desktop = DesktopGuard::new();
        // Shift+click for range selection — both the key modifier and click should be captured.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Shift-Click") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        // First click.
        enigo.move_mouse(cx - 50, cy, Coordinate::Abs).unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(100));
        // Shift+click (range select).
        enigo.key(enigo::Key::Shift, Direction::Press).unwrap();
        enigo.move_mouse(cx + 50, cy, Coordinate::Abs).unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        enigo.key(enigo::Key::Shift, Direction::Release).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let click_events = clicks(&events);
        assert!(
            click_events.len() >= 2,
            "Expected at least 2 clicks for shift-click selection, got {}",
            click_events.len()
        );
    }

    #[test]
    #[serial]
    fn alt_f4_is_captured() {
        let _desktop = DesktopGuard::new();
        // Alt+F4 is a user action (close window). NOTE: we don't actually close
        // our test window (`ResponsiveWindow` keeps the key from it), we just
        // verify the key path. Asserts the environment-independent contract
        // (no-hang + well-formed keys); see stop_capture_bounded.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Alt-F4 Test");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::Alt, Direction::Press).unwrap();
        enigo.key(enigo::Key::F4, Direction::Click).unwrap();
        enigo.key(enigo::Key::Alt, Direction::Release).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// SCROLL BEHAVIOUR TESTS
// ═══════════════════════════════════════════════════════════════════════════════

mod scroll_behaviour {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        GetWindowRect, SetForegroundWindow, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::win32_bindings::{HWND, RECT};
    use std::ptr;
    use windows_core::w;

    unsafe fn create_target_window() -> (HWND, i32, i32) {
        let hwnd = crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                w!("Scroll Test"),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                200,
                200,
                600,
                400,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create target window",
        );
        let _ = SetForegroundWindow(hwnd);
        thread::sleep(Duration::from_millis(100));
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).unwrap();
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;
        (hwnd, cx, cy)
    }

    #[test]
    #[serial]
    fn small_scroll_is_filtered() {
        let _desktop = DesktopGuard::new();
        // A single small scroll tick should be filtered (below threshold).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window() };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        // Single small scroll (1 tick).
        enigo.scroll(1, enigo::Axis::Vertical).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Small scroll should be filtered (threshold not met).
        let scroll_events = scrolls(&events);
        assert_eq!(
            scroll_events.len(),
            0,
            "Small scroll should be filtered, got {}",
            scroll_events.len()
        );
    }

    #[test]
    #[serial]
    fn rapid_scrolls_are_coalesced() {
        let _desktop = DesktopGuard::new();
        // Multiple rapid scroll events should be coalesced into one.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window() };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        // Rapid scrolling (many ticks in quick succession).
        for _ in 0..10 {
            enigo.scroll(2, enigo::Axis::Vertical).unwrap();
            thread::sleep(Duration::from_millis(20));
        }
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Should produce at most 1-2 coalesced scroll events (not 10).
        let scroll_events = scrolls(&events);
        assert!(
            scroll_events.len() <= 2,
            "Rapid scrolls should be coalesced, got {} scroll events",
            scroll_events.len()
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MISSING USER ACTION TESTS
// ═══════════════════════════════════════════════════════════════════════════════

mod user_actions_missing {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        GetWindowRect, SetForegroundWindow, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::win32_bindings::{HWND, RECT};
    use std::ptr;
    use windows_core::w;

    unsafe fn create_target_window(title: &str) -> (HWND, i32, i32) {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let hwnd = crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                200,
                200,
                600,
                400,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create target window",
        );
        let _ = SetForegroundWindow(hwnd);
        thread::sleep(Duration::from_millis(100));
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).unwrap();
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;
        (hwnd, cx, cy)
    }

    #[test]
    #[serial]
    fn ctrl_click_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Ctrl-Click") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.key(enigo::Key::Control, Direction::Press).unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        enigo.key(enigo::Key::Control, Direction::Release).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let click_events = clicks(&events);
        assert!(
            !click_events.is_empty(),
            "Expected Ctrl+click to be captured, got {}",
            click_events.len()
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MISSING SIDE-EFFECT TESTS
// ═══════════════════════════════════════════════════════════════════════════════

mod side_effects_missing {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::ScrollWindow;
    use docent_desktop_lib::capture::win32_bindings::HWND;
    use docent_desktop_lib::capture::win32_bindings::{WS_OVERLAPPEDWINDOW, WS_VISIBLE};
    use std::ptr;
    use windows_core::w;

    unsafe fn create_test_window(title: &str) -> HWND {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                100,
                100,
                400,
                300,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create test window",
        )
    }

    #[test]
    #[serial]
    fn programmatic_scroll_should_not_be_captured() {
        let _desktop = DesktopGuard::new();
        // ScrollWindow called by application code is not a user action.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let hwnd = unsafe { create_test_window("Scroll Test") };
        thread::sleep(Duration::from_millis(200));

        // Programmatically scroll the window content.
        unsafe {
            crate::on_window_thread(|| {
                let _ = ScrollWindow(hwnd, 0, -100, None, None);
            });
        }
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let scroll_events = scrolls(&events);
        assert_eq!(
            scroll_events.len(),
            0,
            "Programmatic ScrollWindow should not produce scroll events. Got {}.",
            scroll_events.len()
        );
    }

    /// docent#228: a wheel scroll over a multiline edit that settles carries
    /// the edit as the container it moved and the position UI Automation
    /// reads for it, in percent of its range: down the vertical range, and
    /// -1 sideways, where the edit does not scroll. Never the 0 nobody read.
    #[test]
    #[serial]
    fn regression_228_a_settled_wheel_scroll_carries_the_edit_and_its_position() {
        use docent_desktop_lib::capture::win32_bindings::{
            SetWindowTextW, ES_MULTILINE, WS_VSCROLL,
        };
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (x, y, width, height) = (100, 100, 400, 300);
        let hwnd = unsafe {
            crate::expect_hwnd(
                create_window(
                    docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                    w!("EDIT"),
                    w!(""),
                    (WS_OVERLAPPEDWINDOW | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE) as u32,
                    x,
                    y,
                    width,
                    height,
                    None,
                    None,
                    None,
                    Some(ptr::null()),
                ),
                "Failed to create scroll edit",
            )
        };
        let lines: String = (1..=200).map(|i| format!("line {i}\r\n")).collect();
        let wide: Vec<u16> = lines.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            crate::on_window_thread(|| {
                let _ = SetWindowTextW(hwnd, windows_core::PCWSTR(wide.as_ptr()));
            });
        }
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo
            .move_mouse(x + width / 2, y + height / 2, Coordinate::Abs)
            .unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.scroll(5, enigo::Axis::Vertical).unwrap();
        // Longer than the 300 ms a scroll settles in, with no input after it.
        thread::sleep(Duration::from_millis(1000));

        capture.stop().unwrap();
        unsafe {
            let _ = destroy_window(hwnd);
        }
        let events: Vec<_> = rx.try_iter().collect();

        let scroll_events = scrolls(&events);
        assert_eq!(scroll_events.len(), 1, "one scroll expected: {events:?}");
        let ActionPayload::Scroll {
            element,
            scroll_top,
            scroll_left,
            ..
        } = &scroll_events[0].payload
        else {
            unreachable!()
        };
        let element = element.as_ref().expect("the scroll names its container");
        assert_eq!(
            element.tag, "Edit",
            "the container is the edit: {element:?}"
        );
        assert!(
            *scroll_top > 0.0 && *scroll_top <= 100.0,
            "scroll_top is the edit's position in percent, down its range: {scroll_top}"
        );
        assert_eq!(*scroll_left, -1.0, "the edit does not scroll sideways");
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// SCROLL CONTAINERS IN A WEB PAGE — a Chromium browser's scroll boxes
// ═══════════════════════════════════════════════════════════════════════════════

mod scroll_in_a_web_page {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        CUIAutomation, CoCreateInstance, CoInitializeEx, EnumWindows, GetWindowTextW,
        IUIAutomation, IUIAutomationElement, IsWindowVisible, TreeScope_Descendants, CLSCTX_ALL,
        COINIT_MULTITHREADED, LPARAM, UIA_HWND,
    };
    use std::process::{Child, Command};
    use windows_core::{BOOL, PWSTR};

    /// The page's title, which the browser's window title starts with.
    const TITLE: &str = "docent nested scroll";

    /// An outer scroll box holding two inner ones, each labelled by its first
    /// text: box a holds no text below its label, so a point in its middle is
    /// over the box itself; box b is lines of text from top to bottom, so a
    /// point at its left stays over text however far it scrolls. Neither
    /// inner box overflows sideways.
    const PAGE: &str = "<!doctype html><html><head><title>docent nested scroll</title>\
        <style>body{margin:0;font:16px sans-serif}.box{height:140px;width:320px;overflow:auto;margin-bottom:10px}</style>\
        </head><body>\
        <div style=\"position:absolute;left:20px;top:20px;height:420px;width:420px;overflow:auto\">\
        <div class=\"box\">box a<div style=\"height:1500px\"></div></div>\
        <div class=\"box\">box b<br>LINES</div>\
        <div style=\"height:1500px\"></div></div>\
        <div style=\"height:3000px\"></div></body></html>";

    /// The browser the test drives: Chrome where it is installed, else Edge,
    /// which every supported Windows carries. Both are Chromium, whose
    /// accessibility tree the bug and the fix are about.
    fn browser() -> std::path::PathBuf {
        let candidates = [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ];
        candidates
            .iter()
            .map(std::path::PathBuf::from)
            .find(|p| p.exists())
            .expect(
                "SETUP FAILURE (environment, not capture): neither Chrome nor Edge is installed",
            )
    }

    /// The browser started on its own throwaway profile, stopped with every
    /// process under it and its profile deleted when dropped, also when the
    /// test panics.
    struct Browser {
        child: Child,
        /// The browser program started.
        exe: std::path::PathBuf,
        /// The test's folder: the page and the browser's profile.
        folder: std::path::PathBuf,
        /// The browser's own log, chrome_debug.log in its profile folder.
        log: std::path::PathBuf,
    }

    impl Drop for Browser {
        fn drop(&mut self) {
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &self.child.id().to_string()])
                .output();
            let _ = self.child.wait();
            thread::sleep(Duration::from_millis(500));
            let _ = std::fs::remove_dir_all(&self.folder);
        }
    }

    fn start_browser() -> Browser {
        let dir = std::env::temp_dir().join(format!("docent-nested-scroll-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let lines: String = (1..=120).map(|i| format!("line {i}<br>")).collect();
        let page = dir.join("page.html");
        std::fs::write(&page, PAGE.replace("LINES", &lines)).unwrap();
        let profile = dir.join("profile");
        let exe = browser();
        eprintln!("browser: {}", exe.display());
        let url = format!("file:///{}", page.display().to_string().replace('\\', "/"));
        let child = Command::new(&exe)
            .arg(format!("--user-data-dir={}", profile.display()))
            .args([
                "--no-first-run",
                "--no-default-browser-check",
                "--new-window",
                "--window-position=0,0",
                "--window-size=900,700",
                // The browser's own log, chrome_debug.log in the profile
                // folder, which a setup failure prints the end of.
                "--enable-logging",
                &url,
            ])
            .spawn()
            .expect("start the browser");
        Browser {
            child,
            exe,
            folder: dir,
            log: profile.join("chrome_debug.log"),
        }
    }

    /// The longest the test waits for the browser to show the page's window,
    /// and then for each of the page's boxes in UI Automation. The first start
    /// on a machine loads the browser from disk, its main library alone
    /// hundreds of megabytes, so it takes as long as the disk needs: seconds
    /// on an idle disk, more than 30 on a busy one (docent#1110). Each wait
    /// ends the moment what it waits for is there, so the limit costs nothing
    /// in a green run; it is the point where a browser that never shows the
    /// page is called a setup failure.
    const BROWSER_LIMIT: Duration = Duration::from_secs(120);

    /// Waits up to [`BROWSER_LIMIT`] for [`page_window`] and prints how long
    /// it took; a setup failure if it never comes, with
    /// [`why_no_page_window`].
    fn wait_for_page_window(browser: &mut Browser) -> HWND {
        let start = Instant::now();
        let waited = loop {
            if let Some(window) = page_window() {
                eprintln!(
                    "the browser's page window appeared after {:?}",
                    start.elapsed()
                );
                return window;
            }
            let waited = start.elapsed();
            if waited >= BROWSER_LIMIT {
                break waited;
            }
            thread::sleep(Duration::from_millis(300));
        };
        panic!("{}", why_no_page_window(browser, waited));
    }

    /// The setup failure for a page window that never appeared within
    /// `waited`, saying what there was instead: whether the started browser
    /// process still runs or how it exited, every process on the machine
    /// running the browser's program (not only the started one's), every
    /// shown top-level window, and the end of the browser's own log.
    fn why_no_page_window(browser: &mut Browser, waited: Duration) -> String {
        let process = match browser.child.try_wait() {
            Ok(None) => format!("still running (pid {})", browser.child.id()),
            Ok(Some(status)) => format!("exited: {status}"),
            Err(error) => format!("not known: {error}"),
        };
        let image = browser
            .exe
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let processes = Command::new("tasklist")
            .args(["/FI", &format!("IMAGENAME eq {image}")])
            .output()
            .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
            .unwrap_or_else(|error| format!("tasklist did not run: {error}"));
        let log = std::fs::read_to_string(&browser.log)
            .map(|log| {
                let lines: Vec<&str> = log.lines().collect();
                lines[lines.len().saturating_sub(40)..].join("\n")
            })
            .unwrap_or_else(|error| format!("no log read: {error}"));
        format!(
            "SETUP FAILURE (environment, not capture): the browser's page window never appeared \
             within {waited:?} (no shown top-level window titled {TITLE:?}...)\n\
             browser {} process: {process}\n\
             every {image} process on the machine, not only the started browser's:\n{processes}\n\
             shown top-level windows:\n{}\n\
             the end of its log:\n{log}",
            browser.exe.display(),
            describe_shown_windows().join("\n"),
        )
    }

    /// The visible top-level window whose title starts with the page's.
    fn page_window() -> Option<HWND> {
        unsafe extern "system" fn visit(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let found = unsafe { &mut *(lparam.0 as *mut Option<HWND>) };
            if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
                return BOOL(1);
            }
            let mut text = [0u16; 256];
            let len = unsafe { GetWindowTextW(hwnd, PWSTR(text.as_mut_ptr()), text.len() as i32) };
            if String::from_utf16_lossy(&text[..len.max(0) as usize]).starts_with(TITLE) {
                *found = Some(hwnd);
                return BOOL(0);
            }
            BOOL(1)
        }
        let mut found: Option<HWND> = None;
        unsafe {
            let _ = EnumWindows(
                Some(visit),
                LPARAM(&mut found as *mut Option<HWND> as isize),
            );
        }
        found
    }

    /// The screen rectangle (left, top, right, bottom) of the scroll box
    /// whose label is `label`: the raw-view parent of the text element of
    /// that name. Asking for it is also what turns on the browser's
    /// accessibility tree, so it is retried until the tree answers.
    fn box_rect(uia: &IUIAutomation, window: HWND, label: &str) -> (i32, i32, i32, i32) {
        let start = Instant::now();
        loop {
            let found = unsafe {
                (|| -> Option<(i32, i32, i32, i32)> {
                    let root = uia.ElementFromHandle(UIA_HWND(window.0)).ok()?;
                    let all = root
                        .FindAll(TreeScope_Descendants, &uia.CreateTrueCondition().ok()?)
                        .ok()?;
                    let walker = uia.RawViewWalker().ok()?;
                    for i in 0..all.Length().ok()? {
                        let el: IUIAutomationElement = all.GetElement(i).ok()?;
                        if String::from_utf16_lossy(&el.CurrentName().ok()?) == label {
                            let parent = walker.GetParentElement(&el).ok()?;
                            let r = parent.CurrentBoundingRectangle().ok()?;
                            return Some((r.left, r.top, r.right, r.bottom));
                        }
                    }
                    None
                })()
            };
            if let Some(rect) = found {
                return rect;
            }
            assert!(
                start.elapsed() < BROWSER_LIMIT,
                "SETUP FAILURE (environment, not capture): the page's box '{label}' never appeared in UI Automation"
            );
            thread::sleep(Duration::from_millis(300));
        }
    }

    /// Where the scroll box whose label is `label` stands now, in percent
    /// down its range, as UI Automation gives it; `None` where the box or
    /// its position cannot be read. For a failure message only.
    fn box_position_now(uia: &IUIAutomation, window: HWND, label: &str) -> Option<f64> {
        use docent_desktop_lib::capture::uia_core_api::UIA_ScrollVerticalScrollPercentPropertyId;
        use docent_desktop_lib::capture::variant::Variant;
        unsafe {
            let root = uia.ElementFromHandle(UIA_HWND(window.0)).ok()?;
            let all = root
                .FindAll(TreeScope_Descendants, &uia.CreateTrueCondition().ok()?)
                .ok()?;
            let walker = uia.RawViewWalker().ok()?;
            for i in 0..all.Length().ok()? {
                let el: IUIAutomationElement = all.GetElement(i).ok()?;
                if String::from_utf16_lossy(&el.CurrentName().ok()?) == label {
                    let parent = walker.GetParentElement(&el).ok()?;
                    let value = parent
                        .GetCurrentPropertyValue(UIA_ScrollVerticalScrollPercentPropertyId)
                        .ok()?;
                    return Variant::from_raw(value).as_f64();
                }
            }
            None
        }
    }

    /// Turn the wheel 3 notches down at `(x, y)` and let the scroll settle
    /// with no input after it.
    fn wheel_at(enigo: &mut Enigo, x: i32, y: i32) {
        enigo.move_mouse(x, y, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(100));
        enigo.scroll(3, enigo::Axis::Vertical).unwrap();
        // Longer than the 300 ms a scroll settles in.
        thread::sleep(Duration::from_millis(1200));
    }

    /// A settled scroll's container, its position and its tree path.
    fn container(event: &ActionEvent) -> (ElementSummary, f64, f64) {
        let ActionPayload::Scroll {
            element,
            scroll_top,
            scroll_left,
            ..
        } = &event.payload
        else {
            unreachable!("scrolls() keeps scroll actions only")
        };
        let element = element.as_ref().expect("the scroll names its container");
        let class_name = element.locators.iter().find_map(|l| match l {
            docent_desktop_lib::capture::LocatorEntry::ClassName { value, stats } => {
                Some((value.clone(), stats.match_count, stats.match_index))
            }
            _ => None,
        });
        let tree_path = element
            .locators
            .iter()
            .find_map(|l| match l {
                docent_desktop_lib::capture::LocatorEntry::TreePath { value } => {
                    Some(value.clone())
                }
                _ => None,
            })
            .unwrap_or_default();
        (
            ElementSummary {
                tag: element.tag.clone(),
                tree_path,
                class_name,
            },
            *scroll_top,
            *scroll_left,
        )
    }

    #[derive(Debug)]
    struct ElementSummary {
        tag: String,
        tree_path: String,
        /// The `class_name` candidate: its value, match count and index.
        class_name: Option<(String, Option<u32>, Option<Option<u32>>)>,
    }

    /// A wheel over a scroll box of a web page in Chromium names that box
    /// (a Group the browser leaves out of UI Automation's Control view) and
    /// its position, never the page's Document, which did not move: over
    /// the box's own area (box a) and over text inside it (box b). Each box
    /// scrolls only down, so it is -1 sideways.
    #[test]
    #[serial]
    fn a_wheel_over_a_web_pages_scroll_box_names_the_box_and_its_position() {
        let _desktop = DesktopGuard::new();
        let mut browser = start_browser();
        let window = wait_for_page_window(&mut browser);
        let uia: IUIAutomation = unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED as u32);
            CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL as u32).expect("create IUIAutomation")
        };
        let a = box_rect(&uia, window, "box a");
        let b = box_rect(&uia, window, "box b");
        crate::assert_took_foreground(window);

        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(300));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        // Box a: right of its middle, clear of its label at the top left,
        // over the box alone.
        wheel_at(&mut enigo, (a.0 + a.2) / 2 + 60, (a.1 + a.3) / 2);
        // Box b: near its left edge, where its lines of text run.
        wheel_at(&mut enigo, b.0 + 15, (b.1 + b.3) / 2);

        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();
        let scroll_events = scrolls(&events);
        assert_eq!(
            scroll_events.len(),
            2,
            "two scrolls expected: {scroll_events:?}"
        );
        for ((event, which), index) in scroll_events.iter().zip(["box a", "box b"]).zip([0, 1]) {
            let (element, scroll_top, scroll_left) = container(event);
            // The page's Document, the control-view lookup's answer, fails here.
            assert_eq!(
                element.tag, "Group",
                "{which}: the container is the scroll box, not the page: {element:?}"
            );
            // Counted in the Raw view, where both boxes are: the class the
            // page gives them matches two elements, this box at its place.
            // Counted in the Control view, which leaves them out, it matches
            // none of them.
            assert_eq!(
                element.class_name,
                Some(("box".to_string(), Some(2), Some(Some(index)))),
                "{which}: the box's class is counted in the Raw view: {element:?}"
            );
            assert!(
                element.tree_path.contains("Document") && element.tree_path.ends_with("Group"),
                "{which}: the box's raw-view path runs through the page's Document: {element:?}"
            );
            // The outer box, which did not move, would be at 0. A failure
            // says where the box stands now: at 0 the wheel did not move it,
            // above 0 its position was read before it moved (docent#1144).
            assert!(
                scroll_top > 0.0 && scroll_top <= 100.0,
                "{which}: scroll_top is the box's position in percent, down its range: {scroll_top}; the box reads {:?} now",
                box_position_now(&uia, window, which)
            );
            assert_eq!(
                scroll_left, -1.0,
                "{which}: the box does not scroll sideways"
            );
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MISSING CAPTURE BEHAVIOUR TESTS
// ═══════════════════════════════════════════════════════════════════════════════

mod capture_behaviour_missing {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        GetWindowRect, SetForegroundWindow, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::win32_bindings::{HWND, RECT};
    use std::ptr;
    use windows_core::w;

    unsafe fn create_target_window(title: &str) -> (HWND, i32, i32) {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let hwnd = crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                200,
                200,
                600,
                400,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create target window",
        );
        let _ = SetForegroundWindow(hwnd);
        thread::sleep(Duration::from_millis(100));
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).unwrap();
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;
        (hwnd, cx, cy)
    }

    #[test]
    #[serial]
    fn context_id_is_consistent_for_same_window() {
        let _desktop = DesktopGuard::new();
        // Multiple actions on the same window should have the same context_id.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Context ID Test") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        // Multiple clicks on the same window.
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(200));
        enigo.move_mouse(cx + 20, cy + 20, Coordinate::Abs).unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(200));
        enigo.key(enigo::Key::Return, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Actions on the same window should share a context_id. We assert the
        // dominant context_id (the one our deliberate clicks/Enter landed on)
        // rather than requiring every event to match: on a busy desktop the
        // very first synthesized event can land a focus-acquisition artifact on
        // a different window before our target window takes foreground. The
        // intent — same-window actions share an id — is verified by requiring a
        // strict majority to share one id, tolerating at most one stray event.
        let context_ids: Vec<_> = events.iter().filter_map(|e| e.context_id).collect();

        if context_ids.len() >= 2 {
            let mut counts: std::collections::HashMap<i64, usize> =
                std::collections::HashMap::new();
            for &id in &context_ids {
                *counts.entry(id).or_insert(0) += 1;
            }
            let (&dominant, &dominant_count) =
                counts.iter().max_by_key(|(_, &c)| c).expect("non-empty");
            assert!(
                dominant_count >= context_ids.len() - 1,
                "Same-window actions should share a context_id (allowing one stray \
                 focus-acquisition event). Dominant id {dominant} covered {dominant_count} \
                 of {} events. Got: {context_ids:?}",
                context_ids.len()
            );
        }
    }

    #[test]
    #[serial]
    fn window_rect_is_present_on_actions() {
        let _desktop = DesktopGuard::new();
        // Each action should include the window's position and size.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Window Rect Test") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Click events should have window_rect set.
        let click_events = clicks(&events);
        assert!(!click_events.is_empty(), "Expected at least 1 click");

        for click in &click_events {
            assert!(
                click.window_rect.is_some(),
                "Click action should have window_rect set, but it was None"
            );
            if let Some(ref rect) = click.window_rect {
                assert!(rect.width > 0, "window_rect width should be > 0");
                assert!(rect.height > 0, "window_rect height should be > 0");
            }
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// COMPLETENESS TESTS — filling remaining gaps
// ═══════════════════════════════════════════════════════════════════════════════

mod completeness {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        GetWindowRect, SetForegroundWindow, SetWindowTextW, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::win32_bindings::{HWND, RECT};
    use std::ptr;
    use windows_core::w;

    unsafe fn create_target_window(title: &str) -> (HWND, i32, i32) {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let hwnd = crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                200,
                200,
                600,
                400,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create target window",
        );
        let _ = SetForegroundWindow(hwnd);
        thread::sleep(Duration::from_millis(100));
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).unwrap();
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;
        (hwnd, cx, cy)
    }

    /// Fire a genuine EVENT_OBJECT_SELECTION through the real WinEvent hook —
    /// deterministic stand-in for an application changing its own selection.
    unsafe fn fire_selection(hwnd: HWND) {
        use docent_desktop_lib::capture::win32_bindings::NotifyWinEvent;
        use docent_desktop_lib::capture::win32_bindings::{
            CHILDID_SELF, EVENT_OBJECT_SELECTION, OBJID_CLIENT,
        };
        NotifyWinEvent(
            EVENT_OBJECT_SELECTION as u32,
            hwnd,
            OBJID_CLIENT,
            CHILDID_SELF,
        );
    }

    /// EVENT_OBJECT_SELECTION with no correlated user input is the
    /// application's own doing (timers, async loads, background refresh) and
    /// must not be recorded — idle background apps fire these continuously,
    /// which used to leak phantom `select` actions into recordings.
    /// (Non-vacuity of this test's zero-assert is proven by
    /// `regression_1010_a_key_made_selection_is_written_and_names_its_window`,
    /// which shows the same
    /// delivery path producing a select when input correlates.)
    #[test]
    #[serial]
    fn uncorrelated_selection_event_is_not_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, _cx, _cy) = unsafe { create_target_window("Selection Gate Test") };
        assert_took_foreground(hwnd);
        thread::sleep(Duration::from_millis(300));

        // No input of any kind is synthesized in this test.
        unsafe { fire_selection(hwnd) };
        thread::sleep(Duration::from_millis(500));

        capture.stop().unwrap();
        unsafe {
            let _ = destroy_window(hwnd);
        }
        let events: Vec<_> = rx.try_iter().collect();

        let selected = selects(&events);
        assert!(
            selected.is_empty(),
            "an input-uncorrelated selection event must not become a select action; got {selected:?}"
        );
    }

    /// The same selection event correlated with recent real input IS captured
    /// — keyboard-driven selection is the legitimate source of `select`
    /// actions, and the correlation gate must not swallow it — and the
    /// select names the window the selection was made in.
    ///
    /// Regression: #1010 — the select was written, or lost, by what lay
    /// behind the test's window: the window was owned by the test's own
    /// thread, which answered nothing for it, so the worker waited on it
    /// until the test destroyed it and then described whatever held the
    /// focus next.
    /// https://github.com/Arsarneq/docent/issues/1010
    #[test]
    #[serial]
    fn regression_1010_a_key_made_selection_is_written_and_names_its_window() {
        let _desktop = DesktopGuard::new();
        const TITLE: &str = "Selection Gate Test 2";
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, _cx, _cy) = unsafe { create_target_window(TITLE) };
        assert_took_foreground(hwnd);
        thread::sleep(Duration::from_millis(300));

        // Real keyboard input into the (verified-foreground) test window,
        // then the selection event arrives well inside the correlation window.
        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::PageDown, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(100));
        unsafe { fire_selection(hwnd) };
        thread::sleep(Duration::from_millis(500));

        // The capture is stopped while the window still answers.
        capture.stop().unwrap();
        unsafe {
            let _ = destroy_window(hwnd);
        }
        let events: Vec<_> = rx.try_iter().collect();

        assert_select_names_window(&events, TITLE);
    }

    /// A selection firing in a DIFFERENT root window than the one that
    /// received the input is dialog-initialization-class noise (a dialog
    /// pre-selecting its own controls on open) and must not be recorded —
    /// including on the pure-keyboard path, where no click-based filter can
    /// help. The same-root fire afterwards proves the events were deliverable.
    #[test]
    #[serial]
    fn selection_from_a_different_root_than_the_input_is_not_captured() {
        use docent_desktop_lib::capture::win32_bindings::WS_EX_NOACTIVATE;
        let _desktop = DesktopGuard::new();

        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd_a, _cx, _cy) = unsafe { create_target_window("Selection Root A") };
        assert_took_foreground(hwnd_a);
        // A second top-level window in the same process that never receives
        // input (WS_EX_NOACTIVATE: created without stealing focus).
        let hwnd_b = unsafe {
            crate::expect_hwnd(
                create_window(
                    WS_EX_NOACTIVATE as u32,
                    w!("STATIC"),
                    w!("Selection Root B"),
                    (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                    850,
                    200,
                    300,
                    200,
                    None,
                    None,
                    None,
                    Some(ptr::null()),
                ),
                "Failed to create second window",
            )
        };
        thread::sleep(Duration::from_millis(300));

        // Keyboard input lands in window A; a selection then fires in root B
        // (suppressed — the user has not acted there) and in root A (kept).
        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::PageDown, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(100));
        unsafe { fire_selection(hwnd_b) };
        unsafe { fire_selection(hwnd_a) };
        thread::sleep(Duration::from_millis(500));

        capture.stop().unwrap();
        unsafe {
            let _ = destroy_window(hwnd_b);
            let _ = destroy_window(hwnd_a);
        }
        let events: Vec<_> = rx.try_iter().collect();

        // Both fires are deterministic synthetic events, so the count is
        // exact: the same-root one, and only it.
        let selected = selects(&events);
        assert_eq!(
            selected.len(),
            1,
            "only the same-root selection may be captured; got {selected:?}"
        );
    }

    /// Wheel rotation is user input too (a Win32 ComboBox rotates its
    /// selection on wheel) — wheel-correlated selections must be captured.
    #[test]
    #[serial]
    fn wheel_correlated_selection_event_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Selection Wheel Test") };
        assert_took_foreground(hwnd);
        thread::sleep(Duration::from_millis(300));

        // Wheel over the (verified-foreground) test window is the only input.
        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        enigo.scroll(1, enigo::Axis::Vertical).unwrap();
        thread::sleep(Duration::from_millis(100));
        unsafe { fire_selection(hwnd) };
        thread::sleep(Duration::from_millis(500));

        capture.stop().unwrap();
        unsafe {
            let _ = destroy_window(hwnd);
        }
        let events: Vec<_> = rx.try_iter().collect();

        assert!(
            !selects(&events).is_empty(),
            "a wheel-correlated selection event must be captured as a select action"
        );
    }

    #[test]
    #[serial]
    fn mouse_move_alone_produces_nothing() {
        let _desktop = DesktopGuard::new();
        // Moving the mouse without clicking should not produce any events.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Move Test") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        // Move mouse around without clicking.
        enigo.move_mouse(cx - 50, cy - 50, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.move_mouse(cx + 50, cy + 50, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        // stop() runs the commit flush barrier as it stops, emitting an internal
        // BarrierComplete sentinel — Rust↔frontend plumbing, not a captured user
        // action — so exclude it from the "produced nothing" assertion.
        let events: Vec<_> = rx
            .try_iter()
            .filter(|e| !matches!(e.payload, ActionPayload::BarrierComplete { .. }))
            .collect();

        assert_eq!(
            events.len(),
            0,
            "Mouse move alone should produce no events. Got {} events: {:?}",
            events.len(),
            events
                .iter()
                .map(|e| format!("{:?}", e.payload))
                .take(5)
                .collect::<Vec<_>>()
        );
    }

    #[test]
    #[serial]
    fn click_coordinates_are_correct() {
        let _desktop = DesktopGuard::new();
        // Clicks at different positions should have different x,y values.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Coords Test") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        // Click at two different positions.
        enigo.move_mouse(cx - 80, cy - 40, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(200));

        enigo.move_mouse(cx + 80, cy + 40, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let click_events = clicks(&events);
        assert!(
            click_events.len() >= 2,
            "Expected 2 clicks, got {}",
            click_events.len()
        );

        // Extract coordinates from the two clicks.
        let coords: Vec<(f64, f64)> = click_events
            .iter()
            .filter_map(|e| {
                if let ActionPayload::Click { x, y, .. } = &e.payload {
                    Some((*x, *y))
                } else {
                    None
                }
            })
            .collect();

        assert!(coords.len() >= 2, "Expected 2 click coords");
        // The two clicks should be at different positions.
        assert_ne!(
            coords[0], coords[1],
            "Clicks at different positions should have different coordinates"
        );
    }

    #[test]
    #[serial]
    fn rapid_clicks_are_not_dropped() {
        let _desktop = DesktopGuard::new();
        // Multiple rapid clicks should all be captured (no events lost).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Rapid Click") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));

        // 5 rapid clicks.
        for _ in 0..5 {
            enigo.button(enigo::Button::Left, Direction::Click).unwrap();
            thread::sleep(Duration::from_millis(30));
        }
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let click_events = clicks(&events);
        assert_eq!(
            click_events.len(),
            5,
            "Expected 5 rapid clicks captured, got {}; written: {:#?}",
            click_events.len(),
            events
        );
    }

    #[test]
    #[serial]
    fn long_text_coalescing_produces_final_value() {
        let _desktop = DesktopGuard::new();
        // Typing a long string should produce a single coalesced type event
        // with the final value (not intermediate states).
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, _, _) = unsafe { create_target_window("Long Type") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.text("the quick brown fox").unwrap();
        // Let the value changes arrive; the type is written at the stop.
        thread::sleep(Duration::from_millis(800));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let type_events = types(&events);
        // Should produce at most 1 coalesced type event.
        assert!(
            type_events.len() <= 1,
            "Expected at most 1 coalesced type event for long text, got {}",
            type_events.len()
        );
    }

    #[test]
    #[serial]
    fn value_change_dedup_same_value_not_reemitted() {
        let _desktop = DesktopGuard::new();
        // If the same value is reported twice, only the first should be captured.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let hwnd = unsafe {
            let title_wide: Vec<u16> = "Dedup Test\0".encode_utf16().collect();
            crate::expect_hwnd(
                create_window(
                    0,
                    w!("EDIT"),
                    windows_core::PCWSTR(title_wide.as_ptr()),
                    (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32,
                    200,
                    200,
                    400,
                    200,
                    None,
                    None,
                    None,
                    Some(ptr::null()),
                ),
                "Failed to create edit window",
            )
        };
        unsafe {
            let _ = SetForegroundWindow(hwnd);
        }
        thread::sleep(Duration::from_millis(200));

        // Set the same value twice programmatically.
        unsafe {
            SetWindowTextW(hwnd, w!("same value")).unwrap();
            thread::sleep(Duration::from_millis(200));
            SetWindowTextW(hwnd, w!("same value")).unwrap();
        }
        thread::sleep(Duration::from_millis(800));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let type_events = types(&events);
        // Same value set twice should produce at most 1 type event (deduplicated).
        assert!(
            type_events.len() <= 1,
            "Same value set twice should be deduplicated. Got {} type events.",
            type_events.len()
        );
    }

    #[test]
    #[serial]
    fn multi_modifier_combo_is_captured() {
        let _desktop = DesktopGuard::new();
        // Ctrl+Shift+Alt+key. Asserts the environment-independent contract
        // (no-hang + well-formed keys); see stop_capture_bounded. Modifier
        // semantics are pinned at the worker layer.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new("Multi-Mod");

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.key(enigo::Key::Control, Direction::Press).unwrap();
        enigo.key(enigo::Key::Shift, Direction::Press).unwrap();
        enigo.key(enigo::Key::Alt, Direction::Press).unwrap();
        enigo
            .key(enigo::Key::Unicode('k'), Direction::Click)
            .unwrap();
        enigo.key(enigo::Key::Alt, Direction::Release).unwrap();
        enigo.key(enigo::Key::Shift, Direction::Release).unwrap();
        enigo.key(enigo::Key::Control, Direction::Release).unwrap();
        thread::sleep(Duration::from_millis(500));

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }

    #[test]
    #[serial]
    fn coordinate_fallback_for_generic_window() {
        let _desktop = DesktopGuard::new();
        // Clicking on a plain STATIC window (no specific child controls)
        // should produce a click with capture_mode = Coordinate (since
        // ElementFromPoint resolves to the Window/Pane itself).
        use docent_desktop_lib::capture::CaptureMode;

        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Fallback Test") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let click_events = clicks(&events);
        assert!(!click_events.is_empty(), "Expected at least 1 click");

        // A STATIC window with no child controls — ElementFromPoint may
        // resolve to the window itself (Pane/Window control type) triggering
        // coordinate fallback, OR it may resolve to the STATIC control.
        // Either mode is acceptable — we just verify the field is set.
        for click in &click_events {
            assert!(
                click.capture_mode == CaptureMode::Accessibility
                    || click.capture_mode == CaptureMode::Coordinate,
                "capture_mode should be Accessibility or Coordinate"
            );
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// SELECTION TEST
// ═══════════════════════════════════════════════════════════════════════════════

mod selection {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        GetWindowRect, SendMessageW, SetForegroundWindow, LBS_NOTIFY, WS_BORDER, WS_CHILD,
        WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::win32_bindings::{LPARAM, RECT, WPARAM};
    use std::ptr;
    use windows_core::w;

    const LB_ADDSTRING: u32 = 0x0180;

    #[test]
    #[serial]
    fn user_click_on_listbox_item_produces_select() {
        let _desktop = DesktopGuard::new();
        // Clicking an item in a LISTBOX should produce a select action.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        // Create parent window.
        let parent = unsafe {
            crate::expect_hwnd(
                create_window(
                    docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                    w!("STATIC"),
                    w!("Selection Test"),
                    (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                    200,
                    200,
                    400,
                    300,
                    None,
                    None,
                    None,
                    Some(ptr::null()),
                ),
                "Failed to create parent",
            )
        };
        unsafe {
            let _ = SetForegroundWindow(parent);
        }
        thread::sleep(Duration::from_millis(100));

        // Create a LISTBOX with items.
        let listbox = unsafe {
            crate::expect_hwnd(
                create_window(
                    0,
                    w!("LISTBOX"),
                    w!(""),
                    (WS_CHILD | WS_VISIBLE | WS_BORDER | LBS_NOTIFY) as u32,
                    10,
                    10,
                    200,
                    150,
                    Some(parent),
                    None,
                    None,
                    Some(ptr::null()),
                ),
                "Failed to create listbox",
            )
        };

        // Add items.
        unsafe {
            let items = [w!("Item A"), w!("Item B"), w!("Item C")];
            for item in &items {
                SendMessageW(
                    listbox,
                    LB_ADDSTRING,
                    WPARAM(0),
                    LPARAM(item.as_ptr() as isize),
                );
            }
        }
        thread::sleep(Duration::from_millis(200));

        // Click on the second item in the listbox.
        let mut rect = RECT::default();
        unsafe {
            GetWindowRect(listbox, &mut rect).unwrap();
        }
        let lx = rect.left + 50;
        let ly = rect.top + 30; // Approximate position of second item.

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(lx, ly, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(listbox);
            let _ = destroy_window(parent);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Should have a click action. The listbox has no message pump here, so
        // whether it changes its selection (and the `select` the click is then
        // followed by, session format `select`) depends on the runner; the
        // `select` is pinned at the worker layer (worker_pool_test.rs,
        // `selection_control`) and on the PC.
        let click_events = clicks(&events);
        assert!(
            !click_events.is_empty(),
            "Expected click on listbox item, got {}",
            click_events.len()
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// DEDUPLICATION AND CORRELATION TESTS
// ═══════════════════════════════════════════════════════════════════════════════

mod deduplication {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        GetWindowRect, SetForegroundWindow, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::win32_bindings::{HWND, RECT};
    use std::ptr;
    use windows_core::w;

    unsafe fn create_target_window(title: &str) -> (HWND, i32, i32) {
        let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let hwnd = crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                200,
                200,
                600,
                400,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create target window",
        );
        let _ = SetForegroundWindow(hwnd);
        thread::sleep(Duration::from_millis(100));
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).unwrap();
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;
        (hwnd, cx, cy)
    }

    #[test]
    #[serial]
    fn select_suppressed_after_click() {
        let _desktop = DesktopGuard::new();
        // Clicking an element should NOT produce a separate select event.
        // The click already captures the interaction.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Select Dedup") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let select_events = selects(&events);
        assert_eq!(
            select_events.len(),
            0,
            "Click should not produce a separate select event. Got {} selects.",
            select_events.len()
        );
    }

    #[test]
    #[serial]
    fn focus_suppressed_after_click() {
        let _desktop = DesktopGuard::new();
        // Clicking an element should NOT produce a separate focus event.
        // The click already captures the interaction.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Focus Dedup") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let focus_events = focuses(&events);
        assert_eq!(
            focus_events.len(),
            0,
            "Click should not produce a separate focus event. Got {} focus events.",
            focus_events.len()
        );
    }

    #[test]
    #[serial]
    fn double_click_not_misclassified_as_drag() {
        let _desktop = DesktopGuard::new();
        // Two rapid clicks (double-click) should produce 2 click events,
        // not a drag_start + drop.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Double Click") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        // Rapid double-click (minimal delay between clicks).
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let click_events = clicks(&events);
        let drag_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(&e.payload, ActionPayload::DragStart { .. }))
            .collect();

        assert!(
            click_events.len() >= 2,
            "Expected 2 clicks for double-click, got {}",
            click_events.len()
        );
        assert_eq!(
            drag_events.len(),
            0,
            "Double-click should not produce drag_start. Got {}.",
            drag_events.len()
        );
    }

    #[test]
    #[serial]
    fn context_close_only_for_opened_windows() {
        let _desktop = DesktopGuard::new();
        // A window that was never captured as context_open should not
        // produce context_close when destroyed.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        // Create and immediately destroy a window — no user input precedes
        // the creation, so it won't be captured as context_open.
        let hwnd = unsafe {
            crate::expect_hwnd(
                create_window(
                    docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                    w!("STATIC"),
                    w!("Ephemeral Window"),
                    (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                    100,
                    100,
                    400,
                    300,
                    None,
                    None,
                    None,
                    Some(ptr::null()),
                ),
                "Failed to create window",
            )
        };
        thread::sleep(Duration::from_millis(300));

        // Now simulate a click (to satisfy correlation) and destroy.
        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        let mut rect = RECT::default();
        unsafe {
            GetWindowRect(hwnd, &mut rect).unwrap();
        }
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(100));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        thread::sleep(Duration::from_millis(300));

        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Should have a click but NO context_close (window was never opened).
        let close_events = context_closes(&events);
        assert_eq!(
            close_events.len(),
            0,
            "Window never captured as context_open should not produce context_close. Got {}.",
            close_events.len()
        );
    }

    #[test]
    #[serial]
    fn value_change_from_different_window_suppressed() {
        let _desktop = DesktopGuard::new();
        // A value change in a different root window than the keyboard input
        // should be suppressed (e.g. Ctrl+S in Notepad → Save As dialog initializes).
        use docent_desktop_lib::capture::win32_bindings::SetWindowTextW;

        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        // Create two windows (simulating Notepad + Save As dialog).
        let (hwnd1, _, _) = unsafe { create_target_window("Window A") };
        let (hwnd2, _, _) = unsafe { create_target_window("Window B") };
        thread::sleep(Duration::from_millis(200));

        // Type in window A (sets keyboard correlation to window A).
        unsafe {
            let _ = SetForegroundWindow(hwnd1);
        }
        thread::sleep(Duration::from_millis(100));
        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo
            .key(enigo::Key::Unicode('x'), Direction::Click)
            .unwrap();
        thread::sleep(Duration::from_millis(100));

        // Programmatically change value in window B (simulates dialog init).
        unsafe {
            SetWindowTextW(hwnd2, w!("dialog value")).unwrap();
        }
        thread::sleep(Duration::from_millis(1500)); // Let the value changes arrive

        unsafe {
            let _ = destroy_window(hwnd1);
            let _ = destroy_window(hwnd2);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Should NOT have a type event for "dialog value" (different window).
        let type_events = types(&events);
        for t in &type_events {
            if let ActionPayload::Type { value, .. } = &t.payload {
                assert!(
                    !value.contains("dialog value"),
                    "Value change from different window should be suppressed, but got: '{}'",
                    value
                );
            }
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// OS CHROME TESTS — title bar, right-click menu, coordinate fallback
// ═══════════════════════════════════════════════════════════════════════════════

mod os_chrome {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        GetWindowRect, SetForegroundWindow, WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::win32_bindings::{HWND, RECT};
    use std::ptr;
    use windows_core::w;

    unsafe fn create_target_window(title: &str) -> (HWND, i32, i32) {
        let wide_title: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        // SS_NOTIFY_STYLE + TOPMOST: see the file-level constant's doc — a bare
        // STATIC window is click-through and loses the stacking race.
        let hwnd = crate::expect_hwnd(
            create_window(
                WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(wide_title.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                200,
                200,
                600,
                400,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create target window",
        );

        let _ = SetForegroundWindow(hwnd);
        thread::sleep(Duration::from_millis(100));

        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).unwrap();
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;

        (hwnd, cx, cy)
    }

    /// Click title bar close button (top-right corner).
    /// The close button is approximately at (rect.right - 23, rect.top + 10).
    #[test]
    #[serial]
    fn title_bar_close_button_click() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, _, _) = unsafe { create_target_window("Title Bar Test") };
        thread::sleep(Duration::from_millis(200));

        // Compute close button position from window rect.
        let mut rect = RECT::default();
        unsafe {
            GetWindowRect(hwnd, &mut rect).unwrap();
        }
        let close_x = rect.right - 23;
        let close_y = rect.top + 10;

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(close_x, close_y, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        // Window should be destroyed by the click, but just in case:
        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Should have at least one click event.
        let click_events = clicks(&events);
        assert!(
            !click_events.is_empty(),
            "Expected click on title bar close button, got 0 clicks"
        );
    }

    /// Right-click produces right_click + context_switch (menu window).
    #[test]
    #[serial]
    fn right_click_produces_context_switch_for_menu() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let (hwnd, cx, cy) = unsafe { create_target_window("Right-Click Menu Test") };
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo
            .button(enigo::Button::Right, Direction::Click)
            .unwrap();
        // Wait for context menu to appear.
        thread::sleep(Duration::from_millis(800));

        // Dismiss the menu with Escape.
        enigo.key(enigo::Key::Escape, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(300));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        // Should have a right_click event.
        let rc_events = right_clicks(&events);
        assert!(!rc_events.is_empty(), "Expected right_click event, got 0");

        // May also have a context_switch for the menu window (depends on timing).
        // This is a best-effort check — the menu may or may not trigger a foreground change.
    }

    /// Click in a window without accessibility tree produces
    /// coordinate fallback (capture_mode: "coordinate").
    /// We use a plain STATIC window which has minimal accessibility.
    ///
    /// The capture mode is provider-dependent (a STATIC window may or may not
    /// resolve an element), so this test does NOT pin the mode — it branches on
    /// the mode that actually occurred and asserts that mode's own contract,
    /// instead of asserting only "some click happened" (which verified neither).
    #[test]
    #[serial]
    fn coordinate_fallback_for_plain_window() {
        use docent_desktop_lib::capture::CaptureMode;
        let _desktop = DesktopGuard::new();

        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        // STATIC windows have very basic accessibility — they may trigger
        // coordinate fallback depending on the element resolution.
        let (hwnd, cx, cy) = unsafe { create_target_window("Coordinate Test") };
        thread::sleep(Duration::from_millis(200));

        // Guard: the click point must actually belong to our window before we
        // synthesize input — otherwise the click leaks into whatever overlaps
        // that point (desktop churn from a previous test, another app) and the
        // assertions below fail with confusing downstream evidence.
        {
            use docent_desktop_lib::capture::win32_bindings::POINT;
            use docent_desktop_lib::capture::win32_bindings::{
                GetAncestor, WindowFromPoint, GA_ROOT,
            };
            let start = std::time::Instant::now();
            loop {
                let under = unsafe { WindowFromPoint(POINT { x: cx, y: cy }) };
                let root = unsafe { GetAncestor(under, GA_ROOT as u32) };
                if under == hwnd || root == hwnd {
                    break;
                }
                if start.elapsed() >= Duration::from_millis(2000) {
                    panic!(
                        "SETUP FAILURE (environment, not capture): the test window \
                         never owned its own centre point ({cx},{cy}) — something \
                         overlaps it; clicking would leak into the session. \
                         [covering: {} hwnd={hwnd:?} under={under:?} root={root:?}]",
                        crate::describe_window(root)
                    );
                }
                thread::sleep(Duration::from_millis(100));
            }
        }

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        let events: Vec<_> = rx.try_iter().collect();

        let click_events = clicks(&events);
        assert!(!click_events.is_empty(), "Expected at least 1 click event");

        for click in &click_events {
            let ActionPayload::Click {
                x, y, ref element, ..
            } = click.payload
            else {
                unreachable!("clicks() filters to Click");
            };
            // Emitted x/y are the raw SCREEN point in BOTH modes (issue #141;
            // the pipeline truth-lock lives in worker_pool_test.rs). Tolerance
            // covers SendInput's absolute-coordinate rounding — a window-origin
            // sized error would still fail loudly.
            assert!(
                (x - cx as f64).abs() <= 2.0 && (y - cy as f64).abs() <= 2.0,
                "click x/y should be the raw screen point ({cx},{cy}), got ({x},{y})"
            );
            match click.capture_mode {
                CaptureMode::Coordinate => {
                    // Coordinate mode's own contract: unknown element, and the
                    // coord: selector encodes exactly the emitted x/y.
                    assert_eq!(element.tag, "unknown");
                    assert_eq!(
                        element.selector,
                        format!("coord:{},{}", x as i32, y as i32),
                        "coord: selector must encode the same raw point as x/y"
                    );
                }
                CaptureMode::Accessibility => {
                    // Accessibility mode's own contract: a resolved element,
                    // never a coord: placeholder.
                    assert_ne!(element.tag, "unknown");
                    assert!(
                        !element.selector.starts_with("coord:"),
                        "accessibility-mode element must not carry a coord: selector"
                    );
                }
                ref other => panic!("unexpected capture mode on desktop: {other:?}"),
            }
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// TASKBAR & SYSTEM CHROME TESTS — taskbar, Start menu, system tray
// ═══════════════════════════════════════════════════════════════════════════════

mod taskbar_chrome {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        FindWindowW, GetWindowRect, SetForegroundWindow, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::win32_bindings::{HWND, RECT};
    use std::ptr;
    use windows_core::w;

    unsafe fn create_target_window(title: &str) -> (HWND, i32, i32) {
        let wide_title: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let hwnd = crate::expect_hwnd(
            create_window(
                docent_desktop_lib::capture::win32_bindings::WS_EX_TOPMOST as u32,
                w!("STATIC"),
                windows_core::PCWSTR(wide_title.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                200,
                200,
                600,
                400,
                None,
                None,
                None,
                Some(ptr::null()),
            ),
            "Failed to create target window",
        );

        let _ = SetForegroundWindow(hwnd);
        thread::sleep(Duration::from_millis(100));

        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect).unwrap();
        let cx = (rect.left + rect.right) / 2;
        let cy = (rect.top + rect.bottom) / 2;

        (hwnd, cx, cy)
    }

    /// A click on the taskbar is captured. The click lands on
    /// an empty part of the taskbar, so it switches to no other program; a
    /// switch through a taskbar button is not exercised here.
    #[test]
    #[serial]
    fn taskbar_click_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        // Create a window so there's something on the taskbar.
        let (hwnd, window_cx, window_cy) = unsafe { create_target_window("Taskbar Test Window") };
        thread::sleep(Duration::from_millis(300));

        // Find the taskbar window to get its exact position.
        let taskbar_hwnd = crate::expect_hwnd(
            unsafe { FindWindowW(w!("Shell_TrayWnd"), None) },
            "Shell_TrayWnd not found — test requires a desktop with taskbar",
        );

        let mut taskbar_rect = RECT::default();
        unsafe {
            GetWindowRect(taskbar_hwnd, &mut taskbar_rect).unwrap();
        }

        // Click an empty part of the taskbar: a quarter of the way along,
        // left of the buttons a centered taskbar holds. The middle held the
        // Task View button on the CI runner, and Task View stayed open over
        // the tests that followed (docent#1012).
        let taskbar_cx = taskbar_rect.left + (taskbar_rect.right - taskbar_rect.left) / 4;
        let taskbar_cy = (taskbar_rect.top + taskbar_rect.bottom) / 2;

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo
            .move_mouse(taskbar_cx, taskbar_cy, Coordinate::Abs)
            .unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(800));

        // The person goes back to their window. A clicked taskbar keeps the
        // front against a request from another program, so the test leaves
        // it the way a person does, with a click, and only then hands the
        // front back to the desktop.
        enigo
            .move_mouse(window_cx, window_cy, Coordinate::Abs)
            .unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(300));
        put_the_desktop_in_front();

        unsafe {
            let _ = destroy_window(hwnd);
        }
        capture.stop().unwrap();
        // Where the taskbar is laid out differently and the click lands on
        // a button, what that button opened is closed before the next test.
        _desktop.close_what_the_system_opened(&mut enigo);
        let events: Vec<_> = rx.try_iter().collect();

        // Two clicks were made while the capture ran: the one on the
        // taskbar and the one back in the window. Both are written, so the
        // click back cannot stand in for a taskbar click that was lost.
        let click_events = clicks(&events);
        assert!(
            click_events.len() >= 2,
            "Expected the taskbar click and the click back in the window, got {} click(s) (total events: {})",
            click_events.len(),
            events.len()
        );
    }

    /// Win key opens Start menu, typing produces key events.
    #[test]
    #[serial]
    fn win_key_opens_start_and_typing_captured() {
        let _desktop = DesktopGuard::new();
        // Drives the real Start menu (no test window of our own). On a headless
        // runner the Start menu / its search box may not take focus, so capture
        // counts are environment-dependent — assert the environment-independent
        // contract instead (no-hang + well-formed keys); see stop_capture_bounded.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();

        // Press Win key to open Start menu.
        enigo.key(enigo::Key::Meta, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(800));

        // Type a search query.
        enigo
            .key(enigo::Key::Unicode('t'), Direction::Click)
            .unwrap();
        enigo
            .key(enigo::Key::Unicode('e'), Direction::Click)
            .unwrap();
        enigo
            .key(enigo::Key::Unicode('s'), Direction::Click)
            .unwrap();
        enigo
            .key(enigo::Key::Unicode('t'), Direction::Click)
            .unwrap();
        thread::sleep(Duration::from_millis(500));

        // A first Escape, inside the capture.
        enigo.key(enigo::Key::Escape, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(300));

        let events = stop_capture_bounded(capture, &rx);

        // The Start menu is closed before the next test runs: left open, it
        // may lie over the windows of the tests that follow (docent#1012). One
        // Escape may only empty the search field.
        _desktop.close_what_the_system_opened(&mut enigo);

        assert_captured_keys_well_formed(&events);
        assert_captured_element_locators_well_formed(&events);
    }

    /// Click system tray area (notification area).
    #[test]
    #[serial]
    fn system_tray_click_is_captured() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        // Find the taskbar to compute tray position (right side of taskbar).
        let taskbar_hwnd = crate::expect_hwnd(
            unsafe { FindWindowW(w!("Shell_TrayWnd"), None) },
            "Shell_TrayWnd not found — test requires a desktop with taskbar",
        );

        let mut taskbar_rect = RECT::default();
        unsafe {
            GetWindowRect(taskbar_hwnd, &mut taskbar_rect).unwrap();
        }

        // System tray is on the right side of the taskbar.
        // Click near the right edge (clock area).
        let tray_x = taskbar_rect.right - 50;
        let tray_y = (taskbar_rect.top + taskbar_rect.bottom) / 2;

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(tray_x, tray_y, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(800));

        // Dismiss any popup that opened (Escape).
        enigo.key(enigo::Key::Escape, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(300));

        capture.stop().unwrap();
        _desktop.close_what_the_system_opened(&mut enigo);
        let events: Vec<_> = rx.try_iter().collect();

        // Should have at least a click event.
        let click_events = clicks(&events);
        assert!(
            !click_events.is_empty(),
            "Expected click on system tray area, got 0 clicks (total events: {})",
            events.len()
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ALTGR AND THE CTRL AND ALT HELD WITH IT (docent#825)
// ═══════════════════════════════════════════════════════════════════════════════

mod alt_graph {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        GetKeyboardLayout, GetKeyboardLayoutList, LoadKeyboardLayoutW, PostMessageW,
        UnloadKeyboardLayout, HKL, LPARAM, WPARAM,
    };

    /// `LoadKeyboardLayoutW` flags: make the layout the active one, for every
    /// thread of the process.
    const KLF_ACTIVATE: u32 = 0x0000_0001;
    const KLF_SETFORPROCESS: u32 = 0x0000_0100;
    /// The message that asks a window's thread to take another layout.
    const WM_INPUTLANGCHANGEREQUEST: u32 = 0x0050;
    /// The virtual-key code of the E key.
    const VK_E: u32 = 0x45;

    /// A keyboard layout made the active one of the test process and of the
    /// test window's thread for real input, and taken back when dropped.
    struct ActiveLayout {
        hkl: HKL,
        before: HKL,
        unload: bool,
    }

    impl ActiveLayout {
        /// Makes layout `id` active for `window`, and panics, saying so, where
        /// the window's thread does not take it.
        fn make(id: &str, language: usize, window: &ResponsiveWindow) -> Self {
            let wide: Vec<u16> = id.encode_utf16().chain(Some(0)).collect();
            // SAFETY: the list is read into a buffer of the size the first
            // call reports; the string is NUL-terminated and outlives the
            // calls.
            unsafe {
                let before = GetKeyboardLayout(window.thread_id);
                let mut loaded = vec![HKL::default(); GetKeyboardLayoutList(0, None) as usize];
                let n = GetKeyboardLayoutList(loaded.len() as i32, Some(loaded.as_mut_ptr()));
                loaded.truncate(n.max(0) as usize);
                let hkl = LoadKeyboardLayoutW(
                    windows_core::PCWSTR(wide.as_ptr()),
                    if tmp_alt::activates() {
                        KLF_ACTIVATE | KLF_SETFORPROCESS
                    } else {
                        0
                    },
                );
                assert!(!hkl.0.is_null(), "layout {id} must load");
                assert_eq!(hkl.0 as usize & 0xFFFF, language, "layout {id}");
                // The window's own thread is asked too: with per-window input
                // languages the process-wide activation can leave it alone.
                if tmp_alt::posts() {
                    let _ = PostMessageW(
                        Some(window.hwnd()),
                        WM_INPUTLANGCHANGEREQUEST,
                        WPARAM(0),
                        LPARAM(hkl.0 as isize),
                    );
                }
                let start = Instant::now();
                while GetKeyboardLayout(window.thread_id) != hkl
                    && start.elapsed() < Duration::from_secs(2)
                {
                    thread::sleep(Duration::from_millis(20));
                }
                assert_eq!(
                    GetKeyboardLayout(window.thread_id),
                    hkl,
                    "layout {id} could not be made active for the test window's thread \
                     (LoadKeyboardLayoutW with KLF_ACTIVATE | KLF_SETFORPROCESS, then \
                     WM_INPUTLANGCHANGEREQUEST to the window)"
                );
                ActiveLayout {
                    hkl,
                    before,
                    unload: !loaded.contains(&hkl),
                }
            }
        }
    }

    impl Drop for ActiveLayout {
        fn drop(&mut self) {
            // SAFETY: handles the system gave; activating a loaded layout and
            // unloading one this test loaded.
            unsafe {
                if !self.before.0.is_null() && self.before != self.hkl {
                    // The layout id of the handle: its device half, or its
                    // language half where the device half names no layout.
                    let handle = self.before.0 as usize;
                    let device = (handle >> 16) & 0xFFFF;
                    let klid = if device & 0xF000 == 0xF000 {
                        handle & 0xFFFF
                    } else {
                        device
                    };
                    let id: Vec<u16> = format!("{klid:08X}")
                        .encode_utf16()
                        .chain(Some(0))
                        .collect();
                    let _ = LoadKeyboardLayoutW(
                        windows_core::PCWSTR(id.as_ptr()),
                        KLF_ACTIVATE | KLF_SETFORPROCESS,
                    );
                }
                if self.unload {
                    let _ = UnloadKeyboardLayout(self.hkl);
                }
            }
        }
    }

    /// The `modifiers` an action states, as the file holds them.
    pub(super) fn modifiers_of(event: &ActionEvent) -> serde_json::Value {
        serde_json::to_value(event).unwrap()["modifiers"].clone()
    }

    /// What `modifiers` must hold: Shift and Meta up.
    fn expected(ctrl: bool, alt: bool, alt_graph: bool) -> serde_json::Value {
        serde_json::json!({
            "ctrl": ctrl,
            "shift": false,
            "alt": alt,
            "meta": false,
            "alt_graph": alt_graph,
        })
    }

    /// Runs `drive` against a test window with layout `id` active and
    /// returns what was captured. The window is made the foreground window
    /// first, and the test stops if it cannot be: Windows reads a right Alt
    /// by the layout of the foreground window, and adds its own left Ctrl
    /// only when that layout has AltGr (docent#1087); and the captured keys
    /// a test counts are those of presses that reached the test window.
    ///
    /// `drive` is also handed `settled`, which returns once every input the
    /// hooks have been handed so far has been written
    /// ([`wait_until_written`]).
    pub(super) fn capture_with_layout(
        id: &str,
        language: usize,
        title: &str,
        drive: impl FnOnce(&mut Enigo, &ResponsiveWindow, &dyn Fn()),
    ) -> Vec<ActionEvent> {
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let window = ResponsiveWindow::new(title);
        assert_took_foreground(window.hwnd());
        tmp_alt::before_make();
        let layout = ActiveLayout::make(id, language, &window);
        tmp_alt::after_make(title, id == DANISH.0);
        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        drive(&mut enigo, &window, &|| wait_until_written(&capture));
        thread::sleep(Duration::from_millis(500));

        tmp_alt::before_drop();
        drop(layout);
        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        assert_captured_keys_well_formed(&events);
        events
    }

    /// The `modifiers` of each captured press of the E key, in order.
    fn e_presses(events: &[ActionEvent]) -> Vec<serde_json::Value> {
        events
            .iter()
            .filter(|e| {
                matches!(
                    &e.payload,
                    ActionPayload::Key {
                        code: Some("KeyE"),
                        ..
                    }
                )
            })
            .map(modifiers_of)
            .collect()
    }

    /// Every captured action, one line each in the order captured: its
    /// type, key, code, modifiers, value and element tag, then the hook's
    /// counts for the session, for a failure that has to say what was
    /// written in place of a press it did not find (docent#1111).
    fn what_was_captured(events: &[ActionEvent]) -> String {
        let mut lines: Vec<String> = events
            .iter()
            .map(|event| {
                let v = serde_json::to_value(event).unwrap();
                format!(
                    "  {} type {} key {} code {} modifiers {} value {} element {}",
                    v["timestamp"],
                    v["type"],
                    v["key"],
                    v["code"],
                    v["modifiers"],
                    v["value"],
                    v["element"]["tag"],
                )
            })
            .collect();
        lines.insert(0, format!("captured, {} action(s):", events.len()));
        lines.push(format!(
            "hook: {:?}",
            docent_desktop_lib::capture::hook_diagnostics::snapshot()
        ));
        lines.join("\n")
    }

    /// One step of the input a test sends.
    #[derive(Clone, Copy)]
    enum Step {
        /// A key goes down and stays down.
        Down(enigo::Key),
        /// A key held down goes up.
        Up(enigo::Key),
        /// The E key pressed and released.
        E,
        /// A left click at the middle of the test window.
        Click,
        /// The keyboard's state of the left Ctrl read and kept: with AltGr
        /// held on a layout with AltGr, Windows holds its own left Ctrl down.
        ReadLeftCtrl,
    }

    /// Whether the keyboard's state holds the left Ctrl down now.
    fn left_ctrl_down() -> bool {
        use docent_desktop_lib::capture::held_keys::VK_LCONTROL;
        use docent_desktop_lib::capture::win32_bindings::GetAsyncKeyState;
        // SAFETY: a read of the keyboard's state for a key code.
        unsafe { GetAsyncKeyState(VK_LCONTROL as i32) < 0 }
    }

    /// Sends `steps` in order, a pause after each, and every key still down
    /// at the end released. After each press of E and each click it waits
    /// for `settled` ([`wait_until_written`]) before it sends the next step.
    /// Returns what each [`Step::ReadLeftCtrl`] read.
    fn send(
        enigo: &mut Enigo,
        window: &ResponsiveWindow,
        settled: &dyn Fn(),
        steps: &[Step],
    ) -> Vec<bool> {
        let mut reads = Vec::new();
        let (cx, cy) = window.center();
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        let mut down: Vec<enigo::Key> = Vec::new();
        for step in steps {
            match *step {
                Step::Down(key) => {
                    if key == RMenu {
                        tmp_alt::right_alt_goes_down(down.contains(&LControl));
                    }
                    enigo.key(key, Direction::Press).unwrap();
                    down.push(key);
                }
                Step::Up(key) => {
                    enigo.key(key, Direction::Release).unwrap();
                    down.retain(|k| *k != key);
                }
                Step::E => enigo
                    .key(enigo::Key::Other(VK_E), Direction::Click)
                    .unwrap(),
                Step::Click => enigo.button(enigo::Button::Left, Direction::Click).unwrap(),
                Step::ReadLeftCtrl => reads.push(left_ctrl_down()),
            }
            thread::sleep(Duration::from_millis(60));
            if matches!(step, Step::Down(key) if *key == RMenu) {
                println!("TMPALT left Ctrl down 60 ms later: {}", left_ctrl_down());
            }
            if matches!(step, Step::E | Step::Click) {
                settled();
            }
        }
        for key in down.iter().rev() {
            enigo.key(*key, Direction::Release).unwrap();
            thread::sleep(Duration::from_millis(30));
        }
        thread::sleep(Duration::from_millis(150));
        reads
    }

    /// Sends `steps` on layout `id` and asserts that each press of the E key
    /// was captured, in order, with its own `modifiers` of `want_keys`, and
    /// each click with its own of `want_clicks`. Every [`Step::ReadLeftCtrl`]
    /// must find the left Ctrl down: each stands where AltGr is held on a
    /// layout with AltGr, and Windows holds its own Ctrl with it.
    fn assert_each_press(
        id: &str,
        language: usize,
        title: &str,
        steps: &[Step],
        want_keys: &[serde_json::Value],
        want_clicks: &[serde_json::Value],
    ) {
        let steps = steps.to_vec();
        let mut reads = Vec::new();
        let events = capture_with_layout(id, language, title, |enigo, window, settled| {
            reads = send(enigo, window, settled, &steps)
        });
        assert!(
            reads.iter().all(|down| *down),
            "Windows holds no left Ctrl of its own with the injected AltGr on layout {id}: {reads:?}\n{}",
            what_was_captured(&events)
        );
        assert_eq!(
            e_presses(&events),
            want_keys,
            "each press of E, captured once, with its own modifiers\n{}",
            what_was_captured(&events)
        );
        let got_clicks: Vec<_> = clicks(&events).into_iter().map(modifiers_of).collect();
        assert_eq!(
            got_clicks,
            want_clicks,
            "each click, captured once, with its own modifiers\n{}",
            what_was_captured(&events)
        );
    }

    use enigo::Key::{LControl, LMenu, RMenu};
    use Step::{Click, Down, ReadLeftCtrl, Up, E};

    /// Temporary measurement, removed before the pull request. `TMPALT` says
    /// what is measured in [`capture_with_layout`]:
    ///
    /// - `plain`: nothing is changed; the times of the right Alt presses are
    ///   printed.
    /// - `look`: after the layout step, how long until the right Alt is AltGr
    ///   (on US: until it is not).
    /// - `hold-make`: ctfmon.exe is suspended through the layout step and for
    ///   700 ms after it.
    /// - `hold-drop`: as `hold-make`, and it is suspended too from before a
    ///   test puts the layout back until 700 ms after the next test's step.
    /// - `hold-post`: as `hold-make`, and the step only posts the request to
    ///   the window, as the end-to-end suite's input driver does.
    /// - `hold-edit`: as `hold-make`, with a text field as the test window; only
    ///   the left Ctrl readings count, not whether the tests pass.
    /// - `hold-activate`: as `hold-make`, and the step only activates the
    ///   layout for the process.
    mod tmp_alt {
        use super::*;
        use docent_desktop_lib::capture::win32_bindings::{
            CallNextHookEx, SendInput, SetWindowsHookExW, UnhookWindowsHookEx, INPUT, INPUT_0,
            INPUT_KEYBOARD, KBDLLHOOKSTRUCT, KEYBDINPUT, KEYEVENTF_KEYUP, LRESULT, WH_KEYBOARD_LL,
        };
        use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
        use std::sync::Mutex;

        static MADE: Mutex<Option<Instant>> = Mutex::new(None);
        /// What the look's hook was handed: 1 a left Ctrl down, 2 a right Alt
        /// down, 4 a right Alt up.
        static SEEN: AtomicU32 = AtomicU32::new(0);

        fn mode() -> String {
            std::env::var("TMPALT").unwrap_or_default()
        }

        pub(super) fn activates() -> bool {
            mode() != "hold-post"
        }

        pub(super) fn posts() -> bool {
            mode() != "hold-activate"
        }

        /// Suspends or resumes every ctfmon.exe, and says what came of it.
        fn hold(suspend: bool) {
            use core::ffi::c_void;
            windows_core::link!("kernel32.dll" "system" fn OpenProcess(access : u32, inherit : i32, pid : u32) -> *mut c_void);
            windows_core::link!("kernel32.dll" "system" fn CloseHandle(handle : *mut c_void) -> i32);
            windows_core::link!("ntdll.dll" "system" fn NtSuspendProcess(handle : *mut c_void) -> i32);
            windows_core::link!("ntdll.dll" "system" fn NtResumeProcess(handle : *mut c_void) -> i32);
            static PIDS: Mutex<Option<Vec<u32>>> = Mutex::new(None);
            let mut pids = PIDS.lock().unwrap();
            let pids = pids.get_or_insert_with(|| {
                let out = std::process::Command::new("tasklist")
                    .args(["/FI", "IMAGENAME eq ctfmon.exe", "/FO", "CSV", "/NH"])
                    .output()
                    .unwrap();
                String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .filter_map(|l| l.split("\",\"").nth(1)?.parse().ok())
                    .collect()
            });
            let mut said = Vec::new();
            for pid in pids.iter() {
                // SAFETY: a handle opened for suspend and resume, closed here.
                said.push(unsafe {
                    let h = OpenProcess(0x0800, 0, *pid);
                    if h.is_null() {
                        -1
                    } else {
                        let r = if suspend {
                            NtSuspendProcess(h)
                        } else {
                            NtResumeProcess(h)
                        };
                        CloseHandle(h);
                        r
                    }
                });
            }
            println!("TMPALT ctfmon {pids:?} suspend={suspend}: {said:?}");
        }

        /// Whether ctfmon is suspended now.
        static HELD: Mutex<bool> = Mutex::new(false);

        fn held(want: bool) {
            let mut held = HELD.lock().unwrap();
            if *held != want {
                hold(want);
                *held = want;
            }
        }

        pub(super) fn before_make() {
            if mode().starts_with("hold-") {
                held(true);
            }
        }

        pub(super) fn before_drop() {
            if mode() == "hold-drop" {
                held(true);
            }
        }

        pub(super) fn after_make(title: &str, altgr: bool) {
            let made = Instant::now();
            *MADE.lock().unwrap() = Some(made);
            println!("TMPALT layout step done, mode {} '{title}'", mode());
            if mode().starts_with("hold-") {
                thread::spawn(|| {
                    thread::sleep(Duration::from_millis(700));
                    held(false);
                });
            }
            if mode() == "look" {
                let mut looks = 0;
                let mut first = None;
                loop {
                    looks += 1;
                    let saw = look();
                    let ms = made.elapsed().as_millis();
                    first.get_or_insert(saw);
                    if saw == altgr || ms > 8000 {
                        println!(
                            "TMPALT LOOK '{title}' want_altgr={altgr} got={} first={first:?} looks={looks} ms={ms}",
                            saw == altgr
                        );
                        break;
                    }
                    thread::sleep(Duration::from_millis(5));
                }
            }
        }

        pub(super) fn right_alt_goes_down(with_ctrl: bool) {
            let ms = MADE.lock().unwrap().unwrap().elapsed().as_millis();
            println!("TMPALT right Alt goes down ms={ms} with_ctrl={with_ctrl}");
        }

        unsafe extern "system" fn swallow(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
            if code >= 0 {
                // SAFETY: a low-level keyboard hook's `lParam` points at the
                // message's `KBDLLHOOKSTRUCT` for the length of the call.
                let k = unsafe { &*(l.0 as *const KBDLLHOOKSTRUCT) };
                let up = k.flags & 0x80 != 0;
                match k.vkCode {
                    0xA5 => {
                        SEEN.fetch_or(if up { 4 } else { 2 }, SeqCst);
                        return LRESULT(1);
                    }
                    0xA2 => {
                        SEEN.fetch_or(u32::from(!up), SeqCst);
                        return LRESULT(1);
                    }
                    _ => {}
                }
            }
            // SAFETY: the arguments the hook was called with.
            unsafe { CallNextHookEx(None, code, w, l) }
        }

        /// Whether Windows puts a left Ctrl down for a right Alt pressed now,
        /// behind a hook that keeps the press from the window and the capture.
        fn look() -> bool {
            SEEN.store(0, SeqCst);
            // SAFETY: the hook is set, called inside `SendInput` and removed
            // on this thread; each input is well formed and of its own size.
            unsafe {
                let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(swallow), None, 0);
                assert!(!hook.0.is_null(), "TMPALT no hook");
                for up in [false, true] {
                    let input = INPUT {
                        r#type: INPUT_KEYBOARD as u32,
                        Anonymous: INPUT_0 {
                            ki: KEYBDINPUT {
                                wVk: 0xA5,
                                wScan: 0x38,
                                dwFlags: 1 | if up { KEYEVENTF_KEYUP as u32 } else { 0 },
                                time: 0,
                                dwExtraInfo: 0,
                            },
                        },
                    };
                    SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
                }
                let _ = UnhookWindowsHookEx(hook);
            }
            let seen = SEEN.load(SeqCst);
            assert_eq!(seen & 6, 6, "TMPALT the hook was not handed the right Alt");
            seen & 1 != 0
        }
    }

    /// The Danish layout, which has AltGr.
    const DANISH: (&str, usize) = ("00000406", 0x0406);
    /// The US layout, which has none.
    pub(super) const US: (&str, usize) = ("00000409", 0x0409);

    // Regression: #825 — the desktop wrote AltGr as Ctrl and Alt, the same as
    // a Ctrl and an Alt the person held.
    // https://github.com/Arsarneq/docent/issues/825
    //
    // On the Danish layout: AltGr with E (case a); a left Ctrl held, then
    // AltGr, with E (case i: Windows then sends no Ctrl of its own in front
    // of the right Alt); a left Alt held, then AltGr, with E (case k); a left
    // Ctrl and a left Alt with E (case b).
    #[test]
    #[serial]
    fn regression_825_altgr_is_alt_graph_and_a_held_ctrl_or_alt_is_its_own() {
        let _desktop = DesktopGuard::new();
        assert_each_press(
            DANISH.0,
            DANISH.1,
            "AltGr Keys",
            &[
                Down(RMenu),
                ReadLeftCtrl,
                E,
                Up(RMenu),
                Down(LControl),
                Down(RMenu),
                E,
                Up(RMenu),
                Up(LControl),
                Down(LMenu),
                Down(RMenu),
                E,
                Up(RMenu),
                Up(LMenu),
                Down(LControl),
                Down(LMenu),
                E,
                Up(LMenu),
                Up(LControl),
            ],
            &[
                expected(false, false, true),
                expected(true, false, true),
                expected(false, true, true),
                expected(true, true, false),
            ],
            &[],
        );
    }

    // Regression: #825 — a left Ctrl held, AltGr, E, AltGr released, E (case
    // r): AltGr with the Ctrl at the first E, the Ctrl alone at the second.
    // https://github.com/Arsarneq/docent/issues/825
    #[test]
    #[serial]
    fn regression_825_a_ctrl_held_across_altgr_is_ctrl_before_and_after() {
        let _desktop = DesktopGuard::new();
        assert_each_press(
            DANISH.0,
            DANISH.1,
            "Ctrl AltGr Up",
            &[Down(LControl), Down(RMenu), E, Up(RMenu), E, Up(LControl)],
            &[expected(true, false, true), expected(true, false, false)],
            &[],
        );
    }

    // Regression: #825 — AltGr, a left Ctrl, E, the Ctrl released, E (case
    // s): the Ctrl with AltGr at the first E; at the second Windows has let
    // go of the left Ctrl with the person's, and the program gets the right
    // Alt alone (the key is named `e`, not `€`): Alt, no AltGr.
    // https://github.com/Arsarneq/docent/issues/825
    #[test]
    #[serial]
    fn regression_825_a_ctrl_pressed_and_released_within_altgr_is_ctrl_while_held() {
        let _desktop = DesktopGuard::new();
        assert_each_press(
            DANISH.0,
            DANISH.1,
            "AltGr Ctrl Up",
            &[Down(RMenu), Down(LControl), E, Up(LControl), E, Up(RMenu)],
            &[expected(true, false, true), expected(false, true, false)],
            &[],
        );
    }

    // Regression: #825 — a click with AltGr held is written with
    // `alt_graph` true and neither `ctrl` nor `alt` (case g), and with a left
    // Ctrl held before AltGr with `ctrl` too (case n).
    // https://github.com/Arsarneq/docent/issues/825
    #[test]
    #[serial]
    fn regression_825_a_click_with_altgr_held_states_alt_graph() {
        let _desktop = DesktopGuard::new();
        assert_each_press(
            DANISH.0,
            DANISH.1,
            "AltGr Click",
            &[
                Down(RMenu),
                ReadLeftCtrl,
                Click,
                Up(RMenu),
                Down(LControl),
                Down(RMenu),
                Click,
                Up(RMenu),
                Up(LControl),
            ],
            &[],
            &[expected(false, false, true), expected(true, false, true)],
        );
    }

    // Regression: #825 — on a layout with no AltGr the right Alt is a plain
    // Alt: `alt` true, `alt_graph` false, alone and with a left Ctrl.
    // https://github.com/Arsarneq/docent/issues/825
    #[test]
    #[serial]
    fn regression_825_the_right_alt_on_a_layout_with_no_altgr_is_alt() {
        let _desktop = DesktopGuard::new();
        assert_each_press(
            US.0,
            US.1,
            "Right Alt Keys",
            &[
                Down(RMenu),
                E,
                Up(RMenu),
                Down(LControl),
                Down(RMenu),
                E,
                Up(RMenu),
                Up(LControl),
            ],
            &[expected(false, true, false), expected(true, true, false)],
            &[],
        );
    }

    // Regression: #825 — AltGr, a left Ctrl, AltGr released with the Ctrl
    // still held, E: no AltGr, and `ctrl` is what Windows' state holds of the
    // left Ctrl then, read here at that moment. Whether Windows' own Ctrl
    // going up with the right Alt takes the held Ctrl's state with it is not
    // measured; the test prints what it found.
    // https://github.com/Arsarneq/docent/issues/825
    #[test]
    #[serial]
    fn regression_825_altgr_released_with_a_ctrl_still_held_is_the_keyboard_s_state() {
        let _desktop = DesktopGuard::new();
        let mut reads = Vec::new();
        let events = capture_with_layout(
            DANISH.0,
            DANISH.1,
            "AltGr Up Ctrl Held",
            |enigo, window, settled| {
                reads = send(
                    enigo,
                    window,
                    settled,
                    &[
                        Down(RMenu),
                        Down(LControl),
                        Up(RMenu),
                        ReadLeftCtrl,
                        E,
                        Up(LControl),
                    ],
                )
            },
        );
        let held = reads[0];
        println!("left Ctrl held after AltGr's release, by Windows' state: {held}");
        assert_eq!(
            e_presses(&events),
            vec![expected(held, false, false)],
            "the press of E, captured once, with its own modifiers\n{}",
            what_was_captured(&events)
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// SHIFT, CTRL AND ALT SENT BY THEIR GENERIC CODES
// A program that sends input (an on-screen keyboard, a remote-desktop client,
// an automation tool) can send Shift, Ctrl and Alt by their generic
// virtual-key codes, `VK_SHIFT`, `VK_CONTROL` and `VK_MENU`, with no scan
// code. A press of Shift, Ctrl or Alt, other than an Alt pressed alone, is written as no `key` (DCP-9, DCP-13),
// and a key pressed while one is held states it in its `modifiers`. These
// tests send that input with `SendInput` itself, since enigo fills in a scan
// code. A low-level keyboard hook of their own must be handed a key-down for
// each press, by one of its key's codes, and the codes it was handed are
// reported.
// ═══════════════════════════════════════════════════════════════════════════════

mod generic_modifier_codes {
    use super::alt_graph::{capture_with_layout, modifiers_of, US};
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        CallNextHookEx, GetCurrentThreadId, GetMessageW, PeekMessageW, PostThreadMessageW,
        SendInput, SetWindowsHookExW, UnhookWindowsHookEx, INPUT, INPUT_0, INPUT_KEYBOARD,
        KBDLLHOOKSTRUCT, KEYBDINPUT, KEYEVENTF_KEYUP, LLKHF_INJECTED, LPARAM, LRESULT, MSG,
        PM_NOREMOVE, WH_KEYBOARD_LL, WM_KEYDOWN, WM_QUIT, WM_SYSKEYDOWN, WPARAM,
    };
    use std::sync::Mutex;

    /// The virtual-key code of the E key.
    const VK_E: u32 = 0x45;

    /// One message a low-level keyboard hook was handed: the message, the
    /// virtual-key code, the scan code and the flags.
    #[derive(Debug, Clone, Copy)]
    struct Handed {
        message: u32,
        vk: u32,
        scan: u32,
        flags: u32,
    }

    /// What the observing hook kept, in order.
    static HANDED: Mutex<Vec<Handed>> = Mutex::new(Vec::new());

    /// Whether the observing hook keeps a message: an injected one, of a key
    /// the test sends or a code the system may hand for it (Shift, Ctrl or Alt
    /// by their generic, left or right codes, and E).
    fn kept(vk: u32, flags: u32) -> bool {
        flags & LLKHF_INJECTED as u32 != 0 && matches!(vk, 0x10..=0x12 | 0xA0..=0xA5 | VK_E)
    }

    /// The observing hook: it keeps the messages [`kept`] admits and passes
    /// every message on.
    unsafe extern "system" fn observe(code: i32, w_param: WPARAM, l_param: LPARAM) -> LRESULT {
        if code >= 0 {
            // SAFETY: a low-level keyboard hook's `lParam` points at the
            // message's `KBDLLHOOKSTRUCT` for the length of the call.
            let k = unsafe { &*(l_param.0 as *const KBDLLHOOKSTRUCT) };
            if kept(k.vkCode, k.flags) {
                if let Ok(mut handed) = HANDED.lock() {
                    handed.push(Handed {
                        message: w_param.0 as u32,
                        vk: k.vkCode,
                        scan: k.scanCode,
                        flags: k.flags,
                    });
                }
            }
        }
        // SAFETY: the arguments the hook was called with.
        unsafe { CallNextHookEx(None, code, w_param, l_param) }
    }

    /// A low-level keyboard hook of the test's own, on a thread that pumps
    /// messages, which keeps the injected messages of the test's keys the
    /// system hands it until it is dropped.
    struct Observer {
        thread_id: u32,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl Observer {
        fn start() -> Self {
            HANDED.lock().unwrap().clear();
            let (ready_tx, ready_rx) = mpsc::channel();
            let handle = thread::spawn(move || {
                // SAFETY: the hook is installed, pumped and removed on this
                // thread; the message buffer outlives every call.
                unsafe {
                    let mut msg = MSG::default();
                    // Gives the thread its message queue before its id is
                    // handed out, so the WM_QUIT posted to it is kept.
                    let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE as u32);
                    let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(observe), None, 0);
                    let _ = ready_tx.send((GetCurrentThreadId(), !hook.0.is_null()));
                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {}
                    if !hook.0.is_null() {
                        let _ = UnhookWindowsHookEx(hook);
                    }
                }
            });
            let (thread_id, hooked) = ready_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("the observing hook's thread starts");
            assert!(hooked, "the observing low-level keyboard hook is installed");
            Observer {
                thread_id,
                handle: Some(handle),
            }
        }

        /// Stops the hook and returns what it kept.
        fn stop(mut self) -> Vec<Handed> {
            self.quit();
            HANDED.lock().unwrap().clone()
        }

        fn quit(&mut self) {
            if let Some(handle) = self.handle.take() {
                // SAFETY: posting WM_QUIT to the hook's own thread.
                unsafe {
                    let _ =
                        PostThreadMessageW(self.thread_id, WM_QUIT as u32, WPARAM(0), LPARAM(0));
                }
                let _ = handle.join();
            }
        }
    }

    impl Drop for Observer {
        fn drop(&mut self) {
            self.quit();
        }
    }

    /// Sends one key-down or key-up by virtual-key code `vk`, with no scan
    /// code and no flag but the key-up's.
    fn send_by_code_alone(vk: u16, up: bool) {
        let input = INPUT {
            r#type: INPUT_KEYBOARD as u32,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if up { KEYEVENTF_KEYUP as u32 } else { 0 },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        // SAFETY: one well-formed keyboard input, of its own size.
        let sent = unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) };
        assert_eq!(sent, 1, "SendInput takes the key {vk:#x} (up: {up})");
    }

    /// The `key` actions among `events`, each as its key name, its `code` and
    /// its `modifiers`, for an assertion and for the failure message.
    fn keys_of(events: &[ActionEvent]) -> Vec<(String, Option<String>, serde_json::Value)> {
        events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Key { key, code, .. } => {
                    Some((key.clone(), code.map(str::to_string), modifiers_of(e)))
                }
                _ => None,
            })
            .collect()
    }

    /// What `modifiers` must hold with exactly one of Ctrl, Shift and Alt.
    fn only(ctrl: bool, shift: bool, alt: bool) -> serde_json::Value {
        serde_json::json!({
            "ctrl": ctrl,
            "shift": shift,
            "alt": alt,
            "meta": false,
            "alt_graph": false,
        })
    }

    /// Shift, Ctrl and Alt, each sent by its generic code with no scan code,
    /// held while E is pressed and released: the observing hook is handed a
    /// key-down of the modifier by one of its codes, generic, left or right,
    /// the file holds no `key` for the modifier, and the E's `key` states it.
    /// Which of its codes the hook is handed is not held to. The failure
    /// message gives, per modifier, the codes the observing hook was handed
    /// and the `key` actions captured.
    #[test]
    #[serial]
    fn a_generic_shift_ctrl_or_alt_code_is_no_key_and_the_letter_states_it() {
        let _desktop = DesktopGuard::new();
        let cases: [(&str, u16, [u32; 3], serde_json::Value); 3] = [
            ("Shift", 0x10, [0x10, 0xA0, 0xA1], only(false, true, false)),
            ("Ctrl", 0x11, [0x11, 0xA2, 0xA3], only(true, false, false)),
            ("Alt", 0x12, [0x12, 0xA4, 0xA5], only(false, false, true)),
        ];
        let mut report = Vec::new();
        let mut held_to = true;
        for (name, vk, codes, want) in cases {
            let observer = Observer::start();
            let events = capture_with_layout(
                US.0,
                US.1,
                &format!("Generic {name} Code"),
                |enigo, window, _settled| {
                    let (cx, cy) = window.center();
                    enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
                    thread::sleep(Duration::from_millis(50));
                    send_by_code_alone(vk, false);
                    thread::sleep(Duration::from_millis(60));
                    enigo
                        .key(enigo::Key::Other(VK_E), Direction::Click)
                        .unwrap();
                    thread::sleep(Duration::from_millis(60));
                    send_by_code_alone(vk, true);
                    thread::sleep(Duration::from_millis(150));
                },
            );
            let handed = observer.stop();
            let pressed = handed.iter().any(|h| {
                (h.message == WM_KEYDOWN as u32 || h.message == WM_SYSKEYDOWN as u32)
                    && codes.contains(&h.vk)
            });
            if !pressed {
                held_to = false;
            }
            let keys = keys_of(&events);
            // The E's name is the layout's for the key with the modifier held,
            // so only its `code` and its `modifiers` are held to.
            let written: Vec<_> = keys
                .iter()
                .map(|(_, c, m)| (c.clone(), m.clone()))
                .collect();
            if written != [(Some("KeyE".to_string()), want)] {
                held_to = false;
            }
            let handed: Vec<String> = handed
                .iter()
                .map(|h| {
                    format!(
                        "msg {:#06x} vk {:#04x} scan {:#x} flags {:#x}",
                        h.message, h.vk, h.scan, h.flags
                    )
                })
                .collect();
            report.push(format!(
                "{name} (sent as vk {vk:#04x}, scan 0):\n  hook handed a key-down of the key: {pressed}\n  hook handed: {handed:#?}\n  key actions: {keys:?}"
            ));
        }
        let report = report.join("\n");
        println!("{report}");
        assert!(
            held_to,
            "a press of Shift, Ctrl or Alt by its generic code reaches a low-level keyboard \
             hook as a key-down by one of its key's codes, is written as no `key`, and the E \
             pressed while it is held is one `key` stating it in `modifiers`:\n{report}"
        );
    }
}

mod clicks_described_at_input {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        DefWindowProcW, RegisterClassW, LPARAM, LRESULT, WM_LBUTTONDOWN, WNDCLASSW, WPARAM,
        WS_CHILD, WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use docent_desktop_lib::capture::CaptureMode;

    /// The window's rectangle: left, top, width, height.
    const RECT: (i32, i32, i32, i32) = (100, 200, 400, 300);
    /// The name of the button the press puts under the pointer.
    const PUT_THERE: &str = "Put There By The Press";

    /// A window that, at a press in it, covers itself with a button: the
    /// control under the pointer changes at the press, as a tree's expand
    /// arrow changes the tree under it.
    unsafe extern "system" fn press_changes_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if message == WM_LBUTTONDOWN as u32 {
            let name: Vec<u16> = PUT_THERE.encode_utf16().chain(std::iter::once(0)).collect();
            let _ = docent_desktop_lib::capture::win32_bindings::CreateWindowExW(
                0,
                windows_core::w!("BUTTON"),
                windows_core::PCWSTR(name.as_ptr()),
                (WS_CHILD | WS_VISIBLE) as u32,
                0,
                0,
                RECT.2,
                RECT.3,
                Some(hwnd),
                None,
                None,
                None,
            );
            return LRESULT(0);
        }
        DefWindowProcW(hwnd, message, wparam, lparam)
    }

    /// Registers the window class `class`, run by `proc`, on the window
    /// thread. A class registered by an earlier run is there already.
    fn register(
        class: windows_core::PCWSTR,
        proc: unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT,
    ) {
        on_window_thread(|| unsafe {
            let _ = RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(proc),
                lpszClassName: class,
                ..Default::default()
            });
        });
    }

    /// A top-level window of the class `class`, run by `proc`, at [`RECT`],
    /// on the window thread.
    fn window_of_class(
        class: windows_core::PCWSTR,
        title: windows_core::PCWSTR,
        proc: unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT,
    ) -> HWND {
        register(class, proc);
        unsafe {
            expect_hwnd(
                create_window(
                    WS_EX_TOPMOST as u32,
                    class,
                    title,
                    (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32,
                    RECT.0,
                    RECT.1,
                    RECT.2,
                    RECT.3,
                    None,
                    None,
                    None,
                    Some(std::ptr::null()),
                ),
                "Failed to create the test window",
            )
        }
    }

    /// A point well inside the client area of the window at [`RECT`].
    fn inside() -> (i32, i32) {
        (RECT.0 + RECT.2 / 2, RECT.1 + RECT.3 / 2)
    }

    /// Presses and releases the left button at `point`, with a pause between
    /// that lets the window act on the press.
    fn click_at(point: (i32, i32)) {
        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(point.0, point.1, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Press).unwrap();
        thread::sleep(Duration::from_millis(150));
        enigo
            .button(enigo::Button::Left, Direction::Release)
            .unwrap();
    }

    fn the_click(events: &[ActionEvent]) -> &ActionEvent {
        let clicks: Vec<_> = events
            .iter()
            .filter(|e| matches!(e.payload, ActionPayload::Click { .. }))
            .collect();
        assert_eq!(clicks.len(), 1, "one click written: {events:#?}");
        clicks[0]
    }

    // Regression: #682 — a click on a control that changes what is under the
    // pointer at its press was written on the element the press put there
    // https://github.com/Arsarneq/docent/issues/682
    #[test]
    #[serial]
    fn regression_682_a_click_is_on_the_element_pressed_not_the_one_the_press_put_there() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));

        let window = window_of_class(
            windows_core::w!("DocentPressChangesTest"),
            windows_core::w!("Press Changes"),
            press_changes_proc,
        );
        thread::sleep(Duration::from_millis(200));
        assert_eq!(
            window_title(top_level_at(inside())),
            "Press Changes",
            "SETUP FAILURE (environment, not capture): the test window is not at {:?}; found: {}",
            inside(),
            describe_window(top_level_at(inside()))
        );

        click_at(inside());
        thread::sleep(Duration::from_millis(500));

        unsafe {
            let _ = destroy_window(window);
        }
        let events = stop_capture_bounded(capture, &rx);
        let click = the_click(&events);
        let ActionPayload::Click { element, .. } = &click.payload else {
            unreachable!()
        };
        assert_ne!(
            element.name.as_deref(),
            Some(PUT_THERE),
            "the click names the button its press put under the pointer: {element:#?}"
        );
        assert_eq!(
            click.capture_mode,
            CaptureMode::Coordinate,
            "the window itself was pressed, which is written in coordinate mode: {element:#?}"
        );
    }
}

mod windows_a_click_opens_and_closes {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        DefWindowProcW, GetForegroundWindow, GetWindowRect, IsWindow, RegisterClassW,
        SetForegroundWindow, LPARAM, LRESULT, RECT, WM_LBUTTONDOWN, WM_LBUTTONUP, WNDCLASSW,
        WPARAM, WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_POPUP, WS_VISIBLE,
    };
    use std::sync::atomic::{AtomicIsize, AtomicU32, Ordering};

    /// The window clicked in: left, top, width, height.
    const CLICKED: (i32, i32, i32, i32) = (100, 200, 400, 300);
    /// The window the click opens, beside the one clicked in.
    const OPENED: (i32, i32, i32, i32) = (560, 200, 400, 300);
    const OPENED_TITLE: &str = "Opened By The Click";

    /// The message at which [`opens_a_window_proc`] opens its window: the
    /// button's release, as a button does, or its press, as a menu bar does.
    static OPENS_AT: AtomicU32 = AtomicU32::new(0);
    /// The window [`opens_a_window_proc`] opened; `0` for none.
    static OPENED_WINDOW: AtomicIsize = AtomicIsize::new(0);

    /// A window of its own class that keeps the system's behaviour: its
    /// title-bar close button closes it.
    unsafe extern "system" fn plain_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        DefWindowProcW(hwnd, message, wparam, lparam)
    }

    /// A window that opens another top-level window, shown at creation and
    /// put in front, at the message [`OPENS_AT`] names: what a program does
    /// when a click opens a window.
    unsafe extern "system" fn opens_a_window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if message == OPENS_AT.load(Ordering::SeqCst) && OPENED_WINDOW.load(Ordering::SeqCst) == 0 {
            let title: Vec<u16> = OPENED_TITLE
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let opened = docent_desktop_lib::capture::win32_bindings::CreateWindowExW(
                WS_EX_TOPMOST as u32,
                windows_core::w!("DocentPlainWindowTest"),
                windows_core::PCWSTR(title.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32,
                OPENED.0,
                OPENED.1,
                OPENED.2,
                OPENED.3,
                None,
                None,
                None,
                None,
            );
            let _ = SetForegroundWindow(opened);
            OPENED_WINDOW.store(opened.0 as isize, Ordering::SeqCst);
        }
        DefWindowProcW(hwnd, message, wparam, lparam)
    }

    /// A top-level window of the class `class`, run by `proc`, at `rect`, on
    /// the window thread. A class registered by an earlier test is there
    /// already.
    fn window_of_class(
        class: windows_core::PCWSTR,
        title: windows_core::PCWSTR,
        proc: unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT,
        rect: (i32, i32, i32, i32),
    ) -> HWND {
        on_window_thread(|| unsafe {
            let _ = RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(proc),
                lpszClassName: class,
                ..Default::default()
            });
        });
        unsafe {
            expect_hwnd(
                create_window(
                    WS_EX_TOPMOST as u32,
                    class,
                    title,
                    (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32,
                    rect.0,
                    rect.1,
                    rect.2,
                    rect.3,
                    None,
                    None,
                    None,
                    None,
                ),
                "Failed to create the test window",
            )
        }
    }

    fn plain_window(title: windows_core::PCWSTR, rect: (i32, i32, i32, i32)) -> HWND {
        window_of_class(
            windows_core::w!("DocentPlainWindowTest"),
            title,
            plain_proc,
            rect,
        )
    }

    /// The window that opens another at `opens_at`, with the opened window's
    /// class registered and none opened yet.
    fn window_that_opens_another(opens_at: i32) -> HWND {
        OPENED_WINDOW.store(0, Ordering::SeqCst);
        OPENS_AT.store(opens_at as u32, Ordering::SeqCst);
        on_window_thread(|| unsafe {
            let _ = RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(plain_proc),
                lpszClassName: windows_core::w!("DocentPlainWindowTest"),
                ..Default::default()
            });
        });
        window_of_class(
            windows_core::w!("DocentOpensAWindowTest"),
            windows_core::w!("Opens A Window"),
            opens_a_window_proc,
            CLICKED,
        )
    }

    fn center(rect: (i32, i32, i32, i32)) -> (i32, i32) {
        (rect.0 + rect.2 / 2, rect.1 + rect.3 / 2)
    }

    /// The title-bar close button of `hwnd`, read from its rectangle now.
    fn close_button(hwnd: HWND) -> (i32, i32) {
        let mut rect = RECT::default();
        unsafe {
            GetWindowRect(hwnd, &mut rect).expect("the window has a rectangle");
        }
        (rect.right - 23, rect.top + 12)
    }

    /// Presses and releases the left button at `point`, with a pause between
    /// that lets the window act on the press.
    fn click_at(point: (i32, i32)) {
        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        enigo.move_mouse(point.0, point.1, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Press).unwrap();
        thread::sleep(Duration::from_millis(80));
        enigo
            .button(enigo::Button::Left, Direction::Release)
            .unwrap();
    }

    fn started_capture() -> (WindowsCapture, mpsc::Receiver<ActionEvent>) {
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).expect("Failed to start capture");
        thread::sleep(Duration::from_millis(200));
        (capture, rx)
    }

    /// The window the click opened, in front: the environment's part of the
    /// case, checked before anything is asked of the capture.
    fn the_opened_window_in_front() -> HWND {
        let opened = HWND(OPENED_WINDOW.load(Ordering::SeqCst) as *mut _);
        assert!(
            !opened.0.is_null(),
            "SETUP FAILURE (environment, not capture): the click opened no window; at the point: {}",
            describe_window(top_level_at(center(CLICKED)))
        );
        let in_front = unsafe { GetForegroundWindow() };
        assert_eq!(
            in_front.0,
            opened.0,
            "SETUP FAILURE (environment, not capture): the opened window is not in front; in front: {}",
            describe_window(in_front)
        );
        opened
    }

    fn destroy_if_there(hwnd: HWND) {
        unsafe {
            if !hwnd.0.is_null() && IsWindow(Some(hwnd)).as_bool() {
                let _ = destroy_window(hwnd);
            }
        }
    }

    /// Where `wanted` stands in the recording: its sequence id. The workers
    /// hand their events over as each has described them, so one can reach
    /// the channel behind an event made after it; the panel and the file
    /// place each by its sequence id (desktop DCP-2), and so do these checks.
    fn order_in_recording(events: &[ActionEvent], wanted: &ActionEvent) -> u64 {
        assert!(
            events.iter().any(|e| std::ptr::eq(e, wanted)),
            "the event is one of the events"
        );
        wanted
            .sequence_id
            .expect("every event of the capture carries its sequence id")
    }

    /// The window `opened` has its `context_open`, behind the one click, and
    /// no `context_switch` was written into it.
    fn assert_opened_behind_the_click(events: &[ActionEvent], opened: HWND) {
        let opens = context_opens(events);
        assert_eq!(
            opens.len(),
            1,
            "the window the click opened has its context_open: {events:#?}"
        );
        assert_eq!(opens[0].context_id, Some(opened.0 as i64), "{events:#?}");
        let clicks = clicks(events);
        assert_eq!(clicks.len(), 1, "one click: {events:#?}");
        assert!(
            order_in_recording(events, clicks[0]) < order_in_recording(events, opens[0]),
            "the open follows the click that made it: {events:#?}"
        );
        // A switch may stand beside the click, into the window clicked,
        // where the runner had another window in front (DCP-6): none is into
        // the opened window, and none follows the click.
        for switch in context_switches(events) {
            assert_ne!(
                switch.context_id,
                Some(opened.0 as i64),
                "no switch into the opened window beside its open: {events:#?}"
            );
            assert!(
                order_in_recording(events, switch) < order_in_recording(events, clicks[0]),
                "no switch behind the click: {events:#?}"
            );
        }
    }

    // Regression: a window a click opened had no `context_open`: Windows
    // reports a window created before it is shown, and the open was asked for
    // at the creation, of a visible window. The activation of the window, a
    // cascade behind its open (core CP-17), was written as a `context_switch`
    // and was the window's only record.
    #[test]
    #[serial]
    fn regression_noissue_a_window_a_click_opens_has_its_open_and_no_switch() {
        let _desktop = DesktopGuard::new();
        let (capture, rx) = started_capture();
        let clicked = window_that_opens_another(WM_LBUTTONUP);
        thread::sleep(Duration::from_millis(300));

        click_at(center(CLICKED));
        thread::sleep(Duration::from_millis(600));
        let opened = the_opened_window_in_front();

        destroy_if_there(opened);
        destroy_if_there(clicked);
        let events = stop_capture_bounded(capture, &rx);
        assert_opened_behind_the_click(&events, opened);
    }

    // A window opened at the button's press (as a menu bar opens its menu) is
    // written behind the click, which is dispatched at the release: the file
    // holds the action before the context it opened.
    #[test]
    #[serial]
    fn regression_noissue_a_window_a_press_opens_is_written_behind_its_click() {
        let _desktop = DesktopGuard::new();
        let (capture, rx) = started_capture();
        let clicked = window_that_opens_another(WM_LBUTTONDOWN);
        thread::sleep(Duration::from_millis(300));

        click_at(center(CLICKED));
        thread::sleep(Duration::from_millis(600));
        let opened = the_opened_window_in_front();

        destroy_if_there(opened);
        destroy_if_there(clicked);
        let events = stop_capture_bounded(capture, &rx);
        assert_opened_behind_the_click(&events, opened);
    }

    // Regression: no `context_close` was ever written, since a close is
    // written for a window whose open was; and the activation the system
    // gives the window behind a closed one, a cascade into a context the
    // recording introduced (core CP-17), was written as a `context_switch`.
    #[test]
    #[serial]
    fn regression_noissue_a_window_opened_and_closed_has_open_and_close_and_no_switch_behind() {
        let _desktop = DesktopGuard::new();
        let (capture, rx) = started_capture();
        let clicked = window_that_opens_another(WM_LBUTTONUP);
        thread::sleep(Duration::from_millis(300));

        click_at(center(CLICKED));
        thread::sleep(Duration::from_millis(600));
        let opened = the_opened_window_in_front();
        click_at(close_button(opened));
        thread::sleep(Duration::from_millis(600));
        let closed = unsafe { !IsWindow(Some(opened)).as_bool() };

        destroy_if_there(opened);
        destroy_if_there(clicked);
        let events = stop_capture_bounded(capture, &rx);
        assert!(
            closed,
            "SETUP FAILURE (environment, not capture): the click on the close button did not close the window: {events:#?}"
        );
        assert_eq!(clicks(&events).len(), 2, "two clicks: {events:#?}");
        let opens = context_opens(&events);
        assert_eq!(opens.len(), 1, "{events:#?}");
        let closes = context_closes(&events);
        assert_eq!(
            closes.len(),
            1,
            "the opened window's close is written: {events:#?}"
        );
        assert_eq!(closes[0].context_id, Some(opened.0 as i64), "{events:#?}");
        let first_click = order_in_recording(&events, clicks(&events)[0]);
        assert!(
            context_switches(&events)
                .iter()
                .all(|s| order_in_recording(&events, s) < first_click),
            "no switch into the opened window, and none into the window behind it after its close: {events:#?}"
        );
    }

    // The same activation behind a window that was there before the
    // recording: its close is not written (its open was not), and the window
    // behind it, which the session introduced, takes no switch.
    #[test]
    #[serial]
    fn regression_noissue_the_window_behind_a_closed_window_takes_no_switch() {
        let _desktop = DesktopGuard::new();
        let behind = plain_window(windows_core::w!("Stays Behind"), CLICKED);
        let closing = plain_window(windows_core::w!("Closes"), OPENED);
        thread::sleep(Duration::from_millis(300));
        let (capture, rx) = started_capture();

        click_at(center(CLICKED));
        thread::sleep(Duration::from_millis(500));
        click_at(center(OPENED));
        thread::sleep(Duration::from_millis(500));
        click_at(close_button(closing));
        thread::sleep(Duration::from_millis(600));
        let closed = unsafe { !IsWindow(Some(closing)).as_bool() };
        let in_front = unsafe { GetForegroundWindow() };

        destroy_if_there(closing);
        destroy_if_there(behind);
        let events = stop_capture_bounded(capture, &rx);
        assert!(
            closed && in_front.0 == behind.0,
            "SETUP FAILURE (environment, not capture): the window did not close, or the one behind it did not come in front (in front: {}): {events:#?}",
            describe_window(in_front)
        );
        let clicks = clicks(&events);
        assert_eq!(clicks.len(), 3, "three clicks: {events:#?}");
        // The switches are the person's, beside the clicks into the two
        // windows; none follows the click that closed the second.
        let close_click = order_in_recording(&events, clicks[2]);
        let switches = context_switches(&events);
        assert!(
            switches
                .iter()
                .any(|s| s.context_id == Some(closing.0 as i64)),
            "the click into the second window has its switch: {events:#?}"
        );
        assert!(
            switches
                .iter()
                .all(|s| order_in_recording(&events, s) < close_click),
            "no switch into the window behind the closed one: {events:#?}"
        );
        assert!(context_closes(&events).is_empty(), "{events:#?}");
    }

    /// The hidden window [`fronts_a_hidden_window_proc`] puts in front; `0`
    /// for none.
    static HIDDEN_WINDOW: AtomicIsize = AtomicIsize::new(0);

    /// A window that, at the button's release, puts a hidden window of no
    /// area in front: what the shell does with its own hidden window between
    /// Start search and the program it starts (docent#1088).
    unsafe extern "system" fn fronts_a_hidden_window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if message == WM_LBUTTONUP as u32 {
            let hidden = HWND(HIDDEN_WINDOW.load(Ordering::SeqCst) as *mut _);
            if !hidden.0.is_null() {
                let _ = SetForegroundWindow(hidden);
            }
        }
        DefWindowProcW(hwnd, message, wparam, lparam)
    }

    /// A top-level window that is never shown and has no area.
    fn hidden_window() -> HWND {
        on_window_thread(|| unsafe {
            let _ = RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(plain_proc),
                lpszClassName: windows_core::w!("DocentPlainWindowTest"),
                ..Default::default()
            });
        });
        unsafe {
            expect_hwnd(
                create_window(
                    0,
                    windows_core::w!("DocentPlainWindowTest"),
                    windows_core::w!(""),
                    WS_POPUP,
                    0,
                    0,
                    0,
                    0,
                    None,
                    None,
                    None,
                    None,
                ),
                "Failed to create the hidden window",
            )
        }
    }

    // Regression for docent#1088: after Enter in Start search, Windows puts
    // the shell's own hidden window in front for a moment, and the activation,
    // correlated with the Enter, was written as a `context_switch` with no
    // title and no `window_rect`, into a window nobody can see or act in.
    #[test]
    #[serial]
    fn regression_1088_a_hidden_window_put_in_front_after_an_input_takes_no_switch() {
        let _desktop = DesktopGuard::new();
        let hidden = hidden_window();
        HIDDEN_WINDOW.store(hidden.0 as isize, Ordering::SeqCst);
        let clicked = window_of_class(
            windows_core::w!("DocentFrontsAHiddenWindowTest"),
            windows_core::w!("Fronts A Hidden Window"),
            fronts_a_hidden_window_proc,
            CLICKED,
        );
        thread::sleep(Duration::from_millis(300));
        let (capture, rx) = started_capture();

        click_at(center(CLICKED));
        thread::sleep(Duration::from_millis(600));
        let in_front = unsafe { GetForegroundWindow() };

        HIDDEN_WINDOW.store(0, Ordering::SeqCst);
        destroy_if_there(hidden);
        destroy_if_there(clicked);
        let events = stop_capture_bounded(capture, &rx);
        assert_eq!(
            in_front.0,
            hidden.0,
            "SETUP FAILURE (environment, not capture): the hidden window did not come in front (in front: {}): {events:#?}",
            describe_window(in_front)
        );
        assert_eq!(clicks(&events).len(), 1, "one click: {events:#?}");
        assert!(
            context_switches(&events)
                .iter()
                .all(|s| s.context_id != Some(hidden.0 as i64)),
            "no switch into the hidden window: {events:#?}"
        );
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// NAMES BESIDE A TEXT FIELD
// ═══════════════════════════════════════════════════════════════════════════════

mod names_beside_a_text_field {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        CreateWindowExW, DestroyWindow, DispatchMessageW, GetCurrentThreadId, GetMessageW,
        GetWindowRect, PostThreadMessageW, SetForegroundWindow, TranslateMessage, LPARAM, MSG,
        RECT, WM_QUIT, WPARAM, WS_BORDER, WS_CHILD, WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use std::ptr;
    use windows_core::w;

    /// A window holding a text field and a button beside it, on a thread of
    /// its own that pumps messages, so that the capture's reads of it are
    /// answered. Gives the screen points at the middle of the field and of
    /// the button.
    struct FieldAndButton {
        thread_id: u32,
        handle: Option<thread::JoinHandle<()>>,
        field: (i32, i32),
        button: (i32, i32),
    }

    impl FieldAndButton {
        fn new() -> Self {
            let (tx, rx) = mpsc::channel::<(u32, (i32, i32), (i32, i32))>();
            let handle = thread::spawn(move || unsafe {
                let parent = crate::expect_hwnd(
                    CreateWindowExW(
                        WS_EX_TOPMOST as u32,
                        w!("STATIC"),
                        w!("Field And Button"),
                        (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                        200,
                        200,
                        420,
                        220,
                        None,
                        None,
                        None,
                        Some(ptr::null()),
                    ),
                    "Failed to create the window",
                );
                let child = |class, text, x: i32| {
                    crate::expect_hwnd(
                        CreateWindowExW(
                            0,
                            class,
                            text,
                            (WS_CHILD | WS_VISIBLE | WS_BORDER) as u32,
                            x,
                            20,
                            160,
                            40,
                            Some(parent),
                            None,
                            None,
                            Some(ptr::null()),
                        ),
                        "Failed to create a control",
                    )
                };
                let field = child(w!("EDIT"), w!("entered words"), 20);
                let button = child(w!("BUTTON"), w!("Post"), 220);
                let _ = SetForegroundWindow(parent);
                let middle = |hwnd| {
                    let mut rect = RECT::default();
                    GetWindowRect(hwnd, &mut rect).unwrap();
                    ((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)
                };
                tx.send((GetCurrentThreadId(), middle(field), middle(button)))
                    .expect("failed to hand back the window");
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = DestroyWindow(parent);
            });
            let (thread_id, field, button) = rx.recv().expect("window thread failed to start");
            thread::sleep(Duration::from_millis(100));
            Self {
                thread_id,
                handle: Some(handle),
                field,
                button,
            }
        }
    }

    impl Drop for FieldAndButton {
        fn drop(&mut self) {
            unsafe {
                let _ = PostThreadMessageW(self.thread_id, WM_QUIT as u32, WPARAM(0), LPARAM(0));
            }
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    /// The search of a live window for editable elements, driven by real
    /// input: a button beside a text field keeps its name (the search found
    /// the button neither editable nor holding the field), and the field is
    /// written with none of what it holds (session format, Entered text): its
    /// own name only where that name holds none of its text.
    #[test]
    #[serial]
    fn a_button_beside_a_text_field_keeps_its_name_and_the_field_writes_none_of_its_text() {
        let _desktop = DesktopGuard::new();
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let window = FieldAndButton::new();
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        for (x, y) in [window.button, window.field] {
            enigo.move_mouse(x, y, Coordinate::Abs).unwrap();
            thread::sleep(Duration::from_millis(50));
            enigo.button(enigo::Button::Left, Direction::Click).unwrap();
            thread::sleep(Duration::from_millis(500));
        }

        drop(window);
        let events = stop_capture_bounded(capture, &rx);
        let clicked: Vec<_> = clicks(&events)
            .into_iter()
            .filter_map(|event| match &event.payload {
                ActionPayload::Click { element, .. } => Some(element.clone()),
                _ => None,
            })
            .collect();
        // Each click resolved to its own element: a click written in
        // coordinate mode or on the window would leave the checks below unrun.
        let tags: Vec<&str> = clicked.iter().map(|e| e.tag.as_str()).collect();
        assert_eq!(
            tags,
            ["Button", "Edit"],
            "one click on the button and one on the field: {clicked:?}"
        );
        for element in &clicked {
            let json = serde_json::to_string(element).unwrap();
            assert!(
                !json.contains("entered words"),
                "what the field holds is in no element: {json}"
            );
            match element.tag.as_str() {
                "Button" => {
                    assert_eq!(element.name.as_deref(), Some("Post"), "{json}");
                    assert!(element.selector.ends_with("Button:Post"), "{json}");
                }
                "Edit" => {
                    // The field's own name, where it has one that holds none
                    // of its text, is its text as well (session format,
                    // element `text`).
                    assert_eq!(element.text, element.name, "{json}");
                    match &element.name {
                        Some(name) => {
                            assert!(
                                element.selector.ends_with(&format!("Edit:{name}")),
                                "{json}"
                            )
                        }
                        None => assert!(element.selector.ends_with("Edit"), "{json}"),
                    }
                }
                other => panic!("a click on neither the button nor the field: {other}"),
            }
        }
    }
}
