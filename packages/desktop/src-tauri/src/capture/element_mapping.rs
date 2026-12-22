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

use super::{
    ElementDescription, LocatorEntry, LocatorMatch, NameFreePath, ProvidedBy, UnsettledNames,
};
use std::time::{Duration, Instant};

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
    /// The node as the chain records it: its control-type tag, its name, its
    /// identity and what its provider reports of its editability.
    fn chain_node(&self) -> ChainNode;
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
    /// The nodes from the topmost one read down to the element.
    pub path: Vec<ChainNode>,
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
/// Once the root is found, the walk does not ask a node above it for its
/// language and uses none of theirs: the desktop is not part of the
/// application. (A node type that reads its facts when it is made, as the
/// Windows one does, has read the culture of such a node already.)
pub fn walk_tree_path<N: TreePathNode>(
    element: &N,
    mut top_level_of: impl FnMut(i64) -> i64,
) -> TreePathWalk {
    let mut path = vec![element.chain_node()];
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
        path.push(node.chain_node());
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
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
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
// Editable regions and the names beside them
// ---------------------------------------------------------------------------

/// One node on the path to an element, as its provider reports it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChainNode {
    /// Human-readable control-type tag (e.g. `"Button"`, `"Edit"`).
    pub tag: String,
    /// The accessible name. May be empty.
    pub name: String,
    /// Whether the provider reports the node editable as a whole
    /// ([`Editability::Editable`]): what is below it sits inside an editable
    /// node.
    pub editable: bool,
    /// Whether the provider reports that part of the node is editable
    /// ([`Editability::HoldsRegion`]): the node holds an editable region, and
    /// what is below it need not sit inside one.
    pub holds_editable: bool,
    /// The provider's identity of the node while it lives (Windows UIA
    /// RuntimeId). Empty when it reports none.
    pub runtime_id: Vec<i32>,
    /// The value of an editable node above the element, as it was read with
    /// the chain: compared with the element's own text, and then dropped
    /// ([`mark_own_region`]).
    pub region_text: RegionText,
    /// The node is editable and its value is the element's own text: the
    /// element's own region, as a combo box is with its edit field
    /// ([`mark_own_region`]). The element is not inside it, and its region's
    /// text is known.
    pub own_region: bool,
    /// The node is an application's top-level window: a window of its own
    /// that no other window holds, and not the desktop. A dialog's owner sits
    /// above the dialog's window root as one.
    pub application_window: bool,
}

/// A node's value as it was read, kept only until it is compared with the
/// element's own text. Its debug form says only whether one was read.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct RegionText(pub Option<String>);

impl std::fmt::Debug for RegionText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.0 {
            Some(_) => f.write_str("RegionText(read)"),
            None => f.write_str("RegionText(none)"),
        }
    }
}

/// Mark the editable nodes above the element whose value is the element's
/// own text as its own region, and drop every value read with the chain. An
/// empty text (nothing but white space or zero-width characters) matches no
/// region: two empty values say nothing of where the element is.
pub fn mark_own_region(props: &mut NativeElementProperties) {
    let own = own_text(props)
        .filter(|text| !as_a_name_may_hold_it(text).is_empty())
        .map(str::to_string);
    let last = props.chain.len().saturating_sub(1);
    for (i, node) in props.chain.iter_mut().enumerate() {
        node.own_region = i < last && node.editable && own.is_some() && node.region_text.0 == own;
        node.region_text = RegionText(None);
    }
}

/// The identities that count as the element's own region in a search: the
/// element's, and those of the nodes above it [`mark_own_region`] marked.
pub fn own_region_ids(chain: &[ChainNode]) -> Vec<Vec<i32>> {
    let last = chain.len().saturating_sub(1);
    chain
        .iter()
        .enumerate()
        .filter(|(i, node)| (*i == last || node.own_region) && !node.runtime_id.is_empty())
        .map(|(_, node)| node.runtime_id.clone())
        .collect()
}

impl ChainNode {
    /// A node that is not editable, with no identity read.
    pub fn named(tag: &str, name: &str) -> Self {
        ChainNode {
            tag: tag.to_string(),
            name: name.to_string(),
            ..Default::default()
        }
    }

    /// An editable node, with no identity read.
    pub fn editable(tag: &str, name: &str) -> Self {
        ChainNode {
            editable: true,
            ..ChainNode::named(tag, name)
        }
    }

    /// The node with what its provider reports of its editability.
    pub fn with_editability(mut self, editability: Editability) -> Self {
        self.editable = editability == Editability::Editable;
        self.holds_editable = editability == Editability::HoldsRegion;
        self
    }
}

/// What is known of the editable regions the chain's nodes hold beside the
/// chain itself. The chain's own nodes answer for themselves
/// ([`ChainNode::editable`]); a region beside the chain is found only by a
/// search of the window, which a description made inside the input hook's
/// budget does not run.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum HeldRegions {
    /// The window was not searched, or the search did not complete. Nothing
    /// shows that a node holds no editable region.
    #[default]
    Unknown,
    /// The window was searched and its editable nodes found, but the walks
    /// from them did not show which nodes of the chain hold one
    /// ([`held_regions_found`]): every node above the element is taken to
    /// hold one. The element itself is taken to hold one too unless a search
    /// of its own subtree finished and found no editable node
    /// (`element_holds`: `Some(false)`; `None` where that was not asked).
    Unfinished {
        element_holds: Option<bool>,
        /// As [`HeldRegions::Read`]'s.
        renamed: Vec<usize>,
    },
    /// The window was searched.
    Read {
        /// Index into the chain of the innermost node that holds an editable
        /// region; every node outside it holds the region too. `None` when
        /// no node of the chain holds one.
        innermost_holder: Option<usize>,
        /// Indexes of the nodes whose name, read again at the search, was no
        /// longer the name the chain carries, or which were no longer found.
        renamed: Vec<usize>,
    },
}

/// The window class of the desktop's own window.
pub const DESKTOP_WINDOW_CLASS: &str = "#32769";

/// Whether the window an element is in is searched for the editable regions
/// beside it: the top-level window `root_handle` (`0`: none was found), of
/// window class `root_class`. The desktop is no application's window: a
/// search of it walks every window on screen, and an element that is the
/// desktop itself (as the focused element can be while a menu is open) has no
/// region beside it in any application. Neither is searched; what is known of
/// the regions is then [`HeldRegions::Unknown`].
pub fn searches_for_regions(root_handle: i64, root_class: &str) -> bool {
    root_handle != 0 && root_class != DESKTOP_WINDOW_CLASS
}

impl HeldRegions {
    /// The window holds an editable region that may be held by any node of
    /// `chain`: every node is taken to hold one.
    pub fn every_node(chain: &[ChainNode]) -> Self {
        HeldRegions::Read {
            innermost_holder: chain.len().checked_sub(1),
            renamed: Vec::new(),
        }
    }

    /// The walks of a search did not finish: every node is taken to hold a
    /// region until the element's own subtree is asked.
    pub fn unfinished(_chain: &[ChainNode]) -> Self {
        HeldRegions::Unfinished {
            element_holds: None,
            renamed: Vec::new(),
        }
    }

    /// The window was searched, no node of the chain holds an editable
    /// region and every name was read again unchanged.
    pub fn none() -> Self {
        HeldRegions::Read {
            innermost_holder: None,
            renamed: Vec::new(),
        }
    }
}

/// The most characters of another editable element's value kept for the
/// comparison with the names of a path.
pub const MAX_TEXT_BESIDE: usize = 4096;

/// The values the search of a window read of its editable elements other
/// than the described element and password fields: text a person may have
/// typed there, which a provider can put into a name elsewhere (a label that
/// holds a field). A name on the path or a labelling element's name that
/// holds one of them is withheld. Its debug form shows how many, never what.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct TextsBeside(pub Vec<String>);

impl TextsBeside {
    /// Whether `name` holds one of the texts ([`name_holds_text`]).
    fn held_by(&self, name: &str) -> bool {
        self.0.iter().any(|text| name_holds_text(name, text))
    }
}

/// What the search of a window read of one editable element it found: its
/// identity, whether it is a password field, its kind (the platform's tag),
/// and its value.
pub struct NodeBeside {
    pub runtime_id: Vec<i32>,
    pub is_password: bool,
    pub tag: &'static str,
    pub value: Option<String>,
}

impl NodeBeside {
    /// An element of `tag` that is not a password field.
    pub fn new(runtime_id: Vec<i32>, tag: &'static str, value: Option<&str>) -> Self {
        NodeBeside {
            runtime_id,
            is_password: false,
            tag,
            value: value.map(str::to_string),
        }
    }

    /// Whether the element's value can be text a person entered: not a
    /// password field's (never read), not a link's (the address it points
    /// to). The search reads no other value.
    pub fn may_hold_entered_text(is_password: bool, tag: &str) -> bool {
        !is_password && tag != "Hyperlink"
    }
}

/// The other fields' texts from what the search read of each editable
/// element it found. The described element (the chain's last node, told by
/// its identity), values no person entered ([`NodeBeside::may_hold_entered_text`])
/// and empty or unread values are left out; a
/// value is kept to its first [`MAX_TEXT_BESIDE`] characters.
pub fn texts_beside_from(
    chain: &[ChainNode],
    hits: impl IntoIterator<Item = NodeBeside>,
) -> TextsBeside {
    let own = own_region_ids(chain);
    TextsBeside(
        hits.into_iter()
            .filter(|hit| NodeBeside::may_hold_entered_text(hit.is_password, hit.tag))
            .filter(|hit| !own.contains(&hit.runtime_id))
            .filter_map(|hit| hit.value)
            .filter(|value| !value.trim().is_empty())
            .map(|value| value.chars().take(MAX_TEXT_BESIDE).collect())
            .collect(),
    )
}

impl std::fmt::Debug for TextsBeside {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "TextsBeside({} texts)", self.0.len())
    }
}

/// Cap on the walk from an editable node up to the chain it is searched
/// against.
pub const MAX_HOLDER_WALK: usize = 64;

/// The longest description of an element measured where the program
/// answered: the first one of a text editor just started, all its calls
/// together (docent#826). No single call was measured on its own, so this is
/// the most one of them can have taken.
pub const LONGEST_DESCRIPTION_SEEN: Duration = Duration::from_millis(2893);

/// The longest description measured that searched its window: a key in a
/// file dialog, its search and every other call together.
pub const LONGEST_SEARCHING_DESCRIPTION_SEEN: Duration = Duration::from_millis(2095);

/// How long one UI Automation call of a client that searches may take before
/// the system gives it up as failed: one call, not a search, which is many.
/// Above [`LONGEST_DESCRIPTION_SEEN`], so no call seen to answer is cut off,
/// and below the time a stop waits for a worker, so one call to a program
/// that has stopped answering no longer keeps a worker past it. Without it
/// the system's own limit of 20 seconds a call stands.
pub const UIA_CALL_TIMEOUT: Duration = Duration::from_millis(3500);

/// How long after it began a search of a window starts no further call: the
/// call it is in is then its last, and it reads as one whose walks did not
/// finish. A search is many calls, each within [`UIA_CALL_TIMEOUT`]; without
/// its own end, slow calls that each answer in time would add up without
/// limit. Above [`LONGEST_SEARCHING_DESCRIPTION_SEEN`], so no search seen to
/// finish is cut off. A search therefore ends within this and one call's
/// limit of its start.
pub const SEARCH_END: Duration = Duration::from_millis(2500);

/// How long a search of a window is taken again for a description of the same
/// path: typing in one field describes the field at every key, and the search
/// would otherwise run at each.
pub const REGION_MEMO_TIME: Duration = Duration::from_secs(1);

/// The last completed search of a window, kept for [`REGION_MEMO_TIME`] for
/// descriptions of the same path (every node told by its identity) in the
/// same view. The names are read afresh at every description; only what the
/// search found of the regions beside the path is taken again.
#[derive(Debug, Default)]
pub struct RegionMemo {
    last: Option<KeptSearch>,
}

/// A kept search: the path's identities, the view, when it was made, what it
/// found, and its window's changes as they stood when it was made.
type KeptSearch = (
    Vec<Vec<i32>>,
    u8,
    Instant,
    HeldRegions,
    TextsBeside,
    Option<ChangeMark>,
);

/// The longest a search is kept in a window whose fields are seen to report
/// their value changes: until a change in the window drops it, and no longer
/// than this, so a change no field reports is seen within this time.
pub const REGION_MEMO_LONGEST: Duration = Duration::from_secs(10);

/// What a window's changes stood at ([`WindowChanges`]): the stamp of the
/// last change that drops a kept search, and how many value changes were
/// seen in it, the field's own included.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChangeMark {
    pub stamp: u64,
    pub value_changes: u64,
}

/// The changes seen in each top-level window, for the searches kept of it: a
/// focus change, an element shown or created, or a value change drops a
/// search kept of that window, except a value change of the field the search
/// was made for where that field is a window of its own (typing changes it
/// at every key, and its own text is read afresh at every description).
#[derive(Debug, Default)]
pub struct WindowChanges {
    last_stamp: u64,
    windows: std::collections::HashMap<i64, WindowState>,
}

#[derive(Debug, Default, Clone, Copy)]
struct WindowState {
    stamp: u64,
    value_changes: u64,
    /// The field window whose own value changes keep the search (0: none).
    own_field: i64,
}

/// The object ids of the caret and the cursor (Windows `OBJID_CARET`,
/// `OBJID_CURSOR`): where the caret or the pointer is, no content of the
/// window.
pub const CARET_OBJECT: i32 = -8;
pub const CURSOR_OBJECT: i32 = -9;

/// Whether an object shown, created or focused is a change in its window
/// that drops a kept search: every object but the caret and the cursor,
/// which typing moves at every key.
pub fn object_changes_window(id_object: i32) -> bool {
    id_object != CARET_OBJECT && id_object != CURSOR_OBJECT
}

/// The most windows whose changes are tracked at once; past it the record is
/// cleared, and every search kept is made again.
pub const MAX_TRACKED_WINDOWS: usize = 512;

impl WindowChanges {
    /// A change in `window` that drops what was kept of it.
    pub fn changed(&mut self, window: i64) {
        let stamp = self.next_stamp();
        self.state(window).stamp = stamp;
    }

    /// A value change of the element `of` (its window handle; 0 where it has
    /// none of its own) in `window`.
    pub fn value_changed(&mut self, window: i64, of: i64) {
        let state = self.state(window);
        state.value_changes += 1;
        let own = of != 0 && state.own_field == of;
        if !own {
            self.changed(window);
        }
    }

    /// Where `window`'s changes stand now, for a search about to be made for
    /// a field whose own window is `own_field` (0: none).
    pub fn mark(&mut self, window: i64, own_field: i64) -> ChangeMark {
        let state = self.state(window);
        if state.own_field != own_field {
            // Another field's own changes no longer keep a search: one kept
            // for it is dropped.
            state.own_field = own_field;
            self.changed(window);
        }
        let state = self.state(window);
        ChangeMark {
            stamp: state.stamp,
            value_changes: state.value_changes,
        }
    }

    /// Where `window`'s changes stand now; `None` where none is tracked.
    pub fn current(&self, window: i64) -> Option<ChangeMark> {
        self.windows.get(&window).map(|state| ChangeMark {
            stamp: state.stamp,
            value_changes: state.value_changes,
        })
    }

    fn next_stamp(&mut self) -> u64 {
        self.last_stamp += 1;
        self.last_stamp
    }

    /// The window's record, made afresh (with a stamp no search was kept
    /// with) where none is held.
    fn state(&mut self, window: i64) -> &mut WindowState {
        if !self.windows.contains_key(&window) {
            if self.windows.len() >= MAX_TRACKED_WINDOWS {
                self.windows.clear();
            }
            let stamp = self.next_stamp();
            self.windows.insert(
                window,
                WindowState {
                    stamp,
                    ..WindowState::default()
                },
            );
        }
        self.windows.get_mut(&window).expect("inserted above")
    }
}

impl RegionMemo {
    fn path_ids(chain: &[ChainNode]) -> Option<Vec<Vec<i32>>> {
        if chain.is_empty() || chain.iter().any(|node| node.runtime_id.is_empty()) {
            return None;
        }
        Some(chain.iter().map(|node| node.runtime_id.clone()).collect())
    }

    /// What the search found for this path in `view`, where it was made less
    /// than [`REGION_MEMO_TIME`] before `now`.
    pub fn found(&self, chain: &[ChainNode], view: u8, now: Instant) -> Option<HeldRegions> {
        self.found_with(chain, view, now)
            .map(|(regions, _)| regions)
    }

    /// [`RegionMemo::found`], with the other fields' texts the search read.
    pub fn found_with(
        &self,
        chain: &[ChainNode],
        view: u8,
        now: Instant,
    ) -> Option<(HeldRegions, TextsBeside)> {
        let ids = Self::path_ids(chain)?;
        let (kept, kept_view, at, regions, texts, _) = self.last.as_ref()?;
        (*kept == ids
            && *kept_view == view
            && now.saturating_duration_since(*at) < REGION_MEMO_TIME)
            .then(|| (regions.clone(), texts.clone()))
    }

    /// [`RegionMemo::found_with`] in a window whose changes are tracked:
    /// `current` is where they stand now.
    pub fn found_marked(
        &self,
        chain: &[ChainNode],
        view: u8,
        now: Instant,
        current: Option<ChangeMark>,
    ) -> Option<(HeldRegions, TextsBeside)> {
        let ids = Self::path_ids(chain)?;
        let (kept, kept_view, at, regions, texts, mark) = self.last.as_ref()?;
        if *kept != ids || *kept_view != view {
            return None;
        }
        let longest = match (mark, current) {
            // Untracked: kept for the short time only.
            (None, _) => REGION_MEMO_TIME,
            // Its window changed since, or its record was cleared.
            (Some(_), None) => return None,
            (Some(kept), Some(now)) if kept.stamp != now.stamp => return None,
            // Value changes seen in the window: its fields report them.
            (Some(kept), Some(now)) if now.value_changes > kept.value_changes => {
                REGION_MEMO_LONGEST
            }
            (Some(_), Some(_)) => REGION_MEMO_TIME,
        };
        (now.saturating_duration_since(*at) < longest).then(|| (regions.clone(), texts.clone()))
    }

    /// Keep what a search made at `at` found for this path; a search that did
    /// not complete is not kept.
    pub fn keep(&mut self, chain: &[ChainNode], view: u8, at: Instant, regions: HeldRegions) {
        self.keep_with(chain, view, at, regions, TextsBeside::default());
    }

    /// [`RegionMemo::keep`], with the other fields' texts the search read.
    pub fn keep_with(
        &mut self,
        chain: &[ChainNode],
        view: u8,
        at: Instant,
        regions: HeldRegions,
        texts: TextsBeside,
    ) {
        self.keep_marked(chain, view, at, regions, texts, None);
    }

    /// [`RegionMemo::keep_with`], with where its window's changes stood when
    /// the search started.
    pub fn keep_marked(
        &mut self,
        chain: &[ChainNode],
        view: u8,
        at: Instant,
        regions: HeldRegions,
        texts: TextsBeside,
        mark: Option<ChangeMark>,
    ) {
        self.last = match (Self::path_ids(chain), &regions) {
            (Some(ids), HeldRegions::Read { .. } | HeldRegions::Unfinished { .. }) => {
                Some((ids, view, at, regions, texts, mark))
            }
            _ => None,
        };
    }
}

/// The window searches the workers are running, so that a description of a
/// path a search is already running for waits for that search and takes what
/// it found ([`SearchHandOff::handed`]), instead of searching the same window
/// beside it. A description waits only on a search that began within
/// [`REGION_MEMO_TIME`] before it, the time a kept search is taken again
/// ([`RegionMemo`]); each search is registered under its own token, so that
/// its end clears only its own registration and is handed only to those
/// that waited on it.
#[derive(Debug, Default)]
pub struct SearchHandOff {
    running: Vec<RunningEntry>,
    issued: u64,
    finished: Vec<(u64, HeldRegions, TextsBeside)>,
}

/// A registered search: its token, path, view and start.
type RunningEntry = (u64, Vec<Vec<i32>>, u8, Instant);

/// How many finished searches a [`SearchHandOff`] keeps for their waiters.
const HANDED_KEPT: usize = 8;

/// What a description does about its window's search ([`SearchHandOff::turn`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchTurn {
    /// It searches; where its path has identities the search is registered
    /// under `token`, and must be finished or abandoned.
    Search { token: Option<u64> },
    /// A search for the same path began within its time and is running:
    /// wait for it, then ask [`SearchHandOff::handed`] with its `token`.
    Wait { token: u64 },
}

impl SearchHandOff {
    fn key(chain: &[ChainNode], view: u8) -> Option<(Vec<Vec<i32>>, u8)> {
        RegionMemo::path_ids(chain).map(|ids| (ids, view))
    }

