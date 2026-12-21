//! The pair invariants of a locator candidate's measured statistics, shared by
//! the Windows capture tests that read them and by the platform-independent
//! test that holds the rule (`locator_pairs_test.rs`).

use docent_desktop_lib::capture::LocatorMatch;

/// What is wrong with the pair `match_count` / `match_index`, if anything.
pub fn pair_violation(stats: &LocatorMatch) -> Option<String> {
    // `Some(None)` is `match_index: null`: with no count it is the format's
    // encoding of "measured, matched nothing", so only a numeric index needs a count.
    if matches!(stats.match_index, Some(Some(_))) && stats.match_count.is_none() {
        return Some("an index may only appear alongside a count".to_string());
    }
    if let (Some(count), Some(Some(i))) = (stats.match_count, stats.match_index) {
        if i >= count {
            return Some(format!("match_index {i} must be < match_count {count}"));
        }
    }
    if let Some(count) = stats.match_count {
        if count < 1 {
            return Some(format!("match_count must be >= 1, got {count}"));
        }
    }
    None
}
