// Worker pool — platform-agnostic infrastructure for the capture worker pool.
//
// This module contains RawEvent, WorkerPool, dispatch logic, sequence
// numbering, the AccessibilityBackend trait, and the worker receive loop.
//
// Governance declared in scripts/area-map.json (see its declared-governance entry): workers assign each action's
// context_id from the root-window resolution, so context identity (and with
// it the format's context-introduction rule) is decided here; the
// per-platform schemas are authoritative for field semantics.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::action_mapping::PASSWORD_MASK;
use super::coordinate;
use super::held_keys::KEY_EXTENDED_PARAM;
use super::language::preferred_languages;
use super::physical_key::physical_key_code;
use super::scroll::{RawScrollEvent, ScrollAccumulator};
use super::timing_lines::{Look, Step, Subject, Timing, Timings};
use super::value_listener::{Carried, CarriedValue};
use super::waiting_accents::{NamedPresses, WaitingAccents};
use super::{
    ActionEvent, ActionPayload, CaptureError, CaptureMode, ElementDescription, FieldFacts,
    FieldIdentity, HeldKeysAtAction, Modifiers, WindowRect,
};

/// Maximum total time [`WorkerPool::shutdown`] waits for all worker threads to
/// exit before detaching any stragglers. Workers normally exit near-instantly
/// once they receive the shutdown signal; this bound only matters when a worker
/// is wedged in an unresponsive platform accessibility call.
pub(crate) const WORKER_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

/// Poll interval used while waiting for worker threads to finish during
/// shutdown. Small enough that normal (fast) exits aren't delayed noticeably.
const SHUTDOWN_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Maximum total time [`WorkerPool::flush_all`] waits for every worker to
/// acknowledge a commit flush barrier (docent#298) before rescuing the
/// stragglers' buffers in place and returning. Bounds the step-commit latency
/// exactly as `WORKER_SHUTDOWN_TIMEOUT` bounds shutdown; a genuinely wedged
/// worker (parked in an unresponsive accessibility call) cannot stall commit
/// past this — its completed-but-held actions are drained by the pool itself.
pub const FLUSH_BARRIER_TIMEOUT: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------------------
// RawEventType
// ---------------------------------------------------------------------------

/// Event types that the Input_Thread can produce.
///
/// Each variant corresponds to a category of user interaction captured by the
/// platform's input observation hooks. The Input_Thread classifies the raw OS
/// event into one of these variants before dispatching to a worker.
#[derive(Debug, Clone)]
pub enum RawEventType {
    Click,
    RightClick,
    MouseDown,
    MouseUp,
    DragStart {
        source_coords: (i32, i32),
    },
    /// The end of a drag: `source_coords` is the press point of its
    /// [`RawEventType::DragStart`], `None` for a drag begun outside the
    /// captured scope, which records its drop alone (DCP-10).
    Drop {
        source_coords: Option<(i32, i32)>,
    },
    ValueChange,
    Selection,
    Keyboard,
    Foreground,
    WindowCreate,
    WindowDestroy,
    Scroll,
}

// ---------------------------------------------------------------------------
// RawEvent
// ---------------------------------------------------------------------------

/// Platform-agnostic raw event captured by the Input_Thread.
///
/// Carries all data needed for a worker to perform accessibility queries
/// without calling back to the Input_Thread. The Input_Thread populates
/// only the fields relevant to the event type; unused fields carry default
/// values (0 for integers, false for booleans).
#[derive(Debug, Clone)]
pub struct RawEvent {
    pub event_type: RawEventType,
    /// Monotonic sequence number assigned by the Input_Thread, starting at 1.
    pub sequence_id: u64,
    /// Unix milliseconds timestamp of the event.
    pub timestamp: u64,
    /// Screen-space X coordinate (mouse events).
    pub screen_x: i32,
    /// Screen-space Y coordinate (mouse events).
    pub screen_y: i32,
    /// Platform-opaque window identifier (HWND as i64 on Windows).
    pub window_handle: i64,
    /// Process ID of the event source.
    pub process_id: u32,
    /// Virtual key code (keyboard events).
    pub key_code: u32,
    /// Modifier key state: (ctrl, shift, alt, meta), as the system holds the
    /// keys: AltGr counted as Ctrl and Alt together, which is how Windows
    /// hands it to programs and how a layout is asked what a key gives. Every
    /// verdict on a keystroke reads it (a shortcut or typing, the key's name,
    /// masking, a key the system takes); an action's `modifiers` is written
    /// from `ctrl_alt_read` where it was read ([`modifiers_of`]).
    pub modifiers: (bool, bool, bool, bool),
    /// What the Input_Thread read of the Ctrl and Alt keys at the event, from
    /// which a worker writes an action's `modifiers` once it knows whether
    /// the layout read makes the right Alt AltGr
    /// ([`super::held_keys::CtrlAltRead`],
    /// [`AccessibilityBackend::layout_alt_gr`]); `None` where the platform
    /// read nothing of them, and then `modifiers` is written as it is, with
    /// no AltGr.
    pub ctrl_alt_read: Option<super::held_keys::CtrlAltRead>,
    /// Wheel delta for scroll events, fed unconverted into [`RawScrollEvent`]
    /// (which states its units and sign); the axis is `callback_params[0]`
    /// (1 = horizontal).
    pub scroll_delta: f64,
    /// Platform-specific opaque callback parameters.
    ///
    /// On Windows: `[id_object, id_child, 0, 0]` from `SetWinEventHook`
    /// callbacks, which workers use to determine which sub-element triggered
    /// the event; `[axis, 0, 0, 0]` from the mouse hook's wheel path, where
    /// 1 = horizontal (read by the scroll arm); `[scan_code, focused_control,
    /// part_focus, layout_char]` from the keyboard hook, all read by the
    /// keyboard arm: `scan_code` is the hook's scan code, for a `VK_PACKET`
    /// keystroke the injected UTF-16 code unit, with the hook's extended mark
    /// for the key in the bit above it
    /// ([`super::held_keys::KEY_EXTENDED_PARAM`]), scan code and mark together
    /// naming the physical key a `key` action's `code` states, and above the
    /// mark what the hook read of the input method at the press
    /// ([`super::held_keys::input_method_param`]; nothing where none was read);
    /// `focused_control` the window
    /// handle of the control that held the keyboard focus at the key (`0` when
    /// none was read, see `settle_key_on_its_control`); `part_focus` the
    /// number of the latest focus change that named a part of that control
    /// (see [`PartFocusNote`]), with [`KEY_PRESSED_ALONE`] in bit 61 on an
    /// Alt's key-down dispatched again at its release, and
    /// [`KEY_IN_OPEN_MENU`] in bit 62 where the
    /// system reported a menu of the key's program open at the key; and
    /// `layout_char`, in the low 32 bits, what the
    /// keyboard layout gives a punctuation key with no modifier, the dead-key
    /// flag in bit 31 (read by [`is_dead_key`]; 0 for every other key), with
    /// the repeat mark in the bit above it
    /// ([`super::held_keys::KEY_REPEAT_PARAM`]): set on a key-down for a key
    /// that was already down (a press key repeat generated while the key was
    /// held), clear on the press itself (see [`super::held_keys::HeldKeys`]),
    /// and above that the key's number among the keys of its window
    /// ([`key_number_param`], `0` when not numbered).
    /// `[button, 0, 0, 0]` from the mouse hook's click paths, where
    /// [`CLICK_COMPLETES_DOUBLE_CLICK`] marks the second click of a
    /// double-click (read by the pool's routing and the click arm) and
    /// [`CLICK_IS_MIDDLE_BUTTON`] a middle-button press (read by the click
    /// arm). `[0, 0, VALUE_CHANGE_WITH_NO_KEY, 0]` for a value change with no
    /// key in its window in the second before it, which only marks the field
    /// that has the focus ([`VALUE_CHANGE_WITH_NO_KEY`]). On other platforms:
    /// unused or platform-defined.
    pub callback_params: [i64; 4],
    /// What the keyboard layout gives the key of a keystroke as pressed, with
    /// the modifiers and the Caps Lock state of the press
    /// ([`super::key_value::answer_param`]). `0`, nothing read, as the
    /// Input_Thread dispatches the event: the worker that processes it asks
    /// the layout ([`AccessibilityBackend::key_value`]) and fills it in
    /// ([`with_key_values`]). A `key` action's `key` is named from it
    /// ([`key_name`]).
    pub key_value: u32,
    /// The keyboard layout of the thread the keystroke went to, as the
    /// platform hands it (on Windows the layout handle), read by the keyboard
    /// hook at the press; `0` where none was read, and for every event that
    /// is no keystroke.
    pub keyboard_layout: i64,
    /// The thread of the foreground window at the keystroke, read by the
    /// keyboard hook at the press, also for a key attributed to no window;
    /// `0` where none was read, and for every event that is no keystroke.
    /// The key behind a dead key is named by what the two make only within
    /// one thread ([`super::waiting_accents`]).
    pub keyboard_thread: u32,
    /// Whether Caps Lock was on at the keystroke, read by the keyboard hook
    /// at the press; `false` for every event that is no keystroke.
    pub caps_lock: bool,
    /// Pre-captured element description, from the click pre-capture the
    /// mouse hook waited on (DCP-1). For a click, right-click or middle
    /// press, the hook asks a pre-capture describer for the element at the
    /// point and waits for at most the budget before dispatching. An answer
    /// that came in time is attached here, described at the click, before
    /// the click takes effect, and the worker uses it directly. If `None` —
    /// no answer in time, an answer that described nothing, or no
    /// pre-capture running — the worker performs its own query, after the
    /// click has taken effect (DCP-13).
    pub pre_captured_element: Option<super::ElementDescription>,
    /// The focus epoch when the Input_Thread dispatched this event: a count of
    /// the focus and foreground changes it had seen by then (see
    /// [`AccessibilityBackend::focus_epoch`]). Two events with the same epoch
    /// were dispatched with no focus change between them; a worker that
    /// describes "the focused element" later compares this with the epoch at
    /// that moment to know whether focus is still where the event happened.
    /// Assigned by the Input_Thread at dispatch; `0` where the platform does
    /// not count focus changes.
    ///
    /// The count has two halves. The high 32 bits count what the person did
    /// that can move the focus (a mouse-down, a focus-moving key): counted on
    /// the hooks, so exact at every dispatch. The low 32 bits count the focus
    /// and foreground changes programs reported, which reach the Input_Thread
    /// a moment after they happen. See [`person_moved_focus_between`].
    pub focus_epoch: u64,
    /// The keys that were down when the Input_Thread dispatched this event
    /// and whose key-down it had dispatched, in the order they went down,
    /// without the modifier keys and without a keystroke's own key (see
    /// [`super::held_keys::HeldKeys::dispatched_down`]). Filled for the
    /// keystrokes and the pointer events an action's `held_keys` is written
    /// from; empty otherwise.
    pub held: Vec<super::held_keys::HeldPress>,
    /// The title of the event's window, read by the Input_Thread at a
    /// foreground event and at a click, while the window was there: a window
    /// can close before a worker gets to its switch (docent#801) or describes
    /// its click (docent#682), and then it has no title to read. `None` for
    /// every other event, and where it was not read.
    pub window_title: Option<String>,
    /// The event's top-level window and its rectangle, read by the
    /// Input_Thread when the input came ([`WindowAtInput`]); `None` where
    /// nothing was read then (other platforms, and events built in tests),
    /// and the worker reads them from `window_handle` when it gets there.
    pub window_at_input: Option<WindowAtInput>,
    /// The file dialog a left click on its Save or Open button confirms, as
    /// [`AccessibilityBackend::read_file_dialog_path`] answers, read by a
    /// pre-capture describer while the mouse hook held the button's release
    /// (DCP-1, DCP-6), so before the dialog could close. `None` for every
    /// other event, and where no answer came within the budget; the worker
    /// then reads the dialog itself, which the release may have closed.
    pub file_dialog_at_input: Option<(String, String)>,
}

/// Whether `element` is a file dialog's confirm button as DCP-6 names it: a
/// `Button` named "Save" or "Open" (case aside). Read by the mouse hook at a
/// left release, to read the dialog before it closes, and by the click's
/// worker.
pub fn is_file_dialog_confirm_button(element: &super::ElementDescription) -> bool {
    // The provider's name: the written one can be withheld (session format).
    element.tag == "Button"
        && element
            .provider_name()
            .is_some_and(|name| matches!(name.to_lowercase().as_str(), "save" | "open"))
}

/// The window an event happened in, as it stood when the input came: its
/// top-level window, which names the action's context, and that window's
/// rectangle (`None` where it could not be read or read as empty). Read on the
/// Input_Thread, so a window that closes or moves before a worker gets to the
/// event does not change what the action says about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowAtInput {
    pub root: i64,
    pub rect: Option<WindowRect>,
}

// ---------------------------------------------------------------------------
// Double-click
// ---------------------------------------------------------------------------

/// The `callback_params[0]` value of a left [`RawEventType::Click`] whose press
/// completed a double-click (DCP-10); `0` on every other left click.
pub const CLICK_COMPLETES_DOUBLE_CLICK: i64 = 1;

/// The `callback_params[0]` value of a [`RawEventType::Click`] the middle
/// button's press records (DCP-10): a click of the format, but no press of
/// the left button, so it confirms no file dialog.
pub const CLICK_IS_MIDDLE_BUTTON: i64 = 2;

/// The mark, in a keystroke's `callback_params[2]` above the part-focus
/// number, that the system reported a menu of the key's program open at the
/// key (on Windows the thread's menu-mode flags): the key works the menu.
pub const KEY_IN_OPEN_MENU: i64 = 1 << 62;

/// The mark, in a keystroke's `callback_params[2]` beside
/// [`KEY_IN_OPEN_MENU`], that the key-down is an Alt's the person released
/// with no other input between ([`AltAlone`]): the press acted by itself, and
/// is written as a `key` (DCP-13).
pub const KEY_PRESSED_ALONE: i64 = 1 << 61;

/// The Alt key-down that may turn out to be pressed alone, kept by the
/// Input_Thread from the press to the release. An Alt held while another key
/// or a pointer button is pressed is a modifier, stated by that action; an
/// Alt pressed and released with nothing between acts by itself (the system
/// hands the keyboard to the window's menu bar), and its release hands the
/// press back marked [`KEY_PRESSED_ALONE`] to be dispatched. Called on the
/// hooks: no lock, and no allocation (a keystroke owns nothing on the heap).
#[derive(Debug, Default)]
pub struct AltAlone {
    waiting: Option<RawEvent>,
}

impl AltAlone {
    /// No Alt waiting.
    pub const fn new() -> Self {
        Self { waiting: None }
    }

    /// A key-down the keyboard hook dispatches, `repeat` where the key was
    /// already down.
    pub fn key_down(&mut self, raw: &RawEvent, repeat: bool) {
        if !is_alt(raw.key_code) {
            self.waiting = None;
        } else if !repeat {
            // Ctrl with Alt is AltGr, Shift with Alt switches the layout,
            // the Windows key with Alt is the system's, and under the other
            // Alt this one is one more key pressed while that is held: an
            // Alt pressed under any of them does not act by itself.
            let (ctrl, shift, alt, meta) = raw.modifiers;
            self.waiting = (!ctrl && !shift && !alt && !meta).then(|| raw.clone());
        }
    }

    /// A pointer button pressed or a wheel turned.
    pub fn other_input(&mut self) {
        self.waiting = None;
    }

    /// A key-up of `key_code`: the Alt key-down it ends, where that was
    /// pressed alone.
    pub fn key_up(&mut self, key_code: u32) -> Option<RawEvent> {
        if self.waiting.as_ref()?.key_code != key_code {
            return None;
        }
        let mut alone = self.waiting.take()?;
        alone.callback_params[2] |= KEY_PRESSED_ALONE;
        Some(alone)
    }
}

/// The mark, in a value change's `callback_params[2]`, that no key was pressed
/// in its window in the second before it (DCP-7): it only marks the field
/// that has the focus (DCP-9), and writes nothing.
pub const VALUE_CHANGE_WITH_NO_KEY: i64 = 1;

/// `callback_params[2]` of a value change that commits an input method
/// composition pending on its control ([`PendingComposition`]): it is the
/// field's `type`, and neither a pointer press after the last key nor the
/// time since that key makes it mark the field (desktop capture DCP-9, text
/// an input method commits).
pub const VALUE_CHANGE_COMMITS_COMPOSITION: i64 = 2;

/// The Input_Thread's note of the controls an input method composition is
/// pending on (desktop capture DCP-9, text an input method commits): from a
/// printable keystroke pressed there with no menu open and the input method
/// read as on, until that control's next value change, the composition's
/// commit. It ends with no commit at Escape on that control, at a key with the
/// input method read as off there, at a key on another control of the same
/// thread of windows, at a pointer press on the control itself and when the
/// control's window is destroyed, so no later change of the field is taken
/// for a commit.
///
/// One composition is kept for each thread of windows, and a key pressed in
/// another thread's window touches none but that thread's own: a program held
/// at its first use of the input method commits after the person has clicked
/// into another program and typed there (docent#1113; measured on Windows
/// Server 2022, Notepad held 0.9 to 1.9 s). Kept and read on the Input_Thread
/// only.
#[derive(Debug, Default)]
pub struct PendingComposition {
    /// The pending compositions, the oldest first; a `control` of 0 is a free
    /// place.
    pending: [Composing; Self::KEPT],
}

/// A control a composition is pending on, and the thread of its window.
#[derive(Debug, Default, Clone, Copy)]
struct Composing {
    control: i64,
    thread: u32,
}

impl PendingComposition {
    /// `VK_PROCESSKEY`: the code a key the input method took can arrive
    /// under; it stands for a typing key.
    const PROCESS_KEY: u32 = 0xE5;
    /// `VK_ESCAPE`: it gives a composition up.
    const ESCAPE: u32 = 0x1B;
    /// How many threads' compositions are kept at once; one more lets the
    /// oldest go.
    const KEPT: usize = 4;

    /// Note a key-down of `vk` on `control`, a window of `thread`, with the
    /// input method read as on or not (`input_method_open`; `None` where it
    /// was not read). `plain`: the key was pressed with no shortcut modifier
    /// and no menu open, so a typing key is a printable keystroke
    /// ([`is_typing_key_code`] or the input method's own code). A printable
    /// keystroke with the input method on starts or goes on with the thread's
    /// composition on `control`; on the control that composition is pending
    /// on, Escape, a key with the input method off, or a key that is not
    /// `plain` (a shortcut, Alt, or a key with a menu open, so a paste or a
    /// menu command is never its commit) ends it, and any other key (the
    /// Enter that confirms, a Backspace that edits) leaves it to its commit;
    /// a key on another control of the thread ends it. Another thread's
    /// composition is left as it is. Called on the keyboard hook: no
    /// allocation, no lock.
    pub fn key_down(
        &mut self,
        control: i64,
        thread: u32,
        input_method_open: Option<bool>,
        vk: u32,
        plain: bool,
    ) {
        if control == 0 {
            return;
        }
        let of_thread = self
            .pending
            .iter()
            .position(|c| c.control != 0 && c.thread == thread);
        let typing = plain && (is_typing_key_code(vk) || vk == Self::PROCESS_KEY);
        if input_method_open == Some(true) && typing {
            if let Some(at) = of_thread {
                self.end(at);
            }
            self.start(Composing { control, thread });
        } else if let Some(at) = of_thread {
            if control != self.pending[at].control
                || vk == Self::ESCAPE
                || input_method_open == Some(false)
                || !plain
            {
                // A key whose state was not read (`None`) ends nothing: a
                // program busy composing may not answer in time (measured on
                // hosted Windows: keys in the middle of one went unread).
                self.end(at);
            }
        }
    }

    /// Keep `composing` as the newest; with no free place the oldest goes.
    fn start(&mut self, composing: Composing) {
        if self.pending[Self::KEPT - 1].control != 0 {
            self.end(0);
        }
        if let Some(free) = self.pending.iter_mut().find(|c| c.control == 0) {
            *free = composing;
        }
    }

    /// End the composition at place `at`, keeping the others in their order.
    fn end(&mut self, at: usize) {
        self.pending.copy_within(at + 1.., at);
        self.pending[Self::KEPT - 1] = Composing::default();
    }

    /// Note a pointer press on `control`: a press on a control a composition
    /// is pending on ends it; a press elsewhere is the move away the commit
    /// comes with.
    pub fn pointer_press_on(&mut self, control: i64) {
        self.end_on(control);
    }

    /// Note that the window `window` was destroyed: a composition pending on
    /// it ends, so no window given its handle later inherits it.
    pub fn window_gone(&mut self, window: i64) {
        self.end_on(window);
    }

    /// Whether a composition is pending on `control`; asking ends nothing.
    pub fn is_pending_on(&self, control: i64) -> bool {
        control != 0 && self.pending.iter().any(|c| c.control == control)
    }

    /// Whether a value change of `control` commits the composition pending
    /// on it; a commit ends the composition.
    pub fn take_commit(&mut self, control: i64) -> bool {
        self.end_on(control)
    }

    /// End the composition pending on `control`; whether there was one.
    fn end_on(&mut self, control: i64) -> bool {
        if control == 0 {
            return false;
        }
        match self.pending.iter().position(|c| c.control == control) {
            Some(at) => {
                self.end(at);
                true
            }
            None => false,
        }
    }
}

/// Whether `raw` is a click the middle button's press records.
pub fn is_middle_button_click(raw: &RawEvent) -> bool {
    matches!(raw.event_type, RawEventType::Click)
        && raw.callback_params[0] == CLICK_IS_MIDDLE_BUTTON
}

/// Whether `raw` is a left click whose press completed a double-click.
pub fn completes_double_click(raw: &RawEvent) -> bool {
    matches!(raw.event_type, RawEventType::Click)
        && raw.callback_params[0] == CLICK_COMPLETES_DOUBLE_CLICK
}

/// One press of the left button, as the double-click test reads it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClickPress {
    /// The press time on the system's input clock, in milliseconds (it wraps).
    pub time_ms: u32,
    /// Screen-space X coordinate of the press.
    pub x: i32,
    /// Screen-space Y coordinate of the press.
    pub y: i32,
    /// The window the press landed in.
    pub window: i64,
}

/// The system's double-click bounds: the longest time between the two presses
/// and the size of the rectangle, centred on the first press, the second must
/// land in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DoubleClickBounds {
    pub max_interval_ms: u32,
    pub width: i32,
    pub height: i32,
}

/// Pairs left clicks into double-clicks the way the system does (DCP-10): a
/// click's press completes a double-click when it lands in the same window as
/// the press of the left click before it, within the system's double-click
/// time after it and inside the system's double-click rectangle around it. A
/// press that completes a double-click starts no new pair, and a right or
/// middle press, or a drag, between two left clicks breaks the pair.
///
/// Pure state the mouse hook keeps, so the pairing is testable without
/// synthesizing input.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DoubleClickTracker {
    previous: Option<ClickPress>,
}

impl DoubleClickTracker {
    /// A tracker with no click recorded.
    pub const fn new() -> Self {
        Self { previous: None }
    }

    /// Record a left click by its press; answers whether that press completed
    /// a double-click.
    pub fn left_click(&mut self, press: ClickPress, bounds: DoubleClickBounds) -> bool {
        let completes = self.previous.is_some_and(|first| {
            first.window == press.window
                && press.time_ms.wrapping_sub(first.time_ms) <= bounds.max_interval_ms
                && (press.x - first.x).abs() <= bounds.width / 2
                && (press.y - first.y).abs() <= bounds.height / 2
        });
        self.previous = if completes { None } else { Some(press) };
        completes
    }

    /// Break the pair: the next left click starts a new one.
    pub fn break_pair(&mut self) {
        self.previous = None;
    }
}

// ---------------------------------------------------------------------------
// WorkerMessage
// ---------------------------------------------------------------------------

/// Messages sent from the Input_Thread to worker threads.
pub enum WorkerMessage {
    /// A raw event to process.
    Event(Box<RawEvent>),
    /// Commit flush barrier (docent#298): drain completed-but-held actions
    /// (`drain_into`) into the action stream, then acknowledge by sending this
    /// worker's index on the enclosed channel — **without exiting** the loop
    /// (capture continues after the step commit). Contrast
    /// [`WorkerMessage::Shutdown`], which drains and then exits.
    Flush(mpsc::Sender<usize>),
    /// The typing in a field has ended (a pointer press, a drag or a window
    /// change was dispatched): write the pending `type`, so that it stands
    /// ahead of what follows. Sent to the typing worker only, on its FIFO
    /// channel, so it is processed after every keystroke and value change
    /// dispatched before it.
    EndTyping,
    /// A pointer press was dispatched (a click, a right-click, a drag or a
    /// drop): the typing in a field has ended, as at [`EndTyping`](Self::EndTyping),
    /// and a value change behind it is that press's effect, not the text of
    /// the key before it (DCP-9). Sent to the typing worker only, on its FIFO
    /// channel.
    PointerPressed,
    /// A press of a key or of a mouse button was dispatched (see
    /// [`ends_scroll`]): the scroll still settling was made before it, and is
    /// written now, timed at the press (Unix milliseconds). Sent to the typing
    /// worker, which every wheel event goes to, on its FIFO channel, so it is
    /// processed after every wheel event dispatched before the press.
    EndScroll(u64),
    /// Capture started, or a window came to the front: look at the control
    /// that holds the keyboard focus now, so the first key typed into it finds
    /// it known and the field's first value is read without waiting on its
    /// description (docent#761). Sent to the typing worker only; it writes
    /// nothing.
    LookAtFocus,
    /// A program reported a focus change in a recorded window in front:
    /// describe the element the report names (`window`, and the object and
    /// child ids of the report), and keep it under `epoch`, the focus epoch
    /// right behind the report ([`FocusLooks`]). A key pressed under that
    /// epoch that names no element otherwise takes it (DCP-16, docent#996).
    /// Sent to a worker other than the typing worker where there is one, so
    /// no key waits behind it; it writes nothing.
    DescribeFocus {
        window: i64,
        object: i64,
        child: i64,
        epoch: u64,
    },
    /// A key went down that is no part of the recording (its window is not
    /// recorded). Nothing is written for it; it is taken into the accents
    /// that wait ([`super::waiting_accents`]), since it can be a dead key or
    /// take an accent away like any other: the layout it went down on, its
    /// code, and the modifiers and the Caps Lock state of the press
    /// ([`super::key_value::Held::index`]), with [`SYSTEM_MAY_TAKE`] set
    /// where the system may act on the key itself. Sent to the typing worker
    /// only.
    UnrecordedKey {
        layout: i64,
        /// The thread of the window the key went to; `0` where unknown.
        thread: u32,
        key_code: u32,
        held: u8,
    },
    /// The worker did not get every key-down in the order pressed: which
    /// accent waits is not known ([`super::waiting_accents`]). Sent to the
    /// typing worker only.
    AccentsNotKnown,
    /// A drop was dispatched (the event is its copy): the field at its point,
    /// where it is one, took a drop and is marked (DCP-9). Sent to the typing
    /// worker only, on its FIFO channel, so the mark stands before any key
    /// dispatched after the drop is judged; it writes nothing.
    MarkDropTarget(Box<RawEvent>),
    /// Poison pill — drain remaining events then exit.
    Shutdown,
}

// ---------------------------------------------------------------------------
// WorkerHandle
// ---------------------------------------------------------------------------

/// A handle to a single worker thread and its input queue.
pub struct WorkerHandle {
    /// Channel sender for dispatching messages to this worker.
    pub sender: mpsc::Sender<WorkerMessage>,
    /// Atomic counter tracking the number of pending items in this worker's queue.
    pub queue_len: Arc<AtomicU64>,
    /// Join handle for the worker's OS thread. `None` after the thread has been joined.
    pub thread: Option<JoinHandle<()>>,
    /// Shared handle to the worker's flushable buffers (completed-but-held
    /// actions). The worker mutates these; the pool retains a clone so
    /// [`shutdown`](WorkerPool::shutdown) can drain and emit them even if the
    /// worker thread has to be detached (e.g. stuck in a slow platform call).
    /// This is what makes buffered actions survive a detach — see
    /// [`PendingBuffers`].
    pub pending: SharedPendingBuffers,
}

// ---------------------------------------------------------------------------
// PendingBuffers — flushable, completed-but-held actions
// ---------------------------------------------------------------------------

/// Shared handle to a worker's flushable buffers.
pub type SharedPendingBuffers = Arc<Mutex<PendingBuffers>>;

/// The pool's drain directory: one live [`SharedPendingBuffers`] handle per
/// worker index, kept current by the pool itself (construction and every
/// respawn replace the slot). Shared with the platform layer so the commit
/// flush barrier's **fallback drain** can empty every worker's held buffers
/// without going through the input thread or the bridge — the recovery path
/// when the marker-ordered barrier cannot report within its bound. A mirror
/// is required, not a convenience: during capture the pool itself is owned by
/// the bridge thread's closure, so the platform layer has no path to the
/// workers at barrier time except through handles retained at start.
pub type PendingDirectory = Arc<Mutex<Vec<SharedPendingBuffers>>>;

/// Emit the [`ActionPayload::BarrierComplete`] sentinel for `barrier_id` onto
/// the action stream — the single construction site for the sentinel, shared
/// by the marker-ordered path ([`WorkerPool::flush_all`]) and the fallback
/// drain ([`fallback_drain_and_seal`]).
fn emit_barrier_sentinel(action_sender: &mpsc::Sender<ActionEvent>, barrier_id: u64) {
    let _ = action_sender.send(ActionEvent {
        timestamp: current_timestamp_ms(),
        context_id: None,
        capture_mode: CaptureMode::Accessibility,
        frame_src: None,
        window_rect: None,
        preferred_languages: None,
        sequence_id: None,
        payload: ActionPayload::BarrierComplete { barrier_id },
    });
}

/// Drain every buffer in the directory into `action_sender`, then emit the
/// [`ActionPayload::BarrierComplete`] sentinel for `barrier_id` after them —
/// the commit flush barrier's fallback drain. Runs on the caller's thread and
/// touches no worker channel, so it works when the input thread is dead or its
/// pump is stalled. Safe against every concurrent drain: `drain_into` empties
/// the buffers under their shared lock (poison-tolerant), so whoever drains
/// first wins and a later drain finds nothing to re-emit.
pub fn fallback_drain_and_seal(
    directory: &PendingDirectory,
    action_sender: &mpsc::Sender<ActionEvent>,
    barrier_id: u64,
) {
    let handles: Vec<SharedPendingBuffers> = match directory.lock() {
        Ok(dir) => dir.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    };
    for pending in &handles {
        lock_buffers(pending).drain_into(action_sender);
    }
    emit_barrier_sentinel(action_sender, barrier_id);
}

/// The subset of per-worker state that holds **completed actions awaiting
/// emission** (as opposed to dedup/correlation state used to judge future
/// events). These are "sacred": on stop they must be flushed, never lost.
///
/// This lives behind an `Arc<Mutex<>>` shared between the worker thread and the
/// pool so that [`WorkerPool::shutdown`] can drain and emit any buffered
/// actions itself if a worker has to be detached without reaching its own
/// flush path.
///
/// # Locking discipline
///
/// The worker only ever locks this around **in-memory mutations** (push/take of
/// already-built `ActionEvent`s) — never across a platform accessibility call.
/// A wedged worker is therefore always stuck *outside* this lock, so the
/// shutdown drainer can always acquire it. Violating this discipline (holding
/// the lock across a backend call) would reintroduce a shutdown hang.
#[derive(Default)]
pub struct PendingBuffers {
    /// Accumulated scroll deltas awaiting debounce/threshold flush.
    pub scroll_acc: ScrollAccumulator,
    /// The sequence number of the last wheel event in `scroll_acc`: the
    /// scroll is numbered as it, so the panel's reorder buffer keeps it ahead
    /// of every action made after it, however late it settles.
    pub scroll_sequence_id: Option<u64>,
    /// The `context_id` and `window_rect` of the last wheel event in
    /// `scroll_acc`: the scroll is written in that window.
    pub scroll_window: (Option<i64>, Option<WindowRect>),
    /// The screen point of the last wheel event in `scroll_acc`: where the
    /// scrolled container is read once the scroll has settled (docent#228).
    pub scroll_point: Option<(i32, i32)>,
    /// The process of the window of the last wheel event in `scroll_acc`:
    /// what the scope filters judge the container read at the point against
    /// (DCP-14).
    pub scroll_process: u32,
    /// The modifier keys held at the last wheel event in `scroll_acc`: the
    /// scroll's `modifiers` (docent#1096).
    pub scroll_modifiers: Option<Modifiers>,
    /// The click a worker is settling the names of, as it is written where
    /// they do not come in time: with the element as described at the press,
    /// which carries no name but its window's title. Put here before the
    /// search of the click's window and taken back after it. A commit or a
    /// stop that the worker does not answer drains it with the rest, so the
    /// click is written in the step it was made in; the worker then finds it
    /// gone and writes nothing more for the click.
    pub click_in_hand: Option<ActionEvent>,
    /// The `type` of the field being typed into, held until the typing ends.
    pub pending_type: Option<PendingTypeEvent>,
    /// Typing keys waiting for the value change that makes them text.
    pub pending_keys: Vec<ActionEvent>,
    /// Timestamp of the last buffered key (the wait is counted from it).
    pub pending_keys_last_timestamp: u64,
    /// How many of the last buffered keys are dead keys (see
    /// [`is_dead_key`]) with no other key behind them. A dead key enters
    /// nothing by itself, so no value change follows it and the wait says
    /// nothing about it: it stays buffered until the next key or the end of
    /// the typing decides what it was. No pending `type` holds its text, so
    /// a `type` written while it waits does not supersede it.
    pub pending_dead_keys: usize,
    /// The typing ended while those dead keys waited behind keys no value
    /// change had reached: they are keys now, written behind those keys when
    /// their wait ends, and no key pressed later makes them text.
    pub dead_keys_are_keys: bool,
    /// The accent of each dead key waiting at the end of the buffered keys
    /// ([`dead_key_accent`]), in the order pressed.
    pub waiting_accents: Vec<Option<char>>,
    /// What the field held when the first of those dead keys was pressed,
    /// where it was read then.
    pub value_at_dead_key: Option<String>,
    /// Dead keys were written as keys with a key that is no typing key
    /// behind them, and the text of no character key has been taken since
    /// ([`DeadKeysWritten`]).
    pub dead_keys_written: Option<DeadKeysWritten>,
    /// How many of `pending_keys`, from the first, are written as keys after
    /// the pending `type`: their value change came, and its value was read after a later key of the
    /// window had been dispatched, so it was not taken (docent#761), or it
    /// was no `type` while a `type` was pending
    /// ([`keep_keys_of_dropped_value_change`]). The
    /// pending `type` keeps the last value taken, and these keys are
    /// written after it, as keys, unless a value taken later supersedes
    /// them.
    pub keys_after_type: usize,
    /// The pool's record of what each key-down was named
    /// ([`NamedPresses`]), one for all its workers: handed to a worker with
    /// its buffers. No buffer of its own.
    pub named_presses: Arc<NamedPresses>,
    /// The pool's record of the fields that took a paste or a drop
    /// ([`MarkedFields`]), one for all its workers, so a mark outlives a
    /// change of the typing worker: handed to a worker with its buffers. No
    /// buffer of its own.
    pub(crate) marked_fields: Arc<MarkedFields>,
    /// The pool's record of the elements described at their focus change
    /// ([`FocusLooks`]), one for all its workers: handed to a worker with
    /// its buffers. No buffer of its own.
    pub focus_looks: Arc<FocusLooks>,
}

/// The elements described at their focus change, by the focus epoch right
/// behind the report (DCP-16, docent#996).
///
/// A focus epoch names one moment between two focus changes, a program's or
/// the person's, so a keystroke stamped with the epoch of a report was
/// pressed with no focus change counted between the report and the press:
/// the element the report named is the one the key went to, whatever has the
/// focus when a worker gets to the key. The description is made by a worker
/// other than the typing worker, and read by the typing worker for a key
/// that names no element otherwise, and for a key that enters no text whose
/// focused element was read behind a reported focus change
/// ([`FocusLooks::element_come`]).
#[derive(Debug, Default)]
pub struct FocusLooks {
    /// Oldest first, at most [`FocusLooks::KEPT`].
    looks: Mutex<std::collections::VecDeque<(u64, FocusLook)>>,
    answered: std::sync::Condvar,
}

/// What is known of the description for one focus epoch.
#[derive(Debug)]
enum FocusLook {
    /// On its way to a worker, or being made.
    Awaited,
    /// Made: the element and the top-level window it is in, or none.
    Answered(Option<(i64, Box<ElementDescription>)>),
}

impl FocusLooks {
    /// How many focus epochs are kept.
    pub const KEPT: usize = 16;

    /// How long the first key that asks for a description still on its way
    /// waits for it. A description not come by then is given up: the keys
    /// under its epoch name no element.
    pub const WAIT: Duration = Duration::from_millis(500);

    fn lock(&self) -> std::sync::MutexGuard<'_, std::collections::VecDeque<(u64, FocusLook)>> {
        self.looks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// A description for `epoch` is on its way.
    pub fn expect(&self, epoch: u64) {
        let mut looks = self.lock();
        looks.retain(|(e, _)| *e != epoch);
        if looks.len() >= Self::KEPT {
            looks.pop_front();
        }
        looks.push_back((epoch, FocusLook::Awaited));
    }

    /// The description for `epoch`: `element` in the top-level window
    /// `root`, or none. A description given up is not taken afterwards.
    pub fn answer(&self, epoch: u64, root: i64, element: Option<ElementDescription>) {
        let answer = FocusLook::Answered(element.map(|e| (root, Box::new(e))));
        let mut looks = self.lock();
        // One given up, or pushed out by later reports, is taken by no key.
        if let Some((_, look @ FocusLook::Awaited)) = looks.iter_mut().find(|(e, _)| *e == epoch) {
            *look = answer;
        }
        drop(looks);
        self.answered.notify_all();
    }

    /// The element described at the focus change counted as `epoch`, where
    /// the description has come and it is in the top-level window
    /// `context_id`. Never waits, and gives up no description on its way.
    fn element_come(&self, context_id: Option<i64>, epoch: u64) -> Option<ElementDescription> {
        let context = context_id?;
        if epoch == 0 {
            return None;
        }
        match self.lock().iter().find(|(e, _)| *e == epoch) {
            Some((_, FocusLook::Answered(found))) => Self::in_window(found, context),
            _ => None,
        }
    }

    /// The element of a description that has come, where it is in the
    /// top-level window `context`.
    fn in_window(
        found: &Option<(i64, Box<ElementDescription>)>,
        context: i64,
    ) -> Option<ElementDescription> {
        found
            .as_ref()
            .filter(|(root, _)| *root == context)
            .map(|(_, element)| (**element).clone())
    }

    /// Whether a description for `epoch` can still be taken by a key.
    fn awaits(&self, epoch: u64) -> bool {
        self.lock()
            .iter()
            .any(|(e, look)| *e == epoch && matches!(look, FocusLook::Awaited))
    }

    /// The element described at the focus change counted as `epoch`, where
    /// it is in the top-level window `context_id`. A description still on
    /// its way is waited for, [`WAIT`](Self::WAIT) at most, and given up
    /// then. Called with no other lock held.
    fn element_at(&self, context_id: Option<i64>, epoch: u64) -> Option<ElementDescription> {
        let context = context_id?;
        if epoch == 0 {
            return None;
        }
        let deadline = std::time::Instant::now() + Self::WAIT;
        let mut looks = self.lock();
        loop {
            match looks.iter_mut().find(|(e, _)| *e == epoch) {
                None => return None,
                Some((_, FocusLook::Answered(found))) => {
                    return Self::in_window(found, context);
                }
                Some((_, look @ FocusLook::Awaited)) => {
                    let left = deadline.saturating_duration_since(std::time::Instant::now());
                    if left.is_zero() {
                        *look = FocusLook::Answered(None);
                        return None;
                    }
                    looks = self
                        .answered
                        .wait_timeout(looks, left)
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .0;
                }
            }
        }
    }
}

/// Dead keys written as keys with a key that is no typing key behind them,
/// in one field, or a key that enters text by itself written with no dead
/// key (no accents, docent#1116). Their accents can still wait in the
/// program, which enters them with that key or with a dead key pressed next:
/// what the field gains then, of those accents and that key's own text and
/// nothing else, is the keys' effect and no `type` (docent#773, docent#774).
pub struct DeadKeysWritten {
    context_id: Option<i64>,
    element: ElementDescription,
    /// The accents of those dead keys, as the layout names them.
    accents: Vec<char>,
    /// What the key behind them enters by itself: Tab's tab character,
    /// Enter's line break.
    own_text: &'static [char],
    /// What the field held before any of it, where known.
    before: Option<String>,
    /// No key has been pressed since the key behind the dead keys: what the
    /// field gains now can be that key's doing. A key pressed later enters
    /// its own text, which is none of this.
    no_key_since: bool,
    /// One dead key was pressed since, and then a character key before any
    /// value came: that dead key's accent, its sequence number, and what the
    /// field held at its press. Whether it took the accents that waited (a
    /// key) or waits for the character key itself (text) shows in the value
    /// that comes.
    dead_key_then_text: Option<(char, Option<u64>, Option<String>)>,
}

impl DeadKeysWritten {
    fn is_in(&self, context_id: Option<i64>, element: &ElementDescription) -> bool {
        self.context_id == context_id && same_field(&self.element, element)
    }

    /// Whether `value` holds `accent` more often than `before` did by at
    /// least one more than these accents account for: a dead key with that
    /// accent, pressed since, had its own accent entered beside them.
    fn gained_beside(&self, accent: char, before: &str, value: &str) -> bool {
        let waited = self.accents.iter().filter(|a| **a == accent).count();
        let gained = value
            .matches(accent)
            .count()
            .saturating_sub(before.matches(accent).count());
        waited > 0 && gained > waited
    }

    /// Whether `value` is `before` with one run of text entered in it that
    /// holds only these accents, `more` and the key's own text.
    fn accounts_for(&self, before: &str, value: &str, more: Option<char>) -> bool {
        let mut before: Vec<char> = before.chars().collect();
        let value: Vec<char> = value.chars().collect();
        // A field read after the program took the key already holds the key's
        // own text, and the value that comes is the one read: what it held
        // before the key is that value less one run of the key's own text
        // (docent#1147).
        if self.accents.is_empty() && more.is_none() && before == value {
            let once: &[&[char]] = &[&['\r', '\n'], &['\t'], &['\n'], &['\r']];
            if let Some(run) = once
                .iter()
                .find(|run| value.ends_with(run) && run.iter().all(|c| self.own_text.contains(c)))
            {
                // Only where the run stands once at the end: a value that ends
                // in two of them holds more than the key's own text.
                let rest = &before[..before.len() - run.len()];
                if !once.iter().any(|other| rest.ends_with(other)) {
                    before.truncate(before.len() - run.len());
                }
            }
        }
        if value.len() <= before.len() {
            return false;
        }
        let head = before
            .iter()
            .zip(&value)
            .take_while(|(held, now)| held == now)
            .count();
        let tail = before[head..]
            .iter()
            .rev()
            .zip(value[head..].iter().rev())
            .take_while(|(held, now)| held == now)
            .count();
        let gained = &value[head..value.len() - tail];
        // A key's own text alone is entered once: one tab character, one
        // line break (`\r\n`, `\n` or `\r`).
        if self.accents.is_empty() && more.is_none() {
            let once: &[&[char]] = &[&['\t'], &['\r', '\n'], &['\n'], &['\r']];
            return head + tail == before.len()
                && once
                    .iter()
                    .any(|run| *run == gained && run.iter().all(|c| self.own_text.contains(c)));
        }
        head + tail == before.len()
            && gained.iter().all(|entered| {
                self.accents.contains(entered)
                    || self.own_text.contains(entered)
                    || more == Some(*entered)
            })
    }
}

/// What a key that is no typing key enters by itself in a field.
fn own_text_of(key: &str) -> &'static [char] {
    match key {
        "Tab" => &['\t'],
        "Enter" => &['\r', '\n'],
        _ => &[],
    }
}

impl PendingBuffers {
    fn new() -> Self {
        Self::default()
    }

    /// The typing in a field has ended: write the pending `type` (if any),
    /// then the keys after its value ([`keys_after_type`](Self::keys_after_type)),
    /// as keys. The other buffered keys, which no value change has reached
    /// yet, stay buffered. Used at points where a type event must be
    /// committed before another action (context switch, control key).
    fn flush_pending_type_only(&mut self, action_sender: &mpsc::Sender<ActionEvent>) {
        flush_pending_type(&mut self.pending_type, action_sender);
        self.write_keys_after_type(true, action_sender);
        if self.pending_keys.is_empty() {
            self.pending_keys_last_timestamp = 0;
        }
    }

    /// Write, as keys, the keys after the `type`
    /// ([`keys_after_type`](Self::keys_after_type)) when `after_type`, which
    /// are then none; otherwise the keys behind them, which no value change
    /// has reached. The one place either is taken from the buffer.
    fn write_keys_after_type(
        &mut self,
        after_type: bool,
        action_sender: &mpsc::Sender<ActionEvent>,
    ) {
        let split = self.keys_after_type.min(self.pending_keys.len());
        let keys = if after_type {
            self.keys_after_type = 0;
            self.pending_keys.drain(..split)
        } else {
            self.pending_keys.drain(split..)
        };
        for event in keys {
            let _ = action_sender.send(event);
        }
    }

    /// Write every buffered key as a key.
    fn write_keys(&mut self, action_sender: &mpsc::Sender<ActionEvent>) {
        flush_pending_keys(&mut self.pending_keys, action_sender);
        self.pending_keys_last_timestamp = 0;
        self.keys_after_type = 0;
        self.no_dead_key_waits();
    }

    /// The field of `element` was found to be a password field at a key, with
    /// keys typed into it still buffered (no value change came for them):
    /// discard them, since they are part of its masked `type` (DCP-11). Keys
    /// of other controls stay as they are.
    fn discard_keys_of_field(&mut self, element: &ElementDescription) -> bool {
        let of_field = |event: &ActionEvent| matches!(&event.payload, ActionPayload::Key { element: e, .. } if same_field(e, element));
        let before = self.pending_keys.len();
        let after_type = self.keys_after_type.min(before);
        let kept_after_type = self.pending_keys[..after_type]
            .iter()
            .filter(|event| !of_field(event))
            .count();
        self.pending_keys.retain(|event| !of_field(event));
        let discarded = self.pending_keys.len() != before;
        if discarded {
            self.keys_after_type = kept_after_type;
            self.no_dead_key_waits();
            if self.pending_keys.is_empty() {
                self.pending_keys_last_timestamp = 0;
            }
        }
        discarded
    }

    /// No dead key waits at the end of the buffered keys any more.
    fn no_dead_key_waits(&mut self) {
        self.pending_dead_keys = 0;
        self.dead_keys_are_keys = false;
        self.waiting_accents.clear();
        self.value_at_dead_key = None;
    }

    /// A typing key was buffered: count it among the waiting dead keys where
    /// it is one (`dead`, with its `accent` and the field's value read at
    /// the press), and end their wait where it is none.
    fn note_buffered_key(&mut self, dead: bool, accent: Option<char>, value: Option<String>) {
        if !dead {
            self.pending_dead_keys = 0;
            self.waiting_accents.clear();
            self.value_at_dead_key = None;
            return;
        }
        // The key itself is the last buffered one.
        let waiting = self
            .pending_dead_keys
            .min(self.pending_keys.len().saturating_sub(1));
        if waiting == 0 {
            self.waiting_accents.clear();
            self.value_at_dead_key = value;
        }
        self.waiting_accents.truncate(waiting);
        self.waiting_accents.resize(waiting, None);
        self.waiting_accents.push(accent);
        self.pending_dead_keys = waiting + 1;
    }

    /// A value was taken for the field's `type`: discard the waiting dead
    /// keys whose accent the program entered as a character, which are part
    /// of that text (docent#769). The program entered one where `value`
    /// holds the accent more often than the field did `before` the first of
    /// them was pressed; that many of the dead keys with the accent, from
    /// the first, are text.
    ///
    /// Only where every buffered key is such a dead key and `before` is
    /// known: text of other keys that no value has reached could hold the
    /// accent too, and nothing would tell whose it is. The dead keys then
    /// stay as they are.
    fn take_dead_keys_entered(&mut self, before: Option<&str>, value: &str) {
        let waiting = self.undecided_dead_keys();
        let Some(before) = before else { return };
        if waiting == 0
            || waiting != self.pending_keys.len()
            || waiting != self.waiting_accents.len()
        {
            return;
        }
        let mut entered: Vec<(char, usize)> = Vec::new();
        let mut kept_keys = Vec::with_capacity(waiting);
        let mut kept_accents = Vec::with_capacity(waiting);
        for (key, accent) in self
            .pending_keys
            .drain(..)
            .zip(self.waiting_accents.drain(..))
        {
            let is_text = accent.is_some_and(|accent| {
                let left = match entered.iter_mut().find(|(known, _)| *known == accent) {
                    Some((_, left)) => left,
                    None => {
                        let gained = value
                            .matches(accent)
                            .count()
                            .saturating_sub(before.matches(accent).count());
                        entered.push((accent, gained));
                        &mut entered.last_mut().expect("just pushed").1
                    }
                };
                let text = *left > 0;
                *left = left.saturating_sub(1);
                text
            });
            if !is_text {
                kept_keys.push(key);
                kept_accents.push(accent);
            }
        }
        self.pending_dead_keys = kept_keys.len();
        self.pending_keys = kept_keys;
        self.waiting_accents = kept_accents;
        // The dead keys left wait behind this value: it is what the field
        // held before any accent of theirs.
        self.value_at_dead_key = (self.pending_dead_keys > 0).then(|| value.to_string());
    }

    /// Whether every buffered key was pressed in `element` of `context_id`:
    /// the field a value was taken for.
    fn dead_keys_wait_in(&self, context_id: Option<i64>, element: &ElementDescription) -> bool {
        self.pending_keys.iter().all(|key| {
            key.context_id == context_id
                && matches!(&key.payload,
                    ActionPayload::Key { element: pressed_in, .. } if same_field(pressed_in, element))
        })
    }

    /// Whether `value`, taken for `element` of `context_id`, is the effect of
    /// dead keys written as keys and the key behind them
    /// ([`DeadKeysWritten`]), and so no `type`: with no key buffered, what
    /// the program entered with that key; with one dead key buffered and no
    /// other key, what it entered at that dead key, which is then written as
    /// a key too, and no accent waits any more. Where a character key was
    /// pressed behind that dead key before a value came, the value is that
    /// character's text and a `type` (so `false`), and the dead key is
    /// written as a key ahead of it where the field gained its accent beside
    /// those that waited. `last` is the value last taken for the field.
    fn takes_effect_of_dead_keys(
        &mut self,
        context_id: Option<i64>,
        element: &ElementDescription,
        value: &str,
        last: Option<&str>,
        action_sender: &mpsc::Sender<ActionEvent>,
    ) -> bool {
        let Some(written) = self
            .dead_keys_written
            .as_mut()
            .filter(|written| written.is_in(context_id, element))
        else {
            return false;
        };
        // A dead key pressed there and then a character key, before any value
        // came: where the field gained that dead key's accent beside those
        // that waited, the dead key took them and is a key, written ahead of
        // the text the character key enters. Otherwise it is that text.
        if let Some((accent, sequence_id, before)) = written.dead_key_then_text.take() {
            // Counted from before the first of the dead keys written: the
            // field read at this dead key's press can hold its accents already.
            let before = written.before.clone().or(before);
            let is_key = before
                .as_deref()
                .or(last)
                .is_some_and(|before| written.gained_beside(accent, before, value))
                && self.pending_type.is_none()
                && self
                    .pending_keys
                    .first()
                    .is_some_and(|key| key.sequence_id == sequence_id);
            self.dead_keys_written = None;
            if is_key {
                // A value read too late can have counted it among the keys
                // behind the last value taken; it is none of them.
                let key = self.pending_keys.remove(0);
                self.keys_after_type = self.keys_after_type.saturating_sub(1);
                let _ = action_sender.send(key);
            }
            return false;
        }
        let at_dead_key =
            self.pending_keys.len() == 1 && self.pending_dead_keys == 1 && !self.dead_keys_are_keys;
        if !at_dead_key && !(self.pending_keys.is_empty() && written.no_key_since) {
            return false;
        }
        // What the field held behind the keys written, before the dead key
        // pressed since: the field read at that dead key's press can hold
        // its accents already, so it is taken only where nothing else is
        // known.
        let before = written
            .before
            .as_deref()
            .or(if at_dead_key {
                self.value_at_dead_key.as_deref()
            } else {
                None
            })
            .or(last);
        let more = if at_dead_key {
            self.waiting_accents.first().copied().flatten()
        } else {
            None
        };
        if !before.is_some_and(|before| written.accounts_for(before, value, more)) {
            return false;
        }
        if at_dead_key {
            self.dead_keys_written = None;
            self.write_keys(action_sender);
        } else {
            written.before = Some(value.to_string());
        }
        true
    }

    /// Discard the buffered keys a value read in time made text. A dead key
    /// waiting at the end of the buffer stays: it enters nothing by itself,
    /// so the value is the text of the keys before it.
    fn clear_keys(&mut self) {
        let waiting = self.waiting_dead_keys();
        let text_keys = self.pending_keys.len() - waiting;
        self.pending_keys.drain(..text_keys);
        self.keys_after_type = 0;
        if waiting == 0 {
            self.pending_keys_last_timestamp = 0;
            self.no_dead_key_waits();
        }
    }

    /// The typing in a field has ended: write the pending `type` and the
    /// keys after it, and settle a dead key still waiting for the key after
    /// it. No character follows it now, so it is a key; no value change that
    /// comes later is its own.
    ///
    /// Where it is the only key buffered it is written here. Where keys no
    /// value change has reached are buffered ahead of it, it is written
    /// behind them, in the order pressed: here where their wait for a value
    /// change is over at `now`, otherwise when that wait ends
    /// ([`write_keys_that_took_no_text`]), or behind the `type` their value
    /// change makes. Writing them here regardless would write a key beside
    /// its own text.
    fn end_typing(&mut self, now: u64, action_sender: &mpsc::Sender<ActionEvent>) {
        self.flush_pending_type_only(action_sender);
        if self.waiting_dead_keys() == 0 {
            return;
        }
        if self.waiting_dead_keys() == self.pending_keys.len() {
            self.write_keys(action_sender);
            return;
        }
        self.dead_keys_are_keys = true;
        write_keys_that_took_no_text(self, now, action_sender);
    }

    /// How many dead keys at the end of the buffered keys still wait for the
    /// key after them: none once the end of the typing made them keys.
    fn undecided_dead_keys(&self) -> usize {
        if self.dead_keys_are_keys {
            0
        } else {
            self.waiting_dead_keys()
        }
    }

    /// How many dead keys wait at the end of the buffered keys.
    fn waiting_dead_keys(&self) -> usize {
        self.pending_dead_keys.min(self.pending_keys.len())
    }

    /// Write the pending `type` and then every buffered key, each once: the
    /// keys after the `type`, the keys no value change has reached, and a
    /// dead key waiting at the end of the buffer, which is no part of a
    /// `type` and is written behind it, as a key.
    fn drain_typing_into(&mut self, action_sender: &mpsc::Sender<ActionEvent>) {
        self.flush_pending_type_only(action_sender);
        self.write_keys(action_sender);
    }

    /// Drain all buffered actions, emitting them via `action_sender`.
    ///
    /// The pending `type`, then every buffered key, each once: the keys after
    /// the `type` are not in the `type`'s value, which was read before them, and a key
    /// no value change has reached yet is not either (docent#761). Returns
    /// after the buffers are empty. Safe to call more than once and from
    /// either the worker or the shutdown drainer — whoever calls first
    /// empties the buffers; subsequent calls are no-ops.
    fn drain_into(&mut self, action_sender: &mpsc::Sender<ActionEvent>) {
        self.drain_typing_into(action_sender);
        self.write_scroll(u64::MAX, current_timestamp_ms(), action_sender);
        // Last: the click in hand was made after everything buffered here.
        if let Some(click) = self.click_in_hand.take() {
            let _ = action_sender.send(click);
        }
    }

    /// Write the scroll in `scroll_acc` where it has settled by `now` (where
    /// it is past the floor), timed at `timestamp` and numbered as its last
    /// wheel event and in its window; `now` as `u64::MAX` ends it whether or
    /// not it settled. Its container and position are not read here.
    fn write_scroll(
        &mut self,
        now: u64,
        timestamp: u64,
        action_sender: &mpsc::Sender<ActionEvent>,
    ) {
        self.write_scroll_read(now, timestamp, None, action_sender);
    }

    /// The point to read the scroll container at, where the scroll in
    /// `scroll_acc` has settled by `now` and is past the floor: the point of
    /// its last wheel event. `None` where nothing is to be written.
    pub fn settled_scroll_point(&self, now: u64) -> Option<(i32, i32)> {
        self.scroll_acc.settled(now)?;
        self.scroll_point
    }

    /// [`write_scroll`](Self::write_scroll), with the container and its
    /// position as read for this scroll, where one was read (docent#228).
    fn write_scroll_read(
        &mut self,
        now: u64,
        timestamp: u64,
        position: Option<ScrollPosition>,
        action_sender: &mpsc::Sender<ActionEvent>,
    ) {
        if self.scroll_acc.is_empty() {
            return;
        }
        let flushed = self.scroll_acc.try_flush(now);
        if !self.scroll_acc.is_empty() {
            return;
        }
        let sequence_id = self.scroll_sequence_id.take();
        let (context_id, window_rect) = std::mem::take(&mut self.scroll_window);
        self.scroll_point = None;
        // Every wheel event sets the keys held; the default is never reached.
        let modifiers = self.scroll_modifiers.take().unwrap_or(Modifiers {
            ctrl: false,
            shift: false,
            alt: false,
            meta: false,
            alt_graph: false,
        });
        if let Some(result) = flushed {
            let (element, scroll_top, scroll_left) = match position {
                Some(read) => (
                    Some(read.element),
                    read.vertical_percent,
                    read.horizontal_percent,
                ),
                None => (None, 0.0, 0.0),
            };
            let _ = action_sender.send(ActionEvent {
                timestamp,
                context_id,
                capture_mode: CaptureMode::Accessibility,
                frame_src: None,
                window_rect,
                preferred_languages: preferred_languages(),
                sequence_id,
                payload: ActionPayload::Scroll {
                    element,
                    scroll_top,
                    scroll_left,
                    delta_y: result.total_delta_y,
                    delta_x: result.total_delta_x,
                    modifiers,
                },
            });
        }
    }
}

// ---------------------------------------------------------------------------
// WorkerPool
// ---------------------------------------------------------------------------

/// Type alias for the boxed spawn closure stored by the pool.
///
/// The closure receives `(worker_index, receiver, queue_len, action_sender,
/// pending)` and returns a `JoinHandle<()>` for the spawned worker thread.
/// `pending` is the worker's shared flushable-buffer handle.
type SpawnWorkerFn = Box<
    dyn Fn(
            usize,
            mpsc::Receiver<WorkerMessage>,
            Arc<AtomicU64>,
            mpsc::Sender<ActionEvent>,
            SharedPendingBuffers,
        ) -> JoinHandle<()>
        + Send,
>;

/// The value of the pool's typing-worker slot while no worker holds the role.
const NO_TYPING_WORKER: usize = usize::MAX;

/// Platform-agnostic worker pool for dispatching raw events to accessibility
/// worker threads.
///
/// The pool manages a fixed set of workers, assigns monotonic sequence numbers
/// to events, and routes events using shortest-queue dispatch with one typing
/// worker for keyboard and value-change events, sticky routing for selection
/// events, and paired routing for drag events and double-clicks.
///
/// When a worker panics, the pool detects the failure on the next dispatch
/// attempt, immediately respawns a replacement worker at the same index, and
/// retries the event. Surviving workers continue processing events while the
/// replacement is being spawned, so no events are lost.
pub struct WorkerPool {
    workers: Vec<WorkerHandle>,
    /// Live per-index pending-buffer handles, mirrored from `workers` so the
    /// platform layer can run the barrier's fallback drain without the pool
    /// (see [`PendingDirectory`]). Updated in-place on every respawn.
    pending_directory: PendingDirectory,
    sequence_counter: Arc<AtomicU64>,
    /// What each key-down was named, shared by the workers
    /// ([`PendingBuffers::named_presses`]).
    named_presses: Arc<NamedPresses>,
    /// The fields that took a paste or a drop, shared by the workers
    /// ([`PendingBuffers::marked_fields`]).
    marked_fields: Arc<MarkedFields>,
    /// The elements described at their focus change, shared by the workers
    /// ([`PendingBuffers::focus_looks`]).
    focus_looks: Arc<FocusLooks>,
    /// The typing worker: the one worker every keyboard and value-change event
    /// reaches, so its queue processes a value change after the keystrokes
    /// that caused it and the typing state it judges them with (buffered keys,
    /// the pending type, the last values) is whole. Chosen by shortest queue
    /// at the first such event, kept across a respawn of its index, and given
    /// up when a flush barrier finds it unresponsive ([`flush_all`](Self::flush_all)),
    /// so typing does not queue behind a wedged accessibility call for the
    /// rest of the capture. `NO_TYPING_WORKER` while none is chosen.
    typing_worker: AtomicUsize,
    /// Whether the typing role was given out before: a worker that gets it
    /// after another is told that it did not get every key
    /// ([`WorkerMessage::AccentsNotKnown`]).
    typing_worker_chosen_before: bool,
    /// A wheel event was dispatched since the last press: the scroll it is
    /// in can still be settling, and the next press ends it.
    scroll_dispatched: bool,
    /// The workers that did not answer the most recent flush barrier, one bit
    /// per index. The typing role is not given to one of them while another
    /// worker is available; a respawn clears its index's bit.
    missed_last_barrier: AtomicU64,
    /// Sticky routing: maps `window_handle` → `worker_index` for selection
    /// events, so each window's selections reach one worker, in order.
    window_affinity: HashMap<i64, usize>,
    /// Tracks the worker index that received the most recent `DragStart`,
    /// so the corresponding `Drop` event is routed to the same worker.
    last_drag_worker: Option<usize>,
    /// The worker index that received the most recent `Click`, so a click
    /// that completes a double-click reaches the worker that processed the
    /// click before it (the file-dialog proxy reads the pair there, DCP-6).
    /// Kept across a respawn of its index: a click retried on the fresh
    /// worker is the one its pair must follow.
    last_click_worker: Option<usize>,
    /// Retained spawn closure for respawning dead workers.
    spawn_worker: SpawnWorkerFn,
    /// Retained action sender for respawning dead workers.
    action_sender: mpsc::Sender<ActionEvent>,
}

impl WorkerPool {
    /// Create a new pool with `count` workers.
    ///
    /// `action_sender` is the channel that workers use to send completed
    /// `ActionEvent`s back to the event bridge.
    ///
    /// `spawn_worker` is called for each worker index (0..count) and must
    /// return a `JoinHandle<()>`. It receives the worker index, the
    /// `mpsc::Receiver<WorkerMessage>` for that worker's queue, an
    /// `Arc<AtomicU64>` queue-length counter, a clone of `action_sender`, and
    /// the worker's shared [`SharedPendingBuffers`] handle.
    pub fn new<F>(count: usize, action_sender: mpsc::Sender<ActionEvent>, spawn_worker: F) -> Self
    where
        F: Fn(
                usize,
                mpsc::Receiver<WorkerMessage>,
                Arc<AtomicU64>,
                mpsc::Sender<ActionEvent>,
                SharedPendingBuffers,
            ) -> JoinHandle<()>
            + Send
            + 'static,
    {
        Self::with_marked_fields(count, action_sender, Arc::default(), spawn_worker)
    }

    /// [`new`](Self::new), with `marked_fields` as the record of the fields
    /// that took a paste or a drop: the platform keeps one across its
    /// captures, so a pause (a stop and a start) lifts no mark (DCP-9).
    pub(crate) fn with_marked_fields<F>(
        count: usize,
        action_sender: mpsc::Sender<ActionEvent>,
        marked_fields: Arc<MarkedFields>,
        spawn_worker: F,
    ) -> Self
    where
        F: Fn(
                usize,
                mpsc::Receiver<WorkerMessage>,
                Arc<AtomicU64>,
                mpsc::Sender<ActionEvent>,
                SharedPendingBuffers,
            ) -> JoinHandle<()>
            + Send
            + 'static,
    {
        let mut workers = Vec::with_capacity(count);
        let named_presses = Arc::new(NamedPresses::new());
        let focus_looks = Arc::new(FocusLooks::default());

        for index in 0..count {
            let (tx, rx) = mpsc::channel();
            let queue_len = Arc::new(AtomicU64::new(0));
            let pending: SharedPendingBuffers = Arc::new(Mutex::new(PendingBuffers {
                named_presses: Arc::clone(&named_presses),
                marked_fields: Arc::clone(&marked_fields),
                focus_looks: Arc::clone(&focus_looks),
                ..PendingBuffers::new()
            }));
            let handle = spawn_worker(
                index,
                rx,
                Arc::clone(&queue_len),
                action_sender.clone(),
                Arc::clone(&pending),
            );
            workers.push(WorkerHandle {
                sender: tx,
                queue_len,
                thread: Some(handle),
                pending,
            });
        }

        let pending_directory: PendingDirectory = Arc::new(Mutex::new(
            workers.iter().map(|w| Arc::clone(&w.pending)).collect(),
        ));

        Self {
            workers,
            pending_directory,
            sequence_counter: Arc::new(AtomicU64::new(0)),
            named_presses,
            marked_fields,
            focus_looks,
            typing_worker: AtomicUsize::new(NO_TYPING_WORKER),
            typing_worker_chosen_before: false,
            scroll_dispatched: false,
            missed_last_barrier: AtomicU64::new(0),
            window_affinity: HashMap::new(),
            last_drag_worker: None,
            last_click_worker: None,
            spawn_worker: Box::new(spawn_worker),
            action_sender,
        }
    }

    /// Shared handle to the pool's [`PendingDirectory`] — the platform layer
    /// retains a clone at capture start so the commit flush barrier's fallback
    /// drain can reach every worker's held buffers directly.
    pub fn pending_directory(&self) -> &PendingDirectory {
        &self.pending_directory
    }

    /// Get the current max sequence number assigned so far.
    /// Returns 0 if no events have been dispatched.
    ///
    /// The Input_Thread assigns ids directly on the shared counter returned by
    /// [`sequence_counter`](Self::sequence_counter); this is the read side.
    pub fn max_sequence_id(&self) -> u64 {
        self.sequence_counter.load(Ordering::SeqCst)
    }

    /// Return a shared reference to the sequence counter `Arc`.
    /// Used by the Input_Thread to assign sequence numbers directly.
    pub fn sequence_counter(&self) -> &Arc<AtomicU64> {
        &self.sequence_counter
    }

    /// Dispatch a `RawEvent` to the appropriate worker.
    ///
    /// Routing rules:
    /// - `Keyboard`, `ValueChange`, `Scroll` → the typing worker (one worker
    ///   for all of them, whatever the window).
    /// - `Selection` made by a key → the typing worker; any other →
    ///   sticky routing (same `window_handle` → same worker).
    /// - `DragStart`   → shortest-queue worker (index stored for the paired `Drop`).
    /// - `Drop`        → same worker as the most recent `DragStart`.
    /// - `Click`       → shortest-queue worker, or, for a click that completes
    ///   a double-click, the same worker as the click before it.
    /// - All others    → shortest-queue worker.
    ///
    /// If the selected worker has disconnected (panicked), it is marked dead
    /// and removed from future dispatch rotation. The event is retried on the
    /// next available worker. Sticky affinity entries pointing to the dead
    /// worker are cleared so subsequent events are re-routed; the typing
    /// worker stays the respawned index.
    pub fn dispatch(&mut self, event: RawEvent) {
        if ends_typing(&event) {
            self.tell_typing_worker(if is_pointer_press(&event) {
                WorkerMessage::PointerPressed
            } else {
                WorkerMessage::EndTyping
            });
        }
        if matches!(event.event_type, RawEventType::Scroll) {
            self.scroll_dispatched = true;
        }
        if self.scroll_dispatched && ends_scroll(&event) {
            self.tell_typing_worker(WorkerMessage::EndScroll(event.timestamp));
            self.scroll_dispatched = false;
        }
        if matches!(event.event_type, RawEventType::Drop { .. }) {
            // Chosen now where none holds the role: the keys after the drop
            // go to that worker and are judged against the mark.
            let index = self.typing_worker_index();
            if let Some(worker) = self.workers.get(index) {
                let _ = worker
                    .sender
                    .send(WorkerMessage::MarkDropTarget(Box::new(event.clone())));
            }
        }
        let comes_to_front = matches!(event.event_type, RawEventType::Foreground);
        let worker_index = self.select_worker(&event);
        if matches!(event.event_type, RawEventType::Keyboard) {
            // Before it is sent: its name is awaited from here on.
            self.named_presses.expect(event.sequence_id);
        }
        self.send_to_worker(worker_index, event);
        if comes_to_front {
            self.look_at_focus();
        }
    }

    /// Ask the typing worker to look at the control that holds the keyboard
    /// focus ([`WorkerMessage::LookAtFocus`]): at the start of a capture, and
    /// whenever a window comes to the front. Choosing the typing worker here
    /// is what makes the look reach the worker the keys will go to.
    pub fn look_at_focus(&mut self) {
        let index = self.typing_worker_index();
        if let Some(worker) = self.workers.get(index) {
            let _ = worker.sender.send(WorkerMessage::LookAtFocus);
        }
    }

    /// A program reported a focus change in a recorded window in front
    /// ([`WorkerMessage::DescribeFocus`]): `epoch` is the focus epoch right
    /// behind the report. The description goes to the worker with the
    /// shortest queue among those that do not hold the typing role, so no
    /// key waits behind it, and is noted as on its way first, so a key the
    /// typing worker reaches before it is made waits for it
    /// ([`FocusLooks`]). A pool of one worker, and a platform that counts no
    /// focus changes (`epoch` `0`), describe nothing: the one worker's keys
    /// would wait behind the description.
    pub fn describe_focus(&mut self, window: i64, object: i64, child: i64, epoch: u64) {
        if epoch == 0 {
            return;
        }
        let typing = self.typing_worker.load(Ordering::SeqCst);
        let Some((_, worker)) = self
            .workers
            .iter()
            .enumerate()
            .filter(|(index, _)| *index != typing)
            .min_by_key(|(index, w)| (w.queue_len.load(Ordering::SeqCst), *index))
            .filter(|_| self.workers.len() > 1)
        else {
            return;
        };
        self.focus_looks.expect(epoch);
        // Counted like an event, so the next description and the next
        // click go to the shorter queue.
        worker.queue_len.fetch_add(1, Ordering::SeqCst);
        if worker
            .sender
            .send(WorkerMessage::DescribeFocus {
                window,
                object,
                child,
                epoch,
            })
            .is_err()
        {
            // The worker is gone (it is respawned at its next event): no
            // description comes, and no key waits for one.
            worker.queue_len.fetch_sub(1, Ordering::SeqCst);
            self.focus_looks.answer(epoch, 0, None);
        }
    }

    /// The typing worker, chosen by shortest queue among the workers that
    /// answered the last flush barrier when none holds the role.
    fn typing_worker_index(&mut self) -> usize {
        let current = self.typing_worker.load(Ordering::SeqCst);
        if current != NO_TYPING_WORKER {
            return current;
        }
        let idx = self.responsive_shortest_queue_worker();
        self.typing_worker.store(idx, Ordering::SeqCst);
        // A worker that takes the role over did not get the keys before it:
        // which accent waits is not known to it.
        if self.typing_worker_chosen_before {
            if let Some(worker) = self.workers.get(idx) {
                let _ = worker.sender.send(WorkerMessage::AccentsNotKnown);
            }
        }
        self.typing_worker_chosen_before = true;
        idx
    }

    /// The typing in a field has ended with no event to dispatch: a window
    /// the recording keeps nothing of (the recorder's own window, or one
    /// outside the application recorded) came to the front. The `type` held
    /// is written then, as it is when a recorded window comes to the front
    /// (docent#768).
    pub fn end_typing(&mut self) {
        self.tell_typing_worker(WorkerMessage::EndTyping);
    }

    /// A key went down that is no part of the recording
    /// ([`WorkerMessage::UnrecordedKey`]). It goes to the typing worker, one
    /// chosen now where none holds the role, so it is taken in the order
    /// pressed among the keys recorded.
    pub fn unrecorded_key(&mut self, layout: i64, thread: u32, key_code: u32, held: u8) {
        let index = self.typing_worker_index();
        if let Some(worker) = self.workers.get(index) {
            let _ = worker.sender.send(WorkerMessage::UnrecordedKey {
                layout,
                thread,
                key_code,
                held,
            });
        }
    }

    /// Send the typing worker a message that is no event, such as that the
    /// typing in a field has ended. With no typing worker yet there is no
    /// pending `type` and no field typed into; a worker whose channel is
    /// gone has its buffers drained when it is respawned.
    fn tell_typing_worker(&mut self, message: WorkerMessage) {
        let index = self.typing_worker.load(Ordering::SeqCst);
        if let Some(worker) = self.workers.get(index) {
            let _ = worker.sender.send(message);
        }
    }

    /// Select the target worker index for an event based on routing rules.
    fn select_worker(&mut self, event: &RawEvent) -> usize {
        match &event.event_type {
            // Typing: every keystroke and every value change goes to one
            // worker. Its FIFO queue then processes a value change after the
            // keystrokes that caused it, so the value change supersedes all of
            // them — spread over several workers, each would hold keystrokes
            // the value change's worker never sees.
            RawEventType::Keyboard | RawEventType::ValueChange => self.typing_worker_index(),
            // Scroll: every wheel event goes to the typing worker too, so one
            // worker holds the scroll still settling, and a press ends it
            // there ([`WorkerMessage::EndScroll`]) after every wheel event
            // dispatched before the press.
            RawEventType::Scroll => self.typing_worker_index(),
            // Sticky routing: consecutive selections in the same window go to
            // the same worker, which processes them in order.
            // A selection a key made goes where the key and its value change
            // went: the field's value change for that key is the select's.
            RawEventType::Selection if selection_key_number(event) != 0 => {
                self.typing_worker_index()
            }
            RawEventType::Selection => {
                let handle = event.window_handle;
                if let Some(&idx) = self.window_affinity.get(&handle) {
                    return idx;
                }
                let idx = self.shortest_queue_worker();
                self.window_affinity.insert(handle, idx);
                idx
            }
            RawEventType::DragStart { .. } => {
                let idx = self.shortest_queue_worker();
                self.last_drag_worker = Some(idx);
                idx
            }
            // A drop whose drag began outside the scope has no drag start
            // to follow.
            RawEventType::Drop {
                source_coords: None,
            } => self.shortest_queue_worker(),
            RawEventType::Drop { .. } => self
                .last_drag_worker
                .unwrap_or_else(|| self.shortest_queue_worker()),
            // Double-click pairing: the second click of a double-click reaches
            // the worker that processed the first, whose FIFO queue then
            // handles the pair in order.
            RawEventType::Click => {
                let idx = match self.last_click_worker {
                    Some(idx) if completes_double_click(event) => idx,
                    _ => self.shortest_queue_worker(),
                };
                self.last_click_worker = Some(idx);
                idx
            }
            _ => self.shortest_queue_worker(),
        }
    }

    /// Attempt to send an event to the given worker. If the worker is dead,
    /// respawn it in-place and retry the send on the fresh worker. Falls back
    /// to other live workers only if the respawned worker also fails
    /// immediately (which shouldn't happen in practice).
    fn send_to_worker(&mut self, first_choice: usize, event: RawEvent) {
        let worker_count = self.workers.len();
        let mut current_event = event;
        // Track indices where send failed AND respawn was attempted, to avoid
        // infinite loops if respawned workers also fail immediately.
        let mut respawned = std::collections::HashSet::new();
        let mut target = first_choice;

        loop {
            if respawned.len() >= worker_count {
                // Every slot has been respawned and still fails.
                eprintln!(
                    "[WorkerPool] Error: all workers unresponsive after respawn, \
                     dropping event (seq={})",
                    current_event.sequence_id
                );
                return;
            }

            if let Some(worker) = self.workers.get(target) {
                worker.queue_len.fetch_add(1, Ordering::SeqCst);
                match worker
                    .sender
                    .send(WorkerMessage::Event(Box::new(current_event)))
                {
                    Ok(()) => return, // Successfully dispatched.
                    Err(mpsc::SendError(WorkerMessage::Event(returned_event))) => {
                        // Worker is dead. Undo the queue_len bump.
                        worker.queue_len.fetch_sub(1, Ordering::SeqCst);
                        current_event = *returned_event;

                        if respawned.contains(&target) {
                            // Already respawned this index and it failed again.
                            // Try a different worker.
                            match self.pick_worker_excluding(&respawned) {
                                Some(idx) => {
                                    target = idx;
                                    continue;
                                }
                                None => {
                                    eprintln!(
                                        "[WorkerPool] Error: no live workers remaining, \
                                         dropping event (seq={})",
                                        current_event.sequence_id
                                    );
                                    return;
                                }
                            }
                        }

                        // Respawn the dead worker and retry on it.
                        self.respawn_worker(target);
                        respawned.insert(target);
                        // Loop back to retry send on the freshly respawned worker.
                    }
                    Err(_) => {
                        // Shutdown message bounced back — shouldn't happen here.
                        self.respawn_worker(target);
                        return;
                    }
                }
            } else {
                return;
            }
        }
    }

    /// Pick the worker with the shortest queue, excluding a set of indices.
    /// Returns `None` if all workers are excluded.
    fn pick_worker_excluding(&self, exclude: &std::collections::HashSet<usize>) -> Option<usize> {
        self.workers
            .iter()
            .enumerate()
            .filter(|(idx, _)| !exclude.contains(idx))
            .min_by_key(|(idx, w)| (w.queue_len.load(Ordering::SeqCst), *idx))
            .map(|(idx, _)| idx)
    }

    /// Respawn a dead worker at the given index.
    ///
    /// Joins the old thread (if any), **drains the dead worker's held buffers
    /// into the action stream** (completed actions are sacred — a worker dying
    /// with a buffered scroll/type/key sequence must not take it down with the
    /// respawn), creates a fresh channel and queue counter, calls the stored
    /// spawn closure, and swaps the new handle into the workers vec (updating
    /// the [`PendingDirectory`] slot in the same step). The respawned worker
    /// participates in dispatch immediately.
    fn respawn_worker(&mut self, index: usize) {
        // Join the old thread to clean up resources.
        if let Some(worker) = self.workers.get_mut(index) {
            if let Some(handle) = worker.thread.take() {
                let _ = handle.join(); // Ignore panic payload.
            }
        }

        // Drain the dead worker's held buffers before its handle is replaced —
        // the completed actions it buffered would otherwise be dropped with the
        // old `PendingBuffers`. Idempotent like every drain: if the worker
        // flushed before dying, this finds the buffers empty.
        if let Some(worker) = self.workers.get(index) {
            lock_buffers(&worker.pending).drain_into(&self.action_sender);
        }

        // Create fresh channel and queue counter.
        let (tx, rx) = mpsc::channel();
        let queue_len = Arc::new(AtomicU64::new(0));
        let pending: SharedPendingBuffers = Arc::new(Mutex::new(PendingBuffers {
            named_presses: Arc::clone(&self.named_presses),
            marked_fields: Arc::clone(&self.marked_fields),
            focus_looks: Arc::clone(&self.focus_looks),
            ..PendingBuffers::new()
        }));
        let thread = (self.spawn_worker)(
            index,
            rx,
            Arc::clone(&queue_len),
            self.action_sender.clone(),
            Arc::clone(&pending),
        );

        eprintln!("[WorkerPool] Respawned worker {index}");

        // Keep the drain directory pointing at the LIVE buffers: a fallback
        // drain against the old handle would empty a dropped buffer and miss
        // the replacement's.
        match self.pending_directory.lock() {
            Ok(mut dir) => {
                if let Some(slot) = dir.get_mut(index) {
                    *slot = Arc::clone(&pending);
                }
            }
            Err(poisoned) => {
                if let Some(slot) = poisoned.into_inner().get_mut(index) {
                    *slot = Arc::clone(&pending);
                }
            }
        }

        self.workers[index] = WorkerHandle {
            sender: tx,
            queue_len,
            thread: Some(thread),
            pending,
        };

        // Clear sticky affinity entries that pointed to the dead worker.
        self.window_affinity.retain(|_, &mut v| v != index);

        // A replacement of the typing worker did not get the keys the worker
        // before it got: which accent waits is not known to it.
        if self.typing_worker.load(Ordering::SeqCst) == index {
            let _ = self.workers[index]
                .sender
                .send(WorkerMessage::AccentsNotKnown);
        }

        // The typing worker keeps its index: the replacement is installed at
        // that index, so keyboard and value-change events stay together. The
        // replacement has missed no barrier.
        if index < 64 {
            self.missed_last_barrier
                .fetch_and(!(1 << index), Ordering::SeqCst);
        }

        // Clear drag worker if it was the dead one.
        if self.last_drag_worker == Some(index) {
            self.last_drag_worker = None;
        }
    }

    /// Signal all workers to shut down and wait (bounded) for their threads.
    ///
    /// Sends `WorkerMessage::Shutdown` to each worker, then waits up to
    /// `WORKER_SHUTDOWN_TIMEOUT` for **all** threads to finish. Any worker
    /// that hasn't exited by the deadline is detached (its `JoinHandle` is
    /// dropped) rather than joined.
    ///
    /// The bound matters: a worker can be parked inside a platform
    /// accessibility call (UIA `ElementFromPoint`, AT-SPI2 query, …) that does
    /// not return promptly when the target window is unresponsive. An
    /// unbounded `join()` there would hang `shutdown()` — and therefore
    /// `stop()` — indefinitely, which is exactly how a single wedged worker can
    /// stall an entire serial test run until the CI job timeout. Detaching the
    /// straggler lets shutdown always return; the leaked thread is reclaimed at
    /// process exit.
    pub fn shutdown(&mut self) {
        self.shutdown_with_timeout(WORKER_SHUTDOWN_TIMEOUT);
    }

    /// [`shutdown`](Self::shutdown) with an explicit timeout (for testing).
    fn shutdown_with_timeout(&mut self, timeout: Duration) {
        // Send shutdown signal to all workers.
        for (i, worker) in self.workers.iter().enumerate() {
            if worker.sender.send(WorkerMessage::Shutdown).is_err() {
                eprintln!("[WorkerPool] Warning: worker {i} already disconnected during shutdown");
            }
        }

        // Clone the sender so we can emit rescued buffers while iterating
        // `self.workers` mutably below.
        let action_sender = self.action_sender.clone();

        // Wait (bounded) for every worker thread to finish. We poll
        // `is_finished()` so a single stuck worker can't block the others'
        // cleanup, and so the total wait is capped at `timeout`.
        let deadline = Instant::now() + timeout;
        for (i, worker) in self.workers.iter_mut().enumerate() {
            let Some(handle) = worker.thread.take() else {
                continue;
            };

            // Spin-wait for this handle to finish, up to the shared deadline.
            while !handle.is_finished() {
                if Instant::now() >= deadline {
                    break;
                }
                thread::sleep(SHUTDOWN_POLL_INTERVAL);
            }

            if handle.is_finished() {
                if let Err(e) = handle.join() {
                    eprintln!("[WorkerPool] Warning: worker {i} panicked: {e:?}");
                }
                // A worker that exited through its own Shutdown arm drained on
                // the way out — but a worker that DIED (panic outside the
                // per-event guard, failed init) never did, and its held
                // completed actions are as sacred as a wedged worker's. Drain
                // here too; like every drain this is idempotent, so the normal
                // exit path just finds the buffers empty.
                match worker.pending.lock() {
                    Ok(mut buffers) => buffers.drain_into(&action_sender),
                    Err(poisoned) => poisoned.into_inner().drain_into(&action_sender),
                }
            } else {
                // Worker is wedged (likely in a blocking platform call).
                // Detach it: dropping the handle leaks the thread, which is
                // reclaimed at process exit. Shutdown must not hang on it.
                //
                // Before detaching, rescue the worker's buffered actions: it
                // never reached its own flush path, but those completed actions
                // are sacred and must not be lost. The worker only ever locks
                // `pending` around in-memory mutations (never across a platform
                // call), so a wedged worker holds no lock here and we can
                // always acquire it. `drain_into` empties the buffers, so if
                // the worker *does* later wake and flush, it finds them empty —
                // no double emit.
                eprintln!(
                    "[WorkerPool] Warning: worker {i} did not exit within {timeout:?}; \
                     detaching (rescuing buffered actions)"
                );
                match worker.pending.lock() {
                    Ok(mut buffers) => buffers.drain_into(&action_sender),
                    Err(poisoned) => {
                        // A panicked worker poisoned the lock. The buffers are
                        // still structurally valid; rescue them anyway.
                        poisoned.into_inner().drain_into(&action_sender);
                    }
                }
            }
        }
    }

    /// Flush every live worker's completed-but-held buffers mid-capture — the
    /// step-commit flush barrier (docent#298) — and wait, bounded by `timeout`,
    /// for all to acknowledge; then emit a [`ActionPayload::BarrierComplete`]
    /// sentinel carrying `barrier_id` as the **last** action on the stream so the
    /// frontend can confirm delivery of every drained action before it collects
    /// the step. Unlike [`shutdown`](Self::shutdown) the workers keep running and
    /// no thread is ever detached — this is a non-terminating drain.
    ///
    /// A worker that does not acknowledge within `timeout` — genuinely wedged in
    /// an unresponsive accessibility call, or already dead — has its shared
    /// buffers rescued in place here (locked and drained, poison-tolerant), so no
    /// completed action is lost. `drain_into` is idempotent, so if the worker
    /// later wakes and processes its own `Flush` marker it finds the buffers
    /// empty. Returns the indices of the workers that had to be rescued — the
    /// "unresolved workers" report. Sequence ids are deliberately **not** tracked:
    /// a coalesced type action carries only its last id and a scroll carries none,
    /// so per-id accounting could be neither complete nor correct.
    pub fn flush_all(&self, barrier_id: u64, timeout: Duration) -> Vec<usize> {
        let (ack_tx, ack_rx) = mpsc::channel::<usize>();

        // Fan the flush marker to every worker. A send that fails means the
        // worker thread is gone (panicked, dropped its receiver): rescue its
        // buffers directly rather than waiting for an ack that will never come.
        let mut expected: std::collections::HashSet<usize> = std::collections::HashSet::new();
        let mut rescue: std::collections::HashSet<usize> = std::collections::HashSet::new();
        for (i, worker) in self.workers.iter().enumerate() {
            match worker.sender.send(WorkerMessage::Flush(ack_tx.clone())) {
                Ok(()) => {
                    expected.insert(i);
                }
                Err(_) => {
                    rescue.insert(i);
                }
            }
        }
        // Drop our own handle so a still-buffered clone in a wedged worker's queue
        // is the only thing left holding the channel open; we bound the wait
        // explicitly below regardless of disconnection.
        drop(ack_tx);

        // Bounded wait for acknowledgements against a single shared deadline (not
        // per-worker), so total commit latency cannot exceed `timeout`.
        let deadline = Instant::now() + timeout;
        let mut acked: std::collections::HashSet<usize> = std::collections::HashSet::new();
        while acked.len() < expected.len() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            match ack_rx.recv_timeout(remaining) {
                Ok(idx) => {
                    acked.insert(idx);
                }
                Err(_) => break,
            }
        }

        // Rescue any worker that did not acknowledge in time (wedged) as well as
        // any already-dead worker. The worker never holds `pending` across a
        // platform accessibility call (see PendingBuffers locking discipline), so
        // a wedged worker holds no lock here and this always succeeds.
        for &i in expected.difference(&acked) {
            rescue.insert(i);
        }
        for &i in &rescue {
            if let Some(worker) = self.workers.get(i) {
                match worker.pending.lock() {
                    Ok(mut buffers) => buffers.drain_into(&self.action_sender),
                    Err(poisoned) => poisoned.into_inner().drain_into(&self.action_sender),
                }
            }
        }

        // Emit the completion sentinel LAST. Each acknowledging worker sent its
        // drained actions before it acked (drain_into runs before ack.send in the
        // Flush arm), we waited for every ack, and the in-place rescues above ran
        // before this send — so on the single MPSC action channel this sentinel is
        // enqueued after every action belonging to the step.
        emit_barrier_sentinel(&self.action_sender, barrier_id);

        // A typing worker that did not answer gives the role up: the next
        // keyboard or value-change event chooses again, among the workers that
        // did answer. What the unanswered worker still has queued stays on it.
        let missed = rescue
            .iter()
            .filter(|i| **i < 64)
            .fold(0u64, |mask, i| mask | (1 << i));
        self.missed_last_barrier.store(missed, Ordering::SeqCst);
        let typing = self.typing_worker.load(Ordering::SeqCst);
        if rescue.contains(&typing) {
            self.typing_worker.store(NO_TYPING_WORKER, Ordering::SeqCst);
        }

        let mut rescued: Vec<usize> = rescue.into_iter().collect();
        rescued.sort_unstable();
        rescued
    }

    /// The shortest-queue worker among those that answered the most recent
    /// flush barrier, or among all workers when none did.
    fn responsive_shortest_queue_worker(&self) -> usize {
        let missed = self.missed_last_barrier.load(Ordering::SeqCst);
        let unresponsive: std::collections::HashSet<usize> = (0..self.workers.len())
            .filter(|i| *i < 64 && missed & (1 << i) != 0)
            .collect();
        self.pick_worker_excluding(&unresponsive)
            .unwrap_or_else(|| self.shortest_queue_worker())
    }

    /// Find the worker with the shortest queue.
    /// Ties are broken by lowest index.
    fn shortest_queue_worker(&self) -> usize {
        self.workers
            .iter()
            .enumerate()
            .min_by_key(|(idx, w)| (w.queue_len.load(Ordering::SeqCst), *idx))
            .map(|(idx, _)| idx)
            .unwrap_or(0)
    }
}

// ---------------------------------------------------------------------------
// AccessibilityBackend trait
// ---------------------------------------------------------------------------

/// Trait that platform-specific code implements for worker initialization
/// and accessibility queries.
///
/// A scroll container and where it stands, as the platform reads it from
/// outside (desktop capture DCP-13; docent#228).
#[derive(Debug, Clone, PartialEq)]
pub struct ScrollPosition {
    /// The nearest container that scrolls at the scroll's last wheel point.
    pub element: ElementDescription,
    /// Its vertical position in percent of its scroll range (0 to 100), or
    /// `-1.0` where it does not scroll vertically.
    pub vertical_percent: f64,
    /// Its horizontal position in percent of its scroll range (0 to 100), or
    /// `-1.0` where it does not scroll horizontally.
    pub horizontal_percent: f64,
}

/// Each platform (Windows, macOS, Linux) provides a concrete type that
/// implements this trait. The platform-agnostic `worker_loop` calls these
/// methods to perform accessibility queries without knowing which platform
/// it is running on.
///
/// The `Send + 'static` bounds allow the backend to be moved into a worker
/// thread at spawn time.
pub trait AccessibilityBackend: Send + 'static {
    /// Initialize the accessibility API session for this worker thread.
    /// Called once when the worker thread starts.
    fn init(&mut self) -> Result<(), CaptureError>;

    /// Clean up the accessibility API session.
    /// Called when the worker thread shuts down.
    fn cleanup(&mut self);

    /// Query the element at the given screen coordinates.
    fn element_at_point(&self, x: i32, y: i32) -> Option<ElementDescription>;

    /// Query the currently focused element.
    fn focused_element(&self) -> Option<ElementDescription>;

    /// Whether the focused element is the desktop itself, the root of the
    /// accessibility tree (as it is while a menu is open): it names no
    /// control and takes no key. A platform that cannot tell answers `false`.
    fn focused_is_desktop(&self) -> bool {
        false
    }

    /// The current focus epoch: the Input_Thread's count of focus changes,
    /// in the two halves [`RawEvent::focus_epoch`] describes (not one plain
    /// number: compare for equality, or with `person_moved_focus_between`).
    /// An event carries the epoch of its dispatch; while the two are equal,
    /// no focus change has been seen since the event. A platform that does
    /// not count focus changes returns `0` always.
    fn focus_epoch(&self) -> u64 {
        0
    }

    /// The number of the latest key press the Input_Thread dispatched in
    /// `window`; each keystroke carries its own number
    /// ([`RawEvent::callback_params`], see [`KeyNumbers`]). While the two are
    /// equal, no later key of that window has been dispatched. A platform
    /// that numbers no keys returns `0` always, and its keystrokes carry `0`.
    fn keys_dispatched(&self, _window: i64) -> u64 {
        0
    }

    /// Watch the field a key was just recorded on for the value its own
    /// value-change event carries (desktop capture DCP-18), in place of the
    /// field watched before: the control with window handle `control`, or,
    /// where `control` is `0`, the element the last
    /// [`focused_element_marked`](Self::focused_element_marked) marked.
    /// `window` is the key's window, whose keys stamp each event. Returns at
    /// once with the watch's number; `0` where nothing is watched. A platform
    /// with no such event watches nothing.
    fn watch_value(&self, _control: i64, _window: i64) -> u64 {
        0
    }

    /// Watch no field: the typing ended. Returns at once.
    fn end_value_watch(&self) {}

    /// What watch `watch`, while it is the current watch, gives the key
    /// numbered `number`: a password answer, where an event of the watch
    /// answered a password field; otherwise the value of the newest event
    /// received while `number` was the latest key of the field's window. An
    /// event given is not given again, nor an event of a lower key; an event
    /// of the same key received after it is given at the next ask.
    fn carried_value(&self, _watch: u64, _number: u64) -> Option<CarriedValue> {
        None
    }

    /// Whether watch `watch`, while it is the current watch, is on a field an
    /// event of an earlier watch of the same field answered a password field
    /// for during this capture (DCP-11). An answer of the watch's own events
    /// is given with the field's value change instead ([`Self::carried_value`]).
    fn watch_field_marked_before(&self, _watch: u64) -> bool {
        false
    }

    /// Whether `window_handle`'s top-level window is the foreground window
    /// right now. The focused element belongs to the foreground window, so an
    /// event's window that is no longer in front (closed, or left for another
    /// window) is not where the focused element is.
    fn is_foreground_window(&self, _window_handle: i64) -> bool {
        true
    }

    /// Describe the focused element and mark it: the element
    /// [`focused_is_marked`](Self::focused_is_marked) compares against until
    /// the next call. The typing worker describes keystrokes and value
    /// changes through this. The description may be a first one, made of the
    /// element's own reads only: [`settle_marked`](Self::settle_marked) makes
    /// it whole once the worker has checked that the focus stood.
    fn focused_element_marked(&self) -> Option<ElementDescription> {
        self.focused_element()
    }

    /// The whole description of the element the last
    /// [`focused_element_marked`](Self::focused_element_marked) marked, made
    /// from `first`, the description that call gave: what a platform reads
    /// beside the element (the search of its window, the locator counts)
    /// takes long enough for the focus to move, so it is read after the
    /// worker's check of the focus, of the marked element, not of whatever
    /// holds the focus by then. `first` as it is where the platform made the
    /// description whole at once, or when the marked element cannot be read
    /// any more.
    fn settle_marked(&self, first: ElementDescription) -> ElementDescription {
        first
    }

    /// Run `describe` with the short wait of the typing worker, whose later
    /// keys wait behind each event it takes: a search of a window still
    /// running after that wait, or one whose last search is not known to
    /// have taken less, leaves the description made of the element's own
    /// reads, no name written but the window's title.
    fn bounded<R>(&self, describe: impl FnOnce() -> R) -> R {
        describe()
    }

    /// [`Self::bounded`], for the description of a focus change that keys
    /// take their element from: where it may not wait for its window's
    /// search, that search is handed to another thread, also in a window
    /// whose search is known to take long.
    fn bounded_for_focus<R>(&self, describe: impl FnOnce() -> R) -> R {
        self.bounded(describe)
    }

    /// Whether the element focused right now is the one last marked by
    /// [`focused_element_marked`](Self::focused_element_marked): the same
    /// element, not an equal description. A check of identity only, far
    /// cheaper than a description. `None` when the platform cannot tell.
    fn focused_is_marked(&self) -> Option<bool> {
        None
    }

    /// Whether the element the last
    /// [`focused_element_marked`](Self::focused_element_marked) marked is the
    /// element the call before it marked: the same element, not an equal
    /// description. `None` when the platform cannot tell, or when either call
    /// marked nothing.
    fn same_as_marked_before(&self) -> Option<bool> {
        None
    }

    /// The window handle of the control that holds the keyboard focus right
    /// now, `0` when there is none or the platform has no such handle. A cheap
    /// read of the window system's own state, no accessibility call.
    fn focused_control(&self) -> i64 {
        0
    }

    /// What the control with window handle `control` is right now (see
    /// [`ControlNature`]): the part of [`describe_control`](Self::describe_control)
    /// that can change while the control lives, without the description.
    fn control_nature(&self, _control: i64) -> ControlNature {
        ControlNature::Gone
    }

    /// Look at the control with window handle `control` (see [`ControlLook`]).
    fn describe_control(&self, _control: i64) -> ControlLook {
        ControlLook::Gone
    }

    /// The element a focus change a program reported names: the window the
    /// report came for, and its object and child ids. `None` where the
    /// accessibility interfaces give none for it.
    fn describe_focus_event(
        &self,
        _window: i64,
        _object: i64,
        _child: i64,
    ) -> Option<ElementDescription> {
        None
    }

    /// The value the control with window handle `control` holds right now;
    /// `None` when the control is gone or gives none.
    fn control_value(&self, _control: i64) -> Option<String> {
        None
    }

    /// Whether the control with window handle `control` answers, right now,
    /// that it is a password field; `false` when it is gone or gives no answer.
    /// Asked before its value is read, so a field a program made a password
    /// field after it was described is not read as a plain one.
    fn control_is_password(&self, _control: i64) -> bool {
        false
    }

    /// Whether the window of the control with window handle `control` carries
    /// the password style right now: window-manager state, read with no
    /// message to the program, so it is asked at every key pressed in a
    /// control described as no password field, outside an open menu. `false`
    /// when the control is gone or is no edit control.
    fn control_has_password_style(&self, _control: i64) -> bool {
        false
    }

    /// Whether the window `control` answers a message within
    /// [`PROMPT_ANSWER_MS`] (a program not hung). Asked before the look ahead
    /// of the keys ([`WorkerMessage::LookAtFocus`]), which no key waits on, so
    /// a program that answers late is not described then. A platform that
    /// cannot ask answers `true`.
    fn answers_promptly(&self, _control: i64) -> bool {
        true
    }

    /// The id of the process that owns `window_handle`; `0` where unknown.
    fn process_id_of(&self, _window_handle: i64) -> u32 {
        0
    }

    /// Whether the scope filters (DCP-5) keep the process `process_id`,
    /// judged as an event's process is, with `window` (`0`: none) as the
    /// window of the owned-window ground. A worker asks it of the process
    /// that provides an element it described where that is not the event's
    /// own, which the filters judged with the event (DCP-14). A platform
    /// with no scope filters keeps every process.
    fn scope_keeps_process(&self, _process_id: u32, _window: i64) -> bool {
        true
    }

    /// Get the window title for a window handle.
    fn window_title(&self, window_handle: i64) -> String;

    /// Get the process name for a window handle.
    fn process_name(&self, window_handle: i64) -> String;

    /// The name [`process_name`](Self::process_name) gives a window of the
    /// process `process_id`, read from the process itself, so it names the
    /// process after the window has closed; `None` where the platform cannot
    /// name a process by its id.
    fn process_name_of(&self, _process_id: u32) -> Option<String> {
        None
    }

    /// What keyboard layout `layout` (the value a keystroke carries in
    /// [`RawEvent::keyboard_layout`]) gives key `key_code` as pressed with
    /// `held`, as a keyboard event carries it
    /// ([`super::key_value::pressed_param`]). `0` where the layout cannot be
    /// asked (no layout, a platform with no such read, or not now).
    fn key_value(&self, _layout: i64, _key_code: u32, _held: super::key_value::Held) -> u32 {
        0
    }

    /// Whether keyboard layout `layout` (a layout handle, as
    /// [`super::held_keys::CtrlAltRead::layout`] holds it) makes the right
    /// Alt AltGr, as the layout's own file states it. `None` where that
    /// cannot be read (no layout, a platform with no such read, a file that
    /// is not in the form read).
    fn layout_alt_gr(&self, _layout: i64) -> Option<bool> {
        None
    }

    /// What keyboard layout `layout` lists for `accent` and `base` together:
    /// the one character a program enters for a key that gives `base`,
    /// pressed behind a dead key with that accent, or an accent that waits in
    /// its turn. `None` where the layout lists nothing for the two;
    /// [`NoList`](super::waiting_accents::NoList) where its list cannot be
    /// read (a platform with none, or a layout file that is not in the form
    /// read).
    fn composed(
        &self,
        _layout: i64,
        _accent: super::layout_file::Accent,
        _base: char,
    ) -> Result<Option<super::layout_file::Composed>, super::waiting_accents::NoList> {
        Err(super::waiting_accents::NoList)
    }

    /// Read a file dialog path from the given window: the dialog itself or
    /// any window inside it (a click names the control under the pointer).
    /// Returns `(dialog_type, file_path)`, `file_path` being the directory the
    /// dialog shows and its File name text joined with a backslash, or the
    /// text alone when it is a full path or the directory could not be read;
    /// `None` if the window is not in a file dialog or its File name box is
    /// empty or could not be read.
    fn read_file_dialog_path(&self, window_handle: i64) -> Option<(String, String)>;

    /// The file on disk that `shown_path` (a [`read_file_dialog_path`]
    /// path: the File name text as the dialog shows it, in the dialog's
    /// folder) names, decided by [`element_mapping::chosen_file_on_disk`]
    /// against the names the shell displays for the folder's files; `None`
    /// when the text names no file or several, or `shown_path` is not a full
    /// path. The worker asks it for an Open dialog only (DCP-13).
    ///
    /// [`read_file_dialog_path`]: Self::read_file_dialog_path
    /// [`element_mapping::chosen_file_on_disk`]: super::element_mapping::chosen_file_on_disk
    fn file_on_disk(&self, _shown_path: &str) -> Option<String> {
        None
    }

    /// Resolve a window handle to its top-level root window handle.
    ///
    /// Used to produce consistent `context_id` values — child controls
    /// within the same application window should share the same context_id.
    /// On Windows this calls `GetAncestor(hwnd, GA_ROOT)`.
    fn root_window_handle(&self, window_handle: i64) -> i64;

    /// The top-level window that holds the screen point `(x, y)` now; `0`
    /// where none could be read. On Windows `WindowFromPoint` and its
    /// `GetAncestor(GA_ROOT)`.
    fn root_window_at_point(&self, _x: i32, _y: i32) -> i64 {
        0
    }

    /// Get the window rectangle (position and size) for a window handle.
    ///
    /// Resolves to the root window via `GetAncestor(GA_ROOT)` and returns
    /// the bounding rectangle. Returns `None` if the call fails or the
    /// handle is invalid.
    fn window_rect(&self, window_handle: i64) -> Option<WindowRect>;

    /// Attempt to get the selected item's description and name from a
    /// container element (List, ComboBox, Tree, DataGrid) using the
    /// `IUIAutomationSelectionPattern`.
    ///
    /// Returns `Some((element_description, selected_item_name))` if a
    /// selection could be resolved, or `None` if the pattern is not
    /// supported or no item is selected.
    fn selected_item_name(&self, window_handle: i64) -> Option<(ElementDescription, String)>;

    /// The scroll container at the given screen coordinates and where it
    /// stands: the element there or its nearest ancestor that scrolls on at
    /// least one axis (one that scrolls on neither is passed over), with its
    /// vertical and horizontal position in percent of its scroll range,
    /// `-1.0` on an axis it does not scroll. `None` where no such container
    /// is found or the read fails. A platform that cannot read it returns
    /// `None`.
    fn scroll_position_at_point(&self, _x: i32, _y: i32) -> Option<ScrollPosition> {
        None
    }

    /// Search the window of a description made before its window could be
    /// searched (the click pre-capture's, described inside the input hook's
    /// budget) for editable regions, and map the description again with what
    /// was found: the names of the nodes that hold none are then written.
    /// `(x, y)` is the point the description was made at. The default, for a
    /// platform that runs no search, maps it as a search that did not
    /// complete: a name is withheld only where what the chain itself reports
    /// says so.
    fn settle_names(&self, element: ElementDescription, _x: i32, _y: i32) -> ElementDescription {
        super::element_mapping::settled(element, Default::default())
    }

    /// The control a selection event is about: the list, tree or data grid
    /// the event's object belongs to, or the combo box such a list is part
    /// of, read from the event's own window, and from the focus where that
    /// window names no such control. `None` where the object is none of these (a tab, for one), or
    /// could not be read; a platform that cannot tell answers `None` always.
    fn selection_control(&self, _raw: &RawEvent) -> Option<SelectionControl> {
        None
    }
}

/// The control a selection event is about, as the backend read it
/// ([`AccessibilityBackend::selection_control`]).
#[derive(Debug, Clone, PartialEq)]
pub struct SelectionControl {
    /// The control the choice is made in: the combo box where the list
    /// belongs to one, else the list, tree or data grid itself.
    pub element: ElementDescription,
    /// The name of the first item of the control's selection, where one is
    /// readable.
    pub item: Option<String>,
    /// The control's selection was read and holds no item: nothing is
    /// chosen in it.
    pub nothing_chosen: bool,
    /// The keyboard focus is on the control or inside it: the control the
    /// person acts in. A change in any other control is the program's.
    pub holds_focus: bool,
    /// The window handle of the combo box's own edit field, which shows the
    /// item chosen; `0` where the control has none.
    pub own_edit: i64,
}

/// What a selection event carries in its `callback_params`, set on the
/// Input_Thread:
///
/// | index | holds |
/// |-------|-------|
/// | 0 | the event's object id |
/// | 1 | the event's child id |
/// | 2 | the number of the key the selection followed ([`KeyNumbers`]); `0` when the last input was no key |
/// | 3 | the timestamp of the click the selection followed; `0` when it followed no click |
///
/// The key's number and the click's time are the input the choice was made
/// by: one input, one `select` per control.
pub const fn selection_params(
    id_object: i64,
    id_child: i64,
    key_number: u64,
    click: u64,
) -> [i64; 4] {
    [id_object, id_child, key_number as i64, click as i64]
}

/// The number of the key a selection followed; `0` when it followed none.
fn selection_key_number(raw: &RawEvent) -> u64 {
    raw.callback_params[2].max(0) as u64
}

/// The time of the click a selection followed; `0` when it followed none.
fn selection_click(raw: &RawEvent) -> u64 {
    raw.callback_params[3].max(0) as u64
}

/// What a control is at one moment, as far as the recording of its keys
/// depends on it. A field can become a password field and a window can come
/// to hold focusable elements without anything else about it changing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControlNature {
    /// It can hold the keyboard focus only itself; `password` is whether it
    /// is a password field.
    Own { password: bool },
    /// It holds other elements that can take the focus.
    Shared,
    /// It is gone, or could not be looked at.
    Gone,
}

/// What [`AccessibilityBackend::describe_control`] found behind a control's
/// window handle.
#[derive(Debug, Clone)]
pub enum ControlLook {
    /// The control can hold the keyboard focus only itself (an edit field with
    /// a window of its own): a key pressed while the handle held the focus
    /// went to this element.
    Own(Box<ElementDescription>),
    /// The window holds other elements that can take the focus (a browser's
    /// page, a canvas of controls): the handle does not say which of them a
    /// key went to.
    Shared,
    /// The window is gone, or could not be looked at.
    Gone,
}

// ---------------------------------------------------------------------------
// PendingTypeEvent
// ---------------------------------------------------------------------------

/// The `type` of the field being typed into, held until the typing in it
/// ends.
///
/// Each keystroke in a text field produces a `ValueChange` event. The worker
/// writes no `type` per keystroke: it holds one for the field, carries it
/// forward to each new value, and writes it when the typing ends (see
/// [`ends_typing`] and the key handler). A pause between two keys ends
/// nothing.
#[derive(Debug, Clone)]
pub struct PendingTypeEvent {
    /// The element being typed into.
    pub element: ElementDescription,
    /// The current (latest) value of the element.
    pub value: String,
    /// Whether the element is a password field.
    pub is_password: bool,
    /// Timestamp of the first value-change in this sequence.
    pub timestamp: u64,
    /// Resolved context_id for the event.
    pub context_id: Option<i64>,
    /// Resolved window_rect for the event.
    pub window_rect: Option<WindowRect>,
    /// Sequence_id from the most recent value-change RawEvent.
    pub sequence_id: u64,
}

use super::timing::{debounce_elapsed, KEY_TEXT_WAIT_MS, WORKER_RECV_TIMEOUT as RECV_TIMEOUT};

// ---------------------------------------------------------------------------
// Timestamp helper
// ---------------------------------------------------------------------------

/// Get the current Unix millisecond timestamp.
fn current_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Stamp the observed input→describe latency (docent#220) on a description
/// built at worker-dequeue time, relative to the raw event whose timestamp
/// the resulting action exports. Both clocks share the Unix-ms base
/// (`current_timestamp_ms` here and in the hook), so the difference is the
/// real gap between the input and the moment the description was captured.
fn stamp_described_after(element: &mut ElementDescription, raw_timestamp: u64) {
    element.described_after_ms = Some(current_timestamp_ms().saturating_sub(raw_timestamp));
}

/// Clear element-identity claims from a description emitted in coordinate
/// mode (docent#220): coordinate mode records where the user acted, not which
/// element the accessibility layer resolved there — the schema documents
/// locators (and the describe-latency fact) as absent in that mode.
fn strip_identity_claims(element: &mut ElementDescription) {
    element.locators = Vec::new();
    element.position_in_set = None;
    element.size_of_set = None;
    element.level = None;
    element.framework_id = None;
    element.language = None;
    element.described_after_ms = None;
}

/// Lock a worker's shared pending buffers, tolerating poisoning.
///
/// If a worker thread panicked while holding the lock, the buffers are still
/// structurally valid, so we recover the guard rather than propagate the
/// panic — losing buffered actions to a poisoned lock would defeat the point.
///
/// Callers MUST NOT hold this guard across a platform accessibility call (see
/// [`PendingBuffers`] locking discipline).
fn lock_buffers(pending: &SharedPendingBuffers) -> std::sync::MutexGuard<'_, PendingBuffers> {
    pending
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// ---------------------------------------------------------------------------
// Key name mapping (platform-agnostic)
// ---------------------------------------------------------------------------

/// `VK_PACKET`: the virtual-key code a keystroke injected as Unicode
/// (`SendInput` with `KEYEVENTF_UNICODE` — IME results, remote-desktop stacks,
/// software keyboards, automation) reaches the low-level hook with. Its scan
/// code carries the injected UTF-16 code unit, which the hook passes on in
/// `RawEvent::callback_params[0]` (docent#260).
pub(crate) const VK_PACKET: u32 = 0xE7;

/// The key value for a key whose identity is not known — the browser's own
/// value for that case, so the desktop names it the way the extension would.
const UNIDENTIFIED_KEY: &str = "Unidentified";

/// Name a keyboard event's key, by the W3C UI Events `key` values (the
/// session-format document states the rule under Key names):
///
/// - a `VK_PACKET` keystroke by the character its code unit carries, and
///   `Unidentified` for a unit that is no character on its own (a surrogate
///   half of a character outside the Basic Multilingual Plane, or a control
///   character);
/// - Shift, Control and Alt by the empty name, which a caller skips, by
///   whichever code they come: generic, left or right. A press of one is no
///   `key` (DCP-9, DCP-13), and a key pressed while one is held states it in
///   its own modifiers. An Alt's key-down marked as pressed alone
///   ([`KEY_PRESSED_ALONE`]) is the one such press with a name, `Alt`;
/// - the space bar `Space` where no layout was read;
/// - a key with a name of its own by that name
///   ([`super::key_value::named_key`]), the mode keys by the language of the
///   layout read at the press;
/// - every other key by what the layout gave the press
///   ([`RawEvent::key_value`]): the character, a space as `Space`, `Dead` for
///   a dead key, and `Unidentified` where the layout gave nothing or was not
///   read. No name is guessed from the key's code.
fn key_name(raw: &RawEvent) -> String {
    if alt_pressed_alone(raw) {
        return ALT_KEY.to_string();
    }
    key_name_of(
        raw.key_code,
        raw.callback_params[0],
        raw.key_value,
        super::key_value::primary_language(raw.keyboard_layout),
    )
}

/// Whether an input method was read as on at the key-down `raw`. A key
/// pressed then is written `Unidentified`, as a `key` action and in
/// `held_keys`: whether the input method took it cannot be read from outside
/// the program (desktop capture DCP-13).
fn input_method_read_on(raw: &RawEvent) -> bool {
    input_method_at(raw).input_method_open == Some(true)
}

/// The name written for a key whose own name is `name`, pressed with an
/// input method read as on or not (`input_method_on`).
fn key_name_as_written(input_method_on: bool, name: String) -> String {
    if input_method_on {
        UNIDENTIFIED_KEY.to_string()
    } else {
        name
    }
}

/// What a `key` action states of the input method at the key-down `raw`,
/// whose key is `name`. Where the action does not state `name`, it carries
/// for the frontend whether the key enters no character, which the name
/// would have said.
fn input_method_as_written(raw: &RawEvent, name: &str) -> super::InputMethodAtKey {
    let mut written = input_method_at(raw);
    written.key_enters_no_text = input_method_read_on(raw)
        && (NON_TEXT_KEY_NAMES.contains(&name) || is_function_key_name(name));
    written
}

/// The `key` value of the space bar, and of any key that gives a space.
const SPACE_KEY: &str = "Space";

/// [`key_name`] for a key by its code, its scan code (`callback_params[0]`),
/// what the layout gave the press and the layout's primary language.
fn key_name_of(key_code: u32, scan_code: i64, key_value: u32, language: u16) -> String {
    use super::key_value::{answer_of, key_value_name, named_key};
    match key_code {
        VK_PACKET => match char::from_u32((scan_code & 0xFFFF) as u32) {
            Some(' ') => SPACE_KEY.to_string(),
            Some(c) if !c.is_control() => c.to_string(),
            _ => UNIDENTIFIED_KEY.to_string(),
        },
        // VK_SHIFT, VK_CONTROL, VK_MENU, and VK_LSHIFT, VK_RSHIFT,
        // VK_LCONTROL, VK_RCONTROL, VK_LMENU, VK_RMENU.
        code if is_shift_ctrl_or_alt(code) => String::new(),
        // The space bar where no layout was read. Where one was, the key is
        // named by what the layout gives it, a space among them.
        0x20 if answer_of(key_value).is_none() => SPACE_KEY.to_string(),
        _ => match named_key(key_code, language) {
            Some(name) => name.to_string(),
            None => key_value_name(answer_of(key_value)),
        },
    }
}

/// Whether a virtual-key code is a punctuation key: one of the OEM codes
/// (`0xBA`-`0xC2`, `0xDB`-`0xDF`, `0xE1`-`0xE4`, `0xE6`), whose character each
/// keyboard layout assigns for itself. Called on the keyboard hook: no
/// allocation, no lock.
pub(crate) const fn is_punctuation_key(vk: u32) -> bool {
    matches!(vk, 0xBA..=0xC2 | 0xDB..=0xDF | 0xE1..=0xE4 | 0xE6)
}

/// The modifiers and the Caps Lock state of a keystroke, as a layout is asked
/// with them.
pub(crate) const fn held_of(raw: &RawEvent) -> super::key_value::Held {
    let (ctrl, shift, alt, _meta) = raw.modifiers;
    super::key_value::Held {
        shift,
        ctrl,
        alt,
        caps_lock: raw.caps_lock,
    }
}

/// `raw` with what the layout gives its key, and each key held at it, filled
/// in from `backend` ([`RawEvent::key_value`]): the keystroke's own key as
/// pressed, and a held key as it was pressed at its own key-down. A value
/// already there is kept. `None` where there is nothing to fill in.
fn with_key_values<B: AccessibilityBackend>(raw: &RawEvent, backend: &B) -> Option<RawEvent> {
    use super::key_value::Held;
    let own = matches!(raw.event_type, RawEventType::Keyboard) && raw.key_value == 0;
    if !own && raw.held.iter().all(|k| k.key_value != 0) {
        return None;
    }
    let mut filled = raw.clone();
    if own {
        filled.key_value = backend.key_value(raw.keyboard_layout, raw.key_code, held_of(raw));
    }
    for key in filled.held.iter_mut().filter(|k| k.key_value == 0) {
        key.key_value = backend.key_value(
            key.layout,
            key.key_code,
            Held::from_index(usize::from(key.held)),
        );
    }
    Some(filled)
}

/// The modifier keys held at a raw event, as its action states them: AltGr as
/// `alt_graph`, and `ctrl` and `alt` only for a Ctrl and an Alt the person
/// held, where the platform read the Ctrl and Alt keys
/// (`RawEvent::ctrl_alt_read`); whether the layout read makes the right Alt
/// AltGr is asked of `backend`.
fn modifiers_of<B: AccessibilityBackend>(raw: &RawEvent, backend: &B) -> Modifiers {
    let (ctrl, shift, alt, meta) = raw.modifiers;
    let held = raw.ctrl_alt_read.map_or(
        super::held_keys::CtrlAltHeld {
            ctrl,
            alt,
            alt_graph: false,
        },
        |read| read.held(backend.layout_alt_gr(read.layout)),
    );
    Modifiers {
        ctrl: held.ctrl,
        shift,
        alt: held.alt,
        meta,
        alt_graph: held.alt_graph,
    }
}

/// The keys that were down at a raw event, as its action states them.
///
/// Each key is named as its own `key` action names it: by what the layout
/// gave it as it was pressed, and where it was pressed behind an accent that
/// waited, by what that key-down was named ([`held_key_value`]). A key
/// pressed with an input method read as on is `Unidentified`, as its own
/// action is ([`key_name_as_written`]). The hook's record lists no modifier
/// key, so every key here has such a name.
fn held_at<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    presses: &NamedPresses,
) -> HeldKeysAtAction {
    // One wait for the action, whatever number of keys is held at it.
    let wait_ends = Instant::now() + HELD_NAME_WAIT;
    let (held_keys, held_presses) = raw
        .held
        .iter()
        .map(|k| {
            if k.input_method_on {
                return (key_name_as_written(true, String::new()), k.press);
            }
            let as_pressed = if k.key_value != 0 {
                k.key_value
            } else {
                backend.key_value(
                    k.layout,
                    k.key_code,
                    super::key_value::Held::from_index(usize::from(k.held)),
                )
            };
            let name = key_name_of(
                k.key_code,
                i64::from(k.scan_code),
                held_key_value(k, as_pressed, presses, wait_ends),
                super::key_value::primary_language(k.layout),
            );
            (name, k.press)
        })
        .unzip();
    HeldKeysAtAction {
        held_keys,
        held_presses,
    }
}

/// How long a worker waits at one action for the typing worker to name the
/// key-downs its held keys are down by, before it names a key
/// `Unidentified`.
const HELD_NAME_WAIT: Duration = if cfg!(test) {
    Duration::from_millis(60)
} else {
    Duration::from_secs(5)
};

/// The value a held key is named by: `as_pressed`, what the layout gave it
/// as it was pressed, or what its own key-down was named where that is
/// another ([`NamedPresses`]). Only a key that gives a character or is a dead
/// key is ever named otherwise, so no other key is asked about.
///
/// The typing worker names the keys in the order pressed; another worker can
/// get to an action before the typing worker got to the held key's key-down.
/// It then waits for that name until `wait_ends` ([`HELD_NAME_WAIT`] from
/// when the action's held keys were first asked about), and names the key
/// `Unidentified` where none came: no name is guessed.
fn held_key_value(
    key: &super::held_keys::HeldPress,
    as_pressed: u32,
    presses: &NamedPresses,
    wait_ends: Instant,
) -> u32 {
    use super::key_value::{as_held_of, with_value, LayoutAnswer};
    use super::waiting_accents::PressName;
    let renamable = key.press != 0
        && key.key_code != VK_PACKET
        && matches!(
            as_held_of(as_pressed),
            Some(LayoutAnswer::Char(_) | LayoutAnswer::Dead(_))
        );
    if !renamable {
        return as_pressed;
    }
    match presses.of(
        key.press,
        wait_ends.saturating_duration_since(Instant::now()),
    ) {
        PressName::AsPressed => as_pressed,
        PressName::Renamed(value) => value,
        PressName::NotKnown => with_value(as_pressed, LayoutAnswer::Nothing),
    }
}

/// A key-down named: `raw` with what the layout gives its key and the keys
/// held at it filled in ([`with_key_values`]), and with its key named by what
/// it makes with an accent that waited ([`name_behind_waiting_accent`]).
/// `None` where `raw` stands as it is.
fn key_as_named<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    state: &mut WorkerState,
) -> Option<RawEvent> {
    let filled = with_key_values(raw, backend);
    let named = name_behind_waiting_accent(
        filled.as_ref().unwrap_or(raw),
        backend,
        &mut state.accents,
        &state.named_presses,
    );
    named.or(filled)
}

/// Take the key-down `raw` (its key's value filled in) into the accents that
/// wait, note what it was named for the workers that state held keys, and
/// give `raw` with its key renamed where an accent that waited renames it:
/// by the one character the two make, or as not known (`Unidentified`) where
/// it is not known whether an accent waited ([`super::waiting_accents`]).
///
/// Called for every key-down the typing worker gets, in the order pressed,
/// whether or not an action is written for it. An injected character
/// (`VK_PACKET`) is left out: it reaches the program as the character it
/// carries, past the layout.
fn name_behind_waiting_accent<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    accents: &mut WaitingAccents,
    presses: &NamedPresses,
) -> Option<RawEvent> {
    use super::key_value::{as_held_of, with_value, Held, LayoutAnswer};
    use super::waiting_accents::{met_by_an_accent, Named};
    if raw.key_code == VK_PACKET || is_shift_ctrl_or_alt(raw.key_code) {
        presses.note(raw.sequence_id, None);
        return None;
    }
    let layout = raw.keyboard_layout;
    let thread = raw.keyboard_thread;
    let (ctrl, shift, alt, _meta) = raw.modifiers;
    let held = Held {
        shift,
        ctrl,
        alt,
        caps_lock: raw.caps_lock,
    };
    let meets = met_by_an_accent(as_held_of(raw.key_value), raw.key_code, held);
    let composed = |accent, base| backend.composed(layout, accent, base);
    let named = if super::scroll::system_takes_key(raw.key_code, raw.modifiers) {
        accents.press_the_system_may_take(layout, thread, meets, composed)
    } else {
        accents.press(layout, thread, meets, composed)
    };
    let value = match named {
        Named::AsPressed => None,
        Named::Composed(made) => Some(with_value(raw.key_value, LayoutAnswer::Char(made))),
        Named::NotKnown => Some(with_value(raw.key_value, LayoutAnswer::Nothing)),
    };
    presses.note(raw.sequence_id, value);
    value.map(|value| RawEvent {
        key_value: value,
        ..raw.clone()
    })
}

/// Set in the `held` of a [`WorkerMessage::UnrecordedKey`] where the system
/// may act on the key itself ([`super::scroll::system_takes_key`]).
pub const SYSTEM_MAY_TAKE: u8 = 0x10;

/// Whether a virtual-key code is a Shift, Control or Alt key's, generic or
/// left or right: a key that gives nothing on any layout. Called on the
/// keyboard hook too: no allocation, no lock.
pub(crate) const fn is_shift_ctrl_or_alt(key_code: u32) -> bool {
    matches!(key_code, 0x10..=0x12 | 0xA0..=0xA5)
}

/// Whether a virtual-key code is an Alt key's, generic or left or right.
const fn is_alt(key_code: u32) -> bool {
    matches!(key_code, 0x12 | 0xA4 | 0xA5)
}

/// The `key` value of an Alt pressed alone ([`KEY_PRESSED_ALONE`]).
const ALT_KEY: &str = "Alt";

/// Whether a keystroke is an Alt key-down marked as pressed alone
/// ([`KEY_PRESSED_ALONE`]).
fn alt_pressed_alone(raw: &RawEvent) -> bool {
    matches!(raw.event_type, RawEventType::Keyboard)
        && is_alt(raw.key_code)
        && raw.callback_params[2] & KEY_PRESSED_ALONE != 0
}

/// Take a key-down that is no part of the recording into the accents that
/// wait ([`WorkerMessage::UnrecordedKey`]). Nothing is written or kept of
/// it but what waits afterwards.
fn note_unrecorded_key<B: AccessibilityBackend>(
    layout: i64,
    thread: u32,
    key_code: u32,
    held: u8,
    backend: &B,
    accents: &mut WaitingAccents,
) {
    use super::key_value::{as_held_of, Held};
    use super::waiting_accents::met_by_an_accent;
    if key_code == VK_PACKET || is_shift_ctrl_or_alt(key_code) {
        return;
    }
    let system_may_take = held & SYSTEM_MAY_TAKE != 0;
    let held = Held::from_index(usize::from(held & 0x0F));
    let value = backend.key_value(layout, key_code, held);
    let meets = met_by_an_accent(as_held_of(value), key_code, held);
    let composed = |accent, base| backend.composed(layout, accent, base);
    let _ = if system_may_take {
        accents.press_the_system_may_take(layout, thread, meets, composed)
    } else {
        accents.press(layout, thread, meets, composed)
    };
}

/// Whether a key name is the empty name [`key_name`] gives the Shift,
/// Control and Alt codes: `true` means skip the event.
/// Printable characters are handled separately via the pending_keys buffer.
fn is_modifier_only_key(key: &str) -> bool {
    key.is_empty()
}

/// Determine whether a keystroke is printable input (should be buffered, not
/// emitted immediately): a typing key (see [`is_typing_key_code`]) pressed with
/// no modifier or as a character of its layout. Ctrl and Alt held together is
/// AltGr, which enters a character; Ctrl, Alt or Meta held otherwise is a
/// shortcut.
fn is_printable_key(raw: &RawEvent) -> bool {
    let (ctrl, _shift, alt, meta) = raw.modifiers;
    is_typing_key_code(raw.key_code) && !meta && ctrl == alt
}

/// Whether a keystroke is a dead key: it enters nothing by itself; its accent
/// goes into the character the next key enters.
///
/// Where the worker asked the layout's table about the press
/// ([`RawEvent::key_value`]), the answer is the table's, Caps Lock counted.
/// Otherwise:
///
/// Where the keyboard hook asked the layout about the key as pressed, with
/// the modifiers held ([`super::held_keys::dead_as_pressed_of`]), the answer
/// is the layout's: a key dead with Shift or AltGr is a dead key, and a key
/// dead only without them is none when pressed with one.
///
/// Where the hook did not ask, what is known is the dead-key flag of the
/// unmodified key (bit 31 of the layout character). It counts for a press
/// with neither Shift nor AltGr (Ctrl and Alt together); with one of them the
/// key is taken for an ordinary one.
fn is_dead_key(raw: &RawEvent) -> bool {
    if !is_printable_key(raw) {
        return false;
    }
    // What the layout's table says of the press with the modifiers and the
    // Caps Lock state as held, where the worker asked it: the read the key's
    // name comes from, so the two agree.
    if let Some(dead) = super::key_value::dead_as_held_of(raw.key_value) {
        return dead;
    }
    if let Some(read) = super::held_keys::dead_as_pressed_of(raw.callback_params[3]) {
        return matches!(read, super::held_keys::AsPressed::DeadKey { .. });
    }
    let (ctrl, shift, alt, _meta) = raw.modifiers;
    !shift
        && !(ctrl && alt)
        && super::held_keys::layout_char_of(raw.callback_params[3]) & 0x8000_0000 != 0
}

/// The accent a dead key carries: the character a program enters for it
/// where no character takes the accent (the key pressed twice, or a key that
/// is no typing key behind it). The layout's answer for the key as pressed
/// where the hook asked, otherwise the layout character of the unmodified
/// key. `None` for a key that is no dead key and where the layout named none.
fn dead_key_accent(raw: &RawEvent) -> Option<char> {
    if !is_dead_key(raw) {
        return None;
    }
    let code = match super::held_keys::dead_as_pressed_of(raw.callback_params[3]) {
        Some(super::held_keys::AsPressed::DeadKey { accent }) => u32::from(accent),
        _ => super::held_keys::layout_char_of(raw.callback_params[3]) & 0xFFFF,
    };
    char::from_u32(code).filter(|accent| *accent != '\0')
}

/// Whether a keystroke is a paste key: V with Ctrl (with or without Shift), or
/// Insert with Shift alone. The value change that follows one is the pasted
/// text. A paste made from a menu has no such key.
fn is_paste_key(raw: &RawEvent) -> bool {
    let (ctrl, shift, alt, meta) = raw.modifiers;
    match raw.key_code {
        0x56 => ctrl && !alt && !meta,
        0x2D => shift && !ctrl && !alt && !meta,
        _ => false,
    }
}

/// Whether a virtual-key code is a typing key's: one that enters a character
/// on some layout. A closed table: the space bar, digits, letters, the numeric
/// keypad (digits, operators, decimal and separator; with NumLock off the
/// keypad sends the navigation keys' own codes instead), punctuation (the OEM
/// keys of every layout: 0xBA-0xC2, 0xDB-0xDF, 0xE1-0xE4, 0xE6) and
/// `VK_PACKET`. Called on the keyboard hook: no allocation, no lock.
pub const fn is_typing_key_code(key_code: u32) -> bool {
    matches!(
        key_code,
        0x20 | 0x30..=0x39 | 0x41..=0x5A | 0x60..=0x6F | VK_PACKET
    ) || is_punctuation_key(key_code)
}

/// The control types that take no typed text: a key pressed on one presses,
/// toggles or opens it, and no value change makes that key text. A closed
/// list of the accessibility control types a platform backend names (see the
/// backend's control-type table); every other type may take text, and a value
/// change decides. The adapter's sensitive-field rule keeps the same list
/// (`packages/desktop/src/adapter-tauri.js`).
const NON_TEXT_CONTROL_TAGS: &[&str] = &[
    "Button",
    "CheckBox",
    "Hyperlink",
    "MenuItem",
    "RadioButton",
    "SplitButton",
    "TabItem",
];

/// Whether `element` is a control that takes no typed text (see
/// [`NON_TEXT_CONTROL_TAGS`]).
fn takes_no_typed_text(element: &ElementDescription) -> bool {
    NON_TEXT_CONTROL_TAGS.contains(&element.tag.as_str())
}

/// One step of the person's half of the focus epoch (see
/// [`RawEvent::focus_epoch`]).
pub const FOCUS_EPOCH_PERSON_STEP: u64 = 1 << 32;

/// The programs' half of a focus epoch: the focus and foreground changes
/// programs reported.
fn program_half(epoch: u64) -> u64 {
    epoch % FOCUS_EPOCH_PERSON_STEP
}

/// Whether the person did something that can move the focus between the
/// dispatch of `raw` and the moment `epoch_now` was read: a mouse-down or a
/// focus-moving key other than `raw` itself (a focus-moving key starts the
/// next count right behind its own dispatch).
fn person_moved_focus_between(raw: &RawEvent, epoch_now: u64) -> bool {
    let own_step = if matches!(raw.event_type, RawEventType::Keyboard)
        && key_may_move_focus(raw.key_code, raw.modifiers)
    {
        FOCUS_EPOCH_PERSON_STEP
    } else {
        0
    };
    // The key's own step may or may not have been counted yet when the epoch
    // was read; either reading is the key's own.
    let now = epoch_now >> 32;
    now != raw.focus_epoch >> 32 && now != raw.focus_epoch.wrapping_add(own_step) >> 32
}

/// Whether a keydown can move the focus by itself: every key but the plain
/// typing keys. Tab, Enter, Escape, the arrows, a shortcut or a key this table
/// does not know may leave another element focused; a letter, a digit, the
/// space bar, punctuation and the numeric keypad type into the focused one
/// (AltGr, which is Ctrl+Alt, included), and Shift, Control and the lock keys
/// do nothing alone. Alt alone opens a menu when it is released, so it counts,
/// except as the Alt of AltGr (Control is down by then). The typing keys are a
/// closed table of the virtual-key codes that enter a character on some
/// layout. The Input_Thread counts a key that can move the focus in the
/// person's half of the focus epoch, right behind the key's own dispatch.
/// Called on the keyboard hook: no allocation, no lock.
pub fn key_may_move_focus(key_code: u32, modifiers: (bool, bool, bool, bool)) -> bool {
    let (ctrl, _shift, alt, meta) = modifiers;
    match key_code {
        // Shift, Control (generic and left/right), CapsLock, NumLock,
        // ScrollLock.
        0x10 | 0x11 | 0xA0..=0xA3 | 0x14 | 0x90 | 0x91 => false,
        // Alt (generic and left/right).
        0x12 | 0xA4 | 0xA5 => !ctrl,
        // A typing key moves the focus only as a shortcut.
        code if is_typing_key_code(code) => meta || ctrl != alt,
        _ => true,
    }
}

/// Whether the keyboard hook marked this key-down as one that key repeat
/// generated while the key was held down (the repeat mark in the fourth
/// callback parameter, [`super::held_keys::KEY_REPEAT_PARAM`]; see
/// [`RawEvent::callback_params`]).
fn is_repeat(raw: &RawEvent) -> bool {
    raw.callback_params[3] & super::held_keys::KEY_REPEAT_PARAM != 0
}

/// The physical key of a keystroke, by its W3C UI Events `code` value, from the
/// hook's scan code and extended mark (the first callback parameter; see
/// [`RawEvent::callback_params`]). An injected character has none: what it
/// carries in the scan code's place is its code unit.
fn physical_key_of(raw: &RawEvent) -> Option<&'static str> {
    if raw.key_code == VK_PACKET {
        return None;
    }
    let params = raw.callback_params[0];
    // The low half is the hook's scan code, a 32-bit value.
    physical_key_code(params as u32, params & KEY_EXTENDED_PARAM != 0)
}

/// What the keyboard hook read of the input method at a keystroke (the fourth
/// callback parameter, above the repeat mark; see
/// [`RawEvent::callback_params`]), as the `key` action states it.
fn input_method_at(raw: &RawEvent) -> super::InputMethodAtKey {
    super::held_keys::input_method_of(raw.callback_params[0]).into()
}

/// The key names that enter no character: every key with a name of its own
/// ([`super::key_value::named_key`]) except `Process`, the key an input method
/// took, which stands for a typing key, and with `Alt`, the name of an Alt
/// pressed alone ([`KEY_PRESSED_ALONE`]). No other press of Shift, Control or
/// Alt is named ([`key_name`]).
/// The function keys (`F1` to `F24`) join them by their form. The adapter's
/// sensitive-field rule keeps the same list
/// (`packages/desktop/src/adapter-tauri.js`).
const NON_TEXT_KEY_NAMES: &[&str] = &[
    "Alt",
    "Backspace",
    "Tab",
    "Enter",
    "Pause",
    "CapsLock",
    "Escape",
    "PageUp",
    "PageDown",
    "End",
    "Home",
    "ArrowLeft",
    "ArrowUp",
    "ArrowRight",
    "ArrowDown",
    "PrintScreen",
    "Insert",
    "Delete",
    "Meta",
    "NumLock",
    "ScrollLock",
    "Cancel",
    "Clear",
    "JunjaMode",
    "FinalMode",
    "Convert",
    "NonConvert",
    "Accept",
    "ModeChange",
    "Select",
    "Print",
    "Execute",
    "Help",
    "ContextMenu",
    "Standby",
    "BrowserBack",
    "BrowserForward",
    "BrowserRefresh",
    "BrowserStop",
    "BrowserSearch",
    "BrowserFavorites",
    "BrowserHome",
    "AudioVolumeMute",
    "AudioVolumeDown",
    "AudioVolumeUp",
    "MediaTrackNext",
    "MediaTrackPrevious",
    "MediaStop",
    "MediaPlayPause",
    "LaunchMail",
    "LaunchMediaPlayer",
    "LaunchApplication1",
    "LaunchApplication2",
    "Attn",
    "CrSel",
    "ExSel",
    "EraseEof",
    "Play",
    "ZoomToggle",
    "HangulMode",
    "HanjaMode",
    "KanaMode",
    "KanjiMode",
    "Alphanumeric",
    "Katakana",
    "Hiragana",
    "Hankaku",
    "Zenkaku",
    "Romaji",
];

/// Whether a key name is a function key's: `F` and a number.
fn is_function_key_name(key: &str) -> bool {
    key.strip_prefix('F')
        .is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

/// Whether a keystroke is part of a character code: Alt held alone with a key
/// of the numeric keypad. A run of them enters the character with that code,
/// so each is text, though Alt makes a shortcut of every other key. With
/// NumLock on the keypad sends its digit codes; with NumLock off it sends the
/// navigation keys' codes without the extended mark the main block's
/// navigation keys carry, and the system reads those as the same digits.
fn is_alt_code_key(raw: &RawEvent) -> bool {
    let (ctrl, _shift, alt, meta) = raw.modifiers;
    if !alt || ctrl || meta {
        return false;
    }
    let extended = raw.callback_params[0] & super::held_keys::KEY_EXTENDED_PARAM != 0;
    match raw.key_code {
        0x60..=0x69 => true,
        // Insert, End, Down, PageDown, Left, Clear, Right, Home, Up, PageUp
        0x2D | 0x23 | 0x28 | 0x22 | 0x25 | 0x0C | 0x27 | 0x24 | 0x26 | 0x21 => !extended,
        _ => false,
    }
}

/// Whether a keystroke into a password field enters text there, and so
/// belongs to the field's masked type: every key except the ones known to
/// enter no character and the shortcuts. The test is closed on the keys that
/// stay keys, so every other name (a character, `Dead`, `Unidentified`,
/// `Process`) counts as text and is masked. Ctrl and Alt held together
/// is AltGr, which enters a character; Ctrl, Alt or Meta held otherwise is a
/// shortcut, except Alt with a key of the numeric keypad (`is_alt_code_key`).
fn enters_text_in_password_field(raw: &RawEvent, key: &str) -> bool {
    let (ctrl, _shift, alt, meta) = raw.modifiers;
    if is_alt_code_key(raw) {
        return true;
    }
    if meta || (ctrl != alt) {
        return false;
    }
    !NON_TEXT_KEY_NAMES.contains(&key) && !is_function_key_name(key)
}

// ---------------------------------------------------------------------------
// worker_loop
// ---------------------------------------------------------------------------

/// The main receive loop for each worker thread.
///
/// Platform-agnostic — calls into the [`AccessibilityBackend`] trait for
/// platform-specific queries. Each worker maintains its own scroll
/// accumulator, type coalescing buffer, and deduplication state.
///
/// # Lifecycle
///
/// 1. Calls `backend.init()` on entry.
/// 2. Enters a receive loop using `recv_timeout(50ms)` for periodic flush.
/// 3. On `Shutdown`: drains remaining events, flushes pending type and scroll.
/// 4. Calls `backend.cleanup()` on exit.
///
/// # Requirements
///
/// - Worker event processing
/// - Type coalescing
/// - Existing behavior preservation
/// - Worker failure handling (coordinate fallback)
/// - Platform-agnostic coalescing/dedup
// The `ready` signal plus the existing routing/coalescing dependencies push this
// one past clippy's 7-arg threshold; they are cohesive worker wiring (channels,
// counters, shared buffers), not worth a params struct for an internal fn.
#[allow(clippy::too_many_arguments)]
pub fn worker_loop<B: AccessibilityBackend>(
    worker_index: usize,
    backend: B,
    receiver: mpsc::Receiver<WorkerMessage>,
    queue_len: Arc<AtomicU64>,
    action_sender: mpsc::Sender<ActionEvent>,
    excluded_pid: Arc<AtomicU32>,
    pending: SharedPendingBuffers,
    ready: Option<mpsc::Sender<()>>,
) {
    worker_loop_with_timings(
        worker_index,
        backend,
        receiver,
        queue_len,
        action_sender,
        excluded_pid,
        pending,
        ready,
        Timings::off(),
    );
}

/// [`worker_loop`], keeping the durations of its steps in `timings`.
#[allow(clippy::too_many_arguments)]
pub fn worker_loop_with_timings<B: AccessibilityBackend>(
    worker_index: usize,
    mut backend: B,
    receiver: mpsc::Receiver<WorkerMessage>,
    queue_len: Arc<AtomicU64>,
    action_sender: mpsc::Sender<ActionEvent>,
    excluded_pid: Arc<AtomicU32>,
    pending: SharedPendingBuffers,
    ready: Option<mpsc::Sender<()>>,
    timings: Timings,
) {
    let init_result = backend.init();
    // Signal that this worker has finished its (possibly cold) init phase so
    // WindowsCapture::start() can return only once every worker is past its
    // first UIA/COM instantiation and able to consume events. Without this, an
    // event dispatched during a multi-second cold init on a fresh/headless
    // machine sits unconsumed in the worker's queue and is silently dropped on a
    // fast stop() (the shutdown detach path does not drain the queue). Signal
    // regardless of success — a worker whose init failed has still finished
    // initialising (it is respawned on the next dispatch); start() must never
    // block waiting on it.
    if let Some(ready) = &ready {
        let _ = ready.send(());
    }
    if let Err(e) = init_result {
        eprintln!("[Worker {worker_index}] init failed: {e}");
        return;
    }

    let mut state = {
        let buffers = lock_buffers(&pending);
        WorkerState::new(
            Arc::clone(&buffers.named_presses),
            Arc::clone(&buffers.marked_fields),
            Arc::clone(&buffers.focus_looks),
        )
    };
    state.timings = timings;

    loop {
        match receiver.recv_timeout(RECV_TIMEOUT) {
            Ok(WorkerMessage::Event(raw)) => {
                queue_len.fetch_sub(1, Ordering::SeqCst);

                // Catch panics in event processing so a single bad event
                // doesn't kill the worker thread. The event is dropped (it
                // would just panic again if retried on another worker), but
                // the worker stays alive for subsequent events.
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    process_raw_event(
                        worker_index,
                        &raw,
                        &backend,
                        &action_sender,
                        &excluded_pid,
                        &mut state,
                        &pending,
                    );
                }));
                if let Err(panic_info) = result {
                    let msg = if let Some(s) = panic_info.downcast_ref::<&str>() {
                        s.to_string()
                    } else if let Some(s) = panic_info.downcast_ref::<String>() {
                        s.clone()
                    } else {
                        "unknown panic".to_string()
                    };
                    eprintln!(
                        "[Worker {worker_index}] panic processing event (seq={}): {msg}",
                        raw.sequence_id
                    );
                    // A key-down may not have been taken into the accents
                    // that wait: which waits is no longer known.
                    if matches!(raw.event_type, RawEventType::Keyboard) {
                        state.accents.forget();
                    }
                }
            }
            Ok(WorkerMessage::Flush(ack)) => {
                // Commit flush barrier (docent#298): drain the completed-but-held
                // buffers into the action stream, then acknowledge — but do NOT
                // break, unlike Shutdown. Because a worker's channel is FIFO, this
                // marker is processed only after every event dispatched to this
                // worker before it, so the drain captures the whole step. Holds the
                // lock only for the in-memory drain — no backend calls inside.
                lock_buffers(&pending).drain_into(&action_sender);
                let _ = ack.send(worker_index);
            }
            Ok(message @ (WorkerMessage::EndTyping | WorkerMessage::PointerPressed)) => {
                // In-memory buffer mutation only — no backend calls inside.
                lock_buffers(&pending).end_typing(current_timestamp_ms(), &action_sender);
                // The field typed into is watched no longer (DCP-18); the
                // backend returns at once.
                if state.watched.take().is_some() {
                    backend.end_value_watch();
                }
                if matches!(message, WorkerMessage::PointerPressed) {
                    if let Some(key) = state.last_key.as_mut() {
                        key.pointer_after = true;
                    }
                }
            }
            Ok(WorkerMessage::EndScroll(at)) => {
                // In-memory buffer mutation only — no backend calls inside.
                lock_buffers(&pending).write_scroll(u64::MAX, at, &action_sender);
            }
            Ok(WorkerMessage::UnrecordedKey {
                layout,
                thread,
                key_code,
                held,
            }) => {
                // One read of the layout's table; the buffers are not touched.
                let taken = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    note_unrecorded_key(
                        layout,
                        thread,
                        key_code,
                        held,
                        &backend,
                        &mut state.accents,
                    );
                }));
                if taken.is_err() {
                    state.accents.forget();
                }
            }
            Ok(WorkerMessage::AccentsNotKnown) => state.accents.forget(),
            Ok(WorkerMessage::MarkDropTarget(raw)) => {
                // A backend call only; the buffers are not touched.
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    mark_drop_target(&raw, &backend, &state.marked_fields);
                }));
            }
            Ok(WorkerMessage::LookAtFocus) => {
                // Backend calls only; the buffers are not touched.
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    look_at_focused_control(
                        &backend,
                        &mut state.controls,
                        excluded_pid.load(Ordering::SeqCst),
                        &state.timings,
                    );
                }));
            }
            Ok(WorkerMessage::DescribeFocus {
                window,
                object,
                child,
                epoch,
            }) => {
                uncount_description(&queue_len);
                // A report later ones pushed out is not described: no key
                // can take it, and the program is not asked.
                if !state.focus_looks.awaits(epoch) {
                    continue;
                }
                // Backend calls only; the buffers are not touched.
                let described = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    describe_focus_change(&backend, window, object, child, epoch)
                }))
                .ok()
                .flatten();
                let (root, element) = described.unzip();
                state.focus_looks.answer(epoch, root.unwrap_or(0), element);
            }
            Ok(WorkerMessage::Shutdown) => {
                // Drain remaining events in the queue. A message that is no
                // event does not end the drain: the events behind it are the
                // person's too.
                while let Ok(message) = receiver.try_recv() {
                    match message {
                        WorkerMessage::Event(raw) => {
                            queue_len.fetch_sub(1, Ordering::SeqCst);
                            let done =
                                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                    process_raw_event(
                                        worker_index,
                                        &raw,
                                        &backend,
                                        &action_sender,
                                        &excluded_pid,
                                        &mut state,
                                        &pending,
                                    );
                                }));
                            if done.is_err() && matches!(raw.event_type, RawEventType::Keyboard) {
                                state.accents.forget();
                            }
                        }
                        WorkerMessage::AccentsNotKnown => state.accents.forget(),
                        // Keys can still follow it in the queue.
                        WorkerMessage::MarkDropTarget(raw) => {
                            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                mark_drop_target(&raw, &backend, &state.marked_fields);
                            }));
                        }
                        WorkerMessage::EndTyping | WorkerMessage::PointerPressed => {
                            lock_buffers(&pending)
                                .end_typing(current_timestamp_ms(), &action_sender);
                        }
                        WorkerMessage::EndScroll(at) => {
                            lock_buffers(&pending).write_scroll(u64::MAX, at, &action_sender);
                        }
                        // No key follows a stop: nothing to look at.
                        WorkerMessage::LookAtFocus => {}
                        // A key that waits for it is not held up by the stop.
                        WorkerMessage::DescribeFocus { epoch, .. } => {
                            uncount_description(&queue_len);
                            state.focus_looks.answer(epoch, 0, None);
                        }
                        // A key recorded can still follow in the queue.
                        WorkerMessage::UnrecordedKey {
                            layout,
                            thread,
                            key_code,
                            held,
                        } => {
                            let taken =
                                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                    note_unrecorded_key(
                                        layout,
                                        thread,
                                        key_code,
                                        held,
                                        &backend,
                                        &mut state.accents,
                                    );
                                }));
                            if taken.is_err() {
                                state.accents.forget();
                            }
                        }
                        WorkerMessage::Flush(ack) => {
                            lock_buffers(&pending).drain_into(&action_sender);
                            let _ = ack.send(worker_index);
                        }
                        WorkerMessage::Shutdown => {}
                    }
                }
                // Flush all buffered (completed) actions. Holds the lock only
                // for the in-memory drain — no backend calls inside.
                lock_buffers(&pending).drain_into(&action_sender);
                break;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                // Periodic flush for the scroll debounce and for typing keys
                // that got no value change.
                let now = current_timestamp_ms();
                // A scroll that settled with no later input is read where it
                // stands (docent#228), outside the lock: the read is a
                // backend call. Nothing but a drain can take the scroll in
                // between, and a drained scroll is written unread.
                // The window at the point can have changed by now: a
                // container outside the recording's scope is not written
                // (DCP-14), and the scroll is, naming none.
                let (point, process_id, context_id) = {
                    let buffers = lock_buffers(&pending);
                    (
                        buffers.settled_scroll_point(now),
                        buffers.scroll_process,
                        buffers.scroll_window.0,
                    )
                };
                let position = point.and_then(|(x, y)| {
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        backend.scroll_position_at_point(x, y)
                    }))
                    .ok()
                    .flatten()
                    .filter(|read| {
                        process_in_scope(process_id, &read.element, &backend)
                            && !in_another_process_s_window_of(
                                process_id,
                                &read.element,
                                context_id,
                                &backend,
                            )
                    })
                    .map(|mut read| {
                        // A worker describe: its gap to the scroll's
                        // timestamp (`now`, the flush) is the one observed.
                        stamp_described_after(&mut read.element, now);
                        read
                    })
                });
                let mut buffers = lock_buffers(&pending);
                buffers.write_scroll_read(now, now, position, &action_sender);
                write_keys_that_took_no_text(&mut buffers, now, &action_sender);
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                // Channel closed — flush and exit.
                lock_buffers(&pending).drain_into(&action_sender);
                break;
            }
        }
    }

    backend.cleanup();
}

// ---------------------------------------------------------------------------
// Worker state
// ---------------------------------------------------------------------------

/// Mutable per-worker **dedup/correlation** state passed to `process_raw_event`.
///
/// This holds only "forward-looking" state — used to decide whether to emit
/// *future* events (value/select dedup, drag pairing). It is deliberately
/// **not** shared: once capture stops there are no future events to judge, so
/// losing this state on a worker detach has no consequence.
///
/// The "sacred" completed-but-held actions (scroll/type/key buffers) live
/// separately in [`PendingBuffers`] behind a shared lock, so they survive a
/// detach — see that type's docs.
struct WorkerState {
    /// The value of the field typed into last, as last taken for its `type`.
    last_value: Option<LastValue>,
    /// The fields that took a paste or a drop (DCP-9), shared by the pool's
    /// workers.
    marked_fields: Arc<MarkedFields>,
    last_drag_element: Option<ElementDescription>,
    /// The file the last click selected in a file dialog's item view, read
    /// from the dialog at that click, for the click that completes a
    /// double-click on it (DCP-6). Taken by every click.
    file_pick: Option<FilePick>,
    /// The element last described for a keystroke or value change while focus
    /// was known not to have moved since that event (see [`TypingFocus`]).
    typing_focus: Option<TypingFocus>,
    /// Where a key that enters text could have gone to a field typed into
    /// before a program moved the focus unreported (see [`Unconfirmed`]).
    unconfirmed_until: Option<Unconfirmed>,
    /// Counts the typing descriptions made (each marks its element on the
    /// backend), so an element knows whether it is still the marked one.
    mark_seq: u64,
    /// The identity of the element the last typing description marked
    /// ([`FieldIdentity`]): what the next description is set against.
    marked_identity: FieldIdentity,
    /// The element the last keystroke was recorded on, per window.
    last_key: Option<LastKey>,
    /// The field watched for the value its event carries.
    watched: Option<Watched>,
    /// What is known of the controls keys were pressed in, by window handle
    /// (see [`KnownControl`]).
    controls: HashMap<i64, KnownControl>,
    /// The last `select` written, with the input it was made by: the same
    /// choice reported again for that input adds nothing.
    last_select: Option<LastSelect>,
    /// The combo box's own edit field a key's `select` was written for, and
    /// that key's number: the field's value change for that key is the
    /// select, not typing.
    select_shown_in: Option<(i64, u64)>,
    /// The accents that wait, from the keys this worker took in the order
    /// pressed. Kept by the typing worker; no other worker gets a key.
    accents: WaitingAccents,
    /// What each key-down was named, shared by the pool's workers.
    named_presses: Arc<NamedPresses>,
    /// The elements described at their focus change, shared by the pool's
    /// workers.
    focus_looks: Arc<FocusLooks>,
    /// The capture's timings, and the measuring of the keystroke or value
    /// change being handled.
    timings: Timings,
    timing: Timing,
}

impl WorkerState {
    fn new(
        named_presses: Arc<NamedPresses>,
        marked_fields: Arc<MarkedFields>,
        focus_looks: Arc<FocusLooks>,
    ) -> Self {
        Self {
            focus_looks,
            accents: WaitingAccents::new(),
            named_presses,
            last_value: None,
            marked_fields,
            last_drag_element: None,
            file_pick: None,
            typing_focus: None,
            unconfirmed_until: None,
            mark_seq: 0,
            marked_identity: FieldIdentity::default(),
            last_key: None,
            watched: None,
            controls: HashMap::new(),
            last_select: None,
            select_shown_in: None,
            timings: Timings::off(),
            timing: Timing::default(),
        }
    }
}

/// A key that enters text which could have gone to a field typed into before
/// a program moved the focus unreported: its window, its focus epoch, the
/// moment the field after the move was described, and how it was written. A
/// key that enters text pressed under that epoch up to that moment could have
/// gone to that field as well, and is written the same way.
struct Unconfirmed {
    context_id: Option<i64>,
    epoch: u64,
    until: u64,
    /// `None`: on no element, masked. Otherwise the fields before, which the
    /// key carries on the field it names.
    before: Option<Vec<FieldFacts>>,
}

impl Unconfirmed {
    /// Whether a key of `context_id` under `epoch` pressed at `pressed` is
    /// within it.
    fn covers(&self, context_id: Option<i64>, epoch: u64, pressed: u64) -> bool {
        self.context_id == context_id && self.epoch == epoch && pressed <= self.until
    }

    /// This entry and a newer one of a move after it, as one: the later
    /// moment, no element where either wrote none, and every field before.
    fn joined(self, newer: Unconfirmed) -> Unconfirmed {
        if self.context_id != newer.context_id || self.epoch != newer.epoch {
            return newer;
        }
        let before = match (self.before, newer.before) {
            (Some(mut fields), Some(more)) => {
                for facts in more {
                    if !fields.contains(&facts) {
                        fields.push(facts);
                    }
                }
                Some(fields)
            }
            _ => None,
        };
        Unconfirmed {
            until: self.until.max(newer.until),
            before,
            ..newer
        }
    }
}

/// Note `newer` in `state`, joined with an entry it already holds.
fn note_unconfirmed(slot: &mut Option<Unconfirmed>, newer: Unconfirmed) {
    *slot = Some(match slot.take() {
        Some(older) => older.joined(newer),
        None => newer,
    });
}

/// The focused element of one window under one focus epoch.
///
/// A keystroke or value change is described by asking for the focused element
/// when a worker gets to it, which can be after focus has moved on. The
/// Input_Thread stamps every event with the focus epoch of its dispatch, so
/// events with equal epochs in one window share their focused element, save
/// where a program moves the focus without the change being counted: the
/// description is taken for a later one only where the backend confirms the
/// element still has the focus, or where a focus change counted since leaves
/// nothing to confirm it against.
struct TypingFocus {
    context_id: Option<i64>,
    epoch: u64,
    element: ElementDescription,
    /// `WorkerState::mark_seq` of the description that produced `element`.
    mark: u64,
}

/// The element the last keystroke of a window was recorded on. A value change
/// is the `type` of the element its keystrokes went to, so it is checked
/// against this.
struct LastKey {
    context_id: Option<i64>,
    /// Empty when the key named no element.
    selector: String,
    /// The element's place under its window (see [`same_field`]), where the
    /// description knew it.
    place: Option<String>,
    /// The element's identity ([`FieldIdentity`]), where a description gave it.
    identity: FieldIdentity,
    /// What the element's provider reported of it ([`Reported`]).
    reported: Reported,
    /// `WorkerState::mark_seq` of the description the element came from;
    /// `None` when the key named no element, or was recorded on its control.
    mark: Option<u64>,
    /// The window handle of the control the key was recorded on (see
    /// [`settle_key_on_its_control`]); `0` when it was described by focus.
    control: i64,
    /// The key's window, as the Input_Thread attributed it, and its number
    /// among that window's keys (see [`KeyNumbers`]); `0` when not numbered.
    window: i64,
    number: u64,
    /// The key can enter text ([`is_printable_key`]) and was pressed with no
    /// menu open: its value change is typing, whatever else the key did.
    enters_text: bool,
    /// The key was pressed while its program had a menu open
    /// ([`key_in_open_menu`]): its value change is the menu command's, and
    /// marks the field (DCP-9, DCP-13).
    in_menu: bool,
    /// A pointer press was dispatched after the key: a value change behind
    /// it is the press's effect, and marks the field (DCP-9).
    pointer_after: bool,
    /// The watch of the field the key was recorded on (see [`Watched`]); `0`
    /// where that field is not watched.
    watch: u64,
    /// A value read in time was taken for this key: a value an event carried
    /// for it is not taken after that.
    value_read: bool,
}

/// The field being typed into, watched for the value its own value-change
/// event carries (desktop capture DCP-18): only a field a recorded key went
/// to, described at its latest key as no password field.
struct Watched {
    watch: u64,
    context_id: Option<i64>,
    /// The field's control, `0` where it was described by focus.
    control: i64,
    /// The field as its latest key described it: a carried value is its
    /// `type`.
    element: ElementDescription,
    /// When the worker settled that description, in ms (the clock of
    /// [`current_timestamp_ms`]).
    described_at: u64,
}

/// A control keys were pressed in: a window handle that held the keyboard
/// focus when the Input_Thread read it on the keyboard hook.
///
/// A window handle names one control for as long as the control lives, so a
/// description made once holds for every key stamped with the handle, however
/// late a worker gets to it, and the control's value can be read from the
/// control itself.
struct KnownControl {
    /// The control's description; `None` for a window that holds other
    /// focusable elements, whose keys are described by focus.
    element: Option<ElementDescription>,
    /// The focus epoch of the keystroke the control was last looked at for
    /// (see [`settle_key_on_its_control`]).
    epoch: u64,
    /// The keystroke's part-focus number at that look (see [`key_part_focus`]).
    part_focus: i64,
    /// The title of the control's top-level window when it was described: a
    /// description names its window, so a changed title means describing the
    /// control again.
    title: String,
}

/// More controls than a person types into between two commits; past it the
/// table starts over, and each control is described again at its next key.
const KNOWN_CONTROLS_MAX: usize = 64;

/// `OBJID_CLIENT`: the object id of a window's own client area in a WinEvent.
const OBJECT_ID_CLIENT: i64 = -4;

/// The window handle of the control that held the keyboard focus when this
/// key was pressed, as the Input_Thread read it on the keyboard hook
/// (`callback_params[1]`); `0` when it read none.
fn key_control(raw: &RawEvent) -> i64 {
    if matches!(raw.event_type, RawEventType::Keyboard) {
        raw.callback_params[1]
    } else {
        0
    }
}

/// The number of the latest focus change that named a part of this key's
/// control, as the Input_Thread noted it when the key was pressed
/// (`callback_params[2]`, see [`PartFocusNote`]); `0` when there was none.
fn key_part_focus(raw: &RawEvent) -> i64 {
    raw.callback_params[2] & !(KEY_IN_OPEN_MENU | KEY_PRESSED_ALONE)
}

/// Whether a keystroke was pressed while its program had a menu open
/// ([`KEY_IN_OPEN_MENU`]).
fn key_in_open_menu(raw: &RawEvent) -> bool {
    matches!(raw.event_type, RawEventType::Keyboard)
        && raw.callback_params[2] & KEY_IN_OPEN_MENU != 0
}

/// Whether a value change only marks the field that has the focus
/// ([`VALUE_CHANGE_WITH_NO_KEY`]).
fn marks_only(raw: &RawEvent) -> bool {
    matches!(raw.event_type, RawEventType::ValueChange)
        && raw.callback_params[2] & VALUE_CHANGE_WITH_NO_KEY != 0
}

/// Whether a value change commits an input method composition pending on
/// its control ([`VALUE_CHANGE_COMMITS_COMPOSITION`]).
fn commits_composition(raw: &RawEvent) -> bool {
    matches!(raw.event_type, RawEventType::ValueChange)
        && raw.callback_params[2] & VALUE_CHANGE_COMMITS_COMPOSITION != 0
}

/// Whether a focus change a program reported names a part of a window rather
/// than the window as a whole. A window as a whole is named by its own object
/// (`OBJID_WINDOW`) or its client area (`OBJID_CLIENT`) with no child. A
/// control that holds the focus only itself reports itself that way; a window
/// that has come to hold focusable elements reports the one that took the
/// focus by another object or a child id.
pub fn focus_names_a_part(id_object: i64, id_child: i64) -> bool {
    const OBJECT_ID_WINDOW: i64 = 0;
    id_child != 0 || (id_object != OBJECT_ID_WINDOW && id_object != OBJECT_ID_CLIENT)
}

/// The Input_Thread's note of the focus changes that named a part of a
/// window (see [`focus_names_a_part`]), by window handle. Every such change
/// gets the next number, so a keystroke stamped with its control's number
/// tells a worker whether one happened since the worker last looked at the
/// control. A window that never had one answers `0`. A window pushed out by
/// newer ones answers the number of the latest change pushed out: its own
/// latest or a later one, so never a number a worker can have kept from
/// before the window's latest change (a kept `0` included). Kept and read on
/// the Input_Thread only: a short fixed scan, no allocation after the first
/// few changes.
#[derive(Debug, Default)]
pub struct PartFocusNote {
    last: i64,
    /// The number of the latest change pushed out of `windows`.
    pushed_out: i64,
    /// Oldest first.
    windows: Vec<(i64, i64)>,
}

impl PartFocusNote {
    /// How many windows are remembered.
    pub const WINDOWS: usize = 16;

    /// Note a focus change that named a part of `window`.
    pub fn add(&mut self, window: i64) {
        self.last += 1;
        self.windows.retain(|(w, _)| *w != window);
        if self.windows.len() >= Self::WINDOWS {
            // The oldest entry, and numbers only grow: the latest pushed out.
            self.pushed_out = self.windows.remove(0).1;
        }
        self.windows.push((window, self.last));
    }

    /// The number of the latest such change in `window`; for a window not
    /// remembered, the number of the latest change pushed out (`0` while
    /// none was).
    pub fn of(&self, window: i64) -> i64 {
        self.windows
            .iter()
            .find(|(w, _)| *w == window)
            .map_or(self.pushed_out, |(_, number)| *number)
    }
}

/// The key presses the Input_Thread dispatched, numbered per window
/// (docent#761): each keystroke carries its number
/// ([`key_number_param`]), and a worker that has read a field's value asks
/// for the number of the window's latest key ([`AccessibilityBackend::keys_dispatched`]).
/// While the two are equal, no later key of that window was dispatched, so
/// the program had received no later key when it answered the read.
///
/// Numbers are per window because a key goes to the focus of the window it
/// was pressed in: a key pressed in another window cannot reach the field,
/// so it makes no read of the field late, where one count for all windows
/// would. They are taken
/// from one count for every window, so a number never comes back for a
/// window that was let go and noted again. Written by the
/// Input_Thread only, read by the workers with no lock: a window being
/// replaced in its slot can only answer a later number than its own, and a
/// window not remembered answers [`KeyNumbers::NOT_REMEMBERED`], which is no
/// key's number. Both make a read not count, never the other way round.
#[derive(Debug)]
pub struct KeyNumbers {
    last: AtomicU64,
    slots: [KeySlot; KeyNumbers::WINDOWS],
}

#[derive(Debug)]
struct KeySlot {
    window: std::sync::atomic::AtomicI64,
    latest: AtomicU64,
}

/// The bits a key number takes (see [`key_number_param`]).
const KEY_NUMBER_MASK: u64 = (1 << 30) - 1;

/// Where a key number sits in a keystroke's `callback_params[3]`: the bit
/// above the repeat mark, which sits above the layout character.
///
/// | bits  | holds                                                  |
/// |-------|--------------------------------------------------------|
/// | 0–31  | the layout character ([`super::held_keys::layout_char_of`]), with the dead-key read in bits 16 to 30 |
/// | 32    | the repeat mark ([`super::held_keys::KEY_REPEAT_PARAM`]) |
/// | 33–62 | the key number ([`KEY_NUMBER_MASK`])                   |
/// | 63    | clear: the parameter stays a positive `i64`            |
const KEY_NUMBER_SHIFT: u32 = super::held_keys::KEY_REPEAT_PARAM.trailing_zeros() + 1;

const _: () = assert!(
    KEY_NUMBER_SHIFT + KEY_NUMBER_MASK.count_ones() <= 63,
    "a key number fits below the sign bit"
);

impl KeyNumbers {
    /// How many windows are remembered.
    pub const WINDOWS: usize = 16;

    /// What [`latest`](Self::latest) answers for a window it does not
    /// remember: no key's number.
    pub const NOT_REMEMBERED: u64 = u64::MAX;

    pub const fn new() -> Self {
        Self {
            last: AtomicU64::new(0),
            slots: [const {
                KeySlot {
                    window: std::sync::atomic::AtomicI64::new(0),
                    latest: AtomicU64::new(0),
                }
            }; KeyNumbers::WINDOWS],
        }
    }

    /// Number a key press dispatched in `window` and return its number, never
    /// `0` (which stands for a key not numbered). Called on the Input_Thread
    /// only.
    pub fn number(&self, window: i64) -> u64 {
        let mut number = 0;
        while number == 0 {
            number = (self.last.fetch_add(1, Ordering::SeqCst) + 1) & KEY_NUMBER_MASK;
        }
        let slot = match self
            .slots
            .iter()
            .find(|s| s.window.load(Ordering::SeqCst) == window)
        {
            Some(slot) => slot,
            // The window whose latest key is the oldest is let go (a slot
            // never used holds `0`, older than every number).
            None => self
                .slots
                .iter()
                .min_by_key(|s| s.latest.load(Ordering::SeqCst))
                .expect("KeyNumbers has slots"),
        };
        // The number before the window: a reader that finds the window finds
        // its number or a later one.
        slot.latest.store(number, Ordering::SeqCst);
        slot.window.store(window, Ordering::SeqCst);
        number
    }

    /// The number a keystroke of key `vk` in `window` carries: a key that
    /// can change a field's text is numbered ([`number`](Self::number)); a
    /// Shift, Control or Alt key changes no text, so it carries the number of
    /// the window's latest key and moves nothing for a read of that window
    /// (a window not remembered numbers it, as its first key). Called on the
    /// Input_Thread only.
    pub fn for_key(&self, window: i64, vk: u32) -> u64 {
        match self.latest(window) {
            latest if !numbers_key(vk) && latest != Self::NOT_REMEMBERED => latest,
            _ => self.number(window),
        }
    }

    /// The number of the latest key dispatched in `window`;
    /// [`NOT_REMEMBERED`](Self::NOT_REMEMBERED) when the window is not
    /// remembered.
    pub fn latest(&self, window: i64) -> u64 {
        self.slots
            .iter()
            .find(|s| s.window.load(Ordering::SeqCst) == window)
            .map_or(Self::NOT_REMEMBERED, |s| s.latest.load(Ordering::SeqCst))
    }
}

impl Default for KeyNumbers {
    fn default() -> Self {
        Self::new()
    }
}

/// Whether a keystroke of key `vk` is numbered among its window's keys (see
/// [`KeyNumbers::for_key`]): every key but Shift, Control and Alt, generic
/// (`0x10`–`0x12`) or left and right (`0xA0`–`0xA5`).
pub const fn numbers_key(vk: u32) -> bool {
    !is_shift_ctrl_or_alt(vk)
}

/// A key number as a keystroke's `callback_params[3]` carries it, to be
/// or-ed with the layout character and the repeat mark.
pub const fn key_number_param(number: u64) -> i64 {
    ((number & KEY_NUMBER_MASK) as i64) << KEY_NUMBER_SHIFT
}

/// The number the Input_Thread gave this keystroke among the keys of its
/// window (see [`KeyNumbers`]); `0` when not numbered, and for every event
/// that is no keystroke.
fn key_number_of(raw: &RawEvent) -> u64 {
    if matches!(raw.event_type, RawEventType::Keyboard) {
        ((raw.callback_params[3] >> KEY_NUMBER_SHIFT) as u64) & KEY_NUMBER_MASK
    } else {
        0
    }
}

/// The Input_Thread's record of the contexts a capture session has
/// introduced, by top-level window handle (DCP-20). A raw event that is to be
/// dispatched in a window whose context the session has not introduced has a
/// `context_switch` into that window dispatched before it, so the context's
/// first action follows its establishment (core CP-17, session-format SF-10).
/// Beside it, the window of the last switch into the window in front, which a
/// foreground change into the same window does not repeat. Kept and read on
/// the Input_Thread only.
#[derive(Debug, Default)]
pub struct ContextIntroductions {
    introduced: std::collections::HashSet<i64>,
    last_switch: i64,
    /// The window whose `context_open` was written last and when, until its
    /// own activation has come.
    last_open: Option<(i64, u64)>,
    /// The recording's steps or pending actions held an entry when this
    /// capture session started: no action of the session is the recording's
    /// first context (DCP-20).
    after_recorded: bool,
}

/// The windows each recording's capture sessions introduced in this run of
/// the app (desktop capture principles DCP-20): a window handle holds while
/// the app runs, so a capture started again in a recording keeps them where
/// the recording still holds an entry in them.
#[derive(Debug, Default)]
pub struct IntroductionsKept {
    windows: std::collections::HashMap<String, std::collections::HashSet<i64>>,
}

impl IntroductionsKept {
    /// The record a capture session in `recording` starts with, `held` the
    /// windows the recording's entries are in (every version of its steps and
    /// the step's pending actions).
    ///
    /// A window stays introduced only where this record holds it for that
    /// recording and the recording still has an entry in it: one that only
    /// discarded actions held takes its switch again.
    pub fn session_for(&mut self, recording: &str, held: &[i64]) -> ContextIntroductions {
        let kept = self.windows.entry(recording.to_string()).or_default();
        kept.retain(|window| held.contains(window));
        ContextIntroductions {
            introduced: kept.clone(),
            ..ContextIntroductions::in_recording(!held.is_empty())
        }
    }

    /// Keep what a session in `recording` introduced, once it has ended.
    pub fn keep(&mut self, recording: &str, session: &ContextIntroductions) {
        self.windows
            .insert(recording.to_string(), session.introduced.clone());
    }
}

impl ContextIntroductions {
    /// The record of a capture session started in a recording that holds
    /// actions already (`holds_actions`) or none yet.
    pub fn in_recording(holds_actions: bool) -> Self {
        Self {
            after_recorded: holds_actions,
            ..Self::default()
        }
    }

    /// A button press in `pressed_root` while `foreground_root` is in front:
    /// whether the press switches into another window, which it does when
    /// the two differ and [`activation_switches`](Self::activation_switches)
    /// writes it. Dispatched at the press, before the press itself, so the
    /// press finds the window introduced and the activation it causes is not
    /// written again.
    pub fn press_switches(&mut self, pressed_root: i64, foreground_root: i64) -> bool {
        pressed_root != foreground_root && self.activation_switches(pressed_root)
    }

    /// A foreground change into `root` that the Input_Thread is to dispatch
    /// as a `context_switch` (a correlated activation, or a click into
    /// another window): whether it is written, which it is unless the last
    /// switch into the window in front named `root` already. Notes `root` as
    /// that window when it is.
    pub fn activation_switches(&mut self, root: i64) -> bool {
        if root == self.last_switch {
            return false;
        }
        self.last_switch = root;
        true
    }

    /// Whether a `context_switch` into `root` is dispatched before `event`,
    /// whose window's top-level window is `root`; noting what `event`
    /// introduces.
    ///
    /// - A `context_switch` or `context_open` (a foreground or window-create
    ///   event) introduces its window and needs no switch; a close introduces
    ///   nothing.
    /// - A press of Shift, Ctrl or Alt the worker drops (DCP-13: every one
    ///   but an Alt marked as pressed alone, which is an action),
    ///   and an event with no window, count for nothing.
    /// - Any other event is an action. The session's first, where it comes
    ///   before any switch or open in a recording that held no action when
    ///   the session started, is in the recording's first context, which
    ///   needs no introduction; one in a window not introduced yet takes
    ///   the switch, and the window is introduced from then on.
    ///
    /// `foreground_root` is the top-level window in front when `event` is
    /// dispatched. A switch into it stands for its activation, which a late
    /// foreground change then does not repeat; a switch into any other window
    /// (an inactive window under a wheel or a drop) leaves the window in
    /// front's activation to be written when it comes.
    pub fn switch_before(&mut self, event: &RawEvent, root: i64, foreground_root: i64) -> bool {
        let switched = self.introduces(event, root);
        if switched && root == foreground_root {
            self.last_switch = root;
        }
        switched
    }

    /// Whether the session has introduced `root`: by a switch or open into
    /// it, or by an action in it.
    pub fn is_introduced(&self, root: i64) -> bool {
        self.introduced.contains(&root)
    }

    fn introduces(&mut self, event: &RawEvent, root: i64) -> bool {
        if root == 0 {
            return false;
        }
        match event.event_type {
            RawEventType::Foreground | RawEventType::WindowCreate => {
                self.introduced.insert(root);
                false
            }
            RawEventType::WindowDestroy | RawEventType::MouseDown | RawEventType::MouseUp => false,
            // It writes no action (DCP-9).
            RawEventType::ValueChange if marks_only(event) => false,
            RawEventType::Keyboard if is_modifier_only_key(&key_name(event)) => false,
            _ => {
                let first = self.introduced.is_empty() && !self.after_recorded;
                self.introduced.insert(root) && !first
            }
        }
    }
}

impl ContextIntroductions {
    /// The `context_open` of the window `root` is written, at `at`: the
    /// activation that follows it at once is the open's own
    /// ([`foreground_switches`](Self::foreground_switches)).
    pub fn note_open(&mut self, root: i64, at: u64) {
        self.last_open = Some((root, at));
    }

    /// A foreground change into `root` at `now` that correlates with an
    /// input: whether it is written as a `context_switch`. Two activations
    /// are cascades (core CP-17) and are not:
    ///
    /// - the one within `FOREGROUND_CORRELATION_MS` after `root`'s
    ///   `context_open`, which is that window's establishment;
    /// - the one the system gives a window the session introduced once the
    ///   window the input went to is gone (`left_behind_gone`,
    ///   [`LeftBehind::gone`]).
    ///
    /// Either way `root` is the window in front from then on. Any other is
    /// written as [`activation_switches`](Self::activation_switches) says.
    pub fn foreground_switches(&mut self, root: i64, now: u64, left_behind_gone: bool) -> bool {
        let behind_its_open = self.last_open.is_some_and(|(opened, at)| {
            opened == root
                && now >= at
                && super::timing::is_correlated(now, at, super::timing::FOREGROUND_CORRELATION_MS)
        });
        if behind_its_open {
            self.last_open = None;
        }
        if behind_its_open || (left_behind_gone && self.introduced.contains(&root)) {
            self.last_switch = root;
            return false;
        }
        self.activation_switches(root)
    }
}

/// Whether a top-level window is on screen for the person: visible and with
/// an area (`rect` is none for a window of no area). A foreground change into
/// a window that is not is no context the person can see or act in, and
/// writes no `context_switch` (DCP-7): Windows puts the shell's own hidden
/// window in front for a moment between Start search and the program it
/// starts (docent#1088).
pub fn shown_on_screen(visible: bool, rect: Option<&WindowRect>) -> bool {
    visible && rect.is_some_and(|r| r.width > 0 && r.height > 0)
}

/// The window that was in front before a foreground change, and the input
/// the change correlates with, as the Input_Thread read them.
#[derive(Debug, Clone, Copy)]
pub struct LeftBehind {
    /// The top-level window that was in front; `0` for none known.
    pub was_in_front: i64,
    /// The top-level window the last low-level input went to.
    pub input_root: i64,
    /// Whether that input was a key the system takes (DCP-14).
    pub input_is_system_key: bool,
    /// Whether the window that was in front is still a shown window.
    pub still_shown: bool,
}

impl LeftBehind {
    /// Whether the foreground change into `root` follows the end of the
    /// window the input went to: that window was in front, the input went to
    /// it, and it is no longer shown (closed, or hidden as a dialog is before
    /// it is destroyed). A key the system takes is the person's own switch
    /// (Alt+Tab, DCP-6) whatever closes beside it.
    pub fn gone(&self, root: i64) -> bool {
        self.was_in_front != 0
            && self.was_in_front != root
            && self.input_root == self.was_in_front
            && !self.input_is_system_key
            && !self.still_shown
    }
}

/// The Input_Thread's record of the windows whose `context_open` it writes
/// (DCP-7). Windows reports a window created before it is shown, so a window
/// created under an input waits here for its first showing, and its open is
/// written then, where the creation and the showing both fall within
/// `WINDOW_LIFECYCLE_CORRELATION_MS` of that one input. A window whose open
/// was written is kept, as it was read at its open, until it is destroyed, so
/// its close is written and no other window's.
#[derive(Debug, Default)]
pub struct WindowOpens {
    /// Windows created under an input and not shown yet, each with that
    /// input's timestamp.
    created: Vec<(i64, u64)>,
    opened: HashMap<i64, OpenedWindow>,
    /// Windows whose open waits behind a press (the left
    /// button is down) and is not dispatched yet.
    held: Vec<i64>,
}

/// What is read when an opened window is destroyed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AtDestroy {
    /// Whether the window has a title, where it is still there to read.
    pub titled_now: Option<bool>,
    /// Whether it is the window in front.
    pub in_front: bool,
    /// Whether the destroy correlates with an input.
    pub correlated: bool,
    /// Whether the scope filters (DCP-5) keep the window's process, as read
    /// at its open, now.
    pub in_scope: bool,
}

/// A window whose `context_open` was written, as it was read at its open. A
/// window that is destroyed can be gone before its destroy event is looked
/// at, and then nothing of it can be read any more.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OpenedWindow {
    /// The window's process.
    pub process_id: u32,
    /// Whether the window had a title.
    pub titled: bool,
    /// Whether the window had an owner.
    pub owned: bool,
}

impl OpenedWindow {
    /// Whether the window's `context_close` is written when it is destroyed
    /// (DCP-7's destroy row): the scope filters keep its process, it is
    /// titled and unowned, not the window in front, and the destroy
    /// correlates with an input.
    pub fn close_is_written(&self, at: AtDestroy) -> bool {
        at.in_scope
            && !self.owned
            && at.titled_now.unwrap_or(self.titled)
            && !at.in_front
            && at.correlated
    }
}

impl WindowOpens {
    /// A top-level window with no parent was created at `now`; `input` is
    /// the timestamp of the last low-level input (`0` for none). Forgets the
    /// windows whose input is past by `now`.
    pub fn created(&mut self, window: i64, input: u64, now: u64) {
        self.created
            .retain(|&(waiting, under)| waiting != window && Self::under(under, now));
        if Self::under(input, now) {
            self.created.push((window, input));
        }
    }

    /// `window` is shown at `now`: whether its `context_open` is written,
    /// which it is at the first showing of a window created under an input
    /// that `now` is still under. The window is then kept as `read` gives it.
    pub fn shown(&mut self, window: i64, now: u64, read: impl FnOnce() -> OpenedWindow) -> bool {
        let Some(at) = self
            .created
            .iter()
            .position(|&(waiting, _)| waiting == window)
        else {
            return false;
        };
        let (_, input) = self.created.swap_remove(at);
        if !Self::under(input, now) || self.opened.contains_key(&window) {
            return false;
        }
        self.opened.insert(window, read());
        true
    }

    /// `window` is destroyed: the window as read at its open, where its
    /// `context_open` was written.
    pub fn destroyed(&mut self, window: i64) -> Option<OpenedWindow> {
        self.created.retain(|&(waiting, _)| waiting != window);
        self.opened.remove(&window)
    }

    /// The open of `window` waits behind a press.
    pub fn hold(&mut self, window: i64) {
        self.held.push(window);
    }

    /// The held opens were dispatched.
    pub fn release_held(&mut self) {
        self.held.clear();
    }

    /// `window` is destroyed: whether its open was still held, and so is
    /// not to be written; it is held no longer.
    pub fn take_held(&mut self, window: i64) -> bool {
        let before = self.held.len();
        self.held.retain(|&held| held != window);
        self.held.len() != before
    }

    /// How many created windows wait for their showing.
    pub fn waiting(&self) -> usize {
        self.created.len()
    }

    fn under(input: u64, now: u64) -> bool {
        input != 0
            && super::timing::is_correlated(
                now,
                input,
                super::timing::WINDOW_LIFECYCLE_CORRELATION_MS,
            )
    }
}

/// The Input_Thread's dispatch of `event`, whose window's top-level window is
/// `root`, while `foreground_root` is in front: where
/// [`ContextIntroductions::switch_before`] says the window needs one, the
/// switch `switch_into` makes for it is sent ahead of the event; then the
/// event.
pub fn dispatch_introducing(
    contexts: &mut ContextIntroductions,
    event: RawEvent,
    root: i64,
    foreground_root: i64,
    switch_into: impl FnOnce(&RawEvent) -> RawEvent,
    mut send: impl FnMut(RawEvent),
) {
    if contexts.switch_before(&event, root, foreground_root) {
        send(switch_into(&event));
    }
    send(event);
}

/// The window handle of the control a value change is about, when the control
/// reported it about itself (its own client object, not a child element and
/// not a scroll bar); `0` otherwise.
fn value_change_control(raw: &RawEvent) -> i64 {
    if matches!(raw.event_type, RawEventType::ValueChange)
        && raw.callback_params[0] == OBJECT_ID_CLIENT
        && raw.callback_params[1] == 0
    {
        raw.window_handle
    } else {
        0
    }
}

/// The element of the control a key was pressed in, where the key's handle
/// settles it; `None` where the key has to be described by focus.
///
/// The handle was read on the keyboard hook, at the key itself, so it does
/// not go stale while the key waits for a worker. It can be wrong in one way:
/// read before the program acted on what came just before the key. So:
///
/// - Under the person's count the control was last confirmed under, nothing
///   the person did can have moved the focus since: the handle stands. While
///   the present can still speak for the key (nothing counted since, its
///   window in front) and names another control, a program moved the focus
///   on its own and the key is described by focus. While no focus change
///   named a part of the control since it was last looked at, the key takes
///   the control's element with no call at all.
/// - A first key under a new count of the person's (a click, Tab, Backspace
///   came before it) is taken on its handle only when the present confirms
///   it: the person did nothing since that can move the focus, and the handle
///   holds the focus now. Otherwise it is described by focus, which names no
///   element once the person has moved on.
///
/// A control is described when it is first confirmed. What the control is (a
/// field of its own, a password field) is looked at again at the first key
/// under each later count of the person's, and at the first key after a
/// program reported a focus change that named a part of the control (a
/// window that came to hold a focusable element reports the one that took
/// the focus that way; see [`focus_names_a_part`]). Any other focus change a
/// program reports says nothing about the control and asks for no look: a
/// look waits on the program, and a key that waits while the person presses
/// Enter finds its dialog gone. A control that is gone at the second look
/// leaves the key to the description by focus, except a key that enters no
/// text under the person's count the control was last looked at under, which
/// stays on the control. The control is described again when what it is
/// changed, or, at a new count of the person's, when the title of its window
/// did (the description names the window).
///
/// Each call to the backend is noted in `timing` as a step of its own, for
/// the capture timings.
fn settle_key_on_its_control<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    controls: &mut HashMap<i64, KnownControl>,
    timing: &mut Timing,
) -> Option<ElementDescription> {
    let control = key_control(raw);
    if control == 0 || raw.focus_epoch == 0 {
        return None;
    }
    let person = raw.focus_epoch >> 32;
    let epoch_now = timing.timed(Step::SettleFocusCount, || backend.focus_epoch());
    let confirmed_under = controls.get(&control).map(|k| k.epoch);
    let same_person = confirmed_under.is_some_and(|epoch| epoch >> 32 == person);
    if same_person {
        let present_speaks = epoch_now == raw.focus_epoch
            && timing.timed(Step::SettleForeground, || {
                backend.is_foreground_window(raw.window_handle)
            });
        if present_speaks
            && timing.timed(Step::SettleFocusedControl, || backend.focused_control()) != control
        {
            return None;
        }
        // Nothing the person did, and no focus change that named a part of
        // the control, since it was last looked at: it is what it was. A
        // window that holds other elements is left to the description by
        // focus whatever was reported.
        if let Some(known) = controls.get(&control) {
            if known.element.is_none() || known.part_focus == key_part_focus(raw) {
                return known.element.clone();
            }
        }
    } else if person_moved_focus_between(raw, epoch_now)
        || timing.timed(Step::SettleFocusedControl, || backend.focused_control()) != control
    {
        return None;
    }
    // The person did something since the control was last looked at (ticked
    // a box), or a program reported a focus change that named a part of it
    // (a page that finished loading and focused one of its fields). What the
    // control is may have changed with nothing else about it changing, so
    // that is looked at again, which needs no description. The description is
    // kept while the control is what it was and, at a new count of the
    // person's, its window is titled as it was.
    let title = if same_person {
        None
    } else {
        Some(timing.timed(Step::SettleTitle, || {
            backend.window_title(raw.window_handle)
        }))
    };
    if let Some(known) = controls
        .get_mut(&control)
        .filter(|k| title.as_ref().is_none_or(|t| *t == k.title))
    {
        let nature = match &known.element {
            Some(element) => ControlNature::Own {
                password: element.element_type.as_deref() == Some("password"),
            },
            None => ControlNature::Shared,
        };
        match timing.timed(Step::SettleNature, || backend.control_nature(control)) {
            // The control closed before it could be looked at again. Under a
            // new count of the person's nothing is known of it. Under the
            // count it was last looked at under, the person did nothing in
            // between and the key was pressed in it: a key that enters no
            // text stays on it, since what the control had become cannot put
            // a character on record. A key that enters text does not: nothing
            // shows the control had not become a password field.
            ControlNature::Gone => {
                return if same_person && !enters_text_in_password_field(raw, &key_name(raw)) {
                    known.element.clone()
                } else {
                    None
                };
            }
            now if now == nature => {
                known.epoch = raw.focus_epoch;
                known.part_focus = key_part_focus(raw);
                return known.element.clone();
            }
            _ => {}
        }
    }
    let title = title.unwrap_or_else(|| {
        timing.timed(Step::SettleTitle, || {
            backend.window_title(raw.window_handle)
        })
    });
    let known = KnownControl {
        element: None,
        epoch: raw.focus_epoch,
        part_focus: key_part_focus(raw),
        title,
    };
    timing.timed(Step::SettleDescribe, || {
        describe_and_note_control(backend, controls, control, known)
    })
}

/// Describe the control with window handle `control` and note it as `known`
/// says, with the description; the element it is, `None` for a window that
/// holds other elements and for a control gone, which is not noted.
fn describe_and_note_control<B: AccessibilityBackend>(
    backend: &B,
    controls: &mut HashMap<i64, KnownControl>,
    control: i64,
    known: KnownControl,
) -> Option<ElementDescription> {
    let element = match backend.describe_control(control) {
        ControlLook::Own(element) => Some(*element),
        ControlLook::Shared => None,
        ControlLook::Gone => return None,
    };
    if controls.len() >= KNOWN_CONTROLS_MAX {
        controls.clear();
    }
    controls.insert(
        control,
        KnownControl {
            element: element.clone(),
            ..known
        },
    );
    element
}

/// How long the look ahead of the keys waits for the focused control's
/// window to answer before it leaves the control to its first key (see
/// [`AccessibilityBackend::answers_promptly`]).
pub const PROMPT_ANSWER_MS: u32 = 50;

/// A [`KnownControl::part_focus`] no keystroke carries: a control looked at
/// ahead of its keys has what it is looked at again, with no description, at
/// its first key.
const LOOKED_AT_AHEAD: i64 = i64::MIN;

/// Look at the control that holds the keyboard focus now, ahead of any key
/// typed into it ([`WorkerMessage::LookAtFocus`]), and note it under the
/// focus epoch read before the look: a key under the same count of the
/// person's takes it as [`settle_key_on_its_control`] takes a control it
/// looked at itself, after one look at what the control is
/// ([`LOOKED_AT_AHEAD`]), which needs no description. A control already
/// known, a platform that counts no focus changes (whose keys are never
/// settled on their control) and no focused control leave nothing to do;
/// nor does a control of the excluded process (`excluded_pid`), or one whose
/// window does not answer promptly
/// ([`AccessibilityBackend::answers_promptly`]): no key waits on this look,
/// and the control's first key looks at it itself.
fn look_at_focused_control<B: AccessibilityBackend>(
    backend: &B,
    controls: &mut HashMap<i64, KnownControl>,
    excluded_pid: u32,
    timings: &Timings,
) {
    let mut timing = timings.start(Subject::LookAhead);
    let look = look_and_time(backend, controls, excluded_pid, &mut timing);
    timing.ended(look);
    timing.keep();
}

/// [`look_at_focused_control`], each wait noted on `timing`; how the look
/// ended.
fn look_and_time<B: AccessibilityBackend>(
    backend: &B,
    controls: &mut HashMap<i64, KnownControl>,
    excluded_pid: u32,
    timing: &mut Timing,
) -> Look {
    let started = timing.mark();
    let epoch = backend.focus_epoch();
    timing.took(Step::FocusCount, started);
    if epoch == 0 {
        return Look::NoFocusCount;
    }
    let started = timing.mark();
    let control = backend.focused_control();
    timing.took(Step::FocusedControl, started);
    if control == 0 {
        return Look::NoFocusedControl;
    }
    if controls.contains_key(&control) {
        return Look::Known;
    }
    let started = timing.mark();
    let window = backend.root_window_handle(control);
    timing.took(Step::Root, started);
    if excluded_pid != 0 {
        let started = timing.mark();
        let process = backend.process_id_of(window);
        timing.took(Step::Process, started);
        if process == excluded_pid {
            return Look::OwnProcess;
        }
    }
    let started = timing.mark();
    let answers = backend.answers_promptly(control);
    timing.took(Step::Answer, started);
    if !answers {
        return Look::NoAnswer;
    }
    let started = timing.mark();
    let title = backend.window_title(window);
    timing.took(Step::Title, started);
    let started = timing.mark();
    describe_and_note_control(
        backend,
        controls,
        control,
        KnownControl {
            element: None,
            epoch,
            part_focus: LOOKED_AT_AHEAD,
            title,
        },
    );
    timing.took(Step::Describe, started);
    // A control gone when it was described is not noted.
    if controls.contains_key(&control) {
        Look::Described
    } else {
        Look::Gone
    }
}

/// One description less waits in the worker's queue. A description sent to
/// the worker directly was not counted, so the count stops at zero.
fn uncount_description(queue_len: &AtomicU64) {
    let mut waiting = queue_len.load(Ordering::SeqCst);
    while waiting > 0 {
        match queue_len.compare_exchange_weak(
            waiting,
            waiting - 1,
            Ordering::SeqCst,
            Ordering::SeqCst,
        ) {
            Ok(_) => break,
            Err(now) => waiting = now,
        }
    }
}

/// The element a focus change a program reported names
/// ([`WorkerMessage::DescribeFocus`]), with the top-level window it is in;
/// `None` where it is not described: its window does not answer promptly
/// ([`AccessibilityBackend::answers_promptly`]), or the accessibility
/// interfaces give no element for the report and the focused element cannot
/// stand in for it. The focused element is the report's only while the
/// window is in front and the focus epoch is still `epoch`, read before and
/// after the description.
fn describe_focus_change<B: AccessibilityBackend>(
    backend: &B,
    window: i64,
    object: i64,
    child: i64,
    epoch: u64,
) -> Option<(i64, ElementDescription)> {
    if !backend.answers_promptly(window) {
        return None;
    }
    let root = match backend.root_window_handle(window) {
        0 => window,
        root => root,
    };
    let stands = || backend.focus_epoch() == epoch && backend.is_foreground_window(window);
    // Made for the keys, which give it up after a short while
    // ([`FocusLooks::WAIT`]): with the typing worker's short wait on the
    // window's search.
    let element = backend.bounded_for_focus(|| {
        backend
            .describe_focus_event(window, object, child)
            .or_else(|| {
                // The desktop itself names no control and takes no key.
                if !stands() || backend.focused_is_desktop() {
                    return None;
                }
                backend.focused_element().filter(|_| stands())
            })
    })?;
    Some((root, element))
}

/// The element remembered for `raw`'s window and focus epoch, if any. Epoch
/// `0` (a platform that does not count focus changes) remembers nothing.
fn remembered_focus<'a>(
    typing_focus: &'a Option<TypingFocus>,
    raw: &RawEvent,
    context_id: Option<i64>,
) -> Option<&'a TypingFocus> {
    typing_focus.as_ref().filter(|f| {
        raw.focus_epoch != 0 && f.epoch == raw.focus_epoch && f.context_id == context_id
    })
}

/// What [`describe_focused_for`] found in the event's window.
struct FocusedNow {
    /// The focused element; `None` when the window gave none (the query
    /// failed or timed out).
    element: Option<ElementDescription>,
    /// No focus change at all was counted since the event's dispatch: the
    /// element is the event's.
    focus_stands: bool,
    /// The person clicked or pressed a focus-moving key since the event: the
    /// element is, as far as anyone can tell, not the event's.
    person_moved_focus: bool,
    /// A program reported a focus or foreground change since the event's
    /// dispatch: the element can be the one the focus moved to.
    reported_change: bool,
}

/// Describe the focused element for a keystroke or value change of
/// `raw.window_handle`, now, and mark it on the backend.
///
/// `None` when that window is not in front any more (it closed, or the person
/// left it): the focused element is then some other window's.
fn describe_focused_for<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    mark_seq: &mut u64,
    marked_identity: &mut FieldIdentity,
) -> Option<FocusedNow> {
    let epoch_before = backend.focus_epoch();
    if !backend.is_foreground_window(raw.window_handle) {
        return None;
    }
    let element = backend.focused_element_marked().map(|mut element| {
        element.identity = FieldIdentity::after(*marked_identity, backend.same_as_marked_before());
        element
    });
    *mark_seq += 1;
    *marked_identity = element
        .as_ref()
        .map(|element| element.identity)
        .unwrap_or_default();
    let epoch_after = backend.focus_epoch();
    if !backend.is_foreground_window(raw.window_handle) {
        return None;
    }
    // The focus is checked across the read of the element only: the rest of
    // its description is read after, of the element marked, so a focus that
    // moves while a large window is searched leaves the key its field.
    let element = element.map(|first| {
        let whole = backend.settle_marked(first.clone());
        made_whole(first, whole)
    });
    let counted = raw.focus_epoch != 0;
    Some(FocusedNow {
        element,
        focus_stands: counted && epoch_before == raw.focus_epoch && epoch_after == raw.focus_epoch,
        person_moved_focus: counted && person_moved_focus_between(raw, epoch_after),
        reported_change: counted
            && (program_half(epoch_before) != program_half(raw.focus_epoch)
                || program_half(epoch_after) != program_half(raw.focus_epoch)),
    })
}

/// The description of a keystroke's field from its two reads: `first`, read
/// while the worker checked the focus, and `whole`, read of the same element
/// after. The second read cannot make the field less sensitive nor move it to
/// another program: the field is a password field if either read says so,
/// its program and identity are the first read's, and the key carries the
/// first read's field facts (its name and id), which the storage judges the
/// field's sensitivity by too, and a name or id only the first read gave is
/// kept. A second read that found no element any more (no path, or its own
/// kind unknown, where the first had them) reads nothing, and the first
/// description stands.
fn made_whole(first: ElementDescription, mut whole: ElementDescription) -> ElementDescription {
    let own_kind_unknown = whole.tag == "Unknown"
        || whole.selector == "Unknown"
        || whole.selector.ends_with(" > Unknown");
    let gone = whole.selector.is_empty() || (own_kind_unknown && first.tag != "Unknown");
    if gone && !first.selector.is_empty() {
        let mut first = first;
        if whole.element_type.as_deref() == Some("password") {
            as_password_field(&mut first);
        }
        return first;
    }
    if first.element_type.as_deref() == Some("password") {
        as_password_field(&mut whole);
    }
    // A name or id the second read lost is the first read's: the storage
    // judges a field's sensitivity by them, a typed value's too.
    if whole.id.is_none() {
        whole.id = first.id.clone();
    }
    if whole.provider_name().is_none() {
        whole.raw_name = first.provider_name().map(str::to_string);
    }
    let facts = FieldFacts::of(&first);
    if facts != FieldFacts::of(&whole) && !whole.moved_from.contains(&facts) {
        whole.moved_from.push(facts);
    }
    whole.provided_by = first.provided_by;
    whole.identity = first.identity;
    whole
}

/// The description of a keystroke whose element cannot be described: its
/// window's title as the name, no selector.
fn undescribed_element<B: AccessibilityBackend>(raw: &RawEvent, backend: &B) -> ElementDescription {
    ElementDescription {
        tag: "Unknown".to_string(),
        id: None,
        name: Some(backend.window_title(raw.window_handle)),
        role: None,
        element_type: None,
        text: None,
        selector: String::new(),
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------
// Event processing
// ---------------------------------------------------------------------------

/// An event's context, its top-level window, and that window's rectangle: as
/// the Input_Thread read them at the input where it did, so a window closed
/// or moved since changes neither; read now otherwise.
fn window_of<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
) -> (Option<i64>, Option<WindowRect>) {
    match &raw.window_at_input {
        Some(window) => (Some(window.root), window.rect.clone()),
        None if raw.window_handle != 0 => {
            let root = backend.root_window_handle(raw.window_handle);
            (
                Some(if root != 0 { root } else { raw.window_handle }),
                backend.window_rect(raw.window_handle),
            )
        }
        None => (None, None),
    }
}

/// Process a single raw event, performing accessibility queries and emitting
/// the appropriate `ActionEvent`.
fn process_raw_event<B: AccessibilityBackend>(
    _worker_index: usize,
    raw: &RawEvent,
    backend: &B,
    action_sender: &mpsc::Sender<ActionEvent>,
    excluded_pid: &Arc<AtomicU32>,
    state: &mut WorkerState,
    pending: &SharedPendingBuffers,
) {
    // PID exclusion check — discard events from the excluded process.
    let excl = excluded_pid.load(Ordering::SeqCst);
    if excl != 0 && raw.process_id == excl {
        // A key discarded here went down all the same: it is taken into the
        // accents that wait, and nothing is written for it.
        if matches!(raw.event_type, RawEventType::Keyboard) {
            let _ = key_as_named(raw, backend, state);
        }
        return;
    }

    // Each keystroke and value change is measured while the timings are on.
    state.timing = match raw.event_type {
        RawEventType::Keyboard => state.timings.start(Subject::Key),
        RawEventType::ValueChange => state.timings.start(Subject::ValueChange),
        _ => Timing::default(),
    };
    let window_started = state.timing.mark();

    // The action's context is its top-level window, and its rectangle that
    // window's (see `window_of`).
    let (context_id, window_rect) = window_of(raw, backend);
    state.timing.took(Step::Window, window_started);

    // The typing in a field has ended: its `type` goes out ahead of this
    // event's action. The dispatcher tells the typing worker the same when
    // the event is another worker's.
    if ends_typing(raw) {
        let started = state.timing.mark();
        lock_buffers(pending).flush_pending_type_only(action_sender);
        state.timing.took(Step::Buffers, started);
        if is_pointer_press(raw) {
            if let Some(key) = state.last_key.as_mut() {
                key.pointer_after = true;
            }
        }
    }
    match &raw.event_type {
        RawEventType::Click => {
            handle_click(
                raw,
                backend,
                action_sender,
                context_id,
                false,
                window_rect.clone(),
                &mut state.file_pick,
                &state.named_presses,
                pending,
            );
        }
        RawEventType::RightClick => {
            handle_click(
                raw,
                backend,
                action_sender,
                context_id,
                true,
                window_rect.clone(),
                &mut state.file_pick,
                &state.named_presses,
                pending,
            );
        }
        RawEventType::ValueChange => {
            let described = handle_value_change(
                raw,
                backend,
                action_sender,
                context_id,
                pending,
                state,
                window_rect.clone(),
            );
            // A value change arrived — pending keys will be superseded by the
            // type event when it flushes. Clear them now. A value change whose
            // element could not be described supersedes nothing: the keys are
            // then the only record of the typing.
            if described {
                let started = state.timing.mark();
                lock_buffers(pending).clear_keys();
                state.timing.took(Step::Buffers, started);
            }
            std::mem::take(&mut state.timing).keep();
        }
        RawEventType::Selection => {
            handle_selection(
                raw,
                backend,
                action_sender,
                context_id,
                pending,
                state,
                window_rect.clone(),
            );
        }
        RawEventType::Keyboard => {
            handle_keyboard(
                raw,
                backend,
                action_sender,
                context_id,
                pending,
                state,
                window_rect.clone(),
            );
            std::mem::take(&mut state.timing).keep();
        }
        RawEventType::Foreground => {
            handle_foreground(raw, backend, action_sender, context_id, window_rect.clone());
        }
        RawEventType::WindowCreate => {
            // The executable path is the documented `source` for desktop
            // context lifecycle actions, read as a switch's is: a window can
            // close before a worker gets to its open. An empty read is written
            // as a `None` source below.
            let process = event_process(raw, backend);
            let _ = action_sender.send(ActionEvent {
                timestamp: raw.timestamp,
                context_id,
                capture_mode: CaptureMode::Accessibility,
                frame_src: None,
                window_rect: window_rect.clone(),
                preferred_languages: preferred_languages(),
                sequence_id: Some(raw.sequence_id),
                payload: ActionPayload::ContextOpen {
                    // The pipeline does not observe which window caused this
                    // create — null is the honest value, never a self-reference.
                    opener_context_id: None,
                    source: if process.is_empty() {
                        None
                    } else {
                        Some(process)
                    },
                },
            });
        }
        RawEventType::WindowDestroy => {
            let _ = action_sender.send(ActionEvent {
                timestamp: raw.timestamp,
                context_id,
                capture_mode: CaptureMode::Accessibility,
                frame_src: None,
                window_rect: window_rect.clone(),
                preferred_languages: preferred_languages(),
                sequence_id: Some(raw.sequence_id),
                payload: ActionPayload::ContextClose {
                    window_closing: true,
                },
            });
        }
        RawEventType::Scroll => {
            let is_horizontal = raw.callback_params[0] == 1;
            let modifiers = modifiers_of(raw, backend);
            let mut buffers = lock_buffers(pending);
            // The scroll held settled before this wheel event where the person
            // left the debounce between the two, however late this worker gets
            // to them (a busy typing worker): it is written first, on its own.
            // Input times decide, never the time this worker reads them.
            let settled = buffers.scroll_acc.last_timestamp().is_some_and(|last| {
                super::timing::debounce_elapsed(
                    raw.timestamp,
                    last,
                    super::timing::SCROLL_DEBOUNCE_MS,
                )
            });
            // A change in the keys held ends the scroll too (#1096): each
            // scroll states the keys held at all of its wheel events.
            let keys_changed = buffers.scroll_acc.last_timestamp().is_some()
                && buffers
                    .scroll_modifiers
                    .as_ref()
                    .is_some_and(|held| *held != modifiers);
            if settled || keys_changed {
                buffers.write_scroll(u64::MAX, raw.timestamp, action_sender);
            }
            buffers.scroll_acc.push(RawScrollEvent {
                timestamp: raw.timestamp,
                delta_x: if is_horizontal { raw.scroll_delta } else { 0.0 },
                delta_y: if is_horizontal { 0.0 } else { raw.scroll_delta },
            });
            buffers.scroll_sequence_id = Some(raw.sequence_id);
            buffers.scroll_window = (context_id, window_rect.clone());
            buffers.scroll_point = Some((raw.screen_x, raw.screen_y));
            buffers.scroll_process = raw.process_id;
            buffers.scroll_modifiers = Some(modifiers);
        }
        RawEventType::DragStart { source_coords: _ } => {
            handle_drag_start(
                raw,
                backend,
                action_sender,
                context_id,
                &mut state.last_drag_element,
                window_rect.clone(),
                &state.named_presses,
            );
        }
        RawEventType::Drop { source_coords: _ } => {
            handle_drop(
                raw,
                backend,
                action_sender,
                context_id,
                &mut state.last_drag_element,
                window_rect.clone(),
                &state.named_presses,
            );
        }
        RawEventType::MouseDown | RawEventType::MouseUp => {
            // MouseDown/MouseUp are handled by the Input_Thread for drag
            // detection. Workers should not receive them directly — ignore.
        }
    }
}

// ---------------------------------------------------------------------------
// Click handling
// ---------------------------------------------------------------------------

/// A file selected in a file dialog's item view, as the dialog showed it at
/// the click that selected it.
#[derive(Debug, Clone)]
struct FilePick {
    dialog_type: String,
    file_path: String,
    source: String,
    context_id: Option<i64>,
    window_rect: Option<WindowRect>,
}

/// The file a click in a file dialog's item view selected, read from the
/// dialog while it is open: the click landed on an item (its element is, or
/// sits inside, a `ListItem`), and the dialog's File name field holds that
/// item's name, which selecting a file puts there and selecting a folder does
/// not. `None` for any other click, and when the dialog cannot be read.
fn read_file_pick<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    element: &ElementDescription,
    context_id: Option<i64>,
    window_rect: &Option<WindowRect>,
) -> Option<FilePick> {
    // Only a click on a list item reads the dialog, so other clicks cost no
    // accessibility query here.
    let items: Vec<&str> = element
        .own_path()
        .split(" > ")
        .filter_map(|segment| segment.strip_prefix("ListItem:"))
        .collect();
    if items.is_empty() {
        return None;
    }
    let pick = read_file_dialog(raw, backend, context_id, window_rect)?;
    // `file_path` is the dialog's directory and File name joined with a
    // backslash, or the File name alone (the backend's read); `rsplit` always
    // yields a first piece.
    let file_name = pick.file_path.rsplit('\\').next()?;
    if file_name.is_empty() || !items.contains(&file_name) {
        return None;
    }
    Some(pick)
}

/// The file dialog `raw`'s window is in, as the mouse hook read it at the
/// click's release where it did, else as the backend reads it now, with the
/// opening application and the click's context: `None` when the window is in
/// no file dialog or no File name could be read.
fn read_file_dialog<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    context_id: Option<i64>,
    window_rect: &Option<WindowRect>,
) -> Option<FilePick> {
    // A read the mouse hook made at the click's release (DCP-6) stands for
    // the dialog as it was, which the release may have closed by now.
    let (dialog_type, file_path) = match raw.file_dialog_at_input.clone() {
        Some(read) => read,
        None => backend.read_file_dialog_path(raw.window_handle)?,
    };
    Some(FilePick {
        dialog_type,
        file_path,
        // The process outlives a dialog that has closed, whose window no
        // longer names it.
        source: backend
            .process_name_of(raw.process_id)
            .unwrap_or_else(|| backend.process_name(raw.window_handle)),
        context_id,
        window_rect: window_rect.clone(),
    })
}

/// The mode an element is written under (DCP-3): accessibility for a
/// specific control, coordinate for a window or a generic pane, whose
/// identity claims are then stripped.
fn in_its_mode(mut element: ElementDescription) -> (CaptureMode, ElementDescription) {
    if element.tag == "Window" || element.tag == "Pane" {
        strip_identity_claims(&mut element);
        (CaptureMode::Coordinate, element)
    } else {
        (CaptureMode::Accessibility, element)
    }
}

/// Whether an element described for `raw` is in the recording's scope
/// (DCP-14). The scope filters judged the event's process, and an element
/// that process provides with it. An element another process provides (the
/// focus moved on or the window at the point changed while the event
/// waited, or the event's window holds a window of another process) is in
/// scope only where the filters keep that process, asked now; one whose
/// provider named no process was judged by no filter. A description that
/// states no provider (a stand-in, or a platform that states none) is taken
/// as the event's.
fn in_scope<B: AccessibilityBackend>(
    raw: &RawEvent,
    element: &ElementDescription,
    backend: &B,
) -> bool {
    process_in_scope(raw.process_id, element, backend)
}

/// [`in_scope`] for an element read for input of process `process_id`.
fn process_in_scope<B: AccessibilityBackend>(
    process_id: u32,
    element: &ElementDescription,
    backend: &B,
) -> bool {
    match element.provided_by {
        None => true,
        Some(from) if from.process_id == 0 => false,
        Some(from) if from.process_id == process_id => true,
        Some(from) => backend.scope_keeps_process(from.process_id, from.window),
    }
}

/// Whether an element described for `raw` is in another top-level window
/// than `context_id`, the event's, of another process than the event's: not
/// the element the event's window reported, whatever the scope filters say
/// of that process (DCP-14).
fn in_another_process_s_window<B: AccessibilityBackend>(
    raw: &RawEvent,
    element: &ElementDescription,
    context_id: Option<i64>,
    backend: &B,
) -> bool {
    in_another_process_s_window_of(raw.process_id, element, context_id, backend)
}

/// [`in_another_process_s_window`] for input of process `process_id`.
fn in_another_process_s_window_of<B: AccessibilityBackend>(
    process_id: u32,
    element: &ElementDescription,
    context_id: Option<i64>,
    backend: &B,
) -> bool {
    element.provided_by.is_some_and(|from| {
        from.window != 0
            && Some(from.window) != context_id
            && backend.process_id_of(from.window) != process_id
    })
}

/// The element at the input's point, described by the worker now; `None`
/// where nothing resolved there (the window may have closed) or what
/// resolved is outside the recording's scope ([`in_scope`]), for which
/// [`nothing_at_point`] gives the coordinate-mode stand-in.
fn described_at_point<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
) -> Option<ElementDescription> {
    let mut element = backend.element_at_point(raw.screen_x, raw.screen_y)?;
    if !in_scope(raw, &element, backend) {
        return None;
    }
    stamp_described_after(&mut element, raw.timestamp);
    Some(element)
}

/// Whether the top-level window that holds the input's point now is another
/// than the one the input came in, as the Input_Thread read it. Unknown on
/// either side reads as the same window.
fn another_window_at_point<B: AccessibilityBackend>(raw: &RawEvent, backend: &B) -> bool {
    let Some(input_root) = raw.window_at_input.as_ref().map(|w| w.root) else {
        return false;
    };
    let now = backend.root_window_at_point(raw.screen_x, raw.screen_y);
    input_root != 0 && now != 0 && now != input_root
}

/// The coordinate-mode stand-in for a point where nothing of the input's
/// window resolved (DCP-3), named by that window's title: as read at the
/// input where it was, else from the input's own handle now.
fn nothing_at_point<B: AccessibilityBackend>(raw: &RawEvent, backend: &B) -> ElementDescription {
    let title = raw
        .window_title
        .clone()
        .unwrap_or_else(|| backend.window_title(raw.window_handle));
    coordinate::fallback_element(&title, raw.screen_x, raw.screen_y)
}

#[allow(clippy::too_many_arguments)]
fn handle_click<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    is_right_click: bool,
    window_rect: Option<WindowRect>,
    file_pick: &mut Option<FilePick>,
    presses: &NamedPresses,
    pending: &SharedPendingBuffers,
) {
    // The pick belongs to the click just before this one (the pool routes a
    // double-click's second click to the first click's worker).
    let previous_pick = file_pick.take();

    // Priority chain for element resolution:
    // 1. Pre-captured element, described at the press within the hook's
    //    budget (DCP-1), before the press took effect
    // 2. Worker's own ElementFromPoint query, where the window clicked
    //    still holds the point
    // 3. Otherwise the coordinate-mode stand-in, named by the title read at
    //    the click
    // Emitted verbatim in screen space (physical pixels) — the same values the
    // hook observed, and the same values a coordinate-mode selector encodes.
    // Window-relative coordinates land only under new named fields (issue #141).
    let (screen_x, screen_y) = (raw.screen_x as f64, raw.screen_y as f64);
    let modifiers = modifiers_of(raw, backend);
    let held = held_at(raw, backend, presses);
    let click_on = |capture_mode, element: ElementDescription| ActionEvent {
        timestamp: raw.timestamp,
        context_id,
        capture_mode,
        frame_src: None,
        window_rect: window_rect.clone(),
        preferred_languages: preferred_languages(),
        sequence_id: Some(raw.sequence_id),
        payload: if is_right_click {
            ActionPayload::RightClick {
                x: screen_x,
                y: screen_y,
                modifiers: modifiers.clone(),
                held: held.clone(),
                element,
            }
        } else {
            ActionPayload::Click {
                x: screen_x,
                y: screen_y,
                modifiers: modifiers.clone(),
                held: held.clone(),
                element,
            }
        },
    };

    let mut settling = false;
    let (capture_mode, element_desc) = if let Some(ref pre) = raw.pre_captured_element {
        if in_scope(raw, pre, backend) {
            // The pre-capture described the element pressed — use it, with
            // the names the search of its window allows (the pre-capture,
            // which the hook waits on, runs none). The search can outlast
            // the click's step: the click as it stands without those names
            // is left where a commit or a stop finds it meanwhile
            // ([`PendingBuffers::click_in_hand`]).
            let mut unnamed = pre.clone();
            // Described at the input, while the hook waited on it.
            unnamed.described_after_ms = Some(0);
            let (mode, unnamed) = in_its_mode(unnamed);
            lock_buffers(pending).click_in_hand = Some(click_on(mode, unnamed));
            settling = true;
            let mut el = backend.settle_names(pre.clone(), raw.screen_x, raw.screen_y);
            el.described_after_ms = Some(0);
            in_its_mode(el)
        } else {
            // What was at the input's point is outside the recording's
            // scope, and the point is not described again.
            (CaptureMode::Coordinate, nothing_at_point(raw, backend))
        }
    } else {
        // No pre-captured element — query from the worker, unless another
        // top-level window holds the point by now (the window clicked closed
        // or moved away): what shows there is not what the person clicked
        // (DCP-13).
        let described = if another_window_at_point(raw, backend) {
            None
        } else {
            described_at_point(raw, backend)
        };
        match described {
            Some(el) => in_its_mode(el),
            None => (CaptureMode::Coordinate, nothing_at_point(raw, backend)),
        }
    };

    // A click whose step closed while its names were settled was written
    // there, without them: nothing more is written for it.
    if settling && lock_buffers(pending).click_in_hand.take().is_none() {
        return;
    }
    let _ = action_sender.send(click_on(capture_mode, element_desc.clone()));

    // Only a left click confirms or selects in a file dialog: a right or
    // middle press reads no dialog.
    if is_right_click || is_middle_button_click(raw) {
        return;
    }

    // File dialog proxy (DCP-6), confirmed one of two ways. A click on a
    // button named "Save" or "Open": the dialog as the mouse hook read it
    // while it held the button's release, before the release could close it;
    // else as it is now.
    let pick = if is_file_dialog_confirm_button(&element_desc) {
        read_file_dialog(raw, backend, context_id, &window_rect)
    } else if completes_double_click(raw) {
        // A double-click on a file in the item view: its second press closes
        // the dialog, often before this click is processed, so the dialog
        // was read at the first click, which selected the file.
        previous_pick
    } else {
        *file_pick = read_file_pick(raw, backend, &element_desc, context_id, &window_rect);
        None
    };
    if let Some(pick) = pick {
        // An Open dialog's text can leave out the file's extension; the file
        // it names is recorded where exactly one does. A Save's text names
        // the file to be written, which a file already displayed under the
        // same text is not, so it is recorded as shown (DCP-13).
        let file_path = if pick.dialog_type == "open" {
            backend
                .file_on_disk(&pick.file_path)
                .unwrap_or(pick.file_path)
        } else {
            pick.file_path
        };
        let _ = action_sender.send(ActionEvent {
            timestamp: raw.timestamp,
            context_id: pick.context_id,
            capture_mode: CaptureMode::Accessibility,
            frame_src: None,
            window_rect: pick.window_rect,
            preferred_languages: preferred_languages(),
            sequence_id: Some(raw.sequence_id),
            payload: ActionPayload::FileDialog {
                dialog_type: pick.dialog_type,
                file_path,
                source: pick.source,
            },
        });
    }
}

// ---------------------------------------------------------------------------
// Value-change handling (type coalescing)
// ---------------------------------------------------------------------------

fn handle_value_change<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    pending: &SharedPendingBuffers,
    state: &mut WorkerState,
    window_rect: Option<WindowRect>,
) -> bool {
    // A value change with no key in its window in the second before it marks
    // the field that has the focus, and writes nothing (DCP-7, DCP-9). It is
    // left out of the timings: its trace would be new.
    if marks_only(raw) {
        state.timing.leave_out();
        mark_focused_field(raw, backend, context_id, state);
        return false;
    }
    // Backend (UIA) calls happen BEFORE taking the buffer lock.
    //
    // The value is read from the focused element now, so that element has to
    // be the one the value change belongs to: the element its keystrokes were
    // recorded on. The value change is dispatched only behind a keystroke of
    // its own window, and that keystroke was processed before it.
    let last_key = state
        .last_key
        .as_ref()
        .filter(|k| k.context_id == context_id);
    // A value change behind a key pressed with a menu open, or behind a
    // pointer press that came after the key, marks its field: the menu
    // command or the press is the person's action, the change its effect.
    // The commit of a composition pending on the field is the field's typing,
    // whatever press came after its keys (DCP-9, text an input method
    // commits).
    let commits = commits_composition(raw);
    let pointer_after = !commits && last_key.is_some_and(|k| k.pointer_after);
    let marks_field = pointer_after || (!commits && last_key.is_some_and(|k| k.in_menu));
    // The keystroke was recorded on its control: its value change is the one
    // that control reports about itself, and the value is read from the
    // control, whatever holds the focus by now. A value change from anywhere
    // else in the window says nothing about the keystroke and is passed over;
    // behind a pointer press, one from the control that holds the focus
    // marks the field that has it.
    //
    // The commit of a composition comes with its control named, also once
    // the latest key is another window's (the person typed elsewhere before
    // the program committed, docent#1113): it is read from that control as
    // the control was described at its keys.
    let of_this_window = last_key.is_some();
    let commit_control = Some(value_change_control(raw))
        .filter(|c| commits && !of_this_window && *c != 0 && state.controls.contains_key(c));
    if let Some(key_control) = last_key
        .map(|k| k.control)
        .filter(|c| *c != 0)
        .or(commit_control)
    {
        if value_change_control(raw) != key_control {
            if pointer_after && value_change_control(raw) == backend.focused_control() {
                mark_focused_field(raw, backend, context_id, state);
            }
            return false;
        }
        // A combo box's own edit field showing the item an arrow key chose:
        // the key's `select` is the record (see `handle_selection`).
        if last_key.is_some_and(|k| {
            !k.enters_text && state.select_shown_in == Some((key_control, k.number))
        }) {
            return false;
        }
        let Some(mut element) = state
            .controls
            .get(&key_control)
            .and_then(|known| known.element.clone())
        else {
            return false;
        };
        // A carried value is taken only where the control's description at
        // the latest key and the event's own answer both read no password
        // field; an event that answers a password field makes the value change
        // a password field's (DCP-11).
        let mut is_password = element.element_type.as_deref() == Some("password");
        let carried = if is_password {
            FromEvent::Nothing
        } else {
            carried_for(last_key, backend)
        };
        // With no event to carry it, the field is asked whether it is a
        // password field now, before its value is read: a program may have
        // made it one after it was described (DCP-11). The ask is timed with
        // the read, so a field that answers it is one fills no value step, as
        // a masked field fills none.
        let asked = !is_password && !matches!(carried, FromEvent::Password | FromEvent::Value(_));
        let ask_started = state.timing.mark();
        let password_now = asked && backend.control_is_password(key_control);
        if matches!(carried, FromEvent::Password) || password_now {
            as_password_field(&mut element);
            remember_as_password_field(&mut state.typing_focus, &element);
            // The control is one from now on, for the keys pressed in it after.
            if let Some(known) = state
                .controls
                .get_mut(&key_control)
                .and_then(|k| k.element.as_mut())
            {
                as_password_field(known);
            }
            is_password = true;
        }
        let value = if is_password {
            PASSWORD_MASK.to_string()
        } else if let FromEvent::Value(value) = carried {
            // The value as of the change, in place of a read (DCP-18). Like a
            // value read, it is the field's value, never its text.
            element.value = Some(value.clone());
            value
        } else {
            let started = if asked {
                ask_started
            } else {
                state.timing.mark()
            };
            let read = backend.control_value(key_control);
            state.timing.took(Step::Value, started);
            match read {
                Some(_) if !read_in_time(last_key, backend) => {
                    in_buffers(&mut state.timing, || keep_keys_after_late_read(pending));
                    return false;
                }
                Some(value) => {
                    // The value read is the field's value, never its text: the
                    // element keeps the text it was described with.
                    element.value = Some(value.clone());
                    if let Some(k) = state.last_key.as_mut().filter(|_| of_this_window) {
                        k.value_read = true;
                    }
                    value
                }
                None => {
                    // The control is gone or gives no value: no `type`.
                    in_buffers(&mut state.timing, || {
                        keep_keys_of_dropped_value_change(pending)
                    });
                    return false;
                }
            }
        };
        // The typing under way is another window's: the commit is written
        // by itself and leaves that typing, its `type` and its waiting keys,
        // as it is.
        if !of_this_window {
            write_commit_of_its_own_control(
                raw,
                action_sender,
                context_id,
                &state.marked_fields,
                window_rect,
                element,
                value,
            );
            return false;
        }
        let started = state.timing.mark();
        let recorded = record_type_value(
            raw,
            action_sender,
            context_id,
            pending,
            &mut state.last_value,
            &state.marked_fields,
            marks_field,
            window_rect,
            element,
            value,
            is_password,
            None,
        );
        state.timing.took(Step::Buffers, started);
        return recorded;
    }
    // A keystroke that named no element (its window was gone, gave no focused
    // element, or the person had moved the focus): the value change has no
    // element to be the `type` of.
    if last_key.is_some_and(|k| k.mark.is_none()) {
        in_buffers(&mut state.timing, || {
            keep_keys_of_dropped_value_change(pending)
        });
        return false;
    }
    // A value the field's own event carried is the `type` of the field the
    // keys were recorded on, also where the focus or the window has left it
    // since (DCP-16, DCP-18): no description of the focused element is needed.
    // It is taken only where the field's description at the latest key and
    // the event's own answer both read no password field; an event that
    // answers a password field makes the value change a password field's
    // (DCP-11).
    let carried_field = last_key.and_then(|k| {
        state
            .watched
            .as_ref()
            .filter(|w| w.watch == k.watch && w.context_id == k.context_id)
            .map(|w| (w.element.clone(), Some(w.described_at)))
    });
    if let Some((mut element, described_at)) =
        carried_field.filter(|(e, _)| e.element_type.as_deref() != Some("password"))
    {
        let taken = match carried_for(last_key, backend) {
            FromEvent::Value(value) => {
                element.value = Some(value.clone());
                Some((value, false))
            }
            FromEvent::Password => {
                as_password_field(&mut element);
                remember_as_password_field(&mut state.typing_focus, &element);
                Some((PASSWORD_MASK.to_string(), true))
            }
            FromEvent::Nothing => None,
        };
        if let Some((value, is_password)) = taken {
            let started = state.timing.mark();
            let recorded = record_type_value(
                raw,
                action_sender,
                context_id,
                pending,
                &mut state.last_value,
                &state.marked_fields,
                marks_field,
                window_rect,
                element,
                value,
                is_password,
                described_at,
            );
            state.timing.took(Step::Buffers, started);
            return recorded;
        }
    }
    // Identity first, where the key's element is still the marked one: a
    // description can change while the element stays (a window title in the
    // selector that gains a "modified" mark with the first character).
    let same_as_key = match last_key {
        Some(k) if k.mark == Some(state.mark_seq) => {
            let started = state.timing.mark();
            let same = backend.focused_is_marked();
            state.timing.took(Step::Describe, started);
            same
        }
        _ => None,
    };
    if same_as_key == Some(false) {
        in_buffers(&mut state.timing, || {
            keep_keys_of_dropped_value_change(pending)
        });
        return false;
    }
    let key_field = last_key.map(|k| {
        (
            k.selector.clone(),
            k.place.clone(),
            k.identity,
            k.reported.clone(),
        )
    });
    let started = state.timing.mark();
    let described = describe_focused_for(
        raw,
        backend,
        &mut state.mark_seq,
        &mut state.marked_identity,
    );
    state.timing.took(Step::Describe, started);
    let Some(FocusedNow {
        element: Some(element),
        focus_stands,
        ..
    }) = described
    else {
        // The marked element changed or went; the last key no longer holds it.
        if let Some(k) = state.last_key.as_mut() {
            k.mark = None;
        }
        in_buffers(&mut state.timing, || {
            keep_keys_of_dropped_value_change(pending)
        });
        return false;
    };
    if same_as_key.is_none()
        && key_field.is_some_and(|(selector, place, identity, reported)| {
            !same_field_as(&selector, place.as_deref(), &identity, &reported, &element)
        })
    {
        if let Some(k) = state.last_key.as_mut() {
            k.mark = None;
        }
        in_buffers(&mut state.timing, || {
            keep_keys_of_dropped_value_change(pending)
        });
        return false;
    }
    // The element was just marked again: the last key's element is the marked
    // one still.
    if let Some(k) = state
        .last_key
        .as_mut()
        .filter(|k| k.context_id == context_id)
    {
        k.mark = Some(state.mark_seq);
        k.selector = element.selector.clone();
        k.place = element.place_in_window.clone();
        k.identity = element.identity;
        k.reported = Reported::of(&element);
    }
    if focus_stands {
        state.typing_focus = Some(TypingFocus {
            context_id,
            epoch: raw.focus_epoch,
            element: element.clone(),
            mark: state.mark_seq,
        });
    } else if let Some(f) = state.typing_focus.as_mut() {
        // The remembered element, described again.
        if f.context_id == context_id
            && f.epoch == raw.focus_epoch
            && same_field(&f.element, &element)
        {
            f.mark = state.mark_seq;
        }
    }
    let is_password = element.element_type.as_deref() == Some("password");
    let value = if is_password {
        PASSWORD_MASK.to_string()
    } else {
        // The value, never the text: the text of a field that holds nothing
        // is its name, which nobody typed.
        match element.value.clone() {
            Some(_)
                if !read_in_time(
                    state
                        .last_key
                        .as_ref()
                        .filter(|k| k.context_id == context_id),
                    backend,
                ) =>
            {
                in_buffers(&mut state.timing, || keep_keys_after_late_read(pending));
                return false;
            }
            Some(value) => {
                if let Some(k) = state
                    .last_key
                    .as_mut()
                    .filter(|k| k.context_id == context_id)
                {
                    k.value_read = true;
                }
                value
            }
            None => {
                // The element has no value: no `type`.
                in_buffers(&mut state.timing, || {
                    keep_keys_of_dropped_value_change(pending)
                });
                return false;
            }
        }
    };
    let started = state.timing.mark();
    let recorded = record_type_value(
        raw,
        action_sender,
        context_id,
        pending,
        &mut state.last_value,
        &state.marked_fields,
        marks_field,
        window_rect,
        element,
        value,
        is_password,
        None,
    );
    state.timing.took(Step::Buffers, started);
    recorded
}

/// Mark the field that has the focus, where it is one a paste or a drop can
/// enter text in (DCP-9).
fn mark_focused_field<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    context_id: Option<i64>,
    state: &mut WorkerState,
) {
    if let Some(FocusedNow {
        element: Some(element),
        ..
    }) = describe_focused_for(
        raw,
        backend,
        &mut state.mark_seq,
        &mut state.marked_identity,
    ) {
        if is_text_field(&element) {
            state.marked_fields.mark(context_id, &element);
        }
    }
}

/// Start or carry forward the pending `type` of `element` with `value`,
/// unless the value is the element's last recorded one.
#[allow(clippy::too_many_arguments)]
fn record_type_value(
    raw: &RawEvent,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    pending: &SharedPendingBuffers,
    last_value: &mut Option<LastValue>,
    marked_fields: &MarkedFields,
    marks_field: bool,
    window_rect: Option<WindowRect>,
    mut element: ElementDescription,
    value: String,
    is_password: bool,
    described_at: Option<u64>,
) -> bool {
    // A control that takes no typed text has no `type`: a value change
    // attributed to it is the effect of pressing it (the field a button
    // clears), and the key that pressed it stays the record.
    if takes_no_typed_text(&element) {
        keep_keys_of_dropped_value_change(pending);
        return false;
    }
    // A field that took a paste or a drop, or one not told from such a field,
    // has no `type`: its value would hold that text (core CP-21). The keys
    // typed into it are the record. In a password field the typing keys are
    // never that record: behind one, the value change is the field's masked
    // `type`, which replaces them, as in any password field (DCP-9, DCP-11).
    // With none (a paste, Backspace, an undo), it writes nothing.
    if marks_field {
        marked_fields.mark(context_id, &element);
    }
    if marked_fields.holds(context_id, &element) && !(is_password && typing_keys_wait(pending)) {
        keep_keys_of_dropped_value_change(pending);
        return false;
    }

    // The first value-change describes the element; that element (and the
    // matching timestamp) is what the coalesced type action exports. An
    // element described before now (`described_at`) states when it was.
    match described_at {
        Some(at) => element.described_after_ms = Some(at.saturating_sub(raw.timestamp)),
        None => stamp_described_after(&mut element, raw.timestamp),
    }

    // In-memory buffer mutation only — short lock, no backend calls inside.
    let mut buffers = lock_buffers(pending);

    // A value change that repeats the value just taken for this field, with
    // no typing key pressed for it, is the same change reported again (a
    // program that reports one change twice) and adds nothing. With a typing
    // key buffered it is typing: the person typed the same text over itself.
    // A dead key waiting for the key after it is no such key: it enters
    // nothing by itself. A repeat is written only after a typing key because
    // the value-change event names neither the change nor its cause (desktop
    // capture DCP-13): with none, a repeat cannot be told from the same
    // change reported again. Only the field typed into last is remembered, so
    // a value the field held in an earlier typing run is never what a later
    // one is compared with.
    let repeats_last = buffers.pending_keys.len() == buffers.waiting_dead_keys()
        && last_value
            .as_ref()
            .is_some_and(|last| last.is_of(context_id, &element) && last.value == value);
    if repeats_last {
        return true;
    }
    // What the program enters because of dead keys written as keys and the
    // key behind them is their effect and no `type` (docent#773, docent#774).
    // A password field's value change is its masked `type` as ever.
    if !is_password {
        let last = last_value
            .as_ref()
            .filter(|last| last.is_of(context_id, &element))
            .map(|last| last.value.clone());
        if buffers.takes_effect_of_dead_keys(
            context_id,
            &element,
            &value,
            last.as_deref(),
            action_sender,
        ) {
            *last_value = Some(LastValue::of(context_id, &element, &value));
            return true;
        }
    }
    // Dead keys that wait in this field and whose accent the program entered
    // are part of this text. What the field held before them is the value
    // read at the first of them, or else the value last taken for the field.
    // A password field's value is its mask and says nothing, and a value
    // taken for another field says nothing about dead keys pressed in theirs.
    if !is_password && buffers.dead_keys_wait_in(context_id, &element) {
        let before = buffers.value_at_dead_key.take().or_else(|| {
            last_value
                .as_ref()
                .filter(|last| last.is_of(context_id, &element))
                .map(|last| last.value.clone())
        });
        buffers.take_dead_keys_entered(before.as_deref(), &value);
    }
    *last_value = Some(LastValue::of(context_id, &element, &value));

    buffer_type_value(
        &mut buffers,
        action_sender,
        element,
        value,
        is_password,
        raw,
        context_id,
        window_rect,
    );
    true
}

/// Write the `type` of a composition committed in a window other than the one
/// being typed in (the person went on to another program before the first
/// committed, docent#1113). The typing under way belongs to the other window:
/// its pending `type` and its buffered keys are not touched, and the value
/// last taken is left as it is. A control that takes no typed text and a
/// marked field have no `type`, as ever (DCP-9).
fn write_commit_of_its_own_control(
    raw: &RawEvent,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    marked_fields: &MarkedFields,
    window_rect: Option<WindowRect>,
    mut element: ElementDescription,
    value: String,
) {
    if takes_no_typed_text(&element) || marked_fields.holds(context_id, &element) {
        return;
    }
    stamp_described_after(&mut element, raw.timestamp);
    let is_password = element.element_type.as_deref() == Some("password");
    flush_pending_type(
        &mut Some(PendingTypeEvent {
            element,
            value,
            is_password,
            timestamp: raw.timestamp,
            context_id,
            window_rect,
            sequence_id: raw.sequence_id,
        }),
        action_sender,
    );
}

/// Whether a value just read for a value change was read in time: no key of
/// the window was dispatched after the last key before the value change, so
/// the program had received no later key when it answered (docent#761). A
/// value read later can hold what later keys did (the Backspace that ended
/// the typing, the space after it), which the person did not have when the
/// typing ended; it is not taken. A key not numbered (`0`) counts every read,
/// as does a value change with no key before it.
///
/// A value read in time holds no key after the last key, but it need not
/// hold that key itself: the program can have raised the value change for an
/// earlier key and not yet applied the last one. Nothing tells the two apart
/// (docent#762).
fn read_in_time<B: AccessibilityBackend>(last_key: Option<&LastKey>, backend: &B) -> bool {
    match last_key {
        Some(key) if key.number != 0 => backend.keys_dispatched(key.window) == key.number,
        _ => true,
    }
}

/// What the field's own value-change events give the value change of the
/// last key (desktop capture DCP-11, DCP-18).
enum FromEvent {
    /// The value the event carried, which is the field's `type`: the event,
    /// the newest of those received while the last key was the latest key of
    /// its window, came through the watch of the field that key was recorded
    /// on, with a password answer that read no password field, and no value
    /// read in time was taken for that key.
    /// The program had then received no later key, so the value holds nothing
    /// a later key did.
    Value(String),
    /// An event of that watch answered that the field is a password field:
    /// the value change is a password field's.
    Password,
    /// Nothing to take: the field is read as without the event.
    Nothing,
}

fn carried_for<B: AccessibilityBackend>(last_key: Option<&LastKey>, backend: &B) -> FromEvent {
    let Some(key) = last_key.filter(|k| k.watch != 0) else {
        return FromEvent::Nothing;
    };
    match backend.carried_value(key.watch, key.number) {
        Some(CarriedValue {
            carried: Carried::Password,
            ..
        }) => FromEvent::Password,
        Some(CarriedValue {
            stamp,
            carried: Carried::Value(value),
            ..
        }) if key.number != 0 && stamp == key.number && !key.value_read => FromEvent::Value(value),
        _ => FromEvent::Nothing,
    }
}

/// Make `element` a password field's, as an event that answered a password
/// field shows it to be: no text and no value are kept (DCP-11).
fn as_password_field(element: &mut ElementDescription) {
    element.element_type = Some("password".to_string());
    element.text = None;
    element.value = None;
}

/// The element remembered for the typing, where it is `element`'s field, taken
/// for a password field too once `element` is found to be one (DCP-11): so a
/// key that may have gone to it before an unreported move judges it as one.
fn remember_as_password_field(
    typing_focus: &mut Option<TypingFocus>,
    element: &ElementDescription,
) {
    if let Some(focus) = typing_focus.as_mut() {
        if same_field(&focus.element, element) {
            as_password_field(&mut focus.element);
        }
    }
}

/// What [`watch_of_key`] knows of a key.
struct WatchedKey<'a> {
    context_id: Option<i64>,
    control: i64,
    element: &'a ElementDescription,
    /// The key's element is the one the backend marked last.
    marked_now: bool,
    window: i64,
    /// The key types or pastes into a field that is no password field.
    types_into_field: bool,
    /// When the worker settled the key's element (see [`Watched`]).
    described_at: u64,
}

/// The watch of the field `key` was recorded on. A key that types or pastes
/// into the field watched already keeps its watch, and its description
/// becomes the field's; one that types into another field the backend can
/// name (its control, or the element it marked last) has that field watched
/// now in place of the last. Any other key (one described as a password
/// field, one that types no text, one whose field the backend cannot name)
/// ends the watch and takes none: `0`.
fn watch_of_key<B: AccessibilityBackend>(
    watched: &mut Option<Watched>,
    backend: &B,
    key: WatchedKey<'_>,
) -> u64 {
    if key.types_into_field {
        if let Some(w) = watched.as_mut() {
            if w.context_id == key.context_id
                && w.control == key.control
                && same_field(&w.element, key.element)
            {
                w.element = key.element.clone();
                w.described_at = key.described_at;
                return w.watch;
            }
        }
    }
    if !key.types_into_field || (key.control == 0 && !key.marked_now) {
        if watched.take().is_some() {
            backend.end_value_watch();
        }
        return 0;
    }
    let watch = backend.watch_value(key.control, key.window);
    *watched = (watch != 0).then(|| Watched {
        watch,
        context_id: key.context_id,
        control: key.control,
        element: key.element.clone(),
        described_at: key.described_at,
    });
    watch
}

/// Runs `keep`, a keeping of the held actions, timed under
/// [`Step::Buffers`].
fn in_buffers(timing: &mut Timing, keep: impl FnOnce()) {
    let started = timing.mark();
    keep();
    timing.took(Step::Buffers, started);
}

/// A value read too late is not taken: the pending `type` keeps the last
/// value read in time, and the keys buffered now are the keys after it, to
/// be written as keys unless a value read in time supersedes them.
fn keep_keys_after_late_read(pending: &SharedPendingBuffers) {
    let mut buffers = lock_buffers(pending);
    buffers.keys_after_type = buffers.pending_keys.len();
}

/// A value change that is no `type` supersedes no keystroke and ends no
/// typing. A `type` already pending stays pending, and the keys buffered now
/// are keys after it ([`keys_after_type`](PendingBuffers::keys_after_type)):
/// a value taken later in the same typing is that `type`'s value and covers
/// every key up to its own, and otherwise they are written as keys behind
/// the `type` when the typing ends. A dead key waiting for the key after it
/// is not among them: what it was is not decided yet. With no `type` pending
/// every buffered key stays as it is, written as a key when the typing ends
/// or its wait for a value change is over.
fn keep_keys_of_dropped_value_change(pending: &SharedPendingBuffers) {
    let mut buffers = lock_buffers(pending);
    if buffers.pending_type.is_some() {
        let kept = buffers.pending_keys.len() - buffers.waiting_dead_keys();
        buffers.keys_after_type = buffers.keys_after_type.max(kept);
    }
}

/// Whether typing keys wait in the buffer for the value change that makes
/// them text: a key that enters a character, not a dead key that waits for
/// the key after it.
fn typing_keys_wait(pending: &SharedPendingBuffers) -> bool {
    let buffers = lock_buffers(pending);
    buffers.pending_keys.len() > buffers.waiting_dead_keys()
}

/// The fields that took a paste or a drop (DCP-9), each by its window and its
/// identity ([`FieldIdentity`]). A mark is never lifted while the capture runs.
/// In a window that holds one, a field is another field only where the
/// platform said it is another element ([`MarkedFields::holds`]).
#[derive(Default)]
pub(crate) struct MarkedFields(Mutex<Vec<MarkedField>>);

struct MarkedField {
    context_id: Option<i64>,
    identity: FieldIdentity,
}

impl MarkedFields {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<MarkedField>> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Mark `element` of the window `context_id`.
    fn mark(&self, context_id: Option<i64>, element: &ElementDescription) {
        let mut marked = self.lock();
        let known = marked.iter().any(|field| {
            field.context_id == context_id
                && field.identity.same_element(&element.identity) == Some(true)
        });
        if !known {
            marked.push(MarkedField {
                context_id,
                identity: element.identity,
            });
        }
    }

    /// Whether `element` of the window `context_id` is taken for a marked
    /// field: its window holds one that the platform did not say is another
    /// element than it. Neither the place under the window nor the selector
    /// tells two fields apart for certain, so they are not asked.
    fn holds(&self, context_id: Option<i64>, element: &ElementDescription) -> bool {
        self.lock().iter().any(|field| {
            field.context_id == context_id
                && field.identity.same_element(&element.identity) != Some(false)
        })
    }
}

/// Whether `element` is a field a paste or a drop can enter text in: one
/// that takes typed text and holds a value, or a password field (whose value
/// is not read).
fn is_text_field(element: &ElementDescription) -> bool {
    !takes_no_typed_text(element)
        && (element.value.is_some() || element.element_type.as_deref() == Some("password"))
}

/// Mark the field a drop was released on (DCP-9): the element at the drop's
/// point, where it is a field. The mark writes nothing, so the point is read
/// without the scope test of [`described_at_point`]: a field that test would
/// keep out of the recording now is still marked, and the typing in it later
/// stays keys.
fn mark_drop_target<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    marked_fields: &MarkedFields,
) {
    if let Some(element) = backend
        .element_at_point(raw.screen_x, raw.screen_y)
        .filter(is_text_field)
    {
        marked_fields.mark(window_of(raw, backend).0, &element);
    }
}

/// The value last taken for a field's `type`, and the field it was taken for.
/// One is kept: that of the field typed into last. It tells a value change
/// reported twice from typing (see [`record_type_value`]).
struct LastValue {
    context_id: Option<i64>,
    selector: String,
    place: Option<String>,
    identity: FieldIdentity,
    reported: Reported,
    value: String,
}

impl LastValue {
    fn of(context_id: Option<i64>, element: &ElementDescription, value: &str) -> Self {
        Self {
            context_id,
            selector: element.selector.clone(),
            place: element.place_in_window.clone(),
            identity: element.identity,
            reported: Reported::of(element),
            value: value.to_string(),
        }
    }

    /// Whether `element` of the window `context_id` is the field it was taken
    /// for. Two windows can hold elements with equal selectors (two documents
    /// of one application), and they are two fields.
    fn is_of(&self, context_id: Option<i64>, element: &ElementDescription) -> bool {
        self.context_id == context_id
            && same_field_as(
                &self.selector,
                self.place.as_deref(),
                &self.identity,
                &self.reported,
                element,
            )
    }
}

/// The name and the id an element's provider reports, withheld from what is
/// written or not. They are what a field's sensitivity is judged by, so two
/// descriptions that differ in either are never taken for one field on their
/// place alone (see [`same_field`]).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Reported {
    name: Option<String>,
    id: Option<String>,
}

impl Reported {
    fn of(element: &ElementDescription) -> Self {
        Self {
            name: element.provider_name().map(str::to_string),
            id: element.id.clone(),
        }
    }
}

/// Whether two descriptions read in one window are of the same element.
///
/// Where the platform's answers say whether they are one element (their
/// [`FieldIdentity`]), that decides. Otherwise two descriptions whose
/// providers report another name or another id are two elements: sibling
/// fields of one control type share their place and their selector. Past
/// that: the selector holds the window's title, and a title changes while
/// the element stays (an editor adds or drops its "modified" mark while the
/// person types), so where both descriptions know their place under the
/// window, the place decides. Where one does not, the selectors do.
fn same_field(a: &ElementDescription, b: &ElementDescription) -> bool {
    same_field_as(
        &a.selector,
        a.place_in_window.as_deref(),
        &a.identity,
        &Reported::of(a),
        b,
    )
}

/// [`same_field`], for an element remembered by its selector, its place, its
/// identity and what its provider reported.
fn same_field_as(
    selector: &str,
    place: Option<&str>,
    identity: &FieldIdentity,
    reported: &Reported,
    element: &ElementDescription,
) -> bool {
    if let Some(same) = identity.same_element(&element.identity) {
        return same;
    }
    if *reported != Reported::of(element) {
        return false;
    }
    match (place, element.place_in_window.as_deref()) {
        (Some(a_place), Some(b_place)) => a_place == b_place,
        _ => selector == element.selector,
    }
}

/// Start the pending type event for `element`, or carry the one already
/// pending for it forward to `value`.
///
/// A type pending for a different element is flushed first. For the same
/// element the value and the sequence id move to this
/// event; the action's own timestamp and described element stay those of the
/// event that started it.
#[allow(clippy::too_many_arguments)]
fn buffer_type_value(
    buffers: &mut PendingBuffers,
    action_sender: &mpsc::Sender<ActionEvent>,
    element: ElementDescription,
    value: String,
    is_password: bool,
    raw: &RawEvent,
    context_id: Option<i64>,
    window_rect: Option<WindowRect>,
) {
    // The pending type is this element's when it names the same selector in the
    // same window; a type pending for any other element is flushed first.
    let same_element =
        |pt: &PendingTypeEvent| pt.context_id == context_id && same_field(&pt.element, &element);
    if buffers
        .pending_type
        .as_ref()
        .is_some_and(|pt| !same_element(pt))
    {
        buffers.flush_pending_type_only(action_sender);
    }

    // Buffer or update the pending type event.
    match buffers.pending_type {
        Some(ref mut pt) => {
            // Same element — carry the value forward. A field that reads as a
            // password field from this value on is a password field's `type`,
            // its element as this value change shows it.
            if is_password && !pt.is_password {
                pt.is_password = true;
                pt.element = element;
            }
            pt.value = value;
            pt.sequence_id = raw.sequence_id;
        }
        None => {
            // New element or no pending event.
            buffers.pending_type = Some(PendingTypeEvent {
                element,
                value,
                is_password,
                timestamp: raw.timestamp,
                context_id,
                window_rect,
                sequence_id: raw.sequence_id,
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Selection handling
// ---------------------------------------------------------------------------

/// The last `select` written and the input that made it (see
/// [`selection_params`]).
#[derive(Debug, PartialEq)]
struct LastSelect {
    key_number: u64,
    click: u64,
    selector: String,
    value: String,
}

/// Whether `element`, described for the selection event `raw`, is one a
/// `select` is written on: in the recording's scope ([`in_scope`]) and not
/// in another process's window ([`in_another_process_s_window`]).
fn written_for_selection<B: AccessibilityBackend>(
    raw: &RawEvent,
    element: &ElementDescription,
    context_id: Option<i64>,
    backend: &B,
) -> bool {
    in_scope(raw, element, backend)
        && !in_another_process_s_window(raw, element, context_id, backend)
}

/// The name of the item chosen in the control of the selection event `raw`,
/// where one is readable. The item is read from the focus now, which can
/// have moved on since the control was described: an item a `select` is not
/// written on ([`written_for_selection`]) names no value.
fn selected_item_for<B: AccessibilityBackend>(
    raw: &RawEvent,
    context_id: Option<i64>,
    backend: &B,
) -> Option<String> {
    backend
        .selected_item_name(raw.window_handle)
        .filter(|(item, _)| written_for_selection(raw, item, context_id, backend))
        .map(|(_, name)| name)
}

fn handle_selection<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    pending: &SharedPendingBuffers,
    state: &mut WorkerState,
    window_rect: Option<WindowRect>,
) {
    let key_number = selection_key_number(raw);
    let click = selection_click(raw);
    let write = || {
        write_selection(
            raw,
            backend,
            action_sender,
            context_id,
            pending,
            state,
            window_rect,
            key_number,
            click,
        )
    };
    // A selection a key made is taken by the worker that writes keys
    // ([`WorkerPool::select_worker`]): described with its short wait, as the
    // keys behind it wait on it.
    if key_number != 0 {
        backend.bounded(write);
    } else {
        write();
    }
}

#[allow(clippy::too_many_arguments)]
fn write_selection<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    pending: &SharedPendingBuffers,
    state: &mut WorkerState,
    window_rect: Option<WindowRect>,
    key_number: u64,
    click: u64,
) {
    // The select's element is the control the choice was made in, its value
    // the item chosen, as on the extension (core CP-19), the control read
    // from the event itself.
    let (final_element, value, own_edit) = match backend.selection_control(raw) {
        // The control is read from the focus where the event's window names
        // none, and the focus can have moved on while the event waited: a
        // control outside the recording's scope, or in another process's
        // window, is not the one the event reported (DCP-14).
        Some(control) if !written_for_selection(raw, &control.element, context_id, backend) => {
            return
        }
        // A control the person is not acting in changed by the program's
        // doing (a dialog refilling one list for the choice made in another).
        Some(control) if !control.holds_focus => return,
        // Nothing is chosen in it (a combo box's list cleared by the text
        // typed over it): no choice to write.
        Some(control) if control.nothing_chosen => return,
        // Letters typed into a combo box's own edit field move its list: the
        // typing is the record, its `type`, as on the extension.
        Some(control)
            if control.own_edit != 0
                && key_number != 0
                && state.last_key.as_ref().is_some_and(|k| {
                    k.control == control.own_edit && k.number == key_number && k.enters_text
                }) =>
        {
            return
        }
        // A mouse choice is written as its click and a `select` in a list or
        // a combo box, the controls a page's `<select>` is; a click on an
        // item of a tree or a data grid is the click alone, as on the
        // extension.
        Some(control)
            if click != 0 && !matches!(control.element.tag.as_str(), "List" | "ComboBox") =>
        {
            return
        }
        Some(control) => {
            let value = control
                .item
                .or_else(|| control.element.name.clone())
                .unwrap_or_default();
            (control.element, value, control.own_edit)
        }
        // Behind a click, a selection in what is no list, combo box, tree or
        // data grid is the click's own effect (a tab chosen), and the click
        // is its record.
        None if click != 0 => return,
        None => {
            let (element, value) = match backend.focused_element() {
                // The focus moved on, out of the scope or into another
                // process's window: the choice was not made there.
                Some(el) if !written_for_selection(raw, &el, context_id, backend) => return,
                Some(el)
                    if matches!(el.tag.as_str(), "List" | "ComboBox" | "Tree" | "DataGrid") =>
                {
                    // The first item of the container's selection names the
                    // value; with none readable, the container's own name does,
                    // where it is written.
                    let value = selected_item_for(raw, context_id, backend)
                        .unwrap_or_else(|| el.name.clone().unwrap_or_default());
                    (el, value)
                }
                Some(el) => {
                    let value = el
                        .value
                        .clone()
                        .or_else(|| el.text.clone())
                        .unwrap_or_default();
                    (el, value)
                }
                None => {
                    // The control could not be described: the stand-in a key
                    // with no element writes (session format, `key`;
                    // docent#713), with the item the accessibility layer still
                    // reports as the value.
                    let value = selected_item_for(raw, context_id, backend).unwrap_or_default();
                    (undescribed_element(raw, backend), value)
                }
            };
            (element, value, 0)
        }
    };
    // One choice is one `select`: the control reporting it again for the same
    // input adds nothing. A later input choosing the same item is a new one.
    let this = LastSelect {
        key_number,
        click,
        selector: final_element.selector.clone(),
        value: value.clone(),
    };
    if (key_number != 0 || click != 0) && state.last_select.as_ref() == Some(&this) {
        return;
    }
    state.last_select = Some(this);
    // A combo box's own edit field shows the item a key that enters no text
    // (an arrow key) chose: its value change for that key is this select,
    // and no `type`, as on the extension. That key ended any typing before
    // it, so a `type` pending for the field now holds only that value
    // change, where it came first. A key that enters text is typing,
    // whatever item the list moved to.
    let by_this_key = own_edit != 0
        && key_number != 0
        && state
            .last_key
            .as_ref()
            .is_some_and(|k| k.control == own_edit && k.number == key_number && !k.enters_text);
    if by_this_key {
        state.select_shown_in = Some((own_edit, key_number));
        if let Some(field) = state
            .controls
            .get(&own_edit)
            .and_then(|known| known.element.clone())
        {
            let mut buffers = lock_buffers(pending);
            if buffers
                .pending_type
                .as_ref()
                .is_some_and(|pt| pt.context_id == context_id && same_field(&pt.element, &field))
            {
                buffers.pending_type = None;
            }
        }
    }
    // Every arm above resolved its description at dequeue time — including
    // the stand-in, which reads the window title at this moment too.
    let mut final_element = final_element;
    stamp_described_after(&mut final_element, raw.timestamp);

    let _ = action_sender.send(ActionEvent {
        timestamp: raw.timestamp,
        context_id,
        capture_mode: CaptureMode::Accessibility,
        frame_src: None,
        window_rect,
        preferred_languages: preferred_languages(),
        sequence_id: Some(raw.sequence_id),
        payload: ActionPayload::Select {
            element: final_element,
            value,
        },
    });
}

// ---------------------------------------------------------------------------
// Keyboard handling
// ---------------------------------------------------------------------------

fn handle_keyboard<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    pending: &SharedPendingBuffers,
    state: &mut WorkerState,
    window_rect: Option<WindowRect>,
) {
    // Skip the empty name: every Shift, Control or Alt keydown, generic,
    // left or right, but an Alt's marked as pressed alone, which has a name;
    // a key pressed while they are held reads them into its own modifiers.
    // The empty name is given by the key's code alone, whatever its layout.
    if is_modifier_only_key(&key_name(raw)) {
        // It gives nothing on any layout, and leaves an accent waiting. The
        // recording writes nothing for it, and the timings leave it out: its
        // trace would be new.
        state.named_presses.note(raw.sequence_id, None);
        state.timing.leave_out();
        return;
    }

    // A key attributed to no window (desktop capture DCP-14): a key the system
    // takes while the foreground window is excluded. Whatever is focused is
    // that excluded window's, so nothing is asked of the backend; the key is
    // no keystroke of any window, so the typing state is left as it is.
    if raw.window_handle == 0 {
        let started = state.timing.mark();
        let named = key_as_named(raw, backend, state);
        state.timing.took(Step::Name, started);
        let raw = named.as_ref().unwrap_or(raw);
        let key = key_name(raw);
        let mut element = ElementDescription {
            tag: "Unknown".to_string(),
            selector: String::new(),
            ..Default::default()
        };
        // Stamped like every constructed stand-in (session format,
        // `described_after_ms`).
        stamp_described_after(&mut element, raw.timestamp);
        let started = state.timing.mark();
        let modifiers = modifiers_of(raw, backend);
        state.timing.took(Step::Modifiers, started);
        let started = state.timing.mark();
        let held = held_at(raw, backend, &state.named_presses);
        state.timing.took(Step::Held, started);
        let started = state.timing.mark();
        let languages = preferred_languages();
        state.timing.took(Step::Languages, started);
        let event = ActionEvent {
            timestamp: raw.timestamp,
            context_id: None,
            capture_mode: CaptureMode::Accessibility,
            frame_src: None,
            window_rect: None,
            preferred_languages: languages,
            sequence_id: Some(raw.sequence_id),
            payload: ActionPayload::Key {
                input_method: input_method_as_written(raw, &key),
                key: key_name_as_written(input_method_read_on(raw), key),
                modifiers,
                code: physical_key_of(raw),
                repeat: is_repeat(raw),
                held,
                element,
            },
        };
        let started = state.timing.mark();
        let mut buffers = lock_buffers(pending);
        buffers.flush_pending_type_only(action_sender);
        buffers.write_keys(action_sender);
        let _ = action_sender.send(event);
        drop(buffers);
        state.timing.took(Step::Buffers, started);
        return;
    }

    // Backend (UIA) call happens BEFORE taking the buffer lock — never hold
    // the lock across a platform call (see PendingBuffers locking discipline).
    //
    // The key belongs to the element that had focus when it was pressed. An
    // element already described under the key's own focus epoch is that
    // element, whatever is focused by now; while the present can still speak
    // for the key (its window in front, no focus change counted since), it is
    // taken only where the backend confirms the focused element is that very
    // one; a program can move the focus without reporting it, so otherwise
    // the key gets a fresh description, and one that enters text gets none
    // where that describes another field and nothing told the two apart.
    // Otherwise the focused element is asked for, and taken only while the
    // key's window is still in front; a key whose window closed or was left
    // names no element rather than whatever has focus at this moment. A key
    // that enters no text, read behind a reported focus change, takes the
    // element described at its own focus change in place of the one read
    // (below, once the key is named).
    //
    // Before any of that: the key carries the handle of the control that held
    // the focus when it was pressed, and where that settles the element no
    // focused-element query is made at all.
    let started = state.timing.mark();
    let on_control =
        settle_key_on_its_control(raw, backend, &mut state.controls, &mut state.timing);
    state.timing.took(Step::Settle, started);
    let control = if on_control.is_some() {
        key_control(raw)
    } else {
        0
    };
    let mut disproved = false;
    // The remembered element where the backend could not confirm it: no
    // answer, or a mark since that is no longer its.
    let mut unanswered: Option<ElementDescription> = None;
    // The remembered element where the backend answered that another element
    // has the focus.
    let mut answered_other: Option<ElementDescription> = None;
    let timing = &mut state.timing;
    let remembered = if on_control.is_some() {
        None
    } else {
        remembered_focus(&state.typing_focus, raw, context_id)
    }
    .and_then(|known| {
        let started = timing.mark();
        // While no focus change is counted since the key and its window is in
        // front, the present speaks for the key: the remembered element is
        // taken only where the backend confirms it is the focused one, by
        // identity, against the mark it was described with. A program can move
        // the focus without a focus change being counted, so where the mark
        // is no longer the remembered element's, or the backend cannot tell,
        // the remembered element is not confirmed.
        let present_speaks = backend.focus_epoch() == raw.focus_epoch
            && backend.is_foreground_window(raw.window_handle);
        let confirmed = if !present_speaks {
            // A focus change counted since the key, or its window left: the
            // present no longer speaks for it, and the element remembered
            // under the key's own focus count is taken.
            true
        } else if known.mark == state.mark_seq {
            let answer = backend.focused_is_marked();
            match answer {
                None => unanswered = Some(known.element.clone()),
                Some(false) => answered_other = Some(known.element.clone()),
                Some(true) => {}
            }
            answer == Some(true)
        } else {
            unanswered = Some(known.element.clone());
            false
        };
        timing.took(Step::Describe, started);
        if confirmed {
            Some((known.element.clone(), known.mark))
        } else {
            disproved = true;
            None
        }
    });
    if disproved {
        // Not confirmed as the focused element under this count: later keys
        // must not take it either.
        state.typing_focus = None;
    }
    // `unknowable`: nothing can be said about the element the key went to.
    // Its window is gone, the window gave no focused element, or the person
    // moved the focus (a click, a focus-moving key) before this description.
    // So is a key that enters text where the remembered element was not
    // confirmed and the element described now is another field (DCP-9's one
    // field or two): a program moved the focus without its change being
    // counted, the move can have come before the key or after it, and the key
    // can have gone to either field.
    let enters_text = is_printable_key(raw) && !key_in_open_menu(raw);
    let described_now = on_control.is_none() && remembered.is_none();
    // The key names the element described at its focus change, and nothing
    // read for the key itself.
    let mut at_focus_change = false;
    // The focused element was read for the key after a program reported a
    // focus change behind the press: it can be the one the focus moved to.
    let mut behind_reported_change = false;
    let (element, mark, unknowable) = match (on_control, remembered) {
        (Some(element), _) => (element, None, false),
        (None, Some((element, mark))) => (element, Some(mark), false),
        (None, None) => {
            let started = state.timing.mark();
            let found = match describe_focused_for(
                raw,
                backend,
                &mut state.mark_seq,
                &mut state.marked_identity,
            ) {
                Some(FocusedNow {
                    element: Some(element),
                    focus_stands,
                    person_moved_focus: false,
                    reported_change,
                }) => {
                    behind_reported_change = reported_change;
                    if focus_stands {
                        state.typing_focus = Some(TypingFocus {
                            context_id,
                            epoch: raw.focus_epoch,
                            element: element.clone(),
                            mark: state.mark_seq,
                        });
                    }
                    match (&unanswered, &answered_other) {
                        (Some(before), _) if enters_text && !same_field(before, &element) => {
                            note_unconfirmed(
                                &mut state.unconfirmed_until,
                                Unconfirmed {
                                    context_id,
                                    epoch: raw.focus_epoch,
                                    until: current_timestamp_ms(),
                                    before: None,
                                },
                            );
                            (undescribed_element(raw, backend), None, true)
                        }
                        (_, Some(before)) if enters_text && !same_field(before, &element) => {
                            // UI Automation tells the focused element is
                            // another: the key is written on it, carrying the
                            // field before, which masks it where that field
                            // is a sensitive one.
                            note_unconfirmed(
                                &mut state.unconfirmed_until,
                                Unconfirmed {
                                    context_id,
                                    epoch: raw.focus_epoch,
                                    until: current_timestamp_ms(),
                                    before: Some(vec![FieldFacts::of(before)]),
                                },
                            );
                            let mut element = element;
                            let facts = FieldFacts::of(before);
                            if !element.moved_from.contains(&facts) {
                                element.moved_from.push(facts);
                            }
                            (element, Some(state.mark_seq), false)
                        }
                        _ => (element, Some(state.mark_seq), false),
                    }
                }
                // Nothing read now says which element the key went to. The
                // element a program's focus report named, under the key's
                // own focus epoch, is the one that had the focus at the
                // press (see [`FocusLooks`]).
                _ => match state.focus_looks.element_at(context_id, raw.focus_epoch) {
                    Some(element) => {
                        at_focus_change = true;
                        (element, None, false)
                    }
                    None => (undescribed_element(raw, backend), None, true),
                },
            };
            state.timing.took(Step::Describe, started);
            found
        }
    };
    // A key that enters text pressed, under the same focus epoch, before the
    // field after an unconfirmed move was described could have gone to the
    // field before as well: it names no element either.
    let (mut element, mut mark, mut unknowable) = match &state.unconfirmed_until {
        Some(entry)
            if !unknowable
                && enters_text
                && control == 0
                && entry.covers(context_id, raw.focus_epoch, raw.timestamp) =>
        {
            match &entry.before {
                None => (undescribed_element(raw, backend), None, true),
                Some(fields) => {
                    let mut element = element;
                    for facts in fields {
                        if !element.moved_from.contains(facts) {
                            element.moved_from.push(facts.clone());
                        }
                    }
                    (element, mark, false)
                }
            }
        }
        _ => (element, mark, unknowable),
    };
    // The gap to the moment this worker settled the key's element.
    stamp_described_after(&mut element, raw.timestamp);
    // What the layout gives the key and the keys held at it: asked only now,
    // off the keyboard hook and with the element settled. The first ask of a
    // layout builds its table, which takes long enough for the focus to move.
    // The key is named with an accent that waited taken in.
    let started = state.timing.mark();
    let named = key_as_named(raw, backend, state);
    state.timing.took(Step::Name, started);
    let raw = named.as_ref().unwrap_or(raw);
    let key = key_name(raw);
    // The description made at the focus change was not read for the key. A
    // key that enters text takes no such element: it stays what a key with
    // no element is, the masked `type` on no element (DCP-11).
    if at_focus_change && enters_text_in_password_field(raw, &key) {
        element = undescribed_element(raw, backend);
        stamp_described_after(&mut element, raw.timestamp);
        unknowable = true;
    }
    // A key that enters no text, read behind a reported focus change: the
    // element described at the key's own focus change is the one it was
    // pressed on, where that description has come and names another element
    // than the one read now. The key has an element already, so a
    // description still on its way is not waited for. The element read now
    // is not the key's then: its mark is dropped, so a value change of the
    // focused element is not taken for the key's.
    if behind_reported_change && !enters_text_in_password_field(raw, &key) {
        if let Some(pressed_on) = state
            .focus_looks
            .element_come(context_id, raw.focus_epoch)
            .filter(|pressed_on| !same_field(pressed_on, &element))
        {
            element = pressed_on;
            stamp_described_after(&mut element, raw.timestamp);
            mark = None;
        }
    }
    // An edit control a program turned into a password field in place, after
    // it was described as a plain one, shows it in its window's style before
    // any value change of it comes (DCP-11). The style of the control the key
    // was pressed in, on either path, is read at every key pressed in a
    // control described as no password field, timed with the description:
    // where it carries the style, the field's keys still waiting are its
    // masked type, and so is this key where it enters text.
    let pressed_in = key_control(raw);
    if pressed_in != 0
        && element.element_type.as_deref() != Some("password")
        && !key_in_open_menu(raw)
    {
        let started = state.timing.mark();
        let turned_by_style = backend.control_has_password_style(pressed_in);
        state.timing.took(Step::Describe, started);
        if turned_by_style {
            as_password_field(&mut element);
            remember_as_password_field(&mut state.typing_focus, &element);
            if let Some(known) = state
                .controls
                .get_mut(&pressed_in)
                .and_then(|k| k.element.as_mut())
            {
                as_password_field(known);
            }
            // The field's keys still waiting are its masked type now, whatever
            // this key is.
            let started = state.timing.mark();
            let mut buffers = lock_buffers(pending);
            if buffers.discard_keys_of_field(&element) {
                state.last_value = Some(LastValue::of(context_id, &element, PASSWORD_MASK));
                buffers.write_keys(action_sender);
                buffer_type_value(
                    &mut buffers,
                    action_sender,
                    element.clone(),
                    PASSWORD_MASK.to_string(),
                    true,
                    raw,
                    context_id,
                    window_rect.clone(),
                );
            }
            drop(buffers);
            state.timing.took(Step::Buffers, started);
        }
    }
    let described_at = raw
        .timestamp
        .saturating_add(element.described_after_ms.unwrap_or(0));
    let key_element = element.clone();
    // A paste key marks the field it was pressed in, whether or not the
    // program pasted anything (DCP-9): any control that can take typed text,
    // since the key itself says a paste was made there. A drop or a value
    // change with no key names only a point or the focus, so it marks only a
    // field that shows it holds text ([`is_text_field`]).
    if is_paste_key(raw) && !takes_no_typed_text(&element) {
        state.marked_fields.mark(context_id, &element);
    }
    // A key pressed while its program has a menu open works the menu: it is
    // its `key`, and no typing (DCP-13).
    let in_menu = key_in_open_menu(raw);
    let enters_text = is_printable_key(raw) && !in_menu;
    // A key that types or pastes into a field its description reads as no
    // password field has the field watched; any other key, a key described
    // as a password field or as no field among them, ends the watch and
    // takes none (see `watch_of_key`).
    let types_into_field = !unknowable
        && element.element_type.as_deref() != Some("password")
        && (is_paste_key(raw) || (enters_text && !takes_no_typed_text(&element)));
    let watch = watch_of_key(
        &mut state.watched,
        backend,
        WatchedKey {
            context_id,
            control,
            element: &element,
            marked_now: mark.is_some() && mark == Some(state.mark_seq),
            window: raw.window_handle,
            types_into_field,
            described_at,
        },
    );
    // A field an event of an earlier watch of it answered a password field
    // for is a password field's from this watch's first key: its keys take
    // the masked path below, also where the typing ends before any value
    // change arrives (DCP-11). An answer of this watch's own events is taken
    // with the value change it masks, which discards the keys buffered before
    // it; taking it here would write those keys first.
    if watch != 0 && backend.watch_field_marked_before(watch) {
        as_password_field(&mut element);
        remember_as_password_field(&mut state.typing_focus, &element);
    }
    state.last_key = Some(LastKey {
        context_id,
        selector: element.selector.clone(),
        place: element.place_in_window.clone(),
        identity: element.identity,
        reported: Reported::of(&element),
        mark,
        control,
        window: raw.window_handle,
        number: key_number_of(raw),
        enters_text,
        in_menu,
        pointer_after: false,
        watch,
        value_read: false,
    });

    // Typing into a password field is its masked type, never a key: a key is
    // named by the character it carries, and a buffered key is written as
    // typed whenever no value change discards it first (a control key right
    // behind it, a drain, a field that reports no value change). So the
    // keystroke starts or extends the field's pending type itself, masked as
    // a value change would mask it; the value change that follows finds the
    // mask already recorded as the field's last value and adds nothing.
    //
    // A key whose element is unknowable is held to the same rule: nothing
    // shows its field was not a password field, so its character is not
    // written.
    if (element.element_type.as_deref() == Some("password") || unknowable)
        && enters_text_in_password_field(raw, &key)
    {
        state.last_value = Some(LastValue::of(context_id, &element, PASSWORD_MASK));
        let started = state.timing.mark();
        let mut buffers = lock_buffers(pending);
        // Keys still buffered were typed into another control, one that
        // reported no value change; write them before this type starts, so no
        // later flush counts them superseded by it.
        buffers.write_keys(action_sender);
        buffer_type_value(
            &mut buffers,
            action_sender,
            element,
            PASSWORD_MASK.to_string(),
            true,
            raw,
            context_id,
            window_rect,
        );
        drop(buffers);
        state.timing.took(Step::Buffers, started);
        return;
    }

    // A typing key waits for the value change that would make it text, except
    // on a control that takes no typed text, where it is a key at once.
    let buffered = enters_text && !takes_no_typed_text(&element);
    // What the field holds at a dead key, where it was read for this key:
    // from its control, or with an element described just now. An element
    // remembered from an earlier key holds an earlier value and gives none.
    let dead = buffered && is_dead_key(raw);
    let value_at_dead_key = if !dead {
        None
    } else if control != 0 {
        // Part of naming the dead key: what its accent may join. A password
        // field's value is never read.
        let started = state.timing.mark();
        let value = if backend.control_is_password(control) {
            None
        } else {
            backend.control_value(control)
        };
        state.timing.took(Step::Name, started);
        value
    } else if described_now {
        element.value.clone()
    } else {
        None
    };
    // What the field held before a key that enters text by itself (Tab,
    // Enter): the value last taken for it, or else read now from its control
    // or with the element described just now (docent#1116). Its own text,
    // gained alone, is then its effect. Only with no key buffered: behind
    // buffered keys its text is no effect of its own (DCP-18), and the field
    // is not read for it.
    let own_text = if enters_text {
        &[][..]
    } else {
        own_text_of(&key)
    };
    let before_own_text = if own_text.is_empty() || !lock_buffers(pending).pending_keys.is_empty() {
        None
    } else {
        state
            .last_value
            .as_ref()
            .filter(|last| last.is_of(context_id, &key_element))
            .map(|last| last.value.clone())
            .or_else(|| {
                (control != 0).then(|| {
                    let started = state.timing.mark();
                    let value = backend.control_value(control);
                    state.timing.took(Step::Name, started);
                    value
                })?
            })
            .or_else(|| described_now.then(|| key_element.value.clone()).flatten())
    };
    let started = state.timing.mark();
    let modifiers = modifiers_of(raw, backend);
    state.timing.took(Step::Modifiers, started);
    let started = state.timing.mark();
    let held = held_at(raw, backend, &state.named_presses);
    state.timing.took(Step::Held, started);
    let started = state.timing.mark();
    let languages = preferred_languages();
    state.timing.took(Step::Languages, started);

    let event = ActionEvent {
        timestamp: raw.timestamp,
        context_id,
        capture_mode: CaptureMode::Accessibility,
        frame_src: None,
        window_rect,
        preferred_languages: languages,
        sequence_id: Some(raw.sequence_id),
        payload: ActionPayload::Key {
            key: key_name_as_written(input_method_read_on(raw), key.clone()),
            modifiers,
            repeat: is_repeat(raw),
            code: physical_key_of(raw),
            input_method: input_method_as_written(raw, &key),
            held,
            element,
        },
    };

    // In-memory buffer mutation only — short lock, no backend calls inside.
    let started = state.timing.mark();
    let mut buffers = lock_buffers(pending);
    if let Some(written) = buffers.dead_keys_written.as_mut() {
        written.no_key_since = false;
    }
    if buffered {
        // A `type` pending for another element is not this key's: it is
        // written now, so that it cannot count this key superseded when it is
        // written later.
        if buffers
            .pending_type
            .as_ref()
            .is_some_and(|pt| pt.context_id != context_id || !same_field(&pt.element, &key_element))
        {
            buffers.flush_pending_type_only(action_sender);
        }
        // Keys buffered on another element are not this element's typing
        // either: its value change must not supersede them, so they are
        // written now, as the keys they are.
        if buffers.pending_keys.iter().any(|pending_key| {
            pending_key.context_id != context_id
                || !matches!(&pending_key.payload,
                    ActionPayload::Key { element, .. } if same_field(element, &key_element))
        }) {
            buffers.write_keys(action_sender);
        }
        // A dead key the end of the typing made a key is no part of the text
        // this key enters: it and the keys ahead of it are written now, in
        // the order pressed.
        if buffers.dead_keys_are_keys {
            buffers.write_keys(action_sender);
        }
        // A character key ends what the dead keys written as keys account
        // for: the text it enters is a `type`. Behind one dead key pressed
        // since, the next value still says whether that dead key was a key.
        if !dead {
            let dead_key = (buffers.pending_keys.len() == 1 && buffers.undecided_dead_keys() == 1)
                .then(|| {
                    Some((
                        buffers.waiting_accents.first().copied().flatten()?,
                        buffers.pending_keys[0].sequence_id,
                        buffers.value_at_dead_key.clone(),
                    ))
                })
                .flatten();
            match buffers.dead_keys_written.as_mut() {
                Some(written) if dead_key.is_some() && written.is_in(context_id, &key_element) => {
                    written.dead_key_then_text = dead_key;
                }
                _ => buffers.dead_keys_written = None,
            }
        }
        // Buffer printable keys — they may be superseded by a type event.
        buffers.pending_keys.push(event);
        buffers.pending_keys_last_timestamp = raw.timestamp;
        buffers.note_buffered_key(dead, dead_key_accent(raw), value_at_dead_key);
    } else {
        // Control key — flush pending type and pending keys, then emit.
        buffers.flush_pending_type_only(action_sender);
        // Behind dead keys that wait in this field, with no other key
        // buffered, the dead keys and this key are keys, and what the
        // program enters in the field because of them is no `type`.
        let waiting = buffers.undecided_dead_keys();
        let behind_dead_keys = waiting > 0
            && waiting == buffers.pending_keys.len()
            && buffers.dead_keys_wait_in(context_id, &key_element);
        // A key that enters text by itself (Tab, Enter), with no key
        // buffered and the field's value before it known, is the same: its
        // own text, gained alone, is its effect and no `type` (docent#1116).
        if behind_dead_keys {
            buffers.dead_keys_written = Some(DeadKeysWritten {
                context_id,
                element: key_element.clone(),
                accents: buffers.waiting_accents.iter().flatten().copied().collect(),
                own_text: own_text_of(&key),
                before: buffers.value_at_dead_key.clone(),
                no_key_since: true,
                dead_key_then_text: None,
            });
        } else if before_own_text.is_some() && buffers.pending_keys.is_empty() {
            buffers.dead_keys_written = Some(DeadKeysWritten {
                context_id,
                element: key_element.clone(),
                accents: Vec::new(),
                own_text,
                before: before_own_text,
                no_key_since: true,
                dead_key_then_text: None,
            });
        }
        buffers.write_keys(action_sender);
        let _ = action_sender.send(event);
    }
    drop(buffers);
    state.timing.took(Step::Buffers, started);
}

// ---------------------------------------------------------------------------
// Foreground handling
// ---------------------------------------------------------------------------

fn handle_foreground<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    window_rect: Option<WindowRect>,
) {
    // The title the Input_Thread read with the event, while the window was
    // there; the window's own where none was read then (docent#801).
    let title = raw
        .window_title
        .clone()
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| backend.window_title(raw.window_handle));
    let source = event_process(raw, backend);

    send_context_switch(raw, source, title, action_sender, context_id, window_rect);
}

/// The process `raw` names, read as near the event as the reads allow: the
/// process the Input_Thread read with the event, while the window was there,
/// since a window can close before a worker gets to it (docent#761). The
/// window names it where the process cannot be named by its id. An exited
/// process's id can be reused: a process started under it before the event is
/// read would be named instead. Where the process has exited and the window
/// has closed too, the window names no process ("pid:0"), and the event is
/// named by the id read at it, as a process that cannot be read is
/// (docent#801).
fn event_process<B: AccessibilityBackend>(raw: &RawEvent, backend: &B) -> String {
    Some(raw.process_id)
        .filter(|pid| *pid != 0)
        .and_then(|pid| backend.process_name_of(pid))
        .unwrap_or_else(|| match backend.process_name(raw.window_handle) {
            by_window if by_window == "pid:0" && raw.process_id != 0 => {
                format!("pid:{}", raw.process_id)
            }
            by_window => by_window,
        })
}

/// Send the `context_switch` for `raw`, named `source` and titled `title`
/// (none where empty).
fn send_context_switch(
    raw: &RawEvent,
    source: String,
    title: String,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    window_rect: Option<WindowRect>,
) {
    let _ = action_sender.send(ActionEvent {
        timestamp: raw.timestamp,
        context_id,
        capture_mode: CaptureMode::Accessibility,
        frame_src: None,
        window_rect,
        preferred_languages: preferred_languages(),
        sequence_id: Some(raw.sequence_id),
        payload: ActionPayload::ContextSwitch {
            source,
            title: if title.is_empty() { None } else { Some(title) },
        },
    });
}

// ---------------------------------------------------------------------------
// Drag handling
// ---------------------------------------------------------------------------

fn handle_drag_start<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    last_drag_element: &mut Option<ElementDescription>,
    window_rect: Option<WindowRect>,
    presses: &NamedPresses,
) {
    // A drag_start has no point of its own in the format: a window or pane
    // it began on keeps its locators under accessibility mode, a departure
    // (session format, `drag_start`); only where nothing resolved is it the
    // coordinate-mode stand-in, whose selector holds the point.
    let (capture_mode, element) = match described_at_point(raw, backend) {
        Some(el) => (CaptureMode::Accessibility, el),
        None => (CaptureMode::Coordinate, nothing_at_point(raw, backend)),
    };

    *last_drag_element = Some(element.clone());

    let _ = action_sender.send(ActionEvent {
        timestamp: raw.timestamp,
        context_id,
        capture_mode,
        frame_src: None,
        window_rect,
        preferred_languages: preferred_languages(),
        sequence_id: Some(raw.sequence_id),
        payload: ActionPayload::DragStart {
            modifiers: modifiers_of(raw, backend),
            held: held_at(raw, backend, presses),
            element,
        },
    });
}

fn handle_drop<B: AccessibilityBackend>(
    raw: &RawEvent,
    backend: &B,
    action_sender: &mpsc::Sender<ActionEvent>,
    context_id: Option<i64>,
    last_drag_element: &mut Option<ElementDescription>,
    window_rect: Option<WindowRect>,
    presses: &NamedPresses,
) {
    let (capture_mode, element) = match described_at_point(raw, backend) {
        Some(el) => in_its_mode(el),
        None => (CaptureMode::Coordinate, nothing_at_point(raw, backend)),
    };

    // The source element keeps the stamp from its own describe at drag-start.
    // A drop whose drag began outside the scope has none.
    let source_element = match raw.event_type {
        RawEventType::Drop {
            source_coords: Some(_),
        } => last_drag_element.take(),
        _ => None,
    };

    let _ = action_sender.send(ActionEvent {
        timestamp: raw.timestamp,
        context_id,
        capture_mode,
        frame_src: None,
        window_rect,
        preferred_languages: preferred_languages(),
        sequence_id: Some(raw.sequence_id),
        payload: ActionPayload::Drop {
            x: raw.screen_x as f64,
            y: raw.screen_y as f64,
            modifiers: modifiers_of(raw, backend),
            held: held_at(raw, backend, presses),
            element,
            source_element,
        },
    });
}

// ---------------------------------------------------------------------------
// Type event flush helpers
// ---------------------------------------------------------------------------

/// Flush the pending type event immediately, emitting it as a `type`
/// ActionEvent. When a type event is flushed, pending keys are discarded
/// (they're superseded by the coalesced type value).
fn flush_pending_type(
    pending_type: &mut Option<PendingTypeEvent>,
    action_sender: &mpsc::Sender<ActionEvent>,
) {
    if let Some(pt) = pending_type.take() {
        let _ = action_sender.send(ActionEvent {
            timestamp: pt.timestamp,
            context_id: pt.context_id,
            capture_mode: CaptureMode::Accessibility,
            frame_src: None,
            window_rect: pt.window_rect,
            preferred_languages: preferred_languages(),
            sequence_id: Some(pt.sequence_id),
            payload: ActionPayload::typed(pt.element, &pt.value),
        });
    }
}

/// Flush buffered printable key events — emit them as individual key actions.
/// Called when the KEY_TEXT_WAIT_MS wait passes with no value change arriving
/// (meaning the app doesn't fire EVENT_OBJECT_VALUECHANGE for these keystrokes).
fn flush_pending_keys(
    pending_keys: &mut Vec<ActionEvent>,
    action_sender: &mpsc::Sender<ActionEvent>,
) {
    for event in pending_keys.drain(..) {
        let _ = action_sender.send(event);
    }
}

/// Write the buffered typing keys as keys once no value change has followed
/// the last of them for [`KEY_TEXT_WAIT_MS`]: the control took no text from
/// them (a calculator's digit keys).
///
/// The pending `type` is not written here. How long a person pauses between
/// keys is no part of what they typed: a field's `type` is written when the
/// typing in it ends (a key that is no text, typing in another element, a
/// pointer press, a drag, a window change, a step commit or a stop).
fn write_keys_that_took_no_text(
    buffers: &mut PendingBuffers,
    now: u64,
    action_sender: &mpsc::Sender<ActionEvent>,
) {
    // The keys after the `type` (a value read too late, or a value change
    // that was no `type`) had their value change. They wait for the end of the typing, or for a value read
    // in time that makes them part of the `type` (docent#761); the keys
    // behind them that no value change reached are written as any are.
    // While a dead key waits for the key after it, the wait writes nothing;
    // one the end of the typing made a key is written with the others.
    if buffers.pending_keys.len() > buffers.keys_after_type
        && buffers.undecided_dead_keys() == 0
        && buffers.pending_keys_last_timestamp > 0
        && debounce_elapsed(now, buffers.pending_keys_last_timestamp, KEY_TEXT_WAIT_MS)
    {
        buffers.write_keys_after_type(false, action_sender);
        buffers.pending_keys_last_timestamp = 0;
        buffers.no_dead_key_waits();
    }
}

/// Whether a dispatched event ends the typing in a field: the person
/// clicked, right-clicked or dragged, or another window came to the front. A
/// `type` pending then is complete, and is written ahead of that event's
/// action.
///
/// A value change that reaches the worker after one of these events starts
/// the field's next `type`.
///
/// Nor is the foreground event the Input_Thread dispatches ahead of a first
/// action in an inactive window the session had not introduced
/// ([`switch_before_event`]): that window has not come to the front (a wheel
/// turned or a drop made over it), and the action behind it ends the typing
/// where it is one that does (docent#810).
/// Whether `event` is a press that ends a scroll still settling: a press of a
/// mouse button (written as its click, right-click or drag) or of a key. A
/// repeat of a held key is no new press.
fn ends_scroll(event: &RawEvent) -> bool {
    match event.event_type {
        RawEventType::Click
        | RawEventType::RightClick
        | RawEventType::DragStart { .. }
        | RawEventType::Drop { .. } => true,
        RawEventType::Keyboard => !is_repeat(event),
        _ => false,
    }
}

fn ends_typing(event: &RawEvent) -> bool {
    match event.event_type {
        RawEventType::Foreground => event.callback_params[3] != SWITCH_BEFORE_ITS_ACTION,
        _ => is_pointer_press(event),
    }
}

/// Whether `event` is a pointer press: a click, a right-click, a drag or a
/// drop.
fn is_pointer_press(event: &RawEvent) -> bool {
    matches!(
        event.event_type,
        RawEventType::Click
            | RawEventType::RightClick
            | RawEventType::DragStart { .. }
            | RawEventType::Drop { .. }
    )
}

/// The foreground event the Input_Thread dispatches ahead of `action`, the
/// first action in a window the session had not introduced
/// (`ContextIntroductions::switch_before`): into `root`, whose process is
/// `process_id` and whose title, read with it, is `window_title`. Marked
/// [`SWITCH_BEFORE_ITS_ACTION`] where `root` is not the window in front
/// (`foreground_root`), which has then not come to the front; a switch into
/// the window in front counts as its activation (DCP-20) and is not marked.
pub fn switch_before_event(
    action: &RawEvent,
    root: i64,
    foreground_root: i64,
    process_id: u32,
    window_title: Option<String>,
) -> RawEvent {
    let mark = if root == foreground_root {
        0
    } else {
        SWITCH_BEFORE_ITS_ACTION
    };
    RawEvent {
        event_type: RawEventType::Foreground,
        sequence_id: 0,
        timestamp: action.timestamp,
        screen_x: 0,
        screen_y: 0,
        window_handle: root,
        process_id,
        key_code: 0,
        modifiers: (false, false, false, false),
        ctrl_alt_read: None,
        scroll_delta: 0.0,
        callback_params: [0, 0, 0, mark],
        key_value: 0,
        keyboard_layout: 0,
        keyboard_thread: 0,
        caps_lock: false,
        pre_captured_element: None,
        focus_epoch: 0,
        // A switch states no held keys: only a keystroke, a click, a
        // right-click and a drop are stamped with them (held_keys).
        held: Vec::new(),
        window_title,
        window_at_input: None,
        file_dialog_at_input: None,
    }
}

/// The mark, in the fourth callback parameter, of a foreground event the
/// Input_Thread dispatches ahead of a first action in an inactive window the
/// session had not introduced ([`switch_before_event`]), rather than for a
/// window that came to the front.
pub const SWITCH_BEFORE_ITS_ACTION: i64 = 1;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// Whether a window of class `class` is an edit control, whose style bit
/// `ES_PASSWORD` says it is a password field: the system's Edit, a Windows
/// Forms text box built on it, and a rich edit control. The same bit means
/// something else in a window of any other class.
// Read only by the Windows backend and the tests.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn edit_class_takes_password_style(class: &str) -> bool {
    let class = class.to_ascii_lowercase();
    class == "edit" || (class.starts_with("windowsforms10.edit.")) || class.starts_with("richedit")
}

#[cfg(test)]
mod tests {
    #[test]
    fn edit_classes_take_the_password_style_and_no_other_class_does() {
        for class in [
            "Edit",
            "EDIT",
            "WindowsForms10.EDIT.app.0.141b42a_r9_ad1",
            "RichEdit20W",
            "RICHEDIT50W",
        ] {
            assert!(edit_class_takes_password_style(class), "{class}");
        }
        for class in [
            "Button", "ListBox", "ComboBox", "Static", "", "Editor", "NotEdit",
        ] {
            assert!(!edit_class_takes_password_style(class), "{class}");
        }
    }

    use super::*;
    use std::sync::mpsc;

    /// Build a pool whose workers run `body(rx, pending, sender)` in their
    /// receive loop. `body` gets the worker's message receiver, its shared
    /// pending buffers, and the action sender, so a test can pre-seed buffered
    /// actions and choose to flush+exit on `Shutdown`, or ignore it and block
    /// forever.
    fn pool_with<F>(count: usize, body: F) -> (WorkerPool, mpsc::Receiver<ActionEvent>)
    where
        F: Fn(mpsc::Receiver<WorkerMessage>, SharedPendingBuffers, mpsc::Sender<ActionEvent>)
            + Send
            + Sync
            + Clone
            + 'static,
    {
        let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
        let pool = WorkerPool::new(
            count,
            action_tx,
            move |_idx, rx, _queue_len, sender, pending| {
                let body = body.clone();
                thread::spawn(move || body(rx, pending, sender))
            },
        );
        (pool, action_rx)
    }

    /// A file dialog's Save button described before its window's search, its
    /// written name withheld, is still the confirm button: the hook and the
    /// worker read the provider's name (DCP-6).
    #[test]
    fn a_confirm_button_whose_written_name_is_withheld_is_still_the_confirm_button() {
        let button = |name: Option<&str>, raw: Option<&str>| ElementDescription {
            tag: "Button".to_string(),
            name: name.map(str::to_string),
            raw_name: raw.map(str::to_string),
            ..Default::default()
        };
        assert!(is_file_dialog_confirm_button(&button(None, Some("Save"))));
        assert!(is_file_dialog_confirm_button(&button(Some("Open"), None)));
        assert!(!is_file_dialog_confirm_button(&button(
            None,
            Some("Cancel")
        )));
        assert!(!is_file_dialog_confirm_button(&button(None, None)));
    }

    /// docent#998 (https://github.com/Arsarneq/docent/issues/998): a field
    /// marked in one capture keeps its mark in the next (a pause is a stop and
    /// a start): the platform hands every pool it starts the same record of
    /// the marked fields, and every worker of the pool, a respawned one too,
    /// judges against it.
    #[test]
    fn regression_998_a_mark_outlives_the_pool_that_made_it() {
        let marks = Arc::new(MarkedFields::default());
        let field = ElementDescription {
            tag: "Edit".to_string(),
            value: Some(String::new()),
            ..Default::default()
        };
        let pool_over = |marks: &Arc<MarkedFields>| {
            let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
            let handed: Arc<Mutex<Vec<SharedPendingBuffers>>> = Arc::default();
            let seen = Arc::clone(&handed);
            let pool = WorkerPool::with_marked_fields(
                2,
                action_tx,
                Arc::clone(marks),
                move |_idx, rx, _queue_len, _sender, pending| {
                    seen.lock().unwrap().push(pending);
                    thread::spawn(move || {
                        while !matches!(rx.recv(), Ok(WorkerMessage::Shutdown) | Err(_)) {}
                    })
                },
            );
            (pool, handed)
        };

        let (mut first, handed) = pool_over(&marks);
        lock_buffers(&handed.lock().unwrap()[0])
            .marked_fields
            .mark(Some(7), &field);
        first.shutdown();

        let (mut second, handed) = pool_over(&marks);
        for pending in handed.lock().unwrap().iter() {
            assert!(lock_buffers(pending).marked_fields.holds(Some(7), &field));
        }
        second.shutdown();
    }

    /// Build a key ActionEvent for seeding pending_keys in tests.
    fn key_event(key: &str) -> ActionEvent {
        ActionEvent {
            timestamp: 1,
            context_id: Some(42),
            capture_mode: CaptureMode::Accessibility,
            frame_src: None,
            window_rect: None,
            preferred_languages: preferred_languages(),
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
                held: HeldKeysAtAction::default(),
                element: ElementDescription {
                    tag: "Edit".to_string(),
                    id: None,
                    name: None,
                    role: None,
                    element_type: None,
                    text: None,
                    selector: "win > edit".to_string(),
                    ..Default::default()
                },
            },
        }
    }

    /// Collect all currently-available ActionEvents from the receiver.
    fn drain_events(rx: &mpsc::Receiver<ActionEvent>) -> Vec<ActionEvent> {
        rx.try_iter().collect()
    }

    fn key_names(events: &[ActionEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Key { key, .. } => Some(key.clone()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn shutdown_joins_well_behaved_workers_quickly() {
        // Workers that exit as soon as they see Shutdown should be joined well
        // within the timeout.
        let (mut pool, _rx) = pool_with(3, |rx, _pending, _sender| {
            while let Ok(msg) = rx.recv() {
                if matches!(msg, WorkerMessage::Shutdown) {
                    break;
                }
            }
        });

        let start = Instant::now();
        pool.shutdown_with_timeout(Duration::from_secs(5));
        let elapsed = start.elapsed();

        assert!(
            elapsed < Duration::from_secs(1),
            "shutdown of cooperative workers took {elapsed:?}, expected < 1s"
        );
        // All handles taken.
        assert!(pool.workers.iter().all(|w| w.thread.is_none()));
    }

    #[test]
    fn shutdown_is_bounded_when_a_worker_is_wedged() {
        // A worker that never returns (e.g. parked in a blocking platform call)
        // must not hang shutdown: it should be detached once the timeout
        // elapses, and shutdown should return shortly after the deadline.
        let (mut pool, _rx) = pool_with(2, |rx, _pending, _sender| {
            // Ignore Shutdown entirely and block forever.
            loop {
                let _ = rx.recv();
                std::thread::sleep(Duration::from_secs(3600));
            }
        });

        let timeout = Duration::from_millis(200);
        let start = Instant::now();
        pool.shutdown_with_timeout(timeout);
        let elapsed = start.elapsed();

        // Must return, and not much later than the (per-handle) deadline.
        assert!(
            elapsed < Duration::from_secs(5),
            "shutdown with a wedged worker took {elapsed:?}; it should be bounded"
        );
        assert!(
            elapsed >= timeout,
            "shutdown returned before the timeout elapsed ({elapsed:?})"
        );
        // The wedged handles are detached (taken) so a second shutdown is a no-op.
        assert!(pool.workers.iter().all(|w| w.thread.is_none()));
    }

    #[test]
    fn shutdown_is_idempotent() {
        // Calling shutdown twice must not panic or block — the second call has
        // no handles left to join.
        let (mut pool, _rx) = pool_with(2, |rx, _pending, _sender| {
            while let Ok(msg) = rx.recv() {
                if matches!(msg, WorkerMessage::Shutdown) {
                    break;
                }
            }
        });

        pool.shutdown_with_timeout(Duration::from_secs(5));
        // Second call: no handles, returns immediately.
        let start = Instant::now();
        pool.shutdown_with_timeout(Duration::from_secs(5));
        assert!(start.elapsed() < Duration::from_millis(100));
    }

    #[test]
    fn responsive_worker_flushes_buffered_keys_on_shutdown() {
        // A worker that buffered keys and is responsive flushes them via its
        // own Shutdown handler. This is the behaviour the MTA fix restores:
        // a non-wedged worker always reaches its flush.
        let (mut pool, rx) = pool_with(1, |rx, pending, sender| {
            // Seed buffered keys, then behave normally (flush on Shutdown via
            // the real drain_into, mirroring the worker loop's Shutdown arm).
            lock_buffers(&pending).pending_keys = vec![key_event("a"), key_event("b")];
            while let Ok(msg) = rx.recv() {
                if matches!(msg, WorkerMessage::Shutdown) {
                    lock_buffers(&pending).drain_into(&sender);
                    break;
                }
            }
        });

        // Give the worker a moment to seed its buffer before shutting down.
        thread::sleep(Duration::from_millis(50));
        pool.shutdown_with_timeout(Duration::from_secs(5));

        let events = drain_events(&rx);
        assert_eq!(
            key_names(&events),
            vec!["a", "b"],
            "responsive worker must flush its buffered keys on shutdown"
        );
    }

    #[test]
    fn buffered_keys_survive_a_worker_detach() {
        // THE key guarantee (option B): completed/buffered actions are sacred.
        // Even if a worker wedges and must be detached, the buffered keys it
        // already captured must still be flushed — by the shutdown drainer
        // reaching into the shared buffer.
        let (mut pool, rx) = pool_with(1, |rx, pending, _sender| {
            // Seed buffered keys, then wedge forever (never reach own flush).
            lock_buffers(&pending).pending_keys = vec![key_event("x"), key_event("y")];
            // Block forever ignoring Shutdown — simulates a wedged UIA call.
            loop {
                let _ = rx.recv();
                std::thread::sleep(Duration::from_secs(3600));
            }
        });

        thread::sleep(Duration::from_millis(50));
        pool.shutdown_with_timeout(Duration::from_millis(200));

        let events = drain_events(&rx);
        assert_eq!(
            key_names(&events),
            vec!["x", "y"],
            "buffered keys must survive a worker detach (drained by shutdown)"
        );
    }

    #[test]
    fn flush_all_rescues_a_wedged_worker_in_place_and_still_emits_the_sentinel() {
        // Regression: #298 — a worker that buffered actions then wedged (never
        // acknowledges the flush) has its buffers rescued IN PLACE by flush_all
        // (no thread detach, unlike shutdown), is reported in the returned set,
        // and does not prevent the completion sentinel from being emitted last.
        let (mut pool, rx) = pool_with(1, |rx, pending, _sender| {
            lock_buffers(&pending).pending_keys = vec![key_event("x"), key_event("y")];
            // Consume messages but never acknowledge; block as a wedged UIA call would.
            loop {
                let _ = rx.recv();
                std::thread::sleep(Duration::from_secs(3600));
            }
        });

        thread::sleep(Duration::from_millis(50)); // let it seed its buffer
        let wedged = pool.flush_all(9, Duration::from_millis(200));
        assert_eq!(
            wedged,
            vec![0],
            "the wedged worker must be reported rescued"
        );

        let events = drain_events(&rx);
        assert_eq!(
            key_names(&events),
            vec!["x", "y"],
            "the wedged worker's buffered actions must be rescued in place"
        );
        assert!(
            matches!(
                events.last().unwrap().payload,
                ActionPayload::BarrierComplete { barrier_id: 9 }
            ),
            "the completion sentinel must still be emitted last"
        );

        pool.shutdown_with_timeout(Duration::from_millis(200));
    }

    #[test]
    fn a_typing_worker_that_misses_the_flush_barrier_gives_the_role_up() {
        // Typing follows one worker. One that is wedged in an accessibility
        // call would hold every later keystroke behind it, so the barrier that
        // finds it unresponsive frees the role and the next keystroke goes to
        // a worker that answers.
        a_role_is_given_up_at_a_missed_barrier(RawEventType::Keyboard);
    }

    /// Worker 0 takes the first event of `event_type` and wedges; after a
    /// barrier it misses, the next such event reaches worker 1.
    fn a_role_is_given_up_at_a_missed_barrier(event_type: RawEventType) {
        let received: Arc<Mutex<Vec<usize>>> = Arc::new(Mutex::new(Vec::new()));
        let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
        let seen = Arc::clone(&received);
        let mut pool = WorkerPool::new(2, action_tx, move |idx, rx, _queue_len, _sender, _p| {
            let seen = Arc::clone(&seen);
            thread::spawn(move || loop {
                match rx.recv() {
                    Ok(WorkerMessage::Event(_)) => {
                        seen.lock().unwrap().push(idx);
                        if idx == 0 {
                            // Worker 0 wedges on its first event.
                            std::thread::sleep(Duration::from_secs(3600));
                        }
                    }
                    Ok(WorkerMessage::Flush(ack)) => {
                        let _ = ack.send(idx);
                    }
                    Ok(WorkerMessage::EndTyping)
                    | Ok(WorkerMessage::PointerPressed)
                    | Ok(WorkerMessage::EndScroll(_))
                    | Ok(
                        WorkerMessage::UnrecordedKey { .. }
                        | WorkerMessage::AccentsNotKnown
                        | WorkerMessage::MarkDropTarget(_),
                    )
                    | Ok(WorkerMessage::LookAtFocus)
                    | Ok(WorkerMessage::DescribeFocus { .. }) => {}
                    Ok(WorkerMessage::Shutdown) | Err(_) => break,
                }
            })
        });
        let key = || RawEvent {
            event_type: event_type.clone(),
            sequence_id: 0,
            timestamp: 1,
            screen_x: 0,
            screen_y: 0,
            window_handle: 1,
            process_id: 1,
            key_code: 0x41,
            modifiers: (false, false, false, false),
            ctrl_alt_read: None,
            scroll_delta: 0.0,
            callback_params: [0; 4],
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

        pool.dispatch(key()); // worker 0 takes the typing role and wedges
        thread::sleep(Duration::from_millis(50));
        let wedged = pool.flush_all(3, Duration::from_millis(200));
        assert_eq!(wedged, vec![0]);
        pool.dispatch(key());
        thread::sleep(Duration::from_millis(100));

        assert_eq!(
            *received.lock().unwrap(),
            vec![0, 1],
            "worker 0 took the first event and wedged with nothing queued \
             behind it; after the barrier the next one reaches worker 1"
        );
        pool.shutdown_with_timeout(Duration::from_millis(200));
    }

    /// What [`role_pool`] workers note: (index, spawn of that index, key code).
    type Received = Arc<Mutex<Vec<(usize, usize, u32)>>>;

    /// The key code that makes a [`role_pool`] worker end its thread when it
    /// receives the event, as a worker that died would.
    const DIES: u32 = 0xFF;

    /// The key code that makes a [`role_pool`] worker count its queue as
    /// empty, as a worker that has caught up would. Its queue otherwise only
    /// grows, so a choice by queue depends on the order of dispatch alone.
    const CATCHES_UP: u32 = 0xFE;

    /// A pool of `count` workers that note each event they receive as
    /// (index, the spawn of that index counted from 0, key code), and end
    /// their thread on an event whose key code is [`DIES`], and count their
    /// queue as empty on one whose key code is [`CATCHES_UP`]. A worker answers a
    /// flush barrier unless `answers(index, spawn)` says it does not.
    fn role_pool(count: usize, answers: fn(usize, usize) -> bool) -> (WorkerPool, Received) {
        // The workers note on their own threads, so `received` holds each
        // worker's events in order, not one order across workers: compare it
        // with `sorted`.
        let received: Received = Arc::new(Mutex::new(Vec::new()));
        let spawns: Arc<Mutex<HashMap<usize, usize>>> = Arc::new(Mutex::new(HashMap::new()));
        let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
        let seen = Arc::clone(&received);
        let pool = WorkerPool::new(count, action_tx, move |idx, rx, queue_len, _sender, _p| {
            let seen = Arc::clone(&seen);
            let spawn = {
                let mut spawns = spawns.lock().unwrap();
                let next = spawns.entry(idx).or_insert(0);
                *next += 1;
                *next - 1
            };
            thread::spawn(move || loop {
                match rx.recv() {
                    Ok(WorkerMessage::Event(event)) => {
                        seen.lock().unwrap().push((idx, spawn, event.key_code));
                        if event.key_code == DIES {
                            break;
                        }
                        if event.key_code == CATCHES_UP {
                            queue_len.store(0, Ordering::SeqCst);
                        }
                    }
                    Ok(WorkerMessage::Flush(ack)) => {
                        if answers(idx, spawn) {
                            let _ = ack.send(idx);
                        }
                    }
                    Ok(WorkerMessage::AccentsNotKnown) => {
                        seen.lock().unwrap().push((idx, spawn, ACCENTS_NOT_KNOWN));
                    }
                    Ok(WorkerMessage::EndTyping)
                    | Ok(WorkerMessage::PointerPressed)
                    | Ok(WorkerMessage::EndScroll(_))
                    | Ok(WorkerMessage::UnrecordedKey { .. })
                    | Ok(WorkerMessage::MarkDropTarget(_))
                    | Ok(WorkerMessage::LookAtFocus)
                    | Ok(WorkerMessage::DescribeFocus { .. }) => {}
                    Ok(WorkerMessage::Shutdown) | Err(_) => break,
                }
            })
        });
        (pool, received)
    }

    /// What a [`role_pool`] worker notes in place of a key code when it is
    /// told that the accents that wait are not known.
    const ACCENTS_NOT_KNOWN: u32 = u32::MAX;

    /// The events `received` holds, sorted.
    fn sorted(received: &Received) -> Vec<(usize, usize, u32)> {
        let mut all = received.lock().unwrap().clone();
        all.retain(|(_, _, key_code)| *key_code != ACCENTS_NOT_KNOWN);
        all.sort_unstable();
        all
    }

    /// The workers (index, spawn) told that the accents that wait are not
    /// known, and how many of its events each had got before it was told.
    fn told_accents_not_known(received: &Received) -> Vec<(usize, usize, usize)> {
        let all = received.lock().unwrap().clone();
        all.iter()
            .enumerate()
            .filter(|(_, (_, _, key_code))| *key_code == ACCENTS_NOT_KNOWN)
            .map(|(at, (idx, spawn, _))| {
                let before = all[..at]
                    .iter()
                    .filter(|(i, s, k)| i == idx && s == spawn && *k != ACCENTS_NOT_KNOWN)
                    .count();
                (*idx, *spawn, before)
            })
            .collect()
    }

    /// A worker that takes the typing role after another did not get the
    /// keys before it: it is told so ahead of its first key. The first
    /// worker to take the role is told nothing.
    #[test]
    fn regression_717_a_worker_that_takes_the_typing_role_over_is_told_it_missed_keys() {
        let (mut pool, received) = role_pool(2, |idx, _| idx != 1);
        pool.dispatch(role_event(RawEventType::Click, 1, 0x41)); // to worker 0
        pool.dispatch(role_event(RawEventType::Keyboard, 1, 0x42)); // worker 1 takes the role
        thread::sleep(Duration::from_millis(50));
        assert_eq!(told_accents_not_known(&received), vec![]);
        // Worker 1 misses a barrier and gives the role up.
        assert_eq!(pool.flush_all(1, Duration::from_millis(200)), vec![1]);
        pool.dispatch(role_event(RawEventType::Keyboard, 1, 0x43)); // worker 0 takes it
        pool.dispatch(role_event(RawEventType::Keyboard, 1, 0x44));
        thread::sleep(Duration::from_millis(100));
        assert_eq!(
            sorted(&received),
            vec![(0, 0, 0x41), (0, 0, 0x43), (0, 0, 0x44), (1, 0, 0x42)]
        );
        // Told once, after its click and ahead of its first key.
        assert_eq!(told_accents_not_known(&received), vec![(0, 0, 1)]);
        pool.shutdown_with_timeout(Duration::from_millis(200));
    }

    /// A key-down whose processing panics is dropped, and may not have been
    /// taken into the accents that wait: the next key is not known.
    #[test]
    fn regression_717_a_key_down_lost_to_a_panic_leaves_the_accent_not_known() {
        let (mut pool, rx) = pool_with_probe_backend(false, false);
        pool.dispatch(probe_key(PROBE_DEAD_KEY, false, 1));
        pool.dispatch(probe_key(PROBE_PANICS, false, 2));
        pool.dispatch(probe_key(0x45, false, 3));
        pool.dispatch(probe_key(0x45, false, 4));
        thread::sleep(Duration::from_millis(100));
        pool.shutdown_with_timeout(Duration::from_secs(5));
        assert_eq!(
            key_names(&drain_events(&rx)),
            vec!["Dead", "Unidentified", "e"]
        );
    }

    /// The pool says which key-downs it sent to be named: one that its
    /// worker never names has no name, whatever was named after it.
    #[test]
    fn regression_717_a_key_down_sent_and_never_named_is_not_named_as_pressed() {
        use crate::capture::waiting_accents::PressName;
        let (mut pool, _received) = role_pool(1, |_, _| true);
        let mut key = role_event(RawEventType::Keyboard, 1, 0x45);
        key.sequence_id = 7;
        pool.dispatch(key); // the role pool's worker names nothing
        let presses = Arc::clone(&pool.named_presses);
        presses.note(8, None);
        assert_eq!(presses.of(7, Duration::ZERO), PressName::NotKnown);
        assert_eq!(presses.of(8, Duration::ZERO), PressName::AsPressed);
        // An event that is no key-down is not awaited.
        let mut click = role_event(RawEventType::Click, 1, 0);
        click.sequence_id = 9;
        pool.dispatch(click);
        presses.note(10, None);
        assert_eq!(presses.of(9, Duration::ZERO), PressName::AsPressed);
        pool.shutdown_with_timeout(Duration::from_millis(200));
    }

    /// An event of `event_type` in `window_handle` with key code `key_code`.
    fn role_event(event_type: RawEventType, window_handle: i64, key_code: u32) -> RawEvent {
        RawEvent {
            event_type,
            sequence_id: 0,
            timestamp: 1,
            screen_x: 0,
            screen_y: 0,
            window_handle,
            process_id: 1,
            key_code,
            modifiers: (false, false, false, false),
            ctrl_alt_read: None,
            scroll_delta: 0.0,
            callback_params: [0; 4],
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

    #[test]
    fn a_respawned_typing_worker_keeps_the_role_at_its_index() {
        a_role_stays_at_its_index_across_a_respawn(RawEventType::Keyboard);
    }

    /// The replacement for a dead worker is installed at its index, and a
    /// role stays with the index: worker 1 takes the role, worker 0 catches
    /// up, worker 1 dies, and its replacement takes the events of the role
    /// after it, where the role chosen again, as the replacement is installed
    /// or after, would reach worker 0 (an empty queue, or a tie, which goes
    /// to the lower index).
    fn a_role_stays_at_its_index_across_a_respawn(event_type: RawEventType) {
        let (mut pool, received) = role_pool(2, |_, _| true);
        pool.dispatch(role_event(RawEventType::Click, 1, 0x41)); // to worker 0
        pool.dispatch(role_event(event_type.clone(), 1, 0x42)); // worker 1 takes the role
        pool.dispatch(role_event(RawEventType::Click, 1, CATCHES_UP)); // to worker 0, on the tie
        pool.dispatch(role_event(event_type.clone(), 1, DIES)); // worker 1 dies
        thread::sleep(Duration::from_millis(50));
        pool.dispatch(role_event(event_type.clone(), 1, 0x43)); // worker 1 is respawned
        pool.dispatch(role_event(event_type.clone(), 1, 0x44));
        thread::sleep(Duration::from_millis(100));

        assert_eq!(
            sorted(&received),
            vec![
                (0, 0, 0x41),
                (0, 0, CATCHES_UP),
                (1, 0, 0x42),
                (1, 0, DIES),
                (1, 1, 0x43),
                (1, 1, 0x44),
            ]
        );
        // The replacement of the typing worker did not get the keys before
        // it, and is told so ahead of its first; no other role is.
        let told = if matches!(event_type, RawEventType::Keyboard) {
            vec![(1, 1, 0)]
        } else {
            vec![]
        };
        assert_eq!(told_accents_not_known(&received), told);
        pool.shutdown_with_timeout(Duration::from_millis(200));
    }

    #[test]
    fn a_respawned_worker_counts_as_one_that_answered_the_last_flush_barrier() {
        // Workers 0 and 1 miss a barrier, and worker 0 then dies; its
        // replacement has missed none, while worker 1 still has, so the first
        // keystroke takes the shorter queue of workers 0 and 2 (a tie, so
        // worker 0). Worker 0 still counted as missing would leave worker 2,
        // and worker 1 counted as answering would win on its empty queue.
        let (mut pool, received) = role_pool(3, |idx, spawn| !(idx == 1 || idx == 0 && spawn == 0));
        let missed = pool.flush_all(1, Duration::from_millis(200));
        assert_eq!(missed, vec![0, 1]);
        pool.dispatch(role_event(RawEventType::Selection, 7, 0x41)); // to worker 0
        pool.dispatch(role_event(RawEventType::Selection, 8, 0x42)); // to worker 1
        pool.dispatch(role_event(RawEventType::Selection, 9, 0x43)); // to worker 2
        pool.dispatch(role_event(RawEventType::Selection, 8, CATCHES_UP)); // worker 1 catches up
        pool.dispatch(role_event(RawEventType::Selection, 7, DIES)); // worker 0 dies
        thread::sleep(Duration::from_millis(50));
        pool.dispatch(role_event(RawEventType::Selection, 7, 0x44)); // to worker 0: respawned
        pool.dispatch(role_event(RawEventType::Keyboard, 1, 0x45));
        thread::sleep(Duration::from_millis(100));

        assert_eq!(
            sorted(&received),
            vec![
                (0, 0, 0x41),
                (0, 0, DIES),
                (0, 1, 0x44),
                (0, 1, 0x45),
                (1, 0, 0x42),
                (1, 0, CATCHES_UP),
                (2, 0, 0x43),
            ]
        );
        pool.shutdown_with_timeout(Duration::from_millis(200));
    }

    #[test]
    fn a_role_nobody_holds_goes_to_the_shortest_queue_when_every_worker_missed_the_barrier() {
        // With no worker that answered the last barrier, the role chosen then
        // goes to the shortest queue among all workers: to worker 1, as
        // worker 0 holds a click.
        let (mut pool, received) = role_pool(2, |_, _| false);
        pool.dispatch(role_event(RawEventType::Click, 1, 0x41)); // to worker 0
        let missed = pool.flush_all(1, Duration::from_millis(200));
        assert_eq!(missed, vec![0, 1]);
        pool.dispatch(role_event(RawEventType::Keyboard, 1, 0x42));
        thread::sleep(Duration::from_millis(100));

        assert_eq!(sorted(&received), vec![(0, 0, 0x41), (1, 0, 0x42)]);
        pool.shutdown_with_timeout(Duration::from_millis(200));
    }

    #[test]
    fn dead_keys_are_made_text_only_by_a_value_of_their_own_field() {
        // A value taken for another field, or in another window, says nothing
        // about dead keys that wait in theirs: the accent it holds is not
        // theirs.
        let field = |selector: &str| ElementDescription {
            tag: "Edit".to_string(),
            selector: selector.to_string(),
            ..Default::default()
        };
        let mut buffers = PendingBuffers::new();
        buffers.pending_keys = vec![key_event("\u{b4}")];
        buffers.note_buffered_key(true, Some('\u{b4}'), Some(String::new()));
        assert!(buffers.dead_keys_wait_in(Some(42), &field("win > edit")));
        assert!(!buffers.dead_keys_wait_in(Some(42), &field("win > other")));
        assert!(!buffers.dead_keys_wait_in(Some(7), &field("win > edit")));

        // In their own field the accent gained makes them text, once each.
        buffers.pending_keys.push(key_event("\u{b4}"));
        buffers.note_buffered_key(true, Some('\u{b4}'), None);
        buffers.pending_keys.push(key_event("\u{b4}"));
        buffers.note_buffered_key(true, Some('\u{b4}'), None);
        let before = buffers.value_at_dead_key.take();
        buffers.take_dead_keys_entered(before.as_deref(), "\u{b4}\u{b4}");
        assert_eq!(buffers.pending_keys.len(), 1);
        assert_eq!(buffers.waiting_dead_keys(), 1);
        assert_eq!(buffers.value_at_dead_key.as_deref(), Some("\u{b4}\u{b4}"));
        // With what the field held before not known, nothing is decided.
        buffers.take_dead_keys_entered(None, "\u{b4}\u{b4}\u{b4}");
        assert_eq!(buffers.pending_keys.len(), 1);
    }

    #[test]
    fn drain_into_twice_emits_each_held_action_once() {
        // The idempotence every rescue path leans on (DCP-12): a drain empties
        // the buffers under their shared lock, so a second drain — a late
        // marker-ordered flush after a fallback, a teardown drain after the
        // barrier — emits nothing. Pins the drain-twice behaviour directly.
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let pending: SharedPendingBuffers = Arc::new(Mutex::new(PendingBuffers::new()));
        lock_buffers(&pending).pending_keys = vec![key_event("a"), key_event("b")];

        lock_buffers(&pending).drain_into(&tx);
        lock_buffers(&pending).drain_into(&tx);

        let events = drain_events(&rx);
        assert_eq!(
            key_names(&events),
            vec!["a", "b"],
            "each held action must be emitted exactly once"
        );
        assert_eq!(events.len(), 2, "the second drain must emit nothing");
    }

    #[test]
    fn detached_worker_buffered_keys_are_complete_and_correct() {
        // Addresses the specific concern: when a worker is detached and we only
        // have the flushable buffer (no dedup/correlation state), the rescued
        // actions must still be COMPLETE and CORRECT — same key, element, and
        // context as captured — needing nothing from the lost forward-looking
        // state. This proves the Group-1/Group-2 split loses nothing essential.
        let (mut pool, rx) = pool_with(1, |rx, pending, _sender| {
            {
                let mut b = lock_buffers(&pending);
                b.pending_keys = vec![key_event("h"), key_event("i")];
            }
            loop {
                let _ = rx.recv();
                std::thread::sleep(Duration::from_secs(3600));
            }
        });

        thread::sleep(Duration::from_millis(50));
        pool.shutdown_with_timeout(Duration::from_millis(200));

        let events = drain_events(&rx);
        let key_events: Vec<&ActionEvent> = events
            .iter()
            .filter(|e| matches!(e.payload, ActionPayload::Key { .. }))
            .collect();
        assert_eq!(key_events.len(), 2, "both buffered keys must be rescued");

        for (event, expected_key) in key_events.iter().zip(["h", "i"]) {
            // context_id preserved (was set at capture time, not derived from
            // any dedup state).
            assert_eq!(event.context_id, Some(42));
            match &event.payload {
                ActionPayload::Key {
                    key,
                    modifiers,
                    element,
                    ..
                } => {
                    assert_eq!(key, expected_key, "key value intact");
                    assert!(
                        !modifiers.ctrl && !modifiers.shift && !modifiers.alt && !modifiers.meta,
                        "modifiers intact"
                    );
                    // Element (resolved via UIA at capture time) is fully
                    // present — no "best guess" needed at flush.
                    assert_eq!(element.tag, "Edit");
                    assert_eq!(element.selector, "win > edit");
                }
                _ => panic!("expected Key payload"),
            }
        }
    }

    // -----------------------------------------------------------------------
    // Unresponsive-vs-responsive application behaviour (deterministic)
    // -----------------------------------------------------------------------
    //
    // These drive the *real* `worker_loop`/`handle_keyboard` pipeline through a
    // backend whose `focused_element()` query either returns promptly
    // (responsive app) or blocks forever (unresponsive app — a "cut line").
    //
    // They pin down the product decision that the flaky integration tests could
    // not express deterministically: when the target app stops answering
    // accessibility queries, Docent captures *nothing* for the in-flight event
    // and never hangs; when the app is responsive, the event is captured.

    /// Backend whose `focused_element()` and/or `window_title()` either return
    /// at once or block forever, modelling a responsive vs. an unresponsive
    /// application. `block_focused` gates the element query (the click/keypress
    /// path); `block_window_title` gates the title lookup (the foreground /
    /// context-switch path). Every other query returns promptly so only the
    /// targeted in-handler UIA call is affected.
    struct ProbeBackend {
        block_focused: bool,
        block_window_title: bool,
    }

    /// The layout the probe backend answers for: a letter key gives its
    /// letter, in upper case with Shift or Caps Lock but not both; the space
    /// bar a space; Enter a control character; [`PROBE_DEAD_KEY`] is a dead
    /// key, the acute accent and with Shift the grave; every other key gives
    /// nothing. With Ctrl or Alt held a letter and the dead key give nothing.
    /// The acute accent makes `é` with `e`, `Á` with `A` and itself with a
    /// space; the grave accent makes `è` with `e`.
    const PROBE_LAYOUT: i64 = 0x0409_0409;
    /// The thread the probe keys are pressed in ([`probe_key`]).
    const PROBE_THREAD: u32 = 42;
    const PROBE_DEAD_KEY: u32 = 0xDD;
    /// A key code the probe backend panics on when its layout is asked.
    const PROBE_PANICS: u32 = 0x87;
    const ACUTE: char = '\u{b4}';

    impl AccessibilityBackend for ProbeBackend {
        fn layout_alt_gr(&self, layout: i64) -> Option<bool> {
            (layout == PROBE_LAYOUT).then_some(true)
        }

        fn key_value(
            &self,
            layout: i64,
            key_code: u32,
            held: crate::capture::key_value::Held,
        ) -> u32 {
            if layout != PROBE_LAYOUT {
                return 0;
            }
            if key_code == PROBE_PANICS {
                panic!("the probe layout was asked about the key that panics");
            }
            let answers = |with: crate::capture::key_value::Held| {
                // An injected character is no key of the layout: as on
                // Windows, the layout has no answer for it.
                if key_code == VK_PACKET {
                    return None;
                }
                Some(match key_code {
                    0x41..=0x5A if with.ctrl || with.alt => LayoutAnswer::Nothing,
                    0x41..=0x5A if with.shift != with.caps_lock => {
                        LayoutAnswer::Char(char::from(key_code as u8))
                    }
                    0x41..=0x5A => {
                        LayoutAnswer::Char(char::from(key_code as u8).to_ascii_lowercase())
                    }
                    PROBE_DEAD_KEY if with.ctrl || with.alt => LayoutAnswer::Nothing,
                    PROBE_DEAD_KEY if with.shift => LayoutAnswer::Dead('`'),
                    PROBE_DEAD_KEY => LayoutAnswer::Dead(ACUTE),
                    0x20 => LayoutAnswer::Char(' '),
                    0x0D => LayoutAnswer::Other,
                    _ => LayoutAnswer::Nothing,
                })
            };
            crate::capture::key_value::pressed_param(held, answers)
        }

        fn composed(
            &self,
            layout: i64,
            accent: crate::capture::layout_file::Accent,
            base: char,
        ) -> Result<
            Option<crate::capture::layout_file::Composed>,
            crate::capture::waiting_accents::NoList,
        > {
            use crate::capture::layout_file::Compositions;
            if layout != PROBE_LAYOUT {
                return Err(crate::capture::waiting_accents::NoList);
            }
            Ok(Compositions::of_entries(&[
                (ACUTE, 'e', 'é', false),
                (ACUTE, 'A', 'Á', false),
                (ACUTE, ' ', ACUTE, false),
                ('`', 'e', 'è', false),
            ])
            .asked(accent, base))
        }

        fn init(&mut self) -> Result<(), CaptureError> {
            Ok(())
        }
        fn cleanup(&mut self) {}
        fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
            None
        }
        fn focused_element(&self) -> Option<ElementDescription> {
            if self.block_focused {
                // Model an unresponsive provider: the synchronous query never
                // returns. The thread is detached by bounded shutdown and
                // reclaimed at process exit (same pattern as the wedged-worker
                // tests above).
                loop {
                    thread::sleep(Duration::from_secs(3600));
                }
            }
            Some(ElementDescription {
                tag: "Edit".to_string(),
                id: None,
                name: Some("Field".to_string()),
                role: None,
                element_type: None,
                text: None,
                selector: "win > edit".to_string(),
                ..Default::default()
            })
        }
        fn window_title(&self, _window_handle: i64) -> String {
            if self.block_window_title {
                // Model an unresponsive provider on the foreground path: the
                // title lookup never returns. The wedged worker is detached by
                // bounded shutdown and reclaimed at process exit (same pattern
                // as `block_focused`).
                loop {
                    thread::sleep(Duration::from_secs(3600));
                }
            }
            "Probe".to_string()
        }
        fn process_name(&self, _window_handle: i64) -> String {
            "probe.exe".to_string()
        }
        fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
            None
        }
        fn root_window_handle(&self, window_handle: i64) -> i64 {
            window_handle
        }
        fn window_rect(&self, _window_handle: i64) -> Option<WindowRect> {
            None
        }
        fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
            None
        }
    }

    /// Build a single-worker pool running the real `worker_loop` over a
    /// `ProbeBackend`. Returns the pool and the action receiver.
    fn pool_with_probe_backend(
        block_focused: bool,
        block_window_title: bool,
    ) -> (WorkerPool, mpsc::Receiver<ActionEvent>) {
        let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
        let pool = WorkerPool::new(1, action_tx, move |idx, rx, queue_len, sender, pending| {
            let excluded_pid = Arc::new(AtomicU32::new(0));
            thread::spawn(move || {
                let backend = ProbeBackend {
                    block_focused,
                    block_window_title,
                };
                worker_loop(
                    idx,
                    backend,
                    rx,
                    queue_len,
                    sender,
                    excluded_pid,
                    pending,
                    None,
                );
            })
        });
        (pool, action_rx)
    }

    /// A printable-key RawEvent ('a') for the responsive/unresponsive tests.
    fn printable_key_raw_event() -> RawEvent {
        // The A key, which the layout gave `a`.
        layout_key_raw_event(0x41, Some(LayoutAnswer::Char('a')), 1)
    }

    /// A keyboard RawEvent for a given virtual-key code and sequence id.
    fn control_key_raw_event(key_code: u32, sequence_id: u64) -> RawEvent {
        RawEvent {
            event_type: RawEventType::Keyboard,
            sequence_id,
            timestamp: 1000 + sequence_id,
            screen_x: 0,
            screen_y: 0,
            window_handle: 42,
            process_id: 1,
            key_code,
            modifiers: (false, false, false, false),
            ctrl_alt_read: None,
            scroll_delta: 0.0,
            callback_params: [0; 4],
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

    /// A foreground-change RawEvent for the context-switch tests.
    fn foreground_raw_event() -> RawEvent {
        RawEvent {
            event_type: RawEventType::Foreground,
            sequence_id: 1,
            timestamp: 1000,
            screen_x: 0,
            screen_y: 0,
            window_handle: 99,
            process_id: 1,
            key_code: 0,
            modifiers: (false, false, false, false),
            ctrl_alt_read: None,
            scroll_delta: 0.0,
            callback_params: [0; 4],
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

    #[test]
    fn a_key_attributed_to_no_window_names_no_element_and_no_window() {
        // The hook attributes a key the system takes to no window when the
        // self-capture exclusion excludes the foreground window (DCP-14): the
        // worker must not describe whatever is focused (a window of Docent's
        // own), only write the nameless stand-in with no context.
        let (mut pool, rx) = pool_with_probe_backend(false, false);
        let mut raw = control_key_raw_event(0x5B, 1); // the left Windows key
        raw.window_handle = 0;
        raw.process_id = 0;
        pool.dispatch(raw);
        thread::sleep(Duration::from_millis(100));
        pool.shutdown_with_timeout(Duration::from_secs(5));

        let events = drain_events(&rx);
        assert_eq!(key_names(&events), vec!["Meta"]);
        let event = &events[0];
        assert_eq!(event.context_id, None);
        assert_eq!(event.window_rect, None);
        match &event.payload {
            ActionPayload::Key { element, .. } => {
                assert_eq!(element.tag, "Unknown");
                assert_eq!(element.selector, "");
                assert_eq!(element.name, None);
                assert!(element.locators.is_empty());
                // A constructed stand-in carries the describe stamp like every
                // other (session format, `described_after_ms`; docent#220).
                assert!(element.described_after_ms.is_some());
            }
            _ => panic!("expected Key payload"),
        }
    }

    #[test]
    fn a_key_attributed_to_no_window_states_its_modifiers_held_keys_and_repeat() {
        // Win+E pressed while Docent is in front (DCP-14), Space held from
        // before: the hook's record stamps each key at its dispatch as it
        // stamps every keystroke. The Windows key is a modifier, never a held
        // key; E states it as `meta`, Space as a held key, and its repeat.
        use crate::capture::held_keys::{HeldKeys, KEY_REPEAT_PARAM};
        let (mut pool, rx) = pool_with_probe_backend(false, false);
        let mut record = HeldKeys::new();
        let up = |_| false;
        record.on_hook_message(0x0100, 0x20, 0x39, up);
        let mut space = control_key_raw_event(0x20, 1);
        space.callback_params[0] = 0x39;
        record.stamp(&mut space);
        let no_window = |mut raw: RawEvent| {
            raw.window_handle = 0;
            raw.process_id = 0;
            raw
        };
        record.on_hook_message(0x0100, 0x5B, 0x5B, up);
        let mut win = no_window(control_key_raw_event(0x5B, 2));
        win.callback_params[0] = 0x5B;
        record.stamp(&mut win);
        pool.dispatch(win);
        let mut e = no_window(layout_key_raw_event(0x45, Some(LayoutAnswer::Char('e')), 3));
        e.modifiers = (false, false, false, true);
        e.callback_params[0] = 0x12;
        let mut e_repeat = e.clone();
        record.on_hook_message(0x0100, 0x45, 0x12, up);
        record.stamp(&mut e);
        pool.dispatch(e);
        e_repeat.sequence_id = 4;
        e_repeat.callback_params[3] = KEY_REPEAT_PARAM;
        record.on_hook_message(0x0100, 0x45, 0x12, |_| true);
        record.stamp(&mut e_repeat);
        pool.dispatch(e_repeat);
        thread::sleep(Duration::from_millis(100));
        pool.shutdown_with_timeout(Duration::from_secs(5));

        let stated: Vec<_> = drain_events(&rx)
            .into_iter()
            .filter_map(|e| match e.payload {
                ActionPayload::Key {
                    key,
                    modifiers,
                    repeat,
                    held,
                    ..
                } => Some((key, modifiers.meta, repeat, held.held_keys)),
                _ => None,
            })
            .collect();
        let space_held = vec!["Space".to_string()];
        assert_eq!(
            stated,
            vec![
                ("Meta".to_string(), false, false, space_held.clone()),
                ("e".to_string(), true, false, space_held.clone()),
                ("e".to_string(), true, true, space_held),
            ]
        );
    }

    // Regression: #825 — the desktop wrote AltGr as Ctrl and Alt.
    // https://github.com/Arsarneq/docent/issues/825
    #[test]
    fn regression_825_a_key_states_alt_graph_and_the_ctrl_and_alt_the_person_held() {
        use crate::capture::held_keys::{CtrlAltRead, PersonLeftCtrl};
        let (mut pool, rx) = pool_with_probe_backend(false, false);
        // The keyboard's state at each: the left Ctrl and the right Alt down
        // (AltGr alone, or a left Ctrl held before AltGr), the left Ctrl and
        // the left Alt down. On the probe's layout, which has AltGr.
        let read = |person_left_ctrl, windows_ctrl_for_right_alt, right_alt: bool| CtrlAltRead {
            ctrl: true,
            alt: true,
            left_ctrl: true,
            right_ctrl: false,
            left_alt: !right_alt,
            right_alt,
            person_left_ctrl: PersonLeftCtrl::Known(person_left_ctrl),
            windows_ctrl_for_right_alt,
            layout: PROBE_LAYOUT,
        };
        // AltGr with E; a left Ctrl, then AltGr, with E (Windows sends no Ctrl
        // of its own); Ctrl and Alt with E. Last, a key with nothing read of
        // the Ctrl and Alt keys: written as the system holds them.
        let cases = [
            Some(read(false, true, true)),
            Some(read(true, false, true)),
            Some(read(true, false, false)),
            None,
        ];
        for (i, case) in cases.iter().enumerate() {
            let mut e =
                layout_key_raw_event(0x45, Some(LayoutAnswer::Char('\u{20ac}')), i as u64 + 1);
            e.modifiers = (true, false, true, false);
            e.ctrl_alt_read = *case;
            pool.dispatch(e);
        }
        thread::sleep(Duration::from_millis(100));
        pool.shutdown_with_timeout(Duration::from_secs(5));

        let stated: Vec<_> = drain_events(&rx)
            .into_iter()
            .filter_map(|e| match e.payload {
                ActionPayload::Key { key, modifiers, .. } => Some((key, modifiers)),
                _ => None,
            })
            .collect();
        let m = |ctrl, alt, alt_graph| Modifiers {
            ctrl,
            shift: false,
            alt,
            meta: false,
            alt_graph,
        };
        let euro = "\u{20ac}".to_string();
        assert_eq!(
            stated,
            vec![
                (euro.clone(), m(false, false, true)),
                (euro.clone(), m(true, false, true)),
                (euro.clone(), m(true, true, false)),
                (euro, m(true, true, false)),
            ]
        );
    }

    #[test]
    fn responsive_app_keypress_is_captured() {
        // Responsive app: the focused-element query returns promptly, the key
        // is buffered, and the worker's own Shutdown flush emits it. Everything
        // the user put down is captured.
        let (mut pool, rx) = pool_with_probe_backend(false, false);
        pool.dispatch(printable_key_raw_event());
        // Let the worker process the event before shutting down.
        thread::sleep(Duration::from_millis(100));
        pool.shutdown_with_timeout(Duration::from_secs(5));

        assert_eq!(
            key_names(&drain_events(&rx)),
            vec!["a"],
            "a responsive app's keypress must be captured"
        );
    }

    #[test]
    fn responsive_app_navigation_keys_are_all_captured() {
        // Responsive app, control keys (Home/End/PageUp/PageDown/Delete/
        // Backspace): each is resolved via a prompt focused_element() query and
        // emitted immediately. All six are captured, in order, with none lost
        // or duplicated. This is the deterministic equivalent of the
        // navigation_keys real-input integration test (whose capture *count* is
        // environment-dependent and therefore not asserted on CI).
        let (mut pool, rx) = pool_with_probe_backend(false, false);
        // VK codes: Home 0x24, End 0x23, PageUp 0x21, PageDown 0x22,
        // Delete 0x2E, Backspace 0x08.
        let vks = [0x24u32, 0x23, 0x21, 0x22, 0x2E, 0x08];
        for (i, vk) in vks.iter().enumerate() {
            pool.dispatch(control_key_raw_event(*vk, (i + 1) as u64));
        }
        thread::sleep(Duration::from_millis(150));
        pool.shutdown_with_timeout(Duration::from_secs(5));

        assert_eq!(
            key_names(&drain_events(&rx)),
            vec!["Home", "End", "PageUp", "PageDown", "Delete", "Backspace"],
            "all six navigation keys must be captured in order on a responsive app"
        );
    }

    #[test]
    fn unresponsive_app_in_flight_keypress_is_not_captured_and_shutdown_is_bounded() {
        // Unresponsive app ("cut line"): the worker blocks inside the
        // focused-element query, so the key is never buffered. On stop there is
        // nothing to rescue — Docent correctly captures NOTHING for the
        // in-flight event — and, critically, shutdown is still bounded (the
        // wedged worker is detached, not joined).
        let (mut pool, rx) = pool_with_probe_backend(true, false);
        pool.dispatch(printable_key_raw_event());
        // Let the worker pick up the event and block inside focused_element().
        thread::sleep(Duration::from_millis(100));

        let timeout = Duration::from_millis(300);
        let start = Instant::now();
        pool.shutdown_with_timeout(timeout);
        let elapsed = start.elapsed();

        assert!(
            elapsed >= timeout && elapsed < Duration::from_secs(3),
            "shutdown must be bounded even when the app is unresponsive (took {elapsed:?})"
        );
        assert!(
            drain_events(&rx).is_empty(),
            "an unresponsive app's in-flight keypress must NOT be captured"
        );
        // Wedged worker was detached, so a second shutdown is a no-op.
        assert!(pool.workers.iter().all(|w| w.thread.is_none()));
    }

    #[test]
    fn responsive_app_foreground_produces_context_switch() {
        // Responsive app: a foreground change resolves its title/process via
        // prompt queries and the context switch is emitted immediately. This is
        // the DETERMINISTIC equivalent of the `alt_tab_produces_context_switch`
        // real-input integration test — whose capture *count* is
        // environment-dependent (synthesised Alt+Tab needs a real interactive
        // task switcher) and therefore only asserted as no-hang/best-effort.
        let (mut pool, rx) = pool_with_probe_backend(false, false);
        pool.dispatch(foreground_raw_event());
        thread::sleep(Duration::from_millis(100));
        pool.shutdown_with_timeout(Duration::from_secs(5));

        let switches: Vec<_> = drain_events(&rx)
            .into_iter()
            .filter_map(|e| match e.payload {
                ActionPayload::ContextSwitch { source, title } => Some((source, title)),
                _ => None,
            })
            .collect();
        assert_eq!(
            switches,
            vec![("probe.exe".to_string(), Some("Probe".to_string()))],
            "a responsive app's foreground change must produce exactly one context switch"
        );
    }

    #[test]
    fn unresponsive_app_foreground_is_not_captured_and_shutdown_is_bounded() {
        // Unresponsive app on the foreground path: the worker blocks inside the
        // title lookup, so the context switch is never emitted. Per the product
        // decision (see the module note above), a context switch is treated like
        // any other in-flight event — Docent captures NOTHING for it when the
        // provider hangs, and shutdown is still bounded (the wedged worker is
        // detached, not joined). This pins down that the foreground path follows
        // the same lose-on-hang contract as the keypress path, deterministically.
        let (mut pool, rx) = pool_with_probe_backend(false, true);
        pool.dispatch(foreground_raw_event());
        // Let the worker pick up the event and block inside window_title().
        thread::sleep(Duration::from_millis(100));

        let timeout = Duration::from_millis(300);
        let start = Instant::now();
        pool.shutdown_with_timeout(timeout);
        let elapsed = start.elapsed();

        assert!(
            elapsed >= timeout && elapsed < Duration::from_secs(3),
            "shutdown must be bounded even when the foreground title lookup hangs (took {elapsed:?})"
        );
        assert!(
            !drain_events(&rx)
                .iter()
                .any(|e| matches!(e.payload, ActionPayload::ContextSwitch { .. })),
            "an unresponsive app's in-flight context switch must NOT be captured"
        );
        // Wedged worker was detached, so a second shutdown is a no-op.
        assert!(pool.workers.iter().all(|w| w.thread.is_none()));
    }

    use crate::capture::key_value::{answer_param, LayoutAnswer};

    /// A keydown of key `vk` for which the keyboard hook read `answer` from
    /// the keyboard layout (`RawEvent::key_value`).
    fn layout_key_raw_event(vk: u32, answer: Option<LayoutAnswer>, sequence_id: u64) -> RawEvent {
        let mut raw = control_key_raw_event(vk, sequence_id);
        raw.key_value = answer_param(answer);
        raw
    }

    // Regression: #691 — on a Danish keyboard the `+` key (VK_OEM_PLUS) was
    // recorded as `=`, the US-layout character of that code.
    // https://github.com/Arsarneq/docent/issues/691
    #[test]
    fn regression_691_punctuation_key_named_by_its_layout_character() {
        // The Calculator case: `+` pressed with no modifier into a control that
        // reports no value change, so the buffered key is written as a key.
        let (mut pool, rx) = pool_with_probe_backend(false, false);
        pool.dispatch(layout_key_raw_event(0xBB, Some(LayoutAnswer::Char('+')), 1));
        thread::sleep(Duration::from_millis(100));
        pool.shutdown_with_timeout(Duration::from_secs(5));

        assert_eq!(
            key_names(&drain_events(&rx)),
            vec!["+"],
            "VK_OEM_PLUS on a layout where it enters `+` must be named `+`"
        );
    }

    /// A key name, as the worker names the keydown of `vk` for which the hook
    /// read `answer` from the layout.
    fn name_with(vk: u32, answer: Option<LayoutAnswer>) -> String {
        key_name(&layout_key_raw_event(vk, answer, 1))
    }

    fn name_with_char(vk: u32, character: char) -> String {
        name_with(vk, Some(LayoutAnswer::Char(character)))
    }

    // Regression: #717 — the desktop named a key by its code (`A` for the A
    // key whatever was held, `1` for Shift and 1, `Numpad1`, `Add`), where the
    // extension names what the press means on the layout.
    // https://github.com/Arsarneq/docent/issues/717
    #[test]
    fn regression_717_a_character_key_is_named_by_the_character_the_press_gives() {
        // A letter in the case the press gives it.
        assert_eq!(name_with_char(0x41, 'a'), "a");
        assert_eq!(name_with_char(0x41, 'A'), "A");
        // Danish: Shift and 1, Shift and the key right of 0, AltGr and E.
        assert_eq!(name_with_char(0x31, '!'), "!");
        assert_eq!(name_with_char(0xBB, '?'), "?");
        assert_eq!(name_with_char(0x45, '€'), "€");
        // A letter on a punctuation code keeps its case too.
        assert_eq!(name_with_char(0xC0, 'æ'), "æ");
        assert_eq!(name_with_char(0xC0, 'Æ'), "Æ");
        assert_eq!(name_with_char(0xDB, 'ß'), "ß");
        // The numeric keypad with Num Lock on gives its characters.
        assert_eq!(name_with_char(0x61, '1'), "1");
        assert_eq!(name_with_char(0x6B, '+'), "+");
        assert_eq!(name_with_char(0x6E, ','), ",");
        // Every typing code is named by what the layout gave the press.
        for vk in (0..=0xFF_u32).filter(|vk| is_typing_key_code(*vk)) {
            if vk != VK_PACKET && vk != 0x20 {
                assert_eq!(name_with_char(vk, '§'), "§", "vk {vk:#x}");
            }
        }
        // Code 0xE1 among them: a typing key like the other punctuation
        // codes, with no name or rule of its own.
        assert_eq!(name_with(0xE1, None), "Unidentified");
        assert_eq!(name_with(0xE1, Some(LayoutAnswer::Dead('\u{b4}'))), "Dead");
    }

    #[test]
    fn the_modifiers_and_caps_lock_of_a_press_are_what_the_layout_is_asked_with() {
        use crate::capture::key_value::Held;
        let mut raw = control_key_raw_event(0x41, 1);
        assert_eq!(held_of(&raw), Held::default());
        // (ctrl, shift, alt, meta): each lands in its own place, and Meta in
        // none.
        raw.modifiers = (true, false, false, true);
        assert_eq!(
            held_of(&raw),
            Held {
                ctrl: true,
                ..Held::default()
            }
        );
        raw.modifiers = (false, true, false, false);
        assert_eq!(
            held_of(&raw),
            Held {
                shift: true,
                ..Held::default()
            }
        );
        raw.modifiers = (false, false, true, false);
        raw.caps_lock = true;
        assert_eq!(
            held_of(&raw),
            Held {
                alt: true,
                caps_lock: true,
                ..Held::default()
            }
        );
    }

    /// A dead key is known by the read its name comes from, where the worker
    /// asked the layout: with Caps Lock on, a key can be dead where the
    /// hook's own reads, which leave Caps Lock out, say it is none, and the
    /// other way round.
    #[test]
    fn a_dead_key_is_known_by_the_layouts_answer_for_the_press_as_held() {
        use crate::capture::key_value::{pressed_param, Held};
        let dead_as_held = pressed_param(Held::default(), |_| Some(LayoutAnswer::Dead('\u{b4}')));
        let char_as_held = pressed_param(Held::default(), |_| Some(LayoutAnswer::Char('^')));
        // The hook's reads say no dead key (no flag on the layout character).
        let mut raw = control_key_raw_event(0xDD, 1);
        raw.key_value = dead_as_held;
        assert!(is_dead_key(&raw));
        // The hook's reads say a dead key (bit 31 of the layout character).
        raw.callback_params[3] = 0x8000_00B4;
        raw.key_value = char_as_held;
        assert!(!is_dead_key(&raw));
        // Where the worker did not ask, the hook's reads decide.
        raw.key_value = 0;
        assert!(is_dead_key(&raw));
        raw.key_value = answer_param(Some(LayoutAnswer::Char('^')));
        assert!(is_dead_key(&raw));
        // A shortcut is no dead key, whatever the layout names it.
        raw.key_value = dead_as_held;
        raw.modifiers = (true, false, false, false);
        assert!(!is_dead_key(&raw));
    }

    #[test]
    fn a_space_is_named_space() {
        assert_eq!(name_with_char(0x20, ' '), "Space");
        // The space bar gives what its layout gives it as pressed.
        assert_eq!(name_with_char(0x20, '\u{a0}'), "\u{a0}");
        // The space bar is the space bar where no layout was read.
        assert_eq!(name_with(0x20, None), "Space");
        // And a key the layout gives a space.
        assert_eq!(name_with_char(0xBB, ' '), "Space");
    }

    #[test]
    fn a_dead_key_is_named_dead() {
        assert_eq!(name_with(0xDB, Some(LayoutAnswer::Dead('\u{b4}'))), "Dead");
        assert_eq!(name_with(0xBA, Some(LayoutAnswer::Dead('\u{b4}'))), "Dead");
    }

    #[test]
    fn a_key_the_layout_gives_nothing_is_unidentified() {
        assert_eq!(name_with(0xBB, Some(LayoutAnswer::Nothing)), "Unidentified");
        // Nor is a key named where the layout was not read: no name is
        // guessed from the key's code.
        assert_eq!(name_with(0xBB, None), "Unidentified");
        assert_eq!(name_with(0x41, None), "Unidentified");
        assert_eq!(name_with(0x61, None), "Unidentified");
        // A code with no name and no character.
        assert_eq!(name_with(0x07, None), "Unidentified");
    }

    #[test]
    fn a_key_with_a_name_of_its_own_keeps_it_whatever_the_layout_answers() {
        assert_eq!(name_with_char(0x0D, '+'), "Enter");
        assert_eq!(name_with(0x0D, None), "Enter");
        assert_eq!(name_with(0x23, None), "End");
        assert_eq!(name_with(0x74, None), "F5");
        assert_eq!(name_with(0x5B, None), "Meta");
        assert_eq!(name_with(0x5D, None), "ContextMenu");
        assert_eq!(name_with(0xAF, None), "AudioVolumeUp");
        // The numeric keypad with Num Lock off sends the navigation keys'
        // codes, and the 5 key sends Clear.
        assert_eq!(name_with(0x0C, None), "Clear");
        // Shift, Control and Alt by any of their codes, generic, left or
        // right, are skipped (the empty name).
        for vk in [0x10, 0x11, 0x12, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5] {
            assert!(is_modifier_only_key(&name_with(vk, None)), "vk {vk:#x}");
        }
    }

    #[test]
    fn a_mode_key_is_named_by_the_language_of_the_layout_read_at_the_press() {
        let on = |layout: i64| {
            let mut raw = layout_key_raw_event(0x15, None, 1);
            raw.keyboard_layout = layout;
            key_name(&raw)
        };
        assert_eq!(on(0x0412_0412), "HangulMode");
        assert_eq!(on(0x0411_0411), "KanaMode");
        assert_eq!(on(0x0406_0406), "Unidentified");
        assert_eq!(on(0), "Unidentified");
    }

    #[test]
    fn an_injected_character_is_named_by_the_character_it_carries() {
        let mut raw = layout_key_raw_event(VK_PACKET, Some(LayoutAnswer::Char('+')), 1);
        raw.callback_params[0] = i64::from(u32::from('é'));
        assert_eq!(key_name(&raw), "é");
        raw.callback_params[0] = i64::from(u32::from(' '));
        assert_eq!(key_name(&raw), "Space");
        raw.callback_params[0] = 0xD800;
        assert_eq!(key_name(&raw), "Unidentified");
    }

    #[test]
    fn a_held_key_is_named_by_what_the_layout_gave_it_at_its_key_down() {
        use crate::capture::held_keys::HeldPress;
        let mut raw = control_key_raw_event(0x0D, 9);
        let held =
            |key_code: u32, answer: Option<LayoutAnswer>, layout: i64, press: u64| HeldPress {
                key_code,
                scan_code: 0,
                press,
                key_value: answer_param(answer),
                layout,
                held: 0,
                input_method_on: false,
            };
        raw.held = vec![
            held(0x41, Some(LayoutAnswer::Char('A')), 0x0406_0406, 1),
            held(0xBB, Some(LayoutAnswer::Char('?')), 0x0406_0406, 2),
            held(0x15, None, 0x0412_0412, 3),
            held(0x26, None, 0, 4),
        ];
        let backend = ProbeBackend {
            block_focused: false,
            block_window_title: false,
        };
        // Every held key's own key-down was named as pressed.
        let presses = NamedPresses::new();
        presses.note(4, None);
        let at = held_at(&raw, &backend, &presses);
        assert_eq!(at.held_keys, vec!["A", "?", "HangulMode", "ArrowUp"]);
        assert_eq!(at.held_presses, vec![1, 2, 3, 4]);
    }

    /// The worker asks the layout what a key gives, off the keyboard hook:
    /// the keystroke's own key with the modifiers and the Caps Lock state of
    /// the press, and each held key as it was pressed at its own key-down.
    #[test]
    fn the_worker_fills_in_what_the_layout_gives_a_key_and_the_keys_held_at_it() {
        use crate::capture::held_keys::HeldPress;
        use crate::capture::key_value::Held;
        let backend = ProbeBackend {
            block_focused: false,
            block_window_title: false,
        };
        let on_layout = |vk: u32| {
            let mut raw = control_key_raw_event(vk, 2);
            raw.keyboard_layout = PROBE_LAYOUT;
            raw
        };
        let named = |raw: &RawEvent| key_name(&with_key_values(raw, &backend).expect("filled"));
        let mut a = on_layout(0x41);
        assert_eq!(named(&a), "a");
        a.modifiers = (false, true, false, false);
        assert_eq!(named(&a), "A");
        a.caps_lock = true;
        assert_eq!(named(&a), "a", "Shift with Caps Lock on");
        // Ctrl gives no character: the Shift and Caps Lock state alone.
        a.modifiers = (true, false, false, false);
        assert_eq!(named(&a), "A");
        // A key the layout gives nothing, and a layout that cannot be asked.
        assert_eq!(named(&on_layout(0xBB)), "Unidentified");
        let mut unread = on_layout(0x41);
        unread.keyboard_layout = 0;
        assert_eq!(named(&unread), "Unidentified");

        // A held key is asked with what was held at its own key-down, on the
        // layout read then, whatever the event that states it carries.
        let shift = Held {
            shift: true,
            ..Held::default()
        };
        let held = |key_code: u32, with: Held, layout: i64| HeldPress {
            key_code,
            scan_code: 0,
            press: 1,
            key_value: 0,
            layout,
            held: with.index() as u8,
            input_method_on: false,
        };
        let mut click = control_key_raw_event(0, 3);
        click.event_type = RawEventType::Click;
        click.held = vec![
            held(0x42, shift, PROBE_LAYOUT),
            held(0x43, Held::default(), PROBE_LAYOUT),
            held(0x44, Held::default(), 0),
        ];
        let presses = NamedPresses::new();
        presses.note(1, None);
        let filled = with_key_values(&click, &backend).expect("filled");
        assert_eq!(filled.key_value, 0, "a click has no key of its own");
        assert_eq!(
            held_at(&filled, &backend, &presses).held_keys,
            vec!["B", "c", "Unidentified"]
        );
        // The held keys of an action are asked about where they are named,
        // so nothing has to be filled in ahead for them.
        assert_eq!(
            held_at(&click, &backend, &presses).held_keys,
            vec!["B", "c", "Unidentified"]
        );

        // A value already there is kept, and an event with nothing to fill
        // in is left as it is.
        let given = layout_key_raw_event(0x41, Some(LayoutAnswer::Char('q')), 4);
        assert!(with_key_values(&given, &backend).is_none());
        let mut scroll = control_key_raw_event(0, 5);
        scroll.event_type = RawEventType::Scroll;
        assert!(with_key_values(&scroll, &backend).is_none());
    }

    /// A platform that cannot tell whether the focused element is the desktop
    /// answers `false`: its focused element is described as before.
    #[test]
    fn a_backend_that_cannot_tell_does_not_take_the_focused_element_for_the_desktop() {
        assert!(!probe().focused_is_desktop());
    }

    // -- the key behind a dead key (docent#717) --------------------------------

    fn probe() -> ProbeBackend {
        ProbeBackend {
            block_focused: false,
            block_window_title: false,
        }
    }

    /// A key-down of `vk` on the probe layout, with or without Shift.
    fn probe_key(vk: u32, shift: bool, sequence_id: u64) -> RawEvent {
        let mut raw = control_key_raw_event(vk, sequence_id);
        raw.keyboard_layout = PROBE_LAYOUT;
        raw.keyboard_thread = PROBE_THREAD;
        raw.modifiers = (false, shift, false, false);
        raw
    }

    /// The name a worker with `state` gives the key-down `raw`.
    fn named_in(state: &mut WorkerState, raw: &RawEvent) -> String {
        let named = key_as_named(raw, &probe(), state);
        key_name(named.as_ref().unwrap_or(raw))
    }

    /// A worker's state once the probe thread had a key that gives something
    /// (a `q`, which no accent of the probe layout makes anything with): no
    /// accent waits in it. A recording starts with no thread known
    /// ([`regression_836_at_the_start_no_thread_is_known`]).
    fn settled(presses: Arc<NamedPresses>) -> WorkerState {
        let mut state = WorkerState::new(presses, Arc::default(), Arc::default());
        assert_eq!(named_in(&mut state, &probe_key(0x51, false, 0)), "q");
        state
    }

    /// At the start of a recording a program can hold an accent from before
    /// it: the first key an accent of the layout would rename is not known,
    /// the key behind a dead key pressed first is not known, and a key no
    /// accent would rename keeps its name.
    #[test]
    fn regression_836_at_the_start_no_thread_is_known() {
        let start = || {
            WorkerState::new(
                Arc::new(NamedPresses::new()),
                Arc::default(),
                Arc::default(),
            )
        };
        let mut state = start();
        assert_eq!(
            named_in(&mut state, &probe_key(0x45, false, 1)),
            "Unidentified"
        );
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 2)), "e");
        let mut state = start();
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 1)),
            "Dead"
        );
        assert_eq!(
            named_in(&mut state, &probe_key(0x45, false, 2)),
            "Unidentified"
        );
        let mut state = start();
        assert_eq!(named_in(&mut state, &probe_key(0x51, false, 1)), "q");
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 2)), "e");
        // Each thread by itself.
        let mut elsewhere = probe_key(0x45, false, 3);
        elsewhere.keyboard_thread = PROBE_THREAD + 1;
        assert_eq!(named_in(&mut state, &elsewhere), "Unidentified");
        // Ctrl and a letter is named whatever waits.
        let mut state = start();
        let mut ctrl_e = probe_key(0x45, false, 1);
        ctrl_e.modifiers = (true, false, false, false);
        assert_eq!(named_in(&mut state, &ctrl_e), "e");
    }

    /// The names of `keys` (a key code, and whether Shift is held), pressed
    /// in turn on the probe layout.
    fn names_in_turn(keys: &[(u32, bool)]) -> Vec<String> {
        let mut state = settled(Arc::new(NamedPresses::new()));
        keys.iter()
            .enumerate()
            .map(|(at, &(vk, shift))| named_in(&mut state, &probe_key(vk, shift, at as u64 + 1)))
            .collect()
    }

    const DEAD: (u32, bool) = (PROBE_DEAD_KEY, false);
    const E: (u32, bool) = (0x45, false);

    // Regression: #717 — a browser names the key pressed behind a dead key by
    // the character the two make (measured in Chrome on a Danish layout); the
    // desktop named it by the key's own character.
    // https://github.com/Arsarneq/docent/issues/717
    #[test]
    fn regression_717_the_key_behind_a_dead_key_is_named_by_what_the_two_make() {
        assert_eq!(names_in_turn(&[DEAD, E]), ["Dead", "é"]);
        assert_eq!(names_in_turn(&[DEAD, (0x41, true)]), ["Dead", "Á"]);
        assert_eq!(names_in_turn(&[DEAD, (0x20, false)]), ["Dead", "\u{b4}"]);
        assert_eq!(names_in_turn(&[(PROBE_DEAD_KEY, true), E]), ["Dead", "è"]);
        // The accent is used once.
        assert_eq!(names_in_turn(&[DEAD, E, E]), ["Dead", "é", "e"]);
    }

    #[test]
    fn regression_717_a_key_the_accent_makes_nothing_with_keeps_its_name() {
        assert_eq!(names_in_turn(&[DEAD, (0x51, false)]), ["Dead", "q"]);
        // It took the accent away.
        assert_eq!(names_in_turn(&[DEAD, (0x51, false), E]), ["Dead", "q", "e"]);
        // A second dead key.
        assert_eq!(names_in_turn(&[DEAD, DEAD, E]), ["Dead", "Dead", "e"]);
        // Ctrl with a letter is named by the letter, as with no accent.
        let mut state = settled(Arc::new(NamedPresses::new()));
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 1)),
            "Dead"
        );
        let mut ctrl_a = probe_key(0x41, false, 2);
        ctrl_a.modifiers = (true, false, false, false);
        assert_eq!(named_in(&mut state, &ctrl_a), "a");
    }

    #[test]
    fn regression_717_a_key_that_gives_nothing_leaves_the_accent_for_the_next() {
        // An arrow key between the dead key and the letter.
        assert_eq!(
            names_in_turn(&[DEAD, (0x25, false), E]),
            ["Dead", "ArrowLeft", "é"]
        );
        // Enter gives a control character: it takes the accent away.
        assert_eq!(
            names_in_turn(&[DEAD, (0x0D, false), E]),
            ["Dead", "Enter", "e"]
        );
    }

    #[test]
    fn regression_717_a_shift_key_and_an_injected_character_leave_the_accent_waiting() {
        let mut state = settled(Arc::new(NamedPresses::new()));
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 1)),
            "Dead"
        );
        // An injected character reaches the program past the layout.
        let mut packet = probe_key(VK_PACKET, false, 2);
        packet.callback_params[0] = i64::from(u32::from('x'));
        assert_eq!(named_in(&mut state, &packet), "x");
        assert!(is_modifier_only_key(&named_in(
            &mut state,
            &probe_key(0x10, false, 3)
        )));
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 4)), "é");
    }

    /// A key the system may act on itself (the Windows key held) may never
    /// reach the layout: behind an accent its name and what waits after it
    /// are not known; with no accent waiting it changes nothing.
    #[test]
    fn regression_717_a_key_the_system_may_take_is_not_known_behind_an_accent() {
        let win = |vk: u32, sequence_id: u64| {
            let mut raw = probe_key(vk, false, sequence_id);
            raw.modifiers = (false, false, false, true);
            raw
        };
        let mut state = settled(Arc::new(NamedPresses::new()));
        assert_eq!(named_in(&mut state, &win(0x45, 1)), "e");
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 2)), "e");
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 3)),
            "Dead"
        );
        assert_eq!(named_in(&mut state, &win(0x45, 4)), "Unidentified");
        assert_eq!(
            named_in(&mut state, &probe_key(0x45, false, 5)),
            "Unidentified"
        );
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 6)), "e");
        // The same for a key outside the recording.
        let backend = probe();
        let mut state = settled(Arc::new(NamedPresses::new()));
        note_unrecorded_key(
            PROBE_LAYOUT,
            PROBE_THREAD,
            PROBE_DEAD_KEY,
            0,
            &backend,
            &mut state.accents,
        );
        note_unrecorded_key(
            PROBE_LAYOUT,
            PROBE_THREAD,
            0x45,
            SYSTEM_MAY_TAKE,
            &backend,
            &mut state.accents,
        );
        assert_eq!(
            named_in(&mut state, &probe_key(0x45, false, 1)),
            "Unidentified"
        );
    }

    /// docent#836: programs differ in whether an accent begun in one window
    /// is used in another, so a key behind a dead key pressed in a window of
    /// another thread is not known, recorded or not.
    #[test]
    fn regression_836_a_key_behind_a_dead_key_of_another_thread_is_not_known() {
        let backend = probe();
        let other_thread = PROBE_THREAD + 1;
        // The dead key outside the recording, in another thread.
        let mut state = settled(Arc::new(NamedPresses::new()));
        note_unrecorded_key(
            PROBE_LAYOUT,
            other_thread,
            PROBE_DEAD_KEY,
            0,
            &backend,
            &mut state.accents,
        );
        assert_eq!(
            named_in(&mut state, &probe_key(0x45, false, 1)),
            "Unidentified"
        );
        // The dead key recorded, the key behind it in another window.
        let mut state = settled(Arc::new(NamedPresses::new()));
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 1)),
            "Dead"
        );
        let mut elsewhere = probe_key(0x45, false, 2);
        elsewhere.keyboard_thread = other_thread;
        assert_eq!(named_in(&mut state, &elsewhere), "Unidentified");
        assert_eq!(
            named_in(&mut state, &probe_key(0x45, false, 3)),
            "Unidentified"
        );
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 4)), "e");
    }

    /// The thread is the one the keyboard hook read at the key-down
    /// ([`RawEvent::keyboard_thread`]), whichever window of it the key is
    /// attributed to, and whether or not that window still exists.
    #[test]
    fn regression_836_the_thread_of_a_key_is_the_one_read_at_its_key_down() {
        let mut state = settled(Arc::new(NamedPresses::new()));
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 1)),
            "Dead"
        );
        // Another window of the same thread (a dialog of the program).
        let mut dialog = probe_key(0x45, false, 2);
        dialog.window_handle += 1;
        assert_eq!(named_in(&mut state, &dialog), "é");
        // The same window handle with another thread read.
        let mut state = settled(Arc::new(NamedPresses::new()));
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 1)),
            "Dead"
        );
        let mut elsewhere = probe_key(0x45, false, 2);
        elsewhere.keyboard_thread = PROBE_THREAD + 1;
        assert_eq!(named_in(&mut state, &elsewhere), "Unidentified");
    }

    #[test]
    fn regression_717_a_key_outside_the_recording_is_taken_into_the_accents_that_wait() {
        let backend = probe();
        // A dead key pressed in a window that is not recorded: the key behind
        // it, in a recorded window, is the composed one.
        let mut state = settled(Arc::new(NamedPresses::new()));
        note_unrecorded_key(
            PROBE_LAYOUT,
            PROBE_THREAD,
            PROBE_DEAD_KEY,
            0,
            &backend,
            &mut state.accents,
        );
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 1)), "é");
        // A letter pressed there takes a recorded dead key's accent away.
        let mut state = settled(Arc::new(NamedPresses::new()));
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 1)),
            "Dead"
        );
        note_unrecorded_key(
            PROBE_LAYOUT,
            PROBE_THREAD,
            0x51,
            0,
            &backend,
            &mut state.accents,
        );
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 2)), "e");
        // With Shift held there, the dead key is the grave accent.
        let shift = crate::capture::key_value::Held {
            shift: true,
            ..Default::default()
        };
        let mut state = settled(Arc::new(NamedPresses::new()));
        note_unrecorded_key(
            PROBE_LAYOUT,
            PROBE_THREAD,
            PROBE_DEAD_KEY,
            shift.index() as u8,
            &backend,
            &mut state.accents,
        );
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 1)), "è");
        // A Shift key and an injected character there change nothing.
        let mut state = settled(Arc::new(NamedPresses::new()));
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 1)),
            "Dead"
        );
        note_unrecorded_key(
            PROBE_LAYOUT,
            PROBE_THREAD,
            0xA0,
            0,
            &backend,
            &mut state.accents,
        );
        note_unrecorded_key(
            PROBE_LAYOUT,
            PROBE_THREAD,
            VK_PACKET,
            0,
            &backend,
            &mut state.accents,
        );
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 2)), "é");
    }

    #[test]
    fn regression_717_a_key_is_not_named_where_it_is_not_known_whether_an_accent_waits() {
        // A key on a layout that cannot be asked: it may have been a dead
        // key. The next key an accent would rename has no name; the one
        // behind it has.
        let mut state = settled(Arc::new(NamedPresses::new()));
        let mut unread = probe_key(0xBA, false, 1);
        unread.keyboard_layout = 0;
        assert_eq!(named_in(&mut state, &unread), "Unidentified");
        assert_eq!(
            named_in(&mut state, &probe_key(0x45, false, 2)),
            "Unidentified"
        );
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 3)), "e");
        // A key with a name of its own keeps it.
        let mut state = settled(Arc::new(NamedPresses::new()));
        assert_eq!(named_in(&mut state, &unread), "Unidentified");
        assert_eq!(
            named_in(&mut state, &probe_key(0x25, false, 2)),
            "ArrowLeft"
        );
    }

    #[test]
    fn regression_717_a_held_key_is_named_as_its_own_key_down_was() {
        use crate::capture::held_keys::HeldPress;
        let presses = Arc::new(NamedPresses::new());
        let mut state = settled(Arc::clone(&presses));
        assert_eq!(
            named_in(&mut state, &probe_key(PROBE_DEAD_KEY, false, 1)),
            "Dead"
        );
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 2)), "é");
        assert_eq!(named_in(&mut state, &probe_key(0x45, false, 3)), "e");
        let held = |key_code: u32, press: u64| HeldPress {
            key_code,
            scan_code: 0,
            press,
            key_value: 0,
            layout: PROBE_LAYOUT,
            held: 0,
            input_method_on: false,
        };
        // A click on another worker, with the keys of the three key-downs
        // held: each is named as its `key` action was.
        let mut click = control_key_raw_event(0, 4);
        click.event_type = RawEventType::Click;
        click.held = vec![held(PROBE_DEAD_KEY, 1), held(0x45, 2), held(0x45, 3)];
        assert_eq!(
            held_at(&click, &probe(), &presses).held_keys,
            vec!["Dead", "é", "e"]
        );
        // A key-down the typing worker has not got to is waited for, and
        // named `Unidentified` where its name does not come; a key with a
        // name of its own is not waited for.
        click.held = vec![held(0x45, 9), held(0x26, 10)];
        let asked = Instant::now();
        assert_eq!(
            held_at(&click, &probe(), &presses).held_keys,
            vec!["Unidentified", "ArrowUp"]
        );
        assert!(asked.elapsed() >= HELD_NAME_WAIT);
        assert!(
            asked.elapsed() < HELD_NAME_WAIT * 4,
            "one wait, for one key"
        );
        // One wait for the action, whatever number of its held keys has
        // no name yet; and a key-down that had no name in time is not
        // waited for at the next action.
        click.held = vec![held(0x45, 9), held(0x45, 11), held(0x45, 12)];
        let asked = Instant::now();
        assert_eq!(
            held_at(&click, &probe(), &presses).held_keys,
            vec!["Unidentified", "Unidentified", "Unidentified"]
        );
        assert!(
            asked.elapsed() < HELD_NAME_WAIT * 2,
            "one wait, for the action"
        );
        let asked = Instant::now();
        click.held = vec![held(0x45, 9), held(0x45, 11), held(0x45, 12)];
        let _ = held_at(&click, &probe(), &presses);
        assert!(asked.elapsed() < HELD_NAME_WAIT, "not waited for again");
        // A name that comes while the click's worker waits is the key's.
        let naming = {
            let presses = Arc::clone(&presses);
            thread::spawn(move || {
                thread::sleep(HELD_NAME_WAIT / 4);
                presses.note(13, None);
            })
        };
        click.held = vec![held(0x45, 13)];
        assert_eq!(held_at(&click, &probe(), &presses).held_keys, vec!["e"]);
        naming.join().unwrap();
        // And one that comes after the wait is the key's from then on.
        presses.note(9, None);
        click.held = vec![held(0x45, 9)];
        assert_eq!(held_at(&click, &probe(), &presses).held_keys, vec!["e"]);
    }

    /// Through the pool: the keys of a field that reports no value change are
    /// written as keys, the one behind the dead key by what the two make; a
    /// key outside the recording is taken in the order pressed.
    #[test]
    fn regression_717_the_pool_names_the_key_behind_a_dead_key() {
        let (mut pool, rx) = pool_with_probe_backend(false, false);
        // The first key of the thread: from it on no accent waits there.
        pool.dispatch(probe_key(0x51, false, 1));
        pool.dispatch(probe_key(PROBE_DEAD_KEY, false, 2));
        pool.dispatch(probe_key(0x45, false, 3));
        pool.unrecorded_key(PROBE_LAYOUT, PROBE_THREAD, PROBE_DEAD_KEY, 0);
        pool.dispatch(probe_key(0x45, false, 4));
        pool.dispatch(probe_key(0x45, false, 5));
        thread::sleep(Duration::from_millis(100));
        pool.shutdown_with_timeout(Duration::from_secs(5));
        assert_eq!(
            key_names(&drain_events(&rx)),
            vec!["q", "Dead", "é", "é", "e"]
        );
    }

    #[test]
    fn a_punctuation_key_is_printable_input_whatever_the_layout_answered() {
        let mut raw = layout_key_raw_event(0xE2, Some(LayoutAnswer::Char('<')), 1);
        assert!(is_printable_key(&raw));
        // Without an answer it has no name and is still a typing key: the
        // typing table decides by the key's code (is_typing_key_code).
        raw.key_value = 0;
        assert_eq!(key_name(&raw), "Unidentified");
        assert!(is_printable_key(&raw));
    }

    #[test]
    fn every_key_with_a_name_of_its_own_stays_a_key_in_a_password_field() {
        use crate::capture::key_value::named_key;
        for language in [0_u16, 0x11, 0x12] {
            for vk in 0..=0xFF_u32 {
                let Some(name) = named_key(vk, language) else {
                    continue;
                };
                let raw = control_key_raw_event(vk, 1);
                // The key an input method took names no key of its own: what
                // was pressed is a typing key, so it is masked as text.
                assert_eq!(
                    enters_text_in_password_field(&raw, name),
                    name == "Process",
                    "{name}"
                );
            }
        }
        // A character, a dead key and a key with no name are text there.
        let raw = control_key_raw_event(0x41, 1);
        for name in ["a", "A", "?", "Space", "Dead", "Unidentified"] {
            assert!(enters_text_in_password_field(&raw, name), "{name}");
        }
    }

    /// The keys that enter no character are a closed list: exactly the names
    /// of the keys with a name of their own, `Process` excepted, and `Alt`,
    /// the name an Alt pressed alone is written by. A name no key is given
    /// has no place on it.
    #[test]
    fn the_keys_that_enter_no_character_are_the_keys_with_a_name_of_their_own() {
        use crate::capture::key_value::named_key;
        let mut named: Vec<&str> = [0_u16, 0x11, 0x12]
            .into_iter()
            .flat_map(|language| (0..=0xFF_u32).filter_map(move |vk| named_key(vk, language)))
            .filter(|name| *name != "Process" && !is_function_key_name(name))
            .chain([ALT_KEY])
            .collect();
        named.sort_unstable();
        named.dedup();
        let mut listed = NON_TEXT_KEY_NAMES.to_vec();
        listed.sort_unstable();
        assert_eq!(listed, named);
    }

    // -- keys numbered per window (docent#761) -------------------------------

    /// Each window answers the number of its own latest key, from one count,
    /// so a key in another window moves nothing for it; a number is never 0.
    #[test]
    fn keys_are_numbered_per_window_from_one_count() {
        let keys = KeyNumbers::new();
        assert_eq!(keys.latest(7), KeyNumbers::NOT_REMEMBERED);
        let first = keys.number(7);
        assert_ne!(first, 0);
        assert_eq!(keys.latest(7), first);
        let other = keys.number(8);
        assert!(other > first);
        assert_eq!(keys.latest(7), first, "a key in another window");
        let second = keys.number(7);
        assert!(second > other);
        assert_eq!(keys.latest(7), second);
        assert_eq!(keys.latest(8), other);
    }

    /// A window let go answers no key's number, so a read checked against it
    /// is not taken; noted again, it answers its new latest key.
    #[test]
    fn a_window_let_go_answers_no_keys_number() {
        let keys = KeyNumbers::new();
        let first = keys.number(1);
        for window in 2..=KeyNumbers::WINDOWS as i64 + 1 {
            keys.number(window);
        }
        assert_eq!(keys.latest(1), KeyNumbers::NOT_REMEMBERED);
        let again = keys.number(1);
        assert!(again > first);
        assert_eq!(keys.latest(1), again);
    }

    /// Shift, Control and Alt change no text: their keystrokes carry the
    /// window's latest number and move nothing for a read of the window; a
    /// window with no key yet numbers its first, whatever the key.
    #[test]
    fn a_shift_control_or_alt_key_moves_no_windows_count() {
        let keys = KeyNumbers::new();
        let first = keys.for_key(3, 0xA0);
        assert_ne!(first, 0, "a window's first key is numbered");
        let a = keys.for_key(3, u32::from(b'A'));
        assert!(a > first);
        for vk in [0x10, 0x11, 0x12, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5] {
            assert_eq!(keys.for_key(3, vk), a, "key {vk:#x}");
        }
        assert_eq!(keys.latest(3), a);
        for vk in [0x08, 0x09, 0x0D, 0x14, 0x20, 0x5B, u32::from(b'B')] {
            assert!(numbers_key(vk), "key {vk:#x}");
        }
        assert!(keys.for_key(3, u32::from(b'B')) > a);
    }

    /// The window let go is the one whose latest key is the oldest: a window
    /// typed into again keeps its place, whatever order the windows came in.
    #[test]
    fn the_window_let_go_is_the_one_with_the_oldest_key() {
        let keys = KeyNumbers::new();
        for window in 1..=KeyNumbers::WINDOWS as i64 {
            keys.number(window);
        }
        let again = keys.number(1);
        keys.number(KeyNumbers::WINDOWS as i64 + 1);
        assert_eq!(keys.latest(1), again, "typed into again, kept");
        assert_eq!(keys.latest(2), KeyNumbers::NOT_REMEMBERED, "the oldest");
        for window in 3..=KeyNumbers::WINDOWS as i64 + 1 {
            assert_ne!(keys.latest(window), KeyNumbers::NOT_REMEMBERED);
        }
    }

    /// The number rides above the layout character and the repeat mark
    /// without touching either, and only a keystroke carries one.
    #[test]
    fn a_key_number_rides_beside_the_layout_character_and_the_repeat_mark() {
        let mut raw = control_key_raw_event(0xBA, 1);
        raw.callback_params[3] = i64::from(';' as u32)
            | crate::capture::held_keys::KEY_REPEAT_PARAM
            | key_number_param(5);
        assert_eq!(key_number_of(&raw), 5);
        assert!(is_repeat(&raw));
        assert_eq!(
            crate::capture::held_keys::layout_char_of(raw.callback_params[3]),
            ';' as u32
        );
        raw.callback_params[3] = i64::from(u32::MAX) | key_number_param(KEY_NUMBER_MASK);
        assert_eq!(key_number_of(&raw), KEY_NUMBER_MASK);
        assert!(!is_repeat(&raw));
        raw.event_type = RawEventType::ValueChange;
        assert_eq!(key_number_of(&raw), 0);
    }

    // -- names withheld beside editable regions ------------------------------

    /// A backend for the handlers that read a description: what is focused
    /// comes from a queue, a file dialog reads one path, and `settle_names`
    /// answers with the description it was told to.
    #[derive(Default)]
    struct NamesBackend {
        focused: Mutex<std::collections::VecDeque<ElementDescription>>,
        dialog_path: Option<(String, String)>,
        settles_to: Option<ElementDescription>,
        settle_asked: Mutex<Vec<(i32, i32)>>,
        /// Inside [`AccessibilityBackend::bounded`] now, and whether each
        /// focus read was made there.
        in_bounded: std::sync::atomic::AtomicBool,
        focus_read_bounded: Mutex<Vec<bool>>,
        /// Inside [`AccessibilityBackend::bounded_for_focus`] now, and
        /// whether each focus read was made there.
        in_focus_bounded: std::sync::atomic::AtomicBool,
        focus_read_for_focus: Mutex<Vec<bool>>,
        /// A program that does not answer the search of its window:
        /// `settle_names` tells the first that it began and returns when the
        /// second is sent to or dropped.
        settle_held: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
    }

    impl NamesBackend {
        fn note_focus_read(&self) {
            self.focus_read_bounded
                .lock()
                .unwrap()
                .push(self.in_bounded.load(Ordering::SeqCst));
            self.focus_read_for_focus
                .lock()
                .unwrap()
                .push(self.in_focus_bounded.load(Ordering::SeqCst));
        }
    }

    impl AccessibilityBackend for NamesBackend {
        fn init(&mut self) -> Result<(), CaptureError> {
            Ok(())
        }
        fn cleanup(&mut self) {}
        fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
            None
        }
        fn focused_element(&self) -> Option<ElementDescription> {
            self.note_focus_read();
            self.focused.lock().unwrap().pop_front()
        }
        fn describe_focus_event(
            &self,
            _window: i64,
            _object: i64,
            _child: i64,
        ) -> Option<ElementDescription> {
            self.note_focus_read();
            None
        }
        fn bounded<R>(&self, describe: impl FnOnce() -> R) -> R {
            self.in_bounded.store(true, Ordering::SeqCst);
            let result = describe();
            self.in_bounded.store(false, Ordering::SeqCst);
            result
        }
        fn bounded_for_focus<R>(&self, describe: impl FnOnce() -> R) -> R {
            self.in_focus_bounded.store(true, Ordering::SeqCst);
            let result = self.bounded(describe);
            self.in_focus_bounded.store(false, Ordering::SeqCst);
            result
        }
        fn settle_names(&self, element: ElementDescription, x: i32, y: i32) -> ElementDescription {
            self.settle_asked.lock().unwrap().push((x, y));
            if let Some((began, release)) = self.settle_held.lock().unwrap().take() {
                let _ = began.send(());
                let _ = release.recv();
            }
            self.settles_to.clone().unwrap_or(element)
        }
        fn window_title(&self, _window_handle: i64) -> String {
            "T".to_string()
        }
        fn process_name(&self, _window_handle: i64) -> String {
            "app.exe".to_string()
        }
        fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
            self.dialog_path.clone()
        }
        fn root_window_handle(&self, window_handle: i64) -> i64 {
            window_handle
        }
        fn window_rect(&self, _window_handle: i64) -> Option<WindowRect> {
            None
        }
        fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
            None
        }
    }

    fn click_raw_event(pre_captured: Option<ElementDescription>) -> RawEvent {
        RawEvent {
            event_type: RawEventType::Click,
            screen_x: 10,
            screen_y: 20,
            pre_captured_element: pre_captured,
            ..control_key_raw_event(0, 1)
        }
    }

    fn written_elements(events: &[ActionEvent]) -> Vec<ElementDescription> {
        events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Click { element, .. } => Some(element.clone()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_pre_captured_click_is_written_as_the_backend_settles_its_names() {
        use crate::capture::element_mapping::{
            map_element_unsettled, ChainNode, NativeElementProperties,
        };
        let pre_captured = map_element_unsettled(
            NativeElementProperties {
                tag: "Button".into(),
                name: "Save".into(),
                chain: vec![
                    ChainNode::named("Window", "T"),
                    ChainNode::named("Button", "Save"),
                ],
                window_root_offset: Some(0),
                // The click's own process provides it.
                process_id: 1,
                top_level_window: 42,
                ..Default::default()
            },
            42,
        );
        let backend = NamesBackend {
            settles_to: Some(ElementDescription {
                tag: "Button".into(),
                name: Some("Save".into()),
                selector: "Window:T > Button:Save".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        handle_click(
            &click_raw_event(Some(pre_captured)),
            &backend,
            &tx,
            Some(42),
            false,
            None,
            &mut None,
            &NamedPresses::new(),
            &Arc::new(Mutex::new(PendingBuffers::new())),
        );
        assert_eq!(*backend.settle_asked.lock().unwrap(), vec![(10, 20)]);
        let written = written_elements(&drain_events(&rx));
        assert_eq!(written.len(), 1);
        assert_eq!(written[0].selector, "Window:T > Button:Save");
        assert_eq!(written[0].name.as_deref(), Some("Save"));
        // Described at the click, as every pre-captured element is.
        assert_eq!(written[0].described_after_ms, Some(0));
    }

    #[test]
    fn a_file_dialogs_clicked_item_is_read_from_the_providers_path() {
        // An item of a file dialog's list holds an edit field, so its name is
        // withheld from the written path.
        let item = ElementDescription {
            tag: "ListItem".into(),
            selector: "Window:Open > List > ListItem".into(),
            provider_selector: "Window:Open > List:Items > ListItem:a.txt".into(),
            raw_name: Some("a.txt".into()),
            ..Default::default()
        };
        let backend = NamesBackend {
            dialog_path: Some(("open".into(), r"C:\Docs\a.txt".into())),
            ..Default::default()
        };
        let pick = read_file_pick(&click_raw_event(None), &backend, &item, Some(42), &None);
        assert_eq!(pick.map(|p| p.file_path).as_deref(), Some(r"C:\Docs\a.txt"));
    }

    /// A click whose names are still being settled when its step is closed
    /// is written in that step, without the names, by the drain a commit or
    /// a stop makes for a worker that does not answer; the worker, when its
    /// program answers at last, writes nothing more for it.
    #[test]
    fn a_click_still_settling_when_its_step_closes_is_written_there_without_its_names() {
        let pressed = ElementDescription {
            tag: "ListItem".into(),
            selector: "Window > List > ListItem".into(),
            ..Default::default()
        };
        let settled = ElementDescription {
            name: Some("Notepad".into()),
            selector: "Window:Start > List:All > ListItem:Notepad".into(),
            ..pressed.clone()
        };
        let (began_tx, began_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let backend = NamesBackend {
            settles_to: Some(settled),
            settle_held: Mutex::new(Some((began_tx, release_rx))),
            ..Default::default()
        };
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let pending: SharedPendingBuffers = Arc::new(Mutex::new(PendingBuffers::new()));
        let mut raw = click_raw_event(Some(pressed));
        raw.sequence_id = 7;

        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                let mut file_pick = None;
                handle_click(
                    &raw,
                    &backend,
                    &tx,
                    Some(42),
                    false,
                    None,
                    &mut file_pick,
                    &NamedPresses::new(),
                    &pending,
                );
            });
            began_rx.recv().unwrap();
            assert!(drain_events(&rx).is_empty(), "nothing is written yet");

            // The step closes: what the worker holds is drained in place.
            lock_buffers(&pending).drain_into(&tx);
            let written = drain_events(&rx);
            assert_eq!(written.len(), 1);
            assert_eq!(written[0].sequence_id, Some(7));
            assert_eq!(written[0].context_id, Some(42));
            let ActionPayload::Click { element, .. } = &written[0].payload else {
                panic!("a click: {:?}", written[0].payload);
            };
            assert_eq!(element.name, None);
            assert_eq!(element.selector, "Window > List > ListItem");
            assert_eq!(element.described_after_ms, Some(0));

            // The program answers after the step is closed.
            release_tx.send(()).unwrap();
            worker.join().unwrap();
        });
        assert!(
            drain_events(&rx).is_empty(),
            "the click was written a second time, after its step"
        );
        assert!(lock_buffers(&pending).click_in_hand.is_none());
    }

    /// A click whose names settle before its step closes is written once,
    /// with them, and nothing of it is left for a later drain.
    #[test]
    fn a_click_settled_before_its_step_closes_is_written_once_with_its_names() {
        let pressed = ElementDescription {
            tag: "ListItem".into(),
            selector: "Window > List > ListItem".into(),
            ..Default::default()
        };
        let backend = NamesBackend {
            settles_to: Some(ElementDescription {
                name: Some("Notepad".into()),
                ..pressed.clone()
            }),
            ..Default::default()
        };
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let pending: SharedPendingBuffers = Arc::new(Mutex::new(PendingBuffers::new()));
        let mut file_pick = None;
        handle_click(
            &click_raw_event(Some(pressed)),
            &backend,
            &tx,
            Some(42),
            false,
            None,
            &mut file_pick,
            &NamedPresses::new(),
            &pending,
        );
        lock_buffers(&pending).drain_into(&tx);
        let written = drain_events(&rx);
        assert_eq!(written.len(), 1);
        let ActionPayload::Click { element, .. } = &written[0].payload else {
            panic!("a click: {:?}", written[0].payload);
        };
        assert_eq!(element.name.as_deref(), Some("Notepad"));
    }

    #[test]
    fn a_confirming_button_is_told_by_the_providers_name() {
        // A dialog's Save button whose window could not be searched: its name
        // is withheld from what is written and still tells the button.
        let button = ElementDescription {
            tag: "Button".into(),
            selector: "Window:Save As > Button".into(),
            raw_name: Some("Save".into()),
            ..Default::default()
        };
        let backend = NamesBackend {
            dialog_path: Some(("save".into(), r"C:\Docs\a.txt".into())),
            settles_to: Some(button.clone()),
            ..Default::default()
        };
        let (tx, rx) = mpsc::channel::<ActionEvent>();
        let mut file_pick = None;
        handle_click(
            &click_raw_event(Some(button)),
            &backend,
            &tx,
            Some(42),
            false,
            None,
            &mut file_pick,
            &NamedPresses::new(),
            &Arc::new(Mutex::new(PendingBuffers::new())),
        );
        let events = drain_events(&rx);
        assert!(
            events
                .iter()
                .any(|e| matches!(e.payload, ActionPayload::FileDialog { .. }))
                || file_pick.is_some(),
            "the dialog was read at the click on its Save button"
        );
    }

    #[test]
    fn a_selection_a_key_made_is_described_with_the_short_wait_the_keys_behind_it_need() {
        // A selection a key made goes to the worker that writes keys, in
        // order: a description that waited on a long search of its window
        // would hold the keys behind it. A selection no key made is routed by
        // its window and keeps the full wait.
        let bounded_reads = |key_number: i64| {
            let backend = NamesBackend {
                focused: Mutex::new(
                    [ElementDescription {
                        tag: "ListItem".into(),
                        selector: "Window:T > ListItem".into(),
                        ..Default::default()
                    }]
                    .into(),
                ),
                ..Default::default()
            };
            let (tx, _rx) = mpsc::channel::<ActionEvent>();
            let pending: SharedPendingBuffers = Arc::new(Mutex::new(PendingBuffers::new()));
            let mut state = WorkerState::new(
                Arc::new(NamedPresses::new()),
                Arc::default(),
                Arc::default(),
            );
            let mut raw = RawEvent {
                event_type: RawEventType::Selection,
                ..control_key_raw_event(0, 1)
            };
            raw.callback_params[2] = key_number;
            handle_selection(&raw, &backend, &tx, Some(42), &pending, &mut state, None);
            let reads = backend.focus_read_bounded.lock().unwrap().clone();
            reads
        };
        assert_eq!(bounded_reads(7), vec![true]);
        assert_eq!(bounded_reads(0), vec![false]);
    }

    #[test]
    fn a_call_and_a_search_each_end_before_a_stopping_worker_is_left_behind() {
        use crate::capture::element_mapping::{
            LONGEST_DESCRIPTION_SEEN, LONGEST_SEARCHING_DESCRIPTION_SEEN, SEARCH_END,
            UIA_CALL_TIMEOUT,
        };
        // No call or search seen to answer is cut off.
        assert!(UIA_CALL_TIMEOUT > LONGEST_DESCRIPTION_SEEN);
        assert!(SEARCH_END > LONGEST_SEARCHING_DESCRIPTION_SEEN);
        // One call to a program that does not answer, and a search of slow
        // calls, each end while a stop still waits for the worker.
        assert!(UIA_CALL_TIMEOUT < WORKER_SHUTDOWN_TIMEOUT);
        assert!(SEARCH_END < WORKER_SHUTDOWN_TIMEOUT);
    }

    #[test]
    fn the_element_a_focus_change_names_for_the_keys_is_described_with_the_short_wait() {
        // The keys of a dialog just opened take the element described at its
        // focus change, and give it up after a short while: a description
        // that waited on the dialog's first search would come too late.
        let backend = NamesBackend {
            focused: Mutex::new(
                [ElementDescription {
                    tag: "Edit".into(),
                    selector: "Window:Save As > Edit".into(),
                    ..Default::default()
                }]
                .into(),
            ),
            ..Default::default()
        };
        let described = describe_focus_change(&backend, 1, 0, 0, 0);
        assert!(described.is_some());
        // Both reads, the focus event's and the focused element's, with the
        // short wait of a focus change: its search, where it may not wait
        // for one, is handed on.
        assert_eq!(
            *backend.focus_read_bounded.lock().unwrap(),
            vec![true, true]
        );
        assert_eq!(
            *backend.focus_read_for_focus.lock().unwrap(),
            vec![true, true]
        );
    }

    #[test]
    fn a_select_in_a_control_whose_name_is_withheld_takes_no_value_from_that_name() {
        // A list that holds an edit field, named by what it holds, reports a
        // selection with no item readable: the name it is written without is
        // not written as the value either.
        let list = |name: Option<&str>, raw_name: Option<&str>| ElementDescription {
            tag: "List".into(),
            name: name.map(str::to_string),
            selector: "Window:T > List".into(),
            raw_name: raw_name.map(str::to_string),
            ..Default::default()
        };
        let select_values = |focused: ElementDescription| {
            let backend = NamesBackend {
                focused: Mutex::new([focused].into()),
                ..Default::default()
            };
            let (tx, rx) = mpsc::channel::<ActionEvent>();
            let pending: SharedPendingBuffers = Arc::new(Mutex::new(PendingBuffers::new()));
            let mut state = WorkerState::new(
                Arc::new(NamedPresses::new()),
                Arc::default(),
                Arc::default(),
            );
            handle_selection(
                &RawEvent {
                    event_type: RawEventType::Selection,
                    ..control_key_raw_event(0, 1)
                },
                &backend,
                &tx,
                Some(42),
                &pending,
                &mut state,
                None,
            );
            drain_events(&rx)
                .into_iter()
                .filter_map(|e| match e.payload {
                    ActionPayload::Select { value, .. } => Some(value),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            select_values(list(None, Some("Notes QXJZ"))),
            vec![String::new()]
        );
        // A name that is written is the value, as before.
        assert_eq!(
            select_values(list(Some("Colours"), None)),
            vec!["Colours".to_string()]
        );
    }

    #[test]
    fn two_fields_at_one_place_stay_apart_where_the_platform_says_they_differ() {
        // Typing is grouped by the written path, which sibling fields share;
        // the platform's answer that they are two elements keeps them apart.
        let first = FieldIdentity::after(FieldIdentity::default(), None);
        let second = FieldIdentity::after(first, Some(false));
        let field = |identity| ElementDescription {
            tag: "Edit".into(),
            selector: "Window:T > Edit".into(),
            place_in_window: Some("Edit".into()),
            identity,
            ..Default::default()
        };
        assert!(!same_field(&field(first), &field(second)));
        assert!(same_field(&field(first), &field(first)));
        // With no answer the place decides.
        assert!(same_field(
            &field(FieldIdentity::default()),
            &field(FieldIdentity::default())
        ));
        // Unless the providers report another name or another id.
        let named = |name: &str| ElementDescription {
            raw_name: Some(name.into()),
            ..field(FieldIdentity::default())
        };
        assert!(!same_field(&named("Full name"), &named("Card number")));
        assert!(same_field(&named("Full name"), &named("Full name")));
        let with_id = |id: &str| ElementDescription {
            id: Some(id.into()),
            ..field(FieldIdentity::default())
        };
        assert!(!same_field(&with_id("fullname"), &with_id("ssn")));
    }
}
