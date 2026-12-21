// How the Windows backend looks at a control by its window handle.
//
// The windows are real windows of this process, asked through UI Automation
// the way a worker asks a recorded program. No input is sent, so nothing here
// depends on which window is in front.
//
// The tests run one at a time (`#[serial]`): with several of them opening
// windows and asking at once, UI Automation now and then answers E_FAIL for a
// window that was just created, and the backend reads that as a window it
// could not look at.
#![cfg(windows)]

use std::sync::mpsc;
use std::thread;

use docent_desktop_lib::capture::win32_bindings::{
    CreateWindowExW, DestroyWindow, DispatchMessageW, GetCurrentThreadId, GetMessageW,
    PostThreadMessageW, SendMessageW, SetWindowTextW, TranslateMessage, ES_PASSWORD, HMENU, HWND,
    LBS_NOTIFY, LPARAM, MSG, WM_QUIT, WPARAM, WS_BORDER, WS_CHILD, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
};
use docent_desktop_lib::capture::windows::{
    window_searches_on_this_thread, WindowsAccessibilityBackend,
};
use docent_desktop_lib::capture::worker_pool::{AccessibilityBackend, ControlLook, ControlNature};
use docent_desktop_lib::capture::LocatorEntry;
use serial_test::serial;

#[path = "support/desktop_guard.rs"]
mod desktop_guard;
use desktop_guard::{sort_out, DesktopGuard, Seen};
use windows_core::w;

/// A window with two fields of its own and a list of three items, kept alive
/// and answering on its own thread until it is dropped.
struct Dialog {
    window: i64,
    field: i64,
    password: i64,
    /// A list box: its items are parts of it, with no window of their own.
    list: i64,
    /// The second of two buttons with the same text.
    second_button: i64,
    thread_id: u32,
    thread: Option<thread::JoinHandle<()>>,
}

impl Dialog {
    fn open() -> Self {
        let (tx, rx) = mpsc::channel::<(i64, i64, i64, i64, i64, u32)>();
        let thread = thread::spawn(move || unsafe {
            let window = CreateWindowExW(
                0,
                w!("STATIC"),
                w!("Control look"),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32,
                120,
                120,
                420,
                260,
                None,
                None,
                None,
                Some(std::ptr::null()),
            );
            assert!(!window.0.is_null(), "the window was not created");
            // `id` is the field's control id, which UI Automation gives as
            // its AutomationId; 0 gives it none.
            let child = |text, style: i32, y, id: isize| {
                let field = CreateWindowExW(
                    0,
                    w!("EDIT"),
                    text,
                    (WS_CHILD | WS_VISIBLE | WS_BORDER | style) as u32,
                    10,
                    y,
                    380,
                    24,
                    Some(window),
                    (id != 0).then_some(HMENU(id as *mut _)),
                    None,
                    Some(std::ptr::null()),
                );
                assert!(!field.0.is_null(), "a field was not created");
                field
            };
            let field = child(w!("report"), 0, 10, FIELD_ID);
            let password = child(w!("hidden"), ES_PASSWORD, 44, 0);
            let list = CreateWindowExW(
                0,
                w!("LISTBOX"),
                w!(""),
                (WS_CHILD | WS_VISIBLE | WS_BORDER | LBS_NOTIFY) as u32,
                10,
                78,
                380,
                120,
                Some(window),
                None,
                None,
                Some(std::ptr::null()),
            );
            assert!(!list.0.is_null(), "the list was not created");
            for item in [w!("Alpha"), w!("Beta"), w!("Gamma")] {
                SendMessageW(
                    list,
                    LB_ADDSTRING,
                    WPARAM(0),
                    LPARAM(item.as_ptr() as isize),
                );
            }
            let button = |x| {
                let button = CreateWindowExW(
                    0,
                    w!("BUTTON"),
                    w!("Go"),
                    (WS_CHILD | WS_VISIBLE) as u32,
                    x,
                    200,
                    100,
                    20,
                    Some(window),
                    None,
                    None,
                    Some(std::ptr::null()),
                );
                assert!(!button.0.is_null(), "a button was not created");
                button
            };
            button(10);
            let second_button = button(120);
            tx.send((
                window.0 as i64,
                field.0 as i64,
                password.0 as i64,
                list.0 as i64,
                second_button.0 as i64,
                GetCurrentThreadId(),
            ))
            .expect("the window's handles were not handed back");

            // A thread waiting in GetMessageW answers the messages UI
            // Automation sends its windows. It ends on the WM_QUIT of `drop`.
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = DestroyWindow(window);
        });
        let (window, field, password, list, second_button, thread_id) =
            rx.recv().expect("the window's thread did not start");
        Self {
            window,
            field,
            password,
            list,
            second_button,
            thread_id,
            thread: Some(thread),
        }
    }

