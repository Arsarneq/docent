// Whether the low-level hooks went silent while the person kept working
// (DCP-22).
//
// Windows removes a low-level hook that times out and gives the application no
// sign (Microsoft's LowLevelKeyboardProc and LowLevelMouseProc pages), and a
// hook is never handed an input to an application it cannot see. Either way a
// recording would hold nothing from then on, and nothing would say so. The
// watcher thread compares two times: when Windows last saw input by the person
// (`GetLastInputInfo`), and when either hook was last handed one. It reads no
// other program. This module holds the comparison and the hooks' stamp; the
// thread that polls and the read of `GetLastInputInfo` are in `windows.rs`.
//
// All times are the 32-bit millisecond tick `GetTickCount` gives, the base of
// `GetLastInputInfo`'s answer, so every comparison wraps.
//
// Platform-agnostic, so the decision is tested without Windows.

use std::sync::atomic::{AtomicU32, Ordering};

use super::{ActionEvent, ActionPayload, CaptureMode};

/// How much later than the hooks' last call an input has to be for the hooks
/// to count as silent: more than this.
pub const HOOK_SILENCE_GRACE_MS: u32 = 2_000;

/// How old the latest input has to be before it is judged, so a hook call that
/// is on its way for it is not mistaken for one that never comes.
pub const HOOK_SILENCE_SETTLE_MS: u32 = 1_000;

/// How often the watcher compares.
pub const HOOK_WATCH_POLL_MS: u64 = 1_000;

/// A silence the watcher found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Silence {
    /// How much later than the hooks' last call the latest input came.
    pub silent_ms: u32,
}

/// The watcher's memory: whether the silence it last found was reported.
#[derive(Debug, Default)]
pub struct HookWatch {
    reported: bool,
}

impl HookWatch {
    pub fn new() -> Self {
        Self::default()
    }

    /// One comparison. `now`, `last_input` (`None` where Windows gave none)
    /// and `last_hook` are ticks. Returns the silence the first time it is
    /// found, and nothing again until a hook has been handed an input since.
    pub fn poll(&mut self, now: u32, last_input: Option<u32>, last_hook: u32) -> Option<Silence> {
        let last_input = last_input?;
        // Signed, so a tick that wrapped still compares.
        let gap = last_input.wrapping_sub(last_hook) as i32;
        if gap <= 0 {
            // A hook was handed the latest input: the hooks are alive.
            self.reported = false;
            return None;
        }
        let age = now.wrapping_sub(last_input) as i32;
        if gap <= HOOK_SILENCE_GRACE_MS as i32 || age < HOOK_SILENCE_SETTLE_MS as i32 {
            return None;
        }
        if self.reported {
            return None;
        }
        self.reported = true;
        Some(Silence {
            silent_ms: gap as u32,
        })
    }
}

/// The notice that goes on the action stream for a silence: no action, no
/// window, no sequence id (the frontend consumes it and drops it).
pub fn notice(silence: Silence, timestamp: u64) -> ActionEvent {
    ActionEvent {
        timestamp,
        context_id: None,
        capture_mode: CaptureMode::Accessibility,
        frame_src: None,
        window_rect: None,
        preferred_languages: None,
        sequence_id: None,
        payload: ActionPayload::HookSilent {
            silent_ms: u64::from(silence.silent_ms),
        },
    }
}

static LAST_HOOK_CALL: AtomicU32 = AtomicU32::new(0);

/// The session's hooks are in place: they count as called now, so an input
/// from before that (a slow start) is no silence.
pub fn begin_session(now: u32) {
    LAST_HOOK_CALL.store(now, Ordering::Relaxed);
}

/// A low-level hook was handed an input (the first thing either does).
pub fn hook_called(now: u32) {
    LAST_HOOK_CALL.store(now, Ordering::Relaxed);
}

