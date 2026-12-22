// Windows UI Automation Provider — platform-specific capture implementation.
//
// This module implements the `CaptureLayer` trait for Windows using a
// worker pool architecture:
//
// - **Input_Thread**: Runs `SetWinEventHook` / `SetWindowsHookEx` callbacks
//   and a message pump. Captures raw event data (coordinates, window handles,
//   key codes, timestamps) and dispatches `RawEvent`s to workers. It makes no
//   accessibility call: the `ElementFromPoint` pre-capture of clicked
//   elements runs on the pre-capture describers, which the mouse hook waits
//   on for at most a budget set from the system's hook timeout (DCP-1);
//   every other accessibility query runs on the workers.
//
// - **Worker_Pool**: 3 pre-initialised Accessibility_Worker threads, each
//   with its own COM STA apartment and `IUIAutomation` instance. Workers
//   receive `RawEvent`s, perform the expensive accessibility queries, and
//   produce completed `ActionEvent`s with monotonic sequence numbers.
//
// The capture runs on dedicated OS threads because Windows event hooks
// require a message pump (`GetMessage`/`DispatchMessage`) on the registering
// thread.
//
// Governance declared in scripts/area-map.json (see its declared-governance entry): this provider decides when context
// lifecycle actions are emitted (the input-correlation gate for
// context_switch, the tracked-window filter for context_open/context_close),
// so it bears on the format's context-introduction rule; the per-platform
// schemas are authoritative for field semantics.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::uia_core_api::{
    UIA_AutomationIdPropertyId, UIA_ClassNamePropertyId, UIA_ControlTypePropertyId,
    UIA_CulturePropertyId, UIA_EditControlTypeId, UIA_FrameworkIdPropertyId,
    UIA_IsControlElementPropertyId, UIA_IsKeyboardFocusablePropertyId, UIA_IsPasswordPropertyId,
    UIA_IsReadOnlyAttributeId, UIA_IsScrollPatternAvailablePropertyId,
    UIA_IsTextPatternAvailablePropertyId, UIA_IsValuePatternAvailablePropertyId,
    UIA_LabeledByPropertyId, UIA_LevelPropertyId, UIA_LocalizedControlTypePropertyId,
    UIA_NamePropertyId, UIA_NativeWindowHandlePropertyId, UIA_PositionInSetPropertyId,
    UIA_RuntimeIdPropertyId, UIA_ScrollHorizontalScrollPercentPropertyId,
    UIA_ScrollHorizontallyScrollablePropertyId, UIA_ScrollVerticalScrollPercentPropertyId,
    UIA_ScrollVerticallyScrollablePropertyId, UIA_SelectionPatternId, UIA_SizeOfSetPropertyId,
    UIA_TextPatternId, UIA_ToolBarControlTypeId, UIA_ValueIsReadOnlyPropertyId,
    UIA_ValueValuePropertyId,
};
use super::value_listener::{
    carried_of, CarriedValue, FieldKey, PasswordAnswer, Registrar, Slot, ValueListener,
};
use super::variant::Variant;
use super::win32_bindings::{
    CUIAutomation, CUIAutomation8, CallNextHookEx, CloseHandle, CoCreateInstance, CoInitializeEx,
    CoUninitialize, DispatchMessageW, EnumWindows, GetAncestor, GetAsyncKeyState, GetClassNameW,
    GetCurrentThreadId, GetDoubleClickTime, GetForegroundWindow, GetGUIThreadInfo, GetKeyState,
    GetKeyboardLayout, GetKeyboardLayoutList, GetLastInputInfo, GetMessageW, GetParent,
    GetSystemDirectoryW, GetSystemMetrics, GetTickCount, GetUserPreferredUILanguages, GetWindow,
    GetWindowLongW, GetWindowTextW, GetWindowThreadProcessId, IUIAutomation, IUIAutomation2,
    IUIAutomationCondition, IUIAutomationElement, IUIAutomationSelectionPattern,
    IUIAutomationTextPattern, IUIAutomationTreeWalker, ImmGetDefaultIMEWnd, InternalGetWindowText,
    IsWindow, IsWindowVisible, LCIDToLocaleName, MapVirtualKeyExW, PeekMessageW,
    PostThreadMessageW, RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW,
    SendMessageTimeoutW, SetProcessDpiAwarenessContext, SetWinEventHook, SetWindowsHookExW,
    TranslateMessage, TreeScope_Descendants, TreeScope_Subtree, UnhookWinEvent,
    UnhookWindowsHookEx, WindowFromPoint, ACCESS_MASK, CHILDID_SELF, CLSCTX_ALL,
    COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    ES_PASSWORD, EVENT_OBJECT_CREATE, EVENT_OBJECT_DESTROY, EVENT_OBJECT_FOCUS,
    EVENT_OBJECT_SELECTION, EVENT_OBJECT_SHOW, EVENT_OBJECT_VALUECHANGE, EVENT_SYSTEM_FOREGROUND,
    GA_ROOT, GA_ROOTOWNER, GUITHREADINFO, GUI_INMENUMODE, GUI_POPUPMENUMODE, GUI_SYSTEMMENUMODE,
    GWL_STYLE, GW_OWNER, HANDLE, HHOOK, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, HKL,
    HWINEVENTHOOK, HWND, INVALID_HANDLE_VALUE, KBDLLHOOKSTRUCT, KEY_READ, LASTINPUTINFO, LCID,
    LLKHF_EXTENDED, LOCALE_ALLOW_NEUTRAL_NAMES, LOCALE_NAME_MAX_LENGTH, LPARAM, LRESULT,
    MAPVK_VK_TO_CHAR, MSG, MSLLHOOKSTRUCT, MUI_LANGUAGE_NAME, OBJID_CLIENT, OBJID_WINDOW,
    PM_NOREMOVE, POINT, PROPERTYID, RRF_RT_REG_DWORD, RRF_RT_REG_SZ, SMTO_ABORTIFHUNG, SMTO_BLOCK,
    SM_CXDOUBLECLK, SM_CYDOUBLECLK, UIA_HWND, VK_LWIN, VK_RWIN, VK_SHIFT, VT_EMPTY, WH_KEYBOARD_LL,
    WH_MOUSE_LL, WINEVENT_OUTOFCONTEXT, WM_APP, WM_IME_CONTROL, WM_KEYDOWN, WM_KEYUP,
    WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL,
    WM_NULL, WM_QUIT, WM_RBUTTONDOWN, WM_SYSKEYDOWN, WM_SYSKEYUP, WM_USER, WPARAM, WS_CHILD,
};
use super::win32_bindings::{EnumChildWindows, GetDlgCtrlID, WM_GETTEXT};
use super::win32_bindings::{
    IAgileObject, IUIAutomationCacheRequest, IUIAutomationElementArray,
    IUIAutomationPropertyChangedEventHandler, IUIAutomationPropertyChangedEventHandler_Impl,
    TreeScope_Element, VARIANT,
};
use super::win32_bindings::{RtlGetVersion, ToUnicodeEx, OSVERSIONINFOW};
use windows_core::{implement, Error, IUnknown, Interface, BOOL, BSTR, PWSTR};

use super::element_mapping::{
    after_wait, count_candidates, editability, found_down_the_path, held_regions_found_until,
    holder_without_walks, live_with_path_found, map_element, map_element_unsettled,
    mark_own_region, may_skip_gone, name_is_written, no_longer_there, nodes_above_a_field,
    object_changes_window, own_region_ids, path_above_walked, point_shows_another_window,
    searches_for_regions, settled, settled_regions_knowing, texts_beside_from, walk_tree_path,
    AfterWait, ChainNode, Editability, FieldAncestors, HeldRegions, LabelFacts,
    LocatorMeasurements, NativeElementProperties, NodeBeside, RegionMemo, RegionText, SearchCosts,
    SearchHandOff, SearchTurn, Settlement, TextReadOnly, TextsBeside, TreePathNode, WindowChanges,
    CANDIDATES, SEARCH_END, UIA_CALL_TIMEOUT,
};
use super::hook_diagnostics;
use super::hook_watch::{self, HookWatch};
use super::language::{names_a_language, parse_multi_string, tag_from_wide};
use super::pre_capture::{
    pre_capture_click, Built, PreCapture, Readiness, SessionPreCapture, PROCESS_DESCRIBERS,
};
use super::scroll::KeyAttribution;
use super::selection_input::SelectionInput;
use super::timing;
use super::timing_lines::{Step, Subject, Timings};
use super::waiting_accents::NoList;
use super::worker_pool::{
    edit_class_takes_password_style, fallback_drain_and_seal, is_file_dialog_confirm_button,
    worker_loop_with_timings, AccessibilityBackend, ClickPress, ControlLook, ControlNature,
    DoubleClickBounds, DoubleClickTracker, PendingDirectory, RawEvent, RawEventType,
    ScrollPosition, SelectionControl, WindowAtInput, WorkerPool, CLICK_COMPLETES_DOUBLE_CLICK,
    CLICK_IS_MIDDLE_BUTTON, FLUSH_BARRIER_TIMEOUT,
};
use super::{
    ActionEvent, BarrierCompletion, BarrierReport, CaptureError, CaptureLayer, ElementDescription,
    PermissionStatus, WindowInfo,
};

/// Number of accessibility worker threads in the pool.
const WORKER_COUNT: usize = 3;

/// Thread message (posted to the Input_Thread) that triggers the commit flush
/// barrier (docent#298). The command thread posts it after enqueuing a
/// [`FlushRequest`]; the Input_Thread forwards the request onto its own sender
/// as a [`BridgeMessage::Flush`] so the flush is FIFO-ordered behind every raw
/// event the step already produced.
const WM_APP_FLUSH: u32 = WM_APP as u32 + 1;

/// Messages carried on the Input_Thread → bridge channel.
///
/// The bridge either dispatches a raw event to the worker pool or, for the
/// commit flush barrier (docent#298), runs the pool-wide flush and reports the
/// rescued-worker set back through `done`. Both variants travel on the input
/// thread's single sender, so a `Flush` is FIFO-ordered behind every `Event`
/// the input thread has already produced for the step.
enum BridgeMessage {
    Event(Box<RawEvent>),
    Flush {
        barrier_id: u64,
        done: std::sync::mpsc::Sender<Vec<usize>>,
    },
    /// A window the recording keeps nothing of came to the front, away from
    /// the field typed into (docent#768). FIFO-ordered behind the keys already sent.
    TypingEnded,
    /// A key went down in a window the recording keeps nothing of
    /// ([`super::worker_pool::WorkerMessage::UnrecordedKey`]): the layout it
    /// went down on, its code, and the modifiers and Caps Lock state of the
    /// press. FIFO-ordered among the keys sent.
    UnrecordedKey {
        layout: i64,
        thread: u32,
        key_code: u32,
        held: u8,
    },
    /// A program reported a focus change in a recorded window of the
    /// foreground program
    /// ([`super::worker_pool::WorkerMessage::DescribeFocus`]): the window the
    /// report came for, its object and child ids, and the focus epoch right
    /// behind the report. FIFO-ordered ahead of every key pressed after it.
    FocusReported {
        window: i64,
        object: i64,
        child: i64,
        epoch: u64,
    },
    /// `stop()` or a failed start ends the bridge: it returns the pool for
    /// shutdown without waiting for the Input_Thread to drop its sender, so a
    /// stalled Input_Thread cannot keep the bridge, and the stop, waiting.
    /// FIFO-ordered behind everything the Input_Thread sent before it.
    Shutdown,
}

/// A pending commit-barrier request handed from the command thread to the
/// Input_Thread via [`INPUT_FLUSH_REQUESTS`]. The input thread pops it and
/// forwards it onto its own sender as a [`BridgeMessage::Flush`].
struct FlushRequest {
    barrier_id: u64,
    done: std::sync::mpsc::Sender<Vec<usize>>,
    /// The flush of a stop: once the Input_Thread has passed it on, it sends
    /// nothing more ([`INPUT_CLOSING`]).
    closing: bool,
}

/// Shared queue of pending commit-barrier requests (command thread → Input_Thread).
type FlushQueue = Arc<Mutex<VecDeque<FlushRequest>>>;

/// Upper bound `start()` waits for each worker to finish its (possibly cold)
/// UIA/COM init before proceeding without it. Generous because a fresh or
/// headless machine's first `CoCreateInstance(CUIAutomation)` can take several
/// seconds; hitting this bound is pathological and only logs a warning.
const WORKER_INIT_TIMEOUT: Duration = Duration::from_secs(30);

/// Upper bound `start()` waits for the Input_Thread's startup handshake — the
/// hooks-registered (or failed) report it sends after COM init and hook
/// registration. Normally milliseconds; generous for the same cold-machine
/// reason as [`WORKER_INIT_TIMEOUT`]. Hitting the bound only warns and
/// proceeds (a definite failure report, by contrast, fails `start()` loudly).
const INPUT_READY_TIMEOUT: Duration = Duration::from_secs(30);

/// Bounded wait used while cleaning up after a failed `start()`: how long to
/// wait for a thread that is expected to be exiting before abandoning it.
const FAILED_START_JOIN_TIMEOUT: Duration = Duration::from_secs(2);

/// How long `stop()` waits for the Input_Thread to exit after `WM_QUIT`
/// before abandoning it. Its exit is normally milliseconds (unhook, COM
/// uninit); a thread still running past this bound is stalled, and `stop()`
/// returns rather than hang the app (BACKLOG B15).
const STOP_INPUT_JOIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Upper bound `start()` waits for the Input_Thread to report its thread id.
/// The report is sent immediately after the thread forces its message queue
/// into existence — before COM init and hook registration — so it normally
/// arrives in microseconds; missing this bound means the thread never ran.
const INPUT_TID_TIMEOUT: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------------------
// PID exclusion helper
// ---------------------------------------------------------------------------

/// Check if a window is owned by (or is a child of) a window belonging to the
/// excluded process. This catches system dialogs (prompt, file picker, etc.)
/// that are visually part of Docent but run under system process PIDs like
/// explorer.exe.
unsafe fn is_owned_by_excluded(hwnd: HWND, excluded_pid: u32) -> bool {
    // Walk up the owner chain to the root owner window
    let root_owner = GetAncestor(hwnd, GA_ROOTOWNER as u32);
    if root_owner.0.is_null() || root_owner == hwnd {
        return false;
    }
    let mut owner_pid: u32 = 0;
    GetWindowThreadProcessId(root_owner, Some(&mut owner_pid));
    if owner_pid == excluded_pid {
        return true;
    }
    // Also check if the root owner belongs to a child of the excluded process
    !windows_should_keep_event(owner_pid, Some(excluded_pid)) && owner_pid != 0
}

// ---------------------------------------------------------------------------
// Windows process-tree filtering (self-capture exclusion)
// ---------------------------------------------------------------------------

/// Windows-specific extension of the platform-agnostic
/// [`should_keep_event`](super::scroll::should_keep_event) filter.
///
/// Returns `true` if the event should be **kept**. Applies the shared base
/// rule first (PID 0 / direct excluded-PID match), then, while self-capture
/// exclusion is on, DCP-5's process-tree ground (`is_descendant_of`) — Docent
/// renders its UI in a WebView2 host that spawns several layers of child
/// processes under different PIDs — and its executable-name ground — the
/// webview runtime's or Docent's own (`is_recognized_by_exe_name`); DCP-5's
/// owned-window ground is the scope filter's, applied through
/// `is_owned_by_excluded`, which itself consults this filter.
fn windows_should_keep_event(event_pid: u32, excluded_pid: Option<u32>) -> bool {
    if !super::scroll::should_keep_event(event_pid, excluded_pid) {
        return false;
    }
    if let Some(excl) = excluded_pid {
        // Check if the process is part of the Docent process tree.
        // WebView2 spawns multiple levels of child processes, so we check
        // both the ancestor chain AND the process executable name.
        if is_descendant_of(event_pid, excl) {
            return false;
        }
        // Executable-name ground (DCP-5): the webview runtime's file name, or
        // Docent's own binary name, regardless of tree membership.
        if is_recognized_by_exe_name(event_pid) {
            return false;
        }
    }
    true
}

/// The running process's own executable file name, read once — Docent's own
/// binary name for the executable-name ground (DCP-5), whatever the build named
/// it (dev, bundled, or test binary).
fn own_exe_name() -> Option<&'static str> {
    static OWN: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    OWN.get_or_init(|| {
        std::env::current_exe()
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
    })
    .as_deref()
}

/// Check if a process is recognized by executable name (DCP-5): the webview
/// runtime's file name or Docent's own binary name, matched whole
/// ([`is_recognized_exe_name`](super::scroll::is_recognized_exe_name)).
fn is_recognized_by_exe_name(pid: u32) -> bool {
    get_process_exe_name(pid)
        .is_some_and(|name| super::scroll::is_recognized_exe_name(&name, own_exe_name()))
}

/// Check if `pid` is a descendant (child, grandchild, etc.) of `ancestor_pid`.
/// Walks up the process tree via parent PIDs, up to 5 levels deep.
fn is_descendant_of(pid: u32, ancestor_pid: u32) -> bool {
    let mut current = pid;
    for _ in 0..5 {
        match get_parent_pid(current) {
            Some(parent) if parent == ancestor_pid => return true,
            Some(parent) if parent == 0 || parent == current => return false,
            Some(parent) => current = parent,
            None => return false,
        }
    }
    false
}

/// The failure read of a `HANDLE`-returning call, in one place: `OpenProcess`
/// reports failure as a null handle and `CreateToolhelp32Snapshot` as
/// `INVALID_HANDLE_VALUE`; both values are refused for every handle. `None` on
/// failure.
fn valid_handle(handle: HANDLE) -> Option<HANDLE> {
    (!handle.0.is_null() && handle != INVALID_HANDLE_VALUE).then_some(handle)
}

/// Get the executable name of a process by PID using CreateToolhelp32Snapshot.
fn get_process_exe_name(pid: u32) -> Option<String> {
    use super::win32_bindings::{
        CreateToolhelp32Snapshot, Process32First, Process32Next, PROCESSENTRY32, TH32CS_SNAPPROCESS,
    };
    unsafe {
        let snapshot = valid_handle(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS as u32, 0))?;
        let mut entry = PROCESSENTRY32 {
            dwSize: std::mem::size_of::<PROCESSENTRY32>() as u32,
            ..Default::default()
        };
        if Process32First(snapshot, &mut entry).as_bool() {
            loop {
                if entry.th32ProcessID == pid {
                    let _ = CloseHandle(snapshot);
                    let name = entry
                        .szExeFile
                        .iter()
                        .take_while(|&&c| c != 0)
                        .map(|&c| c as u8 as char)
                        .collect::<String>();
                    return Some(name);
                }
                if !Process32Next(snapshot, &mut entry).as_bool() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
        None
    }
}

/// Get the parent PID of a process using CreateToolhelp32Snapshot.
fn get_parent_pid(pid: u32) -> Option<u32> {
    use super::win32_bindings::{
        CreateToolhelp32Snapshot, Process32First, Process32Next, PROCESSENTRY32, TH32CS_SNAPPROCESS,
    };
    unsafe {
        let snapshot = valid_handle(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS as u32, 0))?;
        let mut entry = PROCESSENTRY32 {
            dwSize: std::mem::size_of::<PROCESSENTRY32>() as u32,
            ..Default::default()
        };
        if Process32First(snapshot, &mut entry).as_bool() {
            loop {
                if entry.th32ProcessID == pid {
                    let _ = CloseHandle(snapshot);
                    return Some(entry.th32ParentProcessID);
                }
                if !Process32Next(snapshot, &mut entry).as_bool() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
        None
    }
}

/// Movement past which a left press-move-release records a drag rather than a
/// click, in pixels on either axis (desktop capture principles, DCP-10).
const DRAG_THRESHOLD_PX: i32 = 5;

/// Whether a left press-move-release moved far enough to be a drag: more than
/// [`DRAG_THRESHOLD_PX`] between button-down and button-up on either axis,
/// measured as absolute distance so direction does not matter. Movement within
/// the threshold is a click.
///
/// Extracted as pure logic the release handler consumes (the discipline the
/// contributing guide states for JavaScript, applied here) so the threshold's
/// boundary is unit-testable without synthesizing real mouse input.
fn is_drag(down: POINT, up: POINT) -> bool {
    let dx = (up.x - down.x).abs();
    let dy = (up.y - down.y).abs();
    dx > DRAG_THRESHOLD_PX || dy > DRAG_THRESHOLD_PX
}

/// Where a left press went, as its release reads it.
#[derive(Debug, Clone)]
enum PressPlace {
    /// A window the scope filters kept.
    Kept(DragSource),
    /// A window outside the scope, pressed at this point.
    Outside(POINT),
}

/// Where a kept left press landed: the window, its process, and the window
/// as it stood at the press. A drag from that press has its `drag_start` there.
#[derive(Debug, Clone)]
struct DragSource {
    window: i64,
    process_id: u32,
    at_press: WindowAtInput,
}

/// Whether an event in `event_window` fires in the root window that received
/// the input, `input_window` (DCP-8). With no input window noted, or the
/// event in the input's own window, it does; otherwise the two windows' roots
/// decide, `root_of` giving a window with no root as itself.
fn in_the_input_root(event_window: i64, input_window: i64, root_of: impl Fn(i64) -> i64) -> bool {
    input_window == 0
        || input_window == event_window
        || root_of(event_window) == root_of(input_window)
}

/// The window a drag start is written in: the window pressed in, as it stood
/// at the press. A kept press always notes its place; were it missing, the
/// window released in stands in, its root and rectangle read by the worker
/// when it gets the event.
fn drag_start_source(
    drag_source: Option<DragSource>,
    release_window: i64,
    release_pid: u32,
) -> (i64, u32, Option<WindowAtInput>) {
    match drag_source {
        Some(source) => (source.window, source.process_id, Some(source.at_press)),
        None => (release_window, release_pid, None),
    }
}

/// The rectangle of the top-level window `root`; `None` where it could not
/// be read or reads as empty (a window already destroyed). Sends the window no
/// message, so it is safe on the hooks.
fn top_level_rect(root: HWND) -> Option<super::WindowRect> {
    use super::win32_bindings::{GetWindowRect, RECT};
    let mut rect = RECT::default();
    if !unsafe { GetWindowRect(root, &mut rect) }.as_bool() {
        return None;
    }
    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    (width > 0 && height > 0).then_some(super::WindowRect {
        x: rect.left,
        y: rect.top,
        width,
        height,
    })
}

/// Whether the top-level window `root` is on screen for the person now:
/// visible and with an area ([`super::worker_pool::shown_on_screen`]).
fn input_root_on_screen(root: HWND) -> bool {
    super::worker_pool::shown_on_screen(
        unsafe { IsWindowVisible(root) }.as_bool(),
        top_level_rect(root).as_ref(),
    )
}

/// The window of `window_handle` as it stands now: its top-level window and
/// that window's rectangle. Read on the Input_Thread when an input comes, so
/// an action says where it happened whatever the window does before a worker
/// gets to it.
fn input_window_at(window_handle: i64) -> WindowAtInput {
    let root = input_root_of(window_handle);
    WindowAtInput {
        root,
        rect: top_level_rect(HWND(root as *mut _)),
    }
}

/// What a left-button release records (desktop capture principles, DCP-10).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LeftRelease {
    /// One click, at the release point.
    Click,
    /// The drag pair — a drag_start followed by a drop — whose source is
    /// described from the recorded press point.
    DragPair { source_coords: (i32, i32) },
    /// A `drop` with no `drag_start`: the drag began on a press the scope
    /// filters did not keep, so nothing of its source is recorded.
    DropAlone,
    /// Nothing: the press went to a window outside the captured scope and
    /// the pointer stayed within the threshold, or no press was seen.
    Nothing,
}

/// What the left button's release records, decided from the press the
/// button-down left: `kept`, the point of a press the scope filters kept,
/// `outside`, the point of one they did not keep (at most one of the two is
/// there; neither where no press was seen since capture started), and the
/// release point `up`. A kept press records the drag pair once the movement
/// passes the [`DRAG_THRESHOLD_PX`] threshold, and a click otherwise; the
/// pair's source is the press point, where the gesture started.
///
/// Pure logic the release handler consumes, so the whole decision — not only
/// its threshold — is unit-testable without synthesizing real mouse input.
/// The other buttons reach no decision here: their arms record on button-down
/// through [`down_dispatch_event_type`].
fn classify_left_release(kept: Option<POINT>, outside: Option<POINT>, up: POINT) -> LeftRelease {
    match (kept, outside) {
        (Some(down_pt), _) if is_drag(down_pt, up) => LeftRelease::DragPair {
            source_coords: (down_pt.x, down_pt.y),
        },
        (Some(_), _) => LeftRelease::Click,
        (None, Some(down_pt)) if is_drag(down_pt, up) => LeftRelease::DropAlone,
        (None, _) => LeftRelease::Nothing,
    }
}

/// The raw event a button-down message records, for the buttons whose action is
/// dispatched from the press itself: the middle button records a click and the
/// right button a right-click, each on button-down. A message outside that pair
/// records nothing here — the left button's own arms carry the press-move-release
/// decision ([`classify_left_release`]), and the wheel messages their own.
///
/// Pure logic both button-down arms consume, so the mapping is unit-testable
/// without synthesizing real mouse input.
fn down_dispatch_event_type(msg: u32) -> Option<RawEventType> {
    match msg as i32 {
        WM_MBUTTONDOWN => Some(RawEventType::Click),
        WM_RBUTTONDOWN => Some(RawEventType::RightClick),
        _ => None,
    }
}

/// The `callback_params[0]` a button-down's raw event carries: the middle
/// button's click is marked as the middle button's, so the click arm tells it
/// from a left click (it confirms no file dialog); the right-click needs no
/// mark.
///
/// Pure logic the button-down arm consumes, so the mark is unit-testable
/// without synthesizing real mouse input.
fn down_dispatch_click_mark(msg: u32) -> i64 {
    match msg as i32 {
        WM_MBUTTONDOWN => CLICK_IS_MIDDLE_BUTTON,
        _ => 0,
    }
}

// ---------------------------------------------------------------------------
// Thread-local state for Input_Thread hook callbacks
// ---------------------------------------------------------------------------
//
// Windows hook callbacks are C-style `extern "system"` functions that cannot
// capture closures. We use thread-local statics to give the callbacks access
// to the dispatch channel, sequence counter, and other per-session state.

thread_local! {
    /// How many mouse hook calls are running on the Input_Thread, one inside
    /// another: a call dispatched while the thread waits inside an earlier
    /// one (`hook_diagnostics`).
    static INPUT_MOUSE_HOOK_DEPTH: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
    /// Channel sender for dispatching messages to the bridge thread.
    static INPUT_RAW_SENDER: std::cell::RefCell<Option<std::sync::mpsc::Sender<BridgeMessage>>> =
        const { std::cell::RefCell::new(None) };

    /// Shared queue of pending commit-barrier requests (docent#298). The command
    /// thread pushes a [`FlushRequest`] and posts `WM_APP_FLUSH`; the message
    /// pump pops it here and forwards it onto `INPUT_RAW_SENDER`.
    /// Set when the Input_Thread passes a stop's flush on: from then on it
    /// sends no event, so nothing done after a stop began is recorded while
    /// the stop waits for the workers. Cleared when a capture starts.
    static INPUT_CLOSING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static INPUT_FLUSH_REQUESTS: std::cell::RefCell<Option<FlushQueue>> =
        const { std::cell::RefCell::new(None) };

    /// Shared sequence counter for assigning monotonic sequence IDs.
    static INPUT_SEQUENCE_COUNTER: std::cell::RefCell<Option<Arc<AtomicU64>>> =
        const { std::cell::RefCell::new(None) };

    /// Shared active flag — checked by hook callbacks to skip events after stop.
    static INPUT_ACTIVE: std::cell::RefCell<Option<Arc<AtomicBool>>> =
        const { std::cell::RefCell::new(None) };

    /// Shared excluded PID for self-capture filtering.
    static INPUT_EXCLUDED_PID: std::cell::RefCell<Option<Arc<AtomicU32>>> =
        const { std::cell::RefCell::new(None) };

    /// Shared included PID for target app filtering. 0 means capture all.
    static INPUT_INCLUDED_PID: std::cell::RefCell<Option<Arc<AtomicU32>>> =
        const { std::cell::RefCell::new(None) };

    /// What the foreground layout answered about its dead keys, asked once
    /// per key and modifier state ([`foreground_dead_as_pressed`]).
    static INPUT_DEAD_KEY_ANSWERS: std::cell::RefCell<super::held_keys::DeadKeyAnswers> =
        const { std::cell::RefCell::new(super::held_keys::DeadKeyAnswers::new()) };

    /// PID of the current foreground window. Updated on EVENT_SYSTEM_FOREGROUND.
    /// Events from non-foreground processes are filtered out.
    static INPUT_FOREGROUND_PID: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };

    /// The focus changes that named a part of a window, by window handle. A
    /// keystroke is stamped with the number of its control's latest one.
    static INPUT_PART_FOCUS: std::cell::RefCell<super::worker_pool::PartFocusNote> =
        std::cell::RefCell::new(super::worker_pool::PartFocusNote::default());

    /// The control an input method composition is pending on (DCP-9, text an
    /// input method commits): its next value change is the commit.
    static INPUT_PENDING_COMPOSITION: std::cell::RefCell<super::worker_pool::PendingComposition> =
        std::cell::RefCell::new(super::worker_pool::PendingComposition::default());

    /// The contexts this capture session has introduced (DCP-20): an event in
    /// a window not introduced yet has a foreground event dispatched before
    /// it. With them the root window of the last switch into the window in
    /// front, which deduplicates foreground events (click-based and
    /// WinEvent-based). Cleared with the thread's other state when the
    /// session ends.
    static INPUT_CONTEXTS: std::cell::RefCell<super::worker_pool::ContextIntroductions> =
        std::cell::RefCell::new(super::worker_pool::ContextIntroductions::default());

    /// Mouse-down position for drag detection. Set on WM_LBUTTONDOWN,
    /// compared against WM_LBUTTONUP to classify click vs drag.
    static INPUT_MOUSE_DOWN_POS: std::cell::Cell<Option<POINT>> = const { std::cell::Cell::new(None) };

    /// The left press under way, for the double-click test at its release:
    /// set on WM_LBUTTONDOWN, read when the release classifies as a click.
    static INPUT_LEFT_PRESS: std::cell::Cell<Option<ClickPress>> = const { std::cell::Cell::new(None) };

    /// The element the left press under way was made on, described at the
    /// press before it took effect (DCP-1): what a click it ends is on. Set
    /// on a kept WM_LBUTTONDOWN (inner `None` where the pre-capture gave no
    /// element), taken at every left release.
    static INPUT_LEFT_PRESS_ELEMENT: std::cell::RefCell<Option<Option<super::ElementDescription>>> =
        const { std::cell::RefCell::new(None) };

    /// Where the left press under way went, for its release: a window the
    /// scope filters kept, with what a drag from it records as its start, or
    /// a point outside the scope ([`classify_left_release`]). Set on every
    /// WM_LBUTTONDOWN and taken at every left release.
    static INPUT_LEFT_PRESS_PLACE: std::cell::RefCell<Option<PressPlace>> =
        const { std::cell::RefCell::new(None) };

    /// Pairs left clicks into double-clicks (DCP-10).
    static INPUT_DOUBLE_CLICKS: std::cell::Cell<DoubleClickTracker> = const {
        std::cell::Cell::new(DoubleClickTracker::new())
    };

    /// The windows created under an input that wait for their showing, and
    /// the windows whose WindowCreate event (`context_open`) was dispatched.
    /// A WindowDestroy (`context_close`) is dispatched only for the latter,
    /// so the internal windows that were never written as opened write no
    /// close.
    static INPUT_WINDOW_OPENS: std::cell::RefCell<super::worker_pool::WindowOpens> =
        std::cell::RefCell::new(super::worker_pool::WindowOpens::default());

    /// Opens of windows shown while the left button is down, held until its
    /// release has dispatched the click or drag they follow: a window a
    /// press opens (a menu) is written behind the click, not ahead of it.
    static INPUT_OPENS_BEHIND_PRESS: std::cell::RefCell<Vec<RawEvent>> =
        const { std::cell::RefCell::new(Vec::new()) };

    /// The top-level window of the last foreground change, the window in
    /// front as the Input_Thread knows it; seeded when capture starts.
    static INPUT_FRONT_ROOT: std::cell::Cell<i64> = const { std::cell::Cell::new(0) };

    /// The top-level window of [`INPUT_LAST_INPUT_WINDOW`], read at the
    /// input, while the window is there.
    static INPUT_LAST_INPUT_ROOT: std::cell::Cell<i64> = const { std::cell::Cell::new(0) };

    /// Whether the most recent low-level input was a key the system takes
    /// (DCP-14: Alt+Tab, for example).
    static INPUT_LAST_INPUT_SYSTEM_KEY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };

    /// Per-process self-capture verdict cache. Maps PID → should_keep, so the
    /// self-capture grounds are paid for once per process instead of once per
    /// event: the process-tree walk and the executable-name read each open
    /// `CreateToolhelp32Snapshot`, and the owned-window ground opens one too
    /// on the path past its root-owner guards. It is a first-event-wins record,
    /// not a memo of a recomputable answer: a later window of the same process
    /// rides the first event's verdict by design, so an entry is never
    /// refreshed. Lives on the Input_Thread, which is spawned fresh for each
    /// capture session, and is cleared with the thread's other state when that
    /// thread tears down — a verdict never outlives the session that made it.
    static INPUT_PID_CACHE: std::cell::RefCell<std::collections::HashMap<u32, bool>> =
        std::cell::RefCell::new(std::collections::HashMap::new());

    /// The click pre-capture the mouse hook asks (DCP-1): `ElementFromPoint`
    /// at left, right and middle button-down (a left press's answer is kept
    /// for the click its release makes),
    /// run on a pre-capture describer thread and waited on for at most the
    /// budget set at start from the system's hook timeout
    /// (`timing::pre_capture_budget_ms`), so the element is described while
    /// the target window is still alive and no application holds the hook past
    /// that timeout. A session that could not start it at its start tries
    /// again at a later click, at most once a second.
    static INPUT_PRE_CAPTURE: std::cell::RefCell<SessionPreCapture<ClickPreCapture>> =
        std::cell::RefCell::new(SessionPreCapture::default());

    /// The session's pre-capture budget, set at start from the system's hook
    /// timeout, for a pre-capture started at a later click.
    static INPUT_PRE_CAPTURE_BUDGET: std::cell::Cell<Duration> =
        const { std::cell::Cell::new(Duration::ZERO) };
    /// How long the keyboard hook waits for each answer of a key press's
    /// input-method read, set at the session's start from the system's hook
    /// timeout (`timing::input_method_read_timeout_ms`); 0 until then, and
    /// where the hook does not read.
    static INPUT_METHOD_QUESTION_LIMIT_MS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// The capture's timings, for the keyboard hook to note its read of the
    /// input method in; `None` until the session's start sets them.
    static INPUT_TIMINGS: std::cell::RefCell<Option<Timings>> =
        const { std::cell::RefCell::new(None) };

    /// Timestamp of the most recent low-level input event (button press or
    /// release, key press, or wheel). Used to correlate WinEvent callbacks
    /// with user actions.
    static INPUT_LAST_INPUT_TIMESTAMP: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };

    /// Window handle that received the most recent low-level input event.
    /// Used to scope selection correlation to the same root window: dialog
    /// initialization noise (a Save As dialog pre-selecting its filename box)
    /// correlates in time with the Ctrl+O or click that opened the dialog,
    /// but fires in a root window the user has not acted in yet.
    static INPUT_LAST_INPUT_WINDOW: std::cell::Cell<i64> = const { std::cell::Cell::new(0) };

    /// The modifiers held and the keys that were down when the pointer first
    /// passed the drag threshold after the left button's press: what a drag
    /// start, dispatched at the release, states.
    static INPUT_DRAG_START_KEYS: std::cell::RefCell<super::held_keys::DragStartKeys> =
        const { std::cell::RefCell::new(super::held_keys::DragStartKeys::new()) };

    /// The keys that are down, as the keyboard hook saw them go down and up
    /// (seeded from the keyboard's state when the hook is installed). A
    /// key-down for a key already in it is a press key repeat generated.
    static INPUT_HELD_KEYS: std::cell::RefCell<super::held_keys::HeldKeys> =
        const { std::cell::RefCell::new(super::held_keys::HeldKeys::new()) };

    /// The Alt key-down that may turn out to be pressed alone, from its
    /// press to its release (DCP-13; see
    /// [`super::worker_pool::AltAlone`]).
    static INPUT_ALT_ALONE: std::cell::RefCell<super::worker_pool::AltAlone> =
        const { std::cell::RefCell::new(super::worker_pool::AltAlone::new()) };

    /// Whose left Ctrl is down, the person's or Windows' own for AltGr, as
    /// the keyboard hook saw the left Ctrl and the right Alt go down and up
    /// (seeded from the keyboard's state when the hook is installed;
    /// docent#825): what an action's `modifiers` states of Ctrl, Alt and
    /// AltGr is written from it ([`input_modifiers`]).
    static INPUT_CTRL_ALT_KEYS: std::cell::Cell<super::held_keys::CtrlAltKeys> =
        const { std::cell::Cell::new(super::held_keys::CtrlAltKeys::new()) };

    /// Timestamp of the most recent low-level keyboard event only.
    /// Used specifically for value-change correlation — mouse clicks should not
    /// satisfy value-change correlation because only keyboard input produces
    /// value changes that should be captured.
    static INPUT_LAST_KEYBOARD_TIMESTAMP: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };

    /// Window handle that received the most recent keyboard input.
    /// Used to scope value-change correlation: only correlate value changes
    /// with keyboard events that targeted the SAME window. This prevents
    /// Ctrl+S in Notepad from correlating with value changes in the Save As
    /// dialog that opens afterwards.
    static INPUT_LAST_KEYBOARD_WINDOW: std::cell::Cell<i64> = const { std::cell::Cell::new(0) };

    /// The focus epoch under which a value change with no keyboard input was
    /// last dispatched to mark the focused field
    /// (`input_dispatch_marking_value_change`); `0` for none.
    static INPUT_MARKING_EPOCH: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };

    /// Timestamp of the most recent left click — stamped at WM_LBUTTONDOWN (a
    /// selection can fire between down and up) and again when WM_LBUTTONUP
    /// classifies a click. A selection within `timing::CLICK_REDUNDANCY_MS` of
    /// it is the click's, save one in another window than the one clicked
    /// with no input since, which is the program's (DCP-7,
    /// `selection_input`).
    static INPUT_LAST_CLICK_TIMESTAMP: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };

    /// Selections made while the left button was down, held until its
    /// release has dispatched the click or drag they follow (DCP-7).
    static INPUT_SELECTIONS_BEHIND_PRESS: std::cell::RefCell<super::selection_input::HeldSelections> =
        const { std::cell::RefCell::new(super::selection_input::HeldSelections::new()) };
}

/// Record a low-level input event (a left, right or middle button press, the
/// left button's release, a key press, or wheel) for WinEvent correlation: the
/// timestamp gates whether a subsequent WinEvent is user-caused at all, the
/// window scopes selection correlation to the root the input landed in.
fn note_input(timestamp: u64, window_handle: i64) {
    INPUT_LAST_INPUT_TIMESTAMP.with(|t| t.set(timestamp));
    INPUT_LAST_INPUT_WINDOW.with(|w| w.set(window_handle));
    INPUT_LAST_INPUT_ROOT.with(|w| w.set(input_root_of(window_handle)));
    INPUT_LAST_INPUT_SYSTEM_KEY.with(|k| k.set(false));
}

/// True when `timestamp` falls within `window_ms` of the most recent
/// low-level input event of any kind.
fn input_correlated(timestamp: u64, window_ms: u64) -> bool {
    let last_input = INPUT_LAST_INPUT_TIMESTAMP.with(|t| t.get());
    timing::is_correlated(timestamp, last_input, window_ms)
}

// ---------------------------------------------------------------------------
// WindowsCapture struct
// ---------------------------------------------------------------------------

/// Windows-specific implementation of the `CaptureLayer` trait.
///
/// Uses a worker pool architecture: the Input_Thread captures raw event data
/// and dispatches to 3 Accessibility_Worker threads via shortest-queue
/// selection. Workers perform the expensive accessibility queries and produce
/// completed `ActionEvent`s with monotonic sequence numbers.
pub struct WindowsCapture {
    active: Arc<AtomicBool>,
    /// Shared excluded PID. 0 means no exclusion. Read by workers on every event.
    excluded_pid: Arc<AtomicU32>,
    /// Shared included PID (target app). 0 means capture all. Read by input thread on every event.
    included_pid: Arc<AtomicU32>,
    /// The worker pool that manages accessibility worker threads.
    /// Owned by the bridge thread during capture; stored here only for shutdown.
    worker_pool: Option<WorkerPool>,
    /// Bridge thread that receives `RawEvent`s from the input thread and
    /// calls `pool.dispatch()`. Owns the `WorkerPool` during capture.
    bridge_thread: Option<Bridge>,
    /// The Windows thread ID for the Input_Thread (used to post WM_QUIT and
    /// WM_APP_FLUSH).
    input_thread_id: Option<u32>,
    /// Join handle for the Input_Thread.
    input_thread: Option<JoinHandle<Result<(), CaptureError>>>,
    /// The watcher that reports hooks gone silent while the person works
    /// (DCP-22). Present only while capturing.
    hook_watch_thread: Option<JoinHandle<()>>,
    /// Shared queue of pending commit-barrier requests handed to the
    /// Input_Thread (docent#298). Present only while capturing.
    flush_requests: Option<FlushQueue>,
    /// Retained clone of the pool's drain directory. Present only while
    /// capturing; set and cleared together with `flush_requests`. This is the
    /// flush barrier's **fallback drain** path: when the marker-ordered
    /// barrier cannot report within its bound, the held buffers are drained
    /// through these handles directly, bypassing the input thread.
    pending_directory: Option<PendingDirectory>,
    /// Retained clone of the action channel, for the fallback drain's emitted
    /// actions and sentinel. Present only while capturing.
    action_sender: Option<Sender<ActionEvent>>,
    /// Monotonic source of commit-barrier ids (docent#298).
    barrier_counter: AtomicU64,
    /// The capture's timings, set at start and written as a block at stop.
    timings: Timings,
    /// Where the timings' block goes in place of stderr. For tests.
    timings_sink: Option<Sender<String>>,
    /// Whether the captures this layer starts measure their timings: not
    /// while a re-record is open.
    timings_measuring: bool,
    /// The recording the next capture starts in and the windows its entries
    /// are in, as the panel last told (DCP-20).
    recording_contexts: (String, Vec<i64>),
    /// The windows each recording's capture sessions introduced in this run
    /// of the app; the Input_Thread hands its record back at its stop.
    introductions_kept: Arc<std::sync::Mutex<super::worker_pool::IntroductionsKept>>,
    /// The fields that took a paste or a drop, kept across this layer's
    /// captures: a pause is a stop and a start, and lifts no mark (DCP-9).
    marked_fields: Arc<super::worker_pool::MarkedFields>,
}

impl WindowsCapture {
    pub fn new() -> Self {
        Self {
            active: Arc::new(AtomicBool::new(false)),
            excluded_pid: Arc::new(AtomicU32::new(0)),
            included_pid: Arc::new(AtomicU32::new(0)),
            worker_pool: None,
            bridge_thread: None,
            input_thread_id: None,
            input_thread: None,
            hook_watch_thread: None,
            flush_requests: None,
            pending_directory: None,
            action_sender: None,
            barrier_counter: AtomicU64::new(0),
            timings: Timings::off(),
            timings_sink: None,
            timings_measuring: true,
            recording_contexts: (String::new(), Vec::new()),
            introductions_kept: Arc::default(),
            marked_fields: Arc::default(),
        }
    }
}

impl WindowsCapture {
    /// Sends the capture timings' blocks of the captures this layer starts
    /// to `sink` in place of stderr; the switch still turns them on. For
    /// tests.
    #[doc(hidden)]
    pub fn send_timings_to(&mut self, sink: Sender<String>) {
        self.timings_sink = Some(sink);
    }
}

impl Default for WindowsCapture {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowsCapture {
    /// Run the pool-wide commit flush barrier in-order and wait (bounded) for it
    /// to complete. Hands a flush request to the Input_Thread and wakes its
    /// message pump, so the flush marker is forwarded onto the **same FIFO
    /// channel** as raw events (ordered behind every raw event dispatched so far,
    /// closing the cross-thread race a command-thread injection would leave
    /// open); the bridge drains every worker's held buffers and the pool emits
    /// the `barrier_complete` sentinel last on the action stream. Returns the
    /// resulting [`BarrierReport`]. The bounded wait is slightly longer than the
    /// pool's own `FLUSH_BARRIER_TIMEOUT` so the pool always reports first.
    ///
    /// On timeout — the input thread is dead or its pump stalled past the bound,
    /// so the marker-ordered path cannot complete — the **fallback drain** runs:
    /// every worker's held buffers are drained directly through the retained
    /// [`PendingDirectory`] (bypassing the stalled input path) and the sentinel
    /// is emitted after them, so the recovered actions still reach the stream
    /// and the frontend's wait still resolves. The report says which happened
    /// ([`BarrierCompletion`]) — a timeout is never shaped like a success. If
    /// the marker-ordered flush later completes anyway (a transient stall), its
    /// drains find the buffers already empty (every drain is idempotent under
    /// the shared lock) and its duplicate sentinel is parked and evicted by the
    /// frontend — no action can be delivered twice.
    ///
    /// A missing input thread, flush queue, drain directory, or action sender —
    /// never in normal operation while capture is active; the four are set and
    /// cleared together — yields a no-op `barrier_id: 0` report.
    ///
    /// Callers ([`commit_barrier`](CaptureLayer::commit_barrier) and
    /// [`stop`](CaptureLayer::stop)) guarantee capture is active before calling.
    fn run_flush_barrier(&self) -> BarrierReport {
        self.run_flush_barrier_with(FLUSH_BARRIER_TIMEOUT + Duration::from_secs(1))
    }

    /// The flush barrier of a stop: [`run_flush_barrier`](Self::run_flush_barrier),
    /// and the Input_Thread sends nothing after it.
    fn run_closing_barrier(&self) -> BarrierReport {
        self.run_barrier(FLUSH_BARRIER_TIMEOUT + Duration::from_secs(1), true)
    }

    /// [`run_flush_barrier`](Self::run_flush_barrier) with an explicit bound on
    /// the report wait (for testing the timeout/fallback arm deterministically).
    fn run_flush_barrier_with(&self, report_timeout: Duration) -> BarrierReport {
        self.run_barrier(report_timeout, false)
    }

    fn run_barrier(&self, report_timeout: Duration, closing: bool) -> BarrierReport {
        let (Some(tid), Some(requests), Some(directory), Some(sender)) = (
            self.input_thread_id,
            self.flush_requests.as_ref(),
            self.pending_directory.as_ref(),
            self.action_sender.as_ref(),
        ) else {
            return BarrierReport {
                barrier_id: 0,
                wedged_workers: 0,
                completion: BarrierCompletion::NotRun,
            };
        };

        let barrier_id = self.barrier_counter.fetch_add(1, Ordering::SeqCst) + 1;
        let (done_tx, done_rx) = std::sync::mpsc::channel::<Vec<usize>>();

        if let Ok(mut queue) = requests.lock() {
            queue.push_back(FlushRequest {
                barrier_id,
                done: done_tx,
                closing,
            });
        }

        // Fast-fail the wake: a failed post means the marker-ordered path
        // cannot start — the thread is gone (ERROR_INVALID_THREAD_ID) or its
        // queue is full, which is a stalled pump — so branch straight to the
        // fallback drain instead of waiting out a report that cannot come.
        // The queued FlushRequest is left in place deliberately: if a stalled
        // pump later recovers and serves it, the marker-ordered drains find
        // the buffers already empty and the duplicate sentinel is parked and
        // evicted by the frontend — benign by the same idempotence as a late
        // completion.
        let posted = unsafe { PostThreadMessageW(tid, WM_APP_FLUSH, WPARAM(0), LPARAM(0)) };
        if !posted.as_bool() {
            self.warn_and_fallback_drain(
                barrier_id,
                "its wake could not be posted to the input thread",
                directory,
                sender,
            );
            return BarrierReport {
                barrier_id,
                // No acknowledgement data exists on this path; `completion`
                // carries the truth (see BarrierReport's field docs).
                wedged_workers: 0,
                completion: BarrierCompletion::FallbackDrained,
            };
        }

        match done_rx.recv_timeout(report_timeout) {
            Ok(wedged) => BarrierReport {
                barrier_id,
                wedged_workers: wedged.len(),
                completion: BarrierCompletion::MarkerOrdered,
            },
            Err(_) => {
                self.warn_and_fallback_drain(
                    barrier_id,
                    "it reported nothing within the bound",
                    directory,
                    sender,
                );
                BarrierReport {
                    barrier_id,
                    // No acknowledgement data exists on this path; `completion`
                    // carries the truth (see BarrierReport's field docs).
                    wedged_workers: 0,
                    completion: BarrierCompletion::FallbackDrained,
                }
            }
        }
    }

    /// Log a barrier's degraded path and run the fallback drain — shared by
    /// the failed-wake and expired-report arms of
    /// [`run_flush_barrier_with`](Self::run_flush_barrier_with).
    fn warn_and_fallback_drain(
        &self,
        barrier_id: u64,
        why: &str,
        directory: &PendingDirectory,
        sender: &Sender<ActionEvent>,
    ) {
        // Best-effort write, discarded on failure: `eprintln!` panics if the
        // stderr write errors (e.g. a broken pipe), which would turn this
        // documented degraded-but-continuing path into a crash.
        use std::io::Write;
        let _ = writeln!(
            std::io::stderr(),
            "[WindowsCapture] Warning: flush barrier {barrier_id} — {why}; \
             recovering held buffers by fallback drain"
        );
        fallback_drain_and_seal(directory, sender, barrier_id);
    }

    /// Tear down whatever a failed `start()` already spawned, leaving the
    /// capture inactive. Joins only threads that are (or promptly become)
    /// finished — a thread stuck in a blocking startup call is abandoned with a
    /// warning rather than allowed to hang `start()`'s error path.
    fn abort_failed_start(&mut self) {
        self.active.store(false, Ordering::SeqCst);
        stop_value_listener();
        self.input_thread_id = None;

        if let Some(handle) = self.input_thread.take() {
            let _ = bounded_join(
                handle,
                FAILED_START_JOIN_TIMEOUT,
                "input",
                "after a failed start",
            );
        }

        // The shutdown message ends the bridge whether or not the input
        // thread is gone (an abandoned one still holding its sender cannot
        // keep it waiting), returning the pool for shutdown.
        if let Some(bridge) = self.bridge_thread.take() {
            match bridge.end() {
                Ok(mut pool) => pool.shutdown(),
                Err(_) => eprintln!(
                    "[WindowsCapture] Warning: bridge thread panicked during \
                     failed-start cleanup"
                ),
            }
        }

        self.flush_requests = None;
        self.pending_directory = None;
        self.action_sender = None;
    }
}

/// Spawn the bridge thread, which owns the pool during capture: it dispatches
/// raw events, and on a Flush marker runs the pool-wide commit flush barrier
/// and reports the rescued-worker set. Returns the sender the Input_Thread
/// feeds it through and the [`Bridge`], which gives the pool back for
/// shutdown at its [`BridgeMessage::Shutdown`].
fn spawn_bridge(mut pool: WorkerPool) -> (std::sync::mpsc::Sender<BridgeMessage>, Bridge) {
    let (raw_tx, raw_rx) = std::sync::mpsc::channel::<BridgeMessage>();
    let bridge_handle = thread::spawn(move || {
        while let Ok(message) = raw_rx.recv() {
            match message {
                BridgeMessage::Event(event) => pool.dispatch(*event),
                BridgeMessage::Flush { barrier_id, done } => {
                    let wedged = pool.flush_all(barrier_id, FLUSH_BARRIER_TIMEOUT);
                    let _ = done.send(wedged);
                }
                BridgeMessage::TypingEnded => pool.end_typing(),
                BridgeMessage::UnrecordedKey {
                    layout,
                    thread,
                    key_code,
                    held,
                } => pool.unrecorded_key(layout, thread, key_code, held),
                BridgeMessage::FocusReported {
                    window,
                    object,
                    child,
                    epoch,
                } => pool.describe_focus(window, object, child, epoch),
                BridgeMessage::Shutdown => break,
            }
        }
        // Shutdown, or the channel closed — return the pool for shutdown.
        pool
    });
    let bridge = Bridge {
        thread: bridge_handle,
        shutdown: raw_tx.clone(),
    };
    (raw_tx, bridge)
}

/// The bridge thread and the sender that ends it, held by the capture.
struct Bridge {
    thread: JoinHandle<WorkerPool>,
    shutdown: std::sync::mpsc::Sender<BridgeMessage>,
}

impl Bridge {
    /// Tell the bridge to end and join it. It ends once it has handled what
    /// was sent before the shutdown message: at most one bounded flush.
    fn end(self) -> thread::Result<WorkerPool> {
        // A send fails only where the bridge has already exited; the join
        // then returns at once.
        let _ = self.shutdown.send(BridgeMessage::Shutdown);
        self.thread.join()
    }
}

/// Post `WM_QUIT` to the Input_Thread to break its message pump. A failed
/// post is reported: the thread will not see the quit, so `stop()`'s
/// bounded join is what ends the wait for it.
fn post_quit(tid: u32) -> bool {
    let posted = unsafe { PostThreadMessageW(tid, WM_QUIT as u32, WPARAM(0), LPARAM(0)) };
    if !posted.as_bool() {
        // Best-effort write, as in the barrier's fallback warning.
        use std::io::Write;
        let _ = writeln!(
            std::io::stderr(),
            "[WindowsCapture] Warning: WM_QUIT post to the input thread ({tid}) failed; \
             waiting at most {STOP_INPUT_JOIN_TIMEOUT:?} for it to exit"
        );
    }
    posted.as_bool()
}

/// The watcher of DCP-22: every [`hook_watch::HOOK_WATCH_POLL_MS`] it puts the
/// time Windows last saw input by the person (`GetLastInputInfo`) beside the
/// time either low-level hook was last handed one, and sends one
/// [`hook_watch::notice`] on the action stream when the hooks went silent
/// while the person worked. It reads nothing of another program, and it ends
/// within [`HOOK_WATCH_STEP`] of `active` being cleared.
fn spawn_hook_watch(active: Arc<AtomicBool>, sender: Sender<ActionEvent>) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut watch = HookWatch::new();
        let mut waited = Duration::ZERO;
        let poll = Duration::from_millis(hook_watch::HOOK_WATCH_POLL_MS);
        while active.load(Ordering::SeqCst) {
            thread::sleep(HOOK_WATCH_STEP);
            waited += HOOK_WATCH_STEP;
            if waited < poll {
                continue;
            }
            waited = Duration::ZERO;
            let now = unsafe { GetTickCount() };
            if let Some(silence) = watch.poll(now, last_input_tick(), hook_watch::last_hook_call())
            {
                eprintln!(
                    "[WindowsCapture] Warning: Windows saw input {} ms after the last input \
                     the capture hooks were handed; what the person did since is not recorded \
                     (DCP-22)",
                    silence.silent_ms
                );
                let _ = sender.send(hook_watch::notice(silence, current_timestamp_ms()));
            }
        }
    })
}

/// How often the watcher looks at `active`, so a stop never waits on its poll.
const HOOK_WATCH_STEP: Duration = Duration::from_millis(100);

/// The tick of the person's last input as Windows holds it
/// (`GetLastInputInfo`), `None` where Windows gives none.
fn last_input_tick() -> Option<u32> {
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // SAFETY: `info` is a LASTINPUTINFO with `cbSize` set, as the call needs.
    unsafe { GetLastInputInfo(&mut info) }
        .as_bool()
        .then_some(info.dwTime)
}

/// Wait up to `timeout` for `handle` to finish, then join it. Returns the
/// join's result, or `None` when the deadline passed with the thread still
/// running: the handle is dropped, a warning naming the thread and `when` is
/// written, and the thread is abandoned and reclaimed at process exit.
fn bounded_join<T>(
    handle: JoinHandle<T>,
    timeout: Duration,
    name: &str,
    when: &str,
) -> Option<thread::Result<T>> {
    let deadline = Instant::now() + timeout;
    while !handle.is_finished() {
        if Instant::now() >= deadline {
            eprintln!(
                "[WindowsCapture] Warning: {name} thread still running {when}; \
                 abandoning it (reclaimed at process exit)"
            );
            drop(handle);
            return None;
        }
        thread::sleep(Duration::from_millis(10));
    }
    Some(handle.join())
}

/// Interpret the Input_Thread's startup handshake: the hooks-registered (or
/// failed) report it sends once COM init and hook registration have resolved.
///
/// - A success report → `start()` proceeds.
/// - A failure report → the startup error, verbatim — `start()` fails loudly
///   instead of returning a capture session that cannot capture or flush.
/// - A disconnected channel → the thread exited without reporting (a panic
///   before the report site); surfaced as a platform error.
/// - Timeout → warn and proceed: a pathologically slow COM init is not a
///   definite failure, and failing `start()` while the thread may still come
///   alive would create a zombie session. The same warn-and-proceed posture as
///   the worker-init bound; if the thread does die later, the flush barrier's
///   fallback drain and truthful report cover the session's completeness.
fn interpret_input_ready(
    result: Result<Result<(), CaptureError>, std::sync::mpsc::RecvTimeoutError>,
) -> Result<(), CaptureError> {
    match result {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => Err(e),
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Err(CaptureError::Platform(
            "input thread exited before reporting hook registration".into(),
        )),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            eprintln!(
                "[WindowsCapture] Warning: input thread did not report hook registration \
                 within {INPUT_READY_TIMEOUT:?}; starting anyway"
            );
            Ok(())
        }
    }
}

// ---------------------------------------------------------------------------
// CaptureLayer trait implementation
// ---------------------------------------------------------------------------

impl CaptureLayer for WindowsCapture {
    fn start(&mut self, sender: Sender<ActionEvent>) -> Result<(), CaptureError> {
        if self.active.load(Ordering::SeqCst) {
            return Ok(());
        }

        self.active.store(true, Ordering::SeqCst);
        hook_diagnostics::reset();
        // A listener that does not start leaves every field's value read.
        start_value_listener();
        self.timings = Timings::from_environment();
        if let Some(sink) = &self.timings_sink {
            self.timings = Timings::sending_to(self.timings.is_on(), sink.clone());
        }
        self.timings = self.timings.clone().with_measuring(self.timings_measuring);
        let excluded_pid = self.excluded_pid.clone();
        let included_pid = self.included_pid.clone();

        // Each worker signals here once it has finished its (possibly cold)
        // UIA/COM init; start() blocks (bounded) until all are ready, so capture
        // is genuinely able to consume events when start() returns — no events
        // dropped during a multi-second cold warm-up on a fresh/headless machine.
        // See worker_loop for why an event dispatched into a not-yet-initialised
        // worker would otherwise be lost on a fast stop().
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<()>();

        // --- Create WorkerPool with WORKER_COUNT workers ---
        let mut pool = WorkerPool::with_marked_fields(
            WORKER_COUNT,
            sender.clone(),
            Arc::clone(&self.marked_fields),
            {
                let excluded_pid = excluded_pid.clone();
                let included_pid = included_pid.clone();
                let ready_tx = ready_tx.clone();
                let timings = self.timings.clone();
                move |index, rx, queue_len, action_sender, pending| {
                    let excluded_pid = excluded_pid.clone();
                    let included_pid = included_pid.clone();
                    let ready_tx = ready_tx.clone();
                    let timings = timings.clone();
                    thread::spawn(move || {
                        let backend = WindowsAccessibilityBackend::in_scope_of(
                            excluded_pid.clone(),
                            included_pid,
                        );
                        worker_loop_with_timings(
                            index,
                            backend,
                            rx,
                            queue_len,
                            action_sender,
                            excluded_pid,
                            pending,
                            Some(ready_tx),
                            timings,
                        );
                    })
                }
            },
        );

        // Block (bounded) until every worker is past its cold init and looping.
        // We expect exactly WORKER_COUNT "ready" signals; the generous per-signal
        // timeout is a safety net so a pathological cold init can't hang capture
        // start (it only logs and proceeds).
        for _ in 0..WORKER_COUNT {
            if ready_rx.recv_timeout(WORKER_INIT_TIMEOUT).is_err() {
                eprintln!(
                    "[WindowsCapture] Warning: a worker did not finish init within \
                     {WORKER_INIT_TIMEOUT:?}; starting anyway (early events may be missed)"
                );
                break;
            }
        }

        // The control that holds the keyboard focus as capture starts is
        // looked at now, on the typing worker, so the first key typed into it
        // finds it known (docent#761). Nothing is written.
        pool.look_at_focus();

        // Clone the shared sequence counter for the Input_Thread, which assigns
        // a monotonic id to every raw event (docent#139 reorder buffer).
        let sequence_counter = Arc::clone(pool.sequence_counter());

        // Retain the pool's drain directory and the action channel for the
        // flush barrier's fallback drain (set and cleared together with
        // `flush_requests` — run_flush_barrier treats the set as one).
        self.pending_directory = Some(Arc::clone(pool.pending_directory()));
        self.action_sender = Some(sender.clone());

        // Shared queue of pending commit-barrier requests (docent#298).
        let flush_requests: FlushQueue = Arc::new(Mutex::new(VecDeque::new()));
        self.flush_requests = Some(Arc::clone(&flush_requests));

        // --- Spawn the bridge (Input_Thread → bridge → pool) ---
        let (raw_tx, bridge_handle) = spawn_bridge(pool);
        self.bridge_thread = Some(bridge_handle);

        // --- Spawn Input_Thread ---
        let active = self.active.clone();
        let excluded_pid_for_input = self.excluded_pid.clone();
        let included_pid_for_input = self.included_pid.clone();

        let (tid_tx, tid_rx) = std::sync::mpsc::channel::<u32>();

        // Startup handshake: the input thread reports its COM-init + hook
        // registration outcome here, so a thread that dies right after the tid
        // report fails `start()` loudly instead of leaving a session that can
        // never capture or flush.
        let (hooks_ready_tx, hooks_ready_rx) =
            std::sync::mpsc::channel::<Result<(), CaptureError>>();
        let timings_for_input = self.timings.clone();
        let contexts = self
            .introductions_kept
            .lock()
            .map(|mut kept| {
                kept.session_for(&self.recording_contexts.0, &self.recording_contexts.1)
            })
            .unwrap_or_default();
        let introductions_kept = (
            self.recording_contexts.0.clone(),
            self.introductions_kept.clone(),
        );

        let input_handle = thread::spawn(move || -> Result<(), CaptureError> {
            let thread_id = unsafe { GetCurrentThreadId() };
            // Create this thread's message queue BEFORE reporting the tid. A
            // Win32 thread has no message queue until its first USER32 call,
            // and `PostThreadMessageW` to a queue-less thread fails with
            // ERROR_INVALID_THREAD_ID — so without this, `start()` could return
            // (tid received) while a `commit_barrier`/`stop` flush wake posted
            // right afterwards was silently lost: the flush request would sit
            // unserved and `run_flush_barrier` would time out into a report with
            // no `barrier_complete` sentinel ever emitted. Forcing the queue
            // here closes that lazy-queue race: once `start()` has returned, the
            // queue exists, so a flush wake is deliverable while the
            // Input_Thread lives. (Not a liveness guarantee — a COM-init or
            // hook-registration failure below still exits this thread after the
            // tid report, and a post against the dead thread fails into
            // `run_flush_barrier`'s timeout path.) The documented queue-forcing
            // recipe: PeekMessage, PM_NOREMOVE.
            unsafe {
                let mut msg = MSG::default();
                let _ = PeekMessageW(
                    &mut msg,
                    None,
                    WM_USER as u32,
                    WM_USER as u32,
                    PM_NOREMOVE as u32,
                );
            }
            let _ = tid_tx.send(thread_id);
            input_thread_main(
                active,
                excluded_pid_for_input,
                included_pid_for_input,
                sequence_counter,
                raw_tx,
                flush_requests,
                hooks_ready_tx,
                timings_for_input,
                contexts,
                introductions_kept,
            )
        });
        self.input_thread = Some(input_handle);

        let tid = match tid_rx.recv_timeout(INPUT_TID_TIMEOUT) {
            Ok(tid) => tid,
            Err(_) => {
                self.abort_failed_start();
                return Err(CaptureError::Platform(
                    "input thread did not report its thread ID".into(),
                ));
            }
        };
        self.input_thread_id = Some(tid);

        // Probe the reported queue with a benign WM_NULL. The queue was forced
        // into existence before the tid report (PeekMessageW above), so this
        // converts "start() returned ⇒ a flush wake is deliverable" from
        // comment-held to runtime-checked: a failed post means the thread is
        // already gone, and a session built on it could never flush.
        let probe = unsafe { PostThreadMessageW(tid, WM_NULL as u32, WPARAM(0), LPARAM(0)) };
        if !probe.as_bool() {
            self.abort_failed_start();
            return Err(CaptureError::Platform(
                "input thread message queue unavailable (WM_NULL probe failed)".into(),
            ));
        }

        // Wait (bounded) for the hooks-registered handshake; a definite failure
        // report or a silent exit fails start() loudly — see interpret_input_ready.
        if let Err(e) = interpret_input_ready(hooks_ready_rx.recv_timeout(INPUT_READY_TIMEOUT)) {
            self.abort_failed_start();
            return Err(e);
        }

        // The hooks count as called from the moment they are in place, so an
        // input during a slow start is no silence (DCP-22).
        hook_watch::begin_session(unsafe { GetTickCount() });
        if let Some(tx) = self.action_sender.clone() {
            self.hook_watch_thread = Some(spawn_hook_watch(self.active.clone(), tx));
        }

        Ok(())
    }

    fn stop(&mut self) -> Result<BarrierReport, CaptureError> {
        if !self.active.load(Ordering::SeqCst) {
            return Ok(BarrierReport {
                barrier_id: 0,
                wedged_workers: 0,
                completion: BarrierCompletion::NotRun,
            });
        }

        // Fuse the commit flush barrier INTO stop: while the Input_Thread is
        // still pumping, run the in-order flush so every held completed action
        // drains behind this step's raw events and the `barrier_complete`
        // sentinel is emitted last — THEN deactivate and tear down. A step commit
        // reaches completeness through stop alone (no separate commit_barrier
        // round-trip), closing the delivery race with zero JS-round-trip window
        // and working with self-capture exclusion off. The subsequent shutdown
        // drain is idempotent over the same buffers (whoever drains first empties
        // them; a later drain finds nothing to re-emit).
        let report = self.run_closing_barrier();

        // Signal the Input_Thread to stop.
        self.active.store(false, Ordering::SeqCst);

        // Post WM_QUIT to the Input_Thread to break its message pump; a
        // failed post is reported (post_quit).
        if let Some(tid) = self.input_thread_id.take() {
            post_quit(tid);
        }

        // Join the Input_Thread, bounded: a thread that has not exited within
        // STOP_INPUT_JOIN_TIMEOUT (its quit was lost or its pump is wedged)
        // is abandoned with a warning and reclaimed at process exit, so stop
        // never hangs on it (BACKLOG B15). With `active` cleared its hooks
        // record nothing more.
        //
        // An error or panic from the thread is logged, not returned: the
        // barrier above already ran (by fallback drain if the thread was
        // dead), so the recovered actions and the truthful report exist —
        // aborting teardown here would discard that report and leak the
        // bridge and pool. The startup-failure class of thread error is
        // already surfaced loudly by start()'s handshake.
        if let Some(handle) = self.input_thread.take() {
            match bounded_join(handle, STOP_INPUT_JOIN_TIMEOUT, "input", "after stop") {
                Some(Ok(Ok(()))) | None => {}
                Some(Ok(Err(e))) => {
                    eprintln!(
                        "[WindowsCapture] Warning: input thread had exited with an error \
                         ({e}); continuing teardown"
                    );
                }
                Some(Err(_)) => {
                    eprintln!(
                        "[WindowsCapture] Warning: input thread panicked; continuing teardown"
                    );
                }
            }
        }

        // The hook watcher ends within one of its short sleeps once `active`
        // is cleared; a bounded join, like the input thread's.
        if let Some(handle) = self.hook_watch_thread.take() {
            let _ = bounded_join(handle, STOP_INPUT_JOIN_TIMEOUT, "hook watch", "after stop");
        }

        // End the bridge to get the pool back for shutdown. The shutdown
        // message, not the Input_Thread's exit, ends it, so an abandoned
        // Input_Thread still holding its sender cannot keep it waiting.
        if let Some(bridge) = self.bridge_thread.take() {
            match bridge.end() {
                Ok(mut pool) => {
                    pool.shutdown();
                }
                Err(_) => {
                    eprintln!("[WindowsCapture] Warning: bridge thread panicked during shutdown");
                }
            }
        }

        // Shut down the worker pool if it wasn't moved to the bridge thread
        // (shouldn't happen in normal flow, but handle gracefully).
        if let Some(mut pool) = self.worker_pool.take() {
            pool.shutdown();
        }

        // No worker takes a carried value any more; the listener lets go of
        // its watch on its own thread, and nothing waits on it.
        stop_value_listener();

        self.flush_requests = None;
        self.pending_directory = None;
        self.action_sender = None;

        // What the mouse hook saw, when it was slow enough to have cost input
        // (docent#741); the counts stay readable through
        // `hook_diagnostics::snapshot` until the next start.
        if let Some(line) = hook_diagnostics::snapshot().report() {
            eprintln!("{line}");
        }
        // The capture timings, once the pool has shut down. A worker still
        // busy after its join timed out is not waited for: what it measures
        // from here on is in no block.
        self.timings.write_block();
        self.timings = Timings::off();

        Ok(report)
    }

    fn set_recording_contexts(&mut self, recording: &str, windows: &[i64]) {
        self.recording_contexts = (recording.to_string(), windows.to_vec());
    }

    fn set_timings_measuring(&mut self, measuring: bool) {
        self.timings_measuring = measuring;
        self.timings.set_measuring(measuring);
    }

    fn is_active(&self) -> bool {
        self.active.load(Ordering::SeqCst)
    }

    fn check_permissions(&self) -> PermissionStatus {
        PermissionStatus {
            granted: true,
            message: None,
        }
    }

    fn list_windows(&self) -> Result<Vec<WindowInfo>, CaptureError> {
        list_visible_windows()
    }

    fn set_excluded_pid(&mut self, pid: Option<u32>) {
        self.excluded_pid.store(pid.unwrap_or(0), Ordering::SeqCst);
    }

    fn set_included_pid(&mut self, pid: Option<u32>) {
        self.included_pid.store(pid.unwrap_or(0), Ordering::SeqCst);
    }

    fn commit_barrier(&self) -> Result<BarrierReport, CaptureError> {
        // Not capturing → nothing is buffered; report a no-op.
        if !self.active.load(Ordering::SeqCst) {
            return Ok(BarrierReport {
                barrier_id: 0,
                wedged_workers: 0,
                completion: BarrierCompletion::NotRun,
            });
        }
        Ok(self.run_flush_barrier())
    }
}

// ---------------------------------------------------------------------------
// Input_Thread entry point
// ---------------------------------------------------------------------------

/// The Input_Thread runs the platform's input observation loop (message pump +
/// hooks). It captures raw event data and dispatches `RawEvent`s to the
/// worker pool via a channel. It makes no accessibility call: the mouse hook
/// asks the pre-capture describers for a clicked element and waits for at
/// most the budget (DCP-1).
///
/// # Arguments
///
/// * `active` — Shared flag; the thread exits when this becomes `false`.
/// * `excluded_pid` — PID to exclude from capture (self-capture filtering).
/// * `sequence_counter` — Shared atomic counter for assigning monotonic
///   sequence IDs to each `RawEvent`.
/// * `raw_tx` — Channel sender for dispatching `RawEvent`s to the bridge
///   thread, which forwards them to `WorkerPool::dispatch()`.
/// * `hooks_ready` — Startup handshake back to `start()`: `Ok(())` once every
///   hook is registered and the pump is about to run, or the startup error —
///   sent before this function returns it — so `start()` fails loudly instead
///   of returning a session whose input thread is already dead.
///
/// # Requirements
///
/// 1.1–1.5, 10.1–10.4
#[allow(clippy::too_many_arguments)]
fn input_thread_main(
    active: Arc<AtomicBool>,
    excluded_pid: Arc<AtomicU32>,
    included_pid: Arc<AtomicU32>,
    sequence_counter: Arc<AtomicU64>,
    raw_tx: std::sync::mpsc::Sender<BridgeMessage>,
    flush_requests: FlushQueue,
    hooks_ready: std::sync::mpsc::Sender<Result<(), CaptureError>>,
    timings: Timings,
    contexts: super::worker_pool::ContextIntroductions,
    introductions_kept: (
        String,
        Arc<std::sync::Mutex<super::worker_pool::IntroductionsKept>>,
    ),
) -> Result<(), CaptureError> {
    // --- COM initialisation (STA, needed for the message pump) ---
    unsafe {
        if let Err(e) = CoInitializeEx(None, COINIT_APARTMENTTHREADED as u32).ok() {
            let err = CaptureError::ComInit(e.to_string());
            let _ = hooks_ready.send(Err(err.clone()));
            return Err(err);
        }
    }

    struct ComGuard;
    impl Drop for ComGuard {
        fn drop(&mut self) {
            unsafe { CoUninitialize() };
        }
    }
    let _com_guard = ComGuard;

    // --- DPI awareness ---
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    // --- Store thread-local state for hook callbacks ---
    INPUT_RAW_SENDER.with(|s| *s.borrow_mut() = Some(raw_tx));
    INPUT_SEQUENCE_COUNTER.with(|c| *c.borrow_mut() = Some(sequence_counter));
    INPUT_ACTIVE.with(|a| *a.borrow_mut() = Some(active.clone()));
    INPUT_EXCLUDED_PID.with(|p| *p.borrow_mut() = Some(excluded_pid));
    INPUT_INCLUDED_PID.with(|p| *p.borrow_mut() = Some(included_pid));
    INPUT_FLUSH_REQUESTS.with(|q| *q.borrow_mut() = Some(flush_requests));
    INPUT_CLOSING.with(|c| c.set(false));
    INPUT_TIMINGS.with(|t| *t.borrow_mut() = Some(timings));
    INPUT_CONTEXTS.with(|c| *c.borrow_mut() = contexts);

    // Start the click pre-capture's describers (DCP-1). Without them a click
    // is dispatched with no element and its worker describes it (DCP-13).
    let pre_capture = start_click_pre_capture();
    INPUT_PRE_CAPTURE
        .with(|p| *p.borrow_mut() = SessionPreCapture::started(pre_capture, Instant::now()));

    // Initialize foreground PID with the current foreground window.
    let fg_hwnd = unsafe { GetForegroundWindow() };
    if !fg_hwnd.0.is_null() {
        let mut fg_pid: u32 = 0;
        unsafe { GetWindowThreadProcessId(fg_hwnd, Some(&mut fg_pid)) };
        INPUT_FOREGROUND_PID.with(|p| p.set(fg_pid));
    }
    INPUT_FRONT_ROOT.with(|w| w.set(input_root_of(fg_hwnd.0 as i64)));

    // --- Register event hooks ---
    let mut win_hooks: Vec<HWINEVENTHOOK> = Vec::new();
    let mut ll_hooks: Vec<HHOOK> = Vec::new();

    let hook_result = (|| -> Result<(), CaptureError> {
        // WinEvent hooks for window lifecycle and accessibility events.
        for (event_min, event_max) in [
            (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
            (EVENT_OBJECT_CREATE, EVENT_OBJECT_SHOW),
            (EVENT_OBJECT_FOCUS, EVENT_OBJECT_FOCUS),
            (EVENT_OBJECT_VALUECHANGE, EVENT_OBJECT_VALUECHANGE),
            (EVENT_OBJECT_SELECTION, EVENT_OBJECT_SELECTION),
        ] {
            let hook = unsafe {
                SetWinEventHook(
                    event_min as u32,
                    event_max as u32,
                    None,
                    Some(input_win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT as u32,
                )
            };
            if hook.0.is_null() {
                return Err(CaptureError::HookFailed(format!(
                    "SetWinEventHook failed for events {event_min}–{event_max}"
                )));
            }
            win_hooks.push(hook);
        }

        // Low-level mouse hook.
        let mouse_hook =
            unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(input_mouse_ll_proc), None, 0) };
        if mouse_hook.0.is_null() {
            let e = Error::from_thread();
            return Err(CaptureError::HookFailed(format!("WH_MOUSE_LL: {e}")));
        }
        ll_hooks.push(mouse_hook);

        // Low-level keyboard hook.
        let kb_hook =
            unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(input_keyboard_ll_proc), None, 0) };
        if kb_hook.0.is_null() {
            let e = Error::from_thread();
            return Err(CaptureError::HookFailed(format!("WH_KEYBOARD_LL: {e}")));
        }
        ll_hooks.push(kb_hook);
        // A key already held now is a held key at its next key-down, and a
        // left Ctrl or right Alt held now is in the record of whose left
        // Ctrl is down.
        INPUT_CTRL_ALT_KEYS.with(|keys| {
            keys.set(super::held_keys::CtrlAltKeys::seeded(|vk| {
                // SAFETY: as below.
                unsafe { GetAsyncKeyState(vk as i32) < 0 }
            }))
        });
        INPUT_HELD_KEYS.with(|held| {
            *held.borrow_mut() = super::held_keys::HeldKeys::seeded(|vk| {
                // SAFETY: GetAsyncKeyState takes any virtual-key code and
                // reads the keyboard's state; it has no other precondition.
                unsafe { GetAsyncKeyState(vk as i32) < 0 }
            });
        });

        Ok(())
    })();

    if let Err(e) = hook_result {
        for h in &win_hooks {
            unsafe {
                let _ = UnhookWinEvent(*h);
            }
        }
        for h in &ll_hooks {
            unsafe {
                let _ = UnhookWindowsHookEx(*h);
            }
        }
        // Clean up thread-local state.
        INPUT_RAW_SENDER.with(|s| *s.borrow_mut() = None);
        INPUT_SEQUENCE_COUNTER.with(|c| *c.borrow_mut() = None);
        INPUT_ACTIVE.with(|a| *a.borrow_mut() = None);
        INPUT_EXCLUDED_PID.with(|p| *p.borrow_mut() = None);
        INPUT_INCLUDED_PID.with(|p| *p.borrow_mut() = None);
        INPUT_FLUSH_REQUESTS.with(|q| *q.borrow_mut() = None);
        INPUT_PID_CACHE.with(|c| c.borrow_mut().clear());
        end_click_pre_capture();
        INPUT_LAST_INPUT_TIMESTAMP.with(|t| t.set(0));
        INPUT_LAST_INPUT_WINDOW.with(|w| w.set(0));
        INPUT_LAST_KEYBOARD_TIMESTAMP.with(|t| t.set(0));
        let _ = hooks_ready.send(Err(e.clone()));
        return Err(e);
    }

    // Startup handshake: every hook is registered and the pump is about to
    // run — report readiness so start() can return a live session.
    let _ = hooks_ready.send(Ok(()));

    // --- Message pump ---
    unsafe {
        let mut msg = MSG::default();
        while active.load(Ordering::SeqCst) {
            let ret = GetMessageW(&mut msg, None, 0, 0);
            if !ret.as_bool() {
                break; // WM_QUIT or error
            }
            // Commit flush barrier (docent#298): a thread message (no window) —
            // handle it inline rather than dispatching, then continue pumping.
            if msg.hwnd.0.is_null() && msg.message == WM_APP_FLUSH {
                input_forward_flush();
                continue;
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    // --- Cleanup: unhook all hooks ---
    for h in &win_hooks {
        unsafe {
            let _ = UnhookWinEvent(*h);
        }
    }
    for h in &ll_hooks {
        unsafe {
            let _ = UnhookWindowsHookEx(*h);
        }
    }

    // --- Clean up thread-local state ---
    INPUT_RAW_SENDER.with(|s| *s.borrow_mut() = None);
    INPUT_SEQUENCE_COUNTER.with(|c| *c.borrow_mut() = None);
    INPUT_ACTIVE.with(|a| *a.borrow_mut() = None);
    INPUT_EXCLUDED_PID.with(|p| *p.borrow_mut() = None);
    INPUT_INCLUDED_PID.with(|p| *p.borrow_mut() = None);
    INPUT_FLUSH_REQUESTS.with(|q| *q.borrow_mut() = None);
    INPUT_FOREGROUND_PID.with(|p| p.set(0));
    // What this session introduced outlives it for the next capture in the
    // same recording (DCP-20).
    INPUT_CONTEXTS.with(|c| {
        let (recording, kept) = &introductions_kept;
        if let Ok(mut kept) = kept.lock() {
            kept.keep(recording, &c.borrow());
        }
        *c.borrow_mut() = Default::default();
    });
    INPUT_MOUSE_DOWN_POS.with(|p| p.set(None));
    INPUT_LEFT_PRESS.with(|p| p.set(None));
    INPUT_LEFT_PRESS_ELEMENT.with(|e| *e.borrow_mut() = None);
    INPUT_LEFT_PRESS_PLACE.with(|p| *p.borrow_mut() = None);
    INPUT_SELECTIONS_BEHIND_PRESS.with(|held| held.borrow_mut().forget());
    INPUT_WINDOW_OPENS.with(|o| *o.borrow_mut() = Default::default());
    INPUT_OPENS_BEHIND_PRESS.with(|held| held.borrow_mut().clear());
    INPUT_FRONT_ROOT.with(|w| w.set(0));
    INPUT_LAST_INPUT_ROOT.with(|w| w.set(0));
    INPUT_LAST_INPUT_SYSTEM_KEY.with(|k| k.set(false));
    INPUT_PID_CACHE.with(|c| c.borrow_mut().clear());
    end_click_pre_capture();
    INPUT_LAST_INPUT_TIMESTAMP.with(|t| t.set(0));
    INPUT_LAST_INPUT_WINDOW.with(|w| w.set(0));
    INPUT_LAST_KEYBOARD_TIMESTAMP.with(|t| t.set(0));
    INPUT_LAST_KEYBOARD_WINDOW.with(|w| w.set(0));
    INPUT_MARKING_EPOCH.with(|e| e.set(0));
    INPUT_LAST_CLICK_TIMESTAMP.with(|t| t.set(0));

    Ok(())
}

// ---------------------------------------------------------------------------
// Input_Thread helper: dispatch a RawEvent
// ---------------------------------------------------------------------------

/// The focus epoch, in two halves (`RawEvent::focus_epoch`): the low 32 bits
/// count the focus and foreground changes programs reported to the
/// Input_Thread, the high 32 bits the mouse-downs and focus-moving keys the
/// hooks saw (each may move the focus without the program reporting it).
/// Every raw event is stamped with the epoch of its dispatch, and a worker
/// reads the current one when it describes the focused element for a
/// keystroke or value change (`AccessibilityBackend::focus_epoch`). Starts at
/// 1; 0 means "not counted". Process-wide, so the workers read it directly.
static FOCUS_EPOCH: AtomicU64 = AtomicU64::new(1);

/// The key presses the Input_Thread dispatched, numbered per window
/// (`AccessibilityBackend::keys_dispatched`, docent#761). Process-wide, so the
/// workers read it directly.
static KEYS_DISPATCHED: super::worker_pool::KeyNumbers = super::worker_pool::KeyNumbers::new();

/// The capture session's value listener (desktop capture DCP-1, DCP-18), shared
/// by the workers; `None` while no capture runs, or where it could not start,
/// and then every field's value is read.
static VALUE_LISTENER: Mutex<Option<ValueListener<WatchTarget>>> = Mutex::new(None);

/// The value listener, for a call that returns at once.
fn with_value_listener<T>(ask: impl FnOnce(&ValueListener<WatchTarget>) -> T) -> Option<T> {
    let listener = VALUE_LISTENER
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    listener.as_ref().map(ask)
}

/// Start the session's value listener, in place of any left from before.
fn start_value_listener() {
    let started = ValueListener::start("docent-value-listener", UiaRegistrar::build);
    let old = std::mem::replace(
        &mut *VALUE_LISTENER
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner),
        started,
    );
    if let Some(old) = old {
        old.stop();
    }
}

/// Stop the session's value listener; nothing waits on its thread.
fn stop_value_listener() {
    let old = VALUE_LISTENER
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take();
    if let Some(old) = old {
        old.stop();
    }
}

/// The field a watch is on, as the listener's thread finds it.
enum WatchTarget {
    /// A control, by its window handle: the listener finds its element itself.
    Control(i64),
    /// An element a worker described.
    Element(AgileElement),
}

/// A UI Automation element that says it can be used from any thread: it
/// answers the `IAgileObject` query. Only such an element is handed to the
/// listener's thread; a field whose element does not is not watched, and its
/// value is read.
struct AgileElement(IUIAutomationElement);

// SAFETY: built only by `AgileElement::of`, for an element that answered the
// `IAgileObject` query, which COM defines as an object that may be used from
// any thread of the process.
unsafe impl Send for AgileElement {}

impl AgileElement {
    fn of(element: &IUIAutomationElement) -> Option<Self> {
        element.cast::<IAgileObject>().ok()?;
        Some(Self(element.clone()))
    }
}

/// Whether a call's answer is a success, in either form a binding gives it.
trait Succeeded {
    fn succeeded(self) -> bool;
}

impl Succeeded for windows_core::HRESULT {
    fn succeeded(self) -> bool {
        self.is_ok()
    }
}

impl Succeeded for windows_core::Result<()> {
    fn succeeded(self) -> bool {
        self.is_ok()
    }
}

/// The listener's side of UI Automation, on the listener's own thread: its
/// own apartment and client, a cache request that brings each event's
/// password answer with it, and the one registration it holds.
struct UiaRegistrar {
    uia: IUIAutomation,
    cache: IUIAutomationCacheRequest,
    watched: Option<(
        IUIAutomationElement,
        IUIAutomationPropertyChangedEventHandler,
    )>,
    // Dropped last: the interfaces above are released before COM ends.
    _apartment: ComApartment,
}

impl UiaRegistrar {
    /// Built on the listener's thread. `None` where COM, the client or the
    /// cache request could not be had: then nothing is watched.
    fn build() -> Option<Self> {
        unsafe {
            let apartment = CoInitializeEx(None, COINIT_MULTITHREADED as u32)
                .ok()
                .ok()
                .map(|()| ComApartment)?;
            let uia: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL as u32).ok()?;
            let cache = uia.CreateCacheRequest().ok()?;
            if !cache.AddProperty(UIA_IsPasswordPropertyId).succeeded() {
                return None;
            }
            Some(Self {
                uia,
                cache,
                watched: None,
                _apartment: apartment,
            })
        }
    }
}

impl Registrar for UiaRegistrar {
    type Field = WatchTarget;

    fn watch(&mut self, field: WatchTarget, watch: u64, window: i64, slot: &Arc<Slot>) {
        let element = match field {
            WatchTarget::Control(control) => {
                let hwnd = HWND(control as *mut _);
                if control == 0 || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
                    return;
                }
                match unsafe {
                    self.uia
                        .ElementFromHandle(UIA_HWND(control as isize as *mut _))
                } {
                    Ok(element) => element,
                    Err(_) => return,
                }
            }
            WatchTarget::Element(AgileElement(element)) => element,
        };
        let handler: IUIAutomationPropertyChangedEventHandler = OnValueChange {
            watch,
            window,
            slot: Arc::clone(slot),
        }
        .into();
        let properties = [UIA_ValueValuePropertyId];
        let added = unsafe {
            self.uia.AddPropertyChangedEventHandlerNativeArray(
                &element,
                TreeScope_Element,
                &self.cache,
                &handler,
                properties.as_ptr(),
                properties.len() as i32,
            )
        };
        if !added.succeeded() {
            return;
        }
        self.watched = Some((element, handler));
    }

    fn unwatch(&mut self) {
        if let Some((element, handler)) = self.watched.take() {
            let _ = unsafe {
                self.uia
                    .RemovePropertyChangedEventHandler(&element, &handler)
            };
        }
    }
}

/// The handler of one watch's value-change events. It runs on a thread UI
/// Automation picks, with another program's data: it asks nothing of that
/// program, has no path that panics, and writes nothing to a log. It stamps
/// the event with the latest key of the field's window first, then leaves
/// what [`carried_of`] keeps, in the order it states.
#[implement(IUIAutomationPropertyChangedEventHandler)]
struct OnValueChange {
    watch: u64,
    window: i64,
    slot: Arc<Slot>,
}

impl IUIAutomationPropertyChangedEventHandler_Impl for OnValueChange_Impl {
    fn HandlePropertyChangedEvent(
        &self,
        sender: windows_core::Ref<'_, IUIAutomationElement>,
        _property: PROPERTYID,
        new_value: &VARIANT,
    ) -> windows_core::Result<()> {
        let stamp = KEYS_DISPATCHED.latest(self.window);
        let kept = carried_of(
            self.slot.is_current(self.watch),
            || match sender.as_ref() {
                Some(element) => unsafe { cached_password(element) },
                None => PasswordAnswer::NoAnswer,
            },
            || unsafe { carried_text(new_value) },
        );
        if let Some(carried) = kept {
            self.slot.keep(self.watch, stamp, carried);
        }
        Ok(())
    }
}

/// The password answer an event's element brought with it (the cache request
/// asked for it). Only a `VT_BOOL` answer is an answer here: `true` a password
/// field, `false` no password field. A failed read, an empty answer and an
/// answer of any other type are no answer, and the event's value is not
/// taken (DCP-11, DCP-18).
unsafe fn cached_password(element: &IUIAutomationElement) -> PasswordAnswer {
    let answer = element
        .GetCachedPropertyValueEx(UIA_IsPasswordPropertyId, true)
        .ok()
        .and_then(|answer| Variant::from_raw(answer).as_bool());
    match answer {
        Some(true) => PasswordAnswer::Password,
        Some(false) => PasswordAnswer::NoPassword,
        None => PasswordAnswer::NoAnswer,
    }
}

/// The text a value-change event carried, copied out of the event's VARIANT,
/// which stays the event's; `None` for any type but a string.
unsafe fn carried_text(value: &VARIANT) -> Option<String> {
    // A bitwise view that is never cleared: what it views is not ours.
    let view = std::mem::ManuallyDrop::new(Variant::from_raw(std::ptr::read(value)));
    view.as_bstr().map(|text| String::from_utf16_lossy(text))
}

/// Count a focus or foreground change a program reported (the low half of
/// the epoch). One atomic add.
fn focus_epoch_advance() {
    FOCUS_EPOCH.fetch_add(1, Ordering::SeqCst);
}

/// Count something the person did that can move the focus: a mouse-down or a
/// focus-moving key (the high half of the epoch). One atomic add: safe on the
/// hooks.
fn focus_epoch_advance_by_person() {
    FOCUS_EPOCH.fetch_add(
        super::worker_pool::FOCUS_EPOCH_PERSON_STEP,
        Ordering::SeqCst,
    );
}

/// A value change with no keyboard input in its window in the second before
/// it (DCP-7) writes nothing; it is dispatched to mark the field that has the
/// focus (DCP-9, [`super::worker_pool::VALUE_CHANGE_WITH_NO_KEY`]) when it
/// comes from the control that holds the keyboard focus in the window in
/// front, and only the first such change under one focus epoch: the focused
/// field is the same for the rest, and a program that changes a value many
/// times a second (a progress bar, a clock) is described once.
fn input_dispatch_marking_value_change(
    hwnd: HWND,
    window_handle: i64,
    process_id: u32,
    timestamp: u64,
) {
    let foreground = unsafe { GetForegroundWindow() };
    let focused = unsafe { focused_control_of_thread(GetWindowThreadProcessId(foreground, None)) };
    if foreground.0.is_null() || focused != hwnd.0 as i64 {
        return;
    }
    let epoch = FOCUS_EPOCH.load(Ordering::SeqCst);
    if INPUT_MARKING_EPOCH.with(|last| last.replace(epoch)) == epoch {
        return;
    }
    input_dispatch_raw_event(RawEvent {
        event_type: RawEventType::ValueChange,
        sequence_id: 0,
        timestamp,
        screen_x: 0,
        screen_y: 0,
        window_handle,
        process_id,
        key_code: 0,
        modifiers: (false, false, false, false),
        ctrl_alt_read: None,
        scroll_delta: 0.0,
        callback_params: [0, 0, super::worker_pool::VALUE_CHANGE_WITH_NO_KEY, 0],
        key_value: 0,
        keyboard_layout: 0,
        keyboard_thread: 0,
        caps_lock: false,
        pre_captured_element: None,
        focus_epoch: 0,
        held: Vec::new(),
        window_title: None,
        window_at_input: None,
        file_dialog_at_input: None,
    });
}

/// Dispatch a `RawEvent` to the bridge thread, after the foreground event
/// that introduces its window's context where the session has not introduced
/// it (DCP-20, `ContextIntroductions`). Called from hook callbacks on the
/// Input_Thread.
///
/// The event's window is read here, when the input came ([`WindowAtInput`]),
/// unless its caller read it already (a drag start, at its press); the
/// context introduced is that reading's top-level window, the one the action
/// is then written in.
fn input_dispatch_raw_event(mut event: RawEvent) {
    if event.window_at_input.is_none() && event.window_handle != 0 {
        event.window_at_input = Some(input_window_at(event.window_handle));
    }
    let root = event
        .window_at_input
        .as_ref()
        .map_or(0, |window| window.root);
    let foreground_root = input_root_of(unsafe { GetForegroundWindow() }.0 as i64);
    INPUT_CONTEXTS.with(|c| {
        super::worker_pool::dispatch_introducing(
            &mut c.borrow_mut(),
            event,
            root,
            foreground_root,
            |action| {
                let mut process_id: u32 = 0;
                unsafe { GetWindowThreadProcessId(HWND(root as *mut _), Some(&mut process_id)) };
                let mut switch = super::worker_pool::switch_before_event(
                    action,
                    root,
                    foreground_root,
                    process_id,
                    input_window_title(HWND(root as *mut _)),
                );
                // The switch is into the action's own top-level window, as
                // the action read it.
                switch.window_at_input = action.window_at_input.clone();
                switch
            },
            input_send_raw_event,
        )
    });
}

/// Dispatches the open (`context_open`) of `hwnd` where it is a window
/// created under an input that is shown now, for the first time
/// (`WindowOpens::shown`, DCP-7). An open that comes while the left button is
/// down waits for the release ([`input_release_held_opens`]).
unsafe fn input_open_shown_window(hwnd: HWND, timestamp: u64) {
    let window_handle = hwnd.0 as i64;
    let mut process_id: u32 = 0;
    let read = || {
        GetWindowThreadProcessId(hwnd, Some(&mut process_id));
        super::worker_pool::OpenedWindow {
            process_id,
            titled: input_window_title(hwnd).is_some(),
            owned: !GetWindow(hwnd, GW_OWNER as u32).0.is_null(),
        }
    };
    if !INPUT_WINDOW_OPENS.with(|o| o.borrow_mut().shown(window_handle, timestamp, read)) {
        return;
    }
    if !IsWindowVisible(hwnd).as_bool() {
        // Shown and gone again already: nothing opened for the person.
        INPUT_WINDOW_OPENS.with(|o| o.borrow_mut().destroyed(window_handle));
        return;
    }
    // The activation that follows at once is this open's own.
    INPUT_CONTEXTS.with(|c| c.borrow_mut().note_open(window_handle, timestamp));
    let open = RawEvent {
        event_type: RawEventType::WindowCreate,
        sequence_id: 0,
        timestamp,
        screen_x: 0,
        screen_y: 0,
        window_handle,
        process_id,
        key_code: 0,
        modifiers: (false, false, false, false),
        ctrl_alt_read: None,
        scroll_delta: 0.0,
        callback_params: [i64::from(OBJID_WINDOW), i64::from(CHILDID_SELF), 0, 0],
        key_value: 0,
        keyboard_layout: 0,
        keyboard_thread: 0,
        caps_lock: false,
        pre_captured_element: None,
        focus_epoch: 0,
        held: Vec::new(),
        window_title: None,
        window_at_input: None,
        file_dialog_at_input: None,
    };
    if INPUT_MOUSE_DOWN_POS.with(|p| p.get().is_some()) {
        INPUT_WINDOW_OPENS.with(|o| o.borrow_mut().hold(window_handle));
        INPUT_OPENS_BEHIND_PRESS.with(|held| held.borrow_mut().push(open));
    } else {
        input_dispatch_raw_event(open);
    }
}

/// Dispatches the close (`context_close`) of `hwnd`, a window whose open was
/// written and that is destroyed now, where DCP-7's destroy row holds
/// (`OpenedWindow::close_is_written`).
unsafe fn input_close_opened_window(hwnd: HWND, opened: super::worker_pool::OpenedWindow) {
    let timestamp = current_timestamp_ms();
    let titled_now = IsWindow(Some(hwnd))
        .as_bool()
        .then(|| input_window_title(hwnd).is_some());
    let at_destroy = super::worker_pool::AtDestroy {
        titled_now,
        in_front: GetForegroundWindow() == hwnd,
        correlated: input_correlated(timestamp, timing::WINDOW_LIFECYCLE_CORRELATION_MS),
        // By the process read at the open: a destroyed window gives none.
        in_scope: input_keeps_closing_window(opened.process_id, hwnd),
    };
    if !opened.close_is_written(at_destroy) {
        return;
    }
    input_dispatch_raw_event(RawEvent {
        event_type: RawEventType::WindowDestroy,
        sequence_id: 0,
        timestamp,
        screen_x: 0,
        screen_y: 0,
        window_handle: hwnd.0 as i64,
        process_id: opened.process_id,
        key_code: 0,
        modifiers: (false, false, false, false),
        ctrl_alt_read: None,
        scroll_delta: 0.0,
        callback_params: [i64::from(OBJID_WINDOW), i64::from(CHILDID_SELF), 0, 0],
        key_value: 0,
        keyboard_layout: 0,
        keyboard_thread: 0,
        caps_lock: false,
        pre_captured_element: None,
        focus_epoch: 0,
        held: Vec::new(),
        window_title: None,
        window_at_input: None,
        file_dialog_at_input: None,
    });
}

/// Dispatches the opens held while the left button was down, at the
/// release's time: they follow the click or drag the release dispatched.
fn input_release_held_opens(timestamp: u64) {
    INPUT_WINDOW_OPENS.with(|o| o.borrow_mut().release_held());
    let held = INPUT_OPENS_BEHIND_PRESS.with(|held| std::mem::take(&mut *held.borrow_mut()));
    for mut open in held {
        open.timestamp = timestamp;
        input_dispatch_raw_event(open);
    }
}

/// The title of `hwnd` as the system holds it, read on the Input_Thread with
/// a foreground event, while the window is there (docent#801). It sends the
/// window no message, so a window whose thread does not answer cannot hold
/// the hooks. Read into the buffer [`get_window_title`] uses
/// ([`TEXT_READ_UNITS`]);
/// `None` when the window has no title or is gone.
fn input_window_title(hwnd: HWND) -> Option<String> {
    let mut buf = [0u16; TEXT_READ_UNITS];
    let len = unsafe { InternalGetWindowText(hwnd, PWSTR(buf.as_mut_ptr()), buf.len() as i32) };
    (len > 0).then(|| String::from_utf16_lossy(&buf[..len as usize]))
}

/// The top-level (`GA_ROOT`) window of `window_handle`: the handle itself
/// when it has none, `0` for no window.
fn input_root_of(window_handle: i64) -> i64 {
    if window_handle == 0 {
        return 0;
    }
    let root = unsafe { GetAncestor(HWND(window_handle as *mut _), GA_ROOT as u32) };
    if root.0.is_null() {
        window_handle
    } else {
        root.0 as i64
    }
}

/// The parent of `window_handle` (`GetAncestor(GA_PARENT)`, which names no
/// owner; a top-level window's is the desktop window), `0` for none. Sends the
/// window no message, so it is safe on the hooks.
fn input_parent_of(window_handle: i64) -> i64 {
    /// `GA_PARENT`.
    const PARENT: u32 = 1;
    if window_handle == 0 {
        return 0;
    }
    let parent = unsafe { GetAncestor(HWND(window_handle as *mut _), PARENT) };
    if parent.0.is_null() {
        0
    } else {
        parent.0 as i64
    }
}

/// Assign a sequence ID and send a `RawEvent` to the bridge thread.
fn input_send_raw_event(mut event: RawEvent) {
    // A stop has begun: what happens from here on is not recorded.
    if INPUT_CLOSING.with(|c| c.get()) {
        return;
    }
    event.focus_epoch = FOCUS_EPOCH.load(Ordering::SeqCst);
    // Assign monotonic sequence ID.
    let seq_id = INPUT_SEQUENCE_COUNTER.with(|c| {
        c.borrow()
            .as_ref()
            .map(|counter| counter.fetch_add(1, Ordering::SeqCst) + 1)
            .unwrap_or(0)
    });
    event.sequence_id = seq_id;
    // The keys that are down at this event, for the actions that state them.
    INPUT_HELD_KEYS.with(|held| held.borrow_mut().stamp(&mut event));

    // Send to bridge thread.
    INPUT_RAW_SENDER.with(|s| {
        if let Some(sender) = s.borrow().as_ref() {
            let _ = sender.send(BridgeMessage::Event(Box::new(event)));
        }
    });
}

/// What the Input_Thread does with a window event the scope filters drop:
/// nothing is written for it, and a dropped window that comes to the front
/// (`EVENT_SYSTEM_FOREGROUND`) has taken the keyboard from the field typed
/// into, so the pool is told the typing has ended. Without this the field's
/// `type` waited for the next key or click in a recorded window, and text
/// typed last in a step was not in the step when the person went to the
/// recorder's panel to complete it (docent#768).
///
/// A pointer press on a dropped window is no such end by itself: a window
/// that takes no focus (an on-screen keyboard, the emoji panel) leaves the
/// person typing in the field. Any other window event of a dropped window
/// tells the pool nothing.
fn input_dropped_window_event(event: u32) {
    if event != EVENT_SYSTEM_FOREGROUND as u32 {
        return;
    }
    INPUT_RAW_SENDER.with(|s| {
        if let Some(sender) = s.borrow().as_ref() {
            let _ = sender.send(BridgeMessage::TypingEnded);
        }
    });
}

/// Tell the pool of a focus change a program reported in a recorded window of
/// the foreground program ([`BridgeMessage::FocusReported`]), so the element
/// the report names is described now, apart from the keys (DCP-16). Nothing
/// is asked of the window here.
///
/// Called on the WinEvent callback: one send, like an event's own.
fn input_send_focus_report(window: i64, object: i64, child: i64, epoch: u64) {
    INPUT_RAW_SENDER.with(|s| {
        if let Some(sender) = s.borrow().as_ref() {
            let _ = sender.send(BridgeMessage::FocusReported {
                window,
                object,
                child,
                epoch,
            });
        }
    });
}

/// Tell the pool of a key that went down in a window the recording keeps
/// nothing of ([`BridgeMessage::UnrecordedKey`]). The key can be a dead key,
/// or take a waiting accent away, like any other: the typing worker takes
/// the key into the accents that wait, with the thread of the window it went
/// to, so the next key recorded is named right or as not known. Nothing is written or logged for the key, and the worker
/// keeps nothing of it but what waits afterwards.
///
/// Called on the keyboard hook: one send, like a key's own.
fn input_send_unrecorded_key(
    layout: i64,
    thread: u32,
    key_code: u32,
    held: super::key_value::Held,
    system_may_take: bool,
) {
    let system_may_take = if system_may_take {
        super::worker_pool::SYSTEM_MAY_TAKE
    } else {
        0
    };
    INPUT_RAW_SENDER.with(|s| {
        if let Some(sender) = s.borrow().as_ref() {
            let _ = sender.send(BridgeMessage::UnrecordedKey {
                layout,
                thread,
                key_code,
                held: held.index() as u8 | system_may_take,
            });
        }
    });
}

/// Forward a pending commit-barrier request (docent#298) onto the Input_Thread's
/// own bridge sender. Called from the message pump on `WM_APP_FLUSH`, so the
/// resulting [`BridgeMessage::Flush`] is FIFO-ordered behind every raw event the
/// input thread has already dispatched for the step being committed.
fn input_forward_flush() {
    let request =
        INPUT_FLUSH_REQUESTS.with(|q| q.borrow().as_ref().and_then(|q| q.lock().ok()?.pop_front()));
    if let Some(FlushRequest {
        barrier_id,
        done,
        closing,
    }) = request
    {
        INPUT_RAW_SENDER.with(|s| {
            if let Some(sender) = s.borrow().as_ref() {
                let _ = sender.send(BridgeMessage::Flush { barrier_id, done });
            }
        });
        if closing {
            INPUT_CLOSING.with(|c| c.set(true));
        }
    }
}

/// What the mouse hook asks a pre-capture describer (DCP-1).
enum ClickAsk {
    /// The element at a screen point, asked at a press, and until when its
    /// description may make the reads the hook's budget can spare.
    ElementAt(i32, i32, timing::ExtraReads),
    /// The file dialog the window is in, asked at the release of the
    /// dialog's Save or Open button, which can close it (DCP-6).
    FileDialog(i64),
}

/// A describer's answer to a [`ClickAsk`] of the same kind.
enum ClickAnswer {
    Element(Box<super::ElementDescription>),
    /// `(dialog type, file path)`, as
    /// [`AccessibilityBackend::read_file_dialog_path`] answers.
    FileDialog(String, String),
}

/// The click pre-capture: an ask in, its answer out (`None` when nothing
/// could be described or read).
type ClickPreCapture = PreCapture<ClickAsk, Option<ClickAnswer>>;

/// A pre-capture describer's accessibility client, in its own multithreaded
/// apartment (the profile the worker's `init` describes: a client thread
/// that owns no window and pumps no messages). Fields drop in order: the
/// client before the apartment is left.
struct PreCaptureClient {
    uia: Option<IUIAutomation>,
    _apartment: Option<ComApartment>,
}

/// Leaves the COM apartment its thread entered, when dropped.
struct ComApartment;

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

/// How long start waits for the first pre-capture describer to build its
/// accessibility client before going on without waiting further.
const PRE_CAPTURE_READY_TIMEOUT: Duration = Duration::from_secs(10);

/// Read the user's low-level hook timeout setting
/// (`HKCU\Control Panel\Desktop\LowLevelHooksTimeout`), a `REG_DWORD` or a
/// `REG_SZ`; [`timing::HookTimeoutSetting::Absent`] when it is neither or
/// cannot be read.
fn read_hook_timeout_setting() -> timing::HookTimeoutSetting {
    let key = windows_core::w!("Control Panel\\Desktop");
    let value = windows_core::w!("LowLevelHooksTimeout");
    let mut number: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key,
            value,
            RRF_RT_REG_DWORD as u32,
            None,
            Some((&mut number as *mut u32).cast()),
            Some(&mut size),
        )
    };
    if status.0 == 0 {
        return timing::HookTimeoutSetting::Number(number);
    }
    let mut text = [0u16; 64];
    let mut size = std::mem::size_of_val(&text) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key,
            value,
            RRF_RT_REG_SZ as u32,
            None,
            Some(text.as_mut_ptr().cast()),
            Some(&mut size),
        )
    };
    if status.0 == 0 {
        let len = text.iter().position(|&c| c == 0).unwrap_or(text.len());
        return timing::HookTimeoutSetting::Text(String::from_utf16_lossy(&text[..len]));
    }
    timing::HookTimeoutSetting::Absent
}

/// Start the click pre-capture's describers (DCP-1) with the session's
/// budget. An error when no describer can be started (the process's
/// describers at the cap).
fn spawn_click_pre_capture() -> std::io::Result<ClickPreCapture> {
    warm_known_folders();
    PreCapture::spawn(
        "docent-pre-capture",
        INPUT_PRE_CAPTURE_BUDGET.with(|b| b.get()),
        &PROCESS_DESCRIBERS,
        || unsafe {
            let apartment = CoInitializeEx(None, COINIT_MULTITHREADED as u32)
                .ok()
                .ok()
                .map(|()| ComApartment);
            let uia = apartment.as_ref().and_then(|_| searching_client().ok());
            Built {
                client_built: uia.is_some(),
                state: PreCaptureClient {
                    uia,
                    _apartment: apartment,
                },
            }
        },
        |client: &PreCaptureClient, ask: ClickAsk| unsafe {
            let uia = client.uia.as_ref()?;
            match ask {
                ClickAsk::ElementAt(x, y, reads) => {
                    let element = uia.ElementFromPoint(POINT { x, y }).ok()?;
                    // Unmeasured by design: the hook waits on this call, so
                    // the FindAll-based match measurement is off-limits here.
                    // Locator entries carry values only; the pair ships
                    // absent (= not measured).
                    uia_element_to_description_unmeasured(uia, &element, reads)
                        .map(|element| ClickAnswer::Element(Box::new(element)))
                }
                ClickAsk::FileDialog(window_handle) => {
                    file_dialog_path(uia, window_handle, DialogRead::Win32Only)
                        .map(|(kind, path)| ClickAnswer::FileDialog(kind, path))
                }
            }
        },
    )
}

/// Set the session's pre-capture budget and the time limit of the keyboard
/// hook's questions to an input-method window from the system's low-level
/// hook timeout, start the click pre-capture's describers (DCP-1), and wait, for
/// at most `PRE_CAPTURE_READY_TIMEOUT`, for the first to build its
/// accessibility client, so the first click is pre-captured. `None`, logged,
/// when no describer can be started (a later click tries again); a warning
/// when the wait runs out or the client was not built (the clicks the
/// pre-capture cannot describe are described by their workers, DCP-13).
fn start_click_pre_capture() -> Option<ClickPreCapture> {
    let hook_timeout_ms = timing::hook_timeout_ms(&read_hook_timeout_setting());
    let budget_ms = timing::pre_capture_budget_ms(hook_timeout_ms);
    let question_limit_ms = timing::input_method_read_timeout_ms(hook_timeout_ms);
    hook_diagnostics::session_bounds(hook_timeout_ms, budget_ms, question_limit_ms);
    INPUT_PRE_CAPTURE_BUDGET.with(|b| b.set(Duration::from_millis(budget_ms)));
    INPUT_METHOD_QUESTION_LIMIT_MS.with(|t| t.set(question_limit_ms as u32));
    match spawn_click_pre_capture() {
        Ok(pre_capture) => {
            match pre_capture.wait_ready(PRE_CAPTURE_READY_TIMEOUT) {
                Readiness::Built => {}
                Readiness::ClientNotBuilt => eprintln!(
                    "[WindowsCapture] Warning: the click pre-capture's accessibility client \
                     could not be built; clicks are described by the workers"
                ),
                Readiness::NotReady => eprintln!(
                    "[WindowsCapture] Warning: the click pre-capture was not ready within \
                     {PRE_CAPTURE_READY_TIMEOUT:?}; clicks before it is are described by \
                     the workers"
                ),
            }
            Some(pre_capture)
        }
        Err(e) => {
            eprintln!(
                "[WindowsCapture] Warning: the click pre-capture did not start ({e}); \
                 clicks are described by the workers until a later click starts it"
            );
            None
        }
    }
}

/// End the click pre-capture as the input thread ends: store its outcome
/// counts for the stop report, then drop it. Its describers are never
/// joined; each ends once its last call returns.
fn end_click_pre_capture() {
    if let Some(pre_capture) = INPUT_PRE_CAPTURE.with(|p| p.borrow_mut().take()) {
        hook_diagnostics::pre_capture_outcomes(pre_capture.counts());
    }
}

/// Pre-capture the element at the given screen coordinates, in the process
/// `pid` (DCP-1): ask a pre-capture describer and wait for at most the
/// budget. `None` when the answer did not come in time, when that process
/// still holds a describer, when no describer is free, or when nothing could
/// be described; the click is dispatched either way, and its worker describes
/// it when this gave no element. Called at left, right and middle
/// button-down, so an answer describes the element pressed while the target
/// window is still alive. The wait dispatches no message, so no
/// hook call runs inside it.
fn input_pre_capture_element(pid: u32, x: i32, y: i32) -> Option<super::ElementDescription> {
    INPUT_PRE_CAPTURE.with(|p| {
        let mut session = p.borrow_mut();
        // A session whose pre-capture could not be started tries again here,
        // without waiting for the new describer: this ask waits for it within
        // the budget.
        let asked_at = Instant::now();
        let pre = session.for_click(asked_at, || spawn_click_pre_capture().ok());
        let reads = timing::ExtraReads::for_pre_capture(
            asked_at,
            INPUT_PRE_CAPTURE_BUDGET.with(|b| b.get()),
        );
        match pre_capture_click(pre, u64::from(pid), ClickAsk::ElementAt(x, y, reads)) {
            Some(ClickAnswer::Element(element)) => Some(*element),
            _ => None,
        }
    })
}

/// The file dialog `window_handle` is in, read by a pre-capture describer
/// for the process `pid` while the mouse hook holds the release of the
/// dialog's Save or Open button (DCP-1, DCP-6): the dialog gets the release
/// only once the hook returns, so it is still open. Waits for at most the
/// budget. `None` when the window is in no file dialog, when no answer came
/// in time, or when no pre-capture runs; the click's worker then reads the
/// dialog itself.
fn input_read_file_dialog(pid: u32, window_handle: i64) -> Option<(String, String)> {
    INPUT_PRE_CAPTURE.with(|p| {
        let mut session = p.borrow_mut();
        let pre = session.for_click(Instant::now(), || spawn_click_pre_capture().ok())?;
        match pre.ask(u64::from(pid), ClickAsk::FileDialog(window_handle)) {
            Some(Some(ClickAnswer::FileDialog(kind, path))) => Some((kind, path)),
            _ => None,
        }
    })
}

/// Check if the Input_Thread is active.
fn input_is_active() -> bool {
    INPUT_ACTIVE.with(|a| {
        a.borrow()
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
    })
}

/// Read the current excluded PID from the Input_Thread's shared atomic.
fn input_get_excluded_pid() -> Option<u32> {
    INPUT_EXCLUDED_PID.with(|p| {
        p.borrow().as_ref().and_then(|arc| {
            let val = arc.load(Ordering::SeqCst);
            if val == 0 {
                None
            } else {
                Some(val)
            }
        })
    })
}

/// Read the current included PID (target app) from the Input_Thread's shared atomic.
/// Returns None if no target is set (capture all).
fn input_get_included_pid() -> Option<u32> {
    INPUT_INCLUDED_PID.with(|p| {
        p.borrow().as_ref().and_then(|arc| {
            let val = arc.load(Ordering::SeqCst);
            if val == 0 {
                None
            } else {
                Some(val)
            }
        })
    })
}

/// The scope filters' decision (desktop capture principles, DCP-5) as pure
/// logic: which filter decides an event, in what order, and the per-process
/// verdict the self-capture grounds are judged under.
///
/// Returns `true` if the event should be **kept**. The decision opens by
/// delegating to the platform-agnostic base rule
/// ([`should_keep_event`](super::scroll::should_keep_event)), which carries the
/// resolvable-window skip and the excluded process's own events, so neither is
/// restated here. Everything else the decision reaches outside itself is
/// injected, which is what makes it exercisable without a live capture session:
/// `cached_verdict` / `record_verdict` read and write the per-process verdict
/// cache; `tree_and_name_keep` re-applies that base rule and layers Docent's
/// process tree and the executable-name recognition on top
/// ([`windows_should_keep_event`]); and `owned_by_excluded` answers whether
/// this event's window is owned by an excluded process's window
/// ([`is_owned_by_excluded`], the system dialogs Docent itself opens). No
/// injected lookup runs once an earlier filter has decided the event, and the
/// verdict cache is touched only through the two accessors — a thread-local
/// `RefCell` store therefore stays borrowed only across each accessor call,
/// never across a Windows lookup.
///
/// Two properties the ordering carries, both doctrine:
///
/// - the excluded process's own events are dropped by the base rule above the
///   target filter, so selecting that process as the target still excludes it.
///   The other self-capture grounds sit below the target filter instead, which
///   is what spares an out-of-target process their lookups entirely;
/// - the self-capture verdict is **per-process**: the first event from a
///   process to reach those grounds pays for the lookups that verdict needs
///   (the owner walk is spared when the tree and name grounds already exclude
///   the process), the answer is recorded under its PID, and every later event
///   from that process — from any of its windows — reads the recorded verdict.
///
/// Extracted as pure logic the runtime path consumes (the discipline the
/// contributing guide states for JavaScript, applied here) so those semantics
/// are unit-testable without standing up the Win32 hook machinery.
fn scope_filter_decision(
    event_pid: u32,
    included_pid: Option<u32>,
    excluded_pid: Option<u32>,
    cached_verdict: impl FnOnce(u32) -> Option<bool>,
    record_verdict: impl FnOnce(u32, bool),
    tree_and_name_keep: impl FnOnce(u32, Option<u32>) -> bool,
    owned_by_excluded: impl FnOnce(u32) -> bool,
) -> bool {
    // The base rule, shared with every platform: an event whose window can no
    // longer be resolved, and the excluded process's own events, are dropped —
    // the latter before the target filter is consulted at all, which is what
    // makes the exclusion outrank a target naming that same process.
    if !super::scroll::should_keep_event(event_pid, excluded_pid) {
        return false;
    }

    // Target application: with a target set, only its process is captured.
    if let Some(incl) = included_pid {
        if event_pid != incl {
            return false;
        }
    }

    // The remaining self-capture grounds apply only while the exclusion is on.
    let Some(excl) = excluded_pid else {
        return true;
    };

    // Per-process, first-event-wins: every window of a process shares whichever
    // verdict its first event produced.
    if let Some(cached) = cached_verdict(event_pid) {
        return cached;
    }
    let keep = if tree_and_name_keep(event_pid, excluded_pid) {
        !owned_by_excluded(excl)
    } else {
        false
    };
    record_verdict(event_pid, keep);
    keep
}

/// The scope filters' decision (DCP-5) on the process that provides an
/// element a worker described for an event, where that is not the event's
/// own process (DCP-14): [`scope_filter_decision`] itself, so an element's
/// process is judged as an event's is, with the element's top-level window
/// as the window of the owned-window ground (`owned_by_excluded`). Judged
/// anew each time: no per-process verdict is read or recorded, so the
/// verdict the Input_Thread keeps for the process's own events neither
/// decides this nor is changed by it.
fn described_element_scope_decision(
    process_id: u32,
    included_pid: Option<u32>,
    excluded_pid: Option<u32>,
    tree_and_name_keep: impl FnOnce(u32, Option<u32>) -> bool,
    owned_by_excluded: impl FnOnce(u32) -> bool,
) -> bool {
    scope_filter_decision(
        process_id,
        included_pid,
        excluded_pid,
        |_| None,
        |_, _| {},
        tree_and_name_keep,
        owned_by_excluded,
    )
}

/// Apply the scope filters to an event on the Input_Thread: reads the target
/// application from the thread's shared atomic, backs the per-process verdict
/// cache with its thread-local map, and supplies the real Windows lookups to
/// [`scope_filter_decision`]. The cache spares repeated
/// `CreateToolhelp32Snapshot` walks for a process already judged, and is
/// cleared with the rest of the thread's state when capture stops. Each
/// accessor borrows the map for its own call only, so no borrow is held across
/// a Windows lookup.
fn input_should_keep_event_cached(event_pid: u32, excluded_pid: Option<u32>, hwnd: HWND) -> bool {
    scope_filter_decision(
        event_pid,
        input_get_included_pid(),
        excluded_pid,
        |pid| INPUT_PID_CACHE.with(|cache| cache.borrow().get(&pid).copied()),
        |pid, keep| {
            INPUT_PID_CACHE.with(|cache| cache.borrow_mut().insert(pid, keep));
        },
        windows_should_keep_event,
        |excl| unsafe { is_owned_by_excluded(hwnd, excl) },
    )
}

/// The scope filters' verdict on a window that is closing, by the process
/// read at its open. It records no verdict for the process: the window can
/// be gone, and a verdict is recorded only from a window that was read.
fn input_keeps_closing_window(process_id: u32, hwnd: HWND) -> bool {
    scope_filter_decision(
        process_id,
        input_get_included_pid(),
        input_get_excluded_pid(),
        |pid| INPUT_PID_CACHE.with(|cache| cache.borrow().get(&pid).copied()),
        |_, _| {},
        windows_should_keep_event,
        |excl| unsafe { is_owned_by_excluded(hwnd, excl) },
    )
}

// ---------------------------------------------------------------------------
// Input_Thread WinEvent callback
// ---------------------------------------------------------------------------

/// WinEvent callback for the Input_Thread: times each call
/// (`hook_diagnostics`; the mouse hook's calls wait behind it) around
/// [`input_win_event_handle`].
unsafe extern "system" fn input_win_event_proc(
    hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    id_object: i32,
    id_child: i32,
    id_event_thread: u32,
    dwms_event_time: u32,
) {
    let started = Instant::now();
    note_window_change(event, hwnd, id_object, id_child);
    input_win_event_handle(
        hook,
        event,
        hwnd,
        id_object,
        id_child,
        id_event_thread,
        dwms_event_time,
    );
    hook_diagnostics::win_event_returned(started.elapsed());
}

/// The changes seen in each top-level window, which drop the searches the
/// workers kept of it ([`WindowChanges`]).
static WINDOW_CHANGES: std::sync::LazyLock<std::sync::Mutex<WindowChanges>> =
    std::sync::LazyLock::new(Default::default);

/// Note a WinEvent in the window it came from, before any filter: a focus
/// change, an element shown or created, or a value change drops a search kept
/// of that window. A value change names its element's window as the element
/// only where the element is the window itself (`CHILDID_SELF`). The caret and
/// the cursor, which typing moves at every key, are no change.
unsafe fn note_window_change(event: u32, hwnd: HWND, id_object: i32, id_child: i32) {
    if hwnd.0.is_null() {
        return;
    }
    let value = event == EVENT_OBJECT_VALUECHANGE as u32;
    let other = (event == EVENT_OBJECT_FOCUS as u32
        || event == EVENT_OBJECT_CREATE as u32
        || event == EVENT_OBJECT_SHOW as u32)
        && object_changes_window(id_object);
    if !value && !other {
        return;
    }
    let root = GetAncestor(hwnd, GA_ROOT as u32).0 as i64;
    if root == 0 {
        return;
    }
    let Ok(mut changes) = WINDOW_CHANGES.lock() else {
        return;
    };
    if value {
        let of = if id_child == CHILDID_SELF {
            hwnd.0 as i64
        } else {
            0
        };
        changes.value_changed(root, of);
    } else {
        changes.changed(root);
    }
}

/// What the WinEvent callback does with one event. Captures raw event data
/// and dispatches `RawEvent`s. Performs zero accessibility queries.
unsafe fn input_win_event_handle(
    _hook: HWINEVENTHOOK,
    event: u32,
    hwnd: HWND,
    id_object: i32,
    id_child: i32,
    _id_event_thread: u32,
    _dwms_event_time: u32,
) {
    if !input_is_active() {
        return;
    }
    // Of the showings only a window's own is read (the open of a window
    // created under an input, below); a part's, a caret's or the pointer's
    // is none of the events this callback acts on.
    if event == EVENT_OBJECT_SHOW as u32 && (id_object != OBJID_WINDOW || id_child != CHILDID_SELF)
    {
        return;
    }

    // A window's destroy is read against the opens before anything is asked
    // of the window: it can be gone already, and Windows has put another
    // window in front by then. The close of a window whose open was written
    // is judged from what was read at that open, the scope filters by that
    // process among it (DCP-5, DCP-14).
    if event == EVENT_OBJECT_DESTROY as u32 {
        if id_object == OBJID_WINDOW && id_child == CHILDID_SELF {
            let window_handle = hwnd.0 as i64;
            // A control a composition was pending on is gone: no window given
            // its handle later inherits the composition (DCP-9).
            INPUT_PENDING_COMPOSITION.with(|p| p.borrow_mut().window_gone(window_handle));
            let (open_held, opened) = INPUT_WINDOW_OPENS.with(|o| {
                let mut opens = o.borrow_mut();
                (
                    opens.take_held(window_handle),
                    opens.destroyed(window_handle),
                )
            });
            if open_held {
                // Opened and destroyed within one press: neither is written.
                INPUT_OPENS_BEHIND_PRESS.with(|held| {
                    held.borrow_mut()
                        .retain(|open| open.window_handle != window_handle);
                });
            } else if let Some(opened) = opened {
                input_close_opened_window(hwnd, opened);
            }
        }
        return;
    }

    // Count every focus and foreground change, before any filter below: a
    // change into an excluded or background window still means the focused
    // element is no longer the one earlier keystrokes went to.
    if event == EVENT_OBJECT_FOCUS as u32 || event == EVENT_SYSTEM_FOREGROUND as u32 {
        focus_epoch_advance();
    }
    // The epoch right behind this report: a key stamped with it was pressed
    // with no focus change counted between the report and the press. Every
    // advance is made on this thread, so none can fall between the two lines.
    let epoch_at_report = FOCUS_EPOCH.load(Ordering::SeqCst);
    // Beside the count: a focus change that names a part of a window is
    // noted for that window, so a keystroke into the window tells a worker
    // that what the window holds may have changed.
    if event == EVENT_OBJECT_FOCUS as u32
        && super::worker_pool::focus_names_a_part(i64::from(id_object), i64::from(id_child))
    {
        INPUT_PART_FOCUS.with(|note| note.borrow_mut().add(hwnd.0 as i64));
    }

    let mut process_id: u32 = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut process_id));
    let excluded = input_get_excluded_pid();

    // PID exclusion check (cached — covers both PID tree and ownership).
    if !input_should_keep_event_cached(process_id, excluded, hwnd) {
        input_dropped_window_event(event);
        return;
    }

    // Foreground PID tracking and filtering.
    if event == EVENT_SYSTEM_FOREGROUND as u32 {
        INPUT_FOREGROUND_PID.with(|p| p.set(process_id));
    } else {
        let fg_pid = INPUT_FOREGROUND_PID.with(|p| p.get());
        // The commit of a composition pending on a control comes once the
        // person has clicked into another program, which is in front by
        // then: it is the composing program's all the same (DCP-9).
        let commits_composition = event == EVENT_OBJECT_VALUECHANGE as u32
            && id_object == OBJID_CLIENT
            && id_child == CHILDID_SELF
            && INPUT_PENDING_COMPOSITION.with(|p| p.borrow().is_pending_on(hwnd.0 as i64));
        if fg_pid != 0 && process_id != fg_pid && !commits_composition {
            return;
        }
    }

    let timestamp = current_timestamp_ms();
    let window_handle = hwnd.0 as i64;

    // A focus change in a recorded window of the foreground program: the
    // element the report names is described now, by a worker (DCP-16).
    if event == EVENT_OBJECT_FOCUS as u32 {
        input_send_focus_report(
            window_handle,
            i64::from(id_object),
            i64::from(id_child),
            epoch_at_report,
        );
    }

    match event {
        x if x == EVENT_SYSTEM_FOREGROUND as u32 => {
            let root_handle = input_root_of(window_handle);
            // A window nobody can see or act in is no context: its
            // activation writes nothing, and the next activation is held
            // against the window that was in front before that one (the
            // front root is left as it is). The shell's own hidden
            // window between Start search and the program it starts is one
            // (docent#1088, DCP-7).
            if !input_root_on_screen(HWND(root_handle as *mut _)) {
                return;
            }
            let was_in_front = INPUT_FRONT_ROOT.with(|w| w.replace(root_handle));

            // A window created under an input whose showing has not been
            // reported yet is shown by now: its open comes before anything
            // this activation writes.
            input_open_shown_window(HWND(root_handle as *mut _), timestamp);

            // Only dispatch context_switch if correlated with recent user input.
            // Programmatic foreground changes (notifications, minimize/restore by
            // other apps) will not have a preceding input event within the window.
            if !input_correlated(timestamp, timing::FOREGROUND_CORRELATION_MS) {
                return; // Programmatic — suppress.
            }

            // The window the input went to, where it was in front and is no
            // longer shown: the system gives this activation after its end.
            let left_behind = super::worker_pool::LeftBehind {
                was_in_front,
                input_root: INPUT_LAST_INPUT_ROOT.with(|w| w.get()),
                input_is_system_key: INPUT_LAST_INPUT_SYSTEM_KEY.with(|k| k.get()),
                still_shown: {
                    let before = HWND(was_in_front as *mut _);
                    was_in_front != 0
                        && IsWindow(Some(before)).as_bool()
                        && IsWindowVisible(before).as_bool()
                },
            };

            // Not written: the activation the click-based handler already
            // dispatched for this same root window, and the two cascades
            // (the open's own activation, and the one behind a window that
            // is gone into a window the session introduced; DCP-7).
            if !INPUT_CONTEXTS.with(|c| {
                c.borrow_mut().foreground_switches(
                    root_handle,
                    timestamp,
                    left_behind.gone(root_handle),
                )
            }) {
                return;
            }

            input_dispatch_raw_event(RawEvent {
                event_type: RawEventType::Foreground,
                sequence_id: 0, // assigned by input_dispatch_raw_event
                timestamp,
                screen_x: 0,
                screen_y: 0,
                window_handle,
                process_id,
                key_code: 0,
                modifiers: (false, false, false, false),
                ctrl_alt_read: None,
                scroll_delta: 0.0,
                callback_params: [id_object as i64, id_child as i64, 0, 0],
                key_value: 0,
                keyboard_layout: 0,
                keyboard_thread: 0,
                caps_lock: false,
                pre_captured_element: None,
                focus_epoch: 0,
                held: Vec::new(),
                window_title: input_window_title(hwnd),
                window_at_input: None,
                file_dialog_at_input: None,
            });
        }

        x if x == EVENT_OBJECT_CREATE as u32
            && id_object == OBJID_WINDOW
            && id_child == CHILDID_SELF =>
        {
            if !IsWindow(Some(hwnd)).as_bool() {
                return;
            }
            // Only top-level windows with no parent.
            let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
            if style & WS_CHILD as u32 != 0 {
                return;
            }
            let parent = GetParent(hwnd);
            if !parent.0.is_null() {
                return;
            }
            // Windows reports the creation before the window is shown (also
            // of a window created visible), so the open of a window created
            // under an input is dispatched at its showing, below.
            // A window the system shows for a key it takes (the task
            // switcher at Alt+Tab) is none the person's input opened.
            if INPUT_LAST_INPUT_SYSTEM_KEY.with(|k| k.get()) {
                return;
            }
            let input = INPUT_LAST_INPUT_TIMESTAMP.with(|t| t.get());
            INPUT_WINDOW_OPENS.with(|o| o.borrow_mut().created(window_handle, input, timestamp));
        }

        x if x == EVENT_OBJECT_SHOW as u32 => {
            input_open_shown_window(hwnd, timestamp);
        }

        x if x == EVENT_OBJECT_VALUECHANGE as u32 => {
            // The commit of an input method composition pending on the
            // control is the person's typing, however long after its keys and
            // whatever window the person went on to (DCP-7, DCP-9): the input
            // method commits when the person clicks or moves away.
            // Only the control's own value change, as the worker reads a
            // control's (a window that draws many fields reports a part's
            // otherwise).
            let commits = id_object == OBJID_CLIENT
                && id_child == CHILDID_SELF
                && INPUT_PENDING_COMPOSITION
                    .with(|pending| pending.borrow_mut().take_commit(hwnd.0 as i64));
            // Only dispatch value-change if correlated with recent keyboard input
            // that targeted the SAME window (root ancestor). This prevents
            // Ctrl+S in Notepad from correlating with value changes in the
            // Save As dialog that opens afterwards.
            let last_keyboard = INPUT_LAST_KEYBOARD_TIMESTAMP.with(|t| t.get());
            if !commits
                && !timing::is_correlated(
                    timestamp,
                    last_keyboard,
                    timing::VALUE_CHANGE_CORRELATION_MS,
                )
            {
                // No recent keyboard input: nothing to write, but it can
                // mark the field that has the focus (DCP-9).
                input_dispatch_marking_value_change(hwnd, window_handle, process_id, timestamp);
                return;
            }
            // Check that the keyboard input targeted the same root window.
            let last_kb_window = INPUT_LAST_KEYBOARD_WINDOW.with(|w| w.get());
            if !commits && !in_the_input_root(window_handle, last_kb_window, input_root_of) {
                // Keyboard was in a different root window: this value change
                // is from a newly opened dialog, not from user typing. Nothing
                // to write, but it can mark the field that has the focus (DCP-9).
                input_dispatch_marking_value_change(hwnd, window_handle, process_id, timestamp);
                return;
            }

            input_dispatch_raw_event(RawEvent {
                event_type: RawEventType::ValueChange,
                sequence_id: 0,
                timestamp,
                screen_x: 0,
                screen_y: 0,
                window_handle,
                process_id,
                key_code: 0,
                modifiers: (false, false, false, false),
                ctrl_alt_read: None,
                scroll_delta: 0.0,
                callback_params: [
                    id_object as i64,
                    id_child as i64,
                    if commits {
                        super::worker_pool::VALUE_CHANGE_COMMITS_COMPOSITION
                    } else {
                        0
                    },
                    0,
                ],
                key_value: 0,
                keyboard_layout: 0,
                keyboard_thread: 0,
                caps_lock: false,
                pre_captured_element: None,
                focus_epoch: 0,
                held: Vec::new(),
                window_title: None,
                window_at_input: None,
                file_dialog_at_input: None,
            });
        }

        x if x == EVENT_OBJECT_SELECTION as u32 => {
            // A selection is user-caused only when correlated with recent
            // input — uncorrelated events are the application's own doing
            // (timers, async loads, background refresh), and idle background
            // apps fire them continuously.
            if !input_correlated(timestamp, timing::SELECTION_CORRELATION_MS) {
                return; // No recent user input — programmatic selection.
            }

            // ...and only when it fires in the same root window that
            // received the input. This filters dialog initialization noise
            // regardless of input kind (a Save As dialog's filename ComboBox
            // fires selection events when it opens, whether the dialog was
            // opened by a click on "Open..." or by Ctrl+O).
            let input_window = INPUT_LAST_INPUT_WINDOW.with(|w| w.get());
            if !in_the_input_root(window_handle, input_window, input_root_of) {
                return; // Different root window — dialog init noise.
            }

            // The input the choice was made by, which the worker writes one
            // `select` per control for (DCP-7).
            let input = super::selection_input::selection_input(
                timestamp,
                INPUT_MOUSE_DOWN_POS.with(|p| p.get().is_some()),
                INPUT_LAST_CLICK_TIMESTAMP.with(|t| t.get()),
                INPUT_LAST_KEYBOARD_TIMESTAMP.with(|t| t.get()),
                INPUT_LAST_INPUT_TIMESTAMP.with(|t| t.get()),
                super::selection_input::in_the_clicked_window(
                    window_handle,
                    input_window,
                    input_root_of(input_window),
                    input_parent_of,
                ),
            );
            let (key_number, click) = match input {
                SelectionInput::Key => (
                    KEYS_DISPATCHED.latest(INPUT_LAST_KEYBOARD_WINDOW.with(|w| w.get())),
                    0,
                ),
                SelectionInput::Click(at) => (0, at.max(1)),
                // Stamped with the release's click when it is released.
                SelectionInput::HeldBehindPress => (0, 1),
                SelectionInput::Other => (0, 0),
                // The application's response to what a click started.
                SelectionInput::ProgramAfterClick => return,
            };
            let selection = RawEvent {
                event_type: RawEventType::Selection,
                sequence_id: 0,
                timestamp,
                screen_x: 0,
                screen_y: 0,
                window_handle,
                process_id,
                key_code: 0,
                modifiers: (false, false, false, false),
                ctrl_alt_read: None,
                scroll_delta: 0.0,
                callback_params: super::worker_pool::selection_params(
                    id_object as i64,
                    id_child as i64,
                    key_number,
                    click,
                ),
                key_value: 0,
                keyboard_layout: 0,
                keyboard_thread: 0,
                caps_lock: false,
                pre_captured_element: None,
                focus_epoch: 0,
                held: Vec::new(),
                window_title: None,
                window_at_input: None,
                file_dialog_at_input: None,
            };
            // A selection made while the button is down follows the click or
            // drag pair the release dispatches (DCP-7): it waits for it.
            if input == SelectionInput::HeldBehindPress {
                INPUT_SELECTIONS_BEHIND_PRESS.with(|held| held.borrow_mut().hold(selection));
                return;
            }
            input_dispatch_raw_event(selection);
        }

        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Input_Thread double-click pairing (DCP-10)
// ---------------------------------------------------------------------------

/// Record a left click by its press on the Input_Thread's pairing state, and
/// answer whether the press completed a double-click under the system's
/// double-click time and rectangle, read at the click: two system-parameter
/// reads, no accessibility call.
fn double_click_completed_by(press: ClickPress) -> bool {
    let bounds = unsafe {
        DoubleClickBounds {
            max_interval_ms: GetDoubleClickTime(),
            width: GetSystemMetrics(SM_CXDOUBLECLK),
            height: GetSystemMetrics(SM_CYDOUBLECLK),
        }
    };
    INPUT_DOUBLE_CLICKS.with(|cell| {
        let mut tracker = cell.get();
        let completed = tracker.left_click(press, bounds);
        cell.set(tracker);
        completed
    })
}

/// Break the Input_Thread's double-click pairing: the next left click starts
/// a new pair.
fn double_click_break_pair() {
    INPUT_DOUBLE_CLICKS.with(|cell| {
        let mut tracker = cell.get();
        tracker.break_pair();
        cell.set(tracker);
    });
}

// ---------------------------------------------------------------------------
// Input_Thread low-level mouse hook callback
// ---------------------------------------------------------------------------

/// A press on `point_hwnd` while `fg_hwnd` is in front: when it lands in a
/// different top-level window, proactively dispatch a Foreground event for
/// that window (`ContextIntroductions::press_switches` decides), before the
/// press itself is dispatched. Some window classes (e.g. STATIC) don't fire
/// EVENT_SYSTEM_FOREGROUND on activation, so the switch is detected here to
/// guarantee the context_switch, and the activation the press causes is then
/// deduplicated.
unsafe fn input_press_switch(point_hwnd: HWND, fg_hwnd: HWND, timestamp: u64) {
    if point_hwnd.0.is_null() {
        return;
    }
    // A press on the control a composition is pending on ends it; a press
    // elsewhere is the move away its commit comes with (DCP-9).
    INPUT_PENDING_COMPOSITION.with(|p| p.borrow_mut().pointer_press_on(point_hwnd.0 as i64));
    let clicked_handle = input_root_of(point_hwnd.0 as i64);
    let fg_handle = input_root_of(fg_hwnd.0 as i64);
    if !INPUT_CONTEXTS.with(|c| c.borrow_mut().press_switches(clicked_handle, fg_handle)) {
        return;
    }
    // Different root window — user is switching context.
    let clicked_root = HWND(clicked_handle as *mut _);
    let mut clicked_pid: u32 = 0;
    GetWindowThreadProcessId(clicked_root, Some(&mut clicked_pid));
    INPUT_FOREGROUND_PID.with(|p| p.set(clicked_pid));
    input_dispatch_raw_event(RawEvent {
        event_type: RawEventType::Foreground,
        sequence_id: 0,
        timestamp,
        screen_x: 0,
        screen_y: 0,
        window_handle: clicked_handle,
        process_id: clicked_pid,
        key_code: 0,
        modifiers: (false, false, false, false),
        ctrl_alt_read: None,
        scroll_delta: 0.0,
        callback_params: [0, 0, 0, 0],
        key_value: 0,
        keyboard_layout: 0,
        keyboard_thread: 0,
        caps_lock: false,
        pre_captured_element: None,
        focus_epoch: 0,
        held: Vec::new(),
        window_title: input_window_title(clicked_root),
        window_at_input: None,
        file_dialog_at_input: None,
    });
}

/// Low-level mouse hook for the Input_Thread: times each call and counts how
/// deep calls run inside one another (`hook_diagnostics`), around
/// [`input_mouse_ll_handle`], then passes the message on.
unsafe extern "system" fn input_mouse_ll_proc(
    n_code: i32,
    w_param: WPARAM,
    l_param: LPARAM,
) -> LRESULT {
    if n_code >= 0 {
        hook_watch::hook_called(GetTickCount());
    }
    let depth = INPUT_MOUSE_HOOK_DEPTH.with(|d| {
        d.set(d.get() + 1);
        d.get()
    });
    hook_diagnostics::mouse_call_entered(depth);
    let started = Instant::now();
    input_mouse_ll_handle(n_code, w_param, l_param);
    hook_diagnostics::mouse_call_returned(started.elapsed());
    INPUT_MOUSE_HOOK_DEPTH.with(|d| d.set(d.get() - 1));
    CallNextHookEx(None, n_code, w_param, l_param)
}

/// What the low-level mouse hook does with one message. Captures raw mouse
/// data, performs click-vs-drag classification, and dispatches `RawEvent`s.
/// Waits, for a bounded time only, on the `ElementFromPoint` pre-capture at a
/// click (DCP-1).
unsafe fn input_mouse_ll_handle(n_code: i32, w_param: WPARAM, l_param: LPARAM) {
    if n_code >= 0 && input_is_active() {
        let mouse_struct = &*(l_param.0 as *const MSLLHOOKSTRUCT);
        let msg = w_param.0 as u32;
        let pt = mouse_struct.pt;

        // A mouse-down may move the focus, reported or not, in a captured or
        // an excluded window: later keystrokes start a new focus epoch.
        // The extra buttons (Back, Forward) count too.
        const WM_XBUTTONDOWN: i32 = 0x020B;
        if matches!(
            msg as i32,
            WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN
        ) {
            focus_epoch_advance_by_person();
        }
        // An Alt held while a button is pressed or a wheel is turned is a
        // modifier of that input, and was not pressed alone.
        if matches!(
            msg as i32,
            WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN
        ) || msg == WM_MOUSEWHEEL as u32
            || msg == WM_MOUSEHWHEEL as u32
        {
            INPUT_ALT_ALONE.with(|alt| alt.borrow_mut().other_input());
        }

        // A drag starts where the pointer first passes the threshold from a
        // kept left press; what is held there is the drag start's to state.
        // Over any window: the keys are the keyboard's, wherever the pointer
        // is.
        if msg == WM_MOUSEMOVE as u32 {
            if let Some(down) = INPUT_MOUSE_DOWN_POS.with(|p| p.get()) {
                INPUT_DRAG_START_KEYS.with(|k| {
                    k.borrow_mut()
                        .on_move(is_drag(down, pt), || input_keys_held())
                });
            }
        }

        // Use WindowFromPoint for PID exclusion — determines WHETHER to capture
        // the event by checking if the click target is Docent's own window.
        // Previously used GetForegroundWindow, which incorrectly filtered events
        // when Docent was foreground but the user clicked on a different window.
        let point_hwnd = WindowFromPoint(pt);
        let fg_hwnd = GetForegroundWindow();
        let check_hwnd = if point_hwnd.0.is_null() {
            fg_hwnd
        } else {
            point_hwnd
        };
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(check_hwnd, Some(&mut pid));
        let excluded = input_get_excluded_pid();

        if input_should_keep_event_cached(pid, excluded, check_hwnd) {
            let timestamp = current_timestamp_ms();

            // window_handle field identifies WHICH window was interacted with.
            let window_handle = if point_hwnd.0.is_null() {
                fg_hwnd.0 as i64
            } else {
                point_hwnd.0 as i64
            };

            match msg as i32 {
                WM_LBUTTONDOWN => {
                    hook_diagnostics::left_down();
                    // Record the input for correlation.
                    note_input(timestamp, window_handle);
                    // Store mouse-down position for drag detection.
                    INPUT_MOUSE_DOWN_POS.with(|p| p.set(Some(pt)));
                    // And the press itself, for the double-click test.
                    INPUT_LEFT_PRESS.with(|p| {
                        p.set(Some(ClickPress {
                            time_ms: mouse_struct.time,
                            x: pt.x,
                            y: pt.y,
                            window: window_handle,
                        }))
                    });
                    INPUT_LEFT_PRESS_PLACE.with(|p| {
                        *p.borrow_mut() = Some(PressPlace::Kept(DragSource {
                            window: window_handle,
                            process_id: pid,
                            at_press: input_window_at(window_handle),
                        }))
                    });
                    // What is held when a drag starts from here is read at
                    // the first move past the threshold.
                    INPUT_DRAG_START_KEYS.with(|k| k.borrow_mut().on_press());
                    // Set click timestamp on mousedown (not just mouseup) because
                    // EVENT_OBJECT_SELECTION can fire between mousedown and mouseup.
                    INPUT_LAST_CLICK_TIMESTAMP.with(|t| t.set(timestamp));

                    input_press_switch(point_hwnd, fg_hwnd, timestamp);

                    // The element pressed, described before the press takes
                    // effect, within the budget (DCP-1): a control that
                    // changes what is under the pointer at its press (a
                    // tree's expand arrow) is what the click is on.
                    let pressed = input_pre_capture_element(pid, pt.x, pt.y);
                    INPUT_LEFT_PRESS_ELEMENT.with(|e| *e.borrow_mut() = Some(pressed));
                }
                WM_LBUTTONUP => {
                    hook_diagnostics::left_up();
                    // A release is input too: selections completed at the end
                    // of a long drag correlate with the release, not the press.
                    note_input(timestamp, window_handle);
                    let (drag_source, outside) =
                        match INPUT_LEFT_PRESS_PLACE.with(|p| p.borrow_mut().take()) {
                            Some(PressPlace::Kept(source)) => (Some(source), None),
                            Some(PressPlace::Outside(point)) => (None, Some(point)),
                            None => (None, None),
                        };
                    let classified =
                        classify_left_release(INPUT_MOUSE_DOWN_POS.with(|p| p.get()), outside, pt);
                    // The press this release ends, taken whatever the release
                    // records, so no later release reads it.
                    let left_press = INPUT_LEFT_PRESS.with(|p| p.take());
                    let pressed = INPUT_LEFT_PRESS_ELEMENT.with(|e| e.borrow_mut().take());

                    if let LeftRelease::DragPair { source_coords } = classified {
                        // A drag between two clicks breaks a double-click.
                        double_click_break_pair();
                        // Drag detected: dispatch DragStart + Drop pair. The
                        // drag start states what was held when the pointer
                        // first passed the threshold, the drop what is held
                        // now. The drag start is in the window pressed in, as
                        // it stood at the press; the drop in the window
                        // released in.
                        let ((down_modifiers, down_ctrl_alt), down_held) = INPUT_DRAG_START_KEYS
                            .with(|k| k.borrow_mut().at_release(|| input_keys_held()));
                        let (source_window, source_pid, source_at) =
                            drag_start_source(drag_source, window_handle, pid);
                        input_dispatch_raw_event(RawEvent {
                            event_type: RawEventType::DragStart { source_coords },
                            sequence_id: 0,
                            timestamp,
                            screen_x: source_coords.0,
                            screen_y: source_coords.1,
                            window_handle: source_window,
                            process_id: source_pid,
                            key_code: 0,
                            modifiers: down_modifiers,
                            ctrl_alt_read: Some(down_ctrl_alt),
                            scroll_delta: 0.0,
                            callback_params: [0, 0, 0, 0],
                            key_value: 0,
                            keyboard_layout: 0,
                            keyboard_thread: 0,
                            caps_lock: false,
                            pre_captured_element: None,
                            focus_epoch: 0,
                            held: down_held,
                            window_title: None,
                            window_at_input: source_at,
                            file_dialog_at_input: None,
                        });
                        input_dispatch_drop(timestamp, pt, window_handle, pid, Some(source_coords));
                    } else if classified == LeftRelease::DropAlone {
                        // A drag begun on a press outside the scope: its drop
                        // is the person's action, its start is not recorded.
                        double_click_break_pair();
                        input_dispatch_drop(timestamp, pt, window_handle, pid, None);
                    } else if classified == LeftRelease::Nothing {
                        // The press went to no captured window, or came before
                        // capture started: no click was made here.
                        double_click_break_pair();
                    } else {
                        // Click detected — the element pressed, described at
                        // the press (a click always follows a kept press,
                        // which describes it).
                        let pre_element = pressed.flatten();
                        let double = left_press.is_some_and(double_click_completed_by);
                        // The keys held at the release, before any wait below.
                        let (modifiers, ctrl_alt_read) = input_modifiers_foreground();
                        // A file dialog's Save or Open button closes the
                        // dialog at this release: read it now, while the
                        // hook holds the release (DCP-6). Only a button of a
                        // dialog window (class #32770, a Win32 read, no
                        // accessibility call) is asked about.
                        let file_dialog_at_input = pre_element
                            .as_ref()
                            .filter(|element| is_file_dialog_confirm_button(element))
                            .filter(|_| {
                                unsafe {
                                    get_class_name(HWND(input_root_of(window_handle) as *mut _))
                                }
                                .as_str()
                                    == "#32770"
                            })
                            .and_then(|_| input_read_file_dialog(pid, window_handle));
                        input_dispatch_raw_event(RawEvent {
                            event_type: RawEventType::Click,
                            sequence_id: 0,
                            timestamp,
                            screen_x: pt.x,
                            screen_y: pt.y,
                            window_handle,
                            process_id: pid,
                            key_code: 0,
                            modifiers,
                            ctrl_alt_read: Some(ctrl_alt_read),
                            scroll_delta: 0.0,
                            callback_params: [
                                if double {
                                    CLICK_COMPLETES_DOUBLE_CLICK
                                } else {
                                    0
                                },
                                0,
                                0,
                                0,
                            ],
                            key_value: 0,
                            keyboard_layout: 0,
                            keyboard_thread: 0,
                            caps_lock: false,
                            pre_captured_element: pre_element,
                            focus_epoch: 0,
                            held: Vec::new(),
                            // The top-level window's title, read while it is
                            // there: a click described after its window
                            // closed is named by it (DCP-13).
                            window_title: input_window_title(HWND(
                                input_root_of(window_handle) as *mut _
                            )),
                            window_at_input: None,
                            file_dialog_at_input,
                        });
                        INPUT_LAST_CLICK_TIMESTAMP.with(|t| t.set(timestamp));
                        hook_diagnostics::left_click_dispatched();
                    }

                    // The selections the press made follow what the release
                    // dispatched, at its time and as part of its input (its
                    // click, or its drag pair).
                    input_release_held_opens(timestamp);
                    let held = INPUT_SELECTIONS_BEHIND_PRESS
                        .with(|held| held.borrow_mut().release(timestamp));
                    for selection in held {
                        input_dispatch_raw_event(selection);
                    }
                    INPUT_MOUSE_DOWN_POS.with(|p| p.set(None));
                }
                WM_MOUSEWHEEL => {
                    // Wheel is input: wheel-rotated selections (ComboBox,
                    // lists) must correlate like any other user action.
                    note_input(timestamp, window_handle);
                    let delta = (mouse_struct.mouseData >> 16) as i16 as f64;
                    // The keys held at the wheel: an application can move
                    // another way for a wheel turned with Shift or Ctrl held
                    // (docent#1096).
                    let (modifiers, ctrl_alt_read) = input_modifiers_foreground();
                    input_dispatch_raw_event(RawEvent {
                        event_type: RawEventType::Scroll,
                        sequence_id: 0,
                        timestamp,
                        screen_x: pt.x,
                        screen_y: pt.y,
                        window_handle,
                        process_id: pid,
                        key_code: 0,
                        modifiers,
                        ctrl_alt_read: Some(ctrl_alt_read),
                        scroll_delta: delta,
                        callback_params: [0, 0, 0, 0],
                        key_value: 0,
                        keyboard_layout: 0,
                        keyboard_thread: 0,
                        caps_lock: false,
                        pre_captured_element: None,
                        focus_epoch: 0,
                        held: Vec::new(),
                        window_title: None,
                        window_at_input: None,
                        file_dialog_at_input: None,
                    });
                }
                WM_MOUSEHWHEEL => {
                    note_input(timestamp, window_handle);
                    let delta = (mouse_struct.mouseData >> 16) as i16 as f64;
                    // The keys held at the wheel: an application can move
                    // another way for a wheel turned with Shift or Ctrl held
                    // (docent#1096).
                    let (modifiers, ctrl_alt_read) = input_modifiers_foreground();
                    input_dispatch_raw_event(RawEvent {
                        event_type: RawEventType::Scroll,
                        sequence_id: 0,
                        timestamp,
                        screen_x: pt.x,
                        screen_y: pt.y,
                        window_handle,
                        process_id: pid,
                        key_code: 0,
                        modifiers,
                        ctrl_alt_read: Some(ctrl_alt_read),
                        scroll_delta: delta,
                        callback_params: [1, 0, 0, 0], // 1 = horizontal axis
                        key_value: 0,
                        keyboard_layout: 0,
                        keyboard_thread: 0,
                        caps_lock: false,
                        pre_captured_element: None,
                        focus_epoch: 0,
                        held: Vec::new(),
                        window_title: None,
                        window_at_input: None,
                        file_dialog_at_input: None,
                    });
                }
                // The middle and right buttons record on the press itself, each
                // dispatching the raw event its message maps to.
                WM_MBUTTONDOWN | WM_RBUTTONDOWN => {
                    // Another button between two left clicks breaks a
                    // double-click.
                    double_click_break_pair();
                    if let Some(event_type) = down_dispatch_event_type(msg) {
                        // Record the input for correlation.
                        note_input(timestamp, window_handle);
                        // The press activates the window it lands in: its
                        // switch goes before the press, as a left press's.
                        input_press_switch(point_hwnd, fg_hwnd, timestamp);
                        let pre_element = input_pre_capture_element(pid, pt.x, pt.y);
                        let (modifiers, ctrl_alt_read) = input_modifiers_foreground();
                        input_dispatch_raw_event(RawEvent {
                            event_type,
                            sequence_id: 0,
                            timestamp,
                            screen_x: pt.x,
                            screen_y: pt.y,
                            window_handle,
                            process_id: pid,
                            key_code: 0,
                            modifiers,
                            ctrl_alt_read: Some(ctrl_alt_read),
                            scroll_delta: 0.0,
                            callback_params: [down_dispatch_click_mark(msg), 0, 0, 0],
                            key_value: 0,
                            keyboard_layout: 0,
                            keyboard_thread: 0,
                            caps_lock: false,
                            pre_captured_element: pre_element,
                            focus_epoch: 0,
                            held: Vec::new(),
                            // The top-level window's title, read while it is
                            // there: a click described after its window
                            // closed is named by it (DCP-13).
                            window_title: input_window_title(HWND(
                                input_root_of(window_handle) as *mut _
                            )),
                            window_at_input: None,
                            file_dialog_at_input: None,
                        });
                    }
                }
                _ => {}
            }
        } else if msg == WM_LBUTTONDOWN as u32 {
            // A press outside the scope: its point decides what a release in
            // the scope records (a drop alone after a drag, else nothing).
            INPUT_MOUSE_DOWN_POS.with(|p| p.set(None));
            INPUT_LEFT_PRESS.with(|p| p.set(None));
            INPUT_LEFT_PRESS_ELEMENT.with(|e| *e.borrow_mut() = None);
            INPUT_LEFT_PRESS_PLACE.with(|p| *p.borrow_mut() = Some(PressPlace::Outside(pt)));
        } else if msg == WM_LBUTTONUP as u32 {
            // Excluded PID — clear drag state, and pair no double-click across
            // the excluded window. The press's selections follow no click.
            INPUT_MOUSE_DOWN_POS.with(|p| p.set(None));
            INPUT_LEFT_PRESS_PLACE.with(|p| *p.borrow_mut() = None);
            input_release_held_opens(current_timestamp_ms());
            INPUT_SELECTIONS_BEHIND_PRESS.with(|held| held.borrow_mut().forget());
            INPUT_LEFT_PRESS.with(|p| p.set(None));
            INPUT_LEFT_PRESS_ELEMENT.with(|e| *e.borrow_mut() = None);
            double_click_break_pair();
        }
    }
}

/// Dispatch the `drop` a left release at `pt` records, in the window released
/// in; `source_coords` is the press point of its drag where the drag pair
/// records one, `None` for a drop whose drag began outside the scope.
unsafe fn input_dispatch_drop(
    timestamp: u64,
    pt: POINT,
    window_handle: i64,
    pid: u32,
    source_coords: Option<(i32, i32)>,
) {
    let (modifiers, ctrl_alt_read) = input_modifiers_foreground();
    input_dispatch_raw_event(RawEvent {
        event_type: RawEventType::Drop { source_coords },
        sequence_id: 0,
        timestamp,
        screen_x: pt.x,
        screen_y: pt.y,
        window_handle,
        process_id: pid,
        key_code: 0,
        modifiers,
        ctrl_alt_read: Some(ctrl_alt_read),
        scroll_delta: 0.0,
        callback_params: [0, 0, 0, 0],
        key_value: 0,
        keyboard_layout: 0,
        keyboard_thread: 0,
        caps_lock: false,
        pre_captured_element: None,
        focus_epoch: 0,
        held: Vec::new(),
        window_title: None,
        window_at_input: None,
        file_dialog_at_input: None,
    });
}

/// The modifiers held and the keys that are down now, as a pointer action
/// states them.
unsafe fn input_keys_held() -> super::held_keys::KeysHeld {
    (
        input_modifiers_foreground(),
        INPUT_HELD_KEYS.with(|held| held.borrow().dispatched_down(None)),
    )
}

/// The window handle of the control that holds the keyboard focus in the
/// thread `thread_id` (the foreground window's thread), `0` when there is
/// none or it cannot be read. `GetGUIThreadInfo` answers from the window
/// system's own record of the thread's input state: it sends the thread no
/// message, so it returns at once however busy the program is.
unsafe fn focused_control_of_thread(thread_id: u32) -> i64 {
    focus_and_menu_of_thread(thread_id).0
}

/// [`focused_control_of_thread`], and whether the window system holds the
/// thread in a menu mode (a menu bar, a pop-up or a window menu open), from
/// the same one read. `(0, false)` when nothing can be read.
unsafe fn focus_and_menu_of_thread(thread_id: u32) -> (i64, bool) {
    if thread_id == 0 {
        return (0, false);
    }
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    if GetGUIThreadInfo(thread_id, &mut info).as_bool() {
        let menu = (GUI_INMENUMODE | GUI_POPUPMENUMODE | GUI_SYSTEMMENUMODE) as u32;
        (info.hwndFocus.0 as i64, info.flags & menu != 0)
    } else {
        (0, false)
    }
}

// ---------------------------------------------------------------------------
// Input_Thread low-level keyboard hook callback
// ---------------------------------------------------------------------------

/// Low-level keyboard hook for the Input_Thread. Captures raw key data
/// and dispatches `RawEvent`s. No accessibility queries.
unsafe extern "system" fn input_keyboard_ll_proc(
    n_code: i32,
    w_param: WPARAM,
    l_param: LPARAM,
) -> LRESULT {
    if n_code >= 0 {
        hook_watch::hook_called(GetTickCount());
    }
    // Which keys are down is kept for every keystroke the hook is handed, in
    // an excluded window and outside an active capture too: a key held down
    // across either boundary is still a held key when its next key-down is
    // captured.
    let mut repeat = false;
    if n_code >= 0 {
        let kb_struct = &*(l_param.0 as *const KBDLLHOOKSTRUCT);
        // The hook is called before the keyboard's asynchronous state takes
        // this key-down in, so that state still says whether the key was down
        // before it: the second opinion on a repeat.
        repeat = INPUT_HELD_KEYS.with(|held| {
            held.borrow_mut().on_hook_message(
                w_param.0 as u32,
                super::held_keys::key_of(
                    kb_struct.vkCode,
                    kb_struct.flags & LLKHF_EXTENDED as u32 != 0,
                ),
                kb_struct.scanCode,
                |vk| GetAsyncKeyState(vk as i32) < 0,
            )
        });
        // Whose left Ctrl went down or up: Windows' own for AltGr carries
        // the simulated mark in its scan code, and at a right Alt key-down
        // with none in front of it the left Ctrl down is the person's
        // (docent#825). The keyboard's state does not hold this key yet, so
        // it says what was down before it.
        INPUT_CTRL_ALT_KEYS.with(|keys| {
            let mut record = keys.get();
            record.on_hook_message(
                w_param.0 as u32,
                kb_struct.vkCode,
                kb_struct.scanCode,
                |vk| GetAsyncKeyState(vk as i32) < 0,
            );
            keys.set(record);
        });
    }

    if n_code >= 0 && input_is_active() {
        let msg = w_param.0 as u32;
        if msg == WM_KEYDOWN as u32 || msg == WM_SYSKEYDOWN as u32 {
            let kb_struct = &*(l_param.0 as *const KBDLLHOOKSTRUCT);

            let hwnd = GetForegroundWindow();
            let mut pid: u32 = 0;
            let thread_id = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            let excluded = input_get_excluded_pid();
            let foreground_kept = input_should_keep_event_cached(pid, excluded, hwnd);
            let (modifiers, ctrl_alt_read) = input_modifiers(thread_id);
            // Which window the key is attributed to (DCP-14): a key the
            // system acts on, not the foreground window (the Windows key,
            // Ctrl+Esc, Alt+Tab, for example: `system_takes_key`), is kept
            // with no window over an excluded foreground window.
            let attribution = super::scroll::keyboard_attribution(
                kb_struct.vkCode,
                modifiers,
                pid,
                input_get_included_pid(),
                excluded,
                foreground_kept,
            );

            if attribution != KeyAttribution::Dropped {
                let layout_char = foreground_layout_char(kb_struct.vkCode, thread_id);
                let dead_as_pressed = foreground_dead_as_pressed(
                    kb_struct.vkCode,
                    kb_struct.scanCode,
                    modifiers,
                    thread_id,
                );
                let (keyboard_layout, caps_lock) = foreground_layout_and_caps_lock(thread_id);
                let timestamp = current_timestamp_ms();
                let foreground_handle = hwnd.0 as i64;
                let (window_handle, process_id) = match attribution {
                    KeyAttribution::NoWindow => (0, 0),
                    _ => (foreground_handle, pid),
                };

                // Record the input for correlation. A key with no window still
                // correlates the window changes it causes, with the foreground
                // window it was pressed over as the input's window, so the
                // selections of the windows it opens stay scoped out (DCP-8);
                // it types into no window, so it is no keyboard input for
                // value-change correlation.
                note_input(timestamp, foreground_handle);
                INPUT_LAST_INPUT_SYSTEM_KEY
                    .with(|k| k.set(super::scroll::system_takes_key(kb_struct.vkCode, modifiers)));
                if attribution == KeyAttribution::ForegroundWindow {
                    INPUT_LAST_KEYBOARD_TIMESTAMP.with(|t| t.set(timestamp));
                    INPUT_LAST_KEYBOARD_WINDOW.with(|w| w.set(window_handle));
                }

                // The control holding the keyboard focus, for the worker to
                // settle the key on, and whether the thread had a menu open
                // at the key (DCP-13); none for a key with no window, whose
                // focused control is the excluded window's.
                let (control, in_menu) = match attribution {
                    KeyAttribution::NoWindow => (0, false),
                    _ => focus_and_menu_of_thread(thread_id),
                };
                // What the input method of that control says of itself at
                // this press, before the key takes effect; none for a key
                // with no window.
                let input_method = match attribution {
                    KeyAttribution::NoWindow => None,
                    _ => {
                        // The read is the same for every key. The capture
                        // timings leave out the read at a press of Shift,
                        // Ctrl or Alt, as the worker leaves the press out.
                        // An Alt pressed alone is written from this press
                        // dispatched again at its release, with this read
                        // and no timed read of its own.
                        let alone = super::worker_pool::is_shift_ctrl_or_alt(kb_struct.vkCode);
                        input_method_state_of(control, hwnd, !alone)
                    }
                };
                // A typing key with the input method on composes on its
                // control, whose next value change is then the commit.
                // A shortcut, or a key with a menu open, composes nothing
                // and ends a composition. Ctrl with Alt is AltGr: plain.
                let plain = {
                    let (ctrl, _shift, alt, meta) = modifiers;
                    !meta && ctrl == alt && !in_menu
                };
                INPUT_PENDING_COMPOSITION.with(|pending| {
                    pending.borrow_mut().key_down(
                        control,
                        thread_id,
                        input_method.map(|state| state.open),
                        kb_struct.vkCode,
                        plain,
                    )
                });
                // The key's number among its window's keys, counted here,
                // where the key is sure to be sent: a worker that read a
                // field's value takes it only while no later key of the
                // window was dispatched (docent#761). A key with no window
                // types into none, and is not numbered; a Shift, Control or
                // Alt key changes no text, and carries the window's latest
                // number.
                let number = match attribution {
                    KeyAttribution::NoWindow => 0,
                    _ => KEYS_DISPATCHED.for_key(window_handle, kb_struct.vkCode),
                };
                let key_down = RawEvent {
                    event_type: RawEventType::Keyboard,
                    sequence_id: 0,
                    timestamp,
                    screen_x: 0,
                    screen_y: 0,
                    window_handle,
                    process_id,
                    key_code: kb_struct.vkCode,
                    modifiers,
                    ctrl_alt_read: Some(ctrl_alt_read),
                    scroll_delta: 0.0,
                    // The scan code: for a VK_PACKET keystroke it is the
                    // injected UTF-16 code unit the worker names the key by
                    // (docent#260). A copy of a field of the struct already
                    // read above — no call, lock or allocation on the hook.
                    // Beside it the control that holds the keyboard focus at
                    // this key: one read of the window system's own state,
                    // which sends no message and waits on no program.
                    // And the number of the latest focus change that named a
                    // part of that control, from this thread's own note.
                    // Then the character a punctuation key enters on the
                    // foreground window's layout, read above (docent#691),
                    // with whether the key is a dead key as pressed
                    // (docent#769), and
                    // above it whether the key was already down at this
                    // key-down: a press key repeat generated (docent#696),
                    // and above that the key's number, counted above.
                    // Above the scan code sits the hook's extended mark,
                    // which tells apart two keys that share a key code;
                    // the two together name the physical key (docent#717).
                    // Above that mark sits what was read of the input method
                    // (docent#237).
                    callback_params: [
                        i64::from(kb_struct.scanCode)
                            | if kb_struct.flags & LLKHF_EXTENDED as u32 != 0 {
                                super::held_keys::KEY_EXTENDED_PARAM
                            } else {
                                0
                            }
                            | super::held_keys::input_method_param(input_method),
                        control,
                        INPUT_PART_FOCUS.with(|note| note.borrow().of(control))
                            | if in_menu {
                                super::worker_pool::KEY_IN_OPEN_MENU
                            } else {
                                0
                            },
                        i64::from(layout_char)
                            | super::held_keys::dead_as_pressed_param(dead_as_pressed)
                            | if repeat {
                                super::held_keys::KEY_REPEAT_PARAM
                            } else {
                                0
                            }
                            | super::worker_pool::key_number_param(number),
                    ],
                    // The layout of the foreground window's thread and the
                    // Caps Lock state, both read above: a worker asks the
                    // layout what the key gives as pressed (docent#717).
                    key_value: 0,
                    keyboard_layout,
                    keyboard_thread: thread_id,
                    caps_lock,
                    pre_captured_element: None,
                    focus_epoch: 0,
                    held: Vec::new(),
                    window_title: None,
                    window_at_input: None,
                    file_dialog_at_input: None,
                };
                // An Alt's key-down is kept until its release says whether
                // it was pressed alone; any other key-down ends that.
                INPUT_ALT_ALONE.with(|alt| alt.borrow_mut().key_down(&key_down, repeat));
                input_dispatch_raw_event(key_down);
            } else {
                // No Alt whose keys the recording keeps nothing of is
                // written as pressed alone.
                INPUT_ALT_ALONE.with(|alt| alt.borrow_mut().other_input());
                // A key the recording keeps nothing of: it still goes into
                // the accents that wait.
                let (keyboard_layout, caps_lock) = foreground_layout_and_caps_lock(thread_id);
                let (ctrl, shift, alt, _meta) = modifiers;
                input_send_unrecorded_key(
                    keyboard_layout,
                    thread_id,
                    kb_struct.vkCode,
                    super::key_value::Held {
                        shift,
                        ctrl,
                        alt,
                        caps_lock,
                    },
                    super::scroll::system_takes_key(kb_struct.vkCode, modifiers),
                );
            }
            // After the key's own dispatch, so the key keeps the epoch it was
            // pressed under. Outside the exclusion gate: a focus-moving key
            // pressed in an excluded window moves the focus all the same.
            if super::worker_pool::key_may_move_focus(kb_struct.vkCode, modifiers) {
                focus_epoch_advance_by_person();
            }
        } else if msg == WM_KEYUP as u32 || msg == WM_SYSKEYUP as u32 {
            // The release of an Alt pressed with nothing held and with no
            // other input since: the press acted by itself, and is
            // dispatched again, marked, to be written (DCP-13).
            let kb_struct = &*(l_param.0 as *const KBDLLHOOKSTRUCT);
            let alone = INPUT_ALT_ALONE.with(|alt| alt.borrow_mut().key_up(kb_struct.vkCode));
            if let Some(alone) = alone {
                input_dispatch_raw_event(alone);
            }
        }
    }

    CallNextHookEx(None, n_code, w_param, l_param)
}

/// The `WM_IME_CONTROL` command that asks an input-method window whether its
/// input method is on (`IMC_GETOPENSTATUS`).
const IMC_GETOPENSTATUS: usize = 0x0005;
/// The `WM_IME_CONTROL` command that asks an input-method window for its
/// conversion mode (`IMC_GETCONVERSIONMODE`).
const IMC_GETCONVERSIONMODE: usize = 0x0001;

/// What the input method says of itself for the control `control` (the
/// control that holds the keyboard focus; the foreground window `foreground`
/// where none was read): whether it is on, and its conversion mode. `None`
/// where the window has no input-method window, where that window gave no
/// answer to the first ask within the session's time limit
/// (`timing::input_method_read_timeout_ms`) or refused it, or where that
/// limit is 0.
///
/// Called on the keyboard hook. The input-method window belongs to the
/// program's own thread, which has to answer, so each of the two asks waits
/// for at most the time limit and gives up at once on a thread the system
/// knows to be hung; which is asked when, and what stands where one gets no
/// answer, is [`super::held_keys::read_input_method`]'s to state. The wait
/// dispatches no message to this thread (`SMTO_BLOCK`), so no hook call runs
/// inside it.
///
/// Where `timed`, the capture timings keep how long finding the
/// input-method window and each ask took, and the whole read. With the
/// timings off nothing is kept. With them on, keeping takes the timings'
/// lock, which a worker holds only while it notes its own numbers.
unsafe fn input_method_state_of(
    control: i64,
    foreground: HWND,
    timed: bool,
) -> Option<super::held_keys::InputMethodState> {
    use super::held_keys::InputMethodQuestion;
    use hook_diagnostics::InputMethodReadOutcome;
    let timeout_ms = INPUT_METHOD_QUESTION_LIMIT_MS.with(|t| t.get());
    if timeout_ms == 0 {
        return None;
    }
    let mut timing = INPUT_TIMINGS
        .with(|t| {
            t.borrow()
                .as_ref()
                .filter(|_| timed)
                .map(|on| on.start(Subject::KeyHook))
        })
        .unwrap_or_default();
    let started = Instant::now();
    let window = if control != 0 {
        HWND(control as *mut core::ffi::c_void)
    } else {
        foreground
    };
    let input_method_window = if window.0.is_null() {
        window
    } else {
        timing.timed(Step::InputMethodWindow, || ImmGetDefaultIMEWnd(window))
    };
    if input_method_window.0.is_null() {
        hook_diagnostics::input_method_read(started.elapsed(), InputMethodReadOutcome::NoWindow);
        timing.keep();
        return None;
    }
    let state = super::held_keys::read_input_method(|question| {
        let (command, step) = match question {
            InputMethodQuestion::OpenStatus => (IMC_GETOPENSTATUS, Step::OpenStatus),
            InputMethodQuestion::ConversionMode => (IMC_GETCONVERSIONMODE, Step::ConversionMode),
        };
        timing.timed(step, || {
            ask_input_method(input_method_window, command, timeout_ms)
        })
    });
    let outcome = match state {
        None => InputMethodReadOutcome::NoAnswer,
        Some(state) if state.conversion_mode.is_none() => InputMethodReadOutcome::OpenStatusAlone,
        Some(_) => InputMethodReadOutcome::Answered,
    };
    hook_diagnostics::input_method_read(started.elapsed(), outcome);
    timing.keep();
    state
}

/// Ask an input-method window one `WM_IME_CONTROL` question; `None` when no
/// answer came within the time limit, or the message was refused.
unsafe fn ask_input_method(
    input_method_window: HWND,
    command: usize,
    timeout_ms: u32,
) -> Option<usize> {
    let mut answer = 0usize;
    let sent = SendMessageTimeoutW(
        input_method_window,
        WM_IME_CONTROL as u32,
        WPARAM(command),
        LPARAM(0),
        (SMTO_ABORTIFHUNG | SMTO_BLOCK) as u32,
        timeout_ms,
        Some(&mut answer),
    );
    (sent.0 != 0).then_some(answer)
}

/// What the keyboard layout of the foreground window's thread (`thread_id`,
/// the thread `GetWindowThreadProcessId` names) gives punctuation key `vk`
/// with no modifier, with the dead-key flag in bit 31, for the worker to know
/// a dead key by; 0 for every other key, and where no thread or layout is
/// known. The layout is read at the keypress, so a later switch of layout does
/// not rename the key. Called on the keyboard hook: two user32 reads, no
/// accessibility call, lock or allocation.
unsafe fn foreground_layout_char(vk: u32, thread_id: u32) -> u32 {
    // Thread 0 would ask for this thread's own layout, not the window's.
    if thread_id == 0 || !super::worker_pool::is_punctuation_key(vk) {
        return 0;
    }
    layout_char(vk, GetKeyboardLayout(thread_id))
}

/// Whether this Windows honors the flag that makes `ToUnicodeEx` leave the
/// keyboard state as it is (flag 4: Windows 10 version 1607, build 14393, and
/// later). Without it the call takes the pending accent of a dead key, in the
/// application typed into too, so the layout is not asked there. Read once.
fn layout_read_leaves_key_state() -> bool {
    static HONORED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *HONORED.get_or_init(|| {
        let mut version = OSVERSIONINFOW {
            dwOSVersionInfoSize: std::mem::size_of::<OSVERSIONINFOW>() as u32,
            ..Default::default()
        };
        // SAFETY: a sized, writable version structure of this frame.
        let status = unsafe { RtlGetVersion(&mut version) };
        status.is_ok() && windows_build_honors_flag(version.dwMajorVersion, version.dwBuildNumber)
    })
}

/// Whether a Windows of this major version and build honors `ToUnicodeEx`'s
/// flag 4: Windows 10 from build 14393 on.
const fn windows_build_honors_flag(major: u32, build: u32) -> bool {
    major > 10 || (major == 10 && build >= 14393)
}

/// Whether typing key `vk` (scan code `scan_code`) is a dead key as pressed,
/// with `modifiers` (Ctrl, Shift, Alt, Meta) held, on the keyboard layout of
/// the foreground window's thread (`thread_id`): `None` where it is not known
/// (no thread or layout, a key that is no typing key, an injected character,
/// a shortcut modifier held, neither Shift nor AltGr held, a Windows that
/// does not honor the flag below, or a key pressed while an accent is pending
/// before the layout was asked about it, see below).
///
/// The layout is asked with `ToUnicodeEx` and its flag 4, which leaves the
/// keyboard state as it is: measured on Windows 10 (19045) from a low-level
/// keyboard hook, dead keys in the application typed into compose as with no
/// call at all, where the same call with no flag breaks every one of them
/// (docent#769).
///
/// The answer depends on an accent already pending, and the accent pending
/// when the hook runs is the one the application has got to, not the one the
/// keys pressed so far will leave. So the layout is asked only while nothing
/// is pending ([`layout_has_no_accent_pending`], checked before and after),
/// and its answer is kept for the layout ([`INPUT_DEAD_KEY_ANSWERS`]): what a
/// key is with given modifiers is then the same at every press, however far
/// behind the application is. CapsLock is no part of the question.
///
/// Called on the keyboard hook: three user32 reads until the layout has
/// answered for a key with given modifiers and none after, no accessibility call,
/// lock or allocation.
unsafe fn foreground_dead_as_pressed(
    vk: u32,
    scan_code: u32,
    modifiers: (bool, bool, bool, bool),
    thread_id: u32,
) -> Option<super::held_keys::AsPressed> {
    let (ctrl, shift, alt, meta) = modifiers;
    // Ctrl and Alt together are AltGr; either alone, or Meta, is a shortcut,
    // which enters no text and is asked nothing.
    if thread_id == 0
        || meta
        || ctrl != alt
        || vk == super::worker_pool::VK_PACKET
        || !super::worker_pool::is_typing_key_code(vk)
        || !layout_read_leaves_key_state()
    {
        return None;
    }
    let alt_gr = ctrl && alt;
    // A press with neither is the layout's own mark for the key, which the
    // worker has already and which depends on nothing pending.
    if !shift && !alt_gr {
        return None;
    }
    let hkl = GetKeyboardLayout(thread_id);
    let layout = hkl.0 as isize;
    if let Some(kept) = INPUT_DEAD_KEY_ANSWERS.with(|a| a.borrow().get(layout, vk, shift, alt_gr)) {
        return Some(kept);
    }
    let dead = dead_as_pressed(vk, scan_code, shift, alt_gr, hkl)?;
    INPUT_DEAD_KEY_ANSWERS.with(|a| a.borrow_mut().learn(layout, vk, shift, alt_gr, dead));
    Some(dead)
}

/// `ToUnicodeEx`: the keyboard state is not changed.
const LEAVE_KEY_STATE: u32 = 4;

/// The keyboard layout of the foreground window's thread (`thread_id`), as
/// its handle, and whether Caps Lock is on: what a worker asks the layout
/// with to name the key ([`layout_key_value`]). The layout is 0 where no
/// thread is known. Both are read at the press, so a later switch of layout
/// or of Caps Lock does not rename the key.
///
/// Called on the keyboard hook: two user32 reads, no accessibility call,
/// lock or allocation. The layout itself is not asked here: its answers for
/// every key take far longer than a hook may.
unsafe fn foreground_layout_and_caps_lock(thread_id: u32) -> (i64, bool) {
    // Thread 0 would ask for this thread's own layout, not the window's.
    let layout = if thread_id == 0 {
        0
    } else {
        GetKeyboardLayout(thread_id).0 as isize as i64
    };
    // The low bit of a toggle key's state: Caps Lock is on.
    (layout, GetKeyState(VK_CAPITAL) & 1 != 0)
}

/// How many layouts' answers are kept at once; the oldest goes first.
const LAYOUT_TABLES_KEPT: usize = 8;

/// The answers of the keyboard layouts asked so far, one table a layout
/// ([`fill_layout_answers`]), shared by the workers.
static LAYOUT_TABLES: Mutex<Vec<Box<super::key_value::LayoutAnswers>>> = Mutex::new(Vec::new());

/// What layout `layout` (a layout handle, as a keystroke carries it) gives
/// key `vk` as pressed with `held`, as a keyboard event carries it
/// ([`super::key_value::pressed_param`]): looked up in the order a browser
/// uses in the layout's table of answers.
/// The table is taken the first time the layout is asked about, for every
/// key and combination of modifiers, so a key pressed behind a dead key is
/// named by its own character, whatever accent is pending by then.
///
/// 0, nothing read, where there is no layout, for an injected character (named by the
/// unit it carries), on a Windows that does not honor the flag that leaves
/// the key state ([`layout_read_leaves_key_state`]), and where the layout's
/// answers could not be taken now ([`fill_layout_answers`]).
///
/// Called by a worker, never on the keyboard hook.
fn layout_key_value(layout: i64, vk: u32, held: super::key_value::Held) -> u32 {
    use super::key_value::{pressed_param, LayoutAnswers};
    if layout == 0 || vk == super::worker_pool::VK_PACKET || !layout_read_leaves_key_state() {
        return 0;
    }
    let id = layout as isize;
    let look_up = |tables: &[Box<LayoutAnswers>]| {
        tables
            .iter()
            .find(|table| table.is_of(id))
            .map(|table| pressed_param(held, |with| table.get(id, vk, with)))
    };
    let tables = || LAYOUT_TABLES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(value) = look_up(&tables()) {
        return value;
    }
    // Taken with the lock let go: it is some thousand reads of the layout.
    let mut table = Box::new(LayoutAnswers::new());
    // SAFETY: reads of a layout's tables that leave the keyboard state.
    if !unsafe { fill_layout_answers(HKL(id as *mut core::ffi::c_void), &mut table) } {
        return 0;
    }
    let mut tables = tables();
    if !tables.iter().any(|kept| kept.is_of(id)) {
        if tables.len() >= LAYOUT_TABLES_KEPT {
            tables.remove(0);
        }
        tables.push(table);
    }
    look_up(&tables).unwrap_or(0)
}

/// The lists of the keyboard layouts asked so far: what each accent of a
/// layout makes with each character ([`super::layout_file::Compositions`]),
/// or none for a layout whose list could not be read. Shared by the workers;
/// as many are kept as tables.
type LayoutList = Option<Arc<super::layout_file::Compositions>>;
static LAYOUT_LISTS: Mutex<Vec<(isize, LayoutList)>> = Mutex::new(Vec::new());

/// What layout `layout` (a layout handle, as a keystroke carries it) lists
/// for `accent` and `base` together: the name of a key pressed behind a dead
/// key ([`super::waiting_accents`]). The list is read from the layout's file
/// the first time the layout is asked about ([`read_layout_list`]).
///
/// `None` where the layout lists nothing for the two; [`NoList`] for a
/// layout whose list could not be read: the key is then named
/// `Unidentified`, and the log says once for the layout why.
///
/// Called by a worker, never on the keyboard hook.
fn layout_composed(
    layout: i64,
    accent: super::layout_file::Accent,
    base: char,
) -> Result<Option<super::layout_file::Composed>, NoList> {
    if layout == 0 {
        return Err(NoList);
    }
    let id = layout as isize;
    let lists = || LAYOUT_LISTS.lock().unwrap_or_else(|e| e.into_inner());
    let kept = |lists: &[(isize, LayoutList)]| {
        lists
            .iter()
            .find(|(of, _)| *of == id)
            .map(|(_, list)| list.clone())
    };
    let known = kept(&lists());
    let list = match known {
        Some(list) => list,
        None => {
            // Read with the lock let go: registry reads and a file read.
            let read = match read_layout_list(layout) {
                Ok(list) => Some(Arc::new(list)),
                Err(why) => {
                    eprintln!(
                        "[WindowsCapture] The dead-key list of keyboard layout {:08X} was not \
                         read ({why}): a key an accent may rename is named Unidentified on \
                         this layout.",
                        layout as u32
                    );
                    None
                }
            };
            let mut lists = lists();
            match kept(&lists) {
                Some(list) => list,
                None => {
                    if lists.len() >= LAYOUT_TABLES_KEPT {
                        lists.remove(0);
                    }
                    lists.push((id, read.clone()));
                    read
                }
            }
        }
    };
    list.map(|list| list.asked(accent, base)).ok_or(NoList)
}

/// The registry key that lists the keyboard layouts, one key a layout.
const KEYBOARD_LAYOUTS_KEY: &str = "SYSTEM\\CurrentControlSet\\Control\\Keyboard Layouts";
/// The most layout keys looked through for a `Layout Id`.
const MOST_LAYOUT_KEYS: u32 = 4096;
/// The most bytes read of a layout file. The files shipped with Windows are
/// some thousands of bytes.
const MOST_LAYOUT_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// A string value of a key under `HKEY_LOCAL_MACHINE`; `None` where there is
/// none, it is no string, or it is longer than 259 units.
fn machine_registry_string(key: &str, value: &str) -> Option<String> {
    let wide = |text: &str| text.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (key, value) = (wide(key), wide(value));
    let mut text = [0u16; 260];
    let mut size = std::mem::size_of_val(&text) as u32;
    // SAFETY: two NUL-terminated strings that live across the call, and a
    // buffer of the size stated.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            windows_core::PCWSTR(key.as_ptr()),
            windows_core::PCWSTR(value.as_ptr()),
            RRF_RT_REG_SZ as u32,
            None,
            Some(text.as_mut_ptr().cast()),
            Some(&mut size),
        )
    };
    if status.0 != 0 {
        return None;
    }
    let len = text.iter().position(|&c| c == 0).unwrap_or(text.len());
    String::from_utf16(&text[..len]).ok()
}

/// The name of the layout key whose `Layout Id` value is `id`.
fn layout_key_with_id(id: u16) -> Option<String> {
    let layouts: Vec<u16> = KEYBOARD_LAYOUTS_KEY.encode_utf16().chain(Some(0)).collect();
    let mut key = HKEY::default();
    // SAFETY: a NUL-terminated string that lives across the call, and a
    // handle of this frame to open into.
    let opened = unsafe {
        RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            windows_core::PCWSTR(layouts.as_ptr()),
            None,
            ACCESS_MASK(KEY_READ as u32),
            &mut key,
        )
    };
    if opened.0 != 0 {
        return None;
    }
    /// The status that ends the list of a key's subkeys.
    const NO_MORE_ITEMS: i32 = 259;
    let mut found = None;
    for index in 0..MOST_LAYOUT_KEYS {
        let mut name = [0u16; 64];
        let mut len = name.len() as u32;
        // SAFETY: a buffer of the length stated, and the key opened above.
        let status = unsafe {
            RegEnumKeyExW(
                key,
                index,
                Some(PWSTR(name.as_mut_ptr())),
                &mut len,
                None,
                None,
                None,
                None,
            )
        };
        if status.0 == NO_MORE_ITEMS {
            break;
        }
        // A key that could not be named (a name longer than a layout key's)
        // is none of the ones looked for.
        if status.0 != 0 {
            continue;
        }
        let Some(name) = name
            .get(..len as usize)
            .and_then(|units| String::from_utf16(units).ok())
        else {
            continue;
        };
        let stated =
            machine_registry_string(&format!("{KEYBOARD_LAYOUTS_KEY}\\{name}"), "Layout Id");
        if stated.as_deref().and_then(super::layout_file::layout_id_of) == Some(id) {
            found = Some(name);
            break;
        }
    }
    // SAFETY: the key opened above, closed once.
    unsafe {
        let _ = RegCloseKey(key);
    }
    found
}

/// The system folder, where the keyboard layout files are.
fn system_directory() -> Option<std::path::PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    let mut path = [0u16; 260];
    // SAFETY: a buffer of the length stated.
    let len = unsafe { GetSystemDirectoryW(Some(PWSTR(path.as_mut_ptr())), path.len() as u32) };
    let units = path.get(..len as usize).filter(|units| !units.is_empty())?;
    Some(std::ffi::OsString::from_wide(units).into())
}

/// Read the list of what each accent makes with each character from the
/// file of layout `layout`: the registry names the file for the layout
/// ([`super::layout_file::layout_key_of`]), and it is read from the system
/// folder as bytes ([`super::layout_file::compositions_in`]). The file is
/// never loaded or run, a name that is no plain file name is not followed
/// ([`super::layout_file::is_layout_file_name`]), and no more than
/// [`MOST_LAYOUT_FILE_BYTES`] are read. The error says why no list was read.
fn read_layout_list(layout: i64) -> Result<super::layout_file::Compositions, String> {
    let bytes = read_layout_file(layout)?;
    super::layout_file::compositions_in(&bytes).map_err(|e| format!("its file: {e}"))
}

/// The bytes of the file of layout `layout`, found and read as
/// [`read_layout_list`] states. The error says why none were read.
fn read_layout_file(layout: i64) -> Result<Vec<u8>, String> {
    use super::layout_file::{is_layout_file_name, layout_key_of, LayoutKey};
    use std::io::Read;
    let key = match layout_key_of(layout).ok_or("no layout")? {
        LayoutKey::Named(name) => name,
        LayoutKey::WithLayoutId(id) => {
            layout_key_with_id(id).ok_or("the registry has no layout with its layout id")?
        }
    };
    let file = machine_registry_string(&format!("{KEYBOARD_LAYOUTS_KEY}\\{key}"), "Layout File")
        .ok_or("the registry names no file for it")?;
    if !is_layout_file_name(&file) {
        return Err("the file the registry names is no plain file name".to_string());
    }
    let path = system_directory()
        .ok_or("the system folder is not known")?
        .join(file);
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|opened| {
            opened
                .take(MOST_LAYOUT_FILE_BYTES + 1)
                .read_to_end(&mut bytes)
        })
        .map_err(|e| format!("its file could not be read: {}", e.kind()))?;
    if bytes.len() as u64 > MOST_LAYOUT_FILE_BYTES {
        return Err("its file is too long".to_string());
    }
    Ok(bytes)
}

/// Whether the layouts asked so far make the right Alt AltGr, as their files
/// state it ([`super::layout_file::alt_gr_in`]); none for a layout whose file
/// could not be read. Shared by the workers; as many are kept as tables.
static LAYOUT_ALT_GR: Mutex<Vec<(isize, Option<bool>)>> = Mutex::new(Vec::new());

/// Whether layout `layout` (a layout handle) makes the right Alt AltGr, read
/// from the layout's file the first time the layout is asked about
/// (docent#825). `None` where the file could not be read: the log says once
/// for the layout why.
///
/// Called by a worker, never on the keyboard hook.
fn layout_alt_gr(layout: i64) -> Option<bool> {
    if layout == 0 {
        return None;
    }
    let id = layout as isize;
    let kept = || {
        LAYOUT_ALT_GR
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|(kept, _)| *kept == id)
            .map(|(_, alt_gr)| *alt_gr)
    };
    if let Some(alt_gr) = kept() {
        return alt_gr;
    }
    let read = read_layout_file(layout).and_then(|bytes| {
        super::layout_file::alt_gr_in(&bytes).map_err(|e| format!("its file: {e}"))
    });
    let alt_gr = match read {
        Ok(alt_gr) => Some(alt_gr),
        Err(why) => {
            eprintln!(
                "[WindowsCapture] Whether keyboard layout {:08X} has AltGr was not read \
                 ({why}): on this layout AltGr is known only by the Ctrl Windows sends \
                 with it.",
                layout as u32
            );
            None
        }
    };
    let mut kept = LAYOUT_ALT_GR.lock().unwrap_or_else(|e| e.into_inner());
    if !kept.iter().any(|(k, _)| *k == id) {
        if kept.len() == LAYOUT_TABLES_KEPT {
            kept.remove(0);
        }
        kept.push((id, alt_gr));
    }
    alt_gr
}

/// Take the answers of every keyboard layout loaded now, once for the
/// process and on a thread of its own, so that the first key pressed on a
/// layout finds its table there. A layout loaded later is asked at its first
/// key ([`layout_key_value`]).
fn warm_layout_tables() {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        let _ = thread::Builder::new()
            .name("docent-layout-tables".into())
            .spawn(|| {
                // SAFETY: the list is read into a buffer of the size the
                // first call reports.
                let layouts = unsafe {
                    let mut loaded = vec![HKL::default(); GetKeyboardLayoutList(0, None) as usize];
                    let n = GetKeyboardLayoutList(loaded.len() as i32, Some(loaded.as_mut_ptr()));
                    loaded.truncate(n.max(0) as usize);
                    loaded
                };
                for hkl in layouts.into_iter().take(LAYOUT_TABLES_KEPT) {
                    // Asking about any key takes the layout's table.
                    let _ = layout_key_value(
                        hkl.0 as isize as i64,
                        0x20,
                        super::key_value::Held::default(),
                    );
                }
            });
    });
}

/// The virtual-key code of Caps Lock.
const VK_CAPITAL: i32 = 0x14;

/// Take layout `hkl`'s answer for every key code and combination of Shift,
/// Ctrl, Alt and Caps Lock into `answers`, and say whether they were taken.
/// Each is `ToUnicodeEx` on a keyboard state that holds those modifiers and
/// nothing else, with the flag that leaves the keyboard state as it is, read
/// as [`super::key_value::layout_answer`] states: the way a browser builds
/// its own table for a layout.
///
/// An answer depends on an accent already pending, so the answers are taken
/// only while none is ([`layout_has_no_accent_pending`], checked before the
/// first key code and after each, since the person can type a dead key while
/// the answers are taken); otherwise the table is left holding nothing, to be
/// taken at a later press.
///
/// It is some thousand reads of the layout (measured at 450 ms on a test
/// machine), so it is never called on the keyboard hook.
unsafe fn fill_layout_answers(hkl: HKL, answers: &mut super::key_value::LayoutAnswers) -> bool {
    if hkl.0.is_null() {
        return false;
    }
    let ask = |vk: u32, held: super::key_value::Held| {
        let mut state = [0u8; 256];
        if held.shift {
            state[0x10] = 0x80;
        }
        if held.ctrl {
            state[0x11] = 0x80;
        }
        if held.alt {
            state[0x12] = 0x80;
        }
        if held.caps_lock {
            state[VK_CAPITAL as usize] = 0x01;
        }
        let mut entered = [0u16; 8];
        let answered = ToUnicodeEx(
            vk,
            0,
            state.as_ptr(),
            windows_core::PWSTR(entered.as_mut_ptr()),
            entered.len() as i32,
            LEAVE_KEY_STATE,
            Some(hkl),
        );
        super::key_value::layout_answer(answered, entered[0])
    };
    answers.fill(hkl.0 as isize, ask, || layout_has_no_accent_pending(hkl))
}

/// Whether no accent of a dead key is pending for `hkl` right now: the layout
/// answers Enter with the one carriage return. With an accent pending it
/// answers with the accent as well, or with something else.
unsafe fn layout_has_no_accent_pending(hkl: HKL) -> bool {
    let state = [0u8; 256];
    let mut entered = [0u16; 8];
    let answer = ToUnicodeEx(
        0x0D,
        0x1C,
        state.as_ptr(),
        windows_core::PWSTR(entered.as_mut_ptr()),
        entered.len() as i32,
        LEAVE_KEY_STATE,
        Some(hkl),
    );
    answer == 1 && entered[0] == 0x0D
}

/// What layout `hkl` answers for the key with Shift or AltGr held: whether it
/// is a dead key, and the accent it names for one. `None` for no layout, and where an accent is pending before
/// or after the question, since the answer then says what the key does to
/// that accent and not what the key is.
unsafe fn dead_as_pressed(
    vk: u32,
    scan_code: u32,
    shift: bool,
    alt_gr: bool,
    hkl: HKL,
) -> Option<super::held_keys::AsPressed> {
    use super::held_keys::AsPressed;
    if hkl.0.is_null() || !layout_has_no_accent_pending(hkl) {
        return None;
    }
    let mut state = [0u8; 256];
    if shift {
        state[0x10] = 0x80;
    }
    if alt_gr {
        state[0x11] = 0x80;
        state[0x12] = 0x80;
    }
    let mut entered = [0u16; 8];
    // A negative answer is a dead key, with its accent in the buffer.
    let answer = ToUnicodeEx(
        vk,
        scan_code,
        state.as_ptr(),
        windows_core::PWSTR(entered.as_mut_ptr()),
        entered.len() as i32,
        LEAVE_KEY_STATE,
        Some(hkl),
    );
    let read = if answer < 0 {
        AsPressed::DeadKey { accent: entered[0] }
    } else {
        AsPressed::NoDeadKey
    };
    layout_has_no_accent_pending(hkl).then_some(read)
}

/// The character `vk` enters with no modifier on keyboard layout `hkl`, with
/// the dead-key flag in bit 31, as `MapVirtualKeyExW(MAPVK_VK_TO_CHAR)` gives
/// it (0 where the layout gives none). The read takes no key-state array: it
/// answers with the key's own character on the layout's base table, never
/// what the modifiers held at the keypress make of it, and it touches no
/// dead-key state, so a dead key pressed before it still composes with the
/// next key.
unsafe fn layout_char(vk: u32, hkl: HKL) -> u32 {
    if hkl.0.is_null() {
        return 0;
    }
    MapVirtualKeyExW(vk, MAPVK_VK_TO_CHAR as u32, Some(hkl))
}

// ---------------------------------------------------------------------------
// UIA element resolution helpers (used by WindowsAccessibilityBackend)
// ---------------------------------------------------------------------------

/// Map a Windows `UIA_*ControlTypeId` numeric value to a human-readable tag.
///
/// The IDs are defined by Microsoft and are stable across Windows versions.
/// This is the Windows implementation of the per-platform control-type → tag
/// mapping; the platform-agnostic `element_mapping` module consumes the
/// resulting string via `NativeElementProperties::tag`.
/// See: <https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-controltype-ids>
pub(crate) fn control_type_name(id: i32) -> &'static str {
    match id {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50027 => "Thumb",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50034 => "Header",
        50035 => "HeaderItem",
        50036 => "Table",
        50037 => "TitleBar",
        50038 => "Separator",
        50039 => "SemanticZoom",
        50040 => "AppBar",
        _ => "Unknown",
    }
}

/// Cap on the nodes the search of a window for editable regions may return:
/// every node that may be editable, each then judged by what it reports. A
/// window with more is not searched through: nothing then shows which of the
/// chain's nodes hold one, and a name is withheld only where what the chain
/// itself reports says so.
const MAX_SEARCH_HITS: i32 = 1024;

/// Cap on the editable nodes among them, each of which is followed up to the
/// chain. A window with more is not searched through either.
const MAX_EDITABLE_HITS: usize = 256;

/// Convert a UIA element to an `ElementDescription` using the element mapping
/// module, INCLUDING measured locator match statistics (docent#139) and the
/// search of its window for editable regions, which decides the names that
/// are written. This is the worker path: both add bounded work (one search of
/// the window for the statistics and one for the regions, each with a capped
/// scan) and must never run inside the low-level input hook — hook code uses
/// [`uia_element_to_description_unmeasured`] instead.
pub(crate) unsafe fn uia_element_to_description(
    uia: &IUIAutomation,
    element: &IUIAutomationElement,
) -> Option<ElementDescription> {
    describe_in_view(uia, element, UiaView::Control)
}

/// The UI Automation view an element is described in: its tree path walked
/// and its locator candidates counted in it (locator resolution, desktop).
/// The Control view for every element but a scroll's container, which the
/// Raw view holds where the Control view leaves it out (desktop DCP-13).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UiaView {
    Control,
    Raw,
}

/// The window searches of every worker, for [`describe_in_view`]: the last
/// one kept ([`RegionMemo`]) and those running ([`SearchHandOff`]), with the
/// signal a description waiting on a running search is woken by.
#[derive(Default)]
struct RegionSearches {
    memo: RegionMemo,
    running: SearchHandOff,
    costs: SearchCosts,
}

static REGION_SEARCHES: std::sync::LazyLock<(
    std::sync::Mutex<RegionSearches>,
    std::sync::Condvar,
)> = std::sync::LazyLock::new(Default::default);

/// The longest a description waits on a search of the same path running in
/// another worker before it searches itself.
const SEARCH_WAIT: Duration = Duration::from_secs(5);

/// The longest the typing worker's description of a key, a value change or
/// a selection a key made, or a focus change's description keys take their
/// element from, waits on such a search ([`AfterWait::KeepEarly`]):
/// the keys behind it wait too, and a dialog a key closes is gone before a
/// long search ends.
const TYPING_SEARCH_WAIT: Duration = Duration::from_millis(150);

thread_local! {
    /// Set while the typing worker settles a marked element
    /// ([`AccessibilityBackend::settle_marked`]) or describes a selection a
    /// key made, and while a worker describes a focus change keys take their
    /// element from ([`AccessibilityBackend::bounded`],
    /// [`AccessibilityBackend::bounded_for_focus`]): its descriptions wait on
    /// a running search for [`TYPING_SEARCH_WAIT`] only.
    static WAIT_BOUNDED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Set with [`WAIT_BOUNDED`] for a focus change's description: a search
    /// it may not wait for is handed on in any window, not only in one whose
    /// search cost is not known.
    static HAND_ON_ALWAYS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// [`HAND_ON_ALWAYS`] set for as long as it lives, put back as it was on
/// drop.
struct HandOnAlways {
    before: bool,
}

impl HandOnAlways {
    fn set() -> Self {
        HandOnAlways {
            before: HAND_ON_ALWAYS.with(|always| always.replace(true)),
        }
    }
}

impl Drop for HandOnAlways {
    fn drop(&mut self) {
        HAND_ON_ALWAYS.with(|always| always.set(self.before));
    }
}

/// [`WAIT_BOUNDED`] set for as long as it lives, put back as it was on drop
/// (also on a panic the worker catches).
struct WaitBounded {
    before: bool,
}

impl WaitBounded {
    fn set() -> Self {
        WaitBounded {
            before: WAIT_BOUNDED.with(|bounded| bounded.replace(true)),
        }
    }
}

impl Drop for WaitBounded {
    fn drop(&mut self) {
        WAIT_BOUNDED.with(|bounded| bounded.set(self.before));
    }
}

/// A search handed on by a description that may not wait for it
/// ([`SearchTaken::KeepEarly`]): the element whose window is searched, and
/// that window's top-level handle.
struct HandedSearch(AgileElement, i64);

/// The thread that runs the searches handed on ([`hand_on_search`]).
static SEARCH_HELPER: Mutex<Option<mpsc::Sender<HandedSearch>>> = Mutex::new(None);

/// Hand the search of `element`'s window to a thread of its own, which
/// describes the element with the search and keeps what it found for the
/// descriptions after (`RegionMemo`, `SearchCosts`). An element that cannot
/// be used from another thread is not handed on.
unsafe fn hand_on_search(element: &IUIAutomationElement, window_handle: i64) {
    let Some(agile) = AgileElement::of(element) else {
        return;
    };
    let Ok(mut helper) = SEARCH_HELPER.lock() else {
        return;
    };
    let handed = HandedSearch(agile, input_root_of(window_handle));
    // A helper that has ended (it could not start, or its apartment or
    // client failed) is started again once for this search.
    let handed = match helper.as_ref() {
        Some(sender) => match sender.send(handed) {
            Ok(()) => return,
            Err(mpsc::SendError(handed)) => handed,
        },
        None => handed,
    };
    let sender = spawn_search_helper();
    let _ = sender.send(handed);
    *helper = Some(sender);
}

/// The search helper's thread, with its own apartment and client. Of the
/// searches handed on while it was busy, it runs only the latest of each
/// window.
fn spawn_search_helper() -> mpsc::Sender<HandedSearch> {
    let (sender, receiver) = mpsc::channel::<HandedSearch>();
    let _ = std::thread::Builder::new()
        .name("docent-search-helper".into())
        .spawn(move || unsafe {
            let Some(_apartment) = CoInitializeEx(None, COINIT_MULTITHREADED as u32)
                .ok()
                .ok()
                .map(|()| ComApartment)
            else {
                return;
            };
            let Ok(uia) = searching_client() else {
                return;
            };
            while let Ok(first) = receiver.recv() {
                let mut handed = vec![first];
                while let Ok(more) = receiver.try_recv() {
                    handed.push(more);
                }
                let mut windows: Vec<i64> = Vec::new();
                for HandedSearch(AgileElement(element), root) in handed.into_iter().rev() {
                    if windows.contains(&root) {
                        continue;
                    }
                    windows.push(root);
                    // A panic in one search leaves the helper running for
                    // the next.
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        describe_in_view(&uia, &element, UiaView::Control)
                    }));
                }
            }
        });
    sender
}

/// What a description takes of its window's search ([`region_search_taken`]).
enum SearchTaken {
    /// A kept search, or what a search of the same path handed over.
    Found((HeldRegions, TextsBeside)),
    /// It searches, registered under the token where its path has one.
    Search(Option<u64>),
    /// A search of its path still runs past a bounded wait, or the
    /// window's search cost is not known to be within that wait: the
    /// description is made of the element's own reads, no name written but
    /// the window's title. `hand_on`: no search of the path runs, and one is
    /// handed to another thread ([`hand_on_search`]).
    KeepEarly { hand_on: bool },
}

fn region_searches() -> std::sync::MutexGuard<'static, RegionSearches> {
    REGION_SEARCHES
        .0
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A registered search ([`SearchTurn::Search`]) that is abandoned, and its
/// waiters woken, unless it finishes.
struct RunningSearch {
    token: Option<u64>,
    done: bool,
}

impl Drop for RunningSearch {
    fn drop(&mut self) {
        if !self.done {
            region_searches().running.abandon(self.token);
            REGION_SEARCHES.1.notify_all();
        }
    }
}

/// What a description takes of its window's search: one kept, one a worker
/// running a search of the same path hands over, or the token it searches
/// under, registered; a description bounded for the keys
/// ([`WAIT_BOUNDED`]) that still finds the search running after its wait,
/// or whose window's last search is not known to have taken less
/// ([`SearchCosts`]), is made of the element's own reads ([`after_wait`]);
/// in the second case the search is handed to another thread
/// ([`hand_on_search`]).
fn region_search_taken(chain: &[ChainNode], view: u8, window: i64) -> SearchTaken {
    let bounded = WAIT_BOUNDED.with(std::cell::Cell::get);
    let wait = if bounded {
        TYPING_SEARCH_WAIT
    } else {
        SEARCH_WAIT
    };
    let mut searches = region_searches();
    loop {
        let current = WINDOW_CHANGES
            .lock()
            .ok()
            .and_then(|changes| changes.current(window));
        if let Some(found) = searches
            .memo
            .found_marked(chain, view, Instant::now(), current)
        {
            return SearchTaken::Found(found);
        }
        match searches.running.turn(chain, view, Instant::now()) {
            SearchTurn::Search { token } => {
                // A description bounded for the keys does not start a search
                // of a window whose search cost is not known to be within its
                // wait: the keys behind it would wait on that search.
                if bounded && !searches.costs.may_search_within(window, wait) {
                    searches.running.abandon(token);
                    REGION_SEARCHES.1.notify_all();
                    // Handed on where the cost is not known, or for a focus
                    // change (one search per focus change, the helper keeping
                    // the latest per window): a key's own description in a
                    // window known to be slow leaves it to the descriptions
                    // that may wait, as a value change drops the kept search
                    // at every key.
                    return SearchTaken::KeepEarly {
                        hand_on: !searches.costs.known(window)
                            || HAND_ON_ALWAYS.with(std::cell::Cell::get),
                    };
                }
                return SearchTaken::Search(token);
            }
            SearchTurn::Wait { token } => {
                let (guard, _) = REGION_SEARCHES
                    .1
                    .wait_timeout_while(searches, wait, |searches| searches.running.running(token))
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                searches = guard;
                let handed = searches.running.handed(token);
                let still_running = searches.running.running(token);
                match after_wait(handed.is_some(), still_running, bounded) {
                    AfterWait::Take => {
                        if let Some(found) = handed {
                            return SearchTaken::Found(found);
                        }
                    }
                    AfterWait::KeepEarly => return SearchTaken::KeepEarly { hand_on: false },
                    AfterWait::SearchBeside => {
                        return SearchTaken::Search(searches.running.start(
                            chain,
                            view,
                            Instant::now(),
                        ));
                    }
                    AfterWait::AskAgain => {}
                }
            }
        }
    }
}

/// [`uia_element_to_description`] in `view`.
unsafe fn describe_in_view(
    uia: &IUIAutomation,
    element: &IUIAutomationElement,
    view: UiaView,
) -> Option<ElementDescription> {
    let Gathered {
        mut props,
        control_type_id,
        window_root,
        window_handle,
        label,
    } = gather_native_properties(uia, element, view, timing::ExtraReads::Always);
    // The window is searched for the editable regions beside the element;
    // the element's own region is told by its own text. A search made for the
    // same path within its time is taken again (typing describes its field
    // at every key).
    let searched = searches_for_regions(
        window_handle,
        &get_class_name(HWND(window_handle as isize as *mut _)),
    );
    if let Some(root) = window_root.as_ref().filter(|_| searched) {
        let view_key = view as u8;
        let now = Instant::now();
        // The search is kept per window until a change in it drops it
        // ([`WindowChanges`]); a field that is a window of its own keeps it
        // through its own value changes.
        let window = window_handle;
        let found = region_search_taken(&props.chain, view_key, window);
        let (regions, texts) = match found {
            SearchTaken::Found(found) => found,
            // The element's own reads stand: no name written but the
            // window's title.
            SearchTaken::KeepEarly { hand_on } => {
                if hand_on {
                    hand_on_search(element, window_handle);
                }
                record_field_ancestors(window_handle, nodes_above_a_field(&props));
                return Some(map_element_unsettled(props, window_handle));
            }
            SearchTaken::Search(token) => {
                let own_field = element
                    .CurrentNativeWindowHandle()
                    .map(|handle| handle.0 as i64)
                    .unwrap_or(0);
                let mark = WINDOW_CHANGES
                    .lock()
                    .ok()
                    .map(|mut changes| changes.mark(window, own_field));
                let mut running = RunningSearch { token, done: false };
                let started = Instant::now();
                let (regions, texts) = search_held_regions(
                    uia,
                    root,
                    &props.chain,
                    props.window_root_offset,
                    view,
                    Some(element),
                    window_handle,
                );
                {
                    let mut searches = region_searches();
                    searches.costs.record(window, started.elapsed());
                    searches.memo.keep_marked(
                        &props.chain,
                        view_key,
                        now,
                        regions.clone(),
                        texts.clone(),
                        mark,
                    );
                    searches
                        .running
                        .finish(token, regions.clone(), texts.clone());
                }
                running.done = true;
                REGION_SEARCHES.1.notify_all();
                (regions, texts)
            }
        };
        props.held_regions = regions;
        props.texts_beside = texts;
    }
    record_field_ancestors(window_handle, nodes_above_a_field(&props));
    if let Some(label) = &label {
        if !props.label.in_chain && !props.label.editable {
            props.label.holds_editable = holds_editable_region(uia, label);
        }
    }
    if let Some(root) = window_root {
        props.measurements = measure_candidates(uia, &root, element, control_type_id, &props, view);
    }
    Some(map_element(&props))
}

/// Convert a UIA element to an `ElementDescription` WITHOUT measuring match
/// statistics and without searching its window for editable regions —
/// candidate values only, pairs absent (the schema's "not measured"), and no
/// name written but the window's title. Used by the click pre-capture's
/// describers, which the low-level mouse hook waits on for at most a budget
/// below the system's hook timeout (DCP-1): `FindAll` traversals would spend
/// that budget, so they are off-limits there. The description carries the
/// properties it was mapped from, and the worker that takes the click searches
/// the window and maps it again ([`settle_pre_captured`]). The text-range
/// reads are made only while `reads` allows them ([`timing::ExtraReads`]).
pub(crate) unsafe fn uia_element_to_description_unmeasured(
    uia: &IUIAutomation,
    element: &IUIAutomationElement,
    reads: timing::ExtraReads,
) -> Option<ElementDescription> {
    let Gathered {
        props,
        window_handle,
        ..
    } = gather_native_properties(uia, element, UiaView::Control, reads);
    Some(map_element_unsettled(props, window_handle))
}

/// What [`gather_native_properties`] read of an element.
struct Gathered {
    props: NativeElementProperties,
    /// The raw control-type id (measurement conditions match on it).
    control_type_id: i32,
    /// The top-level window element (the measurement and search scope), when
    /// resolvable.
    window_root: Option<IUIAutomationElement>,
    /// The top-level window handle (`0` when none resolved).
    window_handle: i64,
    /// The element the LabeledBy relation names, when there is one.
    label: Option<IUIAutomationElement>,
}

/// Read every native property the element description needs (docent#138:
/// the original six plus ClassName, FrameworkId, LabeledBy-name, and the
/// provider-reported set ordinals), plus the chain of nodes leading to the
/// element, annotated with the window-root position and with which nodes
/// their providers report editable. Runs no traversal: what the chain's nodes
/// hold beside the chain, and what the labelling element holds, is left
/// unknown for the caller to search for. The chain is walked in `view`.
unsafe fn gather_native_properties(
    uia: &IUIAutomation,
    element: &IUIAutomationElement,
    view: UiaView,
    reads: timing::ExtraReads,
) -> Gathered {
    let control_type_id = get_i32_property(element, UIA_ControlTypePropertyId);
    let automation_id = get_string_property(element, UIA_AutomationIdPropertyId);
    let localized_type = get_string_property(element, UIA_LocalizedControlTypePropertyId);
    let value = value_held(element);
    // Asked without the property's default (which is read-only): no answer
    // reads as a value a person can enter, so its text is left out.
    let value_read_only = value.is_some() && value_read_only_reported(element);
    let is_password = get_is_password(element);
    let is_text_field = control_type_id == UIA_EditControlTypeId.0;
    let class_name = get_string_property(element, UIA_ClassNamePropertyId);
    let framework_id = get_string_property(element, UIA_FrameworkIdPropertyId);
    let position_in_set = get_i32_property(element, UIA_PositionInSetPropertyId);
    let size_of_set = get_i32_property(element, UIA_SizeOfSetPropertyId);
    let level = get_i32_property(element, UIA_LevelPropertyId);

    let (chain, window_root_offset, window_root, window_handle, language) =
        build_tree_path_with_root(uia, element, view, reads);
    // The name the chain read for the element itself: one read, so the
    // element's name and its segment never differ.
    let name = chain
        .last()
        .map(|node| node.name.clone())
        .unwrap_or_default();

    let label = labelling_element(element);
    let (labeled_by, label_facts) = match &label {
        Some(label) => label_facts(uia, label, &chain, reads),
        None => Default::default(),
    };

    // The process that provides the element; no answer reads as none.
    let process_id = element
        .CurrentProcessId()
        .ok()
        .and_then(|id| u32::try_from(id).ok())
        .unwrap_or(0);

    let props = NativeElementProperties {
        process_id,
        top_level_window: window_handle,
        tag: control_type_name(control_type_id).to_string(),
        automation_id,
        name,
        localized_control_type: localized_type,
        is_password,
        is_text_field,
        value,
        value_read_only,
        chain,
        held_regions: Default::default(),
        texts_beside: Default::default(),
        class_name,
        framework_id,
        language,
        labeled_by,
        label: label_facts,
        position_in_set,
        size_of_set,
        level,
        window_root_offset,
        measurements: Default::default(),
    };
    // An editable node above the element whose value is its own text is its
    // own region (a combo box with its edit field); the values read with the
    // chain are dropped here.
    let mut props = props;
    mark_own_region(&mut props);
    Gathered {
        props,
        control_type_id,
        window_root,
        window_handle,
        label,
    }
}

// ---------------------------------------------------------------------------
// Editable regions: what a node reports, and what the nodes of a chain hold
// ---------------------------------------------------------------------------

/// The cache request the chain's nodes are fetched with: everything the walk
/// reads of a node, so that a node costs one round trip. `None` when the
/// request cannot be built whole; the walk then asks each property on its own.
unsafe fn node_cache_request(
    uia: &IUIAutomation,
    view: UiaView,
) -> Option<IUIAutomationCacheRequest> {
    let request = uia.CreateCacheRequest().ok()?;
    // A request filters to the Control view unless told otherwise; a node of
    // the Raw view the Control view leaves out is fetched in the Raw view.
    if view == UiaView::Raw {
        request
            .SetTreeFilter(&uia.RawViewCondition().ok()?)
            .ok()
            .ok()?;
    }
    for property in [
        UIA_ControlTypePropertyId,
        UIA_NamePropertyId,
        UIA_NativeWindowHandlePropertyId,
        UIA_CulturePropertyId,
        UIA_RuntimeIdPropertyId,
        UIA_IsPasswordPropertyId,
        UIA_IsValuePatternAvailablePropertyId,
        UIA_ValueIsReadOnlyPropertyId,
        UIA_ValueValuePropertyId,
        UIA_IsTextPatternAvailablePropertyId,
    ] {
        request.AddProperty(property).ok().ok()?;
    }
    Some(request)
}

/// What the walk reads of one node.
struct NodeFacts {
    control_type_id: i32,
    name: String,
    native_handle: i32,
    /// The Culture property's locale identifier; 0 when none is reported.
    locale: u32,
    runtime_id: Vec<i32>,
    is_password: bool,
    /// `None` for a node with no Value pattern, else the provider's answer
    /// whether the value is read-only (`None` inside: it gave none).
    value: Option<Option<bool>>,
    /// The value itself, for a node with a Value pattern: compared with the
    /// element's own text ([`mark_own_region`]) and then dropped.
    value_text: Option<String>,
    has_text_pattern: bool,
}

/// Read a node's facts: from its cache when it was fetched with
/// [`node_cache_request`] (`cached`), else asked of the provider now. Total:
/// a failed read is no answer.
unsafe fn node_facts(node: &IUIAutomationElement, cached: bool) -> NodeFacts {
    let read = |property: PROPERTYID, ignore_default: bool| -> Option<Variant> {
        let answer = match (cached, ignore_default) {
            (true, false) => node.GetCachedPropertyValue(property),
            (true, true) => node.GetCachedPropertyValueEx(property, true),
            (false, false) => node.GetCurrentPropertyValue(property),
            (false, true) => node.GetCurrentPropertyValueEx(property, true),
        };
        answer.ok().map(|v| Variant::from_raw(v))
    };
    let number = |property: PROPERTYID| -> i32 {
        read(property, false).and_then(|v| v.as_i32()).unwrap_or(0)
    };
    let has_value_pattern = read(UIA_IsValuePatternAvailablePropertyId, false)
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_password = is_password_value(read(UIA_IsPasswordPropertyId, false).as_ref());
    NodeFacts {
        control_type_id: number(UIA_ControlTypePropertyId),
        name: read(UIA_NamePropertyId, false)
            .and_then(|v| {
                v.as_bstr()
                    .filter(|b| !b.is_empty())
                    .map(|b| String::from_utf16_lossy(b))
            })
            .unwrap_or_default(),
        native_handle: number(UIA_NativeWindowHandlePropertyId),
        locale: number(UIA_CulturePropertyId) as u32,
        runtime_id: read(UIA_RuntimeIdPropertyId, false)
            .and_then(|v| v.as_i32_array())
            .unwrap_or_default(),
        is_password,
        // Asked without the property's default, which is read-only.
        value: has_value_pattern
            .then(|| read(UIA_ValueIsReadOnlyPropertyId, true).and_then(|v| v.as_bool())),
        // A password field's value is not taken, nor asked of the provider
        // where the node was not fetched with a cache.
        value_text: (has_value_pattern && !is_password)
            .then(|| {
                read(UIA_ValueValuePropertyId, true)
                    .and_then(|v| v.as_bstr().map(|b| String::from_utf16_lossy(b)))
            })
            .flatten(),
        has_text_pattern: read(UIA_IsTextPatternAvailablePropertyId, false)
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    }
}

/// The read-only answer of a text range, decided in this one place over the
/// `IsReadOnly` text attribute's value: a `VT_BOOL` reads as itself; the
/// reserved mixed-attribute value (`mixed`) reads as mixed; anything else —
/// the reserved not-supported value, a value of another type, no answer —
/// reads as not supported, which [`editability`] takes for editable.
/// The `text_read_only_answer_*` unit tests pin each case.
fn text_read_only_answer(answer: Option<&Variant>, mixed: Option<&IUnknown>) -> TextReadOnly {
    let Some(answer) = answer else {
        return TextReadOnly::NotSupported;
    };
    match answer.as_bool() {
        Some(true) => TextReadOnly::ReadOnly,
        Some(false) => TextReadOnly::Editable,
        None => match (answer.as_unknown(), mixed) {
            (Some(got), Some(mixed)) if got.as_raw() == mixed.as_raw() => TextReadOnly::Mixed,
            _ => TextReadOnly::NotSupported,
        },
    }
}

/// Ask a node that reports a TextPattern whether its document range is
/// read-only. Three calls to the provider; any that fails is no answer.
unsafe fn text_read_only(uia: &IUIAutomation, node: &IUIAutomationElement) -> TextReadOnly {
    let answer = node
        .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
        .ok()
        .and_then(|pattern| pattern.DocumentRange().ok())
        .and_then(|range| range.GetAttributeValue(UIA_IsReadOnlyAttributeId).ok())
        .map(|v| Variant::from_raw(v));
    let mixed = uia.ReservedMixedAttributeValue().ok();
    text_read_only_answer(answer.as_ref(), mixed.as_ref())
}

/// What a node's provider reports of its editability ([`editability`]). The
/// text range is asked only where the password answer, the control type and
/// the value answer do not already say the node is editable, and only while
/// `reads` allows it: past that, a node with a text pattern is not asked, and
/// its answer reads as not supported, which is editable.
unsafe fn node_editability(
    uia: &IUIAutomation,
    node: &IUIAutomationElement,
    facts: &NodeFacts,
    reads: timing::ExtraReads,
) -> Editability {
    let is_text_field = facts.control_type_id == UIA_EditControlTypeId.0;
    if editability(facts.is_password, is_text_field, facts.value, None) == Editability::Editable {
        return Editability::Editable;
    }
    let text = facts.has_text_pattern.then(|| {
        if reads.allowed_at(Instant::now()) {
            text_read_only(uia, node)
        } else {
            TextReadOnly::NotSupported
        }
    });
    editability(facts.is_password, is_text_field, facts.value, text)
}

/// The element a LabeledBy relation names. The property's VARIANT wraps an
/// `IUIAutomationElement` behind `IUnknown`; any failure along the way is no
/// label.
unsafe fn labelling_element(element: &IUIAutomationElement) -> Option<IUIAutomationElement> {
    property_value(element, UIA_LabeledByPropertyId).and_then(|v| {
        v.as_unknown()
            .and_then(|unk| unk.cast::<IUIAutomationElement>().ok())
    })
}

/// The labelling element's name, and where it stands: whether it is a node of
/// the element's chain (it then holds the element) and whether it is itself
/// editable. A label whose identity cannot be read counts as a node of the
/// chain: nothing shows it is an element of its own. What it holds is left
/// unknown (a traversal, which the caller runs where it may).
unsafe fn label_facts(
    uia: &IUIAutomation,
    label: &IUIAutomationElement,
    chain: &[ChainNode],
    reads: timing::ExtraReads,
) -> (String, LabelFacts) {
    let facts = node_facts(label, false);
    let in_chain =
        facts.runtime_id.is_empty() || chain.iter().any(|node| node.runtime_id == facts.runtime_id);
    let label_facts = LabelFacts {
        in_chain,
        editable: node_editability(uia, label, &facts, reads) != Editability::NotEditable,
        holds_editable: None,
    };
    (facts.name, label_facts)
}

/// The condition matching every node that may be editable: a password field,
/// a text field (the Edit control type), a Value pattern or a TextPattern.
/// Whether a node it matches is editable is then decided node by node
/// ([`node_editability`]), from the same answers the chain's nodes are read
/// by: the condition itself asks for no read-only answer, which a property
/// condition would compare with the property's default where the provider
/// gave none.
unsafe fn may_be_editable_condition(uia: &IUIAutomation) -> Option<IUIAutomationCondition> {
    let is_true = |property: PROPERTYID| {
        uia.CreatePropertyCondition(property, Variant::from(true).as_raw())
            .ok()
    };
    let password = is_true(UIA_IsPasswordPropertyId)?;
    let text_field = uia
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            Variant::from(UIA_EditControlTypeId.0).as_raw(),
        )
        .ok()?;
    let has_value = is_true(UIA_IsValuePatternAvailablePropertyId)?;
    let has_text = is_true(UIA_IsTextPatternAvailablePropertyId)?;
    let field = uia.CreateOrCondition(&password, &text_field).ok()?;
    let pattern = uia.CreateOrCondition(&has_value, &has_text).ok()?;
    uia.CreateOrCondition(&field, &pattern).ok()
}

/// The nodes in `scope`'s subtree (`scope` itself included or not, as
/// `tree_scope` says) that are editable, as a whole or in part, each fetched
/// with its facts cached where `request` is given. `None` when the search
/// failed, returned more nodes than [`MAX_SEARCH_HITS`], or found more
/// editable ones than [`MAX_EDITABLE_HITS`].
unsafe fn editable_nodes_in(
    uia: &IUIAutomation,
    scope: &IUIAutomationElement,
    tree_scope: super::win32_bindings::TreeScope,
    request: Option<&IUIAutomationCacheRequest>,
) -> Option<Vec<IUIAutomationElement>> {
    let condition = may_be_editable_condition(uia)?;
    let found = match request {
        Some(request) => scope.FindAllBuildCache(tree_scope, &condition, request),
        None => scope.FindAll(tree_scope, &condition),
    }
    .ok()?;
    let count = found.Length().ok()?;
    if count > MAX_SEARCH_HITS {
        return None;
    }
    let mut editable = Vec::new();
    for i in 0..count {
        let node = found.GetElement(i).ok()?;
        let facts = node_facts(&node, request.is_some());
        if node_editability(uia, &node, &facts, timing::ExtraReads::Always)
            != Editability::NotEditable
        {
            if editable.len() == MAX_EDITABLE_HITS {
                return None;
            }
            editable.push(node);
        }
    }
    Some(editable)
}

/// A UI Automation client for a thread that describes elements and searches
/// windows, with [`UIA_CALL_TIMEOUT`] as the limit of each of its calls. The
/// limit is the client's own, so every call made through it ends by then;
/// where the system has no such setting its own limit stands.
unsafe fn searching_client() -> windows_core::Result<IUIAutomation> {
    let uia: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_ALL as u32)
        .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL as u32))?;
    if let Ok(timed) = uia.cast::<IUIAutomation2>() {
        let _ = timed.SetTransactionTimeout(UIA_CALL_TIMEOUT.as_millis() as u32);
    }
    Ok(uia)
}

/// Whether `element` holds an editable region: an editable node below it.
/// `None` when the search did not complete.
unsafe fn holds_editable_region(
    uia: &IUIAutomation,
    element: &IUIAutomationElement,
) -> Option<bool> {
    let request = node_cache_request(uia, UiaView::Control);
    editable_nodes_in(uia, element, TreeScope_Descendants, request.as_ref())
        .map(|nodes| !nodes.is_empty())
}

/// Search the window for editable regions and find, for the chain of an
/// element, the innermost of its nodes that holds one: ONE `FindAll` over the
/// window root, then a walk from each editable node up `view`, the view the
/// chain was walked in, which [`held_regions_found`] matches against the
/// chain. [`HeldRegions::Unknown`] — nothing is then known — when the search
/// failed or found more nodes than its caps, and wherever
/// [`held_regions_found`] says so.
///
/// No name is read here: the result carries no renamed node.
unsafe fn search_held_regions(
    uia: &IUIAutomation,
    window_root: &IUIAutomationElement,
    chain: &[ChainNode],
    window_root_offset: Option<usize>,
    view: UiaView,
    element: Option<&IUIAutomationElement>,
    window_handle: i64,
) -> (HeldRegions, TextsBeside) {
    // Nothing a search could find would be matched: no call is made.
    if window_root_offset.is_none() {
        return (HeldRegions::Unknown, TextsBeside::default());
    }
    // The search's own end ([`SEARCH_END`]): past it no further call starts.
    let began = Instant::now();
    let ended = || began.elapsed() >= SEARCH_END;
    // The editable nodes are found in the Control view, and each is walked up
    // in the chain's view, so a node of the Raw view the Control view leaves
    // out is reached too. Both requests or neither: a node's facts are read
    // from its cache only where every node was fetched with one.
    let (find, up) = match (
        node_cache_request(uia, UiaView::Control),
        node_cache_request(uia, view),
    ) {
        (Some(find), Some(up)) => (Some(find), Some(up)),
        _ => (None, None),
    };
    // The search reads each hit's value too, for the other fields' texts.
    if let Some(request) = &find {
        if request.AddProperty(UIA_ValueValuePropertyId).is_err() {
            return (HeldRegions::Unknown, TextsBeside::default());
        }
    }
    let Some(editable) = editable_nodes_in(uia, window_root, TreeScope_Subtree, find.as_ref())
    else {
        return (HeldRegions::Unknown, TextsBeside::default());
    };
    // Whether a password field was among them, by its kept facts or, with
    // no cache, asked now: where one was, the walks' unfinished answer
    // stands for the element too.
    let password_found = editable
        .iter()
        .any(|node| node_facts(node, find.is_some()).is_password);
    let texts = texts_beside_from(
        chain,
        editable.iter().map(|node| {
            let facts = node_facts(node, find.is_some());
            let tag = control_type_name(facts.control_type_id);
            let value = if !NodeBeside::may_hold_entered_text(facts.is_password, tag) {
                None
            } else if find.is_some() {
                node.GetCachedPropertyValueEx(UIA_ValueValuePropertyId, true)
                    .ok()
                    .map(|v| Variant::from_raw(v))
                    .and_then(|v| v.as_bstr().map(|b| String::from_utf16_lossy(b)))
            } else {
                value_held(node)
            };
            NodeBeside {
                runtime_id: facts.runtime_id,
                is_password: facts.is_password,
                tag,
                value,
            }
        }),
    );
    let walker = match view {
        UiaView::Control => uia.ControlViewWalker(),
        UiaView::Raw => uia.RawViewWalker(),
    };
    let Ok(walker) = walker else {
        return (HeldRegions::Unknown, TextsBeside::default());
    };
    // The element's own subtree, and its parent's where the parent is below
    // the window root, searched first: where they settle the innermost
    // holder, no walk is made ([`holder_without_walks`]). Not where a password
    // field was found: its walk answers for itself.
    let own = own_region_ids(chain);
    let beside = editable
        .iter()
        .any(|node| !own.contains(&node_facts(node, find.is_some()).runtime_id));
    let element_holds = element
        .filter(|_| beside && !password_found && !ended())
        .and_then(|element| holds_editable_region(uia, element));
    let beside_parent = match (element, element_holds) {
        (Some(element), Some(false)) if !ended() => {
            beside_in_parent(uia, &walker, element, chain, window_root_offset, &own)
        }
        _ => None,
    };
    if let Some(regions) = holder_without_walks(
        chain,
        window_root_offset,
        beside,
        element_holds,
        beside_parent,
    ) {
        return (regions, texts);
    }
    // Every node a walk passes is at or above an editable element: kept for
    // a click whose path loses one of them ([`FieldAncestors`]).
    let walked = std::cell::RefCell::new(Vec::new());
    let regions = held_regions_found_until(
        chain,
        window_root_offset,
        editable,
        |node| {
            let id = node_facts(node, up.is_some()).runtime_id;
            walked.borrow_mut().push(id.clone());
            id
        },
        |node| {
            match &up {
                Some(request) => walker.GetParentElementBuildCache(node, request),
                None => walker.GetParentElement(node),
            }
            .ok()
        },
        |start, stopped| {
            // Only facts the search kept answer for a node no longer there:
            // a read of it now fails, and would say no password field.
            let (Some(_), Some(_)) = (&find, &up) else {
                return false;
            };
            let said_password =
                node_facts(start, true).is_password || node_facts(stopped, true).is_password;
            may_skip_gone(
                node_no_longer_there(start) && node_no_longer_there(stopped),
                said_password,
            )
        },
        ended,
    );
    let regions = match (regions, element_holds) {
        // The element's subtree, already searched above.
        (
            HeldRegions::Unfinished {
                element_holds: None,
                renamed,
            },
            Some(holds),
        ) => HeldRegions::Unfinished {
            element_holds: Some(holds),
            renamed,
        },
        // Past the search's end the element's subtree is not asked either.
        (regions, _) if ended() => regions,
        (regions, _) => with_element_subtree_asked(uia, regions, element, password_found),
    };
    let mut walked = walked.into_inner();
    walked.extend(path_above_walked(chain, &walked));
    record_field_ancestors(window_handle, walked);
    (regions, texts)
}

/// The nodes read at or above an editable element, per top-level window
/// ([`FieldAncestors`]).
static FIELD_ANCESTORS: Mutex<FieldAncestors> = Mutex::new(FieldAncestors::new());

fn record_field_ancestors(window_handle: i64, ids: Vec<Vec<i32>>) {
    if let Ok(mut fields) = FIELD_ANCESTORS.lock() {
        fields.record(input_root_of(window_handle), ids);
    }
}

fn read_above_a_field(window_handle: i64, node: &ChainNode) -> bool {
    // A record that cannot be read counts every node.
    FIELD_ANCESTORS.lock().map_or(true, |fields| {
        fields.holds(input_root_of(window_handle), &node.runtime_id)
    })
}

/// Whether the parent of `element` in the walker's view, where it is the
/// chain's node above the element and below the window root, holds an
/// editable node that is neither the element nor its own region (`own`):
/// `None` where it is not such a node or the search did not complete.
unsafe fn beside_in_parent(
    uia: &IUIAutomation,
    walker: &IUIAutomationTreeWalker,
    element: &IUIAutomationElement,
    chain: &[ChainNode],
    window_root_offset: Option<usize>,
    own: &[Vec<i32>],
) -> Option<bool> {
    let root = window_root_offset?;
    let at = chain.len().checked_sub(2).filter(|&at| at > root)?;
    let parent = walker.GetParentElement(element).ok()?;
    if node_facts(&parent, false).runtime_id != chain[at].runtime_id {
        return None;
    }
    let request = node_cache_request(uia, UiaView::Control);
    let nodes = editable_nodes_in(uia, &parent, TreeScope_Descendants, request.as_ref())?;
    Some(
        nodes
            .iter()
            .any(|node| !own.contains(&node_facts(node, request.is_some()).runtime_id)),
    )
}

/// A search whose walks did not finish, with the element's own subtree
/// asked ([`HeldRegions::Unfinished`]): searched for editable nodes, where
/// the element is known and no password field was found in the window.
unsafe fn with_element_subtree_asked(
    uia: &IUIAutomation,
    regions: HeldRegions,
    element: Option<&IUIAutomationElement>,
    password_found: bool,
) -> HeldRegions {
    match (regions, element) {
        (
            HeldRegions::Unfinished {
                element_holds: None,
                renamed,
            },
            Some(element),
        ) if !password_found => HeldRegions::Unfinished {
            element_holds: holds_editable_region(uia, element),
            renamed,
        },
        (regions, _) => regions,
    }
}

/// Whether `element` is no longer there ([`no_longer_there`]): a read of it
/// now fails with UIA_E_ELEMENTNOTAVAILABLE, or the window handle the search
/// kept for it names a window Windows no longer has. Any other failure, or a
/// read that succeeds of a node with no window of its own, says it is.
unsafe fn node_no_longer_there(element: &IUIAutomationElement) -> bool {
    const UIA_E_ELEMENTNOTAVAILABLE: i32 = 0x8004_0201_u32 as i32;
    let uia_not_available =
        matches!(element.CurrentProcessId(), Err(e) if e.code().0 == UIA_E_ELEMENTNOTAVAILABLE);
    let handle = node_facts(element, true).native_handle;
    let window_exists = handle != 0 && IsWindow(Some(HWND(handle as isize as *mut _))).as_bool();
    no_longer_there(uia_not_available, i64::from(handle), window_exists)
}

/// Settle the names of a description the click pre-capture made (which ran no
/// search): search its window now, read the chain of the element now at the
/// click's point, and report what [`settled`] maps the description again
/// with ([`settled_regions`]: what the chain's nodes reported at the click
/// and what they report now both count, and a node keeps its name only where
/// it is found again with the name it had). `None` when the window is gone.
unsafe fn settle_pre_captured(
    uia: &IUIAutomation,
    props: &NativeElementProperties,
    window_handle: i64,
    x: i32,
    y: i32,
) -> Option<Settlement> {
    if !searches_for_regions(
        window_handle,
        &get_class_name(HWND(window_handle as isize as *mut _)),
    ) {
        return None;
    }
    let window_root = uia
        .ElementFromHandle(UIA_HWND(window_handle as isize as *mut _))
        .ok()?;
    let live_element = uia.ElementFromPoint(POINT { x, y }).ok();
    let (live_chain, live_root_offset) = match &live_element {
        Some(element) => {
            let walked = build_tree_path_with_root(
                uia,
                element,
                UiaView::Control,
                timing::ExtraReads::Always,
            );
            (walked.0, walked.1)
        }
        None => (Vec::new(), None),
    };
    let another_window = point_shows_another_window(
        &props.chain,
        props.window_root_offset,
        &live_chain,
        live_root_offset,
        IsWindowVisible(HWND(window_handle as isize as *mut _)).as_bool(),
    );

    // What the labelling element holds, where the element at the point is
    // still the one described and still names the same label.
    let same_element = match (props.chain.last(), live_chain.last()) {
        (Some(described), Some(live)) => {
            !described.runtime_id.is_empty() && described.runtime_id == live.runtime_id
        }
        _ => false,
    };
    let label_holds_editable = live_element
        .as_ref()
        .filter(|_| same_element && !props.labeled_by.is_empty())
        .and_then(|element| labelling_element(element))
        .filter(|label| get_string_property(label, UIA_NamePropertyId) == props.labeled_by)
        .and_then(|label| holds_editable_region(uia, &label));

    // The element's own subtree is asked of the element still at the point,
    // where it is the one described.
    let (searched, texts_beside) = search_held_regions(
        uia,
        &window_root,
        &props.chain,
        props.window_root_offset,
        UiaView::Control,
        live_element.as_ref().filter(|_| same_element),
        window_handle,
    );
    // A node of the path the point no longer shows is looked up where it is
    // now: no longer under the point is not gone.
    let live_chain = live_with_path_found(
        &live_chain,
        &props.chain,
        props.window_root_offset,
        another_window,
        || path_found_where_it_is(uia, &window_root, props),
    );
    // The click's own path, where it shows an editable element, counts for
    // later clicks in the window.
    record_field_ancestors(window_handle, nodes_above_a_field(props));
    let held_regions = settled_regions_knowing(
        &props.chain,
        another_window,
        &live_chain,
        searched,
        &|node| read_above_a_field(window_handle, node),
    );
    Some(Settlement {
        held_regions,
        texts_beside,
        label_holds_editable,
    })
}

/// Most children of one node looked at for a node of a clicked path
/// ([`found_down_the_path`]).
const MAX_PATH_SIBLINGS: usize = 256;

/// The nodes of a clicked path below its window root as they are now, found
/// from `window_root` down the path by identity ([`found_down_the_path`]),
/// each read as the tree-path walk reads a node.
unsafe fn path_found_where_it_is(
    uia: &IUIAutomation,
    window_root: &IUIAutomationElement,
    props: &NativeElementProperties,
) -> Vec<ChainNode> {
    let Ok(walker) = uia.ControlViewWalker() else {
        return Vec::new();
    };
    let id_of = |node: &IUIAutomationElement| -> Vec<i32> {
        node.GetCurrentPropertyValue(UIA_RuntimeIdPropertyId)
            .ok()
            .and_then(|v| Variant::from_raw(v).as_i32_array())
            .unwrap_or_default()
    };
    // The children of a node up to the first with the identity of a node of
    // the path, at most `MAX_PATH_SIBLINGS` of them.
    let wanted: Vec<Vec<i32>> = props
        .chain
        .iter()
        .map(|node| node.runtime_id.clone())
        .collect();
    let children = |node: &IUIAutomationElement| -> Vec<IUIAutomationElement> {
        let mut found = Vec::new();
        let mut child = walker.GetFirstChildElement(node).ok();
        while let Some(current) = child {
            if found.len() >= MAX_PATH_SIBLINGS {
                break;
            }
            let id = id_of(&current);
            let met = !id.is_empty() && wanted.contains(&id);
            child = walker.GetNextSiblingElement(&current).ok();
            found.push(current);
            if met {
                break;
            }
        }
        found
    };
    found_down_the_path(
        window_root.clone(),
        &props.chain,
        props.window_root_offset,
        children,
        id_of,
        MAX_PATH_SIBLINGS,
    )
    .into_iter()
    .map(|(_, element)| {
        UiaPathNode::read(uia, None, None, timing::ExtraReads::Always, element, false).chain_node
    })
    .collect()
}

/// Read one property of a UIA element as an owned [`Variant`]. This is the one
/// place a VARIANT handed over by UI Automation enters the backend: the wrapper
/// takes ownership and its `Drop` clears it. `None` when the call fails.
unsafe fn property_value(
    element: &IUIAutomationElement,
    property_id: PROPERTYID,
) -> Option<Variant> {
    element
        .GetCurrentPropertyValue(property_id)
        .ok()
        .map(|v| Variant::from_raw(v))
}

/// Build a BSTR-typed VARIANT for property conditions on string properties.
fn bstr_variant(value: &str) -> Variant {
    Variant::from(BSTR::from(value))
}

/// A cache request whose tree filter is the Raw view: given to a call that
/// takes one, it makes the call see every element, those the Control view
/// leaves out included.
unsafe fn raw_view_request(uia: &IUIAutomation) -> Option<IUIAutomationCacheRequest> {
    let request = uia.CreateCacheRequest().ok()?;
    if request
        .SetTreeFilter(&uia.RawViewCondition().ok()?)
        .is_err()
    {
        return None;
    }
    Some(request)
}

/// AND a condition with `IsControlElement == true`: the Control view,
/// stated in the condition itself.
unsafe fn control_view_condition(
    uia: &IUIAutomation,
    condition: &IUIAutomationCondition,
) -> Option<IUIAutomationCondition> {
    let control = uia
        .CreatePropertyCondition(UIA_IsControlElementPropertyId, Variant::from(true).as_raw())
        .ok()?;
    uia.CreateAndCondition(condition, &control).ok()
}

thread_local! {
    /// How many times this thread searched a window for locator candidates.
    static WINDOW_SEARCHES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// How many times the calling thread has searched a window for the locator
/// candidates of an element it described. For tests.
#[doc(hidden)]
pub fn window_searches_on_this_thread() -> u64 {
    WINDOW_SEARCHES.with(|searches| searches.get())
}

/// A property's answer as a string: only a `VT_BSTR` value reads; an empty
/// string, a value of another type and no answer all yield `""`.
fn string_of(answer: Option<Variant>) -> String {
    answer
        .and_then(|v| {
            v.as_bstr()
                .filter(|b| !b.is_empty())
                .map(|b| String::from_utf16_lossy(b))
        })
        .unwrap_or_default()
}

/// A property's answer as an i32: a value of any type but `VT_I4` reads as
/// 0, as no answer does.
fn i32_of(answer: Option<Variant>) -> i32 {
    answer.and_then(|v| v.as_i32()).unwrap_or(0)
}

/// A property a search brought back with a found element, `None` when the
/// read fails.
unsafe fn cached_value(element: &IUIAutomationElement, property_id: PROPERTYID) -> Option<Variant> {
    element
        .GetCachedPropertyValue(property_id)
        .ok()
        .map(|v| Variant::from_raw(v))
}

/// Measure the three condition-expressible candidates (docent#139):
/// automation_id, role_name (raw ControlType id + Name), class_name.
/// `labeled_by` and `tree_path` are never measured (the cheapness rule):
/// label-relation equality is not property-condition-expressible, and path
/// counting is O(nodes × depth).
///
/// The window root's subtree (the window itself included) is searched ONCE,
/// for the elements that match any of the candidates, each brought back with
/// the properties the candidates name; which candidates an element matches
/// is then read from those, and each candidate's pair comes from a bounded
/// identity scan over its own matches ([`count_candidates`]). A window's
/// program answers every search on its own thread, and a search of a large
/// window takes long: three of them per description held up the keys typed
/// behind it (docent#1155).
///
/// What a failure gives: a search that failed, or a found element whose
/// cached properties cannot be read, leaves every pair absent (not
/// measured); a candidate that matched nothing is a measured zero; a match
/// that cannot be compared with the target in the identity scan is taken as
/// not the target.
///
/// In the Control view the condition is narrowed to control elements; in the
/// Raw view the search's tree filter is the Raw view, so it finds the
/// elements the Control view leaves out.
unsafe fn measure_candidates(
    uia: &IUIAutomation,
    scope: &IUIAutomationElement,
    target: &IUIAutomationElement,
    control_type_id: i32,
    props: &NativeElementProperties,
    view: UiaView,
) -> LocatorMeasurements {
    let automation_id = (!props.automation_id.is_empty())
        .then(|| {
            uia.CreatePropertyCondition(
                UIA_AutomationIdPropertyId,
                bstr_variant(&props.automation_id).as_raw(),
            )
            .ok()
        })
        .flatten();
    // Measured only where the candidate is written: a withheld name is in no
    // locator, and is put in no query.
    let role_name = name_is_written(props)
        .then(|| {
            let type_cond = uia
                .CreatePropertyCondition(
                    UIA_ControlTypePropertyId,
                    Variant::from(control_type_id).as_raw(),
                )
                .ok()?;
            let name_cond = uia
                .CreatePropertyCondition(UIA_NamePropertyId, bstr_variant(&props.name).as_raw())
                .ok()?;
            uia.CreateAndCondition(&type_cond, &name_cond).ok()
        })
        .flatten();
    let class_name = (!props.class_name.is_empty())
        .then(|| {
            uia.CreatePropertyCondition(
                UIA_ClassNamePropertyId,
                bstr_variant(&props.class_name).as_raw(),
            )
            .ok()
        })
        .flatten();
    let candidates = [automation_id, role_name, class_name];
    let asked = [
        candidates[0].is_some(),
        candidates[1].is_some(),
        candidates[2].is_some(),
    ];
    // Which candidates each found element matches. One whose properties
    // cannot be read leaves every pair absent: counted as no match, it would
    // lower a count.
    let pairs = found_for_any(uia, scope, candidates, view).and_then(|found| {
        let len = found.Length().ok()?;
        let mut members = Vec::new();
        for i in 0..len {
            let el = found.GetElement(i).ok()?;
            let read = |property| cached_value(&el, property);
            members.push([
                string_of(Some(read(UIA_AutomationIdPropertyId)?)) == props.automation_id,
                i32_of(Some(read(UIA_ControlTypePropertyId)?)) == control_type_id
                    && string_of(Some(read(UIA_NamePropertyId)?)) == props.name,
                string_of(Some(read(UIA_ClassNamePropertyId)?)) == props.class_name,
            ]);
        }
        Some(count_candidates(
            len,
            asked,
            |i| members[i as usize],
            |i| {
                found.GetElement(i).is_ok_and(|el| {
                    uia.CompareElements(&el, target)
                        .map(|b| b.as_bool())
                        .unwrap_or(false)
                })
            },
        ))
    });
    let [automation_id, role_name, class_name] = pairs.unwrap_or([None; CANDIDATES]);
    LocatorMeasurements {
        automation_id,
        role_name,
        class_name,
    }
}

/// The elements of `scope`'s subtree, in tree order, that match any of
/// `candidates`, each with the properties the candidates name cached: one
/// search. `None` where no candidate is asked for (nothing is searched) or
/// the search failed.
unsafe fn found_for_any(
    uia: &IUIAutomation,
    scope: &IUIAutomationElement,
    candidates: [Option<IUIAutomationCondition>; CANDIDATES],
    view: UiaView,
) -> Option<IUIAutomationElementArray> {
    let mut any: Option<IUIAutomationCondition> = None;
    for candidate in candidates.into_iter().flatten() {
        any = Some(match any {
            Some(any) => uia.CreateOrCondition(&any, &candidate).ok()?,
            None => candidate,
        });
    }
    let any = any?;
    let (request, condition) = match view {
        UiaView::Control => (
            uia.CreateCacheRequest().ok()?,
            control_view_condition(uia, &any)?,
        ),
        UiaView::Raw => (raw_view_request(uia)?, any),
    };
    for property in [
        UIA_AutomationIdPropertyId,
        UIA_ControlTypePropertyId,
        UIA_NamePropertyId,
        UIA_ClassNamePropertyId,
    ] {
        if request.AddProperty(property).is_err() {
            return None;
        }
    }
    WINDOW_SEARCHES.with(|searches| searches.set(searches.get() + 1));
    scope
        .FindAllBuildCache(TreeScope_Subtree, &condition, &request)
        .ok()
}

/// Get an i32 property from a UIA element via VARIANT. Every property read this
/// way is documented as `VT_I4`; a value of any other type reads as 0, as a
/// failed call does.
unsafe fn get_i32_property(element: &IUIAutomationElement, property_id: PROPERTYID) -> i32 {
    i32_of(property_value(element, property_id))
}

/// Get a string property from a UIA element via VARIANT. Only a `VT_BSTR` value
/// reads; an empty string, a value of another type and a failed call all yield
/// `""`.
unsafe fn get_string_property(element: &IUIAutomationElement, property_id: PROPERTYID) -> String {
    string_of(property_value(element, property_id))
}

/// Whether the element's provider itself reports its value read-only. Asked
/// with the default left out, since UI Automation's default for the property
/// is read-only: an element that does not answer reads as not read-only.
unsafe fn value_read_only_reported(element: &IUIAutomationElement) -> bool {
    element
        .GetCurrentPropertyValueEx(UIA_ValueIsReadOnlyPropertyId, true)
        .ok()
        .and_then(|answer| Variant::from_raw(answer).as_bool())
        .unwrap_or(false)
}

/// The value an element holds, `None` where it has none. Asked without the
/// default: an element that has no value answers with no string at all, where
/// the plain read would answer an empty one, the same as a field the person
/// emptied.
unsafe fn value_held(element: &IUIAutomationElement) -> Option<String> {
    let value = Variant::from_raw(
        element
            .GetCurrentPropertyValueEx(UIA_ValueValuePropertyId, true)
            .ok()?,
    );
    Some(String::from_utf16_lossy(value.as_bstr()?))
}

/// The `IsPassword` reading rule, decided in this one place over the property's
/// answer: a `VT_BOOL` answer (the property's documented type) reads as itself;
/// no answer — a failed call or a `VT_EMPTY` value — reads as `false`; an answer
/// of any other type reads as `true`, so a provider that answers outside the
/// documented type has its field masked rather than exposed. The
/// `is_password_value_*` unit tests pin each case.
fn is_password_value(answer: Option<&Variant>) -> bool {
    match answer {
        None => false,
        Some(v) => v.as_bool().unwrap_or(v.vt() != VT_EMPTY),
    }
}

/// Read a UIA element's `IsPassword` property through [`is_password_value`].
unsafe fn get_is_password(element: &IUIAutomationElement) -> bool {
    is_password_value(property_value(element, UIA_IsPasswordPropertyId).as_ref())
}

/// The language a UIA element reports for itself: its Culture property (a
/// locale identifier, `VT_I4`, read by the caller) as the locale name Windows
/// gives that identifier. `""` when the element reports none (the property's default, 0),
/// when the identifier names no language of its own ([`names_a_language`]),
/// and when either call fails. A
/// language-only identifier keeps its language-only name (`en`, not a
/// regional default).
unsafe fn culture_tag(lcid: u32) -> String {
    if !names_a_language(lcid) {
        return String::new();
    }
    let mut name = [0u16; LOCALE_NAME_MAX_LENGTH as usize];
    let written = LCIDToLocaleName(
        LCID(lcid),
        Some(PWSTR(name.as_mut_ptr())),
        LOCALE_NAME_MAX_LENGTH,
        LOCALE_ALLOW_NEUTRAL_NAMES as u32,
    );
    if written <= 0 {
        return String::new();
    }
    tag_from_wide(&name).unwrap_or_default()
}

/// The user's preferred UI languages as Windows lists them, most preferred
/// first, as language names (`da-DK`). `None` when Windows could not be read.
/// Asked twice: once for the size of the list, once for the list.
pub(crate) fn read_preferred_ui_languages() -> Option<Vec<String>> {
    let mut count = 0u32;
    let mut length = 0u32;
    // SAFETY: a null buffer with a zero length asks only for the length; the
    // out-pointers are live locals.
    let sized = unsafe {
        GetUserPreferredUILanguages(MUI_LANGUAGE_NAME as u32, &mut count, None, &mut length)
    };
    if !sized.as_bool() || length == 0 {
        return None;
    }
    let mut buffer = vec![0u16; length as usize];
    // SAFETY: `buffer` holds `length` units, the length the call is told.
    let read = unsafe {
        GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME as u32,
            &mut count,
            Some(buffer.as_mut_ptr()),
            &mut length,
        )
    };
    if !read.as_bool() {
        return None;
    }
    Some(parse_multi_string(&buffer))
}

/// Resolve the top-level (GA_ROOT) window handle for a native window handle
/// reported by UIA. Returns 0 when unresolvable.
unsafe fn top_level_hwnd(native_hwnd: i32) -> i64 {
    if native_hwnd == 0 {
        return 0;
    }
    let hwnd = HWND(native_hwnd as isize as *mut _);
    let root = GetAncestor(hwnd, GA_ROOT as u32);
    if root.0.is_null() {
        native_hwnd as i64
    } else {
        root.0 as i64
    }
}

/// Whether a node's own window (`native_handle`, 0: none) is an
/// application's top-level window ([`ChainNode::application_window`]): a
/// window no other window holds, other than the desktop's.
unsafe fn is_application_window(native_handle: i32) -> bool {
    if native_handle == 0 {
        return false;
    }
    let hwnd = HWND(native_handle as isize as *mut _);
    GetAncestor(hwnd, GA_ROOT as u32) == hwnd
        && get_class_name(hwnd) != super::element_mapping::DESKTOP_WINDOW_CLASS
}

/// Build the chain of nodes leading to a UIA element: [`walk_tree_path`]
/// over the nodes of `view`, which holds the cap, the
/// window-root rule and the language rule, each node annotated with which of
/// its names it reports and whether its provider reports it editable.
///
/// Each node is fetched with [`node_cache_request`] in `view`, one round trip for all
/// the walk reads of it; a node that reports a TextPattern, and is not
/// already editable by its password or value answer, is asked for its
/// range's read-only attribute besides. Where the request cannot be built,
/// each property is asked on its own.
///
/// Windowless providers (WPF/XAML children, Chromium content, DirectUI)
/// report `NativeWindowHandle` = 0 for themselves, so the top-level window is
/// resolved from their hwnd-backed host on the walk up. Returns the chain,
/// the window root's offset in it, the top-level window ELEMENT (via
/// `ElementFromHandle`, the measurement and search scope; `None` when no node
/// had a handle), the top-level handle (`0` when none) and the declared
/// language (empty when none).
unsafe fn build_tree_path_with_root(
    uia: &IUIAutomation,
    element: &IUIAutomationElement,
    view: UiaView,
    reads: timing::ExtraReads,
) -> (
    Vec<ChainNode>,
    Option<usize>,
    Option<IUIAutomationElement>,
    i64,
    String,
) {
    let request = node_cache_request(uia, view);
    // The element with its facts cached, where the request could be built and
    // the element answered it.
    let own_cached = request
        .as_ref()
        .and_then(|request| element.BuildUpdatedCache(request).ok());
    let (own, own_is_cached) = match own_cached {
        Some(cached) => (cached, true),
        None => (element.clone(), false),
    };
    let walker = match view {
        UiaView::Control => uia.ControlViewWalker().ok(),
        UiaView::Raw => uia.RawViewWalker().ok(),
    };
    let walked = walk_tree_path(
        &UiaPathNode::read(
            uia,
            walker.as_ref(),
            request.as_ref(),
            reads,
            own,
            own_is_cached,
        ),
        |handle| top_level_hwnd(handle as i32),
    );
    let window_root = if walked.root_handle != 0 {
        uia.ElementFromHandle(UIA_HWND(walked.root_handle as isize as *mut _))
            .ok()
    } else {
        None
    };
    (
        walked.path,
        walked.window_root_offset,
        window_root,
        walked.root_handle,
        walked.language,
    )
}

/// A UI Automation element as the tree-path walk reads it, its parents read
/// through the walker of the view it is described in.
struct UiaPathNode<'a> {
    uia: &'a IUIAutomation,
    walker: Option<&'a IUIAutomationTreeWalker>,
    request: Option<&'a IUIAutomationCacheRequest>,
    reads: timing::ExtraReads,
    element: IUIAutomationElement,
    facts: NodeFacts,
    chain_node: ChainNode,
}

impl<'a> UiaPathNode<'a> {
    /// Read a node: its facts (from its cache when `cached`), and from them
    /// the chain node it is recorded as.
    unsafe fn read(
        uia: &'a IUIAutomation,
        walker: Option<&'a IUIAutomationTreeWalker>,
        request: Option<&'a IUIAutomationCacheRequest>,
        reads: timing::ExtraReads,
        element: IUIAutomationElement,
        cached: bool,
    ) -> Self {
        let facts = node_facts(&element, cached);
        let chain_node = ChainNode {
            tag: control_type_name(facts.control_type_id).to_string(),
            name: facts.name.clone(),
            runtime_id: facts.runtime_id.clone(),
            application_window: is_application_window(facts.native_handle),
            ..Default::default()
        }
        .with_editability(node_editability(uia, &element, &facts, reads));
        let chain_node = ChainNode {
            region_text: RegionText(facts.value_text.clone().filter(|_| chain_node.editable)),
            ..chain_node
        };
        UiaPathNode {
            uia,
            walker,
            request,
            reads,
            element,
            facts,
            chain_node,
        }
    }
}

impl TreePathNode for UiaPathNode<'_> {
    fn chain_node(&self) -> ChainNode {
        self.chain_node.clone()
    }

    fn native_handle(&self) -> i64 {
        self.facts.native_handle as i64
    }

    fn language(&self) -> String {
        unsafe { culture_tag(self.facts.locale) }
    }

    fn parent(&self) -> Option<Self> {
        let walker = self.walker?;
        unsafe {
            let parent = match self.request {
                Some(request) => walker.GetParentElementBuildCache(&self.element, request),
                None => walker.GetParentElement(&self.element),
            }
            .ok()?;
            Some(UiaPathNode::read(
                self.uia,
                self.walker,
                self.request,
                self.reads,
                parent,
                self.request.is_some(),
            ))
        }
    }
}

// ---------------------------------------------------------------------------
// File dialog helpers (used by WindowsAccessibilityBackend)
// ---------------------------------------------------------------------------

/// The condition matching a control of `control_type_id` whose AutomationId is
/// `automation_id`. Both tests ride one condition, so a search over a file
/// dialog returns only the controls it names, never every control of the type
/// (the item view holds an Edit per item).
unsafe fn type_and_automation_id_condition(
    uia: &IUIAutomation,
    control_type_id: i32,
    automation_id: &str,
) -> Option<IUIAutomationCondition> {
    let type_condition = uia
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            Variant::from(control_type_id).as_raw(),
        )
        .ok()?;
    let id_condition = uia
        .CreatePropertyCondition(
            UIA_AutomationIdPropertyId,
            bstr_variant(automation_id).as_raw(),
        )
        .ok()?;
    uia.CreateAndCondition(&type_condition, &id_condition).ok()
}

/// The Value of the first Edit under `parent` with AutomationId
/// `automation_id`, as it is — empty for an empty box; none when no such
/// Edit exists. Its Name is the label beside the box ("File name:"), never
/// its content.
unsafe fn edit_value_by_automation_id(
    uia: &IUIAutomation,
    parent: &IUIAutomationElement,
    automation_id: &str,
) -> Option<String> {
    use super::win32_bindings::TreeScope_Descendants;

    let condition = type_and_automation_id_condition(uia, UIA_EditControlTypeId.0, automation_id)?;
    let edit = parent.FindFirst(TreeScope_Descendants, &condition).ok()?;
    Some(get_string_property(&edit, UIA_ValueValuePropertyId))
}

/// The text of a file dialog's File name box: the Edit an Open dialog gives
/// AutomationId 1148 (the cmb13 combo box's id), else the one a Save dialog
/// gives 1001 (the edt1 id) — the first that exists, by its Value; none when
/// neither exists or the box is empty.
unsafe fn file_name_box_text(
    uia: &IUIAutomation,
    dialog_element: &IUIAutomationElement,
) -> Option<String> {
    ["1148", "1001"]
        .into_iter()
        .find_map(|id| edit_value_by_automation_id(uia, dialog_element, id))
        .filter(|text| !text.is_empty())
}

/// Find a child Edit element by AutomationId and return its non-empty Value.
pub(crate) unsafe fn find_child_value_by_automation_id(
    uia: &IUIAutomation,
    parent: &IUIAutomationElement,
    target_automation_id: &str,
) -> Option<String> {
    use super::win32_bindings::TreeScope_Descendants;

    let edit_condition =
        type_and_automation_id_condition(uia, UIA_EditControlTypeId.0, target_automation_id)?;

    let all_edits = parent
        .FindAll(TreeScope_Descendants, &edit_condition)
        .ok()?;

    let count = all_edits.Length().ok()?;
    for i in 0..count {
        if let Ok(child) = all_edits.GetElement(i) {
            let value = get_string_property(&child, UIA_ValueValuePropertyId);
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

/// The descendant windows of `parent`, in the order Windows lists them.
unsafe fn descendant_windows(parent: HWND) -> Vec<HWND> {
    unsafe extern "system" fn visit(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let found = unsafe { &mut *(lparam.0 as *mut Vec<HWND>) };
        found.push(hwnd);
        BOOL(1)
    }
    let mut found: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumChildWindows(
            Some(parent),
            Some(visit),
            LPARAM(&mut found as *mut Vec<HWND> as isize),
        );
    }
    found
}

/// The text of a control of another process (`WM_GETTEXT`, which the system
/// copies across processes), answered within
/// [`PROMPT_ANSWER_MS`](super::worker_pool::PROMPT_ANSWER_MS) by a thread the
/// system does not count as hung; `None` when it does not answer in time, or
/// its text fills the buffer and so may be cut short.
unsafe fn control_text(hwnd: HWND) -> Option<String> {
    let mut buffer = [0u16; 1024];
    let mut copied = 0usize;
    let answered = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_GETTEXT as u32,
            WPARAM(buffer.len()),
            LPARAM(buffer.as_mut_ptr() as isize),
            SMTO_ABORTIFHUNG as u32,
            super::worker_pool::PROMPT_ANSWER_MS,
            Some(&mut copied),
        )
    };
    // A text that fills the buffer may have been cut short: unread.
    (answered.0 != 0 && copied < buffer.len() - 1)
        .then(|| String::from_utf16_lossy(&buffer[..copied]))
}

/// The File name box's text of the common file dialog `dialog`, by Win32:
/// the edit box (control id 1001, the id its UIA tree also names) inside a
/// combo box, as both the Open and the Save As dialog show it; else the
/// combo box of the older layout (0x047C, cmb13) or its edit box (0x0480,
/// edt1). `None` when none is there, answers, or holds text.
unsafe fn win32_file_name_text(dialog: HWND) -> Option<String> {
    let windows = unsafe { descendant_windows(dialog) };
    let in_combo_box = windows.iter().copied().find(|&h| unsafe {
        GetDlgCtrlID(h) == 1001
            && get_class_name(h) == "Edit"
            && get_class_name(GetParent(h)) == "ComboBox"
    });
    let older = || {
        windows
            .iter()
            .copied()
            .find(|&h| matches!(unsafe { GetDlgCtrlID(h) }, 0x047C | 0x0480))
    };
    let edit = in_combo_box.or_else(older)?;
    unsafe { control_text(edit) }.filter(|text| !text.is_empty())
}

/// The folder the common file dialog `dialog` shows, by Win32: the text of
/// its address bar's breadcrumb toolbar, the folder behind a label
/// ([`path_in_address_label`](super::element_mapping::path_in_address_label)).
/// `None` when no toolbar holds such a text.
unsafe fn win32_dialog_directory(dialog: HWND, read: DialogRead) -> Option<String> {
    unsafe { descendant_windows(dialog) }
        .into_iter()
        .filter(|&h| unsafe { get_class_name(h) } == "ToolbarWindow32")
        .filter_map(|h| unsafe { control_text(h) })
        .find_map(|text| unsafe { folder_in_address_label(&text, read) })
}

/// The folder a file dialog's address band text names behind its label: the
/// path it shows, or, where it shows a known folder by its display name
/// ("Address: Desktop"), that folder's real path from the shell's
/// known-folder list (docent#1109). The release read takes the list only
/// once it has been read, and never reads it within its budget.
unsafe fn folder_in_address_label(text: &str, read: DialogRead) -> Option<String> {
    super::element_mapping::path_in_address_label(text)
        .map(str::to_string)
        .or_else(|| {
            let known = match read {
                DialogRead::AnyWay => unsafe { known_folders() },
                DialogRead::Win32Only => known_folders_read(),
            };
            let path = super::element_mapping::known_folder_in_address_label(text, known)?;
            // A folder below a known one is joined by the names the bar
            // shows, which are display names too: only a folder that is
            // there on disk is taken, never a guess. A known folder itself
            // was checked when the list was read.
            let listed = known
                .iter()
                .any(|(_, own)| own.to_lowercase() == path.to_lowercase());
            (listed || std::path::Path::new(&path).is_dir()).then_some(path)
        })
}

/// The known folders, where the list has been read; empty before that.
fn known_folders_read() -> &'static [(String, String)] {
    KNOWN_FOLDERS.get().map(Vec::as_slice).unwrap_or(&[])
}

static KNOWN_FOLDERS: std::sync::OnceLock<Vec<(String, String)>> = std::sync::OnceLock::new();

/// The shell's known folders that are folders on disk, each by its display
/// name and path, kept once read in full for the rest of the app's run: the
/// list changes only when a folder is moved, and reading it takes longer
/// than a release read may wait. Empty, and read again at the next call,
/// where the shell's known-folder manager did not answer.
unsafe fn known_folders() -> &'static [(String, String)] {
    if let Some(known) = KNOWN_FOLDERS.get() {
        return known;
    }
    match unsafe { read_known_folders() } {
        Some(read) => KNOWN_FOLDERS.get_or_init(|| read),
        None => &[],
    }
}

/// Read the shell's known folders on a thread of its own, so neither a
/// capture start nor a release read waits for the list (docent#1109).
fn warm_known_folders() {
    let _ = thread::Builder::new()
        .name("docent-known-folders".into())
        .spawn(|| unsafe {
            if CoInitializeEx(None, COINIT_MULTITHREADED as u32).is_ok() {
                known_folders();
                CoUninitialize();
            }
        });
}

unsafe fn read_known_folders() -> Option<Vec<(String, String)>> {
    use super::win32_bindings::{
        CoTaskMemFree, IKnownFolderManager, IShellItem, KnownFolderManager, KF_FLAG_DEFAULT,
        SIGDN_NORMALDISPLAY,
    };
    unsafe {
        let manager: IKnownFolderManager =
            CoCreateInstance(&KnownFolderManager, None, CLSCTX_ALL as u32).ok()?;
        let mut ids = std::ptr::null_mut();
        let mut count = 0u32;
        if manager.GetFolderIds(&mut ids, &mut count).is_err() {
            return None;
        }
        let taken = |text: windows_core::PWSTR| {
            let read = text.to_string().ok();
            CoTaskMemFree(text.0 as *mut _);
            read
        };
        let mut known = Vec::new();
        for i in 0..count as usize {
            let Ok(folder) = manager.GetFolder(ids.add(i)) else {
                continue;
            };
            // A virtual folder (This PC) has no path, and a library's path
            // is its `.library-ms` file: neither is a folder on disk.
            let Some(path) = folder
                .GetPath(KF_FLAG_DEFAULT)
                .ok()
                .and_then(taken)
                .filter(|path| std::path::Path::new(path).is_dir())
            else {
                continue;
            };
            let Some(name) = folder
                .GetShellItem::<IShellItem>(KF_FLAG_DEFAULT)
                .ok()
                .and_then(|item| item.GetDisplayName(SIGDN_NORMALDISPLAY).ok())
                .and_then(taken)
            else {
                continue;
            };
            known.push((name, path));
        }
        CoTaskMemFree(ids as *mut _);
        Some(known)
    }
}

/// How [`file_dialog_path`] reads the File name and the folder where a
/// Win32 read of the dialog gives none.
#[derive(Clone, Copy)]
enum DialogRead {
    /// From the dialog's UIA tree too, which can take hundreds of
    /// milliseconds (a worker's read).
    AnyWay,
    /// Not at all: the read the mouse hook waits on at a release, within the
    /// budget (DCP-1).
    Win32Only,
}

/// The file dialog `window_handle` is in, read with `uia`: its type, from
/// the dialog's title, and the File name box's text joined to the dialog's
/// folder (`read_file_dialog_path`'s answer). `None` when the window is in no
/// file dialog or no File name could be read.
fn file_dialog_path(
    uia: &IUIAutomation,
    window_handle: i64,
    read: DialogRead,
) -> Option<(String, String)> {
    // A click names the control under the pointer (the Open button, the item
    // view), a child of the dialog: the dialog is its root window.
    let hwnd = HWND(input_root_of(window_handle) as *mut _);

    // Check if the window is a file dialog (class name #32770).
    let class_name = unsafe { get_class_name(hwnd) };
    if class_name != "#32770" {
        return None;
    }

    // Determine dialog type from the window title.
    let title = unsafe { get_window_title(hwnd) };
    let title_lower = title.to_lowercase();
    let dialog_type = if title_lower.contains("save as") {
        "save_as"
    } else if title_lower.contains("save") {
        "save"
    } else if title_lower.contains("open") {
        "open"
    } else {
        return None;
    };

    // The File name text and the folder, each by a Win32 message to the
    // dialog's own window where it answers (well under a millisecond on the
    // test runner), else, for a worker's read, from the dialog's UIA tree
    // (several descendant searches): the release read has the hook's budget
    // (docent#1109).
    let mut uia_dialog = None;
    let mut dialog_element = || unsafe {
        if uia_dialog.is_none() {
            uia_dialog = uia.ElementFromHandle(UIA_HWND(hwnd.0)).ok();
        }
        uia_dialog.clone()
    };
    let filename = match unsafe { win32_file_name_text(hwnd) } {
        Some(text) => text,
        None => match read {
            DialogRead::AnyWay => unsafe { file_name_box_text(uia, &dialog_element()?)? },
            DialogRead::Win32Only => return None,
        },
    };
    // A full path names its own folder.
    let directory = if super::element_mapping::is_full_path(&filename) {
        None
    } else {
        unsafe { win32_dialog_directory(hwnd, read) }.or_else(|| match read {
            DialogRead::AnyWay => unsafe { read_file_dialog_directory(uia, &dialog_element()?) },
            DialogRead::Win32Only => None,
        })
    };
    let file_path = super::element_mapping::typed_file_path(directory.as_deref(), &filename);
    Some((dialog_type.to_string(), file_path))
}

/// Read the current directory from a file dialog's address bar / breadcrumb.
pub(crate) unsafe fn read_file_dialog_directory(
    uia: &IUIAutomation,
    dialog_element: &IUIAutomationElement,
) -> Option<String> {
    use super::win32_bindings::TreeScope_Descendants;

    // Strategy 1: Look for the address bar edit with AutomationId "41477".
    if let Some(addr) = find_child_value_by_automation_id(uia, dialog_element, "41477") {
        if !addr.is_empty() {
            return Some(addr);
        }
    }

    // Strategy 2: Look for a ToolBar with AutomationId "1001" — the breadcrumb
    // bar. Its Name is the current path behind a label ("Address: " on an
    // English system), which is not part of the path.
    let toolbar_condition =
        type_and_automation_id_condition(uia, UIA_ToolBarControlTypeId.0, "1001")?;

    let toolbars = dialog_element
        .FindAll(TreeScope_Descendants, &toolbar_condition)
        .ok()?;

    let count = toolbars.Length().ok()?;
    for i in 0..count {
        if let Ok(tb) = toolbars.GetElement(i) {
            let name = get_string_property(&tb, UIA_NamePropertyId);
            if let Some(path) = unsafe { folder_in_address_label(&name, DialogRead::AnyWay) } {
                return Some(path);
            }
        }
    }

    None
}

/// The most folder entries [`file_on_disk`] looks at for one File name text;
/// past it the text is decided to name no one file, so the cost of the
/// lookup stays bounded in a folder of any size.
const FILE_DIALOG_CANDIDATE_LIMIT: usize = 64;

/// The file on disk a file dialog's shown path names (see
/// [`AccessibilityBackend::file_on_disk`]). The files the text can be shown
/// for are the ones the folder lists under the text followed by an extension
/// (`<text>.*`, which also lists `<text>` itself), each with the name the
/// shell displays for it ([`shell_display_name`]); the typed path itself
/// counts where it is a file.
fn file_on_disk(shown_path: &str) -> Option<String> {
    use super::win32_bindings::{
        FindClose, FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, FindNextFileW,
        FILE_ATTRIBUTE_DIRECTORY, WIN32_FIND_DATAW,
    };

    // A path that is not a full one (no folder was read, or the text is
    // relative) would resolve against this process's working directory.
    if !super::element_mapping::is_full_path(shown_path) {
        return None;
    }
    let (directory, text) = shown_path.rsplit_once('\\')?;
    let typed_path_is_file = std::path::Path::new(shown_path).is_file();
    let mut listed = Vec::new();
    // A text holding a wildcard is a filter the dialog applies, not a name.
    if !text.is_empty() && !text.contains(['*', '?']) {
        let pattern: Vec<u16> = format!("{shown_path}.*")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let mut data = WIN32_FIND_DATAW::default();
        let find = unsafe {
            FindFirstFileExW(
                windows_core::PCWSTR(pattern.as_ptr()),
                FindExInfoBasic,
                &mut data as *mut WIN32_FIND_DATAW as *mut core::ffi::c_void,
                FindExSearchNameMatch,
                None,
                0,
            )
        };
        if find != INVALID_HANDLE_VALUE {
            let mut seen = 0;
            let mut complete = false;
            while seen < FILE_DIALOG_CANDIDATE_LIMIT {
                seen += 1;
                if data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY as u32 == 0 {
                    let path = format!("{directory}\\{}", wide_until_nul(&data.cFileName));
                    if let Some(display) = shell_display_name(&path) {
                        listed.push((display, path));
                    }
                }
                if !unsafe { FindNextFileW(find, &mut data) }.as_bool() {
                    complete = true;
                    break;
                }
            }
            unsafe {
                let _ = FindClose(find);
            }
            if !complete {
                return None;
            }
        }
    }
    super::element_mapping::chosen_file_on_disk(shown_path, typed_path_is_file, &listed)
}

/// The name the shell displays for the file at `path`, as a folder view
/// shows it (`SHGFI_DISPLAYNAME`): without its extension where the system
/// hides extensions.
fn shell_display_name(path: &str) -> Option<String> {
    use super::win32_bindings::{SHGetFileInfoW, SHFILEINFOW, SHGFI_DISPLAYNAME};

    let wide: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
    let mut info = SHFILEINFOW::default();
    let found = unsafe {
        SHGetFileInfoW(
            windows_core::PCWSTR(wide.as_ptr()),
            0,
            Some(&mut info),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            SHGFI_DISPLAYNAME as u32,
        )
    };
    (found != 0).then(|| wide_until_nul(&info.szDisplayName))
}

/// The text in a fixed UTF-16 buffer, up to its first NUL.
fn wide_until_nul(buffer: &[u16]) -> String {
    let len = buffer
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(buffer.len());
    String::from_utf16_lossy(&buffer[..len])
}

// ---------------------------------------------------------------------------
// Window enumeration
// ---------------------------------------------------------------------------

fn list_visible_windows() -> Result<Vec<WindowInfo>, CaptureError> {
    let mut windows: Vec<WindowInfo> = Vec::new();

    unsafe {
        let _ = EnumWindows(
            Some(enum_windows_proc),
            LPARAM(&mut windows as *mut Vec<WindowInfo> as isize),
        );
    }

    Ok(windows)
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    if !IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }

    let owner = GetWindow(hwnd, GW_OWNER as u32);
    if !owner.0.is_null() {
        return BOOL(1);
    }

    let title = get_window_title(hwnd);
    if title.is_empty() {
        return BOOL(1);
    }

    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    let process_name = get_process_name_for_pid(pid);

    let windows = &mut *(lparam.0 as *mut Vec<WindowInfo>);
    windows.push(WindowInfo {
        window_id: hwnd.0 as i64,
        title,
        process_name,
        pid,
    });

    BOOL(1)
}

// ---------------------------------------------------------------------------
// Utility functions
// ---------------------------------------------------------------------------

/// The units of the buffer a window title or an executable path is read
/// into: what is read holds at most one unit less, the rest is cut (the
/// session format's `context_switch` row states the cut).
const TEXT_READ_UNITS: usize = 512;

/// The title of `hwnd`, cut to fit [`TEXT_READ_UNITS`]; empty when it has
/// none.
pub(crate) unsafe fn get_window_title(hwnd: HWND) -> String {
    let mut buf = [0u16; TEXT_READ_UNITS];
    let len = GetWindowTextW(hwnd, PWSTR(buf.as_mut_ptr()), buf.len() as i32);
    if len > 0 {
        String::from_utf16_lossy(&buf[..len as usize])
    } else {
        String::new()
    }
}

pub(crate) unsafe fn get_class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let len = GetClassNameW(hwnd, PWSTR(buf.as_mut_ptr()), buf.len() as i32);
    if len > 0 {
        String::from_utf16_lossy(&buf[..len as usize])
    } else {
        String::new()
    }
}

pub(crate) unsafe fn get_process_name_for_hwnd(hwnd: HWND) -> String {
    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    get_process_name_for_pid(pid)
}

fn get_process_name_for_pid(pid: u32) -> String {
    process_exe_name(pid).unwrap_or_else(|| format!("pid:{pid}"))
}

/// The executable file name of the process `pid`, read from the process;
/// `None` when it cannot be opened or read (it has exited, or access is
/// refused).
fn process_exe_name(pid: u32) -> Option<String> {
    use super::win32_bindings::{
        GetModuleFileNameExW, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let h = valid_handle(OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION as u32,
            false,
            pid,
        ))?;
        let name = exe_name_read_by(|buf| {
            GetModuleFileNameExW(Some(h), None, PWSTR(buf.as_mut_ptr()), buf.len() as u32)
        });
        let _ = CloseHandle(h);
        name
    }
}

/// The last segment of the executable path `read` writes into a buffer of
/// [`TEXT_READ_UNITS`] units, `read` giving the number of units written
/// (`0` for none). A longer path is cut by the read, so its name is a
/// fragment of the path.
fn exe_name_read_by(read: impl FnOnce(&mut [u16]) -> u32) -> Option<String> {
    let mut buf = [0u16; TEXT_READ_UNITS];
    let len = read(&mut buf);
    if len == 0 {
        return None;
    }
    let full_path = String::from_utf16_lossy(&buf[..(len as usize).min(buf.len())]);
    Some(
        full_path
            .rsplit('\\')
            .next()
            .unwrap_or(&full_path)
            .to_string(),
    )
}

pub(crate) fn current_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// The modifiers held now, from one read of each modifier key's state
/// (docent#825): `(ctrl, shift, alt, meta)` as the system holds them, AltGr
/// counted as Ctrl and Alt together, which every verdict on a key reads
/// (`RawEvent::modifiers`); and beside it what a worker writes an action's
/// `modifiers` from: the same key states, the keyboard hook's record of whose
/// left Ctrl is down, and the keyboard layout of thread `thread_id` (the
/// foreground window's). Read on the Input_Thread.
unsafe fn input_modifiers(thread_id: u32) -> super::held_keys::ModifiersHeld {
    use super::held_keys::{VK_CONTROL, VK_LCONTROL, VK_LMENU, VK_MENU, VK_RCONTROL, VK_RMENU};
    // Thread 0 would ask for this thread's own layout, not the window's.
    let layout = if thread_id == 0 {
        0
    } else {
        GetKeyboardLayout(thread_id).0 as isize as i64
    };
    let down = |vk: u32| GetAsyncKeyState(vk as i32) < 0;
    let keys = [
        VK_CONTROL,
        VK_LCONTROL,
        VK_RCONTROL,
        VK_MENU,
        VK_LMENU,
        VK_RMENU,
    ]
    .map(|vk| (vk, down(vk)));
    let read = INPUT_CTRL_ALT_KEYS.with(|record| record.get()).read(
        |vk| keys.iter().any(|&(key, is_down)| key == vk && is_down),
        layout,
    );
    let shift = GetAsyncKeyState(VK_SHIFT) < 0;
    let meta = GetAsyncKeyState(VK_LWIN) < 0 || GetAsyncKeyState(VK_RWIN) < 0;
    ((read.ctrl, shift, read.alt, meta), read)
}

/// [`input_modifiers`] with the layout of the foreground window's thread
/// now, for a pointer action.
unsafe fn input_modifiers_foreground() -> super::held_keys::ModifiersHeld {
    input_modifiers(GetWindowThreadProcessId(GetForegroundWindow(), None))
}

// ---------------------------------------------------------------------------
// WindowsAccessibilityBackend
// ---------------------------------------------------------------------------

/// Windows-specific implementation of the [`AccessibilityBackend`] trait.
///
/// Each worker thread creates its own instance. The `init()` method
/// initialises a COM STA apartment and creates an `IUIAutomation` instance.
/// The `cleanup()` method drops the COM interface and calls `CoUninitialize`.
///
/// # Safety — `Send` impl
///
/// `IUIAutomation` is a COM interface that lives in a COM STA apartment.
/// COM STA objects are normally not `Send` because they must be accessed from
/// the thread that created them. In our architecture each worker creates its
/// own COM apartment and its own `IUIAutomation` instance, and the backend is
/// moved into the worker thread *before* `init()` is called. The `uia` field
/// is `None` during the move and is only populated on the worker thread.
/// Therefore the `Send` bound is safe.
pub struct WindowsAccessibilityBackend {
    uia: Option<IUIAutomation>,
    /// The capture's self-capture exclusion and target application (`0`:
    /// none), as the Input_Thread reads them: what the scope filters judge
    /// the process of a described element by (`scope_keeps_process`).
    excluded_pid: Arc<AtomicU32>,
    included_pid: Arc<AtomicU32>,
    /// The element last described by `focused_element_marked`, kept so
    /// `focused_is_marked` can ask UIA whether the focused element is that
    /// very element. `None` during the move into the worker thread, like
    /// `uia`; set, read and dropped (in `cleanup`) on that thread only.
    marked: std::cell::RefCell<Option<IUIAutomationElement>>,
    /// The element `marked` held before the last `focused_element_marked`,
    /// kept so `same_as_marked_before` can ask UIA whether the two are one
    /// element. Kept like `marked`.
    marked_before: std::cell::RefCell<Option<IUIAutomationElement>>,
}

impl WindowsAccessibilityBackend {
    /// The element of the control with window handle `control` and what the
    /// control is right now; `None` when the window is gone or UI Automation
    /// gives no element for it.
    ///
    /// The control holds the focus only itself when nothing below it can take
    /// the keyboard focus. `FindFirst` answers "none" as a null element, which
    /// arrives here as an error that carries a success code; any real failure
    /// leaves the question open, and an open question is answered as a window
    /// that holds others.
    unsafe fn control_element(
        &self,
        control: i64,
    ) -> Option<(IUIAutomationElement, ControlNature)> {
        let uia = self.uia.as_ref()?;
        let hwnd = HWND(control as *mut _);
        if control == 0 || !IsWindow(Some(hwnd)).as_bool() {
            return None;
        }
        let element = uia
            .ElementFromHandle(UIA_HWND(control as isize as *mut _))
            .ok()?;
        let Ok(focusable) = uia.CreatePropertyCondition(
            UIA_IsKeyboardFocusablePropertyId,
            Variant::from(true).as_raw(),
        ) else {
            return Some((element, ControlNature::Shared));
        };
        let nature = match element.FindFirst(TreeScope_Descendants, &focusable) {
            Err(none) if none.code().is_ok() => ControlNature::Own {
                password: get_is_password(&element),
            },
            _ => ControlNature::Shared,
        };
        Some((element, nature))
    }
}

impl WindowsAccessibilityBackend {
    /// [`AccessibilityBackend::describe_control`], with `taken` run once the
    /// control's element is in hand and before anything is read from it: the
    /// moment its program can close the control's window. A test closes the
    /// window there.
    #[doc(hidden)]
    pub fn describe_control_once_taken(&self, control: i64, taken: impl FnOnce()) -> ControlLook {
        let Some(uia) = self.uia.as_ref() else {
            return ControlLook::Gone;
        };
        unsafe {
            match self.control_element(control) {
                Some((element, ControlNature::Own { .. })) => {
                    taken();
                    let description = uia_element_to_description(uia, &element);
                    // An element whose window was destroyed after it was
                    // taken still answers, with empty defaults: what was read
                    // from it describes nothing (a bare "Pane"). A handle
                    // that is a window still at the end was one at every
                    // read.
                    if !IsWindow(Some(HWND(control as *mut _))).as_bool() {
                        return ControlLook::Gone;
                    }
                    match description {
                        Some(description) => ControlLook::Own(Box::new(description)),
                        None => ControlLook::Gone,
                    }
                }
                Some((_, ControlNature::Shared)) => ControlLook::Shared,
                _ => ControlLook::Gone,
            }
        }
    }

    /// [`AccessibilityBackend::describe_focus_event`], with `taken` run once
    /// the reported control's element is in hand and before anything is read
    /// from it, as [`Self::describe_control_once_taken`] has it.
    #[doc(hidden)]
    pub fn describe_focus_event_once_taken(
        &self,
        window: i64,
        object: i64,
        child: i64,
        taken: impl FnOnce(),
    ) -> Option<ElementDescription> {
        // A part of a window has no handle to be read by: UI Automation
        // gives no element for the accessible object of a control it serves
        // itself (`ElementFromIAccessible` refuses those), so the caller
        // reads the focused element for such a report.
        if window == 0 || super::worker_pool::focus_names_a_part(object, child) {
            return None;
        }
        // The reported control, looked at as any control is by its handle:
        // one that holds other elements, or that closed before its
        // description was read to the end, gives no element.
        match self.describe_control_once_taken(window, taken) {
            ControlLook::Own(element) => Some(*element),
            ControlLook::Shared | ControlLook::Gone => None,
        }
    }
}

// SAFETY: See doc comment on the struct. The IUIAutomation instance is created
// and used exclusively on the worker thread that owns this backend.
unsafe impl Send for WindowsAccessibilityBackend {}

impl WindowsAccessibilityBackend {
    /// Create a new backend with no COM initialisation.
    /// Call `init()` on the worker thread to set up COM and UIA.
    pub fn new() -> Self {
        Self::in_scope_of(Arc::new(AtomicU32::new(0)), Arc::new(AtomicU32::new(0)))
    }

    /// A backend that judges the process of a described element by the
    /// capture's own scope settings: `excluded_pid` and `included_pid` are
    /// the atomics the capture's Input_Thread reads (`0`: none).
    pub fn in_scope_of(excluded_pid: Arc<AtomicU32>, included_pid: Arc<AtomicU32>) -> Self {
        Self {
            uia: None,
            excluded_pid,
            included_pid,
            marked: std::cell::RefCell::new(None),
            marked_before: std::cell::RefCell::new(None),
        }
    }
}

impl Default for WindowsAccessibilityBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl AccessibilityBackend for WindowsAccessibilityBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        unsafe {
            // MTA (multithreaded apartment), not STA. These worker threads are
            // pure UI Automation *clients*: they own no windows and run no
            // message pump. Microsoft's UIA threading guidance prescribes MTA
            // for exactly this profile (separate thread, no windows, calls UIA
            // across the desktop including the app's own UI):
            // https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-threading
            //
            // The previous STA model was a latent deadlock: an STA thread must
            // pump messages while a cross-apartment/cross-process UIA call is
            // outstanding, but these workers never pump — so a UIA call against
            // an unresponsive window could hang the worker indefinitely (the
            // root cause behind the capture.stop() hangs). MTA removes the pump
            // obligation; COM marshals calls without requiring the caller to
            // pump. Each worker owns its own IUIAutomation instance. The one
            // live element handed to another thread is the field the value
            // listener watches (DCP-18), and only where the element says it
            // can be used from any thread (`AgileElement`).
            CoInitializeEx(None, COINIT_MULTITHREADED as u32)
                .ok()
                .map_err(|e| CaptureError::ComInit(e.to_string()))?;
            let uia = searching_client()
                .map_err(|e| CaptureError::ComInit(format!("IUIAutomation: {e}")))?;
            self.uia = Some(uia);
        }
        warm_layout_tables();
        Ok(())
    }

    fn cleanup(&mut self) {
        // Drop the COM interfaces before uninitialising COM.
        *self.marked.borrow_mut() = None;
        *self.marked_before.borrow_mut() = None;
        self.uia = None;
        unsafe {
            CoUninitialize();
        }
    }

    fn element_at_point(&self, x: i32, y: i32) -> Option<ElementDescription> {
        let uia = self.uia.as_ref()?;
        let pt = POINT { x, y };
        let element = unsafe { uia.ElementFromPoint(pt).ok()? };
        unsafe { uia_element_to_description(uia, &element) }
    }

    fn focused_element(&self) -> Option<ElementDescription> {
        let uia = self.uia.as_ref()?;
        let focused = unsafe { uia.GetFocusedElement().ok()? };
        unsafe { uia_element_to_description(uia, &focused) }
    }

    fn focused_is_desktop(&self) -> bool {
        let Some(uia) = self.uia.as_ref() else {
            return false;
        };
        unsafe {
            match (uia.GetFocusedElement(), uia.GetRootElement()) {
                (Ok(focused), Ok(root)) => uia
                    .CompareElements(&focused, &root)
                    .is_ok_and(|same| same.as_bool()),
                _ => false,
            }
        }
    }

    fn scroll_position_at_point(&self, x: i32, y: i32) -> Option<ScrollPosition> {
        let uia = self.uia.as_ref()?;
        unsafe {
            // Both the element at the point and its ancestors are taken in
            // the Raw view: a provider can leave a container that scrolls
            // out of the Control view (Chromium does with a web page's
            // scroll box), and ElementFromPoint alone gives the nearest
            // Control-view element, passing over it (desktop DCP-13).
            let walker = uia.RawViewWalker().ok()?;
            let request = raw_view_request(uia)?;
            let mut current = uia
                .ElementFromPointBuildCache(POINT { x, y }, &request)
                .ok()?;
            for _ in 0..SELECTION_WALK_LIMIT {
                let scrolls = property_value(&current, UIA_IsScrollPatternAvailablePropertyId)
                    .and_then(|v| v.as_bool())
                    == Some(true);
                if scrolls {
                    // An axis the container says it cannot scroll on is
                    // UIA_ScrollPatternNoScroll (-1), whatever percent it
                    // gives: a Win32 edit with no horizontal scroll bar
                    // answers 0 for that axis's percent. A container that
                    // scrolls on neither axis (a list with no overflow) is
                    // passed over.
                    let axis = |scrollable, percent| {
                        if property_value(&current, scrollable).and_then(|v| v.as_bool())
                            == Some(false)
                        {
                            Some(NO_SCROLL)
                        } else {
                            property_value(&current, percent).and_then(|v| v.as_f64())
                        }
                    };
                    let vertical = axis(
                        UIA_ScrollVerticallyScrollablePropertyId,
                        UIA_ScrollVerticalScrollPercentPropertyId,
                    )?;
                    let horizontal = axis(
                        UIA_ScrollHorizontallyScrollablePropertyId,
                        UIA_ScrollHorizontalScrollPercentPropertyId,
                    )?;
                    if vertical != NO_SCROLL || horizontal != NO_SCROLL {
                        return Some(ScrollPosition {
                            vertical_percent: vertical,
                            horizontal_percent: horizontal,
                            element: describe_in_view(uia, &current, UiaView::Raw)?,
                        });
                    }
                }
                current = walker.GetParentElement(&current).ok()?;
            }
            None
        }
    }

    fn settle_names(&self, element: ElementDescription, x: i32, y: i32) -> ElementDescription {
        let found = match (self.uia.as_ref(), element.unsettled.held()) {
            (Some(uia), Some((props, window_handle))) => unsafe {
                settle_pre_captured(uia, props, *window_handle, x, y)
            },
            _ => None,
        };
        // No answer is a search that did not complete: names are withheld
        // only as what the chain itself reports says.
        settled(element, found.unwrap_or_default())
    }

    fn focused_element_marked(&self) -> Option<ElementDescription> {
        // Nothing is marked unless this call describes an element.
        let before = self.marked.borrow_mut().take();
        *self.marked_before.borrow_mut() = before;
        let uia = self.uia.as_ref()?;
        let focused = unsafe { uia.GetFocusedElement().ok()? };
        // The element's own reads only, no name written but the window's
        // title: the search of its window and the locator counts take long
        // enough for the focus to move, and are read in `settle_marked`,
        // after the worker's check of the focus.
        let description = unsafe {
            uia_element_to_description_unmeasured(uia, &focused, timing::ExtraReads::Always)?
        };
        *self.marked.borrow_mut() = Some(focused);
        Some(description)
    }

    fn bounded<R>(&self, describe: impl FnOnce() -> R) -> R {
        let _bounded = WaitBounded::set();
        describe()
    }

    fn bounded_for_focus<R>(&self, describe: impl FnOnce() -> R) -> R {
        let _bounded = WaitBounded::set();
        let _always = HandOnAlways::set();
        describe()
    }

    fn settle_marked(&self, first: ElementDescription) -> ElementDescription {
        let Some(uia) = self.uia.as_ref() else {
            return first;
        };
        let Some(marked) = self.marked.borrow().clone() else {
            return first;
        };
        // A marked element that cannot be read any more (it went with its
        // window), before or during the read, keeps the first description,
        // which writes no name but the window's title: a read of a gone
        // element gives its properties at their defaults.
        if unsafe { marked.CurrentProcessId() }.is_err() {
            return first;
        }
        // The keys behind this one wait on it: a search of the window still
        // running after a short wait leaves a description of the element's
        // own reads, no name written but the window's title.
        let whole = {
            let _bounded = WaitBounded::set();
            unsafe { uia_element_to_description(uia, &marked) }
        };
        let Some(whole) = whole else {
            return first;
        };
        // Gone during the read: what was read of it is in part defaults.
        if unsafe { marked.CurrentProcessId() }.is_err() {
            return first;
        }
        whole
    }

    fn focused_is_marked(&self) -> Option<bool> {
        let uia = self.uia.as_ref()?;
        let marked = self.marked.borrow();
        let marked = marked.as_ref()?;
        unsafe {
            let focused = uia.GetFocusedElement().ok()?;
            Some(uia.CompareElements(marked, &focused).ok()?.as_bool())
        }
    }

    fn same_as_marked_before(&self) -> Option<bool> {
        let uia = self.uia.as_ref()?;
        let marked = self.marked.borrow();
        let before = self.marked_before.borrow();
        unsafe {
            Some(
                uia.CompareElements(marked.as_ref()?, before.as_ref()?)
                    .ok()?
                    .as_bool(),
            )
        }
    }

    fn focus_epoch(&self) -> u64 {
        FOCUS_EPOCH.load(Ordering::SeqCst)
    }

    fn keys_dispatched(&self, window: i64) -> u64 {
        KEYS_DISPATCHED.latest(window)
    }

    fn watch_value(&self, control: i64, window: i64) -> u64 {
        // The field's identity, so that a password answer one of its watches
        // received holds for its later watches (DCP-11): a control by its
        // window handle, an element by its UI Automation RuntimeId. A handle
        // or RuntimeId the system gives again to another field carries the
        // mark to that field, which then is masked.
        let (target, key) = if control != 0 {
            (
                WatchTarget::Control(control),
                Some(FieldKey::from(vec![1, control])),
            )
        } else {
            let marked = self.marked.borrow();
            let key = marked.as_ref().and_then(|element| {
                let id = unsafe { element.GetCurrentPropertyValue(UIA_RuntimeIdPropertyId) }
                    .ok()
                    .map(|v| unsafe { Variant::from_raw(v) })
                    .and_then(|v| v.as_i32_array())
                    .filter(|id| !id.is_empty())?;
                Some(FieldKey::from(
                    std::iter::once(2)
                        .chain(id.into_iter().map(i64::from))
                        .collect::<Vec<i64>>(),
                ))
            });
            match marked.as_ref().and_then(AgileElement::of) {
                Some(element) => (WatchTarget::Element(element), key),
                // Not to be handed to another thread: read as before.
                None => {
                    with_value_listener(|listener| listener.unwatch());
                    return 0;
                }
            }
        };
        with_value_listener(|listener| listener.watch(target, window, key)).unwrap_or(0)
    }

    fn end_value_watch(&self) {
        with_value_listener(|listener| listener.unwatch());
    }

    fn carried_value(&self, watch: u64, number: u64) -> Option<CarriedValue> {
        with_value_listener(|listener| listener.take(watch, number)).flatten()
    }

    fn watch_field_marked_before(&self, watch: u64) -> bool {
        with_value_listener(|listener| listener.marked_before(watch)).unwrap_or(false)
    }

    fn is_foreground_window(&self, window_handle: i64) -> bool {
        if window_handle == 0 {
            return false;
        }
        let hwnd = HWND(window_handle as *mut _);
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool() {
                return false;
            }
            let foreground = GetForegroundWindow();
            if foreground.0.is_null() {
                return false;
            }
            // Compare top-level windows: a value change comes from a control
            // inside the window, a keystroke from the window itself.
            let root_of = |h: HWND| {
                let root = GetAncestor(h, GA_ROOT as u32);
                if root.0.is_null() {
                    h.0
                } else {
                    root.0
                }
            };
            root_of(hwnd) == root_of(foreground)
        }
    }

    fn focused_control(&self) -> i64 {
        unsafe {
            let foreground = GetForegroundWindow();
            if foreground.0.is_null() {
                return 0;
            }
            focused_control_of_thread(GetWindowThreadProcessId(foreground, None))
        }
    }

    fn control_nature(&self, control: i64) -> ControlNature {
        match unsafe { self.control_element(control) } {
            Some((_, nature)) => nature,
            None => ControlNature::Gone,
        }
    }

    fn describe_control(&self, control: i64) -> ControlLook {
        self.describe_control_once_taken(control, || {})
    }

    /// A report that names its window as a whole is the window's own
    /// element where the window holds the focus only itself; where it holds
    /// other focusable elements the report does not say which has the focus,
    /// and no element is given. Nor is one given for a report that names a
    /// part of a window: the caller reads the focused element for those.
    fn describe_focus_event(
        &self,
        window: i64,
        object: i64,
        child: i64,
    ) -> Option<ElementDescription> {
        self.describe_focus_event_once_taken(window, object, child, || {})
    }

    fn control_value(&self, control: i64) -> Option<String> {
        let uia = self.uia.as_ref()?;
        let hwnd = HWND(control as *mut _);
        unsafe {
            if control == 0 || !IsWindow(Some(hwnd)).as_bool() {
                return None;
            }
            let element = uia
                .ElementFromHandle(UIA_HWND(control as isize as *mut _))
                .ok()?;
            // Whole: an entered value is never cut.
            value_held(&element)
        }
    }

    fn control_is_password(&self, control: i64) -> bool {
        let Some(uia) = self.uia.as_ref() else {
            return false;
        };
        let hwnd = HWND(control as *mut _);
        unsafe {
            if control == 0 || !IsWindow(Some(hwnd)).as_bool() {
                return false;
            }
            uia.ElementFromHandle(UIA_HWND(control as isize as *mut _))
                .map(|element| get_is_password(&element))
                .unwrap_or(false)
        }
    }

    fn control_has_password_style(&self, control: i64) -> bool {
        let hwnd = HWND(control as *mut _);
        unsafe {
            if control == 0 || !IsWindow(Some(hwnd)).as_bool() {
                return false;
            }
            edit_class_takes_password_style(&get_class_name(hwnd))
                && GetWindowLongW(hwnd, GWL_STYLE) & ES_PASSWORD != 0
        }
    }

    fn window_title(&self, window_handle: i64) -> String {
        let hwnd = HWND(window_handle as *mut _);
        unsafe { get_window_title(hwnd) }
    }

    fn process_name(&self, window_handle: i64) -> String {
        let hwnd = HWND(window_handle as *mut _);
        unsafe { get_process_name_for_hwnd(hwnd) }
    }

    fn process_name_of(&self, process_id: u32) -> Option<String> {
        process_exe_name(process_id)
    }

    fn key_value(&self, layout: i64, key_code: u32, held: super::key_value::Held) -> u32 {
        layout_key_value(layout, key_code, held)
    }

    fn composed(
        &self,
        layout: i64,
        accent: super::layout_file::Accent,
        base: char,
    ) -> Result<Option<super::layout_file::Composed>, NoList> {
        layout_composed(layout, accent, base)
    }

    fn layout_alt_gr(&self, layout: i64) -> Option<bool> {
        layout_alt_gr(layout)
    }

    fn scope_keeps_process(&self, process_id: u32, window: i64) -> bool {
        let set = |pid: &Arc<AtomicU32>| Some(pid.load(Ordering::SeqCst)).filter(|pid| *pid != 0);
        described_element_scope_decision(
            process_id,
            set(&self.included_pid),
            set(&self.excluded_pid),
            windows_should_keep_event,
            |excl| window != 0 && unsafe { is_owned_by_excluded(HWND(window as *mut _), excl) },
        )
    }

    fn process_id_of(&self, window_handle: i64) -> u32 {
        let mut process_id = 0u32;
        unsafe {
            GetWindowThreadProcessId(HWND(window_handle as *mut _), Some(&mut process_id));
        }
        process_id
    }

    /// A `WM_NULL` sent to the control's own window, which its thread
    /// answers once it is back at its message loop; a thread the system
    /// already counts as hung is not waited on at all.
    fn answers_promptly(&self, control: i64) -> bool {
        unsafe {
            SendMessageTimeoutW(
                HWND(control as *mut _),
                WM_NULL as u32,
                WPARAM(0),
                LPARAM(0),
                SMTO_ABORTIFHUNG as u32,
                super::worker_pool::PROMPT_ANSWER_MS,
                None,
            )
            .0 != 0
        }
    }

    fn read_file_dialog_path(&self, window_handle: i64) -> Option<(String, String)> {
        let uia = self.uia.as_ref()?;
        file_dialog_path(uia, window_handle, DialogRead::AnyWay)
    }

    fn file_on_disk(&self, shown_path: &str) -> Option<String> {
        file_on_disk(shown_path)
    }

    fn root_window_handle(&self, window_handle: i64) -> i64 {
        let hwnd = HWND(window_handle as *mut _);
        let root = unsafe { GetAncestor(hwnd, GA_ROOT as u32) };
        if root.0.is_null() {
            window_handle
        } else {
            root.0 as i64
        }
    }

    fn root_window_at_point(&self, x: i32, y: i32) -> i64 {
        let at = unsafe { WindowFromPoint(POINT { x, y }) };
        if at.0.is_null() {
            return 0;
        }
        self.root_window_handle(at.0 as i64)
    }

    fn window_rect(&self, window_handle: i64) -> Option<super::WindowRect> {
        top_level_rect(HWND(input_root_of(window_handle) as *mut _))
    }

    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        let uia = self.uia.as_ref()?;
        let focused = unsafe { uia.GetFocusedElement().ok()? };

        // Try to get the SelectionPattern from the focused element.
        let pattern: IUIAutomationSelectionPattern = unsafe {
            let pattern_obj = focused.GetCurrentPattern(UIA_SelectionPatternId).ok()?;
            pattern_obj.cast().ok()?
        };

        // Get the current selection array.
        let selection = unsafe { pattern.GetCurrentSelection().ok()? };
        let count = unsafe { selection.Length().ok()? };
        if count == 0 {
            return None;
        }

        // Get the first selected element.
        let selected_element = unsafe { selection.GetElement(0).ok()? };

        // Build the element description for the selected item.
        let description = unsafe { uia_element_to_description(uia, &selected_element)? };

        // Get the name of the selected item.
        let name = unsafe { get_string_property(&selected_element, UIA_NamePropertyId) };

        Some((description, name))
    }

    fn selection_control(&self, raw: &RawEvent) -> Option<SelectionControl> {
        let uia = self.uia.as_ref()?;
        unsafe {
            let walker = uia.ControlViewWalker().ok()?;
            let focused = uia.GetFocusedElement().ok();
            // The event's own window names the list a classic control
            // changed; a control drawn inside its window (WPF, WinUI) reports
            // the window, and the focus is then where the choice was made.
            let from_event = (raw.window_handle != 0)
                .then(|| {
                    uia.ElementFromHandle(UIA_HWND(raw.window_handle as isize as *mut _))
                        .ok()
                })
                .flatten();
            let control = from_event
                .as_ref()
                .and_then(|element| selection_container_of(&walker, element))
                .or_else(|| {
                    focused
                        .as_ref()
                        .and_then(|element| selection_container_of(&walker, element))
                })?;
            let holds_focus = focused
                .as_ref()
                .is_some_and(|element| is_or_is_within(uia, &walker, element, &control));
            let element = uia_element_to_description(uia, &control)?;
            let read = first_selected_name(&control).or_else(|| {
                let list = first_descendant_of_type(uia, &control, UIA_LIST_CONTROL_TYPE)?;
                first_selected_name(&list)
            });
            let nothing_chosen = matches!(read, Some(None));
            let item = read.flatten();
            let own_edit = if element.tag == "ComboBox" {
                first_descendant_of_type(uia, &control, UIA_EditControlTypeId.0)
                    .map(|edit| {
                        i64::from(get_i32_property(&edit, UIA_NativeWindowHandlePropertyId))
                    })
                    .unwrap_or(0)
            } else {
                0
            };
            Some(SelectionControl {
                element,
                item,
                nothing_chosen,
                holds_focus,
                own_edit,
            })
        }
    }
}

/// `UIA_ListControlTypeId` (`UIAutomationClient.h`).
const UIA_LIST_CONTROL_TYPE: i32 = 50008;

/// `UIA_ScrollPatternNoScroll` (`UIAutomationClient.h`): the scroll percent
/// of an axis a container does not scroll on.
const NO_SCROLL: f64 = -1.0;

/// How far up the tree a walk from an element to its control, its window or
/// its scroll container goes at most: a bound against a provider whose
/// parents never end, deeper than any control's items nest.
const SELECTION_WALK_LIMIT: usize = 64;

/// The control a selection in `element` is made in: the nearest list, combo
/// box, tree or data grid at or above it within its window, and the combo
/// box where that is a list belonging to one; `None` when there is none
/// below the window.
unsafe fn selection_container_of(
    walker: &IUIAutomationTreeWalker,
    element: &IUIAutomationElement,
) -> Option<IUIAutomationElement> {
    let tag_of = |e: &IUIAutomationElement| {
        control_type_name(get_i32_property(e, UIA_ControlTypePropertyId))
    };
    let mut current = element.clone();
    for _ in 0..SELECTION_WALK_LIMIT {
        match tag_of(&current) {
            "List" => {
                return match walker.GetParentElement(&current).ok() {
                    Some(parent) if tag_of(&parent) == "ComboBox" => Some(parent),
                    _ => Some(current),
                }
            }
            "ComboBox" | "Tree" | "DataGrid" => return Some(current),
            "Window" => return None,
            _ => current = walker.GetParentElement(&current).ok()?,
        }
    }
    None
}

/// Whether `element` is `control` or lies anywhere under it.
unsafe fn is_or_is_within(
    uia: &IUIAutomation,
    walker: &IUIAutomationTreeWalker,
    element: &IUIAutomationElement,
    control: &IUIAutomationElement,
) -> bool {
    let mut current = element.clone();
    for _ in 0..SELECTION_WALK_LIMIT {
        if uia
            .CompareElements(&current, control)
            .map(|same| same.as_bool())
            .unwrap_or(false)
        {
            return true;
        }
        match walker.GetParentElement(&current) {
            Ok(parent) => current = parent,
            Err(_) => return false,
        }
    }
    false
}

/// `control`'s selection as read: the Name of its first item, `Some(None)`
/// where it holds none, and `None` where it could not be read.
unsafe fn first_selected_name(control: &IUIAutomationElement) -> Option<Option<String>> {
    let pattern: IUIAutomationSelectionPattern = control
        .GetCurrentPattern(UIA_SelectionPatternId)
        .ok()?
        .cast()
        .ok()?;
    let selection = pattern.GetCurrentSelection().ok()?;
    if selection.Length().ok()? == 0 {
        return Some(None);
    }
    let item = selection.GetElement(0).ok()?;
    Some(Some(get_string_property(&item, UIA_NamePropertyId)))
}

/// The first element of control type `control_type` under `parent`.
unsafe fn first_descendant_of_type(
    uia: &IUIAutomation,
    parent: &IUIAutomationElement,
    control_type: i32,
) -> Option<IUIAutomationElement> {
    use super::win32_bindings::TreeScope_Descendants;
    let condition = uia
        .CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            Variant::from(control_type).as_raw(),
        )
        .ok()?;
    parent.FindFirst(TreeScope_Descendants, &condition).ok()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::{
        control_type_name, get_parent_pid, get_process_exe_name, is_descendant_of,
        is_password_value, is_recognized_by_exe_name, layout_char, windows_should_keep_event,
        GetCurrentThreadId, MapVirtualKeyExW, Variant, BSTR, HKL, VT_EMPTY,
    };
    use super::{drag_start_source, in_the_input_root, DragSource, WindowAtInput};
    use crate::capture::key_value::{
        answer_of, dead_as_held_of, key_value_name, value_as_pressed, Held, LayoutAnswer,
        LayoutAnswers,
    };
    use crate::capture::uia_core_api::UiaGetReservedNotSupportedValue;
    use crate::capture::win32_bindings::VARIANT;
    use crate::capture::win32_bindings::{
        GetKeyboardLayoutList, LoadKeyboardLayoutW, UnloadKeyboardLayout, KLF_NOTELLSHELL,
        MAPVK_VSC_TO_VK,
    };
    use crate::capture::worker_pool::is_punctuation_key;

    // -- a process named by its id (docent#761) -------------------------------

    /// A process is named by its id as its windows are named, with no window
    /// needed: the name a context switch states when its window closed before
    /// a worker got to it. The test process names itself.
    #[test]
    fn a_process_is_named_by_its_id_as_its_windows_are() {
        let backend = super::WindowsAccessibilityBackend::new();
        let exe = std::env::current_exe().unwrap();
        let expected = exe.file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(
            super::AccessibilityBackend::process_name_of(&backend, std::process::id()),
            Some(expected)
        );
    }

    /// A process that has exited is named by no id: the switch then falls
    /// back to its window, and never states "pid:<n>" as a name read by id.
    #[test]
    fn a_process_that_has_exited_is_named_by_no_id() {
        let backend = super::WindowsAccessibilityBackend::new();
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "exit"])
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        drop(child);
        assert_eq!(
            super::AccessibilityBackend::process_name_of(&backend, pid),
            None
        );
    }

    /// The Input_Thread reads a window's title with a foreground event, the
    /// title a switch written after its window closed keeps (docent#801): a
    /// titled window gives its title, and a window that is gone gives none.
    #[test]
    #[serial_test::serial(real_windows)]
    fn a_window_s_title_is_read_with_its_foreground_event_and_none_once_it_is_gone() {
        use crate::capture::win32_bindings::{CreateWindowExW, DestroyWindow};
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                windows_core::w!("STATIC"),
                windows_core::w!("Docent title read"),
                0,
                0,
                0,
                100,
                100,
                None,
                None,
                None,
                Some(std::ptr::null()),
            )
        };
        assert!(!hwnd.0.is_null(), "failed to create a window");
        assert_eq!(
            super::input_window_title(hwnd),
            Some("Docent title read".to_string())
        );
        assert!(
            unsafe { DestroyWindow(hwnd) }.as_bool(),
            "failed to destroy the window"
        );
        assert_eq!(super::input_window_title(hwnd), None);
    }

    /// A window title longer than the read's buffer is cut to 511 UTF-16
    /// units, by the worker's read and by the Input_Thread's alike, as the
    /// session format's `context_switch` row states for `title`.
    #[test]
    #[serial_test::serial(real_windows)]
    fn a_title_longer_than_511_units_is_cut_to_511_by_both_title_reads() {
        use crate::capture::win32_bindings::{CreateWindowExW, DestroyWindow};
        let title: Vec<u16> = "t"
            .repeat(600)
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                windows_core::w!("STATIC"),
                windows_core::PCWSTR(title.as_ptr()),
                0,
                0,
                0,
                100,
                100,
                None,
                None,
                None,
                Some(std::ptr::null()),
            )
        };
        assert!(!hwnd.0.is_null(), "failed to create a window");
        let worker_read = unsafe { super::get_window_title(hwnd) };
        let input_read = super::input_window_title(hwnd);
        assert!(
            unsafe { DestroyWindow(hwnd) }.as_bool(),
            "failed to destroy the window"
        );
        assert_eq!(worker_read, "t".repeat(511));
        assert_eq!(input_read, Some("t".repeat(511)));
    }

    /// An executable path longer than the read's buffer leaves a fragment of
    /// it as the name, as the session format's `context_switch` row states
    /// for `source`. The read stands in for `GetModuleFileNameExW`, which
    /// cuts the path to the buffer, keeping one unit for its end mark.
    #[test]
    fn an_executable_path_longer_than_511_units_leaves_a_fragment_as_the_name() {
        let path: Vec<u16> = format!("C:\\{}\\app.exe", "d".repeat(600))
            .encode_utf16()
            .collect();
        let read_like_the_system = |buf: &mut [u16]| {
            let kept = path.len().min(buf.len() - 1);
            buf[..kept].copy_from_slice(&path[..kept]);
            buf[kept] = 0;
            kept as u32
        };
        assert_eq!(
            super::exe_name_read_by(read_like_the_system),
            Some("d".repeat(511 - 3))
        );
        assert_eq!(
            super::exe_name_read_by(|buf: &mut [u16]| {
                let short: Vec<u16> = "C:\\Apps\\app.exe".encode_utf16().collect();
                buf[..short.len()].copy_from_slice(&short);
                short.len() as u32
            }),
            Some("app.exe".to_string())
        );
        assert_eq!(super::exe_name_read_by(|_| 0), None);
    }

    /// What the Input_Thread reads of an event's window at the input
    /// (`input_window_at`): the top-level window and its rectangle while the
    /// window is there, and no rectangle once it is gone. And what the read
    /// costs the hooks, which make it for every event they dispatch: under
    /// 50 microseconds a read on average, measured over 2000 reads (printed
    /// with `--nocapture`).
    #[test]
    #[serial_test::serial(real_windows)]
    fn the_window_read_at_the_input_is_cheap_and_has_no_rect_once_the_window_is_gone() {
        use crate::capture::win32_bindings::{CreateWindowExW, DestroyWindow};
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                windows_core::w!("STATIC"),
                windows_core::w!("Docent window read"),
                // A pop-up: an overlapped window is held to the system's
                // smallest width for a title bar, so its rectangle is not the
                // one asked for.
                0x8000_0000,
                30,
                40,
                120,
                90,
                None,
                None,
                None,
                Some(std::ptr::null()),
            )
        };
        assert!(!hwnd.0.is_null(), "failed to create a window");
        let read = super::input_window_at(hwnd.0 as i64);
        assert_eq!(read.root, hwnd.0 as i64);
        assert_eq!(
            read.rect,
            Some(crate::capture::WindowRect {
                x: 30,
                y: 40,
                width: 120,
                height: 90,
            })
        );

        const READS: u32 = 2000;
        let started = std::time::Instant::now();
        let mut slowest = std::time::Duration::ZERO;
        for _ in 0..READS {
            let one = std::time::Instant::now();
            std::hint::black_box(super::input_window_at(std::hint::black_box(hwnd.0 as i64)));
            slowest = slowest.max(one.elapsed());
        }
        let mean = started.elapsed() / READS;
        println!("window read at the input: mean {mean:?}, slowest {slowest:?} over {READS} reads");
        assert!(
            mean < std::time::Duration::from_micros(50),
            "the window read costs the hooks {mean:?} a read on average"
        );

        assert!(
            unsafe { DestroyWindow(hwnd) }.as_bool(),
            "failed to destroy the window"
        );
        let gone = super::input_window_at(hwnd.0 as i64);
        assert_eq!(
            gone.root, hwnd.0 as i64,
            "a window that is gone is its own root"
        );
        assert_eq!(gone.rect, None);
    }

    // -- a punctuation key's layout character (docent#691) --------------------

    /// A keyboard layout loaded for a test, by its layout id, and unloaded
    /// when the test ends unless it was loaded before.
    struct LoadedLayout {
        hkl: HKL,
        unload: bool,
    }

    impl LoadedLayout {
        fn load(id: &str, language: usize) -> Self {
            let wide: Vec<u16> = id.encode_utf16().chain(Some(0)).collect();
            // SAFETY: the list is read into a buffer of the size the first call
            // reports, and the id is a NUL-terminated UTF-16 string that lives
            // across the call.
            unsafe {
                let mut loaded = vec![HKL::default(); GetKeyboardLayoutList(0, None) as usize];
                let n = GetKeyboardLayoutList(loaded.len() as i32, Some(loaded.as_mut_ptr()));
                loaded.truncate(n.max(0) as usize);
                let hkl = LoadKeyboardLayoutW(
                    windows_core::PCWSTR(wide.as_ptr()),
                    KLF_NOTELLSHELL as u32,
                );
                assert!(!hkl.0.is_null(), "layout {id} must load");
                // The language half of the handle: the layout asked for, not a
                // substitute.
                assert_eq!(hkl.0 as usize & 0xFFFF, language, "layout {id}");
                LoadedLayout {
                    hkl,
                    unload: !loaded.contains(&hkl),
                }
            }
        }

        /// The virtual-key code this layout gives the key at `scan_code`.
        fn vk_at(&self, scan_code: u32) -> u32 {
            // SAFETY: a read of a loaded layout's tables.
            unsafe { MapVirtualKeyExW(scan_code, MAPVK_VSC_TO_VK as u32, Some(self.hkl)) }
        }

        /// This layout's answers for every key and combination of modifiers,
        /// as the keyboard hook takes them.
        fn answers(&self) -> Box<LayoutAnswers> {
            let mut answers = Box::new(LayoutAnswers::new());
            // SAFETY: reads of a loaded layout's tables that leave the key state.
            assert!(
                unsafe { super::fill_layout_answers(self.hkl, &mut answers) },
                "the layout's answers must be taken"
            );
            answers
        }
    }

    /// The `key` value of typing key `vk` pressed with `held`, from a
    /// layout's answers.
    fn value(answers: &LayoutAnswers, hkl: HKL, vk: u32, held: Held) -> String {
        key_value_name(value_as_pressed(held, |with| {
            answers.get(hkl.0 as isize, vk, with)
        }))
    }

    const PLAIN: Held = Held {
        shift: false,
        ctrl: false,
        alt: false,
        caps_lock: false,
    };
    const SHIFT: Held = Held {
        shift: true,
        ..PLAIN
    };
    const CAPS_LOCK: Held = Held {
        caps_lock: true,
        ..PLAIN
    };
    const CTRL: Held = Held {
        ctrl: true,
        ..PLAIN
    };
    const ALT_GR: Held = Held {
        ctrl: true,
        alt: true,
        ..PLAIN
    };

    // Regression: #825 — whether a layout makes the right Alt AltGr is read
    // from the layout's own file: the Danish layout's flags hold AltGr, the
    // US layout's do not. A wrong place in the tables reads another version
    // and gives no answer, so `Some` proves the place too.
    // https://github.com/Arsarneq/docent/issues/825
    #[test]
    #[serial_test::serial(danish_layout)]
    fn regression_825_the_danish_layout_has_altgr_and_the_us_layout_has_none() {
        let danish = LoadedLayout::load("00000406", 0x0406);
        assert_eq!(
            super::layout_alt_gr(danish.hkl.0 as isize as i64),
            Some(true)
        );
        let us = LoadedLayout::load("00000409", 0x0409);
        assert_eq!(super::layout_alt_gr(us.hkl.0 as isize as i64), Some(false));
        // The German layout has AltGr too.
        let german = LoadedLayout::load("00000407", 0x0407);
        assert_eq!(
            super::layout_alt_gr(german.hkl.0 as isize as i64),
            Some(true)
        );
        assert_eq!(super::layout_alt_gr(0), None);
    }

    // Regression: #717 — the desktop named a key by its code, where the
    // extension names what the press means on the layout.
    // https://github.com/Arsarneq/docent/issues/717
    #[test]
    #[serial_test::serial(danish_layout)]
    fn regression_717_the_danish_layout_names_a_key_by_what_the_press_gives() {
        if !super::layout_read_leaves_key_state() {
            return; // a Windows before 10.0.14393: the layout is not asked
        }
        let danish = LoadedLayout::load("00000406", 0x0406);
        let answers = danish.answers();
        let key = |vk, held| value(&answers, danish.hkl, vk, held);
        // A letter in the case the press gives it; Ctrl gives no character,
        // so the key is named by its Shift and Caps Lock state alone.
        assert_eq!(key(0x41, PLAIN), "a");
        assert_eq!(key(0x41, SHIFT), "A");
        assert_eq!(key(0x41, CAPS_LOCK), "A");
        assert_eq!(key(0x41, CTRL), "a");
        assert_eq!(
            key(
                0x41,
                Held {
                    shift: true,
                    ..CTRL
                }
            ),
            "A"
        );
        // 1 with Shift, the key right of 0 alone and with Shift, AltGr and E.
        assert_eq!(key(0x31, SHIFT), "!");
        assert_eq!(key(0xBB, PLAIN), "+");
        assert_eq!(key(0xBB, SHIFT), "?");
        assert_eq!(key(0x45, ALT_GR), "\u{20ac}");
        // The key right of L (scan code 0x27) is `æ`.
        let ae = danish.vk_at(0x27);
        assert_eq!(key(ae, PLAIN), "æ");
        assert_eq!(key(ae, SHIFT), "Æ");
        assert_eq!(key(ae, CAPS_LOCK), "Æ");
        // The key right of `+` (scan code 0x0D): a dead key alone and with
        // Shift, `|` with AltGr.
        let acute = danish.vk_at(0x0D);
        assert_eq!(key(acute, PLAIN), "Dead");
        assert_eq!(key(acute, SHIFT), "Dead");
        assert_eq!(key(acute, ALT_GR), "|");
        // The space bar, and the numeric keypad with Num Lock on: the
        // decimal key gives a comma.
        assert_eq!(key(0x20, PLAIN), "Space");
        assert_eq!(key(0x61, PLAIN), "1");
        assert_eq!(key(0x6B, PLAIN), "+");
        assert_eq!(key(0x6E, PLAIN), ",");
        // A code the layout gives nothing.
        assert_eq!(key(0x07, PLAIN), "Unidentified");
        // Taking the answers left no accent pending.
        // SAFETY: a read of a loaded layout's tables.
        assert!(unsafe { super::layout_has_no_accent_pending(danish.hkl) });
    }

    #[test]
    fn regression_717_the_us_layout_names_a_key_by_what_the_press_gives() {
        if !super::layout_read_leaves_key_state() {
            return;
        }
        let us = LoadedLayout::load("00000409", 0x0409);
        let answers = us.answers();
        let key = |vk, held| value(&answers, us.hkl, vk, held);
        assert_eq!(key(0xBB, PLAIN), "=");
        assert_eq!(key(0xBB, SHIFT), "+");
        assert_eq!(key(0xDE, PLAIN), "'");
        assert_eq!(key(0x32, SHIFT), "@");
        assert_eq!(key(0x6E, PLAIN), ".");
        // No AltGr on this layout: Ctrl and Alt give no character, and the
        // key is named by its own.
        assert_eq!(key(0x45, ALT_GR), "e");
    }

    // -- the key behind a dead key (docent#717) --------------------------------

    /// Every keyboard layout file of this Windows gives its list: the form
    /// the files are read in ([`crate::capture::layout_file`]) is the form
    /// they are built in. A file for another processor is none of them.
    #[test]
    fn regression_717_every_keyboard_layout_file_of_this_windows_gives_its_list() {
        use crate::capture::layout_file::{
            compositions_in, descriptor_bytes, Composed, LayoutFileError,
        };
        let folder = super::system_directory().expect("the system folder");
        let mut read = 0;
        let mut with_dead_keys = 0;
        let mut not_read = Vec::new();
        for entry in std::fs::read_dir(&folder).expect("the system folder is listed") {
            let path = entry.expect("an entry").path();
            let name = path
                .file_name()
                .map(|name| name.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            if !name.starts_with("kbd") || !name.ends_with(".dll") {
                continue;
            }
            let bytes = std::fs::read(&path).expect("a layout file is read");
            match compositions_in(&bytes) {
                Ok(list) => {
                    read += 1;
                    if !list.is_empty() {
                        with_dead_keys += 1;
                    }
                    if name == "kbdda.dll" {
                        assert_eq!(list.of('\u{b4}', 'e'), Some(Composed::Char('é')));
                        assert_eq!(list.of('\u{b4}', ' '), Some(Composed::Char('\u{b4}')));
                        assert_eq!(list.of('\u{a8}', 'u'), Some(Composed::Char('ü')));
                        assert_eq!(list.of('\u{b4}', 'q'), None);
                    }
                }
                // A file that is no layout's (a helper library named alike).
                Err(LayoutFileError::NoDescriptor | LayoutFileError::NotAnImage) => {}
                Err(why) => not_read.push(format!(
                    "{name}: {why} {:02X?}",
                    descriptor_bytes(&bytes).unwrap_or_default()
                )),
            }
        }
        assert!(not_read.is_empty(), "layout files not read: {not_read:#?}");
        assert!(read >= 100, "{read} layout files were read");
        assert!(with_dead_keys >= 20, "{with_dead_keys} have dead keys");
    }

    /// A layout's list is found from its handle: by the handle's own number
    /// (Danish), and by its layout id (United States-International).
    #[test]
    #[serial_test::serial(danish_layout)]
    fn regression_717_a_layouts_list_is_read_from_its_handle() {
        use crate::capture::layout_file::{Accent, Composed};
        let danish = LoadedLayout::load("00000406", 0x0406);
        let layout = danish.hkl.0 as isize as i64;
        assert_eq!(
            super::layout_composed(layout, Accent::This('\u{b4}'), 'e'),
            Ok(Some(Composed::Char('é')))
        );
        assert_eq!(
            super::layout_composed(layout, Accent::This('`'), 'A'),
            Ok(Some(Composed::Char('À')))
        );
        assert_eq!(
            super::layout_composed(layout, Accent::This('\u{b4}'), 'q'),
            Ok(None)
        );
        // Whether any accent of the layout makes something with a key.
        assert!(super::layout_composed(layout, Accent::Any, 'e')
            .expect("read")
            .is_some());
        assert!(super::layout_composed(layout, Accent::Any, ' ')
            .expect("read")
            .is_some());
        assert_eq!(super::layout_composed(layout, Accent::Any, 'q'), Ok(None));
        // No layout read: no list.
        assert_eq!(
            super::layout_composed(0, Accent::This('\u{b4}'), 'e'),
            Err(crate::capture::waiting_accents::NoList)
        );
        let international = LoadedLayout::load("00020409", 0x0409);
        let layout = international.hkl.0 as isize as i64;
        assert_eq!(
            super::layout_composed(layout, Accent::This('\''), 'e'),
            Ok(Some(Composed::Char('é')))
        );
        // The plain United States layout has no dead key.
        let us = LoadedLayout::load("00000409", 0x0409);
        assert_eq!(
            super::layout_composed(us.hkl.0 as isize as i64, Accent::Any, 'e'),
            Ok(None)
        );
        assert!(super::read_layout_list(us.hkl.0 as isize as i64)
            .expect("read")
            .is_empty());
    }

    /// The rule for the key behind a dead key, held against Windows' own
    /// translation of the keys, the one a program gets its characters from:
    /// on each layout, behind each of its accents, every key code with every
    /// combination of Shift, Ctrl, Alt and Caps Lock. The key is renamed
    /// exactly where Windows enters one character that is not the key's own,
    /// to that character, and the accent that waits afterwards is the one
    /// the rule says.
    ///
    /// The keys are translated with the read that takes them into the
    /// layout's keyboard state, as a program's own translation does; each
    /// round ends on a space, which takes any accent away.
    #[test]
    #[serial_test::serial(danish_layout)]
    fn regression_717_the_key_behind_a_dead_key_is_named_as_windows_enters_it() {
        use crate::capture::key_value::as_held_of;
        use crate::capture::key_value::pressed_param;
        use crate::capture::layout_file::Accent;
        use crate::capture::layout_file::Composed;
        use crate::capture::waiting_accents::{met_by_an_accent, Named, WaitingAccents};
        if !super::layout_read_leaves_key_state() {
            return; // a Windows before 10.0.14393: the layout is not asked
        }
        // One round is shown for each key and combination of a layout that
        // differs, whichever accents it differs behind.
        let mut wrong = Vec::new();
        let mut shown: Vec<(&str, u32, usize)> = Vec::new();
        let mut differing = 0_u32;
        let mut rounds = 0_u32;
        for (id, language) in [
            ("00000406", 0x0406),
            ("00020409", 0x0409),
            ("00000407", 0x0407),
            ("0000040C", 0x040C),
            ("0000040A", 0x040A),
            ("00000405", 0x0405),
        ] {
            let loaded = LoadedLayout::load(id, language);
            let layout = loaded.hkl.0 as isize as i64;
            let answers = loaded.answers();
            let list = super::read_layout_list(layout).expect("the layout's list");
            let as_held = |vk: u32, held: Held| {
                as_held_of(pressed_param(held, |with| {
                    answers.get(loaded.hkl.0 as isize, vk, with)
                }))
            };
            // Windows' own translation of a key-down, taken into the
            // layout's keyboard state.
            let translate = |vk: u32, scan_code: u32, held: Held| -> (i32, [u16; 8]) {
                let mut state = [0u8; 256];
                if held.shift {
                    state[0x10] = 0x80;
                }
                if held.ctrl {
                    state[0x11] = 0x80;
                }
                if held.alt {
                    state[0x12] = 0x80;
                }
                if held.caps_lock {
                    state[0x14] = 0x01;
                }
                let mut entered = [0u16; 8];
                // SAFETY: a keyboard-state read; the accent it can leave
                // pending is taken out by the space that ends each round.
                let answered = unsafe {
                    super::ToUnicodeEx(
                        vk,
                        scan_code,
                        state.as_ptr(),
                        windows_core::PWSTR(entered.as_mut_ptr()),
                        8,
                        0,
                        Some(loaded.hkl),
                    )
                };
                (answered, entered)
            };
            let press = |vk: u32, held: Held| translate(vk, 0, held);
            // One dead key for each accent of the layout.
            let mut dead_keys: Vec<(u32, Held, char)> = Vec::new();
            for vk in 0..256_u32 {
                for combination in 0..16 {
                    let held = Held::from_index(combination);
                    if let Some(LayoutAnswer::Dead(accent)) = as_held(vk, held) {
                        if !dead_keys.iter().any(|(_, _, known)| *known == accent) {
                            dead_keys.push((vk, held, accent));
                        }
                    }
                }
            }
            if id == "00000406" {
                assert_eq!(
                    dead_keys.len(),
                    5,
                    "the Danish layout's accents: {dead_keys:?}"
                );
            }
            for &(dead_vk, dead_held, accent) in &dead_keys {
                // The layout's translation, asked about the key code of a
                // keystroke injected as Unicode, leaves the accent waiting:
                // the E pressed behind it meets the accent as it would have
                // alone. (The character itself reaches a program past this
                // translation, from the message loop.)
                let alone = (press(dead_vk, dead_held), press(0x45, PLAIN));
                let _ = press(0x20, PLAIN);
                let dead = press(dead_vk, dead_held);
                let injected = translate(
                    crate::capture::worker_pool::VK_PACKET,
                    u32::from(b'x'),
                    PLAIN,
                );
                let behind = press(0x45, PLAIN);
                let _ = press(0x20, PLAIN);
                if (dead, behind) != alone {
                    differing += 1;
                    wrong.push(format!(
                        "{id} accent {accent:?}: behind an injected x (answered {}) the E \
                         entered {} {:04X?} where the E alone behind the accent entered {} \
                         {:04X?}",
                        injected.0,
                        behind.0,
                        &behind.1[..behind.0.clamp(0, 8) as usize],
                        alone.1 .0,
                        &alone.1 .1[..alone.1 .0.clamp(0, 8) as usize],
                    ));
                }
                for vk in 0..256_u32 {
                    // An injected character is no key of the layout: the
                    // worker leaves it out of the accents that wait (above).
                    if vk == crate::capture::worker_pool::VK_PACKET {
                        continue;
                    }
                    for combination in 0..16 {
                        let held = Held::from_index(combination);
                        rounds += 1;
                        // What Windows does.
                        let dead = press(dead_vk, dead_held);
                        let (answered, entered) = press(vk, held);
                        let space = press(0x20, PLAIN);
                        // What the rule says.
                        let mut accents = WaitingAccents::new();
                        let of = |a: Accent, b: char| Ok(list.asked(a, b));
                        // The thread had a key before: none waits in it.
                        accents.press(layout, 1, Some(LayoutAnswer::Other), of);
                        let dead_meets =
                            met_by_an_accent(as_held(dead_vk, dead_held), dead_vk, dead_held);
                        accents.press(layout, 1, dead_meets, of);
                        let key = as_held(vk, held);
                        let named = accents.press(layout, 1, met_by_an_accent(key, vk, held), of);
                        let waits = accents.waiting_on(layout);

                        // The key is renamed where Windows enters one
                        // character, no control character, that is not the
                        // key's own.
                        let own = match key {
                            Some(LayoutAnswer::Char(own)) => Some(own),
                            _ => None,
                        };
                        let entered_one = (answered == 1)
                            .then(|| char::from_u32(u32::from(entered[0])))
                            .flatten()
                            .filter(|c| !c.is_control());
                        let renamed_by_windows = entered_one.filter(|c| Some(*c) != own);
                        let renamed_by_rule = match named {
                            Named::Composed(made) => Some(made).filter(|c| Some(*c) != own),
                            Named::AsPressed => None,
                            Named::NotKnown => Some('\u{fffd}'),
                        };
                        // What waits afterwards, read from what the space
                        // entered: the space alone with no accent, what the
                        // accent makes with a space, or the accent and the
                        // space one after the other.
                        let space_expected = match waits {
                            None => Some((1, [0x20, 0])),
                            Some(waiting) => match list.of(waiting, ' ') {
                                Some(Composed::Char(made)) => Some((1, [made as u16, 0])),
                                None => Some((2, [waiting as u16, 0x20])),
                                Some(Composed::Dead(_)) => None,
                            },
                        };
                        let space_seen = (
                            space.0,
                            [space.1[0], if space.0 > 1 { space.1[1] } else { 0 }],
                        );
                        let agree = dead.0 == -1
                            && renamed_by_windows == renamed_by_rule
                            && space_expected.is_none_or(|expected| expected == space_seen);
                        if !agree {
                            differing += 1;
                        }
                        if !agree && wrong.len() < 150 && !shown.contains(&(id, vk, combination)) {
                            shown.push((id, vk, combination));
                            wrong.push(format!(
                                "{id} accent {accent:?} key {vk:#04X} held {combination:#06b} \
                                 ({key:?}): dead key answered {}, Windows entered {answered} \
                                 {:04X?}, rule {named:?} with {waits:?} waiting, the space \
                                 entered {} {:04X?}",
                                dead.0,
                                &entered[..answered.clamp(0, 8) as usize],
                                space.0,
                                &space.1[..space.0.clamp(0, 8) as usize],
                            ));
                        }
                    }
                }
            }
            // No accent is left pending on the layout.
            // SAFETY: a read of a loaded layout's tables.
            assert!(unsafe { super::layout_has_no_accent_pending(loaded.hkl) });
        }
        assert!(
            wrong.is_empty(),
            "the rule and Windows differ in {differing} of {rounds} rounds (one shown for each \
             key and combination of a layout, 150 at most): {wrong:#?}"
        );
        assert!(
            rounds >= 5 * 4096,
            "{rounds} rounds were held against Windows"
        );
    }

    /// A worker's question goes through the tables kept for the process:
    /// the layout is asked once, and its answers serve every later key.
    #[test]
    #[serial_test::serial(danish_layout)]
    fn regression_717_a_worker_asks_a_layout_through_the_tables_kept() {
        if !super::layout_read_leaves_key_state() {
            return;
        }
        let danish = LoadedLayout::load("00000406", 0x0406);
        let layout = danish.hkl.0 as isize as i64;
        let read = |vk, held| super::layout_key_value(layout, vk, held);
        let ask = |vk, held| answer_of(read(vk, held));
        assert_eq!(ask(0x41, SHIFT), Some(LayoutAnswer::Char('A')));
        assert_eq!(ask(0x41, CTRL), Some(LayoutAnswer::Char('a')));
        assert_eq!(ask(0x07, PLAIN), Some(LayoutAnswer::Nothing));
        // The acute key: dead alone, a character with AltGr, and with Ctrl
        // named `Dead` by its plain state while the press makes no dead key.
        let acute = danish.vk_at(0x0D);
        assert_eq!(ask(acute, PLAIN), Some(LayoutAnswer::Dead('\u{b4}')));
        assert_eq!(dead_as_held_of(read(acute, PLAIN)), Some(true));
        assert_eq!(dead_as_held_of(read(acute, ALT_GR)), Some(false));
        assert_eq!(ask(acute, CTRL), Some(LayoutAnswer::Dead('\u{b4}')));
        assert_eq!(dead_as_held_of(read(acute, CTRL)), Some(false));
        let kept = || {
            super::LAYOUT_TABLES
                .lock()
                .unwrap()
                .iter()
                .filter(|table| table.is_of(layout as isize))
                .count()
        };
        assert_eq!(kept(), 1, "one table for the layout");
        // No layout, and an injected character, are not asked.
        assert_eq!(super::layout_key_value(0, 0x41, PLAIN), 0);
        assert_eq!(read(crate::capture::worker_pool::VK_PACKET, PLAIN), 0);
    }

    /// The hook's read: thread 0 names no layout.
    #[test]
    fn the_hook_reads_no_layout_for_thread_zero() {
        // SAFETY: two reads of the window system's state.
        unsafe {
            assert_eq!(super::foreground_layout_and_caps_lock(0).0, 0);
            assert_ne!(
                super::foreground_layout_and_caps_lock(GetCurrentThreadId()).0,
                0
            );
        }
    }

    #[test]
    fn the_layouts_answers_are_not_taken_from_no_layout() {
        let mut answers = Box::new(LayoutAnswers::new());
        // SAFETY: a null layout is answered without a call.
        assert!(!unsafe { super::fill_layout_answers(HKL::default(), &mut answers) });
        assert!(!answers.is_of(0));
    }

    impl Drop for LoadedLayout {
        fn drop(&mut self) {
            if self.unload {
                // SAFETY: a layout this test loaded and no longer uses.
                unsafe {
                    let _ = UnloadKeyboardLayout(self.hkl);
                }
            }
        }
    }

    /// The Danish layout asked about a key as pressed: the acute key is dead
    /// alone and with Shift (grave) and enters `|` with AltGr; the diaeresis
    /// key is dead alone, with Shift (circumflex) and with AltGr (tilde); a
    /// letter is none. Asking leaves the keyboard state as it is, so the same
    /// question gets the same answer twice and no accent is pending after.
    /// While an accent is pending the layout is not asked: its answer would
    /// say what the key does to the accent (docent#769).
    #[test]
    #[serial_test::serial(danish_layout)]
    fn regression_769_the_danish_layout_says_which_keys_are_dead_as_pressed() {
        if !super::layout_read_leaves_key_state() {
            return; // a Windows before 10.0.14393: the layout is not asked
        }
        use crate::capture::held_keys::AsPressed;
        let danish = LoadedLayout::load("00000406", 0x0406);
        let acute = danish.vk_at(0x0D);
        let diaeresis = danish.vk_at(0x1B);
        let e = danish.vk_at(0x12);
        let ask = |vk, scan, shift, alt_gr| {
            // SAFETY: a read of a loaded layout's tables that leaves the key state.
            unsafe { super::dead_as_pressed(vk, scan, shift, alt_gr, danish.hkl) }
        };
        let dead = |accent: char| {
            Some(AsPressed::DeadKey {
                accent: accent as u16,
            })
        };
        for _ in 0..2 {
            assert_eq!(ask(acute, 0x0D, false, false), dead('\u{b4}'));
            assert_eq!(ask(acute, 0x0D, true, false), dead('\u{60}'));
            assert_eq!(ask(acute, 0x0D, false, true), Some(AsPressed::NoDeadKey));
            assert_eq!(ask(diaeresis, 0x1B, false, false), dead('\u{a8}'));
            assert_eq!(ask(diaeresis, 0x1B, true, false), dead('\u{5e}'));
            assert_eq!(ask(diaeresis, 0x1B, false, true), dead('\u{7e}'));
            assert_eq!(ask(e, 0x12, false, false), Some(AsPressed::NoDeadKey));
        }
        // SAFETY: reads of a loaded layout's tables.
        assert!(unsafe { super::layout_has_no_accent_pending(danish.hkl) });
        assert_eq!(
            unsafe { super::dead_as_pressed(acute, 0x0D, false, false, HKL(std::ptr::null_mut())) },
            None
        );

        // An accent made pending (the same read with no flag takes the key
        // into the keyboard state): nothing is answered until it is gone.
        let state = [0u8; 256];
        let mut entered = [0u16; 8];
        let press = |vk, scan, entered: &mut [u16; 8]| {
            // SAFETY: a keyboard-state read of this thread; the accent it
            // leaves pending is taken out again below.
            unsafe {
                super::ToUnicodeEx(
                    vk,
                    scan,
                    state.as_ptr(),
                    windows_core::PWSTR(entered.as_mut_ptr()),
                    8,
                    0,
                    Some(danish.hkl),
                )
            }
        };
        assert!(
            press(acute, 0x0D, &mut entered) < 0,
            "the acute key is dead"
        );
        let pending = unsafe { super::layout_has_no_accent_pending(danish.hkl) };
        let answered = ask(e, 0x12, false, false);
        // Enter takes the accent out again, whatever the asserts below find.
        press(0x0D, 0x1C, &mut entered);
        assert!(!pending, "an accent is pending after the dead key");
        assert_eq!(answered, None, "the layout is not asked while one is");
        assert!(unsafe { super::layout_has_no_accent_pending(danish.hkl) });
        assert_eq!(ask(e, 0x12, false, false), Some(AsPressed::NoDeadKey));
    }

    #[test]
    fn regression_769_the_layout_is_asked_only_where_windows_leaves_the_key_state() {
        assert!(!super::windows_build_honors_flag(6, 9600));
        assert!(!super::windows_build_honors_flag(10, 10586));
        assert!(super::windows_build_honors_flag(10, 14393));
        assert!(super::windows_build_honors_flag(10, 19045));
        assert!(super::windows_build_honors_flag(11, 0));
    }

    #[test]
    #[serial_test::serial(danish_layout)]
    fn layout_char_reads_what_the_danish_layout_gives_a_punctuation_key() {
        let danish = LoadedLayout::load("00000406", 0x0406);
        // VK_OEM_PLUS, the key right of 0, enters `+` (`=` on the US layout).
        // SAFETY: a read of a loaded layout's tables.
        assert_eq!(unsafe { layout_char(0xBB, danish.hkl) }, u32::from('+'));
        // The key right of L (scan code 0x27) enters `æ`.
        let ae = danish.vk_at(0x27);
        assert!(is_punctuation_key(ae), "vk {ae:#x}");
        // SAFETY: a read of a loaded layout's tables.
        assert_eq!(unsafe { layout_char(ae, danish.hkl) }, u32::from('æ'));
        // The key right of `+` (scan code 0x0D) is the dead acute accent.
        let acute = danish.vk_at(0x0D);
        assert!(is_punctuation_key(acute), "vk {acute:#x}");
        // SAFETY: a read of a loaded layout's tables.
        let read = unsafe { layout_char(acute, danish.hkl) };
        assert_ne!(read & 0x8000_0000, 0, "the dead-key flag");
        assert_eq!(read & 0xFFFF, u32::from('´'), "its accent");
    }

    #[test]
    fn layout_char_reads_what_the_us_layout_gives_a_punctuation_key() {
        let us = LoadedLayout::load("00000409", 0x0409);
        // SAFETY: reads of a loaded layout's tables.
        assert_eq!(unsafe { layout_char(0xBB, us.hkl) }, u32::from('='));
        assert_eq!(unsafe { layout_char(0xDE, us.hkl) }, u32::from('\''));
    }

    #[test]
    fn layout_char_reads_nothing_from_no_layout() {
        // SAFETY: a null layout is answered without a call.
        assert_eq!(unsafe { layout_char(0xBB, HKL::default()) }, 0);
    }

    // -- the held-key record's message numbers ---------------------------------

    #[test]
    fn the_held_key_record_reads_the_systems_own_keyboard_messages() {
        use crate::capture::held_keys::{KEY_DOWN_MESSAGES, KEY_UP_MESSAGES};
        use crate::capture::win32_bindings::{WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP};
        assert_eq!(KEY_DOWN_MESSAGES, [WM_KEYDOWN as u32, WM_SYSKEYDOWN as u32]);
        assert_eq!(KEY_UP_MESSAGES, [WM_KEYUP as u32, WM_SYSKEYUP as u32]);
    }

    // -- the IsPassword reading rule -----------------------------------------

    #[test]
    fn is_password_value_reads_a_bool_answer_as_itself() {
        assert!(is_password_value(Some(&Variant::from(true))));
        assert!(!is_password_value(Some(&Variant::from(false))));
    }

    #[test]
    fn is_password_value_reads_no_answer_as_false() {
        assert!(!is_password_value(None));
        // SAFETY: a zeroed VARIANT is VT_EMPTY and owns nothing to clear.
        let empty = unsafe { Variant::from_raw(VARIANT::default()) };
        assert_eq!(empty.vt(), VT_EMPTY);
        assert!(!is_password_value(Some(&empty)));
    }

    // -- the text a value-change event carried (DCP-18) ---------------------

    /// An event that carried no value (`VT_EMPTY`, as a classic edit field's
    /// does) leaves nothing, so the field is read; an empty text is the
    /// empty value, which is a value.
    #[test]
    fn an_event_with_no_value_leaves_nothing_and_an_empty_text_is_the_empty_value() {
        use crate::capture::value_listener::{carried_of, Carried, PasswordAnswer};
        let kept = |value: &Variant| {
            carried_of(
                true,
                || PasswordAnswer::NoPassword,
                || unsafe { super::carried_text(value.as_raw()) },
            )
        };

        // SAFETY: a zeroed VARIANT is VT_EMPTY and owns nothing to clear.
        let empty = unsafe { Variant::from_raw(VARIANT::default()) };
        assert_eq!(empty.vt(), VT_EMPTY);
        assert_eq!(unsafe { super::carried_text(empty.as_raw()) }, None);
        assert_eq!(kept(&empty), None);

        let no_text = Variant::from(BSTR::from(""));
        assert_eq!(
            unsafe { super::carried_text(no_text.as_raw()) },
            Some(String::new())
        );
        assert_eq!(kept(&no_text), Some(Carried::Value(String::new())));

        let text = Variant::from(BSTR::from("ab"));
        assert_eq!(kept(&text), Some(Carried::Value("ab".to_string())));
    }

    #[test]
    fn is_password_value_reads_an_answer_of_another_type_as_a_password() {
        assert!(is_password_value(Some(&Variant::from(0i32))));
        assert!(is_password_value(Some(&Variant::from(1i32))));
        assert!(is_password_value(Some(&Variant::from(BSTR::from("false")))));
        // SAFETY: the reserved value is handed over with one reference, which the
        // wrapper releases on drop.
        let not_supported = unsafe { UiaGetReservedNotSupportedValue() }.expect("reserved value");
        assert!(is_password_value(Some(&Variant::from(not_supported))));
    }

    // -- the read-only answer of a text range --------------------------------

    #[test]
    fn text_read_only_answer_reads_a_bool_answer_as_itself() {
        use super::{text_read_only_answer, TextReadOnly};
        assert_eq!(
            text_read_only_answer(Some(&Variant::from(true)), None),
            TextReadOnly::ReadOnly
        );
        assert_eq!(
            text_read_only_answer(Some(&Variant::from(false)), None),
            TextReadOnly::Editable
        );
    }

    #[test]
    fn text_read_only_answer_reads_the_reserved_mixed_value_as_mixed() {
        use super::{text_read_only_answer, TextReadOnly};
        // SAFETY: the reserved value is handed over with one reference; a
        // clone takes another, and each holder releases its own on drop.
        let mixed = unsafe { UiaGetReservedNotSupportedValue() }.expect("a stand-in value");
        let answer = Variant::from(mixed.clone());
        assert_eq!(
            text_read_only_answer(Some(&answer), Some(&mixed)),
            TextReadOnly::Mixed
        );
    }

    #[test]
    fn text_read_only_answer_reads_any_other_answer_as_not_supported() {
        use super::{text_read_only_answer, TextReadOnly};
        assert_eq!(
            text_read_only_answer(None, None),
            TextReadOnly::NotSupported
        );
        assert_eq!(
            text_read_only_answer(Some(&Variant::from(1i32)), None),
            TextReadOnly::NotSupported
        );
        // An interface with no mixed value to tell it by.
        let other = unsafe { UiaGetReservedNotSupportedValue() }.expect("reserved value");
        assert_eq!(
            text_read_only_answer(Some(&Variant::from(other)), None),
            TextReadOnly::NotSupported
        );
    }

    // -- process-tree helpers (against the live process table) -------------
    //
    // These exercise the relocated WebView2 self-capture helpers using the
    // current test process, which is guaranteed to exist in the snapshot and
    // to have a real exe name and parent PID — so the success paths are
    // deterministic without needing a spawned child.

    #[test]
    fn get_process_exe_name_resolves_current_process() {
        let pid = std::process::id();
        let name = get_process_exe_name(pid).expect("current process must be in the snapshot");
        assert!(!name.is_empty(), "exe name should be non-empty");
        // The test binary runs under cargo/llvm-cov; the exe name ends in .exe.
        assert!(
            name.to_lowercase().ends_with(".exe"),
            "unexpected exe name: {name}"
        );
    }

    #[test]
    fn get_process_exe_name_unknown_pid_is_none() {
        // An almost-certainly-unused high PID exercises the not-found path.
        // (Windows PIDs are multiples of 4 and nowhere near u32::MAX - 1.)
        assert_eq!(get_process_exe_name(u32::MAX - 1), None);
    }

    #[test]
    fn get_parent_pid_resolves_current_process() {
        let pid = std::process::id();
        let parent = get_parent_pid(pid).expect("current process must have a parent");
        assert_ne!(
            parent, pid,
            "parent PID must differ from the process itself"
        );
    }

    #[test]
    fn is_descendant_of_self_is_false() {
        // A process is not its own ancestor (the walk starts at the parent).
        let pid = std::process::id();
        assert!(!is_descendant_of(pid, pid));
    }

    #[test]
    fn is_descendant_of_actual_parent_is_true() {
        // The current process is a descendant of its own parent.
        let pid = std::process::id();
        let parent = get_parent_pid(pid).expect("current process must have a parent");
        assert!(
            is_descendant_of(pid, parent),
            "process {pid} should be a descendant of its parent {parent}"
        );
    }

    #[test]
    fn is_recognized_by_exe_name_matches_docent_binary_name() {
        // The running test binary (`docent_desktop_lib-<hash>.exe`) is, by
        // construction, this process's own binary name — the own-name branch
        // matches it whole. The whole-name comparison's negative cases are the
        // scroll module's regression tests
        // `regression_noissue_exe_name_only_containing_docent_is_kept` and
        // `regression_noissue_exe_name_only_containing_the_runtime_name_is_kept`.
        assert!(is_recognized_by_exe_name(std::process::id()));
    }

    #[test]
    fn is_recognized_by_exe_name_false_for_unknown_pid() {
        // No exe name resolvable → not recognized by name.
        assert!(!is_recognized_by_exe_name(u32::MAX - 1));
    }

    // -- windows_should_keep_event (base-rule delegation) ------------------
    //
    // The WebView2 process-tree paths are covered above; here we assert the
    // deterministic base-rule short-circuits.

    #[test]
    fn keep_event_pid_zero_is_always_filtered() {
        assert!(!windows_should_keep_event(0, None));
        assert!(!windows_should_keep_event(0, Some(0)));
        assert!(!windows_should_keep_event(0, Some(1234)));
    }

    #[test]
    fn keep_event_excluded_pid_is_filtered() {
        assert!(!windows_should_keep_event(1234, Some(1234)));
    }

    #[test]
    fn keep_event_no_exclusion_keeps_all() {
        assert!(windows_should_keep_event(1234, None));
        assert!(windows_should_keep_event(u32::MAX, None));
    }

    // -- scope filters: base rule, target, exclusion, per-process verdict ---
    //
    // The composed decision the hooks run per event (DCP-5). The verdict cache
    // and the Windows lookups are injected, so these state the filters' order
    // and the per-process verdict semantics without a live capture session.
    // Where a filter is meant to decide the event before an injected lookup is
    // reached, the cases pass the panicking stubs below, so a reordering that
    // spends a lookup it should not is a loud failure rather than a silently
    // different answer.

    use super::{
        classify_left_release, down_dispatch_click_mark, down_dispatch_event_type,
        input_should_keep_event_cached, is_drag, scope_filter_decision, AtomicU32, LeftRelease,
        RawEventType, CLICK_IS_MIDDLE_BUTTON, DRAG_THRESHOLD_PX, HWND, INPUT_INCLUDED_PID,
        INPUT_PID_CACHE, POINT, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_MOUSEWHEEL, WM_RBUTTONDOWN,
    };
    use super::{
        input_dropped_window_event, BridgeMessage, EVENT_OBJECT_FOCUS, EVENT_OBJECT_VALUECHANGE,
        EVENT_SYSTEM_FOREGROUND, INPUT_RAW_SENDER,
    };
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

    /// PIDs standing in for the processes these cases talk about.
    const TARGET_APP: u32 = 4242; // the application the user selected
    const OTHER_APP: u32 = 777; // some other running application
    const DOCENT: u32 = 1001; // Docent's own process (the excluded one)
    const DIALOG_HOST: u32 = 2002; // the process hosting a dialog Docent opened

    /// A dropped window that comes to the front tells the pool that the
    /// typing has ended, and sends no event of that window; its other window
    /// events tell the pool nothing (docent#768).
    #[test]
    fn regression_768_a_dropped_window_that_comes_to_the_front_ends_the_typing() {
        let (tx, rx) = std::sync::mpsc::channel::<BridgeMessage>();
        INPUT_RAW_SENDER.with(|s| *s.borrow_mut() = Some(tx));
        input_dropped_window_event(EVENT_SYSTEM_FOREGROUND as u32);
        assert!(matches!(rx.try_recv(), Ok(BridgeMessage::TypingEnded)));
        assert!(rx.try_recv().is_err(), "one message only");
        for other in [EVENT_OBJECT_FOCUS as u32, EVENT_OBJECT_VALUECHANGE as u32] {
            input_dropped_window_event(other);
            assert!(rx.try_recv().is_err(), "event {other:#x}");
        }
        INPUT_RAW_SENDER.with(|s| *s.borrow_mut() = None);
    }

    /// A verdict cache for one capture session's worth of events, plus a count
    /// of the owner lookups the decision spent against it.
    #[derive(Default)]
    struct Session {
        verdicts: RefCell<HashMap<u32, bool>>,
        owner_lookups: Cell<u32>,
    }

    impl Session {
        /// Run the decision against this session's store, supplying the two
        /// Windows lookups this event should see.
        fn decide(
            &self,
            event_pid: u32,
            included_pid: Option<u32>,
            excluded_pid: Option<u32>,
            tree_and_name_keep: impl FnOnce(u32, Option<u32>) -> bool,
            owned_by_excluded: impl FnOnce(u32) -> bool,
        ) -> bool {
            scope_filter_decision(
                event_pid,
                included_pid,
                excluded_pid,
                |pid| self.verdicts.borrow().get(&pid).copied(),
                |pid, keep| {
                    self.verdicts.borrow_mut().insert(pid, keep);
                },
                tree_and_name_keep,
                owned_by_excluded,
            )
        }

        /// An owner lookup that answers `owned` and counts itself.
        fn owner_says(&self, owned: bool) -> impl FnOnce(u32) -> bool + '_ {
            move |_excluded| {
                self.owner_lookups.set(self.owner_lookups.get() + 1);
                owned
            }
        }

        fn recorded(&self, pid: u32) -> Option<bool> {
            self.verdicts.borrow().get(&pid).copied()
        }
    }

    /// The process-tree / executable-name chain, answering "not one of ours".
    fn tree_and_name_admits(_pid: u32, _excluded: Option<u32>) -> bool {
        true
    }

    fn unreachable_tree_and_name(_pid: u32, _excluded: Option<u32>) -> bool {
        panic!("an earlier filter decides this event — the process-tree/name lookup must not run");
    }

    fn unreachable_owned(_excluded: u32) -> bool {
        panic!("an earlier filter decides this event — the owned-window lookup must not run");
    }

    #[test]
    fn an_unresolvable_window_is_skipped_whatever_the_other_filters_say() {
        // The decision delegates the resolvable-window skip to the base rule:
        // an event whose window is already gone (PID 0) is dropped with the
        // exclusion off and no target set — the arm with nothing else standing
        // behind it — and stays dropped when a target names it too.
        let session = Session::default();
        assert!(
            !session.decide(0, None, None, unreachable_tree_and_name, unreachable_owned),
            "an event whose window can no longer be resolved is not captured"
        );
        // `Some(0)` is unreachable in production — the target-application
        // command normalizes 0 to no-target — and is chosen deliberately: it
        // is the one target value that would admit this event, so the boundary
        // is tested with the target filter as permissive as it can be.
        assert!(
            !session.decide(
                0,
                Some(0),
                None,
                unreachable_tree_and_name,
                unreachable_owned
            ),
            "and no target selection can admit it"
        );
        assert_eq!(
            session.recorded(0),
            None,
            "a skipped unresolvable window records no per-process verdict"
        );
    }

    #[test]
    fn the_target_filter_settles_an_out_of_target_event_before_any_lookup() {
        // With the exclusion armed AND a target selected, an event from neither
        // process is settled by the target filter alone: no process-tree walk,
        // no executable-name read, no owner walk is spent on a process this
        // recording does not want.
        let session = Session::default();
        assert!(
            !session.decide(
                OTHER_APP,
                Some(TARGET_APP),
                Some(DOCENT),
                unreachable_tree_and_name,
                unreachable_owned,
            ),
            "an out-of-target event is dropped without spending a self-capture lookup"
        );
        assert_eq!(
            session.recorded(OTHER_APP),
            None,
            "and records no per-process verdict, so a later target change is not prejudged"
        );
    }

    #[test]
    fn target_filter_captures_only_the_selected_application() {
        let session = Session::default();
        assert!(
            session.decide(
                TARGET_APP,
                Some(TARGET_APP),
                None,
                unreachable_tree_and_name,
                unreachable_owned,
            ),
            "an event attributed to the selected target's process is captured"
        );
        assert!(
            !session.decide(
                OTHER_APP,
                Some(TARGET_APP),
                None,
                unreachable_tree_and_name,
                unreachable_owned,
            ),
            "with a target set, an event from any other process is not captured"
        );
    }

    #[test]
    fn no_target_set_captures_every_application() {
        let session = Session::default();
        for pid in [TARGET_APP, OTHER_APP] {
            assert!(
                session.decide(
                    pid,
                    None,
                    None,
                    unreachable_tree_and_name,
                    unreachable_owned
                ),
                "with no target set, every application is captured (PID {pid})"
            );
        }
    }

    #[test]
    fn self_capture_exclusion_takes_priority_over_the_target_filter() {
        // Selecting the excluded process as the target still excludes it: the
        // base rule drops the excluded process's own events before the target
        // filter is consulted, so the target never gets to admit them.
        let session = Session::default();
        assert!(
            !session.decide(
                DOCENT,
                Some(DOCENT),
                Some(DOCENT),
                unreachable_tree_and_name,
                unreachable_owned,
            ),
            "the exclusion outranks the target filter while the exclusion is on"
        );
        // The control: the same target admits the same process the moment the
        // exclusion is off, so the drop above is the exclusion's doing and not
        // the target filter's.
        let session = Session::default();
        assert!(
            session.decide(
                DOCENT,
                Some(DOCENT),
                None,
                unreachable_tree_and_name,
                unreachable_owned,
            ),
            "with the exclusion off, the selected target is captured like any other"
        );
    }

    #[test]
    fn a_window_owned_by_an_excluded_process_is_excluded() {
        // A dialog Docent opened runs under another process, so it clears the
        // process-tree and executable-name grounds; its window's root owner is
        // Docent's, which is the ground that excludes it.
        let session = Session::default();
        let kept = session.decide(
            DIALOG_HOST,
            None,
            Some(DOCENT),
            tree_and_name_admits,
            |excluded| {
                assert_eq!(
                    excluded, DOCENT,
                    "the owner check is made against the excluded process"
                );
                true
            },
        );
        assert!(!kept, "a system dialog Docent opened is not captured");
        assert_eq!(
            session.recorded(DIALOG_HOST),
            Some(false),
            "the verdict is recorded for the process, not for the window"
        );
    }

    #[test]
    fn the_self_capture_verdict_is_per_process_and_the_first_event_wins() {
        // First event excluded — its window IS owned by Docent's. A later event
        // from a window of the same process that is NOT owned (so on its own it
        // would be kept) still shares the first event's verdict.
        let session = Session::default();
        let first = session.decide(
            DIALOG_HOST,
            None,
            Some(DOCENT),
            tree_and_name_admits,
            session.owner_says(true),
        );
        let second = session.decide(
            DIALOG_HOST,
            None,
            Some(DOCENT),
            tree_and_name_admits,
            session.owner_says(false),
        );
        assert!(!first);
        assert!(
            !second,
            "every window of the process shares the verdict its first event produced"
        );
        assert_eq!(
            session.owner_lookups.get(),
            1,
            "the verdict is evaluated on the first event and recorded, not re-evaluated per event"
        );

        // The same rule in the other direction: first event kept, so a later
        // event from a window that IS owned rides the same recorded verdict.
        let session = Session::default();
        let first = session.decide(
            DIALOG_HOST,
            None,
            Some(DOCENT),
            tree_and_name_admits,
            session.owner_says(false),
        );
        let second = session.decide(
            DIALOG_HOST,
            None,
            Some(DOCENT),
            tree_and_name_admits,
            session.owner_says(true),
        );
        assert!(first);
        assert!(
            second,
            "a first-event keep is recorded for the process just as a first-event exclusion is"
        );
        assert_eq!(session.owner_lookups.get(), 1);
    }

    #[test]
    fn a_process_the_tree_and_name_grounds_exclude_never_reaches_the_owner_check() {
        // Docent's own process tree and the executable-name recognition are
        // decided before the owner walk, and their verdict is recorded too.
        let session = Session::default();
        assert!(
            !session.decide(
                DIALOG_HOST,
                None,
                Some(DOCENT),
                |_pid, _excluded| false,
                unreachable_owned,
            ),
            "a process the tree/name grounds exclude is not captured"
        );
        assert_eq!(session.recorded(DIALOG_HOST), Some(false));
        assert!(
            !session.decide(
                DIALOG_HOST,
                None,
                Some(DOCENT),
                unreachable_tree_and_name,
                unreachable_owned,
            ),
            "and that verdict is recorded for the process like any other"
        );
    }

    // -- the Input_Thread adapter over the decision ------------------------

    /// A PID no live process can be using, so the process-table lookups answer
    /// it deterministically: it resolves to no executable name, and therefore
    /// to no executable-name recognition. The adjacent cases
    /// `get_process_exe_name_unknown_pid_is_none` and
    /// `is_recognized_by_exe_name_false_for_unknown_pid` pin those two answers.
    const UNKNOWN_PROCESS: u32 = u32::MAX - 1;

    /// Set the Input_Thread's target-application atomic; `None` writes the
    /// no-target value the adapter reads as "capture every application".
    fn set_input_target(pid: Option<u32>) {
        INPUT_INCLUDED_PID.with(|p| {
            *p.borrow_mut() = Some(std::sync::Arc::new(AtomicU32::new(pid.unwrap_or(0))));
        });
    }

    fn recorded_by_input_thread(pid: u32) -> Option<bool> {
        INPUT_PID_CACHE.with(|cache| cache.borrow().get(&pid).copied())
    }

    /// Return the Input_Thread's scope state to its between-sessions shape.
    fn clear_input_scope_state() {
        INPUT_INCLUDED_PID.with(|p| *p.borrow_mut() = None);
        INPUT_PID_CACHE.with(|c| c.borrow_mut().clear());
    }

    #[test]
    fn the_input_thread_adapter_applies_the_target_application_it_reads() {
        // The entry point the hooks actually call. It reads the target from
        // the Input_Thread's shared atomic, so seeding that atomic is what
        // lets the composed answer be observed here; the seeded verdicts keep
        // the processes that get past the target filter off the lookup path.
        let no_window = HWND(std::ptr::null_mut());
        set_input_target(Some(TARGET_APP));
        INPUT_PID_CACHE.with(|cache| {
            let mut verdicts = cache.borrow_mut();
            verdicts.insert(TARGET_APP, true);
            verdicts.insert(OTHER_APP, true);
        });

        assert!(
            input_should_keep_event_cached(TARGET_APP, Some(DOCENT), no_window),
            "the selected target's events reach capture"
        );
        assert!(
            !input_should_keep_event_cached(OTHER_APP, Some(DOCENT), no_window),
            "the target the adapter reads still drops every other process, recorded verdict or not"
        );
        assert!(
            !input_should_keep_event_cached(DOCENT, Some(DOCENT), no_window),
            "and the excluded process is dropped whatever the target says"
        );
        assert!(
            !input_should_keep_event_cached(0, Some(DOCENT), no_window),
            "an unresolvable window is skipped through the adapter too"
        );

        // Clearing the target restores capture of every application — the
        // adapter re-reads the atomic per event rather than latching it.
        set_input_target(None);
        assert!(
            input_should_keep_event_cached(OTHER_APP, Some(DOCENT), no_window),
            "with the target cleared, the same event is captured"
        );

        clear_input_scope_state();
    }

    #[test]
    fn the_input_thread_adapter_records_a_process_verdict_and_then_rides_it() {
        // The verdict cache's two halves, over the real Windows lookups the
        // adapter supplies: a process with no verdict yet is judged by them
        // and the answer written to the Input_Thread's map; a later event from
        // that process reads the written answer instead of being judged again.
        let no_window = HWND(std::ptr::null_mut());
        set_input_target(None);
        INPUT_PID_CACHE.with(|c| c.borrow_mut().clear());

        // First event: no verdict recorded, so the real lookups run. The
        // process-tree walk and the executable-name read cannot place this PID
        // in Docent's tree, and the owner walk — supplied for real, with a
        // window handle that has no root owner — takes its no-root-owner arm.
        // So the event is captured, and that answer must reach the cache.
        assert!(
            input_should_keep_event_cached(UNKNOWN_PROCESS, Some(DOCENT), no_window),
            "a process the real lookups cannot tie to Docent is captured"
        );
        assert_eq!(
            recorded_by_input_thread(UNKNOWN_PROCESS),
            Some(true),
            "and the adapter writes that verdict to the Input_Thread's verdict cache"
        );

        // Flip the recorded verdict to the opposite of what those same lookups
        // would produce. The next event from that process must ride the record
        // rather than be judged afresh, so this is what the read decides.
        INPUT_PID_CACHE.with(|c| {
            c.borrow_mut().insert(UNKNOWN_PROCESS, false);
        });
        assert!(
            !input_should_keep_event_cached(UNKNOWN_PROCESS, Some(DOCENT), no_window),
            "a later event from that process rides the recorded verdict, not a fresh judgement"
        );

        clear_input_scope_state();
    }

    // -- the window scoping of a value change or a selection (DCP-8) -------

    /// Two top-level windows: 100 with its child 101, and 200 with its child
    /// 201. Any other window has no root and stands for itself.
    fn root_of(window: i64) -> i64 {
        match window {
            101 => 100,
            201 => 200,
            _ => window,
        }
    }

    #[test]
    fn an_event_in_the_root_that_received_the_input_is_in_scope() {
        assert!(
            in_the_input_root(101, 100, root_of),
            "a child of the input's root"
        );
        assert!(
            in_the_input_root(100, 101, root_of),
            "the root of the input's child"
        );
        assert!(
            in_the_input_root(101, 101, root_of),
            "the input's own window"
        );
    }

    #[test]
    fn an_event_in_another_root_than_the_input_is_out_of_scope() {
        assert!(!in_the_input_root(201, 101, root_of));
        assert!(!in_the_input_root(200, 100, root_of));
    }

    #[test]
    fn with_no_input_window_noted_every_event_is_in_scope() {
        assert!(in_the_input_root(201, 0, root_of));
    }

    // -- the drag pair's window ---------------------------------------------

    #[test]
    fn a_drag_start_is_in_the_window_pressed_in_as_it_stood_at_the_press() {
        let at_press = WindowAtInput {
            root: 1000,
            rect: Some(crate::capture::WindowRect {
                x: 10,
                y: 20,
                width: 300,
                height: 200,
            }),
        };
        let source = DragSource {
            window: 1001,
            process_id: 7,
            at_press: at_press.clone(),
        };
        let (window, pid, at) = drag_start_source(Some(source), 2001, 8);
        assert_eq!((window, pid), (1001, 7), "the press's window and process");
        assert_eq!(at, Some(at_press), "the window as it stood at the press");
    }

    // -- pointer gesture classification (DCP-10) ---------------------------

    fn at(x: i32, y: i32) -> POINT {
        POINT { x, y }
    }

    #[test]
    fn drag_threshold_is_the_documented_five_pixels() {
        // A value pin on a doctrine constant: the threshold is stated in the
        // desktop capture principles, so the constant cannot drift away from
        // the documented value unnoticed.
        assert_eq!(
            DRAG_THRESHOLD_PX, 5,
            "the classification threshold is documented as 5 px on either axis"
        );
    }

    #[test]
    fn movement_within_the_threshold_is_a_click() {
        // "More than 5 px" is strict, so a release exactly 5 px from the press
        // is still a click — on either axis and in either direction.
        assert!(!is_drag(at(100, 100), at(100, 100)), "no movement");
        assert!(!is_drag(at(100, 100), at(105, 100)), "5 px right");
        assert!(!is_drag(at(100, 100), at(95, 100)), "5 px left");
        assert!(!is_drag(at(100, 100), at(100, 105)), "5 px down");
        assert!(!is_drag(at(100, 100), at(95, 95)), "5 px on both axes");
    }

    #[test]
    fn movement_past_the_threshold_on_either_axis_is_a_drag() {
        // One axis past the threshold is enough, and the distance is absolute,
        // so the direction of travel does not change the classification.
        assert!(is_drag(at(100, 100), at(106, 100)), "6 px right");
        assert!(is_drag(at(100, 100), at(94, 100)), "6 px left");
        assert!(is_drag(at(100, 100), at(100, 106)), "6 px down");
        assert!(is_drag(at(100, 100), at(100, 94)), "6 px up");
        assert!(
            is_drag(at(100, 100), at(102, 140)),
            "one axis past the threshold decides even when the other is within it"
        );
    }

    // The whole left-button decision, over the seam the release handler
    // consumes: what the release records, and where the drag pair says the
    // gesture began. The threshold cases above hold the predicate this rides on.

    #[test]
    fn a_release_past_the_threshold_is_the_drag_pair_sourced_at_the_press() {
        // The pair is emitted at the release, and its source describes the
        // press point — not the release point the gesture ended at.
        assert_eq!(
            classify_left_release(Some(at(100, 100)), None, at(400, 250)),
            LeftRelease::DragPair {
                source_coords: (100, 100)
            }
        );
    }

    #[test]
    fn a_release_within_the_threshold_is_a_click() {
        // The same press-move-release, moved a distance the threshold covers.
        assert_eq!(
            classify_left_release(Some(at(100, 100)), None, at(103, 104)),
            LeftRelease::Click
        );
    }

    // A drag from outside the captured scope dropped into it was written as
    // a click at the release, and no drag at all (DCP-10, DCP-13).

    #[test]
    fn regression_noissue_a_drag_begun_outside_the_scope_records_its_drop_alone() {
        // The press went to a window the scope filters dropped (a file
        // dragged from Explorer into the target): the drop is the person's
        // action, the drag start is outside the recording.
        assert_eq!(
            classify_left_release(None, Some(at(100, 100)), at(400, 250)),
            LeftRelease::DropAlone
        );
    }

    #[test]
    fn regression_noissue_a_press_outside_the_scope_released_in_place_records_nothing() {
        // No drag, and the press went to a window outside the scope: no
        // click was made in the recorded window.
        assert_eq!(
            classify_left_release(None, Some(at(100, 100)), at(103, 104)),
            LeftRelease::Nothing
        );
    }

    #[test]
    fn regression_noissue_a_release_with_no_press_seen_records_nothing() {
        // The press came before capture started, so its point is not known:
        // the release cannot be told a click from a drop (DCP-13).
        assert_eq!(
            classify_left_release(None, None, at(400, 250)),
            LeftRelease::Nothing
        );
    }

    #[test]
    fn the_middle_and_right_buttons_dispatch_their_action_from_the_press() {
        // Each of these arms records on button-down, so the mapping is the
        // whole decision: middle records a click, right a right-click.
        assert!(matches!(
            down_dispatch_event_type(WM_MBUTTONDOWN as u32),
            Some(RawEventType::Click)
        ));
        assert!(matches!(
            down_dispatch_event_type(WM_RBUTTONDOWN as u32),
            Some(RawEventType::RightClick)
        ));
    }

    #[test]
    fn the_down_dispatch_mapping_answers_for_its_own_two_messages() {
        // The left button's press records no action of its own (its release
        // does, above), and the wheel messages are their own arm — so neither
        // reaches this mapping.
        assert!(down_dispatch_event_type(WM_LBUTTONDOWN as u32).is_none());
        assert!(down_dispatch_event_type(WM_MOUSEWHEEL as u32).is_none());
    }

    #[test]
    fn regression_692_the_middle_buttons_click_is_marked_as_the_middle_buttons() {
        // https://github.com/Arsarneq/docent/issues/692 — a middle press on a
        // file dialog's Open button recorded a file_dialog.
        assert_eq!(
            down_dispatch_click_mark(WM_MBUTTONDOWN as u32),
            CLICK_IS_MIDDLE_BUTTON
        );
        assert_eq!(down_dispatch_click_mark(WM_RBUTTONDOWN as u32), 0);
    }

    // -- flush-barrier fallback drain (truthful completion) ----------------
    //
    // These hand-wire a WindowsCapture whose input thread can never serve a
    // flush request (a thread id no live thread owns), which is the
    // deterministic injection for the dead-input-thread / stalled-pump class:
    // the marker-ordered barrier cannot report, so the timeout arm must
    // recover the held buffers by fallback drain, emit the sentinel after
    // them, and say so in the report — never return a success-shaped one.

    use super::super::worker_pool::{PendingBuffers, PendingDirectory, SharedPendingBuffers};
    use super::super::{
        ActionEvent, ActionPayload, BarrierCompletion, CaptureError, CaptureMode,
        ElementDescription, Modifiers,
    };
    use super::{
        interpret_input_ready, PeekMessageW, WindowsCapture, INPUT_READY_TIMEOUT, MSG, PM_NOREMOVE,
        WM_USER,
    };
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    /// A buffered key action for seeding a worker's held buffers.
    fn held_key_event(key: &str) -> ActionEvent {
        ActionEvent {
            timestamp: 1,
            context_id: Some(7),
            capture_mode: CaptureMode::Accessibility,
            frame_src: None,
            window_rect: None,
            preferred_languages: None,
            sequence_id: Some(1),
            payload: ActionPayload::Key {
                key: key.to_string(),
                modifiers: Modifiers {
                    ctrl: false,
                    shift: false,
                    alt: false,
                    meta: false,
                    alt_graph: false,
                },
                repeat: false,
                code: None,
                input_method: Default::default(),
                held: crate::capture::HeldKeysAtAction::default(),
                element: ElementDescription {
                    tag: "Edit".to_string(),
                    selector: "win > edit".to_string(),
                    ..Default::default()
                },
            },
        }
    }

    /// A thread id no live thread owns (no thread id the OS would allocate is
    /// anywhere near this), so every post to it fails — the injected
    /// dead-input-thread condition, which the fast-fail arm must catch without
    /// waiting out the report bound.
    const DEAD_TID: u32 = u32::MAX - 3;

    /// Hand-wire a capture whose session handles exist but whose "input
    /// thread" is `tid`, with one worker buffer seeded with `key`. Returns the
    /// capture, the seeded buffer handle, and the action receiver.
    fn capture_with_seeded_buffer(
        tid: u32,
        key: &str,
    ) -> (
        WindowsCapture,
        SharedPendingBuffers,
        std::sync::mpsc::Receiver<ActionEvent>,
    ) {
        let mut capture = WindowsCapture::new();
        capture.input_thread_id = Some(tid);
        capture.flush_requests = Some(Arc::new(Mutex::new(VecDeque::new())));

        let pending: SharedPendingBuffers = Arc::new(Mutex::new(PendingBuffers::default()));
        pending
            .lock()
            .unwrap()
            .pending_keys
            .push(held_key_event(key));
        let directory: PendingDirectory = Arc::new(Mutex::new(vec![Arc::clone(&pending)]));
        capture.pending_directory = Some(directory);

        let (tx, rx) = std::sync::mpsc::channel::<ActionEvent>();
        capture.action_sender = Some(tx);
        (capture, pending, rx)
    }

    /// Assert the fallback contract on a report + stream: fallback-drained
    /// completion, real id, recovered action first, sentinel last, buffers
    /// left empty.
    fn assert_fallback_recovered(
        report: &super::BarrierReport,
        pending: &SharedPendingBuffers,
        rx: &std::sync::mpsc::Receiver<ActionEvent>,
        key: &str,
    ) {
        assert_eq!(
            report.completion,
            BarrierCompletion::FallbackDrained,
            "an unserved barrier must never be shaped like a success"
        );
        assert!(report.barrier_id > 0, "the barrier id is still real");

        let events: Vec<ActionEvent> = rx.try_iter().collect();
        assert!(
            matches!(events.first().map(|e| &e.payload), Some(ActionPayload::Key { key: k, .. }) if k == key),
            "the held completed action must be recovered onto the action stream"
        );
        assert!(
            matches!(
                events.last().map(|e| &e.payload),
                Some(ActionPayload::BarrierComplete { barrier_id }) if *barrier_id == report.barrier_id
            ),
            "the sentinel must be emitted after the recovered actions"
        );
        assert!(
            pending.lock().unwrap().pending_keys.is_empty(),
            "the drain empties the buffers, so a late marker-ordered drain re-emits nothing"
        );
    }

    #[test]
    fn flush_barrier_timeout_recovers_buffers_by_fallback_drain_and_reports_it() {
        // The stalled-pump injection: the wake posts into THIS test thread's
        // message queue (forced into existence below, exactly the recipe the
        // real input thread uses), but nothing ever pumps it — so the post
        // succeeds and the report wait must expire into the fallback drain.
        unsafe {
            let mut msg = MSG::default();
            let _ = PeekMessageW(
                &mut msg,
                None,
                WM_USER as u32,
                WM_USER as u32,
                PM_NOREMOVE as u32,
            );
        }
        let own_tid = unsafe { GetCurrentThreadId() };
        let (capture, pending, rx) = capture_with_seeded_buffer(own_tid, "q");

        let report = capture.run_flush_barrier_with(Duration::from_millis(100));

        assert_fallback_recovered(&report, &pending, &rx, "q");
    }

    #[test]
    fn flush_barrier_dead_thread_fast_fails_to_fallback_without_waiting() {
        // The dead-thread injection: the wake post fails outright, so the
        // fast-fail arm must branch to the fallback drain immediately — the
        // generous report bound below must never be waited out (pre-fast-fail,
        // a dead thread cost the caller the full bound).
        let (capture, pending, rx) = capture_with_seeded_buffer(DEAD_TID, "z");

        let started = std::time::Instant::now();
        let report = capture.run_flush_barrier_with(Duration::from_secs(60));
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "a failed wake must fall back immediately, not wait out the report bound (took {:?})",
            started.elapsed()
        );

        assert_fallback_recovered(&report, &pending, &rx, "z");
    }

    #[test]
    fn flush_barrier_without_a_live_session_reports_not_run() {
        // No input thread / queue / directory / sender — the four are set and
        // cleared together; without them no barrier can run and the report
        // must say so instead of minting an id.
        let capture = WindowsCapture::new();
        let report = capture.run_flush_barrier();
        assert_eq!(report.barrier_id, 0);
        assert_eq!(report.completion, BarrierCompletion::NotRun);
        assert_eq!(report.wedged_workers, 0);
    }

    // -- stop() with a stalled input thread --------------------------------

    /// Regression (BACKLOG B15, no issue): `stop()` joined the Input_Thread
    /// with no bound, so an input thread that never exits (its `WM_QUIT` post
    /// failed, or its pump is wedged) hung `stop()` and the app with it. The
    /// fault seam is an "input thread" that blocks until the test lets it go
    /// and holds the bridge's sender meanwhile, as the real one does, behind a
    /// thread id no live thread owns, so the `WM_QUIT` post fails too. `stop()`
    /// must return within a bound and tear the bridge and the pool down.
    #[test]
    fn regression_noissue_stop_returns_when_the_input_thread_never_exits() {
        use super::super::CaptureLayer;
        use std::sync::atomic::Ordering;

        let (action_tx, _action_rx) = std::sync::mpsc::channel::<ActionEvent>();
        let pool = super::WorkerPool::new(1, action_tx, |_index, _rx, _queue_len, _sender, _p| {
            std::thread::spawn(|| {})
        });
        let (raw_tx, bridge) = super::spawn_bridge(pool);

        let (let_go_tx, let_go_rx) = std::sync::mpsc::channel::<()>();
        let stalled = std::thread::spawn(move || -> Result<(), CaptureError> {
            let _bridge_sender = raw_tx;
            let _ = let_go_rx.recv();
            Ok(())
        });

        let mut capture = WindowsCapture::new();
        capture.active.store(true, Ordering::SeqCst);
        capture.input_thread_id = Some(DEAD_TID);
        capture.input_thread = Some(stalled);
        capture.bridge_thread = Some(bridge);

        let (returned_tx, returned_rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let report = capture.stop();
            let _ = returned_tx.send((report, capture));
        });

        let returned = returned_rx.recv_timeout(Duration::from_secs(30));
        // Let the stalled thread go whatever the outcome, so a red run does
        // not leave it, the stop thread and the bridge running.
        drop(let_go_tx);
        let (report, capture) =
            returned.expect("stop() must return while the input thread is stalled");

        assert!(report.is_ok(), "stop() reports the barrier, not an error");
        assert!(!capture.active.load(Ordering::SeqCst));
        assert!(capture.input_thread.is_none() && capture.bridge_thread.is_none());
    }

    #[test]
    fn a_quit_post_to_a_dead_thread_says_it_failed() {
        assert!(!super::post_quit(DEAD_TID));
    }

    // -- start()'s input-thread readiness handshake ------------------------

    #[test]
    fn input_ready_success_report_proceeds() {
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), CaptureError>>();
        tx.send(Ok(())).unwrap();
        assert!(interpret_input_ready(rx.recv_timeout(INPUT_READY_TIMEOUT)).is_ok());
    }

    #[test]
    fn input_ready_failure_report_fails_start_with_the_real_error() {
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), CaptureError>>();
        tx.send(Err(CaptureError::HookFailed("WH_MOUSE_LL: denied".into())))
            .unwrap();
        let err = interpret_input_ready(rx.recv_timeout(INPUT_READY_TIMEOUT)).unwrap_err();
        assert!(
            matches!(err, CaptureError::HookFailed(ref m) if m.contains("WH_MOUSE_LL")),
            "the startup error must surface verbatim, got: {err}"
        );
    }

    #[test]
    fn input_ready_silent_exit_fails_start() {
        let (tx, rx) = std::sync::mpsc::channel::<Result<(), CaptureError>>();
        drop(tx); // the thread exited without reporting (panic before the report site)
        let err = interpret_input_ready(rx.recv_timeout(Duration::from_millis(50))).unwrap_err();
        assert!(matches!(err, CaptureError::Platform(_)));
    }

    #[test]
    fn input_ready_timeout_warns_and_proceeds() {
        // A pathologically slow init is not a definite failure: the handshake
        // times out into warn-and-proceed (the worker-init posture), never a
        // zombie-creating hard failure.
        let (_tx, rx) = std::sync::mpsc::channel::<Result<(), CaptureError>>();
        assert!(interpret_input_ready(rx.recv_timeout(Duration::from_millis(20))).is_ok());
    }

    // -- control_type_name -------------------------------------------------

    #[test]
    fn known_control_types_map_correctly() {
        assert_eq!(control_type_name(50000), "Button");
        assert_eq!(control_type_name(50004), "Edit");
        assert_eq!(control_type_name(50020), "Text");
        assert_eq!(control_type_name(50032), "Window");
        assert_eq!(control_type_name(50033), "Pane");
    }

    #[test]
    fn unknown_control_type_returns_unknown() {
        assert_eq!(control_type_name(99999), "Unknown");
        assert_eq!(control_type_name(-1), "Unknown");
        assert_eq!(control_type_name(0), "Unknown");
    }

    #[test]
    fn calendar_control_type() {
        assert_eq!(control_type_name(50001), "Calendar");
    }

    #[test]
    fn checkbox_control_type() {
        assert_eq!(control_type_name(50002), "CheckBox");
    }

    #[test]
    fn combobox_control_type() {
        assert_eq!(control_type_name(50003), "ComboBox");
    }

    #[test]
    fn hyperlink_control_type() {
        assert_eq!(control_type_name(50005), "Hyperlink");
    }

    #[test]
    fn image_control_type() {
        assert_eq!(control_type_name(50006), "Image");
    }

    #[test]
    fn list_and_listitem_control_types() {
        assert_eq!(control_type_name(50007), "ListItem");
        assert_eq!(control_type_name(50008), "List");
    }

    #[test]
    fn menu_control_types() {
        assert_eq!(control_type_name(50009), "Menu");
        assert_eq!(control_type_name(50010), "MenuBar");
        assert_eq!(control_type_name(50011), "MenuItem");
    }

    #[test]
    fn progress_radio_scrollbar_slider_spinner() {
        assert_eq!(control_type_name(50012), "ProgressBar");
        assert_eq!(control_type_name(50013), "RadioButton");
        assert_eq!(control_type_name(50014), "ScrollBar");
        assert_eq!(control_type_name(50015), "Slider");
        assert_eq!(control_type_name(50016), "Spinner");
    }

    #[test]
    fn statusbar_tab_tabitem() {
        assert_eq!(control_type_name(50017), "StatusBar");
        assert_eq!(control_type_name(50018), "Tab");
        assert_eq!(control_type_name(50019), "TabItem");
    }

    #[test]
    fn toolbar_tooltip_tree_treeitem() {
        assert_eq!(control_type_name(50021), "ToolBar");
        assert_eq!(control_type_name(50022), "ToolTip");
        assert_eq!(control_type_name(50023), "Tree");
        assert_eq!(control_type_name(50024), "TreeItem");
    }

    #[test]
    fn group_thumb_datagrid_dataitem_document() {
        assert_eq!(control_type_name(50026), "Group");
        assert_eq!(control_type_name(50027), "Thumb");
        assert_eq!(control_type_name(50028), "DataGrid");
        assert_eq!(control_type_name(50029), "DataItem");
        assert_eq!(control_type_name(50030), "Document");
    }

    #[test]
    fn splitbutton_header_headeritem_table_titlebar() {
        assert_eq!(control_type_name(50031), "SplitButton");
        assert_eq!(control_type_name(50034), "Header");
        assert_eq!(control_type_name(50035), "HeaderItem");
        assert_eq!(control_type_name(50036), "Table");
        assert_eq!(control_type_name(50037), "TitleBar");
    }

    #[test]
    fn separator_semanticzoom_appbar() {
        assert_eq!(control_type_name(50038), "Separator");
        assert_eq!(control_type_name(50039), "SemanticZoom");
        assert_eq!(control_type_name(50040), "AppBar");
    }
}

// ---------------------------------------------------------------------------
// The file-dialog read against a real common Open dialog
// ---------------------------------------------------------------------------

#[cfg(test)]
mod file_dialog_read_tests {
    //! The backend's file-dialog read (DCP-6) run against a real common Open
    //! dialog this process opens with `GetOpenFileNameW` on a thread of its
    //! own, showing a folder the test creates, with the File name preset — no
    //! other application and no synthesized input. The dialog is modal on its
    //! thread; a guard closes it however the test ends.

    use super::super::win32_bindings::{
        FindWindowW, GetDlgItem, GetOpenFileNameW, GetSaveFileNameW, PostMessageW, OFN_EXPLORER,
        OFN_FILEMUSTEXIST, OPENFILENAMEW, WM_CLOSE,
    };
    use super::*;
    use windows_core::PCWSTR;

    /// The file the dialog's folder holds and its File name names.
    const FILE: &str = "docent-692-known.txt";

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    /// Closes the dialog when dropped, so a failed assertion leaves no modal
    /// window behind for the rest of the suite.
    struct CloseOnDrop(isize);

    impl Drop for CloseOnDrop {
        fn drop(&mut self) {
            if self.0 != 0 {
                unsafe {
                    let _ = PostMessageW(
                        Some(HWND(self.0 as *mut _)),
                        WM_CLOSE as u32,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
        }
    }

    /// Poll `f` until it answers `Some` or `timeout` passes.
    fn poll<T>(timeout: Duration, mut f: impl FnMut() -> Option<T>) -> Option<T> {
        let start = Instant::now();
        loop {
            if let Some(v) = f() {
                return Some(v);
            }
            if start.elapsed() > timeout {
                return None;
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    /// Walk `read_file_dialog_path`'s steps with the helpers it calls and
    /// report each one's answer, then every Edit, ComboBox and ToolBar under
    /// the dialog with its ControlType, AutomationId, Name, Value and
    /// ClassName. Test diagnostics only: it decides nothing.
    unsafe fn diagnose_file_dialog_read(
        backend: &WindowsAccessibilityBackend,
        window: i64,
    ) -> String {
        use super::super::uia_core_api::UIA_EditControlTypeId;
        use super::super::win32_bindings::TreeScope_Descendants;
        use std::fmt::Write as _;

        let mut out = String::from("file-dialog read diagnosis:\n");
        let root = backend.root_window_handle(window);
        let hwnd = HWND(root as *mut _);
        let _ = writeln!(out, "  window {window:#x}, root {root:#x}");
        let _ = writeln!(
            out,
            "  step class: {:?} (wants \"#32770\")",
            get_class_name(hwnd)
        );
        let _ = writeln!(out, "  step title: {:?}", get_window_title(hwnd));
        let Some(uia) = backend.uia.as_ref() else {
            let _ = writeln!(out, "  step uia: no IUIAutomation (init not run)");
            return out;
        };
        let dialog = match uia.ElementFromHandle(UIA_HWND(hwnd.0)) {
            Ok(el) => el,
            Err(e) => {
                let _ = writeln!(out, "  step ElementFromHandle: error {e}");
                return out;
            }
        };
        let _ = writeln!(
            out,
            "  step File name edit Value (Edit 1148, Edit 1001): {:?}, {:?}",
            edit_value_by_automation_id(uia, &dialog, "1148"),
            edit_value_by_automation_id(uia, &dialog, "1001")
        );
        let _ = writeln!(
            out,
            "  step directory: {:?}",
            read_file_dialog_directory(uia, &dialog)
        );
        let all = match uia
            .CreateTrueCondition()
            .and_then(|c| dialog.FindAll(TreeScope_Descendants, &c))
        {
            Ok(all) => all,
            Err(e) => {
                let _ = writeln!(out, "  descendants: FindAll error {e}");
                return out;
            }
        };
        let count = all.Length().unwrap_or(0);
        let _ = writeln!(
            out,
            "  descendants: {count} (Edit, ComboBox and ToolBar listed)"
        );
        let wanted = [
            UIA_EditControlTypeId.0,
            50003, // UIA_ComboBoxControlTypeId (control_type_name's table)
            UIA_ToolBarControlTypeId.0,
        ];
        for i in 0..count {
            let Ok(el) = all.GetElement(i) else { continue };
            let control_type = get_i32_property(&el, UIA_ControlTypePropertyId);
            if !wanted.contains(&control_type) {
                continue;
            }
            let _ = writeln!(
                out,
                "    {} ({control_type}) id={:?} name={:?} value={:?} class={:?}",
                control_type_name(control_type),
                get_string_property(&el, UIA_AutomationIdPropertyId),
                get_string_property(&el, UIA_NamePropertyId),
                get_string_property(&el, UIA_ValueValuePropertyId),
                get_string_property(&el, UIA_ClassNamePropertyId),
            );
        }
        out
    }

    /// Which common dialog [`open_test_dialog`] opens.
    #[derive(Clone, Copy)]
    enum DialogKind {
        Open,
        SaveAs,
    }

    /// A common dialog open on a thread of its own, showing a folder made for
    /// it or one that is there already; dropping it closes the dialog, joins
    /// its thread and removes a folder made for it.
    struct TestDialog {
        /// The folder, by its long path as the dialog shows it.
        dir: String,
        made: Option<std::path::PathBuf>,
        /// One of the dialog's child windows, as a click names one.
        child: i64,
        guard: Option<CloseOnDrop>,
        thread: Option<JoinHandle<()>>,
    }

    impl Drop for TestDialog {
        fn drop(&mut self) {
            drop(self.guard.take());
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
            if let Some(made) = &self.made {
                let _ = std::fs::remove_dir_all(made);
            }
        }
    }

    /// Open a `kind` dialog titled after `tag`, on a folder holding `files`,
    /// with its File name preset to `preset`, and wait for it to appear.
    fn open_test_dialog(kind: DialogKind, tag: &str, files: &[&str], preset: &str) -> TestDialog {
        // The folder, by its long path: the temp path can be a short (8.3)
        // one, and the dialog shows the long one.
        let made = std::env::temp_dir().join(format!("docent-692-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&made).unwrap();
        for file in files {
            std::fs::write(made.join(file), b"692").unwrap();
        }
        open_test_dialog_in(kind, tag, &made, Some(made.clone()), preset)
    }

    /// Open a `kind` dialog titled after `tag` on the folder `folder`, which
    /// is removed afterwards where `made` names it, with its File name preset
    /// to `preset`, and wait for it to appear.
    fn open_test_dialog_in(
        kind: DialogKind,
        tag: &str,
        folder: &std::path::Path,
        made: Option<std::path::PathBuf>,
        preset: &str,
    ) -> TestDialog {
        let canonical = std::fs::canonicalize(folder).unwrap();
        let dir = canonical.to_string_lossy();
        let dir = dir.strip_prefix(r"\\?\").unwrap_or(&dir).to_string();
        let title = match kind {
            DialogKind::Open => format!("Docent read test {tag} {} - Open", std::process::id()),
            DialogKind::SaveAs => {
                format!("Docent read test {tag} {} - Save As", std::process::id())
            }
        };

        let thread = {
            let dir = dir.clone();
            let title = title.clone();
            let preset = preset.to_string();
            thread::spawn(move || unsafe {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED as u32);
                let dir_w = wide(&dir);
                let title_w = wide(&title);
                let filter: Vec<u16> = "Text files\0*.txt\0\0".encode_utf16().collect();
                let mut file = [0u16; 260];
                for (slot, unit) in file.iter_mut().zip(preset.encode_utf16()) {
                    *slot = unit;
                }
                let mut ofn = OPENFILENAMEW {
                    lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
                    lpstrFilter: PCWSTR(filter.as_ptr()),
                    lpstrFile: PWSTR(file.as_mut_ptr()),
                    nMaxFile: file.len() as u32,
                    lpstrInitialDir: PCWSTR(dir_w.as_ptr()),
                    lpstrTitle: PCWSTR(title_w.as_ptr()),
                    ..Default::default()
                };
                // Each returns once the dialog is closed (cancelled: no file).
                match kind {
                    DialogKind::Open => {
                        ofn.Flags = (OFN_EXPLORER | OFN_FILEMUSTEXIST) as u32;
                        let _ = GetOpenFileNameW(&mut ofn);
                    }
                    DialogKind::SaveAs => {
                        ofn.Flags = OFN_EXPLORER as u32;
                        let _ = GetSaveFileNameW(&mut ofn);
                    }
                }
                CoUninitialize();
            })
        };

        let title_w = wide(&title);
        let dialog = poll(Duration::from_secs(20), || {
            let h = unsafe { FindWindowW(windows_core::w!("#32770"), PCWSTR(title_w.as_ptr())) };
            (!h.0.is_null()).then_some(h.0 as isize)
        });
        let mut opened = TestDialog {
            dir,
            made,
            child: 0,
            guard: dialog.map(CloseOnDrop),
            thread: Some(thread),
        };
        let dialog = dialog.expect("the common dialog did not appear");

        // The Open or Save button (IDOK); the File name combo box (cmb13)
        // where a dialog shows its button windowless.
        opened.child = [1, 0x047C]
            .into_iter()
            .map(|id| unsafe { GetDlgItem(Some(HWND(dialog as *mut _)), id) })
            .find(|h| !h.0.is_null())
            .expect("the dialog has neither an OK button nor a File name box window")
            .0 as i64;
        assert_ne!(
            opened.child, dialog as i64,
            "the read is given a child window"
        );
        opened
    }

    /// Read the dialog until the read, passed through what the worker records
    /// for its type, is `expected`; print the diagnosis and fail otherwise.
    fn assert_recorded(backend: &WindowsAccessibilityBackend, child: i64, expected: (&str, &str)) {
        let mut last = None;
        let matched = poll(Duration::from_secs(20), || {
            last = backend.read_file_dialog_path(child).map(|(kind, shown)| {
                // The worker's emission (handle_click): only an Open dialog's
                // text is looked up on disk.
                let path = if kind == "open" {
                    backend.file_on_disk(&shown).unwrap_or(shown)
                } else {
                    shown
                };
                (kind, path)
            });
            match &last {
                Some((kind, path)) if kind == expected.0 && path == expected.1 => Some(()),
                _ => None,
            }
        });
        if matched.is_none() {
            // Diagnostic only: report where the read stops and the dialog's
            // tree, so a failing run shows what the dialog holds.
            eprintln!("{}", unsafe { diagnose_file_dialog_read(backend, child) });
            eprintln!(
                "  shell display name of {}: {:?}",
                expected.1,
                shell_display_name(expected.1)
            );
        }
        assert!(matched.is_some(), "read {last:?}, expected {expected:?}");
    }

    /// A read given one of an Open dialog's child windows — its Open button,
    /// which is what a click names — resolves the dialog as that window's
    /// root and returns the dialog type from the title and the folder the
    /// dialog shows joined with its File name, which names the file on disk
    /// whether or not the system hides its extension; once the dialog has
    /// closed, a read from the same window returns none.
    #[test]
    #[serial_test::serial(real_windows)]
    fn a_file_dialog_read_from_its_open_button_names_the_folder_and_the_file() {
        let mut opened = open_test_dialog(DialogKind::Open, "open", &[FILE], FILE);
        let child = opened.child;
        let mut backend = WindowsAccessibilityBackend::new();
        backend.init().unwrap();
        assert_eq!(
            backend.root_window_handle(child),
            opened.guard.as_ref().unwrap().0 as i64
        );

        let expected = format!("{}\\{FILE}", opened.dir);
        assert_recorded(&backend, child, ("open", &expected));

        drop(opened.guard.take());
        if let Some(thread) = opened.thread.take() {
            thread.join().unwrap();
        }
        assert_eq!(
            backend.read_file_dialog_path(child),
            None,
            "a closed dialog reads as none"
        );
        backend.cleanup();
    }

    /// The Win32 reads of a real Open and Save As dialog give the File name
    /// and the folder the dialog's UIA tree gives (docent#1109).
    #[test]
    #[serial_test::serial(real_windows)]
    fn the_win32_reads_of_a_file_dialog_give_what_its_uia_tree_gives() {
        for kind in [DialogKind::Open, DialogKind::SaveAs] {
            let opened = open_test_dialog(kind, "win32", &[FILE], FILE);
            let mut backend = WindowsAccessibilityBackend::new();
            backend.init().unwrap();
            let dialog = HWND(input_root_of(opened.child) as *mut _);
            let by_uia = poll(Duration::from_secs(20), || unsafe {
                let uia = backend.uia.as_ref()?;
                let element = uia.ElementFromHandle(UIA_HWND(dialog.0)).ok()?;
                Some((
                    file_name_box_text(uia, &element)?,
                    read_file_dialog_directory(uia, &element)?,
                ))
            });
            let by_win32 = unsafe {
                win32_file_name_text(dialog).zip(win32_dialog_directory(dialog, DialogRead::AnyWay))
            };
            assert!(by_uia.is_some(), "the UIA tree read nothing");
            assert_eq!(by_win32, by_uia);
            assert_eq!(by_win32.map(|(_, dir)| dir), Some(opened.dir.clone()));
            backend.cleanup();
        }
    }

    /// The read the mouse hook asks a pre-capture describer for at the
    /// release of a Save button (DCP-1, DCP-6) answers within the budget a
    /// session takes from the system's default hook timeout, on a real Save
    /// As dialog whose File name holds a bare name, so the folder is read from
    /// its address bar (docent#1109).
    #[test]
    #[serial_test::serial(real_windows)]
    fn regression_1109_the_release_read_of_a_save_as_dialog_answers_within_the_default_budget() {
        let opened = open_test_dialog(DialogKind::SaveAs, "release", &[], "docent-1109-saved");
        let expected = (
            "save_as".to_string(),
            format!("{}\\docent-1109-saved", opened.dir),
        );
        let mut backend = WindowsAccessibilityBackend::new();
        backend.init().unwrap();
        // The dialog is read once it has loaded, so the timing below is of a
        // dialog a person could click Save in.
        let loaded = poll(Duration::from_secs(20), || {
            backend
                .read_file_dialog_path(opened.child)
                .filter(|read| *read == expected)
        });
        assert!(loaded.is_some(), "the dialog never read as {expected:?}");

        let budget_ms = timing::pre_capture_budget_ms(timing::HOOK_TIMEOUT_DEFAULT_MS);
        INPUT_PRE_CAPTURE_BUDGET.with(|b| b.set(Duration::from_millis(budget_ms)));
        let pre = spawn_click_pre_capture().expect("a describer starts");
        assert_eq!(pre.wait_ready(Duration::from_secs(10)), Readiness::Built);
        let pid = std::process::id() as u64;
        let mut answers = Vec::new();
        for _ in 0..5 {
            let started = Instant::now();
            let answer = pre.ask(pid, ClickAsk::FileDialog(opened.child));
            let read = match answer {
                Some(Some(ClickAnswer::FileDialog(kind, path))) => Some((kind, path)),
                _ => None,
            };
            answers.push((read, started.elapsed()));
            thread::sleep(Duration::from_millis(300));
        }
        let unbounded = {
            let dialog = HWND(input_root_of(opened.child) as *mut _);
            let timed = |f: &dyn Fn() -> String| {
                let started = Instant::now();
                let answer = f();
                format!("{answer} in {:?}", started.elapsed())
            };
            [
                timed(&|| unsafe { get_class_name(dialog) }),
                timed(&|| unsafe { get_window_title(dialog) }),
                timed(&|| format!("{} windows", unsafe { descendant_windows(dialog) }.len())),
                timed(&|| format!("{:?}", unsafe { win32_file_name_text(dialog) })),
                timed(&|| {
                    format!("{:?}", unsafe {
                        win32_dialog_directory(dialog, DialogRead::Win32Only)
                    })
                }),
                timed(&|| {
                    let toolbars: Vec<String> = unsafe { descendant_windows(dialog) }
                        .into_iter()
                        .filter(|&h| unsafe { get_class_name(h) } == "ToolbarWindow32")
                        .map(|h| unsafe { control_text(h) }.unwrap_or_default())
                        .collect();
                    format!("toolbar texts {toolbars:?}")
                }),
                timed(&|| format!("{:?}", backend.read_file_dialog_path(opened.child))),
            ]
        };
        eprintln!("release read parts: {unbounded:?}; asks: {answers:?}");
        for (read, took) in &answers {
            assert_eq!(
                read.as_ref(),
                Some(&expected),
                "every release read answers within {budget_ms} ms: {answers:?}; \
                 the parts with no bound: {unbounded:?}"
            );
            assert!(
                took.as_millis() <= u128::from(budget_ms) + 50,
                "{answers:?}"
            );
        }
        backend.cleanup();
    }

    /// A Save As dialog showing a known folder (the Desktop, Documents),
    /// whose address bar names the folder by its display name and no path,
    /// is read with the folder's real path: at the release of its Save
    /// button, within the default budget, and by a worker's read after it
    /// (docent#1109).
    #[test]
    #[serial_test::serial(real_windows)]
    fn regression_known_folder_a_dialog_in_a_known_folder_reads_the_folder_s_real_path() {
        let profile = std::path::PathBuf::from(std::env::var("USERPROFILE").expect("USERPROFILE"));
        let budget_ms = timing::pre_capture_budget_ms(timing::HOOK_TIMEOUT_DEFAULT_MS);
        INPUT_PRE_CAPTURE_BUDGET.with(|b| b.set(Duration::from_millis(budget_ms)));
        let pre = spawn_click_pre_capture().expect("a describer starts");
        assert_eq!(pre.wait_ready(Duration::from_secs(10)), Readiness::Built);
        let mut backend = WindowsAccessibilityBackend::new();
        backend.init().unwrap();
        let pid = std::process::id() as u64;
        // Only folders on disk are listed: a library's `.library-ms` file
        // would make Documents ambiguous, or name a file as a folder.
        let known = unsafe { known_folders() };
        assert!(!known.is_empty(), "the shell lists no known folder");
        assert!(
            known
                .iter()
                .all(|(_, path)| std::path::Path::new(path).is_dir()),
            "{known:?}"
        );
        let mut seen = Vec::new();
        for folder in ["Desktop", "Documents"] {
            let opened = open_test_dialog_in(
                DialogKind::SaveAs,
                &format!("known-{folder}"),
                &profile.join(folder),
                None,
                "docent-kf-saved",
            );
            let expected = (
                "save_as".to_string(),
                format!("{}\\docent-kf-saved", opened.dir),
            );
            let dialog = HWND(input_root_of(opened.child) as *mut _);
            // Read once the File name box shows the preset, so the dialog has
            // loaded as far as a person could click Save in it.
            let loaded = poll(Duration::from_secs(20), || unsafe {
                win32_file_name_text(dialog).filter(|text| text == "docent-kf-saved")
            });
            assert!(
                loaded.is_some(),
                "the {folder} dialog never showed the preset"
            );
            thread::sleep(Duration::from_millis(500));
            let started = Instant::now();
            let at_release = match pre.ask(pid, ClickAsk::FileDialog(opened.child)) {
                Some(Some(ClickAnswer::FileDialog(kind, path))) => Some((kind, path)),
                _ => None,
            };
            let took = started.elapsed();
            let by_worker = backend.read_file_dialog_path(opened.child);
            let toolbars: Vec<String> = unsafe { descendant_windows(dialog) }
                .into_iter()
                .filter(|&h| unsafe { get_class_name(h) } == "ToolbarWindow32")
                .map(|h| unsafe { control_text(h) }.unwrap_or_default())
                .collect();
            seen.push(format!(
                "{folder}: dir {:?}, at release {at_release:?} in {took:?}, by the worker {by_worker:?}, toolbar texts {toolbars:?}",
                opened.dir
            ));
            eprintln!("{}", seen.last().unwrap());
            assert_eq!(at_release.as_ref(), Some(&expected), "{seen:?}");
            assert!(took.as_millis() <= u128::from(budget_ms) + 50, "{seen:?}");
            assert_eq!(by_worker.as_ref(), Some(&expected), "{seen:?}");
        }
        backend.cleanup();
    }

    /// An empty File name box reads as no file: the box's label ("File
    /// name:", its Name) is not its text. Read once the dialog's folder and
    /// box are both readable, so the none is the box's and not a dialog
    /// still loading.
    #[test]
    #[serial_test::serial(real_windows)]
    fn a_file_dialog_with_an_empty_file_name_box_reads_as_none() {
        let opened = open_test_dialog(DialogKind::Open, "empty", &[FILE], "");
        let mut backend = WindowsAccessibilityBackend::new();
        backend.init().unwrap();
        let root = HWND(backend.root_window_handle(opened.child) as *mut _);
        let loaded = poll(Duration::from_secs(20), || unsafe {
            let uia = backend.uia.as_ref()?;
            let dialog = uia.ElementFromHandle(UIA_HWND(root.0)).ok()?;
            read_file_dialog_directory(uia, &dialog)?;
            edit_value_by_automation_id(uia, &dialog, "1148")
                .or_else(|| edit_value_by_automation_id(uia, &dialog, "1001"))
        });
        if loaded.is_none() {
            eprintln!("{}", unsafe {
                diagnose_file_dialog_read(&backend, opened.child)
            });
        }
        assert_eq!(loaded.as_deref(), Some(""), "the File name box is empty");
        assert_eq!(backend.read_file_dialog_path(opened.child), None);
        backend.cleanup();
    }

    // -- the control a selection is in ----------------------------------------

    /// A window with a simple combo box (an edit field over a list, as the
    /// Font box of Notepad's Font dialog) and a list box, each holding three
    /// items with the second chosen, on a thread of its own that answers UI
    /// Automation's messages. Closed when dropped.
    struct ChoiceWindow {
        thread_id: u32,
        thread: Option<std::thread::JoinHandle<()>>,
        combo: i64,
        list: i64,
    }

    impl ChoiceWindow {
        fn open() -> Self {
            use crate::capture::win32_bindings::{
                CreateWindowExW, DestroyWindow, DispatchMessageW, GetMessageW, SendMessageW,
                TranslateMessage, LPARAM, MSG, WPARAM, WS_CHILD, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
            };
            const CBS_SIMPLE: u32 = 0x0001;
            const CB_ADDSTRING: u32 = 0x0143;
            const CB_SETCURSEL: u32 = 0x014E;
            const LB_ADDSTRING: u32 = 0x0180;
            const LB_SETCURSEL: u32 = 0x0186;
            let (tx, rx) = std::sync::mpsc::channel::<(u32, i64, i64)>();
            let thread = std::thread::spawn(move || unsafe {
                let child = |class: windows_core::PCWSTR, style: u32, y: i32, parent| {
                    CreateWindowExW(
                        0,
                        class,
                        windows_core::w!(""),
                        WS_CHILD as u32 | WS_VISIBLE as u32 | style,
                        10,
                        y,
                        200,
                        120,
                        Some(parent),
                        None,
                        None,
                        Some(std::ptr::null()),
                    )
                };
                let top = CreateWindowExW(
                    0,
                    windows_core::w!("STATIC"),
                    windows_core::w!("Docent choice test"),
                    (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32,
                    50,
                    50,
                    300,
                    320,
                    None,
                    None,
                    None,
                    Some(std::ptr::null()),
                );
                let combo = child(windows_core::w!("COMBOBOX"), CBS_SIMPLE, 10, top);
                let list = child(windows_core::w!("LISTBOX"), 0, 150, top);
                for item in [
                    windows_core::w!("Arial"),
                    windows_core::w!("Courier New"),
                    windows_core::w!("Verdana"),
                ] {
                    SendMessageW(
                        combo,
                        CB_ADDSTRING,
                        WPARAM(0),
                        LPARAM(item.as_ptr() as isize),
                    );
                    SendMessageW(
                        list,
                        LB_ADDSTRING,
                        WPARAM(0),
                        LPARAM(item.as_ptr() as isize),
                    );
                }
                SendMessageW(combo, CB_SETCURSEL, WPARAM(1), LPARAM(0));
                SendMessageW(list, LB_SETCURSEL, WPARAM(1), LPARAM(0));
                let _ = tx.send((GetCurrentThreadId(), combo.0 as i64, list.0 as i64));
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = DestroyWindow(top);
            });
            let (thread_id, combo, list) = rx.recv().expect("the choice window opened");
            Self {
                thread_id,
                thread: Some(thread),
                combo,
                list,
            }
        }
    }

    impl Drop for ChoiceWindow {
        fn drop(&mut self) {
            use crate::capture::win32_bindings::{LPARAM, WM_QUIT, WPARAM};
            unsafe {
                let _ = PostThreadMessageW(self.thread_id, WM_QUIT as u32, WPARAM(0), LPARAM(0));
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn selection_event(window_handle: i64) -> RawEvent {
        RawEvent {
            event_type: RawEventType::Selection,
            sequence_id: 1,
            timestamp: 1,
            screen_x: 0,
            screen_y: 0,
            window_handle,
            process_id: 0,
            key_code: 0,
            modifiers: (false, false, false, false),
            ctrl_alt_read: None,
            scroll_delta: 0.0,
            callback_params: super::super::worker_pool::selection_params(-4, 0, 1, 0),
            key_value: 0,
            keyboard_layout: 0,
            keyboard_thread: 0,
            caps_lock: false,
            pre_captured_element: None,
            focus_epoch: 0,
            held: Vec::new(),
            window_title: None,
            window_at_input: None,
            file_dialog_at_input: None,
        }
    }

    /// Once the Input_Thread has passed a stop's flush on, it sends nothing
    /// more: what the person does after pressing Pause, or while a commit
    /// stops the capture, is not recorded, however long the stop then waits
    /// for a worker. A commit's flush with the capture left running stops
    /// nothing.
    #[test]
    fn nothing_is_sent_once_a_stops_flush_has_passed() {
        use std::collections::VecDeque;
        let (tx, rx) = std::sync::mpsc::channel::<super::BridgeMessage>();
        let queue: super::FlushQueue = Arc::new(Mutex::new(VecDeque::new()));
        super::INPUT_RAW_SENDER.with(|s| *s.borrow_mut() = Some(tx));
        super::INPUT_FLUSH_REQUESTS.with(|q| *q.borrow_mut() = Some(Arc::clone(&queue)));
        super::INPUT_CLOSING.with(|c| c.set(false));
        let request = |barrier_id, closing| super::FlushRequest {
            barrier_id,
            done: std::sync::mpsc::channel().0,
            closing,
        };

        // A commit's flush: the event after it is sent.
        queue.lock().unwrap().push_back(request(1, false));
        super::input_forward_flush();
        super::input_send_raw_event(selection_event(1));
        assert!(matches!(
            rx.try_recv(),
            Ok(super::BridgeMessage::Flush { barrier_id: 1, .. })
        ));
        assert!(matches!(rx.try_recv(), Ok(super::BridgeMessage::Event(_))));

        // A stop's flush: nothing follows it.
        queue.lock().unwrap().push_back(request(2, true));
        super::input_forward_flush();
        super::input_send_raw_event(selection_event(1));
        assert!(matches!(
            rx.try_recv(),
            Ok(super::BridgeMessage::Flush { barrier_id: 2, .. })
        ));
        assert!(
            rx.try_recv().is_err(),
            "an event was sent after the stop began"
        );

        super::INPUT_CLOSING.with(|c| c.set(false));
        super::INPUT_FLUSH_REQUESTS.with(|q| *q.borrow_mut() = None);
        super::INPUT_RAW_SENDER.with(|s| *s.borrow_mut() = None);
    }

    // -- what provides a described element, and the scope filters ------------

    /// A description states the process that provides its element and the
    /// top-level window it is in: what a worker judges the element's scope
    /// by (DCP-14).
    #[test]
    #[serial_test::serial(real_windows)]
    fn a_description_states_the_process_and_the_window_of_its_element() {
        let window = ChoiceWindow::open();
        let mut backend = WindowsAccessibilityBackend::new();
        backend.init().unwrap();
        let described = backend
            .selection_control(&selection_event(window.list))
            .expect("a control for the list box")
            .element;
        assert_eq!(
            described.provided_by,
            Some(crate::capture::ProvidedBy {
                process_id: std::process::id(),
                window: backend.root_window_handle(window.list),
            })
        );
        backend.cleanup();
    }

    /// The process that provides a described element is judged by the
    /// capture's own scope settings, as an event's process is (DCP-5): the
    /// resolvable-window skip, the target, the excluded process itself and
    /// the executable-name ground, each read from the atomics the capture
    /// sets and looked up on the live system.
    #[test]
    fn the_process_of_a_described_element_is_judged_by_the_captures_scope_settings() {
        const SYSTEM: u32 = 4;
        let own = std::process::id();
        let parent = get_parent_pid(own).expect("the test process has a parent");
        let excluded = Arc::new(AtomicU32::new(0));
        let included = Arc::new(AtomicU32::new(0));
        let backend = WindowsAccessibilityBackend::in_scope_of(excluded.clone(), included.clone());
        let keeps = |excl: u32, incl: u32, process: u32| {
            excluded.store(excl, Ordering::SeqCst);
            included.store(incl, Ordering::SeqCst);
            backend.scope_keeps_process(process, 0)
        };

        assert!(keeps(0, 0, own), "no filter set keeps every process");
        assert!(!keeps(0, 0, 0), "a provider that named no process");
        assert!(keeps(0, own, own), "the target itself");
        assert!(!keeps(0, parent, own), "a process that is not the target");
        assert!(!keeps(own, 0, own), "the excluded process itself");
        assert!(!keeps(own, own, own), "the exclusion outranks the target");
        assert!(
            !keeps(SYSTEM, 0, own),
            "a process recognized by its executable name, while the exclusion is on"
        );
        assert!(
            keeps(own, 0, parent),
            "another process, outside the excluded one's tree and not recognized by name"
        );
    }

    /// A selection reported by a simple combo box's list names the combo box,
    /// its chosen item and its own edit field; one reported by a list box
    /// names the list. Whether the focus is in either is the desktop's, so it
    /// is not asserted.
    #[test]
    #[serial_test::serial(real_windows)]
    fn a_selection_names_the_combo_box_its_list_belongs_to_and_its_edit_field() {
        let window = ChoiceWindow::open();
        let mut backend = WindowsAccessibilityBackend::new();
        backend.init().unwrap();
        // The combo box's list, as UI Automation shows it, reports for it.
        let list_of_combo = unsafe {
            let uia = backend.uia.as_ref().unwrap();
            let combo = uia
                .ElementFromHandle(UIA_HWND(window.combo as isize as *mut _))
                .unwrap();
            let list = first_descendant_of_type(uia, &combo, UIA_LIST_CONTROL_TYPE)
                .expect("the combo box shows a list");
            i64::from(get_i32_property(&list, UIA_NativeWindowHandlePropertyId))
        };
        let in_combo = backend
            .selection_control(&selection_event(list_of_combo))
            .expect("a control for the combo box's list");
        assert_eq!(in_combo.element.tag, "ComboBox");
        assert_eq!(in_combo.item.as_deref(), Some("Courier New"));
        assert_ne!(in_combo.own_edit, 0, "the combo box's own edit field");

        let in_list = backend
            .selection_control(&selection_event(window.list))
            .expect("a control for the list box");
        assert_eq!(in_list.element.tag, "List");
        assert_eq!(in_list.item.as_deref(), Some("Courier New"));
        assert_eq!(in_list.own_edit, 0);
        backend.cleanup();
    }

    /// An element is within its control and not within another.
    #[test]
    #[serial_test::serial(real_windows)]
    fn the_combo_box_s_edit_field_is_within_it_and_not_within_the_list_box() {
        let window = ChoiceWindow::open();
        let mut backend = WindowsAccessibilityBackend::new();
        backend.init().unwrap();
        unsafe {
            let uia = backend.uia.as_ref().unwrap();
            let walker = uia.ControlViewWalker().unwrap();
            let combo = uia
                .ElementFromHandle(UIA_HWND(window.combo as isize as *mut _))
                .unwrap();
            let list = uia
                .ElementFromHandle(UIA_HWND(window.list as isize as *mut _))
                .unwrap();
            let edit = first_descendant_of_type(uia, &combo, UIA_EditControlTypeId.0)
                .expect("the combo box's edit field");
            assert!(is_or_is_within(uia, &walker, &edit, &combo));
            assert!(!is_or_is_within(uia, &walker, &edit, &list));
            let container = selection_container_of(&walker, &edit).expect("its combo box");
            assert!(uia.CompareElements(&container, &combo).unwrap().as_bool());
        }
        backend.cleanup();
    }

    /// A Save As dialog's read returns `save_as` and the folder joined with
    /// the File name text as shown — the file to be written, which need not
    /// exist and is not looked up on disk.
    #[test]
    #[serial_test::serial(real_windows)]
    fn a_save_as_dialog_read_names_the_folder_and_the_text() {
        let opened = open_test_dialog(DialogKind::SaveAs, "save", &[FILE], "docent-692-new");
        let mut backend = WindowsAccessibilityBackend::new();
        backend.init().unwrap();
        let expected = format!("{}\\docent-692-new", opened.dir);
        assert_recorded(&backend, opened.child, ("save_as", &expected));
        backend.cleanup();
    }

    /// The client a searching thread is given holds the call limit: a call
    /// to a program that does not answer ends by it, not by the system's own.
    #[test]
    fn a_searching_client_gives_up_a_call_at_the_call_limit() {
        let com = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED as u32) }.is_ok();
        let limit = unsafe {
            searching_client()
                .and_then(|uia| uia.cast::<IUIAutomation2>())
                .and_then(|timed| timed.TransactionTimeout())
        };
        if com {
            unsafe { CoUninitialize() };
        }
        assert_eq!(limit.ok(), Some(UIA_CALL_TIMEOUT.as_millis() as u32));
    }

    /// The lookup on a real folder, on a thread set up as a worker's (COM
    /// initialised). The shell's display name of a file is its name or its
    /// stem, as the system shows or hides extensions, and the answers are
    /// asserted for whichever it is: a stem names its one file; a name typed
    /// with its extension names that file even beside another file shown
    /// under the same text; a text two files are shown as names neither;
    /// a text more files than the candidate limit are listed under names
    /// none, where fewer resolve; and a path that is not a full one is not
    /// looked up.
    #[test]
    fn the_file_a_text_names_is_looked_up_on_disk_within_a_bound() {
        let com = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED as u32) }.is_ok();
        let made = std::env::temp_dir().join(format!("docent-692-lookup-{}", std::process::id()));
        std::fs::create_dir_all(&made).unwrap();
        let canonical = std::fs::canonicalize(&made).unwrap();
        let dir = canonical.to_string_lossy();
        let dir = dir.strip_prefix(r"\\?\").unwrap_or(&dir).to_string();
        for name in ["solo.txt", "pair.txt", "pair.log", "few.txt", "many.txt"] {
            std::fs::write(canonical.join(name), b"692").unwrap();
        }
        for n in 0..3 {
            std::fs::write(canonical.join(format!("few.txt.{n}")), b"692").unwrap();
        }
        for n in 0..FILE_DIALOG_CANDIDATE_LIMIT {
            std::fs::write(canonical.join(format!("many.txt.{n}")), b"692").unwrap();
        }
        let path = |name: &str| format!("{dir}\\{name}");

        // The shell answers, with the name or the stem.
        let display = shell_display_name(&path("solo.txt"));
        assert!(
            matches!(display.as_deref(), Some("solo" | "solo.txt")),
            "display name of solo.txt: {display:?}"
        );
        let hides = display.as_deref() == Some("solo");
        let stem_names = |name: &str| hides.then(|| path(name));
        assert_eq!(file_on_disk(&path("solo")), stem_names("solo.txt"));
        assert_eq!(file_on_disk(&path("few")), stem_names("few.txt"));
        // Where extensions are hidden, many.txt alone displays as "many":
        // only the bound leaves it unnamed.
        assert_eq!(file_on_disk(&path("many")), None);

        assert_eq!(file_on_disk(&path("pair.txt")), Some(path("pair.txt")));
        assert_eq!(file_on_disk(&path("pair.log")), Some(path("pair.log")));
        // The shell shows an extension of a type with no registered handler
        // whatever the setting, so "pair" names both files only where both
        // are shown as it.
        let pair_shown = |name: &str| shell_display_name(&path(name)).as_deref() == Some("pair");
        let pair_expected = match (pair_shown("pair.txt"), pair_shown("pair.log")) {
            (true, false) => Some(path("pair.txt")),
            (false, true) => Some(path("pair.log")),
            _ => None,
        };
        assert_eq!(file_on_disk(&path("pair")), pair_expected);
        assert_eq!(file_on_disk(&path("absent")), None);
        assert_eq!(file_on_disk(&path("pair*")), None, "a filter");
        assert_eq!(file_on_disk("pair.txt"), None, "no folder");
        assert_eq!(file_on_disk(r"sub\pair.txt"), None, "a relative path");

        let _ = std::fs::remove_dir_all(&made);
        if com {
            unsafe { CoUninitialize() };
        }
    }
}

#[cfg(test)]
mod input_thread_helper_tests {
    //! The Input_Thread's own helpers, run with the system's real values.

    use super::*;

    /// Pairing on the Input_Thread's state with the system's double-click
    /// bounds: a second press at the same point and time completes a
    /// double-click, the press after it starts a new pair, and a broken pair
    /// completes none. Each test thread has its own pairing state.
    #[test]
    fn the_input_threads_pairing_reads_the_systems_double_click_bounds() {
        let press = |time_ms| ClickPress {
            time_ms,
            x: 10,
            y: 10,
            window: 42,
        };
        assert!(!double_click_completed_by(press(1000)));
        assert!(double_click_completed_by(press(1000)));
        assert!(!double_click_completed_by(press(1000)), "third press");
        double_click_break_pair();
        assert!(!double_click_completed_by(press(1000)), "after the break");
        // Later than any double-click time the system allows (5000 ms max).
        assert!(!double_click_completed_by(press(1000 + 6000)));
    }

    /// The layout read's guards: thread 0, which would name this thread's own
    /// layout, and a key that is no punctuation key read nothing.
    #[test]
    fn the_foreground_layout_read_reads_nothing_for_thread_zero_or_a_non_punctuation_key() {
        unsafe {
            assert_eq!(foreground_layout_char(0xBE, 0), 0, "thread 0");
            assert_eq!(
                foreground_layout_char(0x41, GetCurrentThreadId()),
                0,
                "a letter key"
            );
        }
    }
}