    /// Close the window and wait until it is gone.
    fn close(&mut self) {
        if let Some(thread) = self.thread.take() {
            unsafe {
                let _ = PostThreadMessageW(self.thread_id, WM_QUIT as u32, WPARAM(0), LPARAM(0));
            }
            thread.join().expect("the window's thread failed");
        }
    }
}

impl Drop for Dialog {
    fn drop(&mut self) {
        self.close();
    }
}

/// The control id of the dialog's first field.
const FIELD_ID: isize = 1155;

/// `LB_ADDSTRING`: add an item to a list box.
const LB_ADDSTRING: u32 = 0x0180;

/// `OBJID_CLIENT`: the object id of a window's client area in a focus report.
const CLIENT: i64 = -4;

/// A backend set up the way a worker sets its own up.
struct Backend(WindowsAccessibilityBackend);

impl Backend {
    fn new() -> Self {
        let mut backend = WindowsAccessibilityBackend::new();
        backend.init().expect("UI Automation did not start");
        Self(backend)
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.0.cleanup();
    }
}

#[test]
#[serial]
fn a_field_is_a_control_of_its_own_and_is_described() {
    let _desktop = DesktopGuard::new();
    let dialog = Dialog::open();
    let backend = Backend::new();

    assert_eq!(
        backend.0.control_nature(dialog.field),
        ControlNature::Own { password: false }
    );
    let ControlLook::Own(element) = backend.0.describe_control(dialog.field) else {
        panic!("the field was not described as a control of its own");
    };
    assert_eq!(element.tag, "Edit");
    assert!(!element.selector.is_empty());
    assert_ne!(element.element_type.as_deref(), Some("password"));
}

// Regression: #1155 — a description searched its window once for each locator
// candidate, three times over; in a window slow to search (a Save As dialog),
// keys waited seconds behind the descriptions ahead of them.
// https://github.com/Arsarneq/docent/issues/1155
#[test]
#[serial]
fn regression_1155_a_control_is_described_with_one_search_of_its_window() {
    let _desktop = DesktopGuard::new();
    let dialog = Dialog::open();
    let backend = Backend::new();

    // What the window was searched for and how often, for one description.
    let described = |control| {
        let before = window_searches_on_this_thread();
        let ControlLook::Own(element) = backend.0.describe_control(control) else {
            panic!("the control was not described as a control of its own");
        };
        let searches = window_searches_on_this_thread() - before;
        let counted: Vec<String> = element
            .locators
            .iter()
            .filter_map(|entry| match entry {
                LocatorEntry::AutomationId { value, stats }
                | LocatorEntry::ClassName { value, stats } => Some(format!(
                    "{value}: {:?} at {:?}",
                    stats.match_count, stats.match_index
                )),
                LocatorEntry::RoleName { role, name, stats } => Some(format!(
                    "{role} {name}: {:?} at {:?}",
                    stats.match_count, stats.match_index
                )),
                _ => None,
            })
            .collect();
        (counted, searches)
    };

    // The field has two candidates the window is searched for, its id and
    // its class; both fields are of that class, this one the first. The
    // counts are what a search for each candidate alone gives.
    let (counted, searches) = described(dialog.field);
    assert_eq!(
        counted,
        [
            format!("{FIELD_ID}: Some(1) at Some(Some(0))"),
            "Edit: Some(2) at Some(Some(0))".to_string(),
        ]
    );
    assert_eq!(searches, 1, "the window is searched once for all of them");

    // A button has its role with its name, and its class; the two buttons
    // share both, this one the second.
    let (counted, searches) = described(dialog.second_button);
    assert_eq!(
        counted,
        [
            "Button Go: Some(2) at Some(Some(1))",
            "Button: Some(2) at Some(Some(1))",
        ]
    );
    assert_eq!(searches, 1, "the window is searched once for all of them");
}

