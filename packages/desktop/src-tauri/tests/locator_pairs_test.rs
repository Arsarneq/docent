//! The rule the capture tests hold a locator candidate's statistics to. It
//! runs on every platform: nothing here calls Windows.

#[path = "support/locator_pairs.rs"]
mod locator_pairs;
use docent_desktop_lib::capture::LocatorMatch;
use locator_pairs::pair_violation;

/// docent#1159: a measured zero is written as `match_index: null` with no
/// `match_count` (docs/verification/sufficiency-lint.md,
/// `locator-pair-invariants`). The Start menu closing before its candidate is
/// measured produces it, and the check called it a violation.
#[test]
fn regression_1159_measured_zero_is_a_legal_pair() {
    let measured_zero = LocatorMatch {
        match_count: None,
        match_index: Some(None),
    };
    assert_eq!(pair_violation(&measured_zero), None);
}

#[test]
fn a_numeric_index_without_a_count_is_a_violation() {
    let stats = LocatorMatch {
        match_count: None,
        match_index: Some(Some(0)),
    };
    assert!(pair_violation(&stats).is_some());
}

#[test]
fn an_index_at_or_past_the_count_is_a_violation() {
    let stats = LocatorMatch {
        match_count: Some(2),
        match_index: Some(Some(2)),
    };
    assert!(pair_violation(&stats).is_some());
}

#[test]
fn a_count_of_zero_is_a_violation() {
    let stats = LocatorMatch {
        match_count: Some(0),
        match_index: None,
    };
    assert!(pair_violation(&stats).is_some());
}

#[test]
fn an_unmeasured_pair_and_an_index_inside_the_count_are_legal() {
    assert_eq!(pair_violation(&LocatorMatch::default()), None);
    let stats = LocatorMatch {
        match_count: Some(3),
        match_index: Some(Some(2)),
    };
    assert_eq!(pair_violation(&stats), None);
}

#[test]
fn a_count_with_an_index_of_null_is_legal() {
    // The candidate matched other elements, not the one acted on.
    let stats = LocatorMatch {
        match_count: Some(3),
        match_index: Some(None),
    };
    assert_eq!(pair_violation(&stats), None);
}
