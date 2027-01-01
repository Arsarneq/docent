// Capture layer — platform-agnostic trait and shared data types.
//
// Each platform (Windows, macOS, Linux) implements the `CaptureLayer` trait.
// Data structures here map directly to the desktop `.docent.json` schema
// contract, composed from the source layers `schemas/shared.schema.json` +
// `schemas/desktop.shared.schema.json` + `schemas/desktop-windows.delta.json`
// (published as `schemas/dist/desktop-windows.schema.json`; exported files
// carry the schema version in their `docent_format` stamp).

pub mod action_mapping;
pub mod coordinate;
pub mod element_mapping;
pub mod held_keys;
pub mod hook_diagnostics;
pub mod hook_watch;
pub mod key_value;
pub mod language;
pub mod layout_file;
pub mod physical_key;
pub mod pre_capture;
pub mod scroll;
pub mod selection_input;
pub mod timing;
pub mod timing_lines;
pub mod value_listener;
pub mod waiting_accents;
pub mod worker_pool;

#[cfg(target_os = "windows")]
pub mod windows;

/// Generated Win32 bindings — the output of the pinned windows-bindgen (the
/// version `tools/bindgen/Cargo.toml` names) over the `filter.txt` of
/// `tools/bindgen/` (the flat layout), never hand-edited.
/// Regenerate from inside the repository, under the Rust version its
/// `rust-toolchain.toml` names: `cargo run --locked --manifest-path
/// packages/desktop/src-tauri/tools/bindgen/Cargo.toml`;
/// CI's lint job reds a committed file that differs from a fresh run. The allows
/// cover the Win32 spellings and the declarations this crate does not call.
#[cfg(target_os = "windows")]
#[rustfmt::skip]
#[allow(non_snake_case, non_camel_case_types, non_upper_case_globals, dead_code, unused_imports, clippy::all)]
pub mod win32_bindings;

/// The `UIAutomationCoreApi.h` surface the Win32 metadata does not carry
/// (microsoft/windows-rs#5111): hand-written `link!` declarations and the
/// typed UI Automation ids, each paired with its SDK header line.
#[cfg(target_os = "windows")]
pub mod uia_core_api;

/// Owning wrapper over the generated `VARIANT`: a value it holds is cleared
/// exactly once.
#[cfg(target_os = "windows")]
pub mod variant;

// Placeholder backend for platforms without a native implementation yet
// (Linux/X11 #84, Wayland #85). Keeps the crate compiling on every
// target while the cross-platform seam is prepared (#97). (macOS is out of
// scope — see #83.)
#[cfg(not(target_os = "windows"))]
pub mod stub;

/// The platform-specific capture implementation for the current target.
///
/// Each platform module exposes a struct implementing [`CaptureLayer`]; this
/// alias lets the rest of the crate refer to it without `#[cfg]` at every use
/// site. New platforms add their own `#[cfg(target_os = ...)]` arm here —
/// replace the [`stub::UnsupportedCapture`] fallback with the real type once a
/// native backend lands.
#[cfg(target_os = "windows")]
pub type Capture = windows::WindowsCapture;

/// Fallback for not-yet-supported platforms (Linux). See [`stub`].
#[cfg(not(target_os = "windows"))]
pub type Capture = stub::UnsupportedCapture;

use serde::Serialize;
use std::sync::mpsc::Sender;

// ---------------------------------------------------------------------------
// CaptureLayer trait
// ---------------------------------------------------------------------------