    /// Whether to search, registered, or to wait for the newest search of
    /// this path that began within [`REGION_MEMO_TIME`] before `now`.
    pub fn turn(&mut self, chain: &[ChainNode], view: u8, now: Instant) -> SearchTurn {
        let Some((ids, kept_view)) = Self::key(chain, view) else {
            return SearchTurn::Search { token: None };
        };
        let waited_on = self
            .running
            .iter()
            .filter(|(_, running_ids, running_view, started)| {
                *running_ids == ids
                    && *running_view == kept_view
                    && now.saturating_duration_since(*started) < REGION_MEMO_TIME
            })
            .max_by_key(|(_, _, _, started)| *started);
        if let Some((token, ..)) = waited_on {
            return SearchTurn::Wait { token: *token };
        }
        SearchTurn::Search {
            token: self.start(chain, view, now),
        }
    }

    /// Register a search of this path starting at `now`, whatever else is
    /// running: its token, `None` for a path without identities.
    pub fn start(&mut self, chain: &[ChainNode], view: u8, now: Instant) -> Option<u64> {
        let (ids, view) = Self::key(chain, view)?;
        self.issued += 1;
        self.running.push((self.issued, ids, view, now));
        Some(self.issued)
    }

    /// Whether the search registered under `token` is running.
    pub fn running(&self, token: u64) -> bool {
        self.running.iter().any(|(running, ..)| *running == token)
    }

    /// The search registered under `token` finished with what it found. One
    /// that did not complete is handed to nobody.
    pub fn finish(&mut self, token: Option<u64>, regions: HeldRegions, texts: TextsBeside) {
        let Some(token) = token else {
            return;
        };
        self.abandon(Some(token));
        if regions != HeldRegions::Unknown {
            if self.finished.len() == HANDED_KEPT {
                self.finished.remove(0);
            }
            self.finished.push((token, regions, texts));
        }
    }

    /// The search registered under `token` ended with nothing to hand over.
    pub fn abandon(&mut self, token: Option<u64>) {
        if let Some(token) = token {
            self.running.retain(|(running, ..)| *running != token);
        }
    }

    /// What the search registered under `token` found, once it finished
    /// complete.
    pub fn handed(&self, token: u64) -> Option<(HeldRegions, TextsBeside)> {
        self.finished
            .iter()
            .find(|(finished, ..)| *finished == token)
            .map(|(_, regions, texts)| (regions.clone(), texts.clone()))
    }
}

/// The nodes of a clicked path below its window root found where they are
/// now, each with the index of the chain node it is: from `root`, the window
/// root as it is now, down the path, a child told by its identity
/// (`id_of`) among the first `max_siblings` of `children`. The way down ends
/// at a node not found or a node with no identity, and finds nothing where
/// `root` is not the path's window root. A click can leave its path in place
/// but no longer under the point (Start's letter grid shown over its list),
/// which says nothing of the path's names.
pub fn found_down_the_path<N: Clone>(
    root: N,
    chain: &[ChainNode],
    window_root_offset: Option<usize>,
    children: impl Fn(&N) -> Vec<N>,
    id_of: impl Fn(&N) -> Vec<i32>,
    max_siblings: usize,
) -> Vec<(usize, N)> {
    let mut found = Vec::new();
    let Some(root_at) = window_root_offset else {
        return found;
    };
    let Some(root_node) = chain.get(root_at) else {
        return found;
    };
    if root_node.runtime_id.is_empty() || id_of(&root) != root_node.runtime_id {
        return found;
    }
    let mut current = root;
    for (index, node) in chain.iter().enumerate().skip(root_at + 1) {
        if node.runtime_id.is_empty() {
            break;
        }
        let Some(next) = children(&current)
            .into_iter()
            .take(max_siblings)
            .find(|child| id_of(child) == node.runtime_id)
        else {
            break;
        };
        found.push((index, next.clone()));
        current = next;
    }
    found
}

/// The live chain a click is settled against ([`settled_regions`]): the
/// chain at the point, and, where a node of the clicked path below its
/// window root is not there, the path's nodes found where they are now
/// (`found`, [`found_down_the_path`]) after it. Not looked up where the point
/// shows another window (a node not found there says nothing of its name
/// already) or could not be read at all.
pub fn live_with_path_found(
    point: &[ChainNode],
    chain: &[ChainNode],
    window_root_offset: Option<usize>,
    another_window: bool,
    found: impl FnOnce() -> Vec<ChainNode>,
) -> Vec<ChainNode> {
    let mut live = point.to_vec();
    let off_the_point = chain
        .iter()
        .skip(window_root_offset.map_or(usize::MAX, |at| at + 1))
        .any(|node| {
            !point
                .iter()
                .any(|live| !node.runtime_id.is_empty() && live.runtime_id == node.runtime_id)
        });
    if off_the_point && !another_window && !point.is_empty() {
        live.extend(found());
    }
    live
}

/// How many windows [`SearchCosts`] keeps the cost of.
pub const SEARCH_COSTS_KEPT: usize = 16;

/// How long the last search of each of the most recent windows took, for a
/// description that may not wait long (a key's, a value change's or a
/// selection's a key made): it searches only a window whose last search
/// ended within its bound, and otherwise is made of the element's own reads,
/// as where it waited on a search of its
/// path past that bound ([`AfterWait::KeepEarly`]).
#[derive(Debug, Default)]
pub struct SearchCosts {
    /// (window handle, duration of its last search), oldest first.
    last: Vec<(i64, Duration)>,
}

impl SearchCosts {
    /// Keep `cost` as the duration of the last search of `window`.
    pub fn record(&mut self, window: i64, cost: Duration) {
        self.last.retain(|(kept, _)| *kept != window);
        self.last.push((window, cost));
        if self.last.len() > SEARCH_COSTS_KEPT {
            self.last.remove(0);
        }
    }

    /// Whether the duration of a search of `window` is kept.
    pub fn known(&self, window: i64) -> bool {
        self.last.iter().any(|(kept, _)| *kept == window)
    }

    /// Whether a description bounded to `bound` may search `window` itself:
    /// its last search is known and ended within `bound`. A window never
    /// searched, or forgotten, is searched by another thread instead.
    pub fn may_search_within(&self, window: i64, bound: Duration) -> bool {
        self.last
            .iter()
            .find(|(kept, _)| *kept == window)
            .is_some_and(|(_, cost)| *cost <= bound)
    }
}

/// What a description does once its wait on a running search of its path
/// ends ([`after_wait`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AfterWait {
    /// Take what that search found.
    Take,
    /// Search the window itself, beside the search still running.
    SearchBeside,
    /// Make the description of the element's own reads, without the search:
    /// every name on its path withheld but the top-level window's title. For
    /// a description that may not wait long (a key's, a value change's or a
    /// selection's a key made, whose later keys wait behind it).
    KeepEarly,
    /// The search ended with nothing handed over: look again for a kept
    /// search or one running.
    AskAgain,
}

/// What a description does after waiting on a running search of its path:
/// `handed`, that search finished and handed over what it found;
/// `still_running`, it is running past the wait; `bounded`, the description
/// may wait only briefly.
pub fn after_wait(handed: bool, still_running: bool, bounded: bool) -> AfterWait {
    match (handed, still_running, bounded) {
        (true, _, _) => AfterWait::Take,
        (false, true, true) => AfterWait::KeepEarly,
        (false, true, false) => AfterWait::SearchBeside,
        (false, false, _) => AfterWait::AskAgain,
    }
}

/// What a search of a window for editable nodes shows of the chain of an
/// element: the innermost of the chain's nodes that holds one. Each node of
/// `editable` is followed up (`parent_of`: the node above, `None` where that
/// read failed or there is none) until it meets a node of the chain, told by
/// its identity (`id_of`), or a node an earlier walk already passed.
///
/// [`HeldRegions::none`] where the window holds no editable node; where it
/// holds one and the walks do not show which nodes of the chain hold it, every
/// node is taken to hold one ([`HeldRegions::every_node`]):
/// - the chain's window root was not found, so a walk need not pass the
///   chain at all;
/// - a node of the chain from the window root down has no identity, so a walk
///   would pass it unrecognised;
/// - a walk met neither the chain nor an earlier walk: a node on it with no
///   identity, a node above that could not be read from a node still there,
///   or more than [`MAX_HOLDER_WALK`] nodes.
///
/// A walk that stops at a node no longer there is skipped (`gone`, asked of
/// the editable node the walk started from and the node it stopped at: both
/// are no longer there by [`no_longer_there`], and no read of either says
/// password field, see [`may_skip_gone`]): a node that no longer exists holds
/// no region at the search, as when an application destroys a field and
/// makes it anew. A later walk that reaches a node a skipped walk passed is
/// not met there.
///
/// No name is read here: the result carries no renamed node.
pub fn held_regions_found<N: Clone>(
    chain: &[ChainNode],
    window_root_offset: Option<usize>,
    editable: impl IntoIterator<Item = N>,
    id_of: impl Fn(&N) -> Vec<i32>,
    parent_of: impl Fn(&N) -> Option<N>,
    gone: impl Fn(&N, &N) -> bool,
) -> HeldRegions {
    held_regions_found_until(
        chain,
        window_root_offset,
        editable,
        id_of,
        parent_of,
        gone,
        || false,
    )
}

/// [`held_regions_found`] with an end (`ended`, asked before every read of a
/// node above): once it has come no further node is read, and the walks did
/// not finish.
pub fn held_regions_found_until<N: Clone>(
    chain: &[ChainNode],
    window_root_offset: Option<usize>,
    editable: impl IntoIterator<Item = N>,
    id_of: impl Fn(&N) -> Vec<i32>,
    parent_of: impl Fn(&N) -> Option<N>,
    gone: impl Fn(&N, &N) -> bool,
    ended: impl Fn() -> bool,
) -> HeldRegions {
    // The element itself is left out, and a node that is its own region: that
    // region is told by the element's own text.
    let own = own_region_ids(chain);
    let editable: Vec<N> = editable
        .into_iter()
        .filter(|node| !own.contains(&id_of(node)))
        .collect();
    // No editable node in the window: no node holds one.
    if editable.is_empty() {
        return HeldRegions::none();
    }
    let Some(in_window) = window_root_offset.and_then(|root| chain.get(root..)) else {
        return HeldRegions::unfinished(chain);
    };
    if in_window.iter().any(|node| node.runtime_id.is_empty()) {
        return HeldRegions::unfinished(chain);
    }
    let chain_index = |id: &[i32]| chain.iter().rposition(|node| node.runtime_id == id);
    let mut innermost_holder: Option<usize> = None;
    let mut passed: Vec<Vec<i32>> = Vec::new();

    for node in editable {
        let start = node.clone();
        let walk_from = passed.len();
        let mut current = node;
        let mut met = false;
        for _ in 0..MAX_HOLDER_WALK {
            let id = id_of(&current);
            if id.is_empty() {
                return HeldRegions::unfinished(chain);
            }
            if let Some(index) = chain_index(&id) {
                innermost_holder = Some(innermost_holder.map_or(index, |held| held.max(index)));
                met = true;
                break;
            }
            if passed.contains(&id) {
                met = true;
                break;
            }
            passed.push(id);
            if ended() {
                return HeldRegions::unfinished(chain);
            }
            // A read that fails is asked once more: a provider can fail one
            // read while its tree changes.
            match parent_of(&current).or_else(|| parent_of(&current)) {
                Some(parent) => current = parent,
                None => {
                    // A node no longer there holds nothing: the walk ends
                    // with nothing to mark, and a later walk that reaches
                    // the nodes it passed is not met there.
                    met = gone(&start, &current);
                    if met {
                        passed.truncate(walk_from);
                    }
                    break;
                }
            }
        }
        // A walk inside the window passes the window's root, a node of the
        // chain: one that met neither the chain nor an earlier walk did not
        // complete.
        if !met {
            return HeldRegions::unfinished(chain);
        }
        // The element itself holds a region: no node is further in.
        if innermost_holder.is_some_and(|held| held + 1 == chain.len()) {
            break;
        }
    }
    HeldRegions::Read {
        innermost_holder,
        renamed: Vec::new(),
    }
}

/// What [`held_regions_found`] would find, where it follows from fewer
/// reads than its walks: the window holds an editable node beside the
/// element (`beside`: one the search found that is not the element or its own
/// region), and the element's own subtree was searched and found to hold one
/// or none (`element_holds`). A node beside the element sits under the window
/// root, so where the element holds none the innermost holder is at most its
/// parent; it is the parent where the parent is the window root, or where a
/// search of the parent's subtree finished and found a node beside the
/// element there (`beside_parent`: `Some(true)`). `None` where the walks are
/// still needed: the element's subtree was not searched, the window root was
/// not found, a node of the chain from the root down has no identity, or the
/// parent's subtree was not searched or holds no node beside the element.
pub fn holder_without_walks(
    chain: &[ChainNode],
    window_root_offset: Option<usize>,
    beside: bool,
    element_holds: Option<bool>,
    beside_parent: Option<bool>,
) -> Option<HeldRegions> {
    if !beside {
        return Some(HeldRegions::none());
    }
    let root = window_root_offset.filter(|&root| root < chain.len())?;
    if chain[root..].iter().any(|node| node.runtime_id.is_empty()) {
        return None;
    }
    let element = chain.len() - 1;
    let holder = |index: usize| HeldRegions::Read {
        innermost_holder: Some(index),
        renamed: Vec::new(),
    };
    match element_holds? {
        true => Some(holder(element)),
        false => {
            let parent = element.checked_sub(1).filter(|&parent| parent >= root)?;
            (parent == root || beside_parent == Some(true)).then(|| holder(parent))
        }
    }
}

/// Whether a node the search holds is no longer there: UI Automation
/// answered no longer available (`uia_not_available`), or the node reports a
/// window of its own (`native_handle`, 0: none) and Windows says that window
/// no longer exists (`window_exists` false). A proxy can still answer for a
/// control whose window was destroyed.
pub fn no_longer_there(uia_not_available: bool, native_handle: i64, window_exists: bool) -> bool {
    uia_not_available || (native_handle != 0 && !window_exists)
}

/// Whether a walk that stopped at a node may skip it as no longer there:
/// the stopped node and the editable node the walk started from are both no
/// longer there by [`no_longer_there`] (`both_gone`), and a read of each was
/// kept and none said password field (`said_password`). A password field is
/// never skipped: its walk fails closed.
pub fn may_skip_gone(both_gone: bool, said_password: bool) -> bool {
    both_gone && !said_password
}

/// How many identities [`FieldAncestors`] keeps per window before it counts
/// every node of that window as one.
pub const FIELD_ANCESTORS_KEPT: usize = 4096;

/// How many windows [`FieldAncestors`] keeps records for.
pub const FIELD_ANCESTOR_WINDOWS_KEPT: usize = 16;

/// The identities of nodes that a description or a search before a click
/// read at or above an editable element, per top-level window: a node of a
/// click's path the click took out of its window stays without a name where
/// it is one of them ([`settled_regions_knowing`]). A record past its cap
/// counts every node of its window.
#[derive(Debug, Default)]
pub struct FieldAncestors {
    /// (window, identities, past its cap), oldest window first.
    windows: Vec<(i64, std::collections::HashSet<Vec<i32>>, bool)>,
}

impl FieldAncestors {
    /// No record yet.
    pub const fn new() -> Self {
        FieldAncestors {
            windows: Vec::new(),
        }
    }

    /// Keep `ids` (empty ones left out) as read at or above an editable
    /// element in `window`.
    pub fn record(&mut self, window: i64, ids: Vec<Vec<i32>>) {
        let ids: Vec<Vec<i32>> = ids.into_iter().filter(|id| !id.is_empty()).collect();
        if ids.is_empty() {
            return;
        }
        // The window recorded last is kept longest: the one typed in is not
        // the one a new window drops.
        let at = match self.windows.iter().position(|(kept, _, _)| *kept == window) {
            Some(at) => {
                let entry = self.windows.remove(at);
                self.windows.push(entry);
                self.windows.len() - 1
            }
            None => {
                if self.windows.len() >= FIELD_ANCESTOR_WINDOWS_KEPT {
                    self.windows.remove(0);
                }
                self.windows
                    .push((window, std::collections::HashSet::new(), false));
                self.windows.len() - 1
            }
        };
        let (_, kept, full) = &mut self.windows[at];
        for id in ids {
            if kept.len() >= FIELD_ANCESTORS_KEPT {
                *full = true;
                kept.clear();
                break;
            }
            kept.insert(id);
        }
    }

    /// Whether `id` was read at or above an editable element in `window`.
    pub fn holds(&self, window: i64, id: &[i32]) -> bool {
        self.windows
            .iter()
            .find(|(kept, _, _)| *kept == window)
            .is_some_and(|(_, kept, full)| *full || kept.contains(id))
    }
}

/// The nodes of `chain` at and above the deepest one a search's walks met:
/// a walk from an editable element that meets the path there passes under
/// every node above it too.
pub fn path_above_walked(chain: &[ChainNode], walked: &[Vec<i32>]) -> Vec<Vec<i32>> {
    let deepest = chain
        .iter()
        .rposition(|node| !node.runtime_id.is_empty() && walked.contains(&node.runtime_id));
    deepest
        .map(|deepest| {
            chain[..=deepest]
                .iter()
                .map(|node| node.runtime_id.clone())
                .collect()
        })
        .unwrap_or_default()
}

/// The identities of the nodes of a description's path that it shows to be
/// at or above an editable element: every node where the element or a node
/// of the path is editable (from the outermost editable node up), and the
/// nodes up to the innermost holder its search found. A search whose walks
/// did not finish adds none.
pub fn nodes_above_a_field(props: &NativeElementProperties) -> Vec<Vec<i32>> {
    let chain = &props.chain;
    let count = chain.len();
    let mut upto: Option<usize> = None;
    if own_editable(props) {
        upto = count.checked_sub(1);
    }
    if let Some(editable) = chain
        .iter()
        .rposition(|node| node.editable || node.holds_editable)
    {
        upto = upto.max(Some(editable));
    }
    match &props.held_regions {
        HeldRegions::Read {
            innermost_holder, ..
        } => upto = upto.max(*innermost_holder),
        // Walks that did not finish show no node to be above a field; what
        // they passed is kept by the search itself.
        HeldRegions::Unfinished { .. } | HeldRegions::Unknown => {}
    }
    upto.map(|upto| {
        chain[..=upto]
            .iter()
            .map(|node| node.runtime_id.clone())
            .collect()
    })
    .unwrap_or_default()
}

/// What is known of a chain read at a click (`chain`) once its window was
/// searched afterwards (`searched`), `live_chain` being the chain of what is
/// at the click's point at the search. What a node reported at the click
/// stays on `chain` and counts as it is; what the same node, told by its
/// identity, reports at the search counts as well:
/// - a node editable at the search leaves nothing known, so no name of the
///   chain is written;
/// - a node that holds an editable region by its own report at the search is
///   a holder like one the search found;
/// - a node keeps its name only where it is found again with the name it had:
///   one that is gone, renamed or without identity is listed as renamed.
pub fn settled_regions(
    chain: &[ChainNode],
    another_window: bool,
    live_chain: &[ChainNode],
    searched: HeldRegions,
) -> HeldRegions {
    settled_regions_knowing(chain, another_window, live_chain, searched, &|_| false)
}