#[test]
#[serial]
fn a_password_field_is_seen_as_one() {
    let _desktop = DesktopGuard::new();
    let dialog = Dialog::open();
    let backend = Backend::new();

    assert_eq!(
        backend.0.control_nature(dialog.password),
        ControlNature::Own { password: true }
    );
    let ControlLook::Own(element) = backend.0.describe_control(dialog.password) else {
        panic!("the password field was not described as a control of its own");
    };
    assert_eq!(element.element_type.as_deref(), Some("password"));
}

#[test]
#[serial]
fn a_window_that_holds_fields_is_not_a_control_of_its_own() {
    let _desktop = DesktopGuard::new();
    let dialog = Dialog::open();
    let backend = Backend::new();

    assert_eq!(
        backend.0.control_nature(dialog.window),
        ControlNature::Shared
    );
    assert!(matches!(
        backend.0.describe_control(dialog.window),
        ControlLook::Shared
    ));
}

#[test]
#[serial]
fn the_value_is_read_from_the_control_as_it_is_now() {
    let _desktop = DesktopGuard::new();
    let dialog = Dialog::open();
    let backend = Backend::new();

    assert_eq!(
        backend.0.control_value(dialog.field).as_deref(),
        Some("report")
    );
    unsafe {
        let _ = SetWindowTextW(HWND(dialog.field as *mut _), w!("report 2"));
    }
    assert_eq!(
        backend.0.control_value(dialog.field).as_deref(),
        Some("report 2")
    );
}

/// Whether a control is a password field is read as it is now: a field the
/// program made one after it was created answers that it is one.
#[test]
#[serial]
fn a_field_made_a_password_field_in_place_answers_that_it_is_one() {
    let _desktop = DesktopGuard::new();
    // EM_SETPASSWORDCHAR: the edit control's own message for a password character.
    const EM_SETPASSWORDCHAR: u32 = 0x00CC;
    let dialog = Dialog::open();
    let backend = Backend::new();

    assert!(backend.0.control_is_password(dialog.password));
    assert!(!backend.0.control_is_password(dialog.field));
    assert!(!backend.0.control_is_password(0));
    unsafe {
        let _ = SendMessageW(
            HWND(dialog.field as *mut _),
            EM_SETPASSWORDCHAR,
            WPARAM(usize::from(b'*')),
            LPARAM(0),
        );
    }
    assert!(backend.0.control_is_password(dialog.field));
}

/// An edit control's password style is read from its window as it is now:
/// one the program made a password field after it was created carries it,
/// and a window of another class never does.
#[test]
#[serial]
fn an_edit_control_made_a_password_field_in_place_carries_the_password_style() {
    let _desktop = DesktopGuard::new();
    // EM_SETPASSWORDCHAR: the edit control's own message for a password character.
    const EM_SETPASSWORDCHAR: u32 = 0x00CC;
    let dialog = Dialog::open();
    let backend = Backend::new();

    assert!(backend.0.control_has_password_style(dialog.password));
    assert!(!backend.0.control_has_password_style(dialog.field));
    assert!(!backend.0.control_has_password_style(dialog.window));
    assert!(!backend.0.control_has_password_style(0));
    unsafe {
        let _ = SendMessageW(
            HWND(dialog.field as *mut _),
            EM_SETPASSWORDCHAR,
            WPARAM(usize::from(b'*')),
            LPARAM(0),
        );
    }
    assert!(backend.0.control_has_password_style(dialog.field));
}