/// Platform-agnostic capture layer trait.
///
/// Each platform (Windows, macOS, Linux) implements this trait to observe
/// native application interactions and forward structured `ActionEvent`s
/// to the frontend via the provided channel.
pub trait CaptureLayer: Send + 'static {
    /// Start capturing interactions.
    /// Actions are sent through the provided `Sender<ActionEvent>` channel.
    fn start(&mut self, sender: Sender<ActionEvent>) -> Result<(), CaptureError>;

    /// Stop capturing interactions.
    ///
    /// Runs the in-order commit flush barrier as it stops — draining every
    /// worker's completed-but-held actions behind the events so far and emitting
    /// the [`ActionPayload::BarrierComplete`] sentinel last — then tears down, so
    /// a step commit reaches completeness through `stop` alone (no separate
    /// [`commit_barrier`](CaptureLayer::commit_barrier) round-trip). Returns the
    /// [`BarrierReport`]; the frontend waits for the matching sentinel before
    /// it goes on. `barrier_id` is `0` when no capture was active, and
    /// the report's `completion` field states how the barrier completed — a
    /// barrier that could not run marker-ordered recovers the held buffers by
    /// fallback drain and says so ([`BarrierCompletion`]).
    fn stop(&mut self) -> Result<BarrierReport, CaptureError>;

    /// Measure the capture timings or not: not while a re-record is open.
    /// Holds for the running capture and for every capture started after,
    /// until told otherwise. A capture that measured at no time while it ran
    /// writes no block. The default does nothing, for a backend that keeps
    /// no timings.
    fn set_timings_measuring(&mut self, _measuring: bool) {}

    /// The recording the next capture starts in, and the windows its entries
    /// are in (every version of its steps and the step's pending actions).
    /// Where it holds any, no action of that capture is the recording's first
    /// context; a window the last capture in the same recording introduced
    /// stays introduced only while the recording holds an entry in it, so the
    /// first action in any other takes the switch that introduces it
    /// (DCP-20). Holds for every capture started after, until told otherwise.
    /// The default does nothing, for a backend that writes no switches.
    fn set_recording_contexts(&mut self, _recording: &str, _windows: &[i64]) {}

    /// Check if capture is currently active.
    fn is_active(&self) -> bool;

    /// Check if required platform permissions are granted.
    fn check_permissions(&self) -> PermissionStatus;

    /// List visible windows for target application selection.
    fn list_windows(&self) -> Result<Vec<WindowInfo>, CaptureError>;

    /// Set the process ID to exclude from capture (self-capture exclusion).
    /// Pass `None` to disable exclusion.
    fn set_excluded_pid(&mut self, pid: Option<u32>);

    /// Set the process ID to include (target app filtering).
    /// When set, only events from this PID are captured.
    /// Pass `None` to capture all applications.
    fn set_included_pid(&mut self, pid: Option<u32>);

    /// Run the step-commit flush barrier (docent#298).
    ///
    /// Drains every worker's completed-but-held actions into the action stream,
    /// emits a [`ActionPayload::BarrierComplete`] sentinel that the frontend
    /// waits on to confirm delivery, and returns a [`BarrierReport`]. Bounded: a
    /// worker wedged in an unresponsive accessibility call cannot stall the
    /// commit — its buffers are rescued in place — and a barrier whose in-order
    /// path cannot report within its bound recovers the held buffers by fallback
    /// drain, reported as such in the report's `completion` field. A no-op
    /// returning `barrier_id: 0` (completion `not_run`) when no capture is
    /// active — nothing is buffered — or on a platform with no capture backend.
    fn commit_barrier(&self) -> Result<BarrierReport, CaptureError>;
}

/// How a commit flush barrier reached its completion sentinel.
///
/// A closed, positive enumeration: every barrier report carries exactly one of
/// these, so a caller can always tell a marker-ordered completion from the
/// fallback recovery — a timeout is never shaped like a success.
#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BarrierCompletion {
    /// The barrier ran in order: the flush marker travelled the input-thread
    /// FIFO behind every raw event before it, every worker drained (or was
    /// rescued in place), and the sentinel was emitted last.
    MarkerOrdered,
    /// The marker-ordered path did not report within its bound (the input
    /// thread is dead or its message pump stalled), so the pool's held buffers
    /// were drained directly — bypassing the stalled input path — and the
    /// sentinel emitted after them. Every buffered action is recovered, but
    /// the drain is by arrival, not marker-exact: actions carrying a sequence
    /// id still splice into place in the frontend's pending list; id-less ones
    /// (a scroll flushed with no arriving event — the tick or a buffer drain)
    /// append at arrival.
    FallbackDrained,
    /// No barrier ran: there was no active capture (nothing buffered, nothing
    /// to flush) or no capture backend exists on this platform. Always paired
    /// with `barrier_id` 0.
    NotRun,
}