/// [`settled_regions`], where `above_a_field` tells a node that a
/// description or a search before the click read at or above an editable
/// element ([`FieldAncestors`]): such a node the click took out of its window
/// keeps no name.
pub fn settled_regions_knowing(
    chain: &[ChainNode],
    another_window: bool,
    live_chain: &[ChainNode],
    searched: HeldRegions,
    above_a_field: &dyn Fn(&ChainNode) -> bool,
) -> HeldRegions {
    let live_of = |node: &ChainNode| {
        live_chain
            .iter()
            .find(|live| !node.runtime_id.is_empty() && live.runtime_id == node.runtime_id)
    };
    // A node not found again is gone, unless the click closed or covered
    // its window ([`point_shows_another_window`]): a node not found again
    // then says nothing of its name. A node found again with another name is
    // renamed either way.
    //
    let changed = |node: &ChainNode| match live_of(node) {
        Some(live) => live.name != node.name,
        None => !another_window,
    };
    // The clicked element itself keeps its own name as read at the click
    // where it reported neither editable nor a region then, nor where it is
    // still there now: a click often renames or replaces its own element (a
    // folder it expands, a list it swaps out). Not found again counts only
    // where the path was read again and the element has an identity to be
    // found by.
    let element_at = chain.len().checked_sub(1);
    // A node above it that the click took out of the window (a list it
    // swaps for another) keeps the name read at the click too, on facts
    // already held: where neither it nor any node below it on the path
    // reported editable (a password field among them) or holding a region at
    // the click, no description or search before the click read it at or
    // above an editable element (`above_a_field`), and the search made at the
    // write finds no editable element at or below the nearest node above it
    // that is still there. `searched_holder` is that search's innermost
    // holder; `None` where no search tells which nodes hold none.
    let gone_ancestor_kept = |index: usize, searched_holder: Option<Option<usize>>| {
        let Some(holder) = searched_holder else {
            return false;
        };
        let still_there = (0..index)
            .rev()
            .find(|&above| live_of(&chain[above]).is_some());
        element_at.is_some_and(|element| index < element)
            && live_of(&chain[index]).is_none()
            && !live_chain.is_empty()
            && !chain[index].runtime_id.is_empty()
            && !above_a_field(&chain[index])
            && chain[index..]
                .iter()
                .all(|below| !below.editable && !below.holds_editable)
            && still_there.is_some_and(|above| holder.is_none_or(|holder| holder < above))
    };
    let changed_at = |index: usize, node: &ChainNode, searched_holder: Option<Option<usize>>| {
        let plain_element = Some(index) == element_at
            && !node.editable
            && !node.holds_editable
            && match live_of(node) {
                Some(live) => !live.editable && !live.holds_editable,
                None => !live_chain.is_empty() && !node.runtime_id.is_empty(),
            };
        !plain_element && !gone_ancestor_kept(index, searched_holder) && changed(node)
    };
    // A node found editable now and not at the click: what it holds was
    // entered, and no text of it is known, so no node of the chain keeps its
    // name.
    if chain
        .iter()
        .any(|node| !node.editable && live_of(node).is_some_and(|live| live.editable))
    {
        return HeldRegions::every_node(chain);
    }
    if let HeldRegions::Unfinished { element_holds, .. } = searched {
        // The walks did not finish: every node above the element stays taken
        // to hold a region; a node gone or renamed since is listed. The
        // element's own report at the write counts too.
        let element_reports = chain
            .last()
            .and_then(live_of)
            .is_some_and(|live| live.holds_editable);
        return HeldRegions::Unfinished {
            element_holds: if element_reports {
                Some(true)
            } else {
                element_holds
            },
            renamed: chain
                .iter()
                .enumerate()
                .filter(|(index, node)| changed_at(*index, node, None))
                .map(|(index, _)| index)
                .collect(),
        };
    }
    let HeldRegions::Read {
        innermost_holder, ..
    } = searched
    else {
        // A search that did not complete: a node gone or renamed since may
        // have been named by what was entered, and no search shows which
        // nodes hold none, so no node keeps its name, the clicked element's
        // own included.
        if chain.iter().any(changed) {
            return HeldRegions::every_node(chain);
        }
        return HeldRegions::Unknown;
    };
    let holds_at_the_search = chain
        .iter()
        .rposition(|node| live_of(node).is_some_and(|live| live.holds_editable));
    let innermost_holder = innermost_holder.max(holds_at_the_search);
    let renamed = chain
        .iter()
        .enumerate()
        .filter(|(index, node)| changed_at(*index, node, Some(innermost_holder)))
        .map(|(index, _)| index)
        .collect();
    HeldRegions::Read {
        innermost_holder,
        renamed,
    }
}

/// Whether the click closed or covered the window its chain was read in, so
/// that a node of the chain not found again at the point says nothing of its
/// name: the window is no longer shown (`window_shown` false), or the point
/// now shows another top-level window, told by the live chain's own window
/// root. A live read that found nothing, or no window root, shows no other
/// window.
pub fn point_shows_another_window(
    chain: &[ChainNode],
    window_root_offset: Option<usize>,
    live_chain: &[ChainNode],
    live_root_offset: Option<usize>,
    window_shown: bool,
) -> bool {
    if !window_shown {
        return true;
    }
    let root_id = |nodes: &[ChainNode], offset: Option<usize>| {
        offset
            .and_then(|root| nodes.get(root))
            .map(|node| node.runtime_id.clone())
            .filter(|id| !id.is_empty())
    };
    match (
        root_id(chain, window_root_offset),
        root_id(live_chain, live_root_offset),
    ) {
        (Some(described), Some(live)) => described != live,
        _ => false,
    }
}

/// Where the element a LabeledBy relation names stands.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LabelFacts {
    /// The labelling element is a node of the chain: it holds the element.
    pub in_chain: bool,
    /// The provider reports the labelling element editable, as a whole or
    /// in part.
    pub editable: bool,
    /// Whether the labelling element holds an editable region. `None` when
    /// its subtree was not searched or the search did not complete.
    pub holds_editable: Option<bool>,
}

impl LabelFacts {
    /// A labelling element of its own: outside the chain, not editable, and
    /// searched without an editable region found in it.
    pub fn apart() -> Self {
        LabelFacts {
            in_chain: false,
            editable: false,
            holds_editable: Some(false),
        }
    }

    /// Whether the label's name is written: it is a node of its own, neither
    /// editable nor holding an editable region.
    fn is_kept(&self) -> bool {
        !self.in_chain && !self.editable && self.holds_editable == Some(false)
    }
}

/// A provider's answer on whether the text of an element's document range is
/// read-only (Windows UIA TextPattern, the `IsReadOnly` text attribute).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextReadOnly {
    /// The whole range is read-only.
    ReadOnly,
    /// The whole range can be edited.
    Editable,
    /// Part of the range can be edited.
    Mixed,
    /// The provider gives no answer for the attribute, or the read failed.
    NotSupported,
}

/// What a node's provider reports of its editability.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Editability {
    /// Nothing the provider reports says a person can enter text in it.
    NotEditable,
    /// Part of the node's text can be edited: it holds an editable region.
    HoldsRegion,
    /// The node is editable.
    Editable,
}

/// A node's editability, from what its provider reports of it. Decided in
/// this one place:
/// - a password field is editable;
/// - a text field is editable whatever it reports of read-only: a field a
///   person entered text in and the program then switched off still holds
///   that text;
/// - `value` is `None` for a node with no value to set, else the provider's
///   answer whether the value is read-only (`None` inside: it gave none). A
///   value not reported read-only is editable;
/// - `text` is `None` for a node with no text range, else the range's
///   read-only answer. A range reported read-only as a whole is not editable;
///   one reported editable in part holds an editable region; any other answer,
///   no answer included, reads as editable.
pub fn editability(
    is_password: bool,
    is_text_field: bool,
    value: Option<Option<bool>>,
    text: Option<TextReadOnly>,
) -> Editability {
    if is_password || is_text_field || value.is_some_and(|read_only| read_only != Some(true)) {
        return Editability::Editable;
    }
    match text {
        None | Some(TextReadOnly::ReadOnly) => Editability::NotEditable,
        Some(TextReadOnly::Mixed) => Editability::HoldsRegion,
        Some(TextReadOnly::Editable | TextReadOnly::NotSupported) => Editability::Editable,
    }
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
/// - `chain`: the accessibility tree path's nodes leading to this element.
///
/// Its debug form shows whether the element holds a value, never the value:
/// a password field's value is read into it.
#[derive(Clone, Default, PartialEq, Eq)]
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
    /// Whether the element is a text field (Windows: the Edit control type).
    /// A text field is editable whatever it reports of read-only
    /// ([`editability`]).
    pub is_text_field: bool,
    /// The value the element holds: `Some("")` for a field that holds
    /// nothing, `None` for an element that has no value to hold.
    pub value: Option<String>,
    /// Whether the provider reports the value read-only (Windows UIA
    /// `ValueIsReadOnly`). A value not known to be read-only is taken for
    /// one a person can enter, and is never the element's text.
    pub value_read_only: bool,
    /// The nodes on the accessibility tree path leading to this element,
    /// outermost first. The last entry is the element itself.
    pub chain: Vec<ChainNode>,
    /// What is known of the editable regions the chain's nodes hold beside
    /// the chain itself.
    pub held_regions: HeldRegions,
    /// The values of the other editable elements the search of the window
    /// found ([`TextsBeside`]).
    pub texts_beside: TextsBeside,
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
    /// Where the labelling element stands to the chain and to editable
    /// regions.
    pub label: LabelFacts,
    /// Provider-reported one-based set ordinals; 0 = not reported (the
    /// platform property default).
    pub position_in_set: i32,
    pub size_of_set: i32,
    pub level: i32,
    /// Index into `chain` of the top-level window's node, when the
    /// ancestor walk positively identified the window root. `None` when the
    /// walk was cap-terminated or the root could not be confirmed — the
    /// `tree_path` locator entry is then omitted (its value must never
    /// contradict the schema's "from the window root" wording).
    pub window_root_offset: Option<usize>,
    /// Match statistics measured by the platform layer (absent per candidate
    /// when not measured).
    pub measurements: LocatorMeasurements,
    /// The id of the process that provides the element; `0` where the
    /// provider gave none.
    pub process_id: u32,
    /// The handle of the top-level window the ancestor walk resolved for the
    /// element; `0` where it resolved none.
    pub top_level_window: i64,
}

impl std::fmt::Debug for NativeElementProperties {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Every field named, so that a field added to the struct is added here.
        let Self {
            tag,
            automation_id,
            name,
            localized_control_type,
            is_password,
            is_text_field,
            value,
            value_read_only,
            chain,
            held_regions,
            texts_beside,
            class_name,
            framework_id,
            language,
            labeled_by,
            label,
            position_in_set,
            size_of_set,
            level,
            window_root_offset,
            measurements,
            process_id,
            top_level_window,
        } = self;
        /// A value shown as held, its text withheld.
        struct Withheld;
        impl std::fmt::Debug for Withheld {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("<withheld>")
            }
        }
        f.debug_struct("NativeElementProperties")
            .field("tag", tag)
            .field("automation_id", automation_id)
            .field("name", name)
            .field("localized_control_type", localized_control_type)
            .field("is_password", is_password)
            .field("is_text_field", is_text_field)
            .field("value", &value.as_ref().map(|_| Withheld))
            .field("value_read_only", value_read_only)
            .field("chain", chain)
            .field("held_regions", held_regions)
            .field("texts_beside", texts_beside)
            .field("class_name", class_name)
            .field("framework_id", framework_id)
            .field("language", language)
            .field("labeled_by", labeled_by)
            .field("label", label)
            .field("position_in_set", position_in_set)
            .field("size_of_set", size_of_set)
            .field("level", level)
            .field("window_root_offset", window_root_offset)
            .field("measurements", measurements)
            .field("process_id", process_id)
            .field("top_level_window", top_level_window)
            .finish()
    }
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

/// How many names the other fields' texts withhold that would be written
/// without them: the names on the path and the labelling element's. A
/// measure of what the comparison with [`TextsBeside`] costs.
pub fn names_lost_to_texts_beside(props: &NativeElementProperties) -> usize {
    let without = NativeElementProperties {
        texts_beside: TextsBeside::default(),
        ..props.clone()
    };
    let written = |props: &NativeElementProperties| {
        let path = withheld_nodes(props).iter().filter(|w| !**w).count();
        let label = build_locators(props)
            .iter()
            .filter(|l| matches!(l, LocatorEntry::LabeledBy { .. }))
            .count();
        path + label
    };
    written(&without).saturating_sub(written(props))
}

/// Which of the chain's nodes are written without their names. A name is
/// withheld only where it may hold entered text; a control's own name, such as
/// an editor's "Text Editor", is kept: a consumer holding only the recording
/// finds the element by it (CP-18):
/// - a node that sits inside an editable node is part of what was entered,
///   and has no name;
/// - an editable node, and a node that holds an editable region, keeps its
///   name only where the text of that region is known and the name holds
///   none of it ([`name_holds_text`]). The text is known for the element's
///   own region (its value); a region known only from a search, or one above
///   the element, has no known text, so the nodes holding it have no name;
/// - a node whose name changed since it was read has no name;
/// - any other node keeps its name, whether or not its window was searched.
///
/// The top-level window keeps its title wherever it is not itself editable.
/// A node above it (the desktop's pane) is never named, whatever the search
/// found: it is no part of the application, and its name is the machine's.
/// Where no window root was found and the window was not searched, no node is
/// known to be the window or above it, and no name is written.
fn withheld_nodes(props: &NativeElementProperties) -> Vec<bool> {
    let count = props.chain.len();
    let root = props.window_root_offset.filter(|&root| root < count);
    if root.is_none() && props.held_regions == HeldRegions::Unknown {
        return vec![true; count];
    }
    let own_editable = own_editable(props) || props.chain.last().is_some_and(|node| node.editable);
    let editable_at = |i: usize| props.chain[i].editable || (i + 1 == count && own_editable);
    // The outermost editable node: every node below it sits inside it. A node
    // that is the element's own region holds nothing but the element.
    let outermost_editable = (0..count).find(|&i| editable_at(i) && !props.chain[i].own_region);
    // The text of the element's own region, where it is known.
    let own_text = own_text(props);
    let (searched_holder, renamed): (Option<usize>, &[usize]) = match &props.held_regions {
        HeldRegions::Unknown => (None, &[]),
        // Every node above the element holds one; the element too unless its
        // own subtree was searched and holds none.
        HeldRegions::Unfinished {
            element_holds,
            renamed,
        } => (
            match element_holds {
                Some(false) => count.checked_sub(2),
                _ => count.checked_sub(1),
            },
            renamed,
        ),
        HeldRegions::Read {
            innermost_holder,
            renamed,
        } => (*innermost_holder, renamed),
    };
    // The innermost node that holds a region whose text is not known: one the
    // search found, one a node reports of part of itself, or an editable node
    // above the element.
    let unknown_region_holder = props
        .chain
        .iter()
        .rposition(|node| node.holds_editable)
        .max(searched_holder)
        .max(outermost_editable.filter(|&i| i + 1 < count));
    let mut withheld: Vec<bool> = (0..count)
        .map(|i| {
            let node = &props.chain[i];
            let inside = outermost_editable.is_some_and(|outer| i > outer);
            let holds_unknown = unknown_region_holder.is_some_and(|holder| i <= holder);
            // Where the element is editable every node of its chain is it or
            // holds it: each keeps its name only where the name holds none of
            // the element's text.
            inside
                || renamed.contains(&i)
                || props.texts_beside.held_by(&node.name)
                || holds_unknown
                || ((editable_at(i) || own_editable)
                    && own_text.is_none_or(|text| name_holds_text(&node.name, text)))
        })
        .collect();
    if let Some(root) = root {
        let root_editable = props.chain[root].editable
            || props.chain[root].holds_editable
            || (root + 1 == count && own_editable);
        // The title is the application's own display and the window's
        // identity: kept wherever the window is not itself editable, also
        // where another field's value stands in it.
        withheld[root] = root_editable;
        // Above the root, an application's own window (a dialog's owner)
        // keeps its title on the same terms; any other node (the desktop's
        // pane) is never named.
        for (i, node) in props.chain[..root].iter().enumerate() {
            withheld[i] = !node.application_window || node.editable || node.holds_editable;
        }
    }
    withheld
}

/// The fewest characters two texts share in a row for a name to count as
/// holding an entered text it does not hold whole: a provider that cuts a
/// computed name keeps only the start of the text.
const SHARED_RUN_HOLDS_TEXT: usize = 8;

/// The fewest characters of the text's start a name must end in to count as
/// a name the provider cut short of the text (fewer where the text is
/// shorter), and the fewest a name must have to count as holding a text it is
/// part of.
const CUT_NAME_HOLDS_TEXT: usize = 4;

/// A text as a provider may have made a name of it: every run of white space
/// (a line break, a no-break space among them) one space, no zero-width
/// character, no space at either end, and lower case.
fn as_a_name_may_hold_it(text: &str) -> Vec<char> {
    let mut out: Vec<char> = Vec::new();
    let mut space = false;
    for c in text.chars() {
        if matches!(
            c,
            '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{2060}' | '\u{feff}'
        ) {
            continue;
        }
        if c.is_whitespace() {
            space = true;
            continue;
        }
        if space && !out.is_empty() {
            out.push(' ');
        }
        space = false;
        out.extend(c.to_lowercase());
    }
    out
}

/// Whether `name` may hold the entered `text`, both read as a provider may
/// have made the name ([`as_a_name_may_hold_it`]): the name holds the text
/// whole, the text holds the name (a document named by its first line, a
/// name of at least [`CUT_NAME_HOLDS_TEXT`] characters), the name ends in the
/// text's start (a name cut short), or the two share a run of
/// [`SHARED_RUN_HOLDS_TEXT`] characters. An empty text is held by no name.
fn name_holds_text(name: &str, text: &str) -> bool {
    let text = as_a_name_may_hold_it(text);
    let name = as_a_name_may_hold_it(name);
    if text.is_empty() || name.is_empty() {
        return false;
    }
    let holds = |whole: &[char], part: &[char]| {
        part.len() <= whole.len() && whole.windows(part.len()).any(|w| w == part)
    };
    if holds(&name, &text) {
        return true;
    }
    if name.len() >= CUT_NAME_HOLDS_TEXT && holds(&text, &name) {
        return true;
    }
    let shortest_cut = CUT_NAME_HOLDS_TEXT.min(text.len());
    if (shortest_cut..=text.len().min(name.len())).any(|k| name.ends_with(&text[..k])) {
        return true;
    }
    if text.len() < SHARED_RUN_HOLDS_TEXT || name.len() < SHARED_RUN_HOLDS_TEXT {
        return false;
    }
    text.windows(SHARED_RUN_HOLDS_TEXT)
        .any(|run| holds(&name, run))
}

/// The text of the element's own region, where it is known: the value of an
/// editable element that is not a password field, where the value is what
/// was entered (a text field's, read-only or not, or a value a person can
/// enter). A read-only value of an element editable only by its text range
/// (an address, say) is not its text.
fn own_text(props: &NativeElementProperties) -> Option<&str> {
    let own_editable = own_editable(props) || props.chain.last().is_some_and(|node| node.editable);
    props
        .value
        .as_deref()
        .filter(|_| own_editable && !props.is_password)
        .filter(|_| props.is_text_field || !props.value_read_only)
}

/// Whether the element itself is editable by what was read of it: a password
/// field, a text field, or a value not reported read-only.
fn own_editable(props: &NativeElementProperties) -> bool {
    props.is_password || props.is_text_field || (props.value.is_some() && !props.value_read_only)
}

/// Whether the element's own name is withheld. An element with no chain read
/// answers for itself alone: an editable one keeps a name that holds none of
/// its known text.
fn own_name_withheld(props: &NativeElementProperties) -> bool {
    withheld_nodes(props).last().copied().unwrap_or_else(|| {
        own_editable(props)
            && props
                .value
                .as_deref()
                .filter(|_| !props.is_password)
                .is_none_or(|text| name_holds_text(&props.name, text))
    })
}

/// One node's segment of a path: `"Tag:Name"`, or `"Tag"` alone when the name
/// is empty or withheld.
fn segment(node: &ChainNode, withheld: bool) -> String {
    if withheld || node.name.is_empty() {
        node.tag.clone()
    } else {
        format!("{}:{}", node.tag, node.name)
    }
}

/// The chain's segments, each node named or not as `withheld` says.
fn segments(chain: &[ChainNode], withheld: &[bool]) -> Vec<String> {
    chain
        .iter()
        .zip(withheld)
        .map(|(node, &without_name)| segment(node, without_name))
        .collect()
}

/// The chain's nodes as the path with no name but the top-level window's
/// title: every node treated as holding the element.
fn name_free_nodes(props: &NativeElementProperties) -> Vec<bool> {
    let count = props.chain.len();
    let mut withheld = vec![true; count];
    if let Some(root) = props.window_root_offset.filter(|&root| root + 1 < count) {
        withheld[root] = props.chain[root].editable || props.chain[root].holds_editable;
    }
    withheld
}

/// The path's value from the window root on, where the root was identified.
fn path_from_root(segments: &[String], window_root_offset: Option<usize>) -> Option<String> {
    let offset = window_root_offset.filter(|&offset| offset < segments.len())?;
    Some(segments[offset..].join(" > "))
}