/// A control that has no value gives none, where an emptied field gives an
/// empty one.
#[test]
#[serial]
fn a_control_without_a_value_gives_none_and_an_emptied_field_an_empty_one() {
    let _desktop = DesktopGuard::new();
    let dialog = Dialog::open();
    let backend = Backend::new();

    assert_eq!(backend.0.control_value(dialog.window), None);
    unsafe {
        let _ = SetWindowTextW(HWND(dialog.field as *mut _), w!(""));
    }
    assert_eq!(backend.0.control_value(dialog.field).as_deref(), Some(""));
}

#[test]
#[serial]
fn a_handle_of_no_window_is_gone() {
    let _desktop = DesktopGuard::new();
    let mut dialog = Dialog::open();
    let backend = Backend::new();
    assert_ne!(backend.0.control_nature(dialog.field), ControlNature::Gone);

    dialog.close();

    assert_eq!(backend.0.control_nature(dialog.field), ControlNature::Gone);
    assert!(matches!(
        backend.0.describe_control(dialog.field),
        ControlLook::Gone
    ));
    assert_eq!(backend.0.control_value(dialog.field), None);
    assert_eq!(backend.0.control_nature(0), ControlNature::Gone);
    assert_eq!(backend.0.control_value(0), None);
}

/// A control whose window closes while the control is being described is
/// gone: an element taken from a live handle answers with empty defaults once
/// the handle is destroyed, and what is read from it then describes nothing.
///
/// Regression: #996, an Escape that closed its dialog was written on a bare
/// "Pane" in place of its field.
/// https://github.com/Arsarneq/docent/issues/996
#[test]
#[serial]
fn regression_996_a_control_whose_window_closes_while_it_is_described_is_gone() {
    let _desktop = DesktopGuard::new();
    let mut dialog = Dialog::open();
    let backend = Backend::new();
    let field = dialog.field;

    let look = backend
        .0
        .describe_control_once_taken(field, || dialog.close());

    assert!(
        matches!(look, ControlLook::Gone),
        "a control closed under its description is not described; got: {look:?}"
    );
}

/// The focused control is read from the window system's own state: a handle
/// or none, and never a wait on another program.
#[test]
#[serial]
fn the_focused_control_is_read_without_asking_a_program() {
    let _desktop = DesktopGuard::new();
    let _dialog = Dialog::open();
    let backend = Backend::new();

    let started = std::time::Instant::now();
    let _ = backend.0.focused_control();
    assert!(started.elapsed() < std::time::Duration::from_millis(100));
}

// What the backend gives for a focus change a program reported (desktop
// capture DCP-16, docent#996): the report names a window, an object and a
// child, as the WinEvent carries them.

/// A report that names a part of a window (the second item of the list, which
/// has no window of its own) gives no element by its handle: the list is not
/// taken for its item, and the worker reads the focused element instead.
#[test]
#[serial]
fn a_focus_report_that_names_a_part_is_not_described_as_its_window() {
    let _desktop = DesktopGuard::new();
    let dialog = Dialog::open();
    let backend = Backend::new();

    let element = backend.0.describe_focus_event(dialog.list, CLIENT, 2);
    assert!(element.is_none(), "got {element:?}");
}

/// A report that names its window as a whole is the control, where the
/// control holds the focus only itself.
#[test]
#[serial]
fn a_focus_report_that_names_a_control_as_a_whole_is_described_as_the_control() {
    let _desktop = DesktopGuard::new();
    let dialog = Dialog::open();
    let backend = Backend::new();

    let field = backend
        .0
        .describe_focus_event(dialog.field, CLIENT, 0)
        .expect("the field was not described");
    assert_eq!(field.tag, "Edit");
    assert_ne!(field.element_type.as_deref(), Some("password"));
    let password = backend
        .0
        .describe_focus_event(dialog.password, CLIENT, 0)
        .expect("the password field was not described");
    assert_eq!(password.element_type.as_deref(), Some("password"));
}

