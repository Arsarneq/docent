// Element mapping — pure-Rust mapping from platform-provided accessibility
// properties to the platform-agnostic `ElementDescription` used in the desktop
// `.docent.json` schema contract (its layer chain is named in this module's
// `mod.rs`; exported files carry the schema version in their `docent_format`
// stamp).
//
// This module contains NO platform API calls and NO platform-specific
// constants, so it compiles and is testable on any target. Each platform
// retrieves its own native properties (and maps its own role/control-type
// system to a `tag` string) before handing a `NativeElementProperties` here.
//
// Governance declared in scripts/area-map.json (see its declared-governance entry): the element descriptions and locator candidates mapped here are .docent.json fields; the per-platform schemas are authoritative for field semantics.

use super::{ElementDescription, LocatorEntry, LocatorMatch};

// ---------------------------------------------------------------------------
// Locator measurement results (filled by the platform, consumed here)
// ---------------------------------------------------------------------------

/// Outcome of the bounded identity scan for one measured candidate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MeasuredIndex {
    /// The acted-on element was found at this zero-based position.
    Found(u32),
    /// The full match list was scanned and the element was not in it
    /// (serializes as `match_index: null`).
    NotMatched,
    /// The list was longer than the scan cap and the element was not found
    /// within it — the ordinal was not measured (key absent).
    NotMeasured,
}

/// A measured `match_count` plus the scan outcome for one candidate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MeasuredPair {
    pub count: u32,
    pub index: MeasuredIndex,
}

/// Identity-scan cap per measured locator candidate: at most this many
/// identity comparisons per match list. Past the cap, `match_count` ships
/// with `match_index` absent (not measured).
pub const MAX_MATCH_SCAN: i32 = 50;

/// The bounded identity scan over a match list of `len` elements:
/// `is_target(i)` compares the element at position `i` with the acted-on
/// one, and is asked for at most [`MAX_MATCH_SCAN`] positions. An empty list
/// is a measured zero (`count` 0, `NotMatched`), which [`MeasuredPair::to_stats`]
/// writes as `match_index: null` with no `match_count`.
pub fn scan_for_target(len: i32, mut is_target: impl FnMut(i32) -> bool) -> Option<MeasuredPair> {
    if len <= 0 {
        return Some(MeasuredPair {
            count: 0,
            index: MeasuredIndex::NotMatched,
        });
    }
    for i in 0..len.min(MAX_MATCH_SCAN) {
        if is_target(i) {
            return Some(MeasuredPair {
                count: len as u32,
                index: MeasuredIndex::Found(i as u32),
            });
        }
    }
    let index = if len > MAX_MATCH_SCAN {
        MeasuredIndex::NotMeasured
    } else {
        MeasuredIndex::NotMatched
    };
    Some(MeasuredPair {
        count: len as u32,
        index,
    })
}

/// How many locator candidates are counted in their window: `automation_id`,
/// `role_name` and `class_name`, in that order.
pub const CANDIDATES: usize = 3;

/// The pair of every candidate asked for, from one list of `len` found
/// elements that holds the matches of them all, in tree order.
///
/// `member(i)` says which candidates the element at position `i` matches and
/// `is_target(i)` whether it is the acted-on element; each is asked once per
/// position at most. A candidate's pair is the one [`scan_for_target`] gives
/// over the positions that match it, so it reads as a search for that
/// candidate alone does. A candidate not asked for is not measured.
pub fn count_candidates(
    len: i32,
    asked: [bool; CANDIDATES],
    member: impl FnMut(i32) -> [bool; CANDIDATES],
    mut is_target: impl FnMut(i32) -> bool,
) -> [Option<MeasuredPair>; CANDIDATES] {
    let members: Vec<[bool; CANDIDATES]> = (0..len.max(0)).map(member).collect();
    let mut compared: Vec<Option<bool>> = vec![None; members.len()];
    std::array::from_fn(|candidate| {
        if !asked[candidate] {
            return None;
        }
        let own: Vec<usize> = (0..members.len())
            .filter(|&i| members[i][candidate])
            .collect();
        scan_for_target(own.len() as i32, |k| {
            let i = own[k as usize];
            *compared[i].get_or_insert_with(|| is_target(i as i32))
        })
    })
}

/// Cap on the ancestor walk that builds the tree path: at most this many
/// ancestors are read above the element. A window root farther up is not
/// found, and the `tree_path` entry is then omitted.
pub const MAX_TREE_PATH_ANCESTORS: usize = 20;

/// One node of the accessibility tree, as the tree-path walk reads it. Each
/// read is total: a failure reads as empty (or handle 0, or no parent).
pub trait TreePathNode: Sized {
    /// The node's path segment: `Tag:Name`, or `Tag` when the name is empty.
    fn segment(&self) -> String;
    /// The node's native window handle, `0` when it has none.
    fn native_handle(&self) -> i64;
    /// The language the node declares, empty when none.
    fn language(&self) -> String;
    /// The node's parent, `None` at the top or when it cannot be read.
    fn parent(&self) -> Option<Self>;
}

/// What the tree-path walk read above an element.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreePathWalk {
    /// The segments from the topmost node read down to the element.
    pub path: Vec<String>,
    /// Index into `path` of the top-level window's node, when the walk
    /// reached it.
    pub window_root_offset: Option<usize>,
    /// The top-level window's handle, resolved from the first node with a
    /// handle; `0` when no node had one.
    pub root_handle: i64,
    /// The nearest declared language from the element up to its window root:
    /// the element's own, else an ancestor's when the walk confirmed the root;
    /// empty otherwise.
    pub language: String,
}

/// Walks from `element` up through at most [`MAX_TREE_PATH_ANCESTORS`]
/// ancestors. `top_level_of(handle)` gives the top-level window of a native
/// handle; the first node whose handle is that window is the window root.
/// Once the root is found, nodes above it are not asked for a language: the
/// desktop is not part of the application.
pub fn walk_tree_path<N: TreePathNode>(
    element: &N,
    mut top_level_of: impl FnMut(i64) -> i64,
) -> TreePathWalk {
    let mut path = vec![element.segment()];
    let mut root_pre_index: Option<usize> = None;
    let mut root_handle: i64 = 0;
    let mut is_root = |node: &N| -> bool {
        let handle = node.native_handle();
        if handle == 0 {
            return false;
        }
        if root_handle == 0 {
            root_handle = top_level_of(handle);
        }
        handle == root_handle
    };
    if is_root(element) {
        root_pre_index = Some(0);
    }
    let own_language = element.language();
    let mut inherited_language = String::new();

    let mut current: Option<N> = None;
    for _ in 0..MAX_TREE_PATH_ANCESTORS {
        let parent = match &current {
            None => element.parent(),
            Some(node) => node.parent(),
        };
        let Some(node) = parent else { break };
        path.push(node.segment());
        let within_window = root_pre_index.is_none();
        if is_root(&node) && root_pre_index.is_none() {
            root_pre_index = Some(path.len() - 1);
        }
        if within_window && own_language.is_empty() && inherited_language.is_empty() {
            inherited_language = node.language();
        }
        current = Some(node);
    }

    path.reverse();
    let window_root_offset = root_pre_index.map(|i| path.len() - 1 - i);
    let language = if !own_language.is_empty() {
        own_language
    } else if root_pre_index.is_some() {
        inherited_language
    } else {
        String::new()
    };
    TreePathWalk {
        path,
        window_root_offset,
        root_handle,
        language,
    }
}

/// Per-candidate measurement results gathered by the platform layer.
/// `None` = the candidate was not measured at all (query failed, zero-length
/// result, or the describing path deliberately skips measurement — e.g. the
/// input-hook pre-capture path, which must stay fast).
#[derive(Debug, Clone, Copy, Default)]
pub struct LocatorMeasurements {
    pub automation_id: Option<MeasuredPair>,
    pub role_name: Option<MeasuredPair>,
    pub class_name: Option<MeasuredPair>,
}

