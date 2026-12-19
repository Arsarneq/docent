//! Integration test for file dialog navigation capture.
//!
//! Runs on CI with the other real-input tests (it imports `enigo`, so the
//! coverage discovery step puts it in the integration layer). It is the
//! real-file-dialog exercise of logic the tests of `capture_integration.rs`
//! already pin deterministically: `context_close` suppression on list-view
//! refresh, select-after-click suppression, and no `focus` written
//! (`focus_suppressed_after_click`).
//!
//! Verifies that opening a file dialog and *actually navigating the folder
//! tree* (clicking "This PC" in the navigation pane, then opening the C: drive
//! and the "Program Files" folder in the file list) does NOT produce spurious events
//! (context_close from the list-view refresh, duplicate selects, a `focus`).
//!
//! This retires desktop manual test #5 (File Dialog Navigation).
//!
//! Navigation is deterministic: target elements (the "This PC" tree item, the
//! list item whose name contains "(C:)" and the "Program Files" list item) are
//! located by name via UI Automation and clicked at their real bounding-rect
//! centres — no hard-coded pixel guessing. This
//! guarantees the genuine folder-load/list-refresh actually occurs, so the
//! "no spurious context_close" assertion is meaningful rather than vacuous.
//!
//! Run with: cargo test --test file_dialog_test
//! Requires: Windows (uses COM APIs) — the whole binary is gated to it below,
//! so on any other platform it compiles to nothing rather than to imports and
//! helpers no test there uses.

#![cfg(target_os = "windows")]

use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use enigo::{Axis, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
use serial_test::serial;

use docent_desktop_lib::capture::{ActionEvent, ActionPayload, CaptureLayer};

use docent_desktop_lib::capture::windows::WindowsCapture;

// ─── Helpers ────────────────────────────────────────────────────────────────

fn selects(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::Select { .. }))
        .collect()
}

fn context_closes(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::ContextClose { .. }))
        .collect()
}

fn clicks(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::Click { .. }))
        .collect()
}

fn focuses(events: &[ActionEvent]) -> Vec<&ActionEvent> {
    events
        .iter()
        .filter(|e| matches!(&e.payload, ActionPayload::Focus { .. }))
        .collect()
}

// ─── File Dialog Test ───────────────────────────────────────────────────────

mod file_dialog_navigation {
    use super::*;
    use docent_desktop_lib::capture::win32_bindings::{
        AttachThreadInput, BringWindowToTop, CUIAutomation, CoCreateInstance, CoInitializeEx,
        EnumWindows, FindWindowW, GetClassNameW, GetCurrentThreadId, GetForegroundWindow,
        GetWindowThreadProcessId, IUIAutomation, IUIAutomationElement, IsWindowVisible,
        SetForegroundWindow, TreeScope_Descendants, CLSCTX_ALL, COINIT_APARTMENTTHREADED, HWND,
        LPARAM, UIA_HWND,
    };
    use windows_core::{w, BOOL, PWSTR};