/// Outcome of a [`CaptureLayer::stop`] or [`CaptureLayer::commit_barrier`]
/// call, returned to the frontend.
#[derive(Debug, Serialize, Clone)]
pub struct BarrierReport {
    /// Monotonic id of this commit flush barrier. The frontend waits for the
    /// matching [`ActionPayload::BarrierComplete`] sentinel on the action stream
    /// before it goes on. `0` when there was no active
    /// capture (nothing to flush).
    pub barrier_id: u64,
    /// Number of workers whose buffers had to be rescued in place because they
    /// did not acknowledge the flush within the bound (wedged or dead). `0` in
    /// the common case; a non-zero value means the barrier completed but a worker
    /// was slow — the frontend surfaces it as a warning. Meaningful only when
    /// `completion` is [`BarrierCompletion::MarkerOrdered`]: the fallback path
    /// has no acknowledgement data and reports `0`, with `completion` carrying
    /// the truth.
    pub wedged_workers: usize,
    /// How this barrier completed — see [`BarrierCompletion`]. Callers MUST NOT
    /// treat a report as a marker-ordered success without reading this field.
    pub completion: BarrierCompletion,
}

// ---------------------------------------------------------------------------
// Capture mode
// ---------------------------------------------------------------------------

/// How an action was captured.
///
/// Serialises to lowercase strings matching the schema's `capture_mode` enum:
/// `"dom"`, `"accessibility"`, `"coordinate"`.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CaptureMode {
    /// Browser DOM capture (used by the Chrome extension).
    Dom,
    /// Native accessibility API capture.
    Accessibility,
    /// Coordinate-based fallback capture.
    Coordinate,
}

// ---------------------------------------------------------------------------
// Window rectangle
// ---------------------------------------------------------------------------

/// Window position and size at capture time, in **physical pixels** — the
/// values come from `GetWindowRect` under per-monitor-v2 DPI awareness, the
/// same space as the input hook's screen coordinates. (Earlier docs claimed
/// logical pixels; issue #141 tracks stating space + unit on every
/// coordinate-bearing field.)
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct WindowRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

// ---------------------------------------------------------------------------
// Element description
// ---------------------------------------------------------------------------

/// Measured match statistics for a locator candidate — mirrors the
/// `locator_match_count` / `locator_match_index` definitions in the platform
/// schema. Both fields are independently optional: an absent field means
/// "not measured", never a guess.
#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq, Default)]
pub struct LocatorMatch {
    /// How many elements the candidate matched in its stated scope.
    /// `None` = not measured (key absent in the emitted JSON).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub match_count: Option<u32>,
    /// Zero-based position of the acted-on element among the matches.
    /// Outer `None` = not measured (key absent). `Some(None)` = JSON `null`
    /// (the candidate did not match the acted-on element; with `match_count`
    /// `None` it matched nothing at all). `Some(Some(i))` = the ordinal.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub match_index: Option<Option<u32>>,
}

/// One `locators[]` entry. Variants mirror the per-strategy shapes in
/// `schemas/desktop-windows.delta.json` exactly; the declaration order here is
/// the schema's `oneOf` order — a serialization convention that carries no
/// ranking. `LabeledBy` and `TreePath` carry no stats field: their pair is
/// never measured (the schema's cheapness rule), which this representation
/// makes unrepresentable rather than merely unlikely. `masked` is deliberately
/// not modeled: no desktop strategy is value-derived, so it can never be true
/// in the current contract.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(tag = "strategy", rename_all = "snake_case")]
pub enum LocatorEntry {
    AutomationId {
        value: String,
        #[serde(flatten)]
        stats: LocatorMatch,
    },
    RoleName {
        role: String,
        name: String,
        #[serde(flatten)]
        stats: LocatorMatch,
    },
    ClassName {
        value: String,
        #[serde(flatten)]
        stats: LocatorMatch,
    },
    LabeledBy {
        value: String,
    },
    TreePath {
        value: String,
    },
}