impl MeasuredPair {
    /// Convert to the schema-shaped stats (see [`LocatorMatch`]'s field docs
    /// for the absent / null / index encoding). A measured zero (`count` 0)
    /// is `match_index: null` with no `match_count`, the format's encoding.
    fn to_stats(self) -> LocatorMatch {
        if self.count == 0 {
            return LocatorMatch {
                match_count: None,
                match_index: Some(None),
            };
        }
        LocatorMatch {
            match_count: Some(self.count),
            match_index: match self.index {
                MeasuredIndex::Found(i) => Some(Some(i)),
                MeasuredIndex::NotMatched => Some(None),
                MeasuredIndex::NotMeasured => None,
            },
        }
    }
}

fn stats_of(measurement: Option<MeasuredPair>) -> LocatorMatch {
    measurement.map(MeasuredPair::to_stats).unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Native element property bag
// ---------------------------------------------------------------------------

/// Platform-agnostic bag of accessibility properties for a single element.
///
/// Populated by the platform-specific capture code and handed to
/// [`map_element`] for conversion into an [`ElementDescription`]. Each platform
/// maps its own accessibility model onto these fields:
/// - `tag`: human-readable control type (Windows `ControlType`, macOS `AXRole`,
///   Linux AT-SPI2 role) — the platform resolves its native role to a string.
/// - `automation_id`: Windows `AutomationId` / macOS `AXIdentifier` / Linux id.
/// - `name`: accessible name.
/// - `localized_control_type`: localised role description.
/// - `is_password`: whether the element is a masked/password field.
/// - `value`: the element's text value.
/// - `tree_path`: accessibility tree path segments leading to this element.
#[derive(Debug, Clone, Default)]
pub struct NativeElementProperties {
    /// Human-readable control-type tag (e.g. `"Button"`, `"Edit"`).
    /// The platform maps its native role/control-type system to this string.
    pub tag: String,
    /// The automation/accessibility id. May be empty.
    pub automation_id: String,
    /// The accessible name. May be empty.
    pub name: String,
    /// The localised control type (e.g. "button", "edit"). May be empty.
    pub localized_control_type: String,
    /// Whether the element is a password field.
    pub is_password: bool,
    /// The value the element holds: `Some("")` for a field that holds
    /// nothing, `None` for an element that has no value to hold.
    pub value: Option<String>,
    /// Whether the provider reports the value read-only (Windows UIA
    /// `ValueIsReadOnly`). A value not known to be read-only is taken for
    /// one a person can enter, and is never the element's text.
    pub value_read_only: bool,
    /// The accessibility tree path segments leading to this element.
    /// Each entry is `"Tag:Name"` (or just `"Tag"` when the name is empty).
    /// The last entry is the element itself.
    ///
    /// Example: `["Window:Notepad", "Edit:Text Editor"]`
    pub tree_path: Vec<String>,
    /// The element's window class name (Windows UIA ClassName). May be empty.
    pub class_name: String,
    /// Per-element UI-framework identity (Windows UIA FrameworkId,
    /// e.g. "Win32"/"WPF"/"XAML"). May be empty.
    pub framework_id: String,
    /// The language the provider reports for the element, as a language tag
    /// (Windows: the UIA Culture of the nearest element at or above it, up to
    /// its top-level window, that reports one; an ancestor's answer counts
    /// only when the walk confirmed the window root). Empty when none does.
    pub language: String,
    /// Accessible name of the element referenced by the LabeledBy property.
    /// Empty when the provider reports no label relation.
    pub labeled_by: String,
    /// Provider-reported one-based set ordinals; 0 = not reported (the
    /// platform property default).
    pub position_in_set: i32,
    pub size_of_set: i32,
    pub level: i32,
    /// Index into `tree_path` of the top-level window segment, when the
    /// ancestor walk positively identified the window root. `None` when the
    /// walk was cap-terminated or the root could not be confirmed — the
    /// `tree_path` locator entry is then omitted (its value must never
    /// contradict the schema's "from the window root" wording).
    pub window_root_offset: Option<usize>,
    /// Match statistics measured by the platform layer (absent per candidate
    /// when not measured).
    pub measurements: LocatorMeasurements,
}

// ---------------------------------------------------------------------------
// Text truncation
// ---------------------------------------------------------------------------

/// Maximum length for the `text` field in an element description. An entered
/// value is never cut.
pub(crate) const MAX_TEXT_LENGTH: usize = 100;

/// Cut `s` to at most [`MAX_TEXT_LENGTH`] characters.
///
/// Returns the text, cut at a character boundary with nothing added to it,
/// and the number of characters `s` had when it was cut (`None` when nothing
/// was cut).
pub(crate) fn cut_text(s: &str) -> (String, Option<usize>) {
    let length = s.chars().count();
    if length <= MAX_TEXT_LENGTH {
        (s.to_string(), None)
    } else {
        (s.chars().take(MAX_TEXT_LENGTH).collect(), Some(length))
    }
}

// ---------------------------------------------------------------------------
// Core mapping
// ---------------------------------------------------------------------------

/// Convert raw native properties into a platform-agnostic [`ElementDescription`].
///
/// Rules:
/// - `tag` is taken directly from `props.tag` (the platform supplies it).
/// - `id` is `automation_id` when non-empty, otherwise `None`.
/// - `name` is the accessible `name` when non-empty, otherwise `None`.
/// - `role` is `localized_control_type` when non-empty, otherwise `None`.
/// - `element_type` is `Some("password")` when `is_password` is true.
/// - `text` is `None` for password fields; otherwise a read-only `value` (or
///   `name` as fallback, and always `name` for a value a person can enter)
///   truncated to 100 characters, or `None` if both are empty.
/// - `value` (internal, never written) is the value whole, empty
///   for a field that holds nothing; `None` for a password field and for an
///   element that has no value.
/// - `selector` is built from `tree_path` segments joined with `" > "`.
pub fn map_element(props: &NativeElementProperties) -> ElementDescription {
    let tag = props.tag.clone();

    let id = non_empty(&props.automation_id);
    let name = non_empty(&props.name);
    let role = non_empty(&props.localized_control_type);

    let element_type = if props.is_password {
        Some("password".to_string())
    } else {
        None
    };

    let (text, text_original_length) = if props.is_password {
        // Never expose password text.
        (None, None)
    } else {
        // A read-only value, else the name: a value a person can enter is
        // never the element's text (session format, element `text`).
        let held = props
            .value
            .as_deref()
            .filter(|_| props.value_read_only)
            .unwrap_or("");
        let raw = if !held.is_empty() {
            held
        } else if !props.name.is_empty() {
            &props.name
        } else {
            ""
        };
        if raw.is_empty() {
            (None, None)
        } else {
            let (text, original_length) = cut_text(raw);
            (Some(text), original_length)
        }
    };

    // The value itself, whole, however long. An empty one is kept, since a field that holds nothing is not
    // an element with no value.
    let value = props
        .value
        .as_deref()
        .filter(|_| !props.is_password)
        .map(str::to_string);

    let selector = build_selector(&props.tree_path);

    ElementDescription {
        tag,
        id,
        name,
        role,
        element_type,
        text,
        text_truncated: text_original_length.is_some(),
        text_original_length,
        selector,
        position_in_set: (props.position_in_set >= 1).then_some(props.position_in_set),
        size_of_set: (props.size_of_set >= 1).then_some(props.size_of_set),
        level: (props.level >= 1).then_some(props.level),
        framework_id: non_empty(&props.framework_id),
        language: non_empty(&props.language),
        locators: build_locators(props),
        // Stamped by the worker at the describe site (docent#220) — the
        // mapping layer has no clock and no event timestamp.
        described_after_ms: None,
        value,
        place_in_window: place_in_window(props),
        // Set by the typing worker, which asks the platform (FieldIdentity).
        identity: Default::default(),
    }
}

/// The element's place under its top-level window: the path's segments below
/// the window's root, joined by a character no name is split on. The root and
/// what is above it are left out, whatever kind of element the root is, so
/// the window's title is no part of it. `None` where the root was not found.
fn place_in_window(props: &NativeElementProperties) -> Option<String> {
    let below_root = props.tree_path.get(props.window_root_offset? + 1..)?;
    Some(below_root.join("\u{1f}"))
}

// ---------------------------------------------------------------------------
// Locator candidates (docent#139)
// ---------------------------------------------------------------------------

/// Assemble the element's locator candidates from the gathered properties and
/// the platform-measured match statistics.
///
/// Entries follow the schema's `oneOf` declaration order (a serialization
/// convention, no ranking): automation_id, role_name, class_name, labeled_by,
/// tree_path. Empty-valued candidates are omitted entirely. `role_name.role`
/// is the NON-localized control-type tag (the same value measurement
/// conditions match on via the raw control-type id); `role_name` is gated on a
/// non-empty Name. The `tree_path` entry is emitted only when the window root
/// was positively identified, with the path taken FROM that root — never a
/// fragment that silently contradicts the schema wording.
pub fn build_locators(props: &NativeElementProperties) -> Vec<LocatorEntry> {
    let mut locators = Vec::new();

    if !props.automation_id.is_empty() {
        locators.push(LocatorEntry::AutomationId {
            value: props.automation_id.clone(),
            stats: stats_of(props.measurements.automation_id),
        });
    }

    if !props.name.is_empty() {
        locators.push(LocatorEntry::RoleName {
            role: props.tag.clone(),
            name: props.name.clone(),
            stats: stats_of(props.measurements.role_name),
        });
    }

    if !props.class_name.is_empty() {
        locators.push(LocatorEntry::ClassName {
            value: props.class_name.clone(),
            stats: stats_of(props.measurements.class_name),
        });
    }

    if !props.labeled_by.is_empty() {
        locators.push(LocatorEntry::LabeledBy {
            value: props.labeled_by.clone(),
        });
    }

    if let Some(offset) = props.window_root_offset {
        if offset < props.tree_path.len() {
            locators.push(LocatorEntry::TreePath {
                value: props.tree_path[offset..].join(" > "),
            });
        }
    }

    locators
}

// ---------------------------------------------------------------------------
// Fallback mapping
// ---------------------------------------------------------------------------

/// Produce an [`ElementDescription`] for elements that have no accessible
/// name. Uses the control type and the element's position in the tree.
///
/// `control_type` is the human-readable tag (e.g. `"Button"`).
/// `position` is the `(child_index, sibling_count)` tuple — for example
/// `(2, 5)` means "the 3rd child out of 5 siblings of the same type".
pub fn map_element_fallback(control_type: &str, position: (i32, i32)) -> ElementDescription {
    let (index, _total) = position;
    let name_desc = format!("{control_type} #{}", index + 1);

    ElementDescription {
        tag: control_type.to_string(),
        name: Some(name_desc.clone()),
        selector: format!("{control_type}[{index}]"),
        // Fallback descriptions carry no provider facts and no locators.
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Return `Some(s.to_string())` when `s` is non-empty, `None` otherwise.
fn non_empty(s: &str) -> Option<String> {
    if s.is_empty() {
        None
    } else {
        Some(s.to_string())
    }
}

/// Build a selector string from accessibility tree path segments.
///
/// Segments are joined with `" > "`.  An empty path produces `""`.
fn build_selector(tree_path: &[String]) -> String {
    tree_path.join(" > ")
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

/// The file-system path in a file dialog's address band name, which puts a
/// label before it ("Address: " on an English system): the text from its
/// first drive (`X:\`) or network (`\\`) root on, or none where the
/// name holds no such path (a location such as Libraries).
pub fn path_in_address_label(name: &str) -> Option<&str> {
    let bytes = name.as_bytes();
    (0..bytes.len())
        .find(|&i| {
            let rest = &bytes[i..];
            let drive = rest.len() >= 3
                && rest[0].is_ascii_alphabetic()
                && rest[1] == b':'
                && rest[2] == b'\\'
                && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric());
            let network = rest.starts_with(br"\\")
                && rest.get(2).is_some_and(|b| *b != b'\\')
                && (i == 0 || bytes[i - 1] == b' ');
            drive || network
        })
        .map(|i| &name[i..])
}

/// The folder a file dialog's address band names behind its label, where
/// that is a known folder shown by its display name and not a path ("Address:
/// Desktop", "Address: Documents\\Reports"): the path of the one known folder
/// in `known` (display name, path) whose display name is the label's first
/// part, case aside, joined to the parts after it. `None` where the label
/// holds no `: `, or no known folder or more than one with different paths
/// has that name.
pub fn known_folder_in_address_label(label: &str, known: &[(String, String)]) -> Option<String> {
    let (_, shown) = label.split_once(": ")?;
    let mut parts = shown.split('\\');
    let name = parts.next().filter(|name| !name.is_empty())?;
    let name = name.to_lowercase();
    let mut paths = known
        .iter()
        .filter(|(display, _)| display.to_lowercase() == name)
        .map(|(_, path)| path.as_str());
    let path = paths.next()?;
    if paths.any(|other| other.to_lowercase() != path.to_lowercase()) {
        return None;
    }
    Some(
        std::iter::once(path)
            .chain(parts)
            .collect::<Vec<_>>()
            .join("\\"),
    )
}

/// Whether `text` is a full file-system path: from a drive (`X:\\`) or
/// network (`\\\\`) root at its start. Only such a path names a file
/// wherever it is looked up.
pub fn is_full_path(text: &str) -> bool {
    path_in_address_label(text).is_some_and(|path| path.len() == text.len())
}

/// The path a file dialog's File name text names in the folder the dialog
/// shows: the text itself where it is a full path (a drive `X:\\` or network
/// `\\\\` root), else the folder and the text joined with a backslash, else
/// the text alone when no folder was read.
pub fn typed_file_path(directory: Option<&str>, text: &str) -> String {
    match directory {
        Some(dir) if !dir.is_empty() && !is_full_path(text) => {
            format!("{}\\{text}", dir.trim_end_matches('\\'))
        }
        _ => text.to_string(),
    }
}

/// The file on disk a file dialog's File name text names, decided without
/// guessing (DCP-13). `typed_path` is [`typed_file_path`]'s path for the text;
/// `listed` holds the folder's entries that could be shown as the text, each
/// with the name the shell displays for it (its display name: without the
/// extension where the system hides extensions) and its path. The text can
/// name each entry whose display name is the text (case aside), and the
/// typed path itself where that is a file (a name typed with its extension,
/// or a full path). The file is the one such path when exactly one exists;
/// else none: the text names no file, or it names several.
pub fn chosen_file_on_disk(
    typed_path: &str,
    typed_path_is_file: bool,
    listed: &[(String, String)],
) -> Option<String> {
    let shown = typed_path
        .rsplit('\\')
        .next()
        .unwrap_or(typed_path)
        .to_lowercase();
    let mut named: Vec<&str> = listed
        .iter()
        .filter(|(display, _)| display.to_lowercase() == shown)
        .map(|(_, path)| path.as_str())
        .collect();
    if typed_path_is_file {
        named.push(typed_path);
    }
    let first = *named.first()?;
    named
        .iter()
        .all(|path| path.to_lowercase() == first.to_lowercase())
        .then(|| first.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // -- scan_for_target: the bounded identity scan ------------------------

    /// Runs the scan over a list of `len` matches whose target sits at
    /// `target_at` (or nowhere), and counts the comparisons it made.
    fn scan(len: i32, target_at: Option<i32>) -> (Option<MeasuredPair>, i32) {
        let mut compared = 0;
        let pair = scan_for_target(len, |i| {
            compared += 1;
            Some(i) == target_at
        });
        (pair, compared)
    }

    // -- count_candidates: every candidate from one list of matches -------

    /// What the candidates read where each has a list of its own: the scan
    /// over the positions of `found` that are the candidate's.
    fn each_from_its_own_list(
        found: &[[bool; CANDIDATES]],
        asked: [bool; CANDIDATES],
        target_at: Option<usize>,
    ) -> [Option<MeasuredPair>; CANDIDATES] {
        std::array::from_fn(|candidate| {
            if !asked[candidate] {
                return None;
            }
            let own: Vec<usize> = (0..found.len()).filter(|&i| found[i][candidate]).collect();
            scan_for_target(own.len() as i32, |k| Some(own[k as usize]) == target_at)
        })
    }

    // Regression: #1155 — a description searched its window once for each
    // locator candidate, three times over; in a window slow to search, keys
    // waited seconds behind the descriptions ahead of them.
    // https://github.com/Arsarneq/docent/issues/1155
    #[test]
    fn regression_1155_candidates_counted_from_one_list_read_as_from_lists_of_their_own() {
        // A small generator with a fixed seed: lists of every mix of
        // candidates, short and past the scan cap, the target in and out.
        let mut seed = 0x1155_u64;
        let mut next = move |below: u64| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) % below
        };
        for round in 0..400 {
            let len = match round % 4 {
                0 => next(4) as usize,
                1 => next(60) as usize,
                _ => next(200) as usize,
            };
            let found: Vec<[bool; CANDIDATES]> = (0..len)
                .map(|_| std::array::from_fn(|_| next(3) != 0))
                .collect();
            let asked: [bool; CANDIDATES] = std::array::from_fn(|_| next(5) != 0);
            let target_at = (len > 0 && next(4) != 0).then(|| next(len as u64) as usize);

            let mut member_asked = vec![0; len];
            let mut compared = vec![0; len];
            let counted = count_candidates(
                len as i32,
                asked,
                |i| {
                    member_asked[i as usize] += 1;
                    found[i as usize]
                },
                |i| {
                    compared[i as usize] += 1;
                    Some(i as usize) == target_at
                },
            );

            assert_eq!(
                counted,
                each_from_its_own_list(&found, asked, target_at),
                "round {round}: {len} found, asked {asked:?}, target at {target_at:?}"
            );
            assert!(
                member_asked.iter().all(|&n| n <= 1) && compared.iter().all(|&n| n <= 1),
                "round {round}: an element is read once and compared once at most"
            );
        }
    }

    #[test]
    fn a_candidate_not_asked_for_is_not_measured_and_an_empty_list_is_a_measured_zero() {
        let counted = count_candidates(0, [true, false, true], |_| [true; CANDIDATES], |_| true);
        let zero = Some(MeasuredPair {
            count: 0,
            index: MeasuredIndex::NotMatched,
        });
        assert_eq!(counted, [zero, None, zero]);
    }

    #[test]
    fn a_target_inside_the_scan_cap_is_found_at_its_position() {
        let (pair, _) = scan(60, Some(49));
        assert_eq!(
            pair,
            Some(MeasuredPair {
                count: 60,
                index: MeasuredIndex::Found(49)
            })
        );
    }

    #[test]
    fn a_target_past_the_scan_cap_is_not_measured_and_the_scan_stops_at_the_cap() {
        let (pair, compared) = scan(60, Some(50));
        assert_eq!(
            pair,
            Some(MeasuredPair {
                count: 60,
                index: MeasuredIndex::NotMeasured
            })
        );
        assert_eq!(compared, 50);
    }

    #[test]
    fn a_list_no_longer_than_the_cap_without_the_target_is_not_matched() {
        let (pair, compared) = scan(50, None);
        assert_eq!(
            pair,
            Some(MeasuredPair {
                count: 50,
                index: MeasuredIndex::NotMatched
            })
        );
        assert_eq!(compared, 50);
    }

    #[test]
    fn a_list_one_past_the_cap_without_the_target_is_not_measured() {
        let (pair, _) = scan(51, None);
        assert_eq!(
            pair,
            Some(MeasuredPair {
                count: 51,
                index: MeasuredIndex::NotMeasured
            })
        );
    }

    #[test]
    fn an_empty_match_list_is_a_measured_zero() {
        assert_eq!(
            scan(0, None),
            (
                Some(MeasuredPair {
                    count: 0,
                    index: MeasuredIndex::NotMatched
                }),
                0
            )
        );
    }

    // -- walk_tree_path: the bounded ancestor walk ---------------------------

    /// A stand-in tree: a chain of nodes, the element at index 0 and each
    /// node's parent the next one. Counts the parent reads.
    struct Chain {
        /// Per node: its native handle and the language it declares.
        nodes: Vec<(i64, &'static str)>,
        parent_reads: std::rc::Rc<std::cell::Cell<usize>>,
    }

    struct ChainNode<'a> {
        chain: &'a Chain,
        at: usize,
    }

    impl TreePathNode for ChainNode<'_> {
        fn segment(&self) -> String {
            format!("Pane:n{}", self.at)
        }
        fn native_handle(&self) -> i64 {
            self.chain.nodes[self.at].0
        }
        fn language(&self) -> String {
            self.chain.nodes[self.at].1.to_string()
        }
        fn parent(&self) -> Option<Self> {
            self.chain
                .parent_reads
                .set(self.chain.parent_reads.get() + 1);
            (self.at + 1 < self.chain.nodes.len()).then(|| ChainNode {
                chain: self.chain,
                at: self.at + 1,
            })
        }
    }

    /// The top-level window's handle in every chain here.
    const ROOT: i64 = 7;

    /// A chain of `len` nodes whose window root (handle [`ROOT`]) is the node
    /// at `root_at`, the nodes below it carrying a child handle and the one
    /// right above the element declaring `"da"`. Returns the walk and the
    /// number of parent reads it made.
    fn walk(len: usize, root_at: usize) -> (TreePathWalk, usize) {
        let nodes = (0..len)
            .map(|i| {
                let handle = if i == root_at {
                    ROOT
                } else if i < root_at {
                    100 + i as i64
                } else {
                    0
                };
                (handle, if i == 1 { "da" } else { "" })
            })
            .collect();
        let chain = Chain {
            nodes,
            parent_reads: Default::default(),
        };
        let walked = walk_tree_path(
            &ChainNode {
                chain: &chain,
                at: 0,
            },
            |_| ROOT,
        );
        (walked, chain.parent_reads.get())
    }

    #[test]
    fn a_window_root_twenty_ancestors_up_is_found_as_the_last_node_read() {
        let (walked, parent_reads) = walk(30, 20);
        assert_eq!(walked.path.len(), 21);
        assert_eq!(walked.path.first().map(String::as_str), Some("Pane:n20"));
        assert_eq!(walked.path.last().map(String::as_str), Some("Pane:n0"));
        assert_eq!(walked.window_root_offset, Some(0));
        assert_eq!(walked.root_handle, ROOT);
        assert_eq!(walked.language, "da");
        assert_eq!(parent_reads, 20, "no ancestor past the twentieth is read");
    }

    #[test]
    fn a_window_root_twenty_one_ancestors_up_is_not_found() {
        let (walked, parent_reads) = walk(30, 21);
        assert_eq!(walked.path.len(), 21);
        assert_eq!(walked.path.first().map(String::as_str), Some("Pane:n20"));
        assert_eq!(walked.window_root_offset, None);
        assert_eq!(
            walked.language, "",
            "an ancestor's language counts only below a window root the walk found"
        );
        assert_eq!(parent_reads, 20);
    }

    #[test]
    fn a_walk_that_reaches_the_top_below_the_cap_keeps_every_node() {
        let (walked, _) = walk(5, 3);
        assert_eq!(walked.path.len(), 5);
        assert_eq!(walked.window_root_offset, Some(1));
    }

    #[test]
    fn an_ancestors_language_counts_only_once_the_walk_found_the_window_root() {
        let (below_root, _) = walk(5, 3);
        assert_eq!(below_root.language, "da");
        let (no_root_found, _) = walk(5, 99);
        assert_eq!(no_root_found.window_root_offset, None);
        assert_eq!(no_root_found.language, "");
        let (element_is_the_root, _) = walk(5, 0);
        assert_eq!(element_is_the_root.window_root_offset, Some(4));
        assert_eq!(
            element_is_the_root.language, "",
            "no node above the window root is asked for a language"
        );
    }

    // -- typed_file_path and chosen_file_on_disk ---------------------------

    fn entry(display: &str, path: &str) -> (String, String) {
        (display.to_string(), path.to_string())
    }

    #[test]
    fn a_file_dialogs_text_is_joined_to_its_folder_unless_it_is_a_full_path() {
        assert_eq!(
            typed_file_path(Some(r"C:\Docs\"), "a.txt"),
            r"C:\Docs\a.txt"
        );
        assert_eq!(
            typed_file_path(Some(r"C:\Docs"), r"D:\x\b.txt"),
            r"D:\x\b.txt"
        );
        assert_eq!(
            typed_file_path(Some(r"C:\Docs"), r"\\srv\share\b.txt"),
            r"\\srv\share\b.txt"
        );
        assert_eq!(typed_file_path(None, "a.txt"), "a.txt");
        assert_eq!(typed_file_path(Some(""), "a.txt"), "a.txt");
    }

    /// regression #692: where the system hides extensions the File name text
    /// is the file's display name, without its extension, and the recording
    /// named no file on disk.
    #[test]
    fn regression_692_the_one_file_displayed_as_the_text_is_the_file_chosen() {
        let listed = [entry("license", r"C:\Docs\license.txt")];
        assert_eq!(
            chosen_file_on_disk(r"C:\Docs\license", false, &listed),
            Some(r"C:\Docs\license.txt".to_string())
        );
        // Case aside: the shell's names are case-insensitive.
        let listed = [entry("License", r"C:\Docs\License.txt")];
        assert_eq!(
            chosen_file_on_disk(r"C:\Docs\license", false, &listed),
            Some(r"C:\Docs\License.txt".to_string())
        );
    }

    #[test]
    fn a_text_several_files_display_as_names_no_file() {
        // "a" and "a.txt" both display as "a" where extensions are hidden.
        let listed = [entry("a", r"C:\Docs\a"), entry("a", r"C:\Docs\a.txt")];
        assert_eq!(chosen_file_on_disk(r"C:\Docs\a", true, &listed), None);
    }

    #[test]
    fn a_typed_name_that_is_a_file_is_taken_when_no_display_name_is_the_text() {
        // "a.txt" typed where extensions are hidden: displayed as "a".
        let listed = [entry("a", r"C:\Docs\a.txt")];
        assert_eq!(
            chosen_file_on_disk(r"C:\Docs\a.txt", true, &listed),
            Some(r"C:\Docs\a.txt".to_string())
        );
    }

    #[test]
    fn a_typed_file_and_another_file_displayed_as_the_text_name_no_file() {
        // "a.txt" is a file, and "a.txt.md" displays as "a.txt": two files.
        let listed = [
            entry("a", r"C:\Docs\a.txt"),
            entry("a.txt", r"C:\Docs\a.txt.md"),
        ];
        assert_eq!(chosen_file_on_disk(r"C:\Docs\a.txt", true, &listed), None);
    }

    #[test]
    fn a_typed_file_displayed_as_its_own_name_is_one_file() {
        // Extensions shown: the display name is the typed name itself.
        let listed = [entry("A.TXT", r"C:\Docs\a.txt")];
        assert_eq!(
            chosen_file_on_disk(r"C:\Docs\a.txt", true, &listed),
            Some(r"C:\Docs\a.txt".to_string())
        );
    }

    #[test]
    fn only_a_path_from_a_drive_or_network_root_is_a_full_path() {
        assert!(is_full_path(r"C:\Docs\a.txt"));
        assert!(is_full_path(r"\\server\share\a.txt"));
        assert!(!is_full_path(r"sub\notes"));
        assert!(!is_full_path("notes"));
        assert!(!is_full_path(r"Docs C:\a.txt"));
        assert!(!is_full_path(""));
    }

    #[test]
    fn a_text_naming_no_file_names_no_file() {
        // A Save of a new file: nothing on disk yet.
        assert_eq!(chosen_file_on_disk(r"C:\Docs\new", false, &[]), None);
        let listed = [entry("newer", r"C:\Docs\newer.txt")];
        assert_eq!(chosen_file_on_disk(r"C:\Docs\new", false, &listed), None);
    }

    // -- path_in_address_label ----------------------------------------------

    /// regression #692: a file dialog's address band names its folder behind
    /// a label ("Address: C:\\..." on an English system), which the folder
    /// read wrote into `file_path`.
    #[test]
    fn regression_692_the_address_label_is_not_part_of_the_folder() {
        assert_eq!(
            path_in_address_label(r"Address: C:\Users\runner\Temp\docent-692"),
            Some(r"C:\Users\runner\Temp\docent-692")
        );
        // Any language's label: the path starts at its drive.
        assert_eq!(path_in_address_label(r"Adresse: D:\Data"), Some(r"D:\Data"));
        // A network folder starts at its two backslashes.
        assert_eq!(
            path_in_address_label(r"Address: \\server\share\x"),
            Some(r"\\server\share\x")
        );
        assert_eq!(path_in_address_label(r"C:\"), Some(r"C:\"));
    }

    fn known() -> Vec<(String, String)> {
        [
            ("Desktop", r"C:\Users\a\Desktop"),
            ("Documents", r"C:\Users\a\Documents"),
            // The same folder listed twice, its path in another case.
            ("Documents", r"c:\users\a\documents"),
            ("Downloads", r"D:\Downloads"),
            ("Public Documents", r"C:\Users\Public\Documents"),
            ("Music", r"C:\Users\a\Music"),
            ("Music", r"C:\Users\a\OneDrive\Music"),
        ]
        .into_iter()
        .map(|(name, path)| (name.to_string(), path.to_string()))
        .collect()
    }

    /// regression docent#1109: a file dialog on a known folder
    /// names it in its address band by its display name, with no path; the
    /// folder's real path stands for it.
    #[test]
    fn regression_known_folder_an_address_label_naming_a_known_folder_gives_its_path() {
        let known = known();
        assert_eq!(
            known_folder_in_address_label("Address: Desktop", &known).as_deref(),
            Some(r"C:\Users\a\Desktop")
        );
        // Any language's label, and the name case aside.
        assert_eq!(
            known_folder_in_address_label("Adresse: documents", &known).as_deref(),
            Some(r"C:\Users\a\Documents")
        );
        // A folder below a known folder.
        assert_eq!(
            known_folder_in_address_label(r"Address: Downloads\Old\2026", &known).as_deref(),
            Some(r"D:\Downloads\Old\2026")
        );
        assert_eq!(
            known_folder_in_address_label("Address: Public Documents", &known).as_deref(),
            Some(r"C:\Users\Public\Documents")
        );
    }

    #[test]
    fn regression_known_folder_an_address_label_naming_no_single_known_folder_gives_none() {
        let known = known();
        // Two known folders with different paths share the name.
        assert_eq!(
            known_folder_in_address_label("Address: Music", &known),
            None
        );
        // No known folder has the name, or there is no label.
        assert_eq!(
            known_folder_in_address_label("Address: Libraries", &known),
            None
        );
        assert_eq!(known_folder_in_address_label("Desktop", &known), None);
        assert_eq!(known_folder_in_address_label("Address: ", &known), None);
        assert_eq!(known_folder_in_address_label("Address: Desktop", &[]), None);
    }

    #[test]
    fn an_address_label_with_no_file_system_path_names_no_folder() {
        assert_eq!(path_in_address_label("Address: Libraries"), None);
        assert_eq!(path_in_address_label(""), None);
        // A drive letter must be followed by its colon and backslash.
        assert_eq!(path_in_address_label(r"Address: Docs\x"), None);
        // A drive letter inside a word starts no path.
        assert_eq!(path_in_address_label(r"Address: XC:\Data"), None);
    }

    // -- cut_text ----------------------------------------------------------

    #[test]
    fn short_text_is_not_cut() {
        assert_eq!(cut_text("hello"), ("hello".to_string(), None));
    }

    #[test]
    fn exactly_100_chars_is_not_cut() {
        let s: String = "a".repeat(100);
        assert_eq!(cut_text(&s), (s, None));
    }

    // docent#238: nothing is added to a cut text, and its length is kept.
    #[test]
    fn text_over_100_chars_is_cut_with_nothing_added_and_its_length() {
        let s: String = "b".repeat(150);
        assert_eq!(cut_text(&s), ("b".repeat(100), Some(150)));
    }

    #[test]
    fn multibyte_text_is_cut_at_a_char_boundary_and_counted_in_characters() {
        // 101 emoji characters: each is multi-byte in UTF-8.
        let s: String = "😀".repeat(101);
        assert_eq!(cut_text(&s), ("😀".repeat(100), Some(101)));
    }

    // -- map_element -------------------------------------------------------

    #[test]
    fn the_reported_language_is_the_elements_language() {
        let props = NativeElementProperties {
            tag: "Button".into(),
            name: "Gem".into(),
            language: "da-DK".into(),
            ..Default::default()
        };

        let el = map_element(&props);
        assert_eq!(el.language, Some("da-DK".into()));
        let json = serde_json::to_value(&el).unwrap();
        assert_eq!(json["language"], "da-DK");
    }

    #[test]
    fn an_element_with_no_reported_language_states_null() {
        let props = NativeElementProperties {
            tag: "Button".into(),
            name: "Save".into(),
            ..Default::default()
        };

        let el = map_element(&props);
        assert_eq!(el.language, None);
        let json = serde_json::to_value(&el).unwrap();
        assert!(json["language"].is_null());
        assert!(json.as_object().unwrap().contains_key("language"));
    }

    #[test]
    fn a_fallback_description_carries_no_language() {
        assert_eq!(map_element_fallback("Button", (0, 1)).language, None);
    }

    #[test]
    fn basic_button_mapping() {
        let props = NativeElementProperties {
            tag: "Button".into(),
            automation_id: "btnSave".into(),
            name: "Save".into(),
            localized_control_type: "button".into(),
            is_password: false,
            value: Some(String::new()),
            tree_path: vec!["Window:Notepad".into(), "Button:Save".into()],
            ..Default::default()
        };

        let el = map_element(&props);
        assert_eq!(el.tag, "Button");
        assert_eq!(el.id, Some("btnSave".into()));
        assert_eq!(el.name, Some("Save".into()));
        assert_eq!(el.role, Some("button".into()));
        assert_eq!(el.element_type, None);
        // text falls back to name when value is empty.
        assert_eq!(el.text, Some("Save".into()));
        assert_eq!(el.selector, "Window:Notepad > Button:Save");
    }

    #[test]
    fn a_read_only_fields_value_is_its_text() {
        let props = NativeElementProperties {
            tag: "Edit".into(),
            automation_id: "txtSearch".into(),
            name: "Search".into(),
            localized_control_type: "edit".into(),
            is_password: false,
            value: Some("hello world".into()),
            value_read_only: true,
            tree_path: vec!["Window:App".into(), "Edit:Search".into()],
            ..Default::default()
        };

        let el = map_element(&props);
        assert_eq!(el.tag, "Edit");
        assert_eq!(el.text, Some("hello world".into()));
    }

    #[test]
    fn an_empty_field_has_the_empty_value_and_its_name_as_text() {
        let el = map_element(&NativeElementProperties {
            tag: "Edit".into(),
            name: "Search".into(),
            value: Some(String::new()),
            ..Default::default()
        });
        assert_eq!(el.value, Some(String::new()));
        assert_eq!(el.text, Some("Search".into()));
    }

    // Regression: a field's text was its value, the text the person entered
    // (a `type` action's element read "h" for "hello you"); an element's text
    // never carries an editable field's entered value, on either platform.
    #[test]
    fn regression_noissue_an_editable_fields_text_is_its_name_not_its_value() {
        let named = map_element(&NativeElementProperties {
            tag: "Edit".into(),
            name: "Search".into(),
            value: Some("hello you".into()),
            ..Default::default()
        });
        assert_eq!(named.text, Some("Search".into()));
        assert_eq!(named.value, Some("hello you".into()));
        let unnamed = map_element(&NativeElementProperties {
            tag: "Edit".into(),
            value: Some("hello you".into()),
            ..Default::default()
        });
        assert_eq!(unnamed.text, None);
    }

    #[test]
    fn a_field_with_text_has_it_as_its_value() {
        let el = map_element(&NativeElementProperties {
            tag: "Edit".into(),
            name: "Search".into(),
            value: Some("docent".into()),
            ..Default::default()
        });
        assert_eq!(el.value, Some("docent".into()));
    }

    #[test]
    fn an_element_with_no_value_has_none() {
        let el = map_element(&NativeElementProperties {
            tag: "Button".into(),
            name: "Save".into(),
            ..Default::default()
        });
        assert_eq!(el.value, None);
    }

    #[test]
    fn a_password_field_has_no_value() {
        let el = map_element(&NativeElementProperties {
            tag: "Edit".into(),
            is_password: true,
            value: Some("secret".into()),
            ..Default::default()
        });
        assert_eq!(el.value, None);
    }

    // docent#238: the internal value is whole; only the text is cut.
    #[test]
    fn a_long_value_is_kept_whole_and_the_text_is_cut_and_marked() {
        let el = map_element(&NativeElementProperties {
            tag: "Edit".into(),
            value: Some("a".repeat(150)),
            value_read_only: true,
            ..Default::default()
        });
        assert_eq!(el.value, Some("a".repeat(150)));
        assert_eq!(el.text, Some("a".repeat(100)));
        assert!(el.text_truncated);
        assert_eq!(el.text_original_length, Some(150));
    }

    #[test]
    fn a_text_within_the_cap_carries_no_mark() {
        let el = map_element(&NativeElementProperties {
            tag: "Edit".into(),
            value: Some("a".repeat(100)),
            value_read_only: true,
            ..Default::default()
        });
        assert!(!el.text_truncated);
        assert_eq!(el.text_original_length, None);
        let json = serde_json::to_value(&el).unwrap();
        assert!(json.get("text_truncated").is_none());
        assert!(json.get("text_original_length").is_none());
    }

    #[test]
    fn password_field_hides_text() {
        let props = NativeElementProperties {
            tag: "Edit".into(),
            automation_id: "txtPassword".into(),
            name: "Password".into(),
            localized_control_type: "edit".into(),
            is_password: true,
            value: Some("s3cret!".into()),
            tree_path: vec!["Window:Login".into(), "Edit:Password".into()],
            ..Default::default()
        };

        let el = map_element(&props);
        assert_eq!(el.element_type, Some("password".into()));
        assert_eq!(el.text, None);
    }

    #[test]
    fn empty_optional_fields_become_none() {
        let props = NativeElementProperties {
            tag: "Custom".into(),
            automation_id: String::new(),
            name: String::new(),
            localized_control_type: String::new(),
            is_password: false,
            value: Some(String::new()),
            tree_path: vec![],
            ..Default::default()
        };

        let el = map_element(&props);
        assert_eq!(el.tag, "Custom");
        assert_eq!(el.id, None);
        assert_eq!(el.name, None);
        assert_eq!(el.role, None);
        assert_eq!(el.element_type, None);
        assert_eq!(el.text, None);
        assert_eq!(el.selector, "");
    }

    #[test]
    fn long_value_is_truncated() {
        let long_value: String = "x".repeat(200);
        let props = NativeElementProperties {
            tag: "Edit".into(),
            automation_id: String::new(),
            name: String::new(),
            localized_control_type: "edit".into(),
            is_password: false,
            value: Some(long_value),
            value_read_only: true,
            tree_path: vec!["Window:App".into(), "Edit".into()],
            ..Default::default()
        };

        let el = map_element(&props);
        let text = el.text.unwrap();
        // 100 chars, nothing added, and the cut says so (docent#238)
        assert_eq!(text, "x".repeat(100));
        assert!(el.text_truncated);
        assert_eq!(el.text_original_length, Some(200));
    }

    // -- map_element_fallback ----------------------------------------------

    #[test]
    fn fallback_produces_indexed_description() {
        let el = map_element_fallback("Button", (2, 5));
        assert_eq!(el.tag, "Button");
        assert_eq!(el.name, Some("Button #3".into()));
        assert_eq!(el.id, None);
        assert_eq!(el.role, None);
        assert_eq!(el.element_type, None);
        assert_eq!(el.text, None);
        assert_eq!(el.selector, "Button[2]");
    }

    #[test]
    fn fallback_first_child() {
        let el = map_element_fallback("Edit", (0, 1));
        assert_eq!(el.name, Some("Edit #1".into()));
        assert_eq!(el.selector, "Edit[0]");
    }

    // -- map_element with various control types ----------------------------

    #[test]
    fn combobox_mapping_with_value_and_tree_path() {
        let props = NativeElementProperties {
            tag: "ComboBox".into(),
            automation_id: "cmbCountry".into(),
            name: "Country".into(),
            localized_control_type: "combo box".into(),
            is_password: false,
            value: Some("Norway".into()),
            value_read_only: true,
            tree_path: vec![
                "Window:Settings".into(),
                "Group:Region".into(),
                "ComboBox:Country".into(),
            ],
            ..Default::default()
        };

        let el = map_element(&props);
        assert_eq!(el.tag, "ComboBox");
        assert_eq!(el.id, Some("cmbCountry".into()));
        assert_eq!(el.name, Some("Country".into()));
        assert_eq!(el.role, Some("combo box".into()));
        assert_eq!(el.text, Some("Norway".into()));
        assert_eq!(
            el.selector,
            "Window:Settings > Group:Region > ComboBox:Country"
        );
    }

    #[test]
    fn hyperlink_mapping_uses_name_as_text_fallback() {
        let props = NativeElementProperties {
            tag: "Hyperlink".into(),
            automation_id: String::new(),
            name: "Click here".into(),
            localized_control_type: "hyperlink".into(),
            is_password: false,
            value: Some(String::new()),
            tree_path: vec!["Window:Browser".into(), "Hyperlink:Click here".into()],
            ..Default::default()
        };

        let el = map_element(&props);
        assert_eq!(el.tag, "Hyperlink");
        assert_eq!(el.id, None);
        assert_eq!(el.text, Some("Click here".into()));
    }

    #[test]
    fn tree_item_mapping() {
        let props = NativeElementProperties {
            tag: "TreeItem".into(),
            automation_id: "node_3".into(),
            name: "Documents".into(),
            localized_control_type: "tree item".into(),
            is_password: false,
            value: Some(String::new()),
            tree_path: vec![
                "Window:Explorer".into(),
                "Tree:Folders".into(),
                "TreeItem:Documents".into(),
            ],
            ..Default::default()
        };

        let el = map_element(&props);
        assert_eq!(el.tag, "TreeItem");
        assert_eq!(el.id, Some("node_3".into()));
        assert_eq!(el.name, Some("Documents".into()));
        assert_eq!(el.role, Some("tree item".into()));
        assert_eq!(el.text, Some("Documents".into()));
    }

    // -- map_element_fallback with various types ---------------------------

    #[test]
    fn fallback_large_index() {
        let el = map_element_fallback("ListItem", (99, 100));
        assert_eq!(el.name, Some("ListItem #100".into()));
        assert_eq!(el.selector, "ListItem[99]");
        assert_eq!(el.tag, "ListItem");
    }

    // -- locator candidates (docent#139) ------------------------------------

    fn full_props() -> NativeElementProperties {
        NativeElementProperties {
            tag: "Button".to_string(),
            automation_id: "btnSave".to_string(),
            name: "Save".to_string(),
            localized_control_type: "button".to_string(),
            class_name: "Button".to_string(),
            framework_id: "WPF".to_string(),
            labeled_by: "Actions".to_string(),
            position_in_set: 2,
            size_of_set: 5,
            level: 1,
            tree_path: vec![
                "Window:App".to_string(),
                "Pane:Toolbar".to_string(),
                "Button:Save".to_string(),
            ],
            window_root_offset: Some(0),
            measurements: LocatorMeasurements {
                automation_id: Some(MeasuredPair {
                    count: 1,
                    index: MeasuredIndex::Found(0),
                }),
                role_name: Some(MeasuredPair {
                    count: 3,
                    index: MeasuredIndex::Found(1),
                }),
                class_name: Some(MeasuredPair {
                    count: 7,
                    index: MeasuredIndex::NotMeasured,
                }),
            },
            ..Default::default()
        }
    }

    #[test]
    fn locators_follow_schema_declaration_order() {
        let el = map_element(&full_props());
        let strategies: Vec<&str> = el
            .locators
            .iter()
            .map(|l| match l {
                LocatorEntry::AutomationId { .. } => "automation_id",
                LocatorEntry::RoleName { .. } => "role_name",
                LocatorEntry::ClassName { .. } => "class_name",
                LocatorEntry::LabeledBy { .. } => "labeled_by",
                LocatorEntry::TreePath { .. } => "tree_path",
            })
            .collect();
        assert_eq!(
            strategies,
            vec![
                "automation_id",
                "role_name",
                "class_name",
                "labeled_by",
                "tree_path"
            ]
        );
    }

    #[test]
    fn measured_index_states_map_to_the_schema_encoding() {
        let el = map_element(&full_props());
        // Found(i) -> Some(Some(i))
        let LocatorEntry::AutomationId { stats, .. } = &el.locators[0] else {
            panic!("expected automation_id first");
        };
        assert_eq!(stats.match_count, Some(1));
        assert_eq!(stats.match_index, Some(Some(0)));
        // NotMeasured on the ordinal only: count present, index key absent.
        let LocatorEntry::ClassName { stats, .. } = &el.locators[2] else {
            panic!("expected class_name third");
        };
        assert_eq!(stats.match_count, Some(7));
        assert_eq!(stats.match_index, None);
    }

    #[test]
    fn not_matched_serializes_as_null_and_unmeasured_omits_both() {
        let mut props = full_props();
        props.measurements.automation_id = Some(MeasuredPair {
            count: 2,
            index: MeasuredIndex::NotMatched,
        });
        props.measurements.role_name = None; // not measured at all
        let el = map_element(&props);
        let json = serde_json::to_value(&el).unwrap();
        let locators = json.get("locators").unwrap().as_array().unwrap();
        assert_eq!(locators[0]["match_count"], 2);
        assert!(locators[0]["match_index"].is_null());
        assert!(
            locators[0].get("match_index").is_some(),
            "null must be PRESENT"
        );
        assert!(
            locators[1].get("match_count").is_none(),
            "unmeasured pair is absent"
        );
        assert!(locators[1].get("match_index").is_none());
    }

    #[test]
    fn a_measured_zero_is_written_as_match_index_null_with_no_match_count() {
        let mut props = full_props();
        props.measurements.automation_id = scan_for_target(0, |_| false);
        let el = map_element(&props);
        let json = serde_json::to_value(&el).unwrap();
        let first = &json.get("locators").unwrap().as_array().unwrap()[0];
        assert!(
            first.get("match_count").is_none(),
            "a zero carries no count"
        );
        assert!(first["match_index"].is_null());
        assert!(first.get("match_index").is_some(), "null must be PRESENT");
    }

    #[test]
    fn empty_values_omit_their_entries() {
        let props = NativeElementProperties {
            tag: "Pane".to_string(),
            ..Default::default()
        };
        let el = map_element(&props);
        assert!(el.locators.is_empty());
        // And the empty array is omitted from the JSON entirely.
        let json = serde_json::to_value(&el).unwrap();
        assert!(json.get("locators").is_none());
    }

    #[test]
    fn role_name_is_gated_on_a_non_empty_name() {
        let mut props = full_props();
        props.name = String::new();
        let el = map_element(&props);
        assert!(!el
            .locators
            .iter()
            .any(|l| matches!(l, LocatorEntry::RoleName { .. })));
    }

    #[test]
    fn regression_734_the_place_in_the_window_leaves_the_window_and_what_is_above_it_out() {
        let mut props = full_props();
        // The window's root is the first segment.
        assert_eq!(
            map_element(&props).place_in_window.as_deref(),
            Some("Pane:Toolbar\u{1f}Button:Save")
        );
        // Another title, and another kind of root, give the same place.
        props.tree_path[0] = "Pane:*App - changed".to_string();
        assert_eq!(
            map_element(&props).place_in_window.as_deref(),
            Some("Pane:Toolbar\u{1f}Button:Save")
        );
        // A segment above the window is left out with it.
        props.tree_path.insert(0, "Pane:Desktop 1".to_string());
        props.window_root_offset = Some(1);
        assert_eq!(
            map_element(&props).place_in_window.as_deref(),
            Some("Pane:Toolbar\u{1f}Button:Save")
        );
        // The window itself is the empty place.
        props.tree_path.truncate(2);
        assert_eq!(map_element(&props).place_in_window.as_deref(), Some(""));
        // No root found on the path: no place is known.
        props.window_root_offset = None;
        assert_eq!(map_element(&props).place_in_window, None);
    }

    #[test]
    fn tree_path_entry_requires_an_identified_window_root() {
        let mut props = full_props();
        props.window_root_offset = None;
        let el = map_element(&props);
        assert!(!el
            .locators
            .iter()
            .any(|l| matches!(l, LocatorEntry::TreePath { .. })));
    }

    #[test]
    fn tree_path_entry_requires_the_window_root_inside_the_path() {
        let mut props = full_props();
        props.window_root_offset = Some(props.tree_path.len());
        let el = map_element(&props);
        assert!(!el
            .locators
            .iter()
            .any(|l| matches!(l, LocatorEntry::TreePath { .. })));
    }

    #[test]
    fn tree_path_value_starts_at_the_window_root_offset() {
        let mut props = full_props();
        props.window_root_offset = Some(1); // skip a segment above the window
        let el = map_element(&props);
        let Some(LocatorEntry::TreePath { value }) = el
            .locators
            .iter()
            .find(|l| matches!(l, LocatorEntry::TreePath { .. }))
        else {
            panic!("expected a tree_path entry");
        };
        assert_eq!(value, "Pane:Toolbar > Button:Save");
    }

    #[test]
    fn provider_ordinals_zero_means_absent() {
        let mut props = full_props();
        props.position_in_set = 0;
        props.size_of_set = 0;
        props.level = 0;
        props.framework_id = String::new();
        let el = map_element(&props);
        assert_eq!(el.position_in_set, None);
        assert_eq!(el.size_of_set, None);
        assert_eq!(el.level, None);
        assert_eq!(el.framework_id, None);
        let json = serde_json::to_value(&el).unwrap();
        for key in ["position_in_set", "size_of_set", "level", "framework_id"] {
            assert!(json.get(key).is_none(), "{key} must be absent, not null");
        }
    }

    #[test]
    fn described_after_ms_pins_absent_by_default_and_zero_when_stamped() {
        // The mapping layer never stamps it (docent#220): key absent.
        let el = map_element(&full_props());
        assert_eq!(el.described_after_ms, None);
        let json = serde_json::to_value(&el).unwrap();
        assert!(
            json.get("described_after_ms").is_none(),
            "described_after_ms must be absent, not null"
        );
        // Stamped 0 (hook pre-capture) serializes as a literal 0, not absent.
        let mut el = el;
        el.described_after_ms = Some(0);
        let json = serde_json::to_value(&el).unwrap();
        assert_eq!(json["described_after_ms"], 0);
    }

    #[test]
    fn provider_ordinals_positive_are_carried() {
        let el = map_element(&full_props());
        assert_eq!(el.position_in_set, Some(2));
        assert_eq!(el.size_of_set, Some(5));
        assert_eq!(el.level, Some(1));
        assert_eq!(el.framework_id, Some("WPF".into()));
    }

    #[test]
    fn password_element_keeps_identity_locators_and_no_text() {
        let mut props = full_props();
        props.is_password = true;
        props.value = Some("secret".to_string());
        let el = map_element(&props);
        assert_eq!(el.text, None);
        assert!(el
            .locators
            .iter()
            .any(|l| matches!(l, LocatorEntry::AutomationId { .. })));
        assert!(el
            .locators
            .iter()
            .any(|l| matches!(l, LocatorEntry::RoleName { .. })));
    }

    #[test]
    fn fallback_description_emits_no_locators_or_facts() {
        let el = map_element_fallback("Button", (0, 3));
        assert!(el.locators.is_empty());
        assert_eq!(el.position_in_set, None);
        assert_eq!(el.framework_id, None);
    }

    // -- serde pinning: exact JSON for each variant -------------------------

    #[test]
    fn serde_pins_the_exact_locator_entry_json() {
        use super::super::{LocatorEntry, LocatorMatch};
        let auto = LocatorEntry::AutomationId {
            value: "btnSave".to_string(),
            stats: LocatorMatch {
                match_count: Some(3),
                match_index: Some(Some(1)),
            },
        };
        assert_eq!(
            serde_json::to_value(&auto).unwrap(),
            serde_json::json!({
                "strategy": "automation_id",
                "value": "btnSave",
                "match_count": 3,
                "match_index": 1
            })
        );

        let role = LocatorEntry::RoleName {
            role: "Button".to_string(),
            name: "Delete".to_string(),
            stats: LocatorMatch {
                match_count: Some(5),
                match_index: Some(None),
            },
        };
        assert_eq!(
            serde_json::to_value(&role).unwrap(),
            serde_json::json!({
                "strategy": "role_name",
                "role": "Button",
                "name": "Delete",
                "match_count": 5,
                "match_index": null
            })
        );

        let labeled = LocatorEntry::LabeledBy {
            value: "Amount".to_string(),
        };
        assert_eq!(
            serde_json::to_value(&labeled).unwrap(),
            serde_json::json!({ "strategy": "labeled_by", "value": "Amount" })
        );

        let tree = LocatorEntry::TreePath {
            value: "Window:App > Button:Save".to_string(),
        };
        assert_eq!(
            serde_json::to_value(&tree).unwrap(),
            serde_json::json!({ "strategy": "tree_path", "value": "Window:App > Button:Save" })
        );

        let class_unmeasured = LocatorEntry::ClassName {
            value: "Edit".to_string(),
            stats: LocatorMatch::default(),
        };
        assert_eq!(
            serde_json::to_value(&class_unmeasured).unwrap(),
            serde_json::json!({ "strategy": "class_name", "value": "Edit" })
        );
    }
}
