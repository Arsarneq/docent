// Unit tests for Windows capture components.
//
// These tests cover the scroll accumulator and batch scroll, and PID
// filtering. They test pure functions that do not require Windows API calls.
//

use docent_desktop_lib::capture::scroll::{
    process_scroll_events, should_keep_event, RawScrollEvent, ScrollAccumulator,
};
use docent_desktop_lib::capture::timing::SCROLL_DEBOUNCE_MS;

// ---------------------------------------------------------------------------
// Scroll accumulator tests
// ---------------------------------------------------------------------------

mod scroll_accumulator {
    use super::*;

    #[test]
    fn new_accumulator_has_no_pending() {
        let acc = ScrollAccumulator::new();
        assert!(!acc.has_pending());
    }

    #[test]
    fn push_makes_pending() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 0.0,
            delta_y: 100.0,
        });
        assert!(acc.has_pending());
    }

    #[test]
    fn flush_before_debounce_returns_none() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 0.0,
            delta_y: 300.0,
        });
        // Only 100ms later.
        assert!(acc.try_flush(1100).is_none());
        assert!(acc.has_pending()); // Still pending.
    }

    #[test]
    fn flush_after_debounce_with_large_scroll_emits() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 0.0,
            delta_y: 300.0,
        });
        let result = acc.try_flush(1000 + SCROLL_DEBOUNCE_MS);
        assert!(result.is_some());
        let r = result.unwrap();
        assert_eq!(r.total_delta_y, 300.0);
        assert!(!acc.has_pending());
    }

    #[test]
    fn flush_after_debounce_with_small_scroll_discards() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 50.0,
            delta_y: 50.0,
        });
        let result = acc.try_flush(1000 + SCROLL_DEBOUNCE_MS);
        assert!(result.is_none());
        assert!(!acc.has_pending()); // Buffer cleared even though discarded.
    }

    #[test]
    fn multiple_events_accumulate() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 0.0,
            delta_y: 80.0,
        });
        acc.push(RawScrollEvent {
            timestamp: 1050,
            delta_x: 0.0,
            delta_y: 80.0,
        });
        acc.push(RawScrollEvent {
            timestamp: 1100,
            delta_x: 0.0,
            delta_y: 80.0,
        });

        let result = acc.try_flush(1100 + SCROLL_DEBOUNCE_MS);
        assert!(result.is_some());
        let r = result.unwrap();
        assert_eq!(r.total_delta_y, 240.0);
    }

    #[test]
    fn clear_discards_all_pending() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 0.0,
            delta_y: 500.0,
        });
        acc.clear();
        assert!(!acc.has_pending());
        assert!(acc.try_flush(2000).is_none());
    }

    #[test]
    fn displacement_at_floor_is_discarded() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 0.0,
            delta_y: 200.0,
        });
        let result = acc.try_flush(1000 + SCROLL_DEBOUNCE_MS);
        assert!(
            result.is_none(),
            "exactly 200 wheel-delta units should be discarded (≤ 200)"
        );
    }

    #[test]
    fn displacement_just_over_floor_is_emitted() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 0.0,
            delta_y: 200.1,
        });
        let result = acc.try_flush(1000 + SCROLL_DEBOUNCE_MS);
        assert!(result.is_some());
    }

    #[test]
    fn horizontal_scroll_exceeding_threshold() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 250.0,
            delta_y: 0.0,
        });
        let result = acc.try_flush(1000 + SCROLL_DEBOUNCE_MS);
        assert!(result.is_some());
        assert_eq!(result.unwrap().total_delta_x, 250.0);
    }

    #[test]
    fn negative_deltas_accumulate() {
        let mut acc = ScrollAccumulator::new();
        acc.push(RawScrollEvent {
            timestamp: 1000,
            delta_x: 0.0,
            delta_y: -150.0,
        });
        acc.push(RawScrollEvent {
            timestamp: 1050,
            delta_x: 0.0,
            delta_y: -100.0,
        });
        let result = acc.try_flush(1050 + SCROLL_DEBOUNCE_MS);
        assert!(result.is_some());
        assert_eq!(result.unwrap().total_delta_y, -250.0);
    }
}

// ---------------------------------------------------------------------------
// Batch scroll processing tests
// ---------------------------------------------------------------------------

mod batch_scroll {
    use super::*;

    #[test]
    fn two_sequences_separated_by_gap() {
        let events = vec![
            // Sequence 1: total_y = 250 (emitted)
            RawScrollEvent {
                timestamp: 1000,
                delta_x: 0.0,
                delta_y: 125.0,
            },
            RawScrollEvent {
                timestamp: 1050,
                delta_x: 0.0,
                delta_y: 125.0,
            },
            // Gap of 300ms
            // Sequence 2: total_y = 300 (emitted)
            RawScrollEvent {
                timestamp: 1400,
                delta_x: 0.0,
                delta_y: 150.0,
            },
            RawScrollEvent {
                timestamp: 1450,
                delta_x: 0.0,
                delta_y: 150.0,
            },
        ];
        let results = process_scroll_events(&events);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].total_delta_y, 250.0);
        assert_eq!(results[1].total_delta_y, 300.0);
    }

    #[test]
    fn mixed_emit_and_discard() {
        let events = vec![
            // Sequence 1: total_y = 250 (emitted)
            RawScrollEvent {
                timestamp: 1000,
                delta_x: 0.0,
                delta_y: 250.0,
            },
            // Gap
            // Sequence 2: total_y = 50 (discarded)
            RawScrollEvent {
                timestamp: 1400,
                delta_x: 0.0,
                delta_y: 50.0,
            },
            // Gap
            // Sequence 3: total_y = 300 (emitted)
            RawScrollEvent {
                timestamp: 1800,
                delta_x: 0.0,
                delta_y: 300.0,
            },
        ];
        let results = process_scroll_events(&events);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].total_delta_y, 250.0);
        assert_eq!(results[1].total_delta_y, 300.0);
    }
}

// ---------------------------------------------------------------------------
// PID filtering tests
// ---------------------------------------------------------------------------

mod pid_filtering {
    use super::*;

    #[test]
    fn matching_pid_is_filtered() {
        assert!(!should_keep_event(1234, Some(1234)));
    }

    #[test]
    fn different_pid_is_kept() {
        assert!(should_keep_event(5678, Some(1234)));
    }

    #[test]
    fn no_exclusion_keeps_all() {
        assert!(should_keep_event(1234, None));
        assert!(should_keep_event(u32::MAX, None));
    }

    #[test]
    fn pid_zero_is_always_filtered() {
        // PID 0 means the window was already destroyed or invalid — always skip.
        assert!(!should_keep_event(0, None));
        assert!(!should_keep_event(0, Some(0)));
        assert!(!should_keep_event(0, Some(1234)));
    }

    #[test]
    fn max_pid_can_be_excluded() {
        assert!(!should_keep_event(u32::MAX, Some(u32::MAX)));
    }
}
