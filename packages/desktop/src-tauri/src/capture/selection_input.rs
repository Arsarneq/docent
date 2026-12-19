//! Which input a selection event follows, and the selections a left press
//! holds until its release, decided on the Input_Thread (desktop capture
//! DCP-7). Kept apart from the hooks so the rules run in tests on any
//! platform.
//!
//! This file is part of Docent.
//! Licensed under the GNU General Public License v3.0
//! See LICENSE in the project root for license information.

use super::timing;
use super::worker_pool::RawEvent;

/// The input a selection event follows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelectionInput {
    /// Made while the left button is down: it follows the click or drag the
    /// release dispatches.
    HeldBehindPress,
    /// Behind the click stamped at this time.
    Click(u64),
    /// Behind the last key: the last input was a key.
    Key,
    /// Behind some other input (the wheel, a right or middle press).
    Other,
    /// Behind a left click, with no input since, in a window other than the
    /// one clicked, however soon after the click: the application's own
    /// response to what the click started (a folder opened, and the folder
    /// left highlighted in its list), which writes nothing (DCP-7).
    ProgramAfterClick,
}

/// Which input a selection event at `timestamp` follows: the press while the
/// left button is down; else the key where the last input was a key, a
/// click shortly before it notwithstanding; else, where the last input was a
/// left click and the event fires in another window than the one clicked,
/// the application's own doing; else the click it falls within
/// [`timing::CLICK_REDUNDANCY_MS`] of. `in_clicked_window` says whether the event fires
/// in the window the last click landed in ([`in_the_clicked_window`]).
pub fn selection_input(
    timestamp: u64,
    mouse_down: bool,
    last_click: u64,
    last_key: u64,
    last_input: u64,
    in_clicked_window: bool,
) -> SelectionInput {
    if mouse_down {
        SelectionInput::HeldBehindPress
    } else if last_key != 0 && last_key == last_input {
        SelectionInput::Key
    } else if last_click != 0 && last_click == last_input && !in_clicked_window {
        SelectionInput::ProgramAfterClick
    } else if timing::is_click_redundant(timestamp, last_click) {
        SelectionInput::Click(last_click)
    } else {
        SelectionInput::Other
    }
}

/// The selections a left press made, held until its release.
#[derive(Debug, Default)]
pub struct HeldSelections {
    held: Vec<RawEvent>,
}

impl HeldSelections {
    pub const fn new() -> Self {
        Self { held: Vec::new() }
    }

    /// Hold a selection made while the left button is down.
    pub fn hold(&mut self, selection: RawEvent) {
        self.held.push(selection);
    }

    /// The selections the press made, for the release at `release` that
    /// dispatched the press's click or drag: they follow it, at its time and
    /// as part of its input.
    pub fn release(&mut self, release: u64) -> Vec<RawEvent> {
        let mut held = std::mem::take(&mut self.held);
        for selection in &mut held {
            selection.timestamp = release;
            selection.callback_params[3] = release.max(1) as i64;
        }
        held
    }

    /// Forget the selections of a press whose release records nothing (it
    /// landed in a window the scope filters leave out), so that no later
    /// click takes them.
    pub fn forget(&mut self) {
        self.held.clear();
    }
}