/// Description of a UI element, mapped from the platform's accessibility API.
///
/// Field mapping per platform:
/// - `tag`:      Windows `ControlType`, macOS `AXRole`, Linux AT-SPI2 `Role`
/// - `id`:       Windows `AutomationId`, macOS `AXIdentifier`, Linux `accessible_id`
/// - `name`:     Windows `Name`, macOS `AXTitle`/`AXDescription`, Linux `get_name()`
/// - `role`:     Localised role description
/// - `element_type`: Control subtype (e.g. `"password"`)
/// - `text`:     Visible text, truncated to 100 chars. Null for passwords.
/// - `selector`: Accessibility tree path or `"coord:{x},{y}"`
/// - `position_in_set`/`size_of_set`/`level`: provider-reported set ordinals
///   (Windows UIA PositionInSet/SizeOfSet/Level); absent when not reported.
/// - `framework_id`: per-element UI-framework identity (Windows UIA
///   FrameworkId, e.g. "Win32"/"WPF"/"XAML"); absent when not reported.
/// - `language`: the language the application declares for the element, as
///   the platform names it; null when the provider reports none and on a
///   description that carries no provider facts.
/// - `locators`: locator candidates (docent#139); omitted entirely when none
///   were observed (e.g. coordinate mode, fallback descriptions).
/// - `described_after_ms`: observed input→describe latency (docent#220). 0 =
///   described at input time (hook pre-capture); larger = the description was
///   built that long after the action's exported timestamp, against the tree
///   as it stood then. Absent for coordinate fallbacks (no accessibility
///   description was captured).
#[derive(Debug, Serialize, Clone, PartialEq, Eq, Default)]
pub struct ElementDescription {
    pub tag: String,
    pub id: Option<String>,
    pub name: Option<String>,
    pub role: Option<String>,
    #[serde(rename = "type")]
    pub element_type: Option<String>,
    pub text: Option<String>,
    /// True when `text` is a cut of the text observed; written beside
    /// `text_original_length` (docent#238).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub text_truncated: bool,
    /// The length (in characters) the text had before the cut; `Some` exactly
    /// when `text_truncated`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_original_length: Option<usize>,
    pub selector: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position_in_set: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_of_set: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub framework_id: Option<String>,
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub locators: Vec<LocatorEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub described_after_ms: Option<u64>,
    /// The element's own name where it is withheld from `name`. Internal to
    /// the action stream: the storage chokepoint judges the field's
    /// sensitivity by it and deletes it, so it is never stored.
    #[serde(rename = "_raw_name", skip_serializing_if = "Option::is_none")]
    pub raw_name: Option<String>,
    /// The element's paths with no name but its window's title. Internal to
    /// the action stream: the storage chokepoint writes them for an element
    /// it judges sensitive and deletes the field, so it is never stored.
    #[serde(rename = "_name_free", skip_serializing_if = "Option::is_none")]
    pub name_free: Option<NameFreePath>,
    /// Where a key that enters text was written on this element though it
    /// may have gone to a field typed into before a program moved the focus
    /// unreported: what each such field's sensitivity is judged by. Internal
    /// to the action stream: the storage chokepoint masks the key where any
    /// of them is a sensitive field and deletes the field, so it is never
    /// stored.
    #[serde(rename = "_moved_from", skip_serializing_if = "Vec::is_empty")]
    pub moved_from: Vec<FieldFacts>,
    /// The value the element holds, where it has one: `Some("")` for a field
    /// that is empty, `None` for an element with no value at all and for a
    /// password field. Internal to the capture layer (a `type` action's value
    /// is read from it); never written. `text` cannot say this: it falls back
    /// to the name when the value is empty.
    #[serde(skip)]
    pub value: Option<String>,
    /// The element's place under its top-level window: the control types on
    /// the path from the window's root down to the element, with no name and
    /// the root itself left out. `None`
    /// where the window's root was not found on the path. Internal to the
    /// capture layer and never written: where UI Automation gives no answer
    /// whether two descriptions of one window are of the same element, it
    /// tells it, which `selector` cannot, since the selector holds the
    /// window's title and a title changes while the element stays (an
    /// editor's unsaved mark).
    #[serde(skip)]
    pub place_in_window: Option<String>,
    /// The path with every node's name as its provider reports it. Internal
    /// to the capture layer and never written: what the capture layer's own
    /// questions about the element read (is this the element of the last
    /// focus written, which list item was clicked), since `selector` leaves
    /// names out. Empty on a description that was not mapped from a
    /// provider's properties.
    #[serde(skip)]
    pub provider_selector: String,
    /// Which element this is, as far as the platform said while the typing
    /// worker described it (see [`FieldIdentity`]). Internal to the capture
    /// layer and never written.
    #[serde(skip)]
    pub identity: FieldIdentity,
    /// The properties of a description whose window is still to be searched
    /// for editable regions (see [`UnsettledNames`]). Internal to the capture
    /// layer and never written.
    #[serde(skip)]
    pub unsettled: UnsettledNames,
    /// What provides the element (see [`ProvidedBy`]); `None` on a
    /// description read from no provider (a stand-in). Internal to the capture layer and never written:
    /// the worker judges by it whether the element is in the recording's
    /// scope (DCP-14).
    #[serde(skip)]
    pub provided_by: Option<ProvidedBy>,
}