    /// Bring `hwnd` to the foreground reliably, and report whether it actually
    /// took. A bare `SetForegroundWindow` from a process that is not already
    /// the foreground process is silently DENIED by Windows' foreground lock —
    /// so a test binary run as part of a suite (with the user's editor in
    /// front) cannot focus a window it spawned. Attaching this thread's input
    /// queue to the current foreground thread lifts that restriction for the
    /// duration of the call. The result is polled, because the OS applies
    /// foreground changes asynchronously.
    ///
    /// Callers MUST refuse to synthesize input when this returns false —
    /// otherwise the keystrokes/clicks leak into whatever the user has focused.
    unsafe fn force_foreground(hwnd: HWND) -> bool {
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
        let start = std::time::Instant::now();
        loop {
            if GetForegroundWindow() == hwnd {
                return true;
            }
            if start.elapsed() > Duration::from_millis(2000) {
                return false;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// Open a file dialog by launching Notepad and sending Ctrl+O.
    /// Returns the Notepad process PID for cleanup.
    ///
    /// The spawned Notepad is intentionally not `wait()`ed on: the test needs
    /// it alive and interactive while driving the file dialog, and it is reaped
    /// out of band via `taskkill /F /PID` in `kill_process`. This is a
    /// Windows-only test, where the Unix "zombie process" concern the lint
    /// guards against does not apply.
    #[allow(clippy::zombie_processes)]
    fn spawn_notepad_with_dialog(enigo: &mut Enigo) -> u32 {
        use std::process::Command;

        // Refuse to run beside a Notepad that is already open: the window
        // lookup below could take that one, and the test ends by killing the
        // process that owns the window it took, which would lose unsaved text.
        assert!(
            unsafe { FindWindowW(w!("Notepad"), None) }.0.is_null()
                && unsafe { FindWindowW(None, w!("Untitled - Notepad")) }
                    .0
                    .is_null(),
            "SETUP FAILURE (environment, not capture): a Notepad window is \
             already open. Close every Notepad window and re-run; the test \
             kills the Notepad it drives."
        );

        // Launch notepad. The spawned child's id is not used: the dialog
        // lookup and the kill below take the id of the process that owns the
        // Notepad window, which is the process that shows the dialog.
        Command::new("notepad.exe")
            .spawn()
            .expect("Failed to launch notepad");

        // Wait for notepad window to appear and click on it to give it focus
        let start = std::time::Instant::now();
        let notepad_hwnd;
        loop {
            // Try both old and new Notepad class names
            let mut hwnd = unsafe { FindWindowW(w!("Notepad"), None) };
            if hwnd.0.is_null() {
                hwnd = unsafe { FindWindowW(None, w!("Untitled - Notepad")) };
            }
            if !hwnd.0.is_null() {
                notepad_hwnd = hwnd;
                break;
            }
            if start.elapsed() > Duration::from_millis(5000) {
                panic!("Notepad window did not appear within 5s");
            }
            thread::sleep(Duration::from_millis(100));
        }

        // Bring Notepad to the foreground and REFUSE to send input if it did
        // not take: a bare SetForegroundWindow is denied by the foreground lock
        // when the test binary is not itself in front (e.g. running as part of
        // a suite), and firing Ctrl+O at a Notepad that never came forward
        // leaks the keystroke into whatever the user has focused.
        assert!(
            unsafe { force_foreground(notepad_hwnd) },
            "SETUP FAILURE (environment, not capture): Notepad never became the \
             foreground window, so its file dialog cannot be driven and \
             synthetic input would leak into the active session. This is the \
             Windows foreground-lock denial that hits when the test process is \
             not itself in front — run this test with its window focused, or \
             in isolation."
        );
        thread::sleep(Duration::from_millis(300));

        // Send Ctrl+O to open file dialog
        enigo.key(Key::Control, Direction::Press).unwrap();
        enigo.key(Key::Unicode('o'), Direction::Click).unwrap();
        enigo.key(Key::Control, Direction::Release).unwrap();

        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(notepad_hwnd, Some(&mut pid)) };
        pid
    }

    /// Kill a process by PID.
    fn kill_process(pid: u32) {
        use std::process::Command;
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .output();
    }

    /// Wait for Notepad's file dialog to appear: a visible window of the
    /// dialog class `#32770` owned by the process `pid`. Any `#32770` on the
    /// desktop is not enough: a runner can show a system message box of the
    /// same class (a paging-file warning was seen on a hosted runner), and
    /// the test would then drive that box instead.
    /// Returns the HWND if found within timeout.
    fn wait_for_dialog(pid: u32, timeout_ms: u64) -> Option<HWND> {
        let start = std::time::Instant::now();
        loop {
            if let Some(hwnd) = find_dialog_of(pid) {
                return Some(hwnd);
            }
            if start.elapsed() > Duration::from_millis(timeout_ms) {
                return None;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// The first visible `#32770` window owned by the process `pid`.
    fn find_dialog_of(pid: u32) -> Option<HWND> {
        struct Search {
            pid: u32,
            found: Option<HWND>,
        }
        unsafe extern "system" fn visit(hwnd: HWND, lparam: LPARAM) -> BOOL {
            let search = unsafe { &mut *(lparam.0 as *mut Search) };
            let mut owner = 0u32;
            unsafe { GetWindowThreadProcessId(hwnd, Some(&mut owner)) };
            if owner != search.pid || !unsafe { IsWindowVisible(hwnd) }.as_bool() {
                return BOOL(1);
            }
            let mut class = [0u16; 16];
            let len = unsafe { GetClassNameW(hwnd, PWSTR(class.as_mut_ptr()), class.len() as i32) };
            if String::from_utf16_lossy(&class[..len.max(0) as usize]) == "#32770" {
                search.found = Some(hwnd);
                return BOOL(0); // stop enumerating
            }
            BOOL(1)
        }
        let mut search = Search { pid, found: None };
        unsafe {
            let _ = EnumWindows(Some(visit), LPARAM(&mut search as *mut Search as isize));
        }
        search.found
    }

    /// UIA control type ids this test looks for; the hand-written UIA
    /// constants do not carry them, and only this test needs them.
    const UIA_LIST_ITEM_CONTROL_TYPE_ID: i32 = 50007;
    const UIA_TREE_ITEM_CONTROL_TYPE_ID: i32 = 50024;

    /// The longest the test waits for the C: drive after it clicked This PC,
    /// while the dialog loads that view. A hosted runner showed it 0.5 to
    /// 0.7 s after the 1 s pause in 30 of 30 runs; one run on `main` had not
    /// shown it after 4 s. The lookup ends the moment the drive is on screen,
    /// so the budget costs nothing in a green run; it is the point where a
    /// dialog that never shows the drive is called a miss.
    const LOOKUP_BUDGET: Duration = Duration::from_secs(20);

    /// Poll `poll` every 100 ms until it gives a value or `budget` has gone.
    /// `Ok` carries the value and the time waited; `Err` the time waited.
    fn wait_for<T>(
        mut poll: impl FnMut() -> Option<T>,
        budget: Duration,
    ) -> Result<(T, Duration), Duration> {
        let start = std::time::Instant::now();
        loop {
            if let Some(value) = poll() {
                return Ok((value, start.elapsed()));
            }
            if start.elapsed() >= budget {
                return Err(start.elapsed());
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    /// One named descendant of the dialog, as `DialogUia::descendants` reads it.
    struct Descendant {
        name: String,
        control_type: i32,
        offscreen: bool,
        centre: Option<(i32, i32)>,
    }

    /// A UIA session scoped to a single dialog window, used to locate child
    /// elements by name so the test can click their real screen positions
    /// instead of guessing pixel coordinates.
    ///
    /// Runs in its own STA apartment for the duration of the lookups. (This is
    /// the test harness driving the dialog — entirely separate from the capture
    /// layer's worker threads, which run MTA.)
    struct DialogUia {
        uia: IUIAutomation,
        root: IUIAutomationElement,
    }

    impl DialogUia {
        /// Create a UIA session rooted at the given dialog window.
        fn new(dialog_hwnd: HWND) -> Self {
            unsafe {
                // Best-effort COM init for this thread. Ignore the result:
                // S_OK / S_FALSE mean COM is initialised; RPC_E_CHANGED_MODE
                // means it's already up in another mode, where CoCreateInstance
                // still works via marshaling. We never CoUninitialize — each
                // #[test] runs on its own thread, so COM is torn down when the
                // thread exits. Calling CoUninitialize here would risk releasing
                // the apartment while the IUIAutomation interfaces below are
                // still live (Rust runs an explicit Drop impl before dropping
                // the struct's fields), which segfaults.
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED as u32);
                let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL as u32)
                    .expect("create IUIAutomation");
                let root = uia
                    .ElementFromHandle(UIA_HWND(dialog_hwnd.0))
                    .expect("dialog UIA element");
                Self { uia, root }
            }
        }

        /// Find an on-screen element of `control_type` whose name `matches`,
        /// and return the centre of its bounding rectangle. Only an element
        /// that is not offscreen and has a non-empty rectangle counts: the
        /// same name can sit on a tree item, a list item and the address band,
        /// and a scrolled-away item keeps a rectangle. Names are compared
        /// here, after a walk of the descendants, so a name that differs
        /// between machines around a fixed part ("Local Disk (C:)" on one,
        /// another label on others) can be matched on that part.
        ///
        /// Retries for up to `timeout_ms` to allow the dialog's view to settle
        /// (e.g. after a navigation refreshes the list).
        fn find_on_screen(
            &self,
            control_type: i32,
            matches: impl Fn(&str) -> bool,
            timeout_ms: u64,
        ) -> Option<(i32, i32)> {
            self.find_on_screen_timed(control_type, matches, Duration::from_millis(timeout_ms))
                .ok()
                .map(|(centre, _)| centre)
        }

        /// `find_on_screen` that also says how long the lookup took: `Ok`
        /// carries the centre and the time waited, `Err` the time waited when
        /// `budget` ran out.
        fn find_on_screen_timed(
            &self,
            control_type: i32,
            matches: impl Fn(&str) -> bool,
            budget: Duration,
        ) -> Result<((i32, i32), Duration), Duration> {
            wait_for(
                || {
                    self.descendants().into_iter().find_map(|d| {
                        let clickable = d.control_type == control_type && !d.offscreen;
                        if clickable && matches(&d.name) {
                            d.centre
                        } else {
                            None
                        }
                    })
                },
                budget,
            )
        }

        /// Every named descendant of the dialog, with its control type,
        /// offscreen flag and centre (None for an empty bounding rectangle).
        fn descendants(&self) -> Vec<Descendant> {
            let mut out = Vec::new();
            unsafe {
                let Ok(all) = self.uia.CreateTrueCondition() else {
                    return out;
                };
                let Ok(elements) = self.root.FindAll(TreeScope_Descendants, &all) else {
                    return out;
                };
                let count = elements.Length().unwrap_or(0);
                for index in 0..count {
                    let Ok(element) = elements.GetElement(index) else {
                        continue;
                    };
                    let Ok(name) = element.CurrentName() else {
                        continue;
                    };
                    let name = name.display().to_string();
                    if name.is_empty() {
                        continue;
                    }
                    let control_type = element.CurrentControlType().map(|t| t.0).unwrap_or(0);
                    let offscreen = element
                        .CurrentIsOffscreen()
                        .map(|b| b.as_bool())
                        .unwrap_or(true);
                    let centre = element.CurrentBoundingRectangle().ok().and_then(|rect| {
                        (rect.right > rect.left && rect.bottom > rect.top)
                            .then(|| ((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2))
                    });
                    out.push(Descendant {
                        name,
                        control_type,
                        offscreen,
                        centre,
                    });
                }
            }
            out
        }

        /// Print every named descendant before a lookup miss fails the test,
        /// so a red run says what the dialog offered and in what state.
        fn print_descendants(&self, missed: &str) {
            eprintln!("lookup missed {missed}; the dialog's named descendants:");
            for d in self.descendants() {
                eprintln!(
                    "  {:?} control_type={} offscreen={} centre={:?}",
                    d.name, d.control_type, d.offscreen, d.centre
                );
            }
        }
    }

    /// Shared setup: start capture, open Notepad's file dialog, bring it to the
    /// foreground, and return everything the test needs. Panics on setup
    /// failure (a setup failure is a test failure, not a capture-behaviour
    /// result).
    fn open_dialog() -> (
        WindowsCapture,
        mpsc::Receiver<ActionEvent>,
        Enigo,
        u32,
        HWND,
    ) {
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut capture = WindowsCapture::new();
        capture.set_excluded_pid(None);
        capture.start(tx).unwrap();
        thread::sleep(Duration::from_millis(200));

        let mut enigo = Enigo::new(&Settings::default()).unwrap();
        let pid = spawn_notepad_with_dialog(&mut enigo);
        let dialog_hwnd = wait_for_dialog(pid, 5000).expect("File dialog did not appear within 5s");
        thread::sleep(Duration::from_millis(500));

        // Same guard as the Notepad focus: the navigation clicks below must not
        // leak into the user's session if the dialog fails to come forward.
        assert!(
            unsafe { force_foreground(dialog_hwnd) },
            "SETUP FAILURE (environment, not capture): the file dialog never \
             became the foreground window; navigation clicks would leak into \
             the active session."
        );
        thread::sleep(Duration::from_millis(300));

        (capture, rx, enigo, pid, dialog_hwnd)
    }

    /// Move to `(x, y)` and single-click.
    fn click_at(enigo: &mut Enigo, x: i32, y: i32) {
        enigo.move_mouse(x, y, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(100));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
    }

    /// Move to `(x, y)` and double-click (to open a folder in the list view).
    fn double_click_at(enigo: &mut Enigo, x: i32, y: i32) {
        enigo.move_mouse(x, y, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(100));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(60));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
    }

    /// Look for the drive for up to `LOOKUP_BUDGET` and print the time the
    /// lookup took (or took before it gave up), so the runs' output says how
    /// long the dialog needs on the machine.
    fn find_timed(
        uia: &DialogUia,
        step: &str,
        control_type: i32,
        matches: &impl Fn(&str) -> bool,
    ) -> Option<(i32, i32)> {
        match uia.find_on_screen_timed(control_type, matches, LOOKUP_BUDGET) {
            Ok((centre, waited)) => {
                eprintln!("lookup-wait: step={step} waited_ms={}", waited.as_millis());
                Some(centre)
            }
            Err(waited) => {
                eprintln!(
                    "lookup-wait: step={step} NOT FOUND after waited_ms={}",
                    waited.as_millis()
                );
                None
            }
        }
    }

    /// Find an on-screen element of `control_type` whose name `matches`,
    /// scrolling down over a visible element of the same type (the
    /// navigation pane for tree items, the file list for list items) while
    /// it is not on screen yet. Scrolls down only, three wheel notches at a
    /// time, and gives up after ten scrolls.
    fn scroll_to(
        uia: &DialogUia,
        enigo: &mut Enigo,
        control_type: i32,
        matches: impl Fn(&str) -> bool,
    ) -> Option<(i32, i32)> {
        // The first look waits for the view to settle after a navigation.
        if let Some(found) = uia.find_on_screen(control_type, &matches, 3000) {
            return Some(found);
        }
        for _ in 0..10 {
            let (x, y) = uia.find_on_screen(control_type, |_| true, 300)?;
            enigo.move_mouse(x, y, Coordinate::Abs).unwrap();
            thread::sleep(Duration::from_millis(100));
            enigo.scroll(3, Axis::Vertical).unwrap();
            thread::sleep(Duration::from_millis(300));
            if let Some(found) = uia.find_on_screen(control_type, &matches, 300) {
                return Some(found);
            }
        }
        None
    }

    /// Navigate the dialog: click "This PC" in the navigation pane, open the
    /// C: drive in the file list, then open the "Program Files" folder.
    /// Returns `true` if every target was found and acted on. A `false`
    /// return means the environment didn't present the expected view; the
    /// caller FAILS loudly on it, after the miss printout: a red result saying
    /// "environment mismatch, nothing verified" is honest where a green skip
    /// would silently claim coverage that didn't happen.
    ///
    /// The route goes through "This PC" because the C: drive is not always in
    /// the navigation pane: on a hosted Windows runner the pane held no C:
    /// item at all, and "This PC" sat below the pane's visible part.
    fn navigate_c_then_program_files(uia: &DialogUia, enigo: &mut Enigo) -> bool {
        // 1. Click "This PC" in the navigation pane.
        let this_pc = scroll_to(uia, enigo, UIA_TREE_ITEM_CONTROL_TYPE_ID, |n| {
            n == "This PC"
        });
        let Some((tx, ty)) = this_pc else {
            uia.print_descendants("the \"This PC\" tree item");
            return false;
        };
        click_at(enigo, tx, ty);
        thread::sleep(Duration::from_millis(1000)); // folder load / list refresh #1

        // 2. Open the C: drive in the list. Drive labels vary
        //    ("Local Disk (C:)", "OS (C:)", …), so match the fixed "(C:)".
        let Some((cx, cy)) =
            find_timed(uia, "c-drive", UIA_LIST_ITEM_CONTROL_TYPE_ID, &|n: &str| {
                n.contains("(C:)")
            })
        else {
            uia.print_descendants("a list item whose name contains \"(C:)\"");
            return false;
        };
        double_click_at(enigo, cx, cy);
        thread::sleep(Duration::from_millis(1000)); // folder load / list refresh #2

        // 3. Open "Program Files" (exact match, excluding the "(x86)" variant).
        //    C:\ can hold enough folders that it sits below the visible list.
        let program_files = scroll_to(
            uia,
            enigo,
            "program-files",
            UIA_LIST_ITEM_CONTROL_TYPE_ID,
            |n| n == "Program Files",
        );
        let Some((px, py)) = program_files else {
            uia.print_descendants("the \"Program Files\" list item");
            return false;
        };
        double_click_at(enigo, px, py);
        thread::sleep(Duration::from_millis(1000)); // folder load / list refresh #3

        true
    }

    /// Navigating the folders (This PC → C: → Program Files) must not make the
    /// capture layer over-report. A single navigation is exercised once and
    /// checked for three distinct noise properties — they're facets of the same
    /// behaviour ("don't emit spurious/duplicate/excessive events during a
    /// dialog interaction"), so running one scenario and asserting all three is
    /// both faithful and ~3x cheaper than three identical-scenario tests.
    ///
    /// Navigation is deterministic (targets located by name via UIA), so the
    /// genuine folder-load/list-view refresh provably occurs — making the
    /// no-`context_close` assertion meaningful rather than vacuous.
    #[test]
    #[serial]
    fn folder_navigation_produces_no_spurious_events() {
        let (mut capture, rx, mut enigo, pid, dialog_hwnd) = open_dialog();
        let uia = DialogUia::new(dialog_hwnd);

        let navigated = navigate_c_then_program_files(&uia, &mut enigo);

        // Close the dialog and clean up. Escape goes only to a dialog that is
        // still in front, so it cannot reach another window; killing Notepad
        // below closes the dialog either way.
        if unsafe { force_foreground(dialog_hwnd) } {
            enigo.key(Key::Escape, Direction::Click).unwrap();
        }
        thread::sleep(Duration::from_millis(500));
        kill_process(pid);
        thread::sleep(Duration::from_millis(300));
        capture.stop().unwrap();

        // A quiet green-on-skip made this test untrustworthy: it could pass
        // without exercising anything, so fail loudly instead.
        assert!(
            navigated,
            "ENVIRONMENT MISMATCH (not a capture bug): could not locate \
             \"This PC\", the C: drive or \"Program Files\" in the file \
             dialog, so NOTHING was verified. The printout above lists what \
             the dialog offered."
        );

        let events: Vec<_> = rx.try_iter().collect();
        let click_events = clicks(&events);

        // Sanity: the navigation clicks were captured (so the assertions below
        // are evaluated against a run that actually interacted with the dialog).
        assert!(
            !click_events.is_empty(),
            "Expected at least one click event from folder navigation, got 0"
        );

        // 1. No context_close from the folder-load list-view teardown/rebuild.
        //    The dialog's internal list view refreshes on navigation, firing
        //    WinEvents that look like window destruction; the capture layer
        //    must filter them out.
        let closes = context_closes(&events);
        assert!(
            closes.is_empty(),
            "Folder navigation produced {} spurious context_close events (expected 0). \
             The list-view refresh is leaking as window destruction.",
            closes.len()
        );

        // 2. No more select events than clicks. A click already captures the
        //    user's intent, so the redundant EVENT_OBJECT_SELECTION that fires
        //    alongside it must be suppressed.
        let select_events = selects(&events);
        assert!(
            select_events.len() <= click_events.len(),
            "Got {} select events for {} clicks — duplicate selects are leaking. \
             Expected select to be suppressed after click.",
            select_events.len(),
            click_events.len()
        );

        // 3. No focus is written. File dialogs move the focus across many
        //    internal controls during navigation, each the effect of a click
        //    (DCP-13).
        let focus_events = focuses(&events);
        assert!(
            focus_events.is_empty(),
            "Got {} focus actions from a three-step folder navigation; \
             a focus change writes nothing.",
            focus_events.len()
        );
    }
    /// The wait itself, against a stand-in dialog that shows the target after
    /// a set time, so a slow load is a case that can be run on purpose and
    /// not only met by chance on a slow runner.
    mod waiting {
        use super::*;
        use std::time::Instant;

        /// A dialog whose drive shows up `after` the first look.
        fn drive_after(after: Duration) -> impl FnMut() -> Option<(i32, i32)> {
            let started = Instant::now();
            move || (started.elapsed() >= after).then_some((10, 20))
        }

        #[test]
        fn a_slow_load_is_waited_out() {
            let slow = Duration::from_millis(1500);
            let (centre, waited) = wait_for(drive_after(slow), Duration::from_secs(10))
                .expect("a drive that shows up inside the budget is not a miss");
            assert_eq!(centre, (10, 20));
            assert!(
                waited >= slow,
                "returned after {waited:?}, before the drive showed up at {slow:?}"
            );
        }

        #[test]
        fn a_drive_that_never_shows_up_says_how_long_it_waited() {
            let budget = Duration::from_millis(400);
            let waited = wait_for(drive_after(Duration::from_secs(60)), budget)
                .expect_err("a drive that is not there at the end of the budget is a miss");
            assert!(
                waited >= budget,
                "gave up after {waited:?}, inside the {budget:?} budget"
            );
        }

        #[test]
        fn a_drive_that_is_there_returns_at_once() {
            let (_, waited) = wait_for(drive_after(Duration::ZERO), Duration::from_secs(10))
                .expect("nothing to wait for");
            assert!(
                waited < Duration::from_millis(500),
                "waited {waited:?} for a drive that was already there"
            );
        }
    }
}