/// The tick of the last call of either hook.
pub fn last_hook_call() -> u32 {
    LAST_HOOK_CALL.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u32 = 1_000_000;

    fn silent_at(gap: u32, age: u32) -> Option<Silence> {
        // Hooks last called at NOW - age - gap; the latest input is `age` old.
        HookWatch::new().poll(NOW, Some(NOW - age), NOW - age - gap)
    }

    #[test]
    fn hooks_handed_the_latest_input_are_not_silent() {
        assert_eq!(
            HookWatch::new().poll(NOW, Some(NOW - 5_000), NOW - 5_000),
            None
        );
        assert_eq!(
            HookWatch::new().poll(NOW, Some(NOW - 5_000), NOW - 4_990),
            None
        );
    }

    #[test]
    fn an_input_long_after_the_hooks_last_call_is_silence() {
        assert_eq!(silent_at(3_000, 1_500), Some(Silence { silent_ms: 3_000 }));
    }

    #[test]
    fn a_gap_up_to_the_grace_is_no_silence_and_one_millisecond_over_is() {
        assert_eq!(silent_at(HOOK_SILENCE_GRACE_MS, 5_000), None);
        assert_eq!(
            silent_at(HOOK_SILENCE_GRACE_MS + 1, 5_000),
            Some(Silence {
                silent_ms: HOOK_SILENCE_GRACE_MS + 1
            })
        );
    }

    #[test]
    fn an_input_not_yet_settled_is_not_judged() {
        assert_eq!(silent_at(9_000, HOOK_SILENCE_SETTLE_MS - 1), None);
        assert!(silent_at(9_000, HOOK_SILENCE_SETTLE_MS).is_some());
    }

    #[test]
    fn no_last_input_is_no_silence() {
        assert_eq!(HookWatch::new().poll(NOW, None, 0), None);
    }

    #[test]
    fn a_silence_is_reported_once_while_it_lasts() {
        let mut watch = HookWatch::new();
        assert!(watch.poll(NOW, Some(NOW - 1_500), NOW - 9_000).is_some());
        // The person keeps working; the hooks stay silent.
        assert_eq!(watch.poll(NOW + 1_000, Some(NOW + 500), NOW - 9_000), None);
        assert_eq!(
            watch.poll(NOW + 9_000, Some(NOW + 8_000), NOW - 9_000),
            None
        );
    }

    #[test]
    fn a_silence_after_the_hooks_were_handed_an_input_again_is_reported_again() {
        let mut watch = HookWatch::new();
        assert!(watch.poll(NOW, Some(NOW - 1_500), NOW - 9_000).is_some());
        // A hook is handed the latest input: the silence is over.
        assert_eq!(
            watch.poll(NOW + 2_000, Some(NOW + 1_000), NOW + 1_000),
            None
        );
        // Then input the hooks are not handed.
        let later = NOW + 20_000;
        assert_eq!(
            watch.poll(later, Some(later - 1_500), NOW + 1_000),
            Some(Silence {
                silent_ms: later - 1_500 - (NOW + 1_000)
            })
        );
    }

    #[test]
    fn the_comparison_holds_across_the_wrap_of_the_tick() {
        let now = 500;
        let last_hook = u32::MAX - 5_000;
        let last_input = 0; // 5_001 ms after the hooks' last call, 500 old
        assert_eq!(
            HookWatch::new().poll(now, Some(last_input), last_hook),
            None,
            "an input only 500 ms old is not yet judged"
        );
        let now = 1_500;
        assert_eq!(
            HookWatch::new().poll(now, Some(last_input), last_hook),
            Some(Silence { silent_ms: 5_001 })
        );
    }

    #[test]
    fn the_notice_is_a_hook_silent_event_with_no_action_fields() {
        let event = notice(Silence { silent_ms: 3_000 }, 42);
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(json["type"], "hook_silent");
        assert_eq!(json["silent_ms"], 3_000);
        assert_eq!(json["timestamp"], 42);
        assert!(json.get("sequence_id").is_none());
        assert!(json["window_rect"].is_null());
        assert!(json["context_id"].is_null());
    }

    #[test]
    fn the_hooks_stamp_starts_at_the_session_and_moves_with_each_call() {
        let _counters = crate::capture::hook_diagnostics::TEST_COUNTERS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        begin_session(10_000);
        assert_eq!(last_hook_call(), 10_000);
        hook_called(12_345);
        assert_eq!(last_hook_call(), 12_345);
        begin_session(99);
        assert_eq!(last_hook_call(), 99);
    }
}