/// What provides a described element.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProvidedBy {
    /// The id of the process that provides the element; `0` where the
    /// provider gave none.
    pub process_id: u32,
    /// The top-level window the description resolved for the element; `0`
    /// where it resolved none.
    pub window: i64,
}

impl ElementDescription {
    /// The path the capture layer's own questions about the element read:
    /// the provider's, or `selector` on a description that carries none.
    pub fn own_path(&self) -> &str {
        if self.provider_selector.is_empty() {
            &self.selector
        } else {
            &self.provider_selector
        }
    }

    /// The element's name as its provider reports it, withheld or not. For
    /// the capture layer's own questions only; never written.
    pub fn provider_name(&self) -> Option<&str> {
        self.raw_name.as_deref().or(self.name.as_deref())
    }
}

/// What the storage chokepoint judges a field's sensitivity by: the name its
/// provider reports, its automation id and its type, and nothing it holds.
#[derive(Debug, Serialize, Clone, PartialEq, Eq, Default)]
pub struct FieldFacts {
    pub name: Option<String>,
    pub id: Option<String>,
    #[serde(rename = "type")]
    pub element_type: Option<String>,
}

impl FieldFacts {
    /// The facts of `element`, its own name where it withheld it.
    pub fn of(element: &ElementDescription) -> Self {
        Self {
            name: element.provider_name().map(str::to_string),
            id: element.id.clone(),
            element_type: element.element_type.clone(),
        }
    }
}

/// An element's paths with no name but its window's title (see
/// [`ElementDescription::name_free`]).
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct NameFreePath {
    pub selector: String,
    /// The `tree_path` locator's value; absent where the description carries
    /// no such locator.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree_path: Option<String>,
}

/// The properties a description was mapped from, and its top-level window's
/// handle, kept while its window is still to be searched for editable regions:
/// a description made inside the input hook's budget runs no search, is
/// written with no name but the window's title, and is mapped again by the
/// worker once the search is done (`element_mapping::settled`). Empty on every
/// other description.
#[derive(Debug, Clone, Default)]
pub struct UnsettledNames(Option<Box<(element_mapping::NativeElementProperties, i64)>>);