/// Convert raw native properties into a platform-agnostic [`ElementDescription`].
///
/// Rules:
/// - `tag` is taken directly from `props.tag` (the platform supplies it).
/// - `id` is `automation_id` when non-empty, otherwise `None`.
/// - `name` is the accessible `name` when non-empty and not withheld
///   ([`withheld_nodes`]), otherwise `None`.
/// - `role` is `localized_control_type` when non-empty, otherwise `None`.
/// - `element_type` is `Some("password")` when `is_password` is true.
/// - `text` is `None` for password fields and for an element whose name is
///   withheld; otherwise a read-only `value` (or `name` as fallback)
///   truncated to 100 characters, or `None` if both are empty.
/// - `value` (internal, never written) is the value whole, empty
///   for a field that holds nothing; `None` for a password field and for an
///   element that has no value.
/// - `selector` is built from the chain's segments joined with `" > "`.
pub fn map_element(props: &NativeElementProperties) -> ElementDescription {
    let tag = props.tag.clone();
    let withheld = withheld_nodes(props);
    let own_name_withheld = own_name_withheld(props);

    let id = non_empty(&props.automation_id);
    let name = non_empty(&props.name).filter(|_| !own_name_withheld);
    let role = non_empty(&props.localized_control_type);

    let element_type = if props.is_password {
        Some("password".to_string())
    } else {
        None
    };

    let (text, text_original_length) = if props.is_password || own_name_withheld {
        // Never expose password text, and no text where the name is withheld.
        (None, None)
    } else {
        // A read-only value, else the name: a value a person can enter is
        // never the element's text (session format, element `text`).
        let held = props
            .value
            .as_deref()
            .filter(|_| {
                props.value_read_only
                    && !own_editable(props)
                    && !props.chain.last().is_some_and(|node| node.editable)
            })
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

    let path = segments(&props.chain, &withheld);
    let name_free_path = segments(&props.chain, &name_free_nodes(props));
    let provider_path = segments(&props.chain, &vec![false; props.chain.len()]);

    ElementDescription {
        tag,
        id,
        name,
        role,
        element_type,
        text,
        text_truncated: text_original_length.is_some(),
        text_original_length,
        selector: path.join(" > "),
        position_in_set: (props.position_in_set >= 1).then_some(props.position_in_set),
        size_of_set: (props.size_of_set >= 1).then_some(props.size_of_set),
        level: (props.level >= 1).then_some(props.level),
        framework_id: non_empty(&props.framework_id),
        language: non_empty(&props.language),
        locators: build_locators(props),
        // Stamped by the worker at the describe site (docent#220) — the
        // mapping layer has no clock and no event timestamp.
        described_after_ms: None,
        raw_name: non_empty(&props.name).filter(|_| own_name_withheld),
        name_free: Some(NameFreePath {
            tree_path: path_from_root(&name_free_path, props.window_root_offset),
            selector: name_free_path.join(" > "),
        }),
        value,
        moved_from: Vec::new(),
        place_in_window: place_in_window(&name_free_path, props.window_root_offset),
        provider_selector: provider_path.join(" > "),
        // Set by the typing worker, which asks the platform (FieldIdentity).
        identity: Default::default(),
        unsettled: Default::default(),
        provided_by: Some(ProvidedBy {
            process_id: props.process_id,
            window: props.top_level_window,
        }),
    }
}

/// The element's place under its top-level window: the control types of the
/// path's nodes below the window's root (`path` is the path with no name),
/// joined by a character no path is split on. It holds no name, so it is the
/// same whatever the names on the path are and whether or not they are
/// written. The root and what is above it are left out, whatever kind of
/// element the root is. `None` where the root was not found.
fn place_in_window(path: &[String], window_root_offset: Option<usize>) -> Option<String> {
    let below_root = path.get(window_root_offset? + 1..)?;
    Some(below_root.join("\u{1f}"))
}

/// The description of an element whose window is searched only after it was
/// described (the click pre-capture, which the input hook waits on): mapped
/// with no name but the window's title, and carrying the properties it was
/// mapped from so that [`settled`] can map it again once the search is done.
pub fn map_element_unsettled(
    props: NativeElementProperties,
    window_handle: i64,
) -> ElementDescription {
    // Until its window is searched every node may hold a region.
    let mut element = map_element(&NativeElementProperties {
        held_regions: HeldRegions::every_node(&props.chain),
        ..props.clone()
    });
    element.unsettled = UnsettledNames::holding(props, window_handle);
    element
}

/// The description [`map_element_unsettled`] made, mapped again with what
/// the search of its window found; a description that carries no unsettled
/// names is returned as it is. `held_regions` is `HeldRegions::Unknown` where
/// the search did not complete: no node is then known to hold a region, and
/// names are withheld only as [`withheld_nodes`] says for what the chain
/// itself reports.
pub fn settled(mut element: ElementDescription, found: Settlement) -> ElementDescription {
    let Some((mut props, _window)) = element.unsettled.take() else {
        return element;
    };
    props.held_regions = found.held_regions;
    props.texts_beside = found.texts_beside;
    props.label.holds_editable = found.label_holds_editable;
    let mapped = map_element(&props);
    ElementDescription {
        // What the worker stamped on the description stays.
        described_after_ms: element.described_after_ms,
        identity: element.identity,
        ..mapped
    }
}

/// What the search of an element's window found, for [`settled`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Settlement {
    pub held_regions: HeldRegions,
    /// The other fields' texts the search read.
    pub texts_beside: TextsBeside,
    /// Whether the labelling element holds an editable region; `None` when
    /// that was not read.
    pub label_holds_editable: Option<bool>,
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
/// non-empty Name that is not withheld, and `labeled_by` on a label that is a
/// node of its own, neither editable nor holding an editable region. The
/// `tree_path` entry is emitted only when the window root was positively
/// identified, with the path taken FROM that root — never a fragment that
/// silently contradicts the schema wording.
pub fn build_locators(props: &NativeElementProperties) -> Vec<LocatorEntry> {
    let mut locators = Vec::new();
    let withheld = withheld_nodes(props);

    if !props.automation_id.is_empty() {
        locators.push(LocatorEntry::AutomationId {
            value: props.automation_id.clone(),
            stats: stats_of(props.measurements.automation_id),
        });
    }

    if name_is_written(props) {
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

    if !props.labeled_by.is_empty()
        && props.label.is_kept()
        && own_text(props).is_none_or(|text| !name_holds_text(&props.labeled_by, text))
        && !props.texts_beside.held_by(&props.labeled_by)
    {
        locators.push(LocatorEntry::LabeledBy {
            value: props.labeled_by.clone(),
        });
    }

    if let Some(value) =
        path_from_root(&segments(&props.chain, &withheld), props.window_root_offset)
    {
        locators.push(LocatorEntry::TreePath { value });
    }

    locators
}

/// Whether the element's own name is written: it has one, and it is not
/// withheld. The platform measures the `role_name` candidate only then.
pub fn name_is_written(props: &NativeElementProperties) -> bool {
    !props.name.is_empty() && !own_name_withheld(props)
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

    /// The debug form of an element's properties shows whether it holds a
    /// value, never the value: a password field's value is read into them.
    #[test]
    fn the_debug_form_of_an_elements_properties_shows_no_value() {
        let properties = NativeElementProperties {
            tag: "Edit".to_string(),
            is_password: true,
            value: Some("hunter2-secret".to_string()),
            ..Default::default()
        };
        let shown = format!("{properties:?}");
        assert!(!shown.contains("hunter2"), "the value is shown: {shown}");
        assert!(shown.contains("value: Some(<withheld>)"), "{shown}");
        assert!(shown.contains("is_password: true"), "{shown}");
        let empty = NativeElementProperties::default();
        assert!(format!("{empty:?}").contains("value: None"));
    }
    use super::*;

    /// The desktop's own window is never searched for editable regions; an
    /// application's top-level window is, and no window is where none was
    /// found.
    #[test]
    fn the_desktop_is_not_searched_for_editable_regions() {
        assert!(!searches_for_regions(0x10010, DESKTOP_WINDOW_CLASS));
        assert!(searches_for_regions(0x111b0722, "Notepad"));
        // The icons on the desktop are in Explorer's own top-level windows
        // (a list view under Progman or WorkerW), which are searched as any
        // application's window is.
        assert!(searches_for_regions(0x10070, "Progman"));
        assert!(searches_for_regions(0x2032a, "WorkerW"));
        assert!(!searches_for_regions(0, "Notepad"));
        // A class that could not be read keeps the window searched.
        assert!(searches_for_regions(0x111b0722, ""));
    }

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

    struct StandInNode<'a> {
        chain: &'a Chain,
        at: usize,
    }

    impl TreePathNode for StandInNode<'_> {
        fn chain_node(&self) -> ChainNode {
            ChainNode::named("Pane", &format!("n{}", self.at))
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
            (self.at + 1 < self.chain.nodes.len()).then(|| StandInNode {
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
            &StandInNode {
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
        assert_eq!(walked.path.first().map(|n| n.name.as_str()), Some("n20"));
        assert_eq!(walked.path.last().map(|n| n.name.as_str()), Some("n0"));
        assert_eq!(walked.window_root_offset, Some(0));
        assert_eq!(walked.root_handle, ROOT);
        assert_eq!(walked.language, "da");
        assert_eq!(parent_reads, 20, "no ancestor past the twentieth is read");
    }

    #[test]
    fn a_window_root_twenty_one_ancestors_up_is_not_found() {
        let (walked, parent_reads) = walk(30, 21);
        assert_eq!(walked.path.len(), 21);
        assert_eq!(walked.path.first().map(|n| n.name.as_str()), Some("n20"));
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
            value_read_only: true,
            chain: vec![
                ChainNode::named("Window", "Notepad"),
                ChainNode::named("Button", "Save"),
            ],
            held_regions: HeldRegions::none(),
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
            chain: vec![
                ChainNode::named("Window", "App"),
                ChainNode::named("Edit", "Search"),
            ],
            held_regions: HeldRegions::none(),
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
            held_regions: HeldRegions::none(),
            ..Default::default()
        });
        assert_eq!(el.value, Some(String::new()));
        assert_eq!(el.text, Some("Search".into()));
        assert_eq!(el.name, Some("Search".into()));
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
            held_regions: HeldRegions::none(),
            ..Default::default()
        });
        assert_eq!(named.text, Some("Search".into()));
        assert_eq!(named.value, Some("hello you".into()));
        let unnamed = map_element(&NativeElementProperties {
            tag: "Edit".into(),
            value: Some("hello you".into()),
            held_regions: HeldRegions::none(),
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
            held_regions: HeldRegions::none(),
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
            chain: vec![
                ChainNode::named("Window", "Login"),
                ChainNode::named("Edit", "Password"),
            ],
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
            chain: vec![],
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
            chain: vec![
                ChainNode::named("Window", "App"),
                ChainNode::named("Edit", ""),
            ],
            held_regions: HeldRegions::none(),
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
            chain: vec![
                ChainNode::named("Window", "Settings"),
                ChainNode::named("Group", "Region"),
                ChainNode::named("ComboBox", "Country"),
            ],
            held_regions: HeldRegions::none(),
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
            value_read_only: true,
            chain: vec![
                ChainNode::named("Window", "Browser"),
                ChainNode::named("Hyperlink", "Click here"),
            ],
            held_regions: HeldRegions::none(),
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
            value: None,
            chain: vec![
                ChainNode::named("Window", "Explorer"),
                ChainNode::named("Tree", "Folders"),
                ChainNode::named("TreeItem", "Documents"),
            ],
            held_regions: HeldRegions::none(),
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
            label: LabelFacts::apart(),
            held_regions: HeldRegions::none(),
            position_in_set: 2,
            size_of_set: 5,
            level: 1,
            chain: vec![
                ChainNode::named("Window", "App"),
                ChainNode::named("Pane", "Toolbar"),
                ChainNode::named("Button", "Save"),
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
            Some("Pane\u{1f}Button")
        );
        // Another title, and another kind of root, give the same place.
        props.chain[0] = ChainNode::named("Pane", "*App - changed");
        assert_eq!(
            map_element(&props).place_in_window.as_deref(),
            Some("Pane\u{1f}Button")
        );
        // A segment above the window is left out with it.
        props.chain.insert(0, ChainNode::named("Pane", "Desktop 1"));
        props.window_root_offset = Some(1);
        assert_eq!(
            map_element(&props).place_in_window.as_deref(),
            Some("Pane\u{1f}Button")
        );
        // The window itself is the empty place.
        props.chain.truncate(2);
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
        props.window_root_offset = Some(props.chain.len());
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
    fn a_password_element_keeps_the_locators_that_hold_no_name_and_has_no_text() {
        let mut props = full_props();
        props.is_password = true;
        props.value = Some("secret".to_string());
        let el = map_element(&props);
        assert_eq!(el.text, None);
        assert_eq!(el.name, None);
        assert_eq!(
            locator_strategies(&el),
            vec!["automation_id", "class_name", "labeled_by", "tree_path"]
        );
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

    // -- editable regions and the names beside them --------------------------

    /// The path to an element under the window "T": the root first.
    fn chain_props(chain: Vec<ChainNode>, held_regions: HeldRegions) -> NativeElementProperties {
        let own = chain.last().cloned().unwrap_or_default();
        NativeElementProperties {
            tag: own.tag,
            name: own.name,
            chain,
            held_regions,
            window_root_offset: Some(0),
            ..Default::default()
        }
    }

    /// The description as it is stored: the action stream's internal fields,
    /// which the storage chokepoint deletes, left out.
    fn stored_json(element: &ElementDescription) -> String {
        let mut json = serde_json::to_value(element).unwrap();
        let fields = json.as_object_mut().unwrap();
        fields.remove("_raw_name");
        fields.remove("_name_free");
        json.to_string()
    }

    fn locator_strategies(element: &ElementDescription) -> Vec<&'static str> {
        element
            .locators
            .iter()
            .map(|l| match l {
                LocatorEntry::AutomationId { .. } => "automation_id",
                LocatorEntry::RoleName { .. } => "role_name",
                LocatorEntry::ClassName { .. } => "class_name",
                LocatorEntry::LabeledBy { .. } => "labeled_by",
                LocatorEntry::TreePath { .. } => "tree_path",
            })
            .collect()
    }

    #[test]
    fn an_element_inside_a_named_node_is_written_with_no_name_on_its_path() {
        let props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("Pane", ""),
                ChainNode::named("Button", "Comment: QXJZ"),
                ChainNode::editable("Edit", "Comment"),
            ],
            HeldRegions::Unknown,
        );
        let el = map_element(&props);
        assert_eq!(el.selector, "Window:T > Pane > Button > Edit");
        assert_eq!(el.name, None);
        assert_eq!(el.text, None);
        assert_eq!(locator_strategies(&el), vec!["tree_path"]);
        assert!(!stored_json(&el).contains("QXJZ"), "{}", stored_json(&el));
        // The name it does not write is still there for the sensitivity
        // judgement, which reads the field's own name.
        assert_eq!(el.raw_name.as_deref(), Some("Comment"));
    }

    #[test]
    fn a_node_holding_an_editable_region_and_every_node_above_it_have_no_name() {
        // The button itself is the innermost node holding the region.
        let props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("Pane", "Page QXJZ"),
                ChainNode::named("Button", "Comment: QXJZ"),
            ],
            HeldRegions::Read {
                innermost_holder: Some(2),
                renamed: Vec::new(),
            },
        );
        let el = map_element(&props);
        assert_eq!(el.selector, "Window:T > Pane > Button");
        assert_eq!(el.name, None);
        assert_eq!(el.text, None);
        assert_eq!(locator_strategies(&el), vec!["tree_path"]);
        assert!(!stored_json(&el).contains("QXJZ"), "{}", stored_json(&el));
    }

    #[test]
    fn a_node_beside_an_editable_region_keeps_its_name() {
        // A button in a cell that also holds a text box: the cell holds the
        // region, the button does not.
        let props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("DataItem", "Item QXJZ Post"),
                ChainNode::named("Button", "Post"),
            ],
            HeldRegions::Read {
                innermost_holder: Some(1),
                renamed: Vec::new(),
            },
        );
        let el = map_element(&props);
        assert_eq!(el.selector, "Window:T > DataItem > Button:Post");
        assert_eq!(el.name.as_deref(), Some("Post"));
        assert_eq!(el.text.as_deref(), Some("Post"));
        assert_eq!(locator_strategies(&el), vec!["role_name", "tree_path"]);
        assert_eq!(el.raw_name, None);
        assert!(!stored_json(&el).contains("QXJZ"), "{}", stored_json(&el));
    }

    #[test]
    fn an_editable_element_named_by_what_it_holds_has_no_name() {
        // A grid cell whose name is its value.
        let mut props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("DataGrid", "Orders"),
                ChainNode::named("Edit", "QXJZ"),
            ],
            HeldRegions::none(),
        );
        props.value = Some("QXJZ".into());
        props.value_read_only = false;
        let el = map_element(&props);
        // The grid holds the cell, and its own name holds none of the value.
        assert_eq!(el.selector, "Window:T > DataGrid:Orders > Edit");
        assert_eq!(el.name, None);
        assert_eq!(el.text, None);
        assert_eq!(locator_strategies(&el), vec!["tree_path"]);
        assert!(!stored_json(&el).contains("QXJZ"), "{}", stored_json(&el));
        // The value itself stays where a `type` action reads it.
        assert_eq!(el.value.as_deref(), Some("QXJZ"));
    }

    #[test]
    fn the_top_level_windows_title_is_kept_and_a_node_above_it_is_not() {
        let mut props = chain_props(
            vec![
                ChainNode::named("Pane", "Desktop 1"),
                ChainNode::named("Window", "Notes"),
                ChainNode::editable("Edit", "Text editor"),
            ],
            HeldRegions::Unknown,
        );
        props.window_root_offset = Some(1);
        let el = map_element(&props);
        assert_eq!(el.selector, "Pane > Window:Notes > Edit");
        let tree_path = el.locators.iter().find_map(|l| match l {
            LocatorEntry::TreePath { value } => Some(value.as_str()),
            _ => None,
        });
        assert_eq!(tree_path, Some("Window:Notes > Edit"));
        // A window that is itself editable has no title to keep.
        props.chain[1].editable = true;
        assert_eq!(map_element(&props).selector, "Pane > Window > Edit");
        // With no window root found, no node is known to be the window.
        props.chain[1].editable = false;
        props.window_root_offset = None;
        assert_eq!(map_element(&props).selector, "Pane > Window > Edit");
    }

    #[test]
    fn a_node_above_the_top_level_window_is_written_without_its_name() {
        // A window that holds no field, searched: every name in it is written.
        let mut props = chain_props(
            vec![
                ChainNode::named("Pane", "Desktop 1"),
                ChainNode::named("Window", "Plain"),
                ChainNode::named("Button", "OK"),
            ],
            HeldRegions::none(),
        );
        props.window_root_offset = Some(1);
        let el = map_element(&props);
        assert_eq!(el.selector, "Pane > Window:Plain > Button:OK");
        assert_eq!(el.name.as_deref(), Some("OK"));
        assert_eq!(
            el.name_free.unwrap().selector,
            "Pane > Window:Plain > Button"
        );
        // The window itself, clicked.
        props.chain.truncate(2);
        props.tag = "Window".into();
        props.name = "Plain".into();
        let el = map_element(&props);
        assert_eq!(el.selector, "Pane > Window:Plain");
        assert_eq!(el.name.as_deref(), Some("Plain"));
        // With no window found, no node is known to be above one: the search
        // of a window is then never read, and no name is written.
        props.window_root_offset = None;
        props.held_regions = HeldRegions::Unknown;
        assert_eq!(map_element(&props).selector, "Pane > Window");
    }

    #[test]
    fn a_label_is_written_only_where_it_is_a_node_of_its_own() {
        let field = |label: LabelFacts| {
            let mut props = chain_props(
                vec![
                    ChainNode::named("Window", "T"),
                    ChainNode::named("Group", "Name QXJZ"),
                    ChainNode::editable("Edit", "Name"),
                ],
                HeldRegions::Unknown,
            );
            props.labeled_by = "Name QXJZ".into();
            props.label = label;
            map_element(&props)
        };
        // The label is the group around the field.
        let wrapped = field(LabelFacts {
            in_chain: true,
            editable: false,
            holds_editable: Some(true),
        });
        assert_eq!(locator_strategies(&wrapped), vec!["tree_path"]);
        assert!(!stored_json(&wrapped).contains("QXJZ"));
        // A label beside the field is kept.
        assert_eq!(
            locator_strategies(&field(LabelFacts::apart())),
            vec!["labeled_by", "tree_path"]
        );
        // One that is editable, holds an editable region, or was not
        // searched is not.
        for label in [
            LabelFacts {
                editable: true,
                ..LabelFacts::apart()
            },
            LabelFacts {
                holds_editable: Some(true),
                ..LabelFacts::apart()
            },
            LabelFacts {
                holds_editable: None,
                ..LabelFacts::apart()
            },
        ] {
            assert_eq!(locator_strategies(&field(label)), vec!["tree_path"]);
        }
    }

    fn unsettled_button() -> ElementDescription {
        let props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("Pane", "Toolbar"),
                ChainNode::named("Button", "Save"),
            ],
            HeldRegions::Unknown,
        );
        map_element_unsettled(props, 42)
    }

    #[test]
    fn a_description_made_before_its_window_was_searched_has_no_name_until_settled() {
        let before = unsettled_button();
        assert_eq!(before.selector, "Window:T > Pane > Button");
        assert_eq!(before.name, None);
        assert_eq!(before.unsettled.held().map(|(_, window)| *window), Some(42));

        let after = settled(
            ElementDescription {
                described_after_ms: Some(0),
                ..before
            },
            Settlement {
                held_regions: HeldRegions::none(),
                texts_beside: Default::default(),
                label_holds_editable: None,
            },
        );
        assert_eq!(after.selector, "Window:T > Pane:Toolbar > Button:Save");
        assert_eq!(after.name.as_deref(), Some("Save"));
        assert_eq!(after.described_after_ms, Some(0));
        assert!(after.unsettled.held().is_none());
    }

    #[test]
    fn a_name_that_changed_before_the_search_is_withheld() {
        let after = settled(
            unsettled_button(),
            Settlement {
                held_regions: HeldRegions::Read {
                    innermost_holder: None,
                    renamed: vec![1],
                },
                texts_beside: Default::default(),
                label_holds_editable: None,
            },
        );
        assert_eq!(after.selector, "Window:T > Pane > Button:Save");
    }

    #[test]
    fn a_search_that_did_not_complete_keeps_every_name_no_region_is_known_to_hold() {
        // The Save As dialog's Save button: its window is too large for the
        // search, and nothing shows that a node of its path holds what was
        // entered.
        let after = settled(unsettled_button(), Settlement::default());
        assert_eq!(after.selector, "Window:T > Pane:Toolbar > Button:Save");
        assert_eq!(after.name.as_deref(), Some("Save"));
        assert_eq!(after.text.as_deref(), Some("Save"));
        assert_eq!(locator_strategies(&after), vec!["role_name", "tree_path"]);
        assert!(after.unsettled.held().is_none());
    }

    #[test]
    fn a_chain_that_became_editable_by_the_search_has_no_name() {
        let mut live = vec![
            ChainNode::named("Window", "T"),
            ChainNode::named("Pane", "Toolbar"),
            ChainNode::named("Button", "Save"),
        ];
        for (i, node) in live.iter_mut().enumerate() {
            node.runtime_id = vec![i as i32 + 1];
        }
        let chain = live.clone();
        live[1].editable = true;
        let regions = settled_regions(&chain, false, &live, HeldRegions::none());
        let props = chain_props(chain, regions);
        assert_eq!(map_element(&props).selector, "Window:T > Pane > Button");
    }

    #[test]
    fn an_editable_element_keeps_its_own_name_that_holds_none_of_its_text() {
        // Notepad's editor, named "Text Editor", holding what was typed.
        let mut props = chain_props(
            vec![
                ChainNode::named("Pane", "Desktop 1"),
                ChainNode::named("Window", "Untitled - Notepad"),
                ChainNode::editable("Edit", "Text Editor"),
            ],
            HeldRegions::Unknown,
        );
        props.window_root_offset = Some(1);
        props.value = Some("hello QXJZ".into());
        props.value_read_only = false;
        let el = map_element(&props);
        assert_eq!(el.name.as_deref(), Some("Text Editor"));
        assert_eq!(
            el.selector,
            "Pane > Window:Untitled - Notepad > Edit:Text Editor"
        );
        // Its text is its name: a value a person can enter is never its text.
        assert_eq!(el.text.as_deref(), Some("Text Editor"));
        assert!(locator_strategies(&el).contains(&"role_name"));
        assert!(!stored_json(&el)
            .replace("\"value\":\"hello QXJZ\"", "")
            .contains("QXJZ"));
        // An empty editor, too.
        props.value = Some(String::new());
        assert_eq!(map_element(&props).name.as_deref(), Some("Text Editor"));
    }

    #[test]
    fn an_editable_element_whose_text_is_not_known_has_no_name() {
        let mut props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::editable("Edit", "Comment"),
            ],
            HeldRegions::Unknown,
        );
        props.is_text_field = true;
        assert_eq!(map_element(&props).name, None);
    }

    #[test]
    fn a_node_holding_the_element_keeps_a_name_that_holds_none_of_its_text() {
        let props = |wrapper: &str| {
            let mut props = chain_props(
                vec![
                    ChainNode::named("Window", "T"),
                    ChainNode::named("Button", wrapper),
                    ChainNode::editable("Edit", "Comment"),
                ],
                HeldRegions::Unknown,
            );
            props.value = Some("QXJZ note".into());
            props.value_read_only = false;
            props
        };
        let el = map_element(&props("Comment"));
        assert_eq!(el.selector, "Window:T > Button:Comment > Edit:Comment");
        let el = map_element(&props("Comment: QXJZ note"));
        assert_eq!(el.selector, "Window:T > Button > Edit:Comment");
        assert!(!stored_json(&el)
            .replace("\"value\":\"QXJZ note\"", "")
            .contains("QXJZ"));
    }

    /// The Save As dialog's File name field: an Edit inside a combo box whose
    /// value is the Edit's own text, with the window above the dialog's.
    fn file_name_field(combo_value: &str, typed: &str) -> NativeElementProperties {
        let mut combo = ChainNode::editable("ComboBox", "File name:");
        combo.region_text = RegionText(Some(combo_value.to_string()));
        let mut chain = vec![
            ChainNode::named("Pane", "Desktop 1"),
            ChainNode::named("Window", "Untitled - Notepad"),
            ChainNode::named("Window", "Save As"),
            ChainNode::named("Pane", ""),
            combo,
            ChainNode::editable("Edit", "File name:"),
        ];
        for (i, node) in chain.iter_mut().enumerate() {
            node.runtime_id = vec![i as i32 + 1];
        }
        let mut props = chain_props(chain, HeldRegions::none());
        props.window_root_offset = Some(2);
        props.is_text_field = true;
        props.value = Some(typed.to_string());
        props.value_read_only = false;
        mark_own_region(&mut props);
        props
    }

    #[test]
    fn a_combo_box_whose_value_is_the_field_s_own_text_is_the_field_s_own_region() {
        let typed = "C:\\Users\\QXJZ\\delete_me.txt";
        let el = map_element(&file_name_field(typed, typed));
        assert_eq!(
            el.selector,
            "Pane > Window > Window:Save As > Pane > ComboBox:File name: > Edit:File name:"
        );
        assert_eq!(el.name.as_deref(), Some("File name:"));
        assert!(!stored_json(&el)
            .replace(
                &format!("\"value\":{}", serde_json::to_string(typed).unwrap()),
                ""
            )
            .contains("QXJZ"));
    }

    #[test]
    fn an_empty_value_matches_no_region() {
        for empty in ["", " ", "\n", "\r\n", "\u{200b}"] {
            let props = file_name_field(empty, empty);
            assert!(props.chain.iter().all(|node| !node.own_region), "{empty:?}");
        }
    }

    #[test]
    fn a_combo_box_whose_value_is_not_the_field_s_text_is_another_region() {
        let el = map_element(&file_name_field("QXJZ other", "C:\\delete_me.txt"));
        assert_eq!(
            el.selector,
            "Pane > Window > Window:Save As > Pane > ComboBox > Edit"
        );
        assert_eq!(el.name, None);
    }

    #[test]
    fn the_search_counts_no_region_of_a_node_that_is_the_element_s_own_region() {
        let typed = "C:\\delete_me.txt";
        let props = file_name_field(typed, typed);
        // The search finds the combo box itself editable, and nothing else.
        let combo = props.chain[4].runtime_id.clone();
        let found = held_regions_found(
            &props.chain,
            props.window_root_offset,
            [combo.clone()],
            |id: &Vec<i32>| id.clone(),
            |_| None,
            |_, _| false,
        );
        assert_eq!(found, HeldRegions::none());
        let texts = texts_beside_from(
            &props.chain,
            [NodeBeside::new(combo, "ComboBox", Some(typed))],
        );
        assert!(texts.0.is_empty());
        // Another region's value still counts.
        let other = file_name_field("QXJZ other", typed);
        let texts = texts_beside_from(
            &other.chain,
            [NodeBeside::new(
                other.chain[4].runtime_id.clone(),
                "ComboBox",
                Some("QXJZ other"),
            )],
        );
        assert_eq!(texts.0.len(), 1);
    }

    #[test]
    fn a_window_title_is_kept_where_another_field_s_value_stands_in_it() {
        let mut props = chain_props(
            vec![
                ChainNode::named("Pane", "Desktop 1"),
                ChainNode::named("Window", "QXJZ notes.txt - Notepad"),
                ChainNode::editable("Edit", "Text Editor"),
            ],
            HeldRegions::none(),
        );
        props.window_root_offset = Some(1);
        props.value = Some("hello".into());
        props.value_read_only = false;
        assert_eq!(
            map_element(&props).selector,
            "Pane > Window:QXJZ notes.txt - Notepad > Edit:Text Editor"
        );
        props.texts_beside = TextsBeside(vec!["QXJZ notes.txt".into()]);
        assert_eq!(
            map_element(&props).selector,
            "Pane > Window:QXJZ notes.txt - Notepad > Edit:Text Editor"
        );
    }

    fn kept_path() -> Vec<ChainNode> {
        let mut chain = vec![
            ChainNode::named("Window", "Save As"),
            ChainNode::editable("Edit", "File name:"),
        ];
        for (i, node) in chain.iter_mut().enumerate() {
            node.runtime_id = vec![i as i32 + 1];
        }
        chain
    }

    #[test]
    fn a_search_kept_in_a_window_with_value_changes_lasts_until_a_change_drops_it() {
        let (window, field) = (100, 101);
        let chain = kept_path();
        let now = Instant::now();
        let mut changes = WindowChanges::default();
        let mut memo = RegionMemo::default();
        let mark = changes.mark(window, field);
        memo.keep_marked(
            &chain,
            0,
            now,
            HeldRegions::none(),
            TextsBeside::default(),
            Some(mark),
        );
        // The field's own value changes (typing) keep it, and show that the
        // window's fields report value changes: kept past 1 s, up to 10 s.
        changes.value_changed(window, field);
        let later = now + Duration::from_secs(5);
        assert!(memo
            .found_marked(&chain, 0, later, changes.current(window))
            .is_some());
        assert!(memo
            .found_marked(
                &chain,
                0,
                now + REGION_MEMO_LONGEST,
                changes.current(window)
            )
            .is_none());
        // Another field's value change drops it.
        changes.value_changed(window, 102);
        assert!(memo
            .found_marked(&chain, 0, later, changes.current(window))
            .is_none());
    }

    #[test]
    fn a_search_kept_in_a_window_with_no_value_change_seen_lasts_1_s() {
        let (window, field) = (100, 101);
        let chain = kept_path();
        let now = Instant::now();
        let mut changes = WindowChanges::default();
        let mut memo = RegionMemo::default();
        let mark = changes.mark(window, field);
        memo.keep_marked(
            &chain,
            0,
            now,
            HeldRegions::none(),
            TextsBeside::default(),
            Some(mark),
        );
        let current = changes.current(window);
        assert!(memo
            .found_marked(&chain, 0, now + REGION_MEMO_TIME / 2, current)
            .is_some());
        assert!(memo
            .found_marked(&chain, 0, now + REGION_MEMO_TIME, current)
            .is_none());
    }

    #[test]
    fn a_focus_change_or_a_new_element_in_the_window_drops_a_kept_search() {
        let (window, field) = (100, 101);
        let chain = kept_path();
        let now = Instant::now();
        for change in [0, 1] {
            let mut changes = WindowChanges::default();
            let mut memo = RegionMemo::default();
            let mark = changes.mark(window, field);
            memo.keep_marked(
                &chain,
                0,
                now,
                HeldRegions::none(),
                TextsBeside::default(),
                Some(mark),
            );
            changes.value_changed(window, field);
            // A change in another window drops nothing.
            changes.changed(200);
            assert!(memo
                .found_marked(&chain, 0, now, changes.current(window))
                .is_some());
            if change == 0 {
                changes.changed(window);
            } else {
                changes.value_changed(window, 0);
            }
            assert!(memo
                .found_marked(&chain, 0, now, changes.current(window))
                .is_none());
        }
    }

    #[test]
    fn a_field_with_no_window_of_its_own_drops_the_search_at_its_own_value_change() {
        let window = 100;
        let chain = kept_path();
        let now = Instant::now();
        let mut changes = WindowChanges::default();
        let mut memo = RegionMemo::default();
        let mark = changes.mark(window, 0);
        memo.keep_marked(
            &chain,
            0,
            now,
            HeldRegions::none(),
            TextsBeside::default(),
            Some(mark),
        );
        changes.value_changed(window, 0);
        assert!(memo
            .found_marked(&chain, 0, now, changes.current(window))
            .is_none());
    }

    #[test]
    fn a_window_record_cleared_past_its_cap_drops_every_kept_search() {
        let chain = kept_path();
        let now = Instant::now();
        let mut changes = WindowChanges::default();
        let mut memo = RegionMemo::default();
        let mark = changes.mark(1, 0);
        memo.keep_marked(
            &chain,
            0,
            now,
            HeldRegions::none(),
            TextsBeside::default(),
            Some(mark),
        );
        for window in 2..=(MAX_TRACKED_WINDOWS as i64 + 1) {
            changes.changed(window);
        }
        assert!(memo
            .found_marked(&chain, 0, now, changes.current(1))
            .is_none());
        // A window tracked afresh is not mistaken for the one kept.
        let _ = changes.mark(1, 0);
        assert!(memo
            .found_marked(&chain, 0, now, changes.current(1))
            .is_none());
    }

    #[test]
    fn the_caret_and_the_cursor_are_no_change_in_their_window() {
        assert!(!object_changes_window(CARET_OBJECT));
        assert!(!object_changes_window(CURSOR_OBJECT));
        // OBJID_WINDOW, OBJID_CLIENT, a provider's own child id.
        for other in [0, -4, -25, 12] {
            assert!(object_changes_window(other));
        }
    }

    #[test]
    fn a_chain_node_s_debug_form_shows_no_region_text() {
        let mut node = ChainNode::editable("ComboBox", "File name:");
        node.region_text = RegionText(Some("QXJZ secret".into()));
        assert!(!format!("{node:?}").contains("QXJZ"));
    }

    #[test]
    fn a_name_cut_short_by_its_provider_still_holds_the_text() {
        let long = "QXJZ ".repeat(80);
        let mut props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("Button", &format!("Comment: {}", &long[..120])),
                ChainNode::editable("Edit", "Comment"),
            ],
            HeldRegions::Unknown,
        );
        props.value = Some(long.clone());
        props.value_read_only = false;
        assert_eq!(
            map_element(&props).selector,
            "Window:T > Button > Edit:Comment"
        );
    }

    /// A wrapper named by the provider around an editable field holding
    /// `value`: the selector written.
    fn wrapper_selector(wrapper: &str, value: &str) -> String {
        let mut props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("Button", wrapper),
                ChainNode::editable("Edit", "Comment"),
            ],
            HeldRegions::none(),
        );
        props.value = Some(value.into());
        props.value_read_only = false;
        map_element(&props).selector
    }

    #[test]
    fn a_name_holds_the_text_whatever_the_provider_made_of_its_spaces_and_case() {
        let withheld = "Window:T > Button > Edit:Comment";
        assert_eq!(
            wrapper_selector("Comment: Thanks! Bo", "Thanks!\nBo"),
            withheld
        );
        assert_eq!(
            wrapper_selector("Comment: pin 4471 9", "pin  4471\n9"),
            withheld
        );
        assert_eq!(wrapper_selector("Comment: ab cd", "ab\u{a0}cd"), withheld);
        assert_eq!(wrapper_selector("Comment: QXJZ", "qxjz"), withheld);
        assert_eq!(
            wrapper_selector("Comment: ab cd ef", "ab\ncd\nef"),
            withheld
        );
    }

    #[test]
    fn a_name_that_is_part_of_the_text_holds_it() {
        // A document named by its first line.
        assert_eq!(
            wrapper_selector("Hi Bo", "Hi Bo\nthanks for the call"),
            "Window:T > Button > Edit:Comment"
        );
    }

    #[test]
    fn a_name_that_ends_in_the_start_of_the_text_holds_it() {
        // A provider that cut the computed name after a few characters.
        assert_eq!(
            wrapper_selector("Comment: meet a", "meet at dock 7 at 9pm"),
            "Window:T > Button > Edit:Comment"
        );
        assert_eq!(
            wrapper_selector("Comment: hell", "hello"),
            "Window:T > Button > Edit:Comment"
        );
        // A name sharing no start of the text keeps it.
        assert_eq!(
            wrapper_selector("Comment", "meet at dock 7 at 9pm"),
            "Window:T > Button:Comment > Edit:Comment"
        );
    }

    #[test]
    fn a_text_field_reported_read_only_never_has_its_value_as_its_text() {
        let props = NativeElementProperties {
            tag: "Edit".into(),
            name: "Notes".into(),
            is_text_field: true,
            value: Some("my QXJZ note".into()),
            value_read_only: true,
            chain: vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("Edit", "Notes"),
            ],
            held_regions: HeldRegions::none(),
            window_root_offset: Some(0),
            ..Default::default()
        };
        let el = map_element(&props);
        assert_ne!(el.text.as_deref(), Some("my QXJZ note"));
        assert!(
            !stored_json(&el)
                .replace("\"value\":\"my QXJZ note\"", "")
                .contains("QXJZ"),
            "{}",
            stored_json(&el)
        );
    }

    #[test]
    fn a_read_only_value_is_not_the_text_of_an_element_editable_by_its_text_range() {
        // A group whose text range is editable, its value a read-only
        // address, its name computed from what was typed inside it.
        let mut props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::editable("Group", "Comment: QXJZ"),
            ],
            HeldRegions::none(),
        );
        props.value = Some("https://app.example/doc".into());
        props.value_read_only = true;
        let el = map_element(&props);
        assert_eq!(el.selector, "Window:T > Group");
        assert_eq!(el.name, None);
    }

    #[test]
    fn a_label_whose_name_holds_the_elements_text_is_not_written() {
        let mut props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::editable("Edit", "Comment"),
            ],
            HeldRegions::none(),
        );
        props.value = Some("QXJZ note".into());
        props.value_read_only = false;
        props.label = LabelFacts::apart();
        props.labeled_by = "Preview: QXJZ note".into();
        assert!(!locator_strategies(&map_element(&props)).contains(&"labeled_by"));
        props.labeled_by = "Comment".into();
        assert!(locator_strategies(&map_element(&props)).contains(&"labeled_by"));
    }

    #[test]
    fn editability_reads_a_password_field_as_editable() {
        assert_eq!(editability(true, false, None, None), Editability::Editable);
        assert_eq!(
            editability(true, false, Some(Some(true)), Some(TextReadOnly::ReadOnly)),
            Editability::Editable
        );
    }

    #[test]
    fn editability_reads_a_value_by_its_read_only_answer() {
        assert_eq!(
            editability(false, false, None, None),
            Editability::NotEditable
        );
        assert_eq!(
            editability(false, false, Some(Some(true)), None),
            Editability::NotEditable
        );
        assert_eq!(
            editability(false, false, Some(Some(false)), None),
            Editability::Editable
        );
        // No answer reads as a value a person can enter.
        assert_eq!(
            editability(false, false, Some(None), None),
            Editability::Editable
        );
    }

    #[test]
    fn editability_reads_a_text_range_by_its_read_only_answer() {
        let of_text = |answer| editability(false, false, None, Some(answer));
        assert_eq!(of_text(TextReadOnly::ReadOnly), Editability::NotEditable);
        assert_eq!(of_text(TextReadOnly::Editable), Editability::Editable);
        // Part of the range can be edited: the node holds an editable region.
        assert_eq!(of_text(TextReadOnly::Mixed), Editability::HoldsRegion);
        assert_eq!(of_text(TextReadOnly::NotSupported), Editability::Editable);
        // A read-only value beside a range editable in part: it holds one.
        assert_eq!(
            editability(false, false, Some(Some(true)), Some(TextReadOnly::Mixed)),
            Editability::HoldsRegion
        );
        // A value a person can enter decides, whatever the range answers.
        assert_eq!(
            editability(
                false,
                false,
                Some(Some(false)),
                Some(TextReadOnly::ReadOnly)
            ),
            Editability::Editable
        );
    }

    #[test]
    fn a_node_reporting_part_of_itself_editable_holds_a_region_and_what_is_below_it_does_not_sit_in_one(
    ) {
        // A document that holds a text field somewhere: the document and what
        // is above it have no name; a button in it keeps its own.
        let chain = vec![
            ChainNode::named("Window", "T"),
            ChainNode::named("Pane", "Tab QXJZ"),
            ChainNode::named("Document", "Page QXJZ").with_editability(Editability::HoldsRegion),
            ChainNode::named("Button", "Post"),
        ];
        let el = map_element(&chain_props(chain.clone(), HeldRegions::none()));
        assert_eq!(el.selector, "Window:T > Pane > Document > Button:Post");
        assert_eq!(el.name.as_deref(), Some("Post"));
        assert!(!stored_json(&el).contains("QXJZ"), "{}", stored_json(&el));
        // With the window not searched, what the document reports is all
        // that is known: the button keeps its name.
        let unsearched = map_element(&chain_props(chain, HeldRegions::Unknown));
        assert_eq!(
            unsearched.selector,
            "Window:T > Pane > Document > Button:Post"
        );
        // The document itself, described: no name.
        let document = map_element(&chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("Document", "Page QXJZ")
                    .with_editability(Editability::HoldsRegion),
            ],
            HeldRegions::none(),
        ));
        assert_eq!(document.selector, "Window:T > Document");
        assert_eq!(document.name, None);
        assert_eq!(document.text, None);
    }

    #[test]
    fn editability_reads_a_text_field_as_editable_whatever_it_reports_of_read_only() {
        // A field a person typed into and the program then switched off still
        // holds what was entered.
        assert_eq!(
            editability(false, true, Some(Some(true)), None),
            Editability::Editable
        );
        assert_eq!(
            editability(false, true, Some(Some(true)), Some(TextReadOnly::ReadOnly)),
            Editability::Editable
        );
        assert_eq!(
            editability(false, true, None, Some(TextReadOnly::ReadOnly)),
            Editability::Editable
        );
        assert_eq!(editability(false, true, None, None), Editability::Editable);
        // Only a text field: a read-only value elsewhere stays not editable.
        assert_eq!(
            editability(false, false, Some(Some(true)), Some(TextReadOnly::ReadOnly)),
            Editability::NotEditable
        );
    }

    #[test]
    fn a_text_field_reported_read_only_has_no_name_and_no_text() {
        let props = NativeElementProperties {
            tag: "Edit".into(),
            name: "SSN QXJZ".into(),
            is_text_field: true,
            value: Some("QXJZ".into()),
            value_read_only: true,
            chain: vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("Edit", "SSN QXJZ"),
            ],
            held_regions: HeldRegions::none(),
            window_root_offset: Some(0),
            ..Default::default()
        };
        let el = map_element(&props);
        assert_eq!(el.name, None);
        assert_eq!(el.text, None);
        assert_eq!(el.selector, "Window:T > Edit");
        assert!(!stored_json(&el).contains("QXJZ"), "{}", stored_json(&el));
    }

    // -- the search of a window, over a tree given by hand ---------------------

    /// A window's nodes by identity: each names the node above it; `0` is no
    /// node (the read of the node above failed).
    struct Tree(Vec<(i32, i32)>);

    impl Tree {
        fn id_of(&self) -> impl Fn(&i32) -> Vec<i32> + '_ {
            // The node 99 reports no identity.
            |node| if *node == 99 { Vec::new() } else { vec![*node] }
        }
        fn parent_of(&self) -> impl Fn(&i32) -> Option<i32> + '_ {
            |node| {
                self.0
                    .iter()
                    .find(|(child, _)| child == node)
                    .map(|(_, parent)| *parent)
                    .filter(|parent| *parent != 0)
            }
        }
        fn search(&self, chain: &[ChainNode], root: Option<usize>, hits: &[i32]) -> HeldRegions {
            held_regions_found(
                chain,
                root,
                hits.iter().copied(),
                self.id_of(),
                self.parent_of(),
                |_, _| false,
            )
        }
    }

    fn node_with_id(tag: &str, name: &str, id: i32) -> ChainNode {
        ChainNode {
            runtime_id: if id == 0 { Vec::new() } else { vec![id] },
            ..ChainNode::named(tag, name)
        }
    }

    /// Window(1) > Pane(2) > Button(3), the chain of a click on the button.
    fn clicked_button_chain() -> Vec<ChainNode> {
        vec![
            node_with_id("Window", "T", 1),
            node_with_id("Pane", "Card QXJZ", 2),
            node_with_id("Button", "Comment: QXJZ", 3),
        ]
    }

    fn holder(index: usize) -> HeldRegions {
        HeldRegions::Read {
            innermost_holder: Some(index),
            renamed: Vec::new(),
        }
    }

    /// The Save As dialog's Save button: the desktop, Notepad's window (the
    /// dialog's owner, a top-level window of its own), the dialog (the window
    /// root) and the button.
    fn owned_dialog_props(held_regions: HeldRegions) -> NativeElementProperties {
        let owner = ChainNode {
            application_window: true,
            ..node_with_id("Window", "Untitled - Notepad", 2)
        };
        let dialog = ChainNode {
            application_window: true,
            ..node_with_id("Window", "Save As", 3)
        };
        NativeElementProperties {
            window_root_offset: Some(2),
            ..chain_props(
                vec![
                    node_with_id("Pane", "Desktop 1", 1),
                    owner,
                    dialog,
                    node_with_id("Button", "Save", 4),
                ],
                held_regions,
            )
        }
    }

    #[test]
    fn an_owner_window_above_the_window_root_keeps_its_title_and_the_desktop_none() {
        for regions in [
            HeldRegions::none(),
            holder(2),
            HeldRegions::Unfinished {
                element_holds: Some(false),
                renamed: Vec::new(),
            },
        ] {
            let el = map_element(&owned_dialog_props(regions.clone()));
            assert_eq!(
                el.selector, "Pane > Window:Untitled - Notepad > Window:Save As > Button:Save",
                "{regions:?}"
            );
        }
    }

    #[test]
    fn an_owner_window_that_reports_itself_editable_or_holding_a_region_has_no_title() {
        let mut props = owned_dialog_props(HeldRegions::none());
        props.chain[1] = props.chain[1]
            .clone()
            .with_editability(Editability::HoldsRegion);
        assert_eq!(
            map_element(&props).selector,
            "Pane > Window > Window:Save As > Button:Save"
        );
        // Editable as a whole, everything below it sits inside it.
        props.chain[1] = props.chain[1]
            .clone()
            .with_editability(Editability::Editable);
        assert_eq!(
            map_element(&props).selector,
            "Pane > Window > Window:Save As > Button"
        );
    }

    #[test]
    fn a_search_that_did_not_finish_keeps_the_elements_own_name_where_its_own_subtree_holds_no_field(
    ) {
        // The walks did not finish (a menu closing under them); a search of
        // the clicked item's own subtree finished and found no editable node.
        let chain = clicked_button_chain();
        let el = map_element(&chain_props(
            chain.clone(),
            HeldRegions::Unfinished {
                element_holds: Some(false),
                renamed: Vec::new(),
            },
        ));
        // The ancestors stay as if they held a region.
        assert_eq!(el.selector, "Window:T > Pane > Button:Comment: QXJZ");
        assert_eq!(el.name.as_deref(), Some("Comment: QXJZ"));
    }

    #[test]
    fn a_search_that_did_not_finish_withholds_the_elements_name_where_its_subtree_holds_a_field_or_is_unknown(
    ) {
        for element_holds in [Some(true), None] {
            let el = map_element(&chain_props(
                clicked_button_chain(),
                HeldRegions::Unfinished {
                    element_holds,
                    renamed: Vec::new(),
                },
            ));
            assert_eq!(el.selector, "Window:T > Pane > Button", "{element_holds:?}");
            assert_eq!(el.name, None);
        }
    }

    #[test]
    fn a_search_that_did_not_finish_withholds_an_own_name_another_fields_value_stands_in() {
        // The button is named after what was typed in the card's field (10).
        let chain = clicked_button_chain();
        let mut props = chain_props(
            chain.clone(),
            HeldRegions::Unfinished {
                element_holds: Some(false),
                renamed: Vec::new(),
            },
        );
        props.texts_beside =
            texts_beside_from(&chain, [NodeBeside::new(vec![10], "Edit", Some("QXJZ"))]);
        let el = map_element(&props);
        assert_eq!(el.selector, "Window:T > Pane > Button");
        // And a renamed element stays withheld.
        let renamed = map_element(&chain_props(
            chain,
            HeldRegions::Unfinished {
                element_holds: Some(false),
                renamed: vec![2],
            },
        ));
        assert_eq!(renamed.selector, "Window:T > Pane > Button");
    }

    #[test]
    fn a_walk_whose_read_of_the_node_above_failed_once_is_tried_again() {
        // The read above the group (11) fails the first time only.
        let tree = Tree(vec![(10, 11), (11, 3), (3, 2), (2, 1)]);
        let chain = clicked_button_chain();
        let failed = std::cell::Cell::new(false);
        let found = held_regions_found(
            &chain,
            Some(0),
            [10],
            tree.id_of(),
            |node| {
                if *node == 11 && !failed.get() {
                    failed.set(true);
                    return None;
                }
                tree.parent_of()(node)
            },
            |_, _| false,
        );
        assert_eq!(found, holder(2));
        // A read that fails twice leaves the search unfinished.
        let cut = Tree(vec![(10, 11), (11, 0), (3, 2), (2, 1)]);
        assert_eq!(
            cut.search(&chain, Some(0), &[10]),
            HeldRegions::unfinished(&chain)
        );
    }

    #[test]
    fn a_click_settled_by_a_search_that_did_not_finish_keeps_its_ancestors_withheld() {
        let chain = clicked_button_chain();
        // Nothing changed since the click: still unfinished, the ancestors
        // held, the element's own subtree not yet asked.
        assert_eq!(
            settled_regions(&chain, false, &chain, HeldRegions::unfinished(&chain)),
            HeldRegions::unfinished(&chain)
        );
        // The pane renamed since: listed.
        let mut renamed = chain.clone();
        renamed[1].name = "Card".to_string();
        assert_eq!(
            settled_regions(&chain, false, &renamed, HeldRegions::unfinished(&chain)),
            HeldRegions::Unfinished {
                element_holds: None,
                renamed: vec![1],
            }
        );
    }

    #[test]
    fn a_path_node_the_point_no_longer_shows_is_found_where_it_is_now() {
        // Start: Window(1) > Pane(2) > List "All"(3) > Group "#"(4). The click
        // on "#" shows the letter grid at the point; the list is still there.
        let chain = vec![
            node_with_id("Window", "Start", 1),
            node_with_id("Pane", "", 2),
            node_with_id("List", "All", 3),
            node_with_id("Group", "#", 4),
        ];
        // The tree now: 1 > 2 > {9, 3 > {5, 4}}; nodes are their ids.
        let children = |node: &i32| -> Vec<i32> {
            match node {
                1 => vec![2],
                2 => vec![9, 3],
                3 => vec![5, 4],
                _ => vec![],
            }
        };
        let id_of = |node: &i32| vec![*node];
        assert_eq!(
            found_down_the_path(1, &chain, Some(0), children, id_of, 8),
            vec![(1, 2), (2, 3), (3, 4)]
        );
        // A node no longer there ends the way down: those below it are not
        // found either.
        let without_list = |node: &i32| -> Vec<i32> {
            match node {
                1 => vec![2],
                2 => vec![9],
                _ => vec![],
            }
        };
        assert_eq!(
            found_down_the_path(1, &chain, Some(0), without_list, id_of, 8),
            vec![(1, 2)]
        );
        // So does a node with no identity, and a node past the cap of
        // siblings looked at.
        let mut nameless = chain.clone();
        nameless[2].runtime_id = Vec::new();
        assert_eq!(
            found_down_the_path(1, &nameless, Some(0), children, id_of, 8),
            vec![(1, 2)]
        );
        assert_eq!(
            found_down_the_path(1, &chain, Some(0), children, id_of, 1),
            vec![(1, 2)]
        );
        // A root that is not the path's window root, or no root on the path,
        // finds nothing.
        assert_eq!(
            found_down_the_path(7, &chain, Some(0), children, id_of, 8),
            vec![]
        );
        assert_eq!(
            found_down_the_path(1, &chain, None, children, id_of, 8),
            vec![]
        );
        // Found again off the point, the list keeps its name at the write.
        let found: Vec<ChainNode> = found_down_the_path(1, &chain, Some(0), children, id_of, 8)
            .into_iter()
            .map(|(index, _)| chain[index].clone())
            .collect();
        let point = [chain[0].clone(), node_with_id("Group", "A", 9)];
        let live: Vec<ChainNode> = point.iter().cloned().chain(found).collect();
        assert_eq!(
            settled_regions(&chain, false, &live, HeldRegions::none()),
            HeldRegions::none()
        );
    }

    #[test]
    fn a_click_s_path_is_looked_up_off_the_point_only_where_that_can_tell_its_names() {
        let chain = vec![
            node_with_id("Window", "Start", 1),
            node_with_id("Pane", "", 2),
            node_with_id("List", "All", 3),
            node_with_id("Group", "#", 4),
        ];
        let point = vec![chain[0].clone(), node_with_id("Group", "A", 9)];
        let asked = std::cell::Cell::new(0);
        let found = |nodes: Vec<ChainNode>| {
            asked.set(asked.get() + 1);
            nodes
        };
        // Off the point: looked up, the nodes found added after the point's.
        let live = live_with_path_found(&point, &chain, Some(0), false, || {
            found(chain[1..].to_vec())
        });
        assert_eq!(asked.get(), 1);
        assert_eq!(live.len(), 5);
        assert_eq!(
            settled_regions(&chain, false, &live, HeldRegions::none()),
            HeldRegions::none()
        );
        // Found renamed or editable where it is now: withheld as before.
        let mut renamed = chain[1..].to_vec();
        renamed[1].name = "All QXJZ".into();
        let live = live_with_path_found(&point, &chain, Some(0), false, || found(renamed.clone()));
        assert_eq!(
            settled_regions(&chain, false, &live, HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![2],
            }
        );
        let mut editable = chain[1..].to_vec();
        editable[1].editable = true;
        let live = live_with_path_found(&point, &chain, Some(0), false, || found(editable.clone()));
        assert_eq!(
            settled_regions(&chain, false, &live, HeldRegions::none()),
            HeldRegions::every_node(&chain)
        );
        // Not looked up where the point shows the whole path, where it shows
        // another window, or where the point could not be read at all.
        asked.set(0);
        let _ = live_with_path_found(&chain, &chain, Some(0), false, || found(Vec::new()));
        let _ = live_with_path_found(&point, &chain, Some(0), true, || found(Vec::new()));
        let _ = live_with_path_found(&[], &chain, Some(0), false, || found(Vec::new()));
        assert_eq!(asked.get(), 0);
    }

    #[test]
    fn a_clicked_element_renamed_by_its_own_click_keeps_the_name_read_at_the_click() {
        // A Start menu folder that the click expands: "Collapsed" becomes
        // "Expanded".
        let chain = vec![
            node_with_id("Window", "Start", 1),
            node_with_id("List", "", 2),
            node_with_id("ListItem", "Accessories folder, Collapsed", 3),
        ];
        let mut live = chain.clone();
        live[2].name = "Accessories folder, Expanded".into();
        assert_eq!(
            settled_regions(&chain, false, &live, HeldRegions::none()),
            HeldRegions::none()
        );
        assert_eq!(
            settled_regions(&chain, false, &live, HeldRegions::unfinished(&chain)),
            HeldRegions::unfinished(&chain)
        );
        let el = map_element(&NativeElementProperties {
            held_regions: settled_regions(&chain, false, &live, HeldRegions::none()),
            ..chain_props(chain.clone(), HeldRegions::Unknown)
        });
        assert_eq!(el.name.as_deref(), Some("Accessories folder, Collapsed"));
        // Not where it reported itself editable at the click.
        let mut editable = chain.clone();
        editable[2].editable = true;
        let mut live_editable = live.clone();
        live_editable[2].editable = true;
        assert_eq!(
            settled_regions(&editable, false, &live_editable, HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![2],
            }
        );
        // Gone where the rest of the path is found again: its name is kept.
        let gone = chain[..2].to_vec();
        assert_eq!(
            settled_regions(&chain, false, &gone, HeldRegions::none()),
            HeldRegions::none()
        );
        // Not where the path could not be read again at all, nor where the
        // element has no identity to be found again by: neither is known to
        // be gone.
        assert_eq!(
            settled_regions(&chain, false, &[], HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![0, 1, 2],
            }
        );
        let mut nameless_id = chain.clone();
        nameless_id[2].runtime_id = Vec::new();
        assert_eq!(
            settled_regions(&nameless_id, false, &live, HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![2],
            }
        );
        // Nor where another field's value stands in the name.
        let el = map_element(&NativeElementProperties {
            held_regions: settled_regions(&chain, false, &live, HeldRegions::none()),
            texts_beside: TextsBeside(vec!["Accessories".into()]),
            ..chain_props(chain, HeldRegions::Unknown)
        });
        assert_eq!(el.name, None);
    }

    #[test]
    fn a_node_above_the_clicked_element_gone_after_the_click_keeps_the_name_read_at_the_click() {
        // Start's "#" header: the click swaps the list it was read in for
        // another list of the same name.
        let chain = vec![
            node_with_id("Window", "Start", 1),
            node_with_id("SemanticZoom", "All", 2),
            node_with_id("List", "All", 3),
            node_with_id("Group", "#", 4),
        ];
        let live = vec![
            chain[0].clone(),
            chain[1].clone(),
            node_with_id("List", "All", 5),
        ];
        let settled = settled_regions(&chain, false, &live, HeldRegions::none());
        assert_eq!(settled, HeldRegions::none());
        let el = map_element(&NativeElementProperties {
            held_regions: settled,
            ..chain_props(chain.clone(), HeldRegions::Unknown)
        });
        assert_eq!(
            el.selector,
            "Window:Start > SemanticZoom:All > List:All > Group:#"
        );
        // Not where the search finds an editable element at or below the
        // nearest node of the path still there.
        let holder = HeldRegions::Read {
            innermost_holder: Some(1),
            renamed: Vec::new(),
        };
        assert_eq!(
            settled_regions(&chain, false, &live, holder),
            HeldRegions::Read {
                innermost_holder: Some(1),
                renamed: vec![2],
            }
        );
        // Nor where it reported part of itself editable at the click.
        let mut reported = chain.clone();
        reported[2].holds_editable = true;
        assert_eq!(
            settled_regions(&reported, false, &live, HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![2],
            }
        );
        // Nor where it was found again with another name.
        let mut renamed_live = chain[..3].to_vec();
        renamed_live[2].name = "Most used".into();
        assert_eq!(
            settled_regions(&chain, false, &renamed_live, HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![2],
            }
        );
        // Nor where another field's value stands in the name.
        let el = map_element(&NativeElementProperties {
            held_regions: settled_regions(&chain, false, &live, HeldRegions::none()),
            texts_beside: TextsBeside(vec!["All".into()]),
            ..chain_props(chain, HeldRegions::Unknown)
        });
        assert_eq!(el.selector, "Window:Start > SemanticZoom > List > Group:#");
    }

    #[test]
    fn the_start_list_swapped_by_a_click_on_its_header_keeps_its_name() {
        // The chain and the point as a PC run read them at a click on "#".
        let chain = vec![
            node_with_id("Pane", "Desktop 1", 1),
            node_with_id("Window", "Start", 2),
            node_with_id("Window", "", 3),
            node_with_id("SemanticZoom", "All", 4),
            node_with_id("List", "All", 5),
            node_with_id("Group", "#", 6),
        ];
        let live = vec![
            chain[0].clone(),
            chain[1].clone(),
            chain[2].clone(),
            chain[3].clone(),
            node_with_id("List", "All", 7),
        ];
        let searched = HeldRegions::Read {
            innermost_holder: Some(1),
            renamed: Vec::new(),
        };
        let settled = settled_regions(&chain, false, &live, searched.clone());
        assert_eq!(settled, searched);
        let el = map_element(&NativeElementProperties {
            held_regions: settled,
            window_root_offset: Some(1),
            ..chain_props(chain, HeldRegions::Unknown)
        });
        assert_eq!(
            el.selector,
            "Pane > Window:Start > Window > SemanticZoom:All > List:All > Group:#"
        );
    }

    #[test]
    fn a_node_gone_after_the_click_with_a_field_below_it_read_at_the_click_has_no_name() {
        // A form group the click removes, read at the click with a field in
        // it on the path: a text field, or a password field, which reports
        // editable too.
        let chain = vec![
            node_with_id("Window", "Sign in", 1),
            node_with_id("Group", "Account", 2),
            node_with_id("Edit", "Password", 3),
        ];
        let live = vec![chain[0].clone()];
        let mut read = chain.clone();
        read[2].editable = true;
        assert_eq!(
            settled_regions(&read, false, &live, HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![1, 2],
            }
        );
        // The search made at the write that found a field under the node
        // still there above it withholds the name too.
        let mut button = chain.clone();
        button[2] = node_with_id("Button", "Next", 3);
        assert_eq!(
            settled_regions(
                &button,
                false,
                &live,
                HeldRegions::Read {
                    innermost_holder: Some(0),
                    renamed: Vec::new(),
                }
            ),
            HeldRegions::Read {
                innermost_holder: Some(0),
                renamed: vec![1],
            }
        );
    }

    #[test]
    fn a_node_gone_after_the_click_that_a_field_read_before_it_was_under_has_no_name() {
        // A row named by what its input holds: the person types in the
        // input, then clicks the row's Save button, and the row is drawn
        // anew with another identity.
        let input_chain = vec![
            node_with_id("Window", "Orders", 1),
            node_with_id("DataItem", "Row 7 shipped", 2),
            node_with_id("Edit", "Status", 3),
        ];
        let mut input = chain_props(input_chain.clone(), HeldRegions::none());
        input.is_text_field = true;
        let mut fields = FieldAncestors::default();
        fields.record(10, nodes_above_a_field(&input));
        let click_chain = vec![
            input_chain[0].clone(),
            input_chain[1].clone(),
            node_with_id("Button", "Save", 4),
        ];
        let live = vec![click_chain[0].clone(), node_with_id("DataItem", "Row 7", 5)];
        assert_eq!(
            settled_regions_knowing(&click_chain, false, &live, HeldRegions::none(), &|node| {
                fields.holds(10, &node.runtime_id)
            }),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![1],
            }
        );
        // Another window's record says nothing of it.
        assert_eq!(
            settled_regions_knowing(&click_chain, false, &live, HeldRegions::none(), &|node| {
                fields.holds(11, &node.runtime_id)
            }),
            HeldRegions::none()
        );
        // A search before the click whose holder is a node of the path
        // counts that node and those above it.
        let searched = chain_props(
            click_chain.clone(),
            HeldRegions::Read {
                innermost_holder: Some(1),
                renamed: Vec::new(),
            },
        );
        assert_eq!(nodes_above_a_field(&searched), vec![vec![1], vec![2]]);
        // A walk that met the path at the row passes under the window too.
        assert_eq!(
            path_above_walked(&click_chain, &[vec![9], vec![2]]),
            vec![vec![1], vec![2]]
        );
        assert!(path_above_walked(&click_chain, &[vec![9]]).is_empty());
        // A search whose walks did not finish shows no node to be above a
        // field: it records nothing of the path but what is editable.
        let unfinished = chain_props(click_chain.clone(), HeldRegions::unfinished(&click_chain));
        assert!(nodes_above_a_field(&unfinished).is_empty());
        // Where it reached an editable element, the path above that element
        // is recorded: here the described element itself.
        let mut reached = unfinished.clone();
        reached.is_text_field = true;
        assert_eq!(nodes_above_a_field(&reached).len(), click_chain.len());
        // A record past its cap counts every node.
        let mut full = FieldAncestors::default();
        for id in 0..=FIELD_ANCESTORS_KEPT as i32 {
            full.record(12, vec![vec![100 + id]]);
        }
        assert!(full.holds(12, &[7]));
        assert!(!full.holds(13, &[7]));
        // The window recorded last is kept: new windows drop the one
        // recorded least recently.
        let mut windows = FieldAncestors::default();
        windows.record(1, vec![vec![1]]);
        for window in 2..=FIELD_ANCESTOR_WINDOWS_KEPT as i64 {
            windows.record(window, vec![vec![1]]);
        }
        windows.record(1, vec![vec![1]]);
        windows.record(100, vec![vec![1]]);
        assert!(windows.holds(1, &[1]));
        assert!(!windows.holds(2, &[1]));
    }

    #[test]
    fn a_click_settled_by_a_search_that_did_not_finish_counts_the_elements_own_report_at_the_write()
    {
        let chain = clicked_button_chain();
        let last = chain.len() - 1;
        // The clicked element reports part of its text editable when the
        // click is written: it holds a region, whatever its subtree search
        // found.
        let mut live = chain.clone();
        live[last].holds_editable = true;
        let searched = HeldRegions::Unfinished {
            element_holds: Some(false),
            renamed: Vec::new(),
        };
        assert_eq!(
            settled_regions(&chain, false, &live, searched),
            HeldRegions::Unfinished {
                element_holds: Some(true),
                renamed: Vec::new(),
            }
        );
    }

    /// The Save As dialog's File name field: the window root (1), a pane (2),
    /// the combo box (3) and its edit field (4).
    fn file_name_chain() -> Vec<ChainNode> {
        vec![
            node_with_id("Window", "Save As", 1),
            node_with_id("Pane", "", 2),
            node_with_id("ComboBox", "File name:", 3),
            node_with_id("Edit", "File name:", 4),
        ]
    }

    #[test]
    fn the_holder_follows_without_walks_where_the_element_and_its_parent_were_searched() {
        let chain = file_name_chain();
        // The field holds no editable node; the combo box holds one beside it.
        assert_eq!(
            holder_without_walks(&chain, Some(0), true, Some(false), Some(true)),
            Some(holder(2))
        );
        // The field holds one: it is the innermost holder.
        assert_eq!(
            holder_without_walks(&chain, Some(0), true, Some(true), None),
            Some(holder(3))
        );
        // Nothing beside the element in the window: no node holds one.
        assert_eq!(
            holder_without_walks(&chain, Some(0), false, None, None),
            Some(HeldRegions::none())
        );
        // A button straight under the window root: the root holds what the
        // search found.
        let button = vec![
            node_with_id("Window", "Save As", 1),
            node_with_id("Button", "Save", 5),
        ];
        assert_eq!(
            holder_without_walks(&button, Some(0), true, Some(false), None),
            Some(holder(0))
        );
    }

    #[test]
    fn the_walks_are_needed_where_a_search_of_the_element_or_its_parent_did_not_settle_it() {
        let chain = file_name_chain();
        for (element_holds, beside_parent) in [
            (None, Some(true)),
            (Some(false), None),
            (Some(false), Some(false)),
        ] {
            assert_eq!(
                holder_without_walks(&chain, Some(0), true, element_holds, beside_parent),
                None,
                "{element_holds:?} {beside_parent:?}"
            );
        }
        // No window root, or a node from the root down with no identity.
        assert_eq!(
            holder_without_walks(&chain, None, true, Some(true), None),
            None
        );
        let mut unnamed = chain.clone();
        unnamed[1].runtime_id = Vec::new();
        assert_eq!(
            holder_without_walks(&unnamed, Some(0), true, Some(false), Some(true)),
            None
        );
    }

    #[test]
    fn the_holder_found_without_walks_is_the_one_the_walks_find() {
        // The combo box (3) holds a list (10) beside the field (4); another
        // field (12) sits in the pane (2).
        let tree = Tree(vec![(10, 3), (12, 2), (4, 3), (3, 2), (2, 1)]);
        let chain = file_name_chain();
        assert_eq!(
            tree.search(&chain, Some(0), &[12, 10, 4]),
            holder_without_walks(&chain, Some(0), true, Some(false), Some(true)).unwrap()
        );
    }

    #[test]
    fn a_description_of_a_path_already_searched_waits_and_takes_what_that_search_found() {
        let chain = file_name_chain();
        let now = Instant::now();
        let mut searches = SearchHandOff::default();
        let SearchTurn::Search { token: Some(first) } = searches.turn(&chain, 0, now) else {
            panic!("the first description does not search, registered");
        };
        assert!(searches.running(first));
        let SearchTurn::Wait { token } = searches.turn(&chain, 0, now) else {
            panic!("a second description searches beside the first");
        };
        assert_eq!(token, first);
        assert_eq!(searches.handed(token), None);
        searches.finish(Some(first), holder(2), TextsBeside(vec!["x".into()]));
        assert!(!searches.running(first));
        assert_eq!(
            searches.handed(token),
            Some((holder(2), TextsBeside(vec!["x".into()])))
        );
        // A description that comes after it finished searches anew.
        assert!(matches!(
            searches.turn(&chain, 0, now),
            SearchTurn::Search { token: Some(_) }
        ));
    }

    #[test]
    fn a_search_is_handed_only_to_a_description_within_its_time_of_its_start() {
        let chain = file_name_chain();
        let now = Instant::now();
        let mut searches = SearchHandOff::default();
        let SearchTurn::Search { token: Some(first) } = searches.turn(&chain, 0, now) else {
            panic!("no search");
        };
        assert_eq!(
            searches.turn(&chain, 0, now + REGION_MEMO_TIME / 2),
            SearchTurn::Wait { token: first }
        );
        // Past its time, a description searches itself, registered: what the
        // running search finds would miss more than that time before it.
        let SearchTurn::Search {
            token: Some(second),
        } = searches.turn(&chain, 0, now + REGION_MEMO_TIME)
        else {
            panic!("a description waits on a search older than its time");
        };
        assert_ne!(second, first);
        // One that comes now waits on the newer search.
        assert_eq!(
            searches.turn(&chain, 0, now + REGION_MEMO_TIME),
            SearchTurn::Wait { token: second }
        );
    }

    #[test]
    fn a_search_ends_only_its_own_registration_and_is_handed_only_to_its_own_waiters() {
        let chain = file_name_chain();
        let now = Instant::now();
        let mut searches = SearchHandOff::default();
        let SearchTurn::Search { token: Some(first) } = searches.turn(&chain, 0, now) else {
            panic!("no search");
        };
        // A description whose wait ran out searches itself, registered.
        let Some(second) = searches.start(&chain, 0, now) else {
            panic!("a search after a wait is not registered");
        };
        searches.finish(Some(first), holder(1), TextsBeside::default());
        assert!(searches.running(second));
        assert_eq!(searches.handed(second), None);
        assert_eq!(
            searches.turn(&chain, 0, now),
            SearchTurn::Wait { token: second }
        );
        searches.finish(Some(second), holder(2), TextsBeside::default());
        assert_eq!(
            searches.handed(second),
            Some((holder(2), TextsBeside::default()))
        );
        assert_eq!(
            searches.handed(first),
            Some((holder(1), TextsBeside::default()))
        );
    }

    #[test]
    fn a_description_that_may_not_wait_long_keeps_its_early_read_where_the_search_still_runs() {
        // What the search waited on found is taken, bounded or not.
        assert_eq!(after_wait(true, false, true), AfterWait::Take);
        assert_eq!(after_wait(true, false, false), AfterWait::Take);
        // Still running past the wait: a description bounded for the keys
        // is made of the element's own reads; any other searches beside it.
        assert_eq!(after_wait(false, true, true), AfterWait::KeepEarly);
        assert_eq!(after_wait(false, true, false), AfterWait::SearchBeside);
        // Ended with nothing handed over: the description asks again.
        assert_eq!(after_wait(false, false, true), AfterWait::AskAgain);
        assert_eq!(after_wait(false, false, false), AfterWait::AskAgain);
    }

    #[test]
    fn a_description_that_may_not_wait_long_searches_only_a_window_whose_last_search_was_short() {
        let bound = Duration::from_millis(150);
        let mut costs = SearchCosts::default();
        // A window never searched is not searched by it: Save As opens, its
        // first search would take a second, and the Escape pressed meanwhile
        // would be taken after the dialog has closed. The search is handed
        // on, and the description is made of the element's own reads.
        assert!(!costs.may_search_within(1, bound));
        // A short last search allows another; a long one does not.
        costs.record(1, Duration::from_millis(80));
        assert!(costs.may_search_within(1, bound));
        costs.record(2, Duration::from_millis(600));
        assert!(!costs.may_search_within(2, bound));
        assert!(costs.may_search_within(1, bound));
        // Only a window whose cost is not known is searched by another
        // thread: one known to be slow is left to the descriptions that may
        // wait.
        assert!(costs.known(2) && !costs.known(4));
        // The last search of a window counts, not an earlier one.
        costs.record(2, Duration::from_millis(120));
        assert!(costs.may_search_within(2, bound));
        // Only the most recent windows are kept; the oldest is forgotten,
        // and is then a window never searched.
        costs.record(3, Duration::from_millis(80));
        assert!(costs.may_search_within(3, bound));
        for window in 10..10 + SEARCH_COSTS_KEPT as i64 {
            costs.record(window, Duration::from_millis(10));
        }
        assert!(!costs.may_search_within(3, bound));
    }

    #[test]
    fn a_search_is_handed_only_for_its_own_path_and_view_and_only_once_complete() {
        let chain = file_name_chain();
        let mut other = file_name_chain();
        other[3].runtime_id = vec![40];
        let now = Instant::now();
        let mut searches = SearchHandOff::default();
        let SearchTurn::Search { token: Some(first) } = searches.turn(&chain, 0, now) else {
            panic!("no search");
        };
        // Another path, or another view, searches beside it.
        let SearchTurn::Search {
            token: Some(of_other),
        } = searches.turn(&other, 0, now)
        else {
            panic!("another path waits");
        };
        let SearchTurn::Search {
            token: Some(in_raw),
        } = searches.turn(&chain, 1, now)
        else {
            panic!("another view waits");
        };
        let SearchTurn::Wait { token } = searches.turn(&chain, 0, now) else {
            panic!("no wait");
        };
        searches.finish(Some(of_other), holder(1), TextsBeside::default());
        assert_eq!(searches.handed(token), None);
        // A search that did not complete hands nothing over.
        searches.finish(Some(first), HeldRegions::Unknown, TextsBeside::default());
        assert_eq!(searches.handed(token), None);
        assert!(!searches.running(first));
        // One abandoned frees its path.
        searches.abandon(Some(in_raw));
        assert!(!searches.running(in_raw));
        assert!(matches!(
            searches.turn(&chain, 1, now),
            SearchTurn::Search { token: Some(_) }
        ));
        // A path without identities is never registered.
        let mut unnamed = file_name_chain();
        unnamed[2].runtime_id = Vec::new();
        assert_eq!(
            searches.turn(&unnamed, 0, now),
            SearchTurn::Search { token: None }
        );
        assert_eq!(searches.start(&unnamed, 0, now), None);
    }

    #[test]
    fn the_search_marks_the_innermost_node_of_the_chain_an_editable_node_is_under() {
        // An edit field (10) in a group (11) in the button; another (12)
        // straight under the pane.
        let tree = Tree(vec![(10, 11), (11, 3), (3, 2), (12, 2), (2, 1)]);
        let chain = clicked_button_chain();
        assert_eq!(tree.search(&chain, Some(0), &[12]), holder(1));
        assert_eq!(tree.search(&chain, Some(0), &[12, 10]), holder(2));
        assert_eq!(tree.search(&chain, Some(0), &[10, 12]), holder(2));
        assert_eq!(tree.search(&chain, Some(0), &[]), HeldRegions::none());
    }

    #[test]
    fn a_search_is_taken_again_for_the_same_path_within_its_time() {
        let chain = clicked_button_chain();
        let now = Instant::now();
        let mut memo = RegionMemo::default();
        assert_eq!(memo.found(&chain, 0, now), None);
        memo.keep(&chain, 0, now, holder(1));
        assert_eq!(
            memo.found(&chain, 0, now + REGION_MEMO_TIME / 2),
            Some(holder(1))
        );
        // Not past its time, not in another view, not for another path.
        assert_eq!(memo.found(&chain, 0, now + REGION_MEMO_TIME), None);
        assert_eq!(memo.found(&chain, 1, now), None);
        let mut other = chain.clone();
        other[2].runtime_id = vec![4];
        assert_eq!(memo.found(&other, 0, now), None);
    }

    #[test]
    fn a_path_with_a_node_of_no_identity_is_never_taken_again() {
        let mut chain = clicked_button_chain();
        chain[1].runtime_id = Vec::new();
        let now = Instant::now();
        let mut memo = RegionMemo::default();
        memo.keep(&chain, 0, now, holder(1));
        assert_eq!(memo.found(&chain, 0, now), None);
    }

    #[test]
    fn a_search_that_did_not_complete_is_not_taken_again() {
        let chain = clicked_button_chain();
        let now = Instant::now();
        let mut memo = RegionMemo::default();
        memo.keep(&chain, 0, now, HeldRegions::Unknown);
        assert_eq!(memo.found(&chain, 0, now), None);
    }

    /// A field labelled by text that holds another field: "Repeat every
    /// [3] days", where 3 was typed into the other field.
    fn label_holding_another_field() -> NativeElementProperties {
        let mut props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("Group", "Repeat every 3 days"),
                ChainNode::editable("Edit", "Repeat every 3 days"),
            ],
            HeldRegions::none(),
        );
        props.value = Some(String::new());
        props.value_read_only = false;
        props.label = LabelFacts::apart();
        props.labeled_by = "Repeat every 3 days".into();
        props
    }

    #[test]
    fn a_name_that_holds_another_fields_text_is_withheld() {
        let mut props = label_holding_another_field();
        // Without the other field's text, the names stand.
        let el = map_element(&props);
        assert_eq!(el.name.as_deref(), Some("Repeat every 3 days"));
        props.texts_beside = TextsBeside(vec!["3".into()]);
        let el = map_element(&props);
        assert_eq!(el.name, None);
        assert_eq!(el.selector, "Window:T > Group > Edit");
        assert!(!locator_strategies(&el).contains(&"labeled_by"));
        assert!(!locator_strategies(&el).contains(&"role_name"));
        assert!(
            !stored_json(&el).contains("every 3"),
            "{}",
            stored_json(&el)
        );
    }

    #[test]
    fn a_name_that_holds_none_of_the_other_fields_texts_is_kept() {
        let mut props = label_holding_another_field();
        props.texts_beside = TextsBeside(vec!["42".into(), String::new()]);
        let el = map_element(&props);
        assert_eq!(el.name.as_deref(), Some("Repeat every 3 days"));
        assert_eq!(names_lost_to_texts_beside(&props), 0);
        props.texts_beside = TextsBeside(vec!["3".into()]);
        // The group, the element and its label.
        assert_eq!(names_lost_to_texts_beside(&props), 3);
    }

    /// A link's value is the address it points to, entered by no one: it is
    /// no other field's text, and a name that holds it keeps its name.
    #[test]
    fn a_link_s_address_is_no_other_field_s_text() {
        let mut props = chain_props(
            vec![
                ChainNode::named("Pane", "Desktop 1"),
                ChainNode::named("Window", "Docs - App"),
                ChainNode::named("Group", "Navigation"),
                ChainNode::named("Hyperlink", "docs.example.com/guide"),
            ],
            HeldRegions::none(),
        );
        props.window_root_offset = Some(1);
        props.tag = "Hyperlink".into();
        props.name = "docs.example.com/guide".into();
        props.chain.last_mut().unwrap().runtime_id = vec![9];
        props.texts_beside = texts_beside_from(
            &props.chain,
            [NodeBeside::new(
                vec![7],
                "Hyperlink",
                Some("https://docs.example.com/api"),
            )],
        );
        let el = map_element(&props);
        assert_eq!(el.name.as_deref(), Some("docs.example.com/guide"));
        assert_eq!(names_lost_to_texts_beside(&props), 0);
    }

    #[test]
    fn the_other_fields_texts_leave_out_the_element_password_fields_and_empty_values() {
        let chain = clicked_button_chain();
        let long = "x".repeat(MAX_TEXT_BESIDE + 10);
        let texts = texts_beside_from(
            &chain,
            vec![
                NodeBeside::new(vec![3], "Edit", Some("own")),
                NodeBeside {
                    is_password: true,
                    ..NodeBeside::new(vec![10], "Edit", Some("secret"))
                },
                NodeBeside::new(vec![11], "Edit", Some("")),
                NodeBeside::new(vec![12], "Edit", None),
                NodeBeside::new(vec![13], "Edit", Some("3")),
                NodeBeside::new(vec![14], "Edit", Some(&long)),
            ],
        );
        assert_eq!(texts.0.len(), 2);
        assert_eq!(texts.0[0], "3");
        assert_eq!(texts.0[1].chars().count(), MAX_TEXT_BESIDE);
    }

    #[test]
    fn the_other_fields_texts_are_not_shown_by_the_debug_form() {
        let mut props = label_holding_another_field();
        props.texts_beside = TextsBeside(vec!["QXJZ typed".into()]);
        let shown = format!("{props:?}");
        assert!(!shown.contains("QXJZ"), "{shown}");
    }

    #[test]
    fn a_search_taken_again_brings_the_other_fields_texts() {
        let chain = clicked_button_chain();
        let now = Instant::now();
        let mut memo = RegionMemo::default();
        memo.keep_with(&chain, 0, now, holder(1), TextsBeside(vec!["3".into()]));
        assert_eq!(
            memo.found_with(&chain, 0, now),
            Some((holder(1), TextsBeside(vec!["3".into()])))
        );
    }

    #[test]
    fn the_search_leaves_out_the_element_itself() {
        // The clicked button is itself editable (3): its own region is told by
        // its own text, so the search counts only the regions beside it.
        let tree = Tree(vec![(3, 2), (12, 2), (2, 1)]);
        let chain = clicked_button_chain();
        assert_eq!(tree.search(&chain, Some(0), &[3]), HeldRegions::none());
        assert_eq!(tree.search(&chain, Some(0), &[3, 12]), holder(1));
        // A field inside the element is not the element.
        let tree = Tree(vec![(10, 3), (3, 2), (2, 1)]);
        assert_eq!(tree.search(&chain, Some(0), &[3, 10]), holder(2));
    }

    #[test]
    fn an_editable_node_that_is_a_node_of_the_chain_is_marked_itself() {
        let tree = Tree(vec![(3, 2), (2, 1)]);
        assert_eq!(
            tree.search(&clicked_button_chain(), Some(0), &[2]),
            holder(1)
        );
    }

    #[test]
    fn a_walk_that_meets_an_earlier_walk_ends_there() {
        // Two fields (10, 12) under one group (11) beside the button: the
        // second walk stops at the group the first passed, whose own way up
        // is then never read again.
        let reads = std::cell::RefCell::new(Vec::new());
        let tree = Tree(vec![(10, 11), (12, 11), (11, 2), (3, 2), (2, 1)]);
        let found = held_regions_found(
            &clicked_button_chain(),
            Some(0),
            [10, 12],
            tree.id_of(),
            |node| {
                reads.borrow_mut().push(*node);
                tree.parent_of()(node)
            },
            |_, _| false,
        );
        assert_eq!(found, holder(1));
        assert_eq!(*reads.borrow(), vec![10, 11, 12]);
    }

    #[test]
    fn a_search_past_its_end_reads_no_further_node_and_is_unfinished() {
        // A field (10) four nodes below the pane: the search's end comes
        // after two reads of a node above, and no third is made.
        let reads = std::cell::RefCell::new(Vec::new());
        let tree = Tree(vec![(10, 11), (11, 12), (12, 13), (13, 2), (2, 1)]);
        let chain = clicked_button_chain();
        let found = held_regions_found_until(
            &chain,
            Some(0),
            [10],
            tree.id_of(),
            |node| {
                reads.borrow_mut().push(*node);
                tree.parent_of()(node)
            },
            |_, _| false,
            || reads.borrow().len() >= 2,
        );
        assert_eq!(found, HeldRegions::unfinished(&chain));
        assert_eq!(*reads.borrow(), vec![10, 11]);
    }

    #[test]
    fn a_search_whose_end_never_comes_reads_as_one_with_no_end() {
        let tree = Tree(vec![(10, 11), (11, 12), (12, 13), (13, 2), (2, 1)]);
        let chain = clicked_button_chain();
        let found = held_regions_found_until(
            &chain,
            Some(0),
            [10],
            tree.id_of(),
            tree.parent_of(),
            |_, _| false,
            || false,
        );
        assert_eq!(found, tree.search(&chain, Some(0), &[10]));
        assert_eq!(found, holder(1));
    }

    #[test]
    fn a_search_over_a_chain_with_a_node_of_no_identity_takes_every_node_to_hold_what_it_found() {
        // The button reports no identity: a walk from the field inside it
        // passes it unrecognised and would mark only the pane above.
        let tree = Tree(vec![(10, 99), (99, 2), (2, 1)]);
        let mut chain = clicked_button_chain();
        chain[2].runtime_id = Vec::new();
        assert_eq!(
            tree.search(&chain, Some(0), &[10]),
            HeldRegions::unfinished(&chain)
        );
        // Where nothing editable was found, no node holds one.
        assert_eq!(tree.search(&chain, Some(0), &[]), HeldRegions::none());
        let el = map_element(&NativeElementProperties {
            held_regions: tree.search(&chain, Some(0), &[10]),
            ..chain_props(chain, HeldRegions::Unknown)
        });
        assert_eq!(el.selector, "Window:T > Pane > Button");
        assert!(!stored_json(&el).contains("QXJZ"), "{}", stored_json(&el));
    }

    #[test]
    fn a_search_over_a_chain_whose_window_root_was_not_found_takes_every_node_to_hold_what_it_found(
    ) {
        // The chain was cut below an editable document (20): the walk from it
        // goes up past the chain's top and never meets the chain.
        let tree = Tree(vec![(3, 2), (2, 1), (1, 20), (20, 21)]);
        let chain = clicked_button_chain();
        assert_eq!(
            tree.search(&chain, None, &[20]),
            HeldRegions::unfinished(&chain)
        );
        // Also where a walk does meet the chain; with nothing found, no node
        // holds one.
        assert_eq!(
            tree.search(&chain, None, &[2]),
            HeldRegions::unfinished(&chain)
        );
        assert_eq!(tree.search(&chain, None, &[]), HeldRegions::none());
    }

    #[test]
    fn a_walk_that_does_not_reach_the_chain_takes_every_node_to_hold_a_region() {
        let chain = clicked_button_chain();
        // The read of the node above the group (11) failed.
        let cut = Tree(vec![(10, 11), (11, 0), (3, 2), (2, 1)]);
        assert_eq!(
            cut.search(&chain, Some(0), &[10]),
            HeldRegions::unfinished(&chain)
        );
        // A node on the walk reports no identity.
        let unnamed = Tree(vec![(10, 99), (99, 2), (3, 2), (2, 1)]);
        assert_eq!(
            unnamed.search(&chain, Some(0), &[10]),
            HeldRegions::unfinished(&chain)
        );
        // The walk is longer than its cap.
        let mut deep: Vec<(i32, i32)> = (100..100 + MAX_HOLDER_WALK as i32)
            .map(|node| (node, node + 1))
            .collect();
        deep.push((100 + MAX_HOLDER_WALK as i32, 3));
        deep.extend([(3, 2), (2, 1)]);
        assert_eq!(
            Tree(deep.clone()).search(&chain, Some(0), &[101]),
            HeldRegions::unfinished(&chain)
        );
        // One node fewer and the walk reaches the button.
        assert_eq!(Tree(deep).search(&chain, Some(0), &[102]), holder(2));
    }

    #[test]
    fn a_walk_that_stops_at_a_node_no_longer_there_skips_that_node() {
        // Notepad destroys its edit control (10) and makes a new one when Word
        // Wrap is turned on or off: the search can still return the old one,
        // whose parent no read reaches since it is gone. A node that is no
        // longer there holds no region; the walk is skipped.
        let chain = clicked_button_chain();
        let tree = Tree(vec![(3, 2), (2, 1), (12, 2)]);
        let search = |hits: &[i32]| {
            held_regions_found(
                &chain,
                Some(0),
                hits.iter().copied(),
                tree.id_of(),
                tree.parent_of(),
                |_: &i32, node: &i32| *node == 10,
            )
        };
        assert_eq!(search(&[10]), HeldRegions::none());
        // Another region the search found still counts.
        assert_eq!(search(&[10, 12]), holder(1));
        assert_eq!(search(&[12, 10]), holder(1));
    }

    #[test]
    fn a_node_is_no_longer_there_where_uia_says_so_or_its_window_is_destroyed() {
        // UI Automation answers no longer available.
        assert!(no_longer_there(true, 0, true));
        // A proxy still answers for a control whose window Windows has
        // destroyed (Notepad's edit control on Word Wrap).
        assert!(no_longer_there(false, 0x1234, false));
        // A live node with a live window, or with no window of its own.
        assert!(!no_longer_there(false, 0x1234, true));
        assert!(!no_longer_there(false, 0, false));
        assert!(!no_longer_there(false, 0, true));
    }

    #[test]
    fn a_node_no_longer_there_is_skipped_only_where_no_read_said_password() {
        assert!(may_skip_gone(true, false));
        assert!(!may_skip_gone(true, true));
        assert!(!may_skip_gone(false, false));
        assert!(!may_skip_gone(false, true));
    }

    #[test]
    fn a_walk_that_meets_the_nodes_of_a_skipped_walk_is_not_met_there() {
        // Two fields (10, 13) under a group (11) that is gone: 10's walk is
        // skipped. 13 is a password field, so its walk may not be skipped and
        // must not count as met at the group 10's walk passed: the result
        // does not hang on the order the search returned them in.
        let chain = clicked_button_chain();
        let tree = Tree(vec![(3, 2), (2, 1)]);
        let search = |hits: &[i32]| {
            held_regions_found(
                &chain,
                Some(0),
                hits.iter().copied(),
                tree.id_of(),
                |node: &i32| match node {
                    10 | 13 => Some(11),
                    _ => tree.parent_of()(node),
                },
                |start: &i32, stopped: &i32| *stopped == 11 && *start != 13,
            )
        };
        assert_eq!(search(&[13, 10]), HeldRegions::unfinished(&chain));
        assert_eq!(search(&[10, 13]), HeldRegions::unfinished(&chain));
    }

    #[test]
    fn a_walk_that_stops_at_a_node_still_there_takes_every_node_to_hold_a_region() {
        // The node above the group (11) could not be read, and the group is
        // still there: what holds the field is not known.
        let chain = clicked_button_chain();
        let cut = Tree(vec![(10, 11), (11, 0), (3, 2), (2, 1)]);
        let found = held_regions_found(
            &chain,
            Some(0),
            [10],
            cut.id_of(),
            cut.parent_of(),
            |_: &i32, node: &i32| *node == 10,
        );
        assert_eq!(found, HeldRegions::unfinished(&chain));
    }

    #[test]
    fn a_node_whose_only_editable_node_is_a_password_field_has_no_name() {
        // The provider names the wrapper with one bullet per character.
        assert_eq!(editability(true, false, None, None), Editability::Editable);
        let tree = Tree(vec![(10, 3), (3, 2), (2, 1)]);
        let mut chain = clicked_button_chain();
        chain[2].name = "Password: \u{2022}\u{2022}\u{2022}\u{2022}".into();
        let el = map_element(&NativeElementProperties {
            held_regions: tree.search(&chain, Some(0), &[10]),
            ..chain_props(chain, HeldRegions::Unknown)
        });
        assert_eq!(el.selector, "Window:T > Pane > Button");
        assert_eq!(el.name, None);
        assert!(
            !stored_json(&el).contains('\u{2022}'),
            "{}",
            stored_json(&el)
        );
    }

    #[test]
    fn a_field_switched_off_at_the_click_still_leaves_the_node_holding_it_without_a_name() {
        // A row named by what it holds: a text field a person typed into and
        // a Submit button. The click on Submit switches the field off, and
        // the row's name stays as it was.
        let after_the_click = editability(false, true, Some(Some(true)), None);
        assert_eq!(after_the_click, Editability::Editable);
        let tree = Tree(vec![(10, 2), (3, 2), (2, 1)]);
        let chain = vec![
            node_with_id("Window", "T", 1),
            node_with_id("DataItem", "SSN QXJZ Submit", 2),
            node_with_id("Button", "Submit", 3),
        ];
        let el = map_element(&NativeElementProperties {
            held_regions: tree.search(&chain, Some(0), &[10]),
            ..chain_props(chain, HeldRegions::Unknown)
        });
        assert_eq!(el.selector, "Window:T > DataItem > Button:Submit");
        assert!(!stored_json(&el).contains("QXJZ"), "{}", stored_json(&el));
    }

    // -- a chain read at the click, settled when its window is searched --------

    #[test]
    fn a_settled_chain_keeps_a_name_only_where_the_node_is_found_again_as_it_was() {
        let chain = clicked_button_chain();
        let mut live = chain.clone();
        assert_eq!(
            settled_regions(&chain, false, &live, HeldRegions::none()),
            HeldRegions::none()
        );
        // Renamed since, and gone since: the pane is listed; the clicked
        // element, which reported neither editable nor a region at the click,
        // keeps its own name as read at the click.
        live[1].name = "Card QXJZ W".into();
        live.pop();
        assert_eq!(
            settled_regions(&chain, false, &live, holder(0)),
            HeldRegions::Read {
                innermost_holder: Some(0),
                renamed: vec![1],
            }
        );
        // A node read with no identity is never found again.
        let mut unnamed = chain.clone();
        unnamed[1].runtime_id = Vec::new();
        assert_eq!(
            settled_regions(&unnamed, false, &chain, HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![1],
            }
        );
        // A search that did not complete stays unknown where every node is
        // found again as it was.
        assert_eq!(
            settled_regions(&chain, false, &chain, HeldRegions::Unknown),
            HeldRegions::Unknown
        );
    }

    #[test]
    fn a_search_that_did_not_complete_still_counts_what_the_path_reports_at_the_write() {
        let chain = clicked_button_chain();
        // A node above the element renamed since, or gone since: no name of
        // the chain is known to hold no text.
        let mut renamed = chain.clone();
        renamed[1].name = "Card QXJZ W".into();
        assert_eq!(
            settled_regions(&chain, false, &renamed, HeldRegions::Unknown),
            HeldRegions::every_node(&chain)
        );
        let gone = vec![chain[0].clone(), chain[2].clone()];
        assert_eq!(
            settled_regions(&chain, false, &gone, HeldRegions::Unknown),
            HeldRegions::every_node(&chain)
        );
        // The clicked element alone renamed or gone: a search that did not
        // complete shows no node holding none, so no name is kept, the
        // element's own included.
        let mut own = chain.clone();
        own[2].name = "Comment: QXJZ W".into();
        assert_eq!(
            settled_regions(&chain, false, &own, HeldRegions::Unknown),
            HeldRegions::every_node(&chain)
        );
        let mut own_gone = chain.clone();
        own_gone.pop();
        assert_eq!(
            settled_regions(&chain, false, &own_gone, HeldRegions::Unknown),
            HeldRegions::every_node(&chain)
        );
        // One that reports a region now is listed.
        let mut own_holding = own.clone();
        own_holding[2].holds_editable = true;
        assert_eq!(
            settled_regions(&chain, false, &own_holding, HeldRegions::Unknown),
            HeldRegions::every_node(&chain)
        );
        // Editable now and not at the click.
        let mut editable = chain.clone();
        editable[2].editable = true;
        assert_eq!(
            settled_regions(&chain, false, &editable, HeldRegions::Unknown),
            HeldRegions::every_node(&chain)
        );
    }

    #[test]
    fn a_click_that_closed_its_window_keeps_the_names_of_its_path() {
        // The Save button of a dialog the click closed: the point now shows
        // the window below, so no node of the path is gone by its name.
        let chain = clicked_button_chain();
        let below = vec![node_with_id("Window", "Untitled - Notepad", 7)];
        assert!(point_shows_another_window(
            &chain,
            Some(0),
            &below,
            Some(0),
            true
        ));
        assert!(point_shows_another_window(
            &chain,
            Some(0),
            &chain,
            Some(0),
            false
        ));
        assert_eq!(
            settled_regions(&chain, true, &below, HeldRegions::none()),
            HeldRegions::none()
        );
        assert_eq!(
            settled_regions(&chain, true, &below, HeldRegions::Unknown),
            HeldRegions::Unknown
        );
        // Where the window is still there, a node not found again is gone.
        let replaced = vec![chain[0].clone(), chain[1].clone()];
        assert!(!point_shows_another_window(
            &chain,
            Some(0),
            &replaced,
            Some(0),
            true
        ));
        // Gone, it keeps its own name where it reported neither editable nor
        // a region at the click; one that reported a region is listed.
        assert_eq!(
            settled_regions(&chain, false, &replaced, HeldRegions::none()),
            HeldRegions::none()
        );
        let mut holding = chain.clone();
        holding[2].holds_editable = true;
        assert_eq!(
            settled_regions(&holding, false, &replaced, HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![2],
            }
        );
    }

    #[test]
    fn a_live_read_that_found_nothing_or_no_window_shows_no_other_window() {
        let chain = clicked_button_chain();
        assert!(!point_shows_another_window(
            &chain,
            Some(0),
            &[],
            None,
            true
        ));
        let cut_short = vec![chain[2].clone()];
        assert!(!point_shows_another_window(
            &chain,
            Some(0),
            &cut_short,
            None,
            true
        ));
        // Every node then counts as gone.
        assert_eq!(
            settled_regions(&chain, false, &[], HeldRegions::none()),
            HeldRegions::Read {
                innermost_holder: None,
                renamed: vec![0, 1, 2],
            }
        );
    }

    #[test]
    fn a_node_editable_at_the_click_and_still_editable_is_mapped_by_its_own_text() {
        let mut chain = clicked_button_chain();
        chain[2].editable = true;
        assert_eq!(
            settled_regions(&chain, false, &chain, HeldRegions::none()),
            HeldRegions::none()
        );
    }

    #[test]
    fn a_settled_chain_counts_what_its_nodes_report_when_the_window_is_searched_too() {
        let chain = clicked_button_chain();
        // The pane reports itself editable by the time the window is
        // searched: nothing of the chain keeps a name.
        let mut live = chain.clone();
        live[1].editable = true;
        assert_eq!(
            settled_regions(&chain, false, &live, HeldRegions::none()),
            HeldRegions::every_node(&chain)
        );
        // The pane reports that it holds an editable region by then.
        let mut live = chain.clone();
        live[1].holds_editable = true;
        assert_eq!(
            settled_regions(&chain, false, &live, HeldRegions::none()),
            holder(1)
        );
        assert_eq!(settled_regions(&chain, false, &live, holder(2)), holder(2));
        // What the chain reported at the click still counts: `map_element`
        // reads it from the chain itself.
        let mut at_click = chain.clone();
        at_click[2].holds_editable = true;
        let el = map_element(&NativeElementProperties {
            held_regions: settled_regions(&at_click, false, &chain, HeldRegions::none()),
            ..chain_props(at_click, HeldRegions::Unknown)
        });
        assert_eq!(el.selector, "Window:T > Pane > Button");
    }

    #[test]
    fn the_place_in_the_window_is_the_same_searched_or_not() {
        // A focused control that does not report itself editable: one key
        // described with its window searched, the next with the search not
        // completed.
        let place = |held_regions| {
            map_element(&chain_props(
                vec![
                    ChainNode::named("Window", "T"),
                    ChainNode::named("Pane", "Board"),
                    ChainNode::named("Custom", "Canvas"),
                ],
                held_regions,
            ))
            .place_in_window
        };
        assert_eq!(
            place(HeldRegions::none()).as_deref(),
            Some("Pane\u{1f}Custom")
        );
        assert_eq!(place(HeldRegions::Unknown), place(HeldRegions::none()));
    }

    #[test]
    fn the_place_in_the_window_stays_while_a_name_on_the_path_grows() {
        let place = |wrapper_name: &str| {
            let props = chain_props(
                vec![
                    ChainNode::named("Window", "T"),
                    ChainNode::named("Button", wrapper_name),
                    ChainNode::editable("Edit", ""),
                ],
                HeldRegions::Unknown,
            );
            map_element(&props).place_in_window
        };
        assert_eq!(place("Comment:").as_deref(), Some("Button\u{1f}Edit"));
        assert_eq!(place("Comment: Q"), place("Comment:"));
        assert_eq!(place("Comment: QXJZ"), place("Comment:"));
    }

    #[test]
    fn the_provider_path_keeps_every_name_and_is_not_written() {
        let props = chain_props(
            vec![
                ChainNode::named("Window", "T"),
                ChainNode::named("ListItem", "a.txt"),
                ChainNode::editable("Edit", "a.txt"),
            ],
            HeldRegions::Unknown,
        );
        let el = map_element(&props);
        assert_eq!(el.own_path(), "Window:T > ListItem:a.txt > Edit:a.txt");
        assert_eq!(el.provider_name(), Some("a.txt"));
        assert!(!serde_json::to_string(&el).unwrap().contains("provider"));
    }

    #[test]
    fn the_stream_carries_the_name_free_paths_of_an_element_that_keeps_its_names() {
        let mut props = full_props();
        let el = map_element(&props);
        assert_eq!(el.selector, "Window:App > Pane:Toolbar > Button:Save");
        let json = serde_json::to_value(&el).unwrap();
        assert_eq!(
            json["_name_free"],
            serde_json::json!({
                "selector": "Window:App > Pane > Button",
                "tree_path": "Window:App > Pane > Button"
            })
        );
        assert!(json.get("_raw_name").is_none());
        // With no window root found there is no tree path to replace.
        props.window_root_offset = None;
        let json = serde_json::to_value(map_element(&props)).unwrap();
        assert_eq!(
            json["_name_free"],
            serde_json::json!({ "selector": "Window > Pane > Button" })
        );
    }

    #[test]
    fn properties_that_state_no_search_withhold_the_name() {
        // What a platform that fills in nothing gets: no name written.
        let props = NativeElementProperties {
            tag: "Button".into(),
            name: "Save".into(),
            chain: vec![ChainNode::named("Button", "Save")],
            ..Default::default()
        };
        let el = map_element(&props);
        assert_eq!(el.name, None);
        assert_eq!(el.selector, "Button");
        assert!(!name_is_written(&props));
    }
}