/// Whether a selection event in `event_window` fires in the window a click
/// landed in, `click_window`: the same window, one inside it, or one that
/// holds it below the top-level window `root` (a list holding the header
/// clicked). `parent_of` gives a window's parent, `0` for none.
pub fn in_the_clicked_window(
    event_window: i64,
    click_window: i64,
    root: i64,
    parent_of: impl Fn(i64) -> i64,
) -> bool {
    /// A bound on the windows walked, in case a parent chain loops.
    const MOST_STEPS: usize = 64;
    // `inner` lies in `outer` or is it, below the top-level window.
    let within = |inner: i64, outer: i64| {
        let mut window = inner;
        for _ in 0..MOST_STEPS {
            if window == outer {
                return true;
            }
            if window == 0 || window == root {
                return false;
            }
            window = parent_of(window);
        }
        false
    };
    event_window == click_window
        || within(event_window, click_window)
        || (event_window != root && within(click_window, event_window))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::worker_pool::{selection_params, RawEventType};

    fn selection(timestamp: u64) -> RawEvent {
        RawEvent {
            event_type: RawEventType::Selection,
            sequence_id: 0,
            timestamp,
            screen_x: 0,
            screen_y: 0,
            window_handle: 7,
            process_id: 1,
            key_code: 0,
            modifiers: (false, false, false, false),
            ctrl_alt_read: None,
            scroll_delta: 0.0,
            callback_params: selection_params(-4, 0, 0, timestamp),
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
    fn a_selection_while_the_button_is_down_is_held_behind_the_press() {
        assert_eq!(
            selection_input(1_050, true, 1_000, 900, 1_000, false),
            SelectionInput::HeldBehindPress
        );
    }

    // Review finding: an arrow key pressed shortly after a click was taken
    // for the click, by time, and its combo box's edit field then wrote a
    // `type`. The last input decides.
    #[test]
    fn a_key_pressed_shortly_after_a_click_is_the_selections_input() {
        assert_eq!(
            selection_input(1_100, false, 1_000, 1_080, 1_080, false),
            SelectionInput::Key
        );
    }

    #[test]
    fn a_selection_shortly_after_a_click_with_no_key_since_is_the_clicks() {
        assert_eq!(
            selection_input(1_100, false, 1_000, 900, 1_000, true),
            SelectionInput::Click(1_000)
        );
    }

    #[test]
    fn a_selection_after_the_wheel_follows_neither_a_key_nor_a_click() {
        assert_eq!(
            selection_input(5_000, false, 1_000, 900, 4_990, false),
            SelectionInput::Other
        );
    }

    #[test]
    fn held_selections_follow_the_release_at_its_time_and_as_its_click() {
        let mut held = HeldSelections::new();
        held.hold(selection(1_010));
        held.hold(selection(1_020));
        let released = held.release(1_200);
        assert_eq!(released.len(), 2);
        for s in &released {
            assert_eq!(s.timestamp, 1_200);
            assert_eq!(s.callback_params[3], 1_200);
        }
        assert!(held.release(1_300).is_empty(), "a release takes them once");
    }

    // Review finding: the selections of a press whose release was left out
    // waited and were written with the next, unrelated click.
    #[test]
    fn a_press_whose_release_is_left_out_leaves_no_selection_for_the_next_click() {
        let mut held = HeldSelections::new();
        held.hold(selection(1_010));
        held.forget();
        assert!(held.release(9_000).is_empty());
    }

    // Regression: #684 — File Explorer's selection of the folder you came
    // from, made after a click in its address bar opened the parent folder,
    // was written as the person's `select`
    // https://github.com/Arsarneq/docent/issues/684
    #[test]
    fn regression_684_a_late_selection_after_a_click_in_another_window_is_the_programs() {
        assert_eq!(
            selection_input(1_735, false, 1_000, 900, 1_000, false),
            SelectionInput::ProgramAfterClick
        );
    }

    // Regression: #684 — seen again on a PC run: File Explorer selected the
    // folder you came from 189 ms after the address-bar click, within
    // CLICK_REDUNDANCY_MS, and it was taken for the click's own selection
    // and written as the person's `select`
    // https://github.com/Arsarneq/docent/issues/684
    #[test]
    fn regression_684_a_selection_soon_after_a_click_in_another_window_is_the_programs() {
        assert_eq!(
            selection_input(1_189, false, 1_000, 900, 1_000, false),
            SelectionInput::ProgramAfterClick
        );
    }

    #[test]
    fn a_selection_soon_after_a_click_in_another_window_with_a_key_since_is_the_keys() {
        assert_eq!(
            selection_input(1_189, false, 1_000, 1_100, 1_100, false),
            SelectionInput::Key
        );
    }

    #[test]
    fn a_selection_soon_after_a_drag_in_another_window_follows_its_release_as_before() {
        // A drag notes its press as the last click and its release as the
        // last input.
        assert_eq!(
            selection_input(1_150, false, 1_000, 900, 1_100, false),
            SelectionInput::Click(1_000)
        );
    }

    #[test]
    fn a_late_selection_in_the_window_clicked_still_follows_the_click() {
        assert_eq!(
            selection_input(1_735, false, 1_000, 900, 1_000, true),
            SelectionInput::Other
        );
    }

    #[test]
    fn a_late_selection_after_a_drag_follows_its_release_as_before() {
        // A drag notes its press as the last click and its release as the
        // last input.
        assert_eq!(
            selection_input(1_735, false, 1_000, 900, 1_400, false),
            SelectionInput::Other
        );
    }

    /// Windows of one top-level window, 1: 2 holds 3 and 4, 3 holds 5.
    fn parent_of(window: i64) -> i64 {
        match window {
            2 => 1,
            3 | 4 => 2,
            5 => 3,
            _ => 0,
        }
    }

    #[test]
    fn the_window_clicked_is_the_clicked_window() {
        assert!(in_the_clicked_window(5, 5, 1, parent_of));
    }

    #[test]
    fn a_window_that_holds_the_one_clicked_below_the_top_level_is_the_clicked_window() {
        assert!(in_the_clicked_window(3, 5, 1, parent_of));
        assert!(in_the_clicked_window(2, 5, 1, parent_of));
    }

    #[test]
    fn the_top_level_window_and_a_sibling_are_not_the_clicked_window() {
        assert!(!in_the_clicked_window(1, 5, 1, parent_of));
        assert!(!in_the_clicked_window(4, 5, 1, parent_of));
    }

    #[test]
    fn a_window_inside_the_one_clicked_is_the_clicked_window() {
        assert!(in_the_clicked_window(5, 3, 1, parent_of));
    }

    #[test]
    fn a_top_level_window_clicked_is_the_clicked_window_for_its_own_events() {
        // A program drawn in one window has no other window to tell apart.
        assert!(in_the_clicked_window(1, 1, 1, parent_of));
    }
}