impl UnsettledNames {
    pub(crate) fn holding(
        props: element_mapping::NativeElementProperties,
        window_handle: i64,
    ) -> Self {
        UnsettledNames(Some(Box::new((props, window_handle))))
    }

    /// The properties and the window handle, leaving this empty.
    pub fn take(&mut self) -> Option<(element_mapping::NativeElementProperties, i64)> {
        self.0.take().map(|held| *held)
    }

    /// The properties and the window handle, where any are held.
    pub fn held(&self) -> Option<&(element_mapping::NativeElementProperties, i64)> {
        self.0.as_deref()
    }
}

// Always equal, as `FieldIdentity` is: equality stays about how an element
// looks.
impl PartialEq for UnsettledNames {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

impl Eq for UnsettledNames {}

/// Which element a description is of, as the platform told it. At each
/// description it makes, the typing worker asks whether the element is the one
/// it described before. Descriptions linked by a run of "the same element"
/// answers share an id. A description the platform called another element
/// records the id of the one described just before it.
#[derive(Debug, Clone, Copy, Default)]
pub struct FieldIdentity(Option<IdentityMark>);

#[derive(Debug, Clone, Copy)]
struct IdentityMark {
    /// Unique in the process.
    id: u64,
    /// The id of the element described just before this one, where the
    /// platform said this is another element.
    differs_from: Option<u64>,
}

/// The next identity id. Ids are unique in the process, so two workers never
/// give the same id to different elements.
static NEXT_IDENTITY: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

impl FieldIdentity {
    /// The identity of an element just described, from the identity of the
    /// element described before it and the platform's answer whether the
    /// two are one element (`None`: no answer).
    pub fn after(before: FieldIdentity, same_element: Option<bool>) -> FieldIdentity {
        match (before.0, same_element) {
            (Some(mark), Some(true)) => FieldIdentity(Some(mark)),
            (before, answer) => FieldIdentity(Some(IdentityMark {
                id: NEXT_IDENTITY.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
                differs_from: before.filter(|_| answer == Some(false)).map(|mark| mark.id),
            })),
        }
    }