/// A report whose control closes while it is described gives no element, as
/// a control looked at by its handle is gone then: what is read from the
/// element after its window was destroyed describes nothing.
///
/// Regression: #996, the element a key takes when its own control is gone
/// is the one described at its focus change.
/// https://github.com/Arsarneq/docent/issues/996
#[test]
#[serial]
fn regression_996_a_focus_report_whose_control_closes_while_it_is_described_gives_no_element() {
    let _desktop = DesktopGuard::new();
    let mut dialog = Dialog::open();
    let backend = Backend::new();
    let field = dialog.field;

    let element = backend
        .0
        .describe_focus_event_once_taken(field, CLIENT, 0, || dialog.close());

    assert!(
        element.is_none(),
        "a control closed under its description is not described; got: {element:?}"
    );
}

/// A report that names as a whole a window that holds other focusable
/// elements does not say which of them has the focus: no element.
#[test]
#[serial]
fn a_focus_report_that_names_a_window_holding_others_gives_no_element() {
    let _desktop = DesktopGuard::new();
    let dialog = Dialog::open();
    let backend = Backend::new();

    assert!(backend
        .0
        .describe_focus_event(dialog.window, CLIENT, 0)
        .is_none());
}

/// A report whose window is gone gives no element, a part or the whole.
#[test]
#[serial]
fn a_focus_report_of_a_window_that_is_gone_gives_no_element() {
    let _desktop = DesktopGuard::new();
    let mut dialog = Dialog::open();
    let backend = Backend::new();
    dialog.close();

    assert!(backend
        .0
        .describe_focus_event(dialog.list, CLIENT, 2)
        .is_none());
    assert!(backend
        .0
        .describe_focus_event(dialog.field, CLIENT, 0)
        .is_none());
    assert!(backend.0.describe_focus_event(0, CLIENT, 0).is_none());
}

// What the desktop guard counts as left behind by a test.

/// The system's tooltip control and the shadow under a pop-up, in another
/// program, come and go by where the pointer rests, which the guard itself
/// puts back: shown or hidden, they are no difference a test made. The same
/// two classes in this process, and every other window, still are.
///
/// Regression: #1144, a test failed with TEST LEAK on a "SysShadow" window
/// of another program at a place the test never touched.
/// https://github.com/Arsarneq/docent/issues/1144
#[test]
#[serial]
fn regression_1144_another_programs_tooltip_and_its_shadow_are_not_left_by_a_test() {
    let _desktop = DesktopGuard::new();
    let seen = |hwnd: isize, own: bool, class: &str| Seen {
        hwnd,
        own,
        class: class.to_string(),
    };
    let new = vec![
        seen(1, false, "SysShadow"),
        seen(2, false, "tooltips_class32"),
        seen(3, false, "Notepad"),
        seen(4, true, "tooltips_class32"),
        seen(5, true, "Edit"),
    ];
    let hidden = vec![
        seen(6, false, "tooltips_class32"),
        seen(7, false, "Shell_TrayWnd"),
        seen(8, true, "SysShadow"),
    ];

    let sorted = sort_out(new, hidden);

    let handles = |windows: &[Seen]| windows.iter().map(|w| w.hwnd).collect::<Vec<_>>();
    assert_eq!(handles(&sorted.own), [4, 5], "this process's are counted");
    assert_eq!(handles(&sorted.others), [3], "another program's window is");
    assert_eq!(handles(&sorted.gone), [7, 8], "a hidden window is");
    assert_eq!(
        handles(&sorted.passed_over),
        [1, 2, 6],
        "another program's tooltip and shadow are not, shown or hidden"
    );
}