    /// Whether two descriptions are of one element, as far as the platform's
    /// answers say: `Some(true)` where they share an id, `Some(false)` where
    /// the platform said one is another element than the other, `None` where
    /// nothing it said decides.
    pub fn same_element(&self, other: &FieldIdentity) -> Option<bool> {
        let (a, b) = (self.0?, other.0?);
        if a.id == b.id {
            Some(true)
        } else if a.differs_from == Some(b.id) || b.differs_from == Some(a.id) {
            Some(false)
        } else {
            None
        }
    }
}

// Always equal, so `ElementDescription`'s derived equality stays about how an
// element looks; a hand-written one listing every field would go stale.
impl PartialEq for FieldIdentity {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

impl Eq for FieldIdentity {}

// ---------------------------------------------------------------------------
// Keyboard modifiers
// ---------------------------------------------------------------------------

/// The modifier keys held at an action, as its `modifiers` states them: AltGr
/// as `alt_graph`, and `ctrl` and `alt` only for a Ctrl key and an Alt key
/// the person held, never for the Ctrl and Alt Windows hands programs AltGr
/// as.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct Modifiers {
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
    pub meta: bool,
    pub alt_graph: bool,
}

// ---------------------------------------------------------------------------
// Held keys
// ---------------------------------------------------------------------------

/// The keys that were down when an action happened, other than the modifiers
/// and other than a `key` action's own key.
#[derive(Debug, Serialize, Clone, Default, PartialEq, Eq)]
pub struct HeldKeysAtAction {
    /// The keys by name, as their own `key` actions name them, in the order
    /// they went down.
    pub held_keys: Vec<String>,
    /// For each name, the sequence id of the key-down the key is down by.
    /// Like `sequence_id`, internal to Rust↔frontend communication: the
    /// frontend keeps a name only where that key-down was written as a `key`
    /// action, and drops this field. It has no schema counterpart.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub held_presses: Vec<u64>,
}

/// What was read of the input method at a key press (see
/// [`held_keys::InputMethodState`]), as a `key` action states it: two fields
/// of the action itself, each left out of the file where it was not read,
/// and one mark internal to the stream to the frontend (the last field).
/// The conversion mode is never there without the open status.
#[derive(Debug, Serialize, Clone, Copy, Default, PartialEq, Eq)]
pub struct InputMethodAtKey {
    /// Whether an input method was on for the control that held the
    /// keyboard focus.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_method_open: Option<bool>,
    /// The input method's conversion mode, the value the system gave.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_method_conversion_mode: Option<u32>,
    /// Set where the key is written `Unidentified` for the input method and
    /// is a key that enters no character. Like `sequence_id`, internal to
    /// Rust↔frontend communication: the frontend's sensitive-field rule goes
    /// by a key's name, which this action no longer states, and it drops the
    /// field. It has no schema counterpart.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub key_enters_no_text: bool,
}

impl From<Option<held_keys::InputMethodState>> for InputMethodAtKey {
    fn from(state: Option<held_keys::InputMethodState>) -> Self {
        Self {
            input_method_open: state.map(|s| s.open),
            input_method_conversion_mode: state.and_then(|s| s.conversion_mode),
            key_enters_no_text: false,
        }
    }
}

// ---------------------------------------------------------------------------
// Action payloads
// ---------------------------------------------------------------------------

/// Action-specific payload data.
///
/// Each user-action variant corresponds to an action type in the desktop
/// platform schema.
/// Every variant is flattened into the parent `ActionEvent` during serialisation.
// Variants embed full `ElementDescription` values (Drop carries two); events
// occur at human-input rate, so the variant-size spread is not worth boxing
// every construction and match site.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Serialize, Clone)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ActionPayload {
    /// Mouse click on an element.
    Click {
        x: f64,
        y: f64,
        modifiers: Modifiers,
        #[serde(flatten)]
        held: HeldKeysAtAction,
        element: ElementDescription,
    },
    /// Right-click (context menu) on an element.
    RightClick {
        x: f64,
        y: f64,
        modifiers: Modifiers,
        #[serde(flatten)]
        held: HeldKeysAtAction,
        element: ElementDescription,
    },
    /// Text input into an editable element.
    /// Passwords are masked as `"••••••••"`.
    Type {
        element: ElementDescription,
        value: String,
    },
    /// Selection change in a list, combo box, or tree view.
    Select {
        element: ElementDescription,
        value: String,
    },
    /// Keyboard interaction (Enter, Escape, Tab, arrow keys).
    Key {
        key: String,
        modifiers: Modifiers,
        /// True on a press key repeat generated while the key was held down,
        /// false on the press itself.
        repeat: bool,
        /// The physical key that was pressed, named by the W3C UI Events
        /// `code` values. `None` (left out of the file) where the keystroke
        /// has no physical key the table names: an injected character, a key
        /// whose scan code the table has no name for (zero among them).
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<&'static str>,
        /// What the keyboard hook read of the input method at the press.
        #[serde(flatten)]
        input_method: InputMethodAtKey,
        #[serde(flatten)]
        held: HeldKeysAtAction,
        element: ElementDescription,
    },
    /// Focus change on an element.
    Focus { element: ElementDescription },
    /// Drag operation started.
    DragStart {
        modifiers: Modifiers,
        #[serde(flatten)]
        held: HeldKeysAtAction,
        element: ElementDescription,
    },
    /// Drop operation completed.
    Drop {
        x: f64,
        y: f64,
        modifiers: Modifiers,
        #[serde(flatten)]
        held: HeldKeysAtAction,
        element: ElementDescription,
        source_element: Option<ElementDescription>,
    },
    /// Scroll interaction (debounced, threshold-filtered).
    Scroll {
        element: Option<ElementDescription>,
        scroll_top: f64,
        scroll_left: f64,
        delta_y: f64,
        delta_x: f64,
        /// The modifier keys held at the scroll's last wheel event.
        modifiers: Modifiers,
    },
    /// Window focus changed (analogous to browser tab switch).
    ContextSwitch {
        source: String,
        title: Option<String>,
    },
    /// Window opened.
    ContextOpen {
        opener_context_id: Option<i64>,
        source: Option<String>,
    },
    /// Window closed.
    ContextClose { window_closing: bool },
    /// File dialog completed with a confirmed selection.
    FileDialog {
        dialog_type: String,
        file_path: String,
        source: String,
    },
    /// Internal commit flush-barrier sentinel (docent#298). NOT a user
    /// action: it marks that every completed action produced before the
    /// flush has been emitted on the `capture:action` stream ahead of it. The
    /// frontend consumes it to confirm delivery, then drops it — like
    /// `sequence_id`, it is internal to Rust↔frontend communication and never
    /// enters the pending list or an export. It has no schema counterpart.
    BarrierComplete { barrier_id: u64 },
    /// Internal notice that the low-level hooks were handed no input while
    /// Windows saw the person's (DCP-22; [`hook_watch`]). NOT a user action:
    /// the frontend consumes it to warn on the recording view, then drops it,
    /// so it never enters the pending list or an export. It has no schema
    /// counterpart. `silent_ms` is how much later than the hooks' last call
    /// the latest input came.
    HookSilent { silent_ms: u64 },
}

// ---------------------------------------------------------------------------
// Action event
// ---------------------------------------------------------------------------

/// A single captured user interaction, ready for emission to the frontend.
///
/// Serialised and sent via Tauri's `app.emit("capture:action", event)`.
/// The `payload` field is flattened so the JSON matches the schema directly.
#[derive(Debug, Serialize, Clone)]
pub struct ActionEvent {
    pub timestamp: u64,
    pub context_id: Option<i64>,
    pub capture_mode: CaptureMode,
    /// Always `None` for desktop actions (no iframes in native apps).
    pub frame_src: Option<String>,
    pub window_rect: Option<WindowRect>,
    /// The user's ordered language preference as the platform lists it, read
    /// when the action is built ([`language::preferred_languages`]). `None`
    /// (exported as null) when the platform could not be read.
    pub preferred_languages: Option<Vec<String>>,
    /// Monotonic sequence number for frontend reorder buffer.
    /// Internal to Rust-frontend communication; stripped before export.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sequence_id: Option<u64>,
    #[serde(flatten)]
    pub payload: ActionPayload,
}

// ---------------------------------------------------------------------------
// Window info
// ---------------------------------------------------------------------------

/// Information about a visible window, used for target application selection.
#[derive(Debug, Serialize, Clone)]
pub struct WindowInfo {
    /// Platform-opaque window identifier.
    /// - Windows: `HWND` cast to `i64`
    /// - Linux (future): X11 window id / Wayland surface id
    pub window_id: i64,
    pub title: String,
    pub process_name: String,
    pub pid: u32,
}

// ---------------------------------------------------------------------------
// Permission status
// ---------------------------------------------------------------------------

/// Result of a platform permission check.
///
/// On Windows, permissions are always granted (no special entitlements needed).
/// On Linux (future), the AT-SPI2 service must be running.
#[derive(Debug, Serialize, Clone)]
pub struct PermissionStatus {
    pub granted: bool,
    pub message: Option<String>,
}

// ---------------------------------------------------------------------------
// Capture errors
// ---------------------------------------------------------------------------

/// Errors that can occur during capture operations.
///
/// `Clone` so a startup error can travel two paths at once: the input thread
/// sends it through the start-readiness handshake (making `start()` fail loudly
/// and immediately) and still returns it from its own entry function.
#[derive(Debug, Clone, thiserror::Error)]
pub enum CaptureError {
    #[error("COM initialization failed: {0}")]
    ComInit(String),

    #[error("Event hook registration failed: {0}")]
    HookFailed(String),

    #[error("Permission denied: {0}")]
    PermissionDenied(String),

    #[error("Platform error: {0}")]
    Platform(String),
}
