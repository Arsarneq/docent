//! Capture start/stop lifecycle contract tests (#95).
//!
//! These verify the **state-machine contract** of the `CaptureLayer` lifecycle
//! — idempotent start, no-op stop, correct `is_active()` transitions, bounded
//! restart, and the commit flush barrier's end-to-end sentinel delivery —
//! WITHOUT driving any real input or depending on window focus. They exercise
//! `start()`/`stop()`/`is_active()`/`commit_barrier()` and read the action
//! stream only for the barrier sentinel, so they are deterministic and CI-safe
//! (unlike the enigo real-input suite in `capture_integration.rs`).
//!
//! Scope note (see #95): the panic/worker-recovery criteria from the original
//! issue are covered at the worker layer (`worker_pool_test.rs`, added in #118).
//! "OS permission revoked mid-session" is not automatable on CI and is a manual
//! test. "No thread leaks on rapid restart" is asserted here as a CONTRACT
//! (is_active() returns false after stop, a fresh start succeeds, restart is
//! bounded in time) rather than by counting OS threads — counting would be
//! environment-dependent and flaky on shared runners.
//!
//! `#[serial]`: every test installs process-global low-level input hooks
//! (`SetWindowsHookEx`) and a worker pool, so they must never run concurrently.
//!
//! Run with: cargo test --test capture_lifecycle_test

#![cfg(target_os = "windows")]

use std::sync::mpsc;
use std::time::{Duration, Instant};

use docent_desktop_lib::capture::windows::WindowsCapture;
use docent_desktop_lib::capture::worker_pool::FLUSH_BARRIER_TIMEOUT;
use docent_desktop_lib::capture::{ActionEvent, ActionPayload, CaptureLayer};
use serial_test::serial;

/// Ceiling for any single start/stop call. Generous so it asserts a *contract*
/// (the call returns in bounded time) without being a tight wall-clock race —
/// the same philosophy as the integration suite's bounded-shutdown assertions.
const LIFECYCLE_CEILING: Duration = Duration::from_secs(20);

fn channel() -> (mpsc::Sender<ActionEvent>, mpsc::Receiver<ActionEvent>) {
    mpsc::channel::<ActionEvent>()
}

/// A fresh capture is inactive before `start()`.
#[test]
#[serial]
fn new_capture_is_inactive() {
    let capture = WindowsCapture::new();
    assert!(
        !capture.is_active(),
        "a freshly constructed capture must not be active"
    );
}

/// `is_active()` reflects state across a full start → stop cycle.
#[test]
#[serial]
fn is_active_tracks_start_then_stop() {
    let (tx, _rx) = channel();
    let mut capture = WindowsCapture::new();

    assert!(!capture.is_active(), "inactive before start");

    capture.start(tx).expect("start should succeed");
    assert!(capture.is_active(), "active after start");

    capture.stop().expect("stop should succeed");
    assert!(!capture.is_active(), "inactive after stop");
}

/// The commit flush barrier (docent#298) runs end to end on a live capture:
/// `commit_barrier` posts through the Input_Thread, the bridge flushes the pool,
/// and a `barrier_complete` sentinel for that barrier reaches the action stream.
/// With no active capture it is a bounded no-op returning `barrier_id` 0.
#[test]
#[serial]
fn commit_barrier_runs_the_flush_and_emits_a_sentinel() {
    let (tx, rx) = channel();
    let mut capture = WindowsCapture::new();

    // No active capture → nothing to flush.
    let idle = capture
        .commit_barrier()
        .expect("commit_barrier must not error");
    assert_eq!(idle.barrier_id, 0, "no active capture → barrier_id 0");
    assert_eq!(idle.wedged_workers, 0);

    capture.start(tx).expect("start should succeed");

    let report = capture
        .commit_barrier()
        .expect("commit_barrier must not error");
    assert!(
        report.barrier_id > 0,
        "an active barrier is assigned a real id"
    );
    assert_eq!(report.wedged_workers, 0, "healthy workers are not wedged");

    // The pool enqueues the sentinel into the action channel before it reports
    // the barrier done, and commit_barrier returns only after that report — so
    // on the guaranteed path the sentinel is already buffered in `rx` here.
    // Drain until we see it, honouring the full deadline (a recv timeout below
    // is deadline expiry by construction, since each wait is sized to the time
    // remaining — the old fixed 200 ms recv treated any lull as end-of-stream,
    // silently shrinking the intended wait). The deadline reuses the pool's
    // own FLUSH_BARRIER_TIMEOUT: pure headroom for a late sentinel, not a
    // wait the guaranteed path needs. Ambient WinEvent-driven actions
    // arriving first on a live desktop are drained past.
    let deadline = Instant::now() + FLUSH_BARRIER_TIMEOUT;
    let mut saw_sentinel = false;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match rx.recv_timeout(remaining) {
            Ok(ev) => {
                if matches!(
                    ev.payload,
                    ActionPayload::BarrierComplete { barrier_id } if barrier_id == report.barrier_id
                ) {
                    saw_sentinel = true;
                    break;
                }
            }
            // Timeout == deadline expired; Disconnected == the capture side is
            // gone and no sentinel can arrive. Either way, stop waiting.
            Err(_) => break,
        }
    }
    assert!(
        saw_sentinel,
        "a barrier_complete sentinel for this barrier must reach the action stream"
    );

    capture.stop().expect("stop should succeed");
}

/// A stop runs the commit flush barrier itself before it tears the capture
/// down: its report names a real barrier, and that barrier's sentinel reaches
/// the action stream after everything the capture sent before it. The stop
/// is the real one, so taking the barrier out of `stop()` turns this red.
#[test]
#[serial]
fn stop_runs_the_flush_barrier_and_its_sentinel_comes_last() {
    let (tx, rx) = channel();
    let mut capture = WindowsCapture::new();
    capture.start(tx).expect("start should succeed");

    let report = capture.stop().expect("stop should succeed");
    assert!(
        report.barrier_id > 0,
        "a stop of an active capture runs a barrier with a real id"
    );

    // The stop has returned and the capture is torn down, so what it sent is
    // in the channel now; nothing it sent may come after the sentinel.
    let events: Vec<ActionEvent> = rx.try_iter().collect();
    let sentinel = events.iter().position(|ev| {
        matches!(
            ev.payload,
            ActionPayload::BarrierComplete { barrier_id } if barrier_id == report.barrier_id
        )
    });
    let sentinel = sentinel.expect("the stop's barrier sentinel reaches the action stream");
    assert_eq!(
        sentinel,
        events.len() - 1,
        "the sentinel is the last thing the capture sent"
    );
}

/// Double-stop is a no-op: calling `stop()` on an already-stopped capture
/// returns `Ok` without error or panic. (Original #95 criterion, confirmed
/// against the implementation's early-return-when-inactive guard.)
#[test]
#[serial]
fn double_stop_is_a_noop() {
    let (tx, _rx) = channel();
    let mut capture = WindowsCapture::new();

    capture.start(tx).expect("start should succeed");
    capture.stop().expect("first stop should succeed");

    // Second stop on an already-stopped capture must be a graceful no-op.
    capture
        .stop()
        .expect("second stop must be a no-op, not an error");
    assert!(!capture.is_active(), "still inactive after double stop");
}

/// Stop on a never-started capture is also a no-op.
#[test]
#[serial]
fn stop_without_start_is_a_noop() {
    let mut capture = WindowsCapture::new();
    capture
        .stop()
        .expect("stop on a never-started capture must be a no-op");
    assert!(!capture.is_active());
}

/// Double-start is **idempotent**: calling `start()` while already active
/// returns `Ok` and does not error or spawn a second input thread / worker
/// pool. (Corrected #95 criterion — the original text expected an error, but
/// the implementation deliberately chose idempotent-OK; see the audit note on
/// the issue. Idempotent start is the friendlier contract and is relied upon.)
#[test]
#[serial]
fn double_start_is_idempotent() {
    let (tx1, _rx1) = channel();
    let (tx2, _rx2) = channel();
    let mut capture = WindowsCapture::new();

    capture.start(tx1).expect("first start should succeed");
    assert!(capture.is_active(), "active after first start");

    // Second start while active must be an idempotent no-op (returns Ok),
    // not an error and not a panic.
    capture
        .start(tx2)
        .expect("second start must be an idempotent no-op");
    assert!(capture.is_active(), "still active after redundant start");

    // A single stop returns to inactive (idempotent start did not stack state).
    capture.stop().expect("stop should succeed");
    assert!(
        !capture.is_active(),
        "one stop returns to inactive after a redundant start"
    );
}

/// Rapid start → stop → start cycles work: each cycle leaves a consistent
/// state and a fresh start always succeeds. Asserts the restart CONTRACT
/// (state correctness + bounded time), never an OS thread-leak count.
#[test]
#[serial]
fn rapid_restart_cycles_are_bounded_and_consistent() {
    for cycle in 0..3 {
        let (tx, _rx) = channel();
        let mut capture = WindowsCapture::new();

        let start_t = Instant::now();
        capture
            .start(tx)
            .unwrap_or_else(|e| panic!("start failed on cycle {cycle}: {e:?}"));
        assert!(capture.is_active(), "active after start on cycle {cycle}");

        capture
            .stop()
            .unwrap_or_else(|e| panic!("stop failed on cycle {cycle}: {e:?}"));
        assert!(!capture.is_active(), "inactive after stop on cycle {cycle}");

        assert!(
            start_t.elapsed() < LIFECYCLE_CEILING,
            "start/stop cycle {cycle} must be bounded (took {:?})",
            start_t.elapsed()
        );
    }
}

/// Puts the capture timings switch back as it was when dropped, also when
/// a test's assertion fails.
struct SwitchRestored(Option<std::ffi::OsString>);

impl Drop for SwitchRestored {
    fn drop(&mut self) {
        use docent_desktop_lib::capture::timing_lines::SWITCH_VARIABLE;
        match self.0.take() {
            Some(before) => std::env::set_var(SWITCH_VARIABLE, before),
            None => std::env::remove_var(SWITCH_VARIABLE),
        }
    }
}

/// Runs `drive` with the capture timings switch set to `value` (unset with
/// `None`), and puts it back after.
fn with_timings_switch(value: Option<&str>, drive: impl FnOnce()) {
    use docent_desktop_lib::capture::timing_lines::SWITCH_VARIABLE;
    let _restored = SwitchRestored(std::env::var_os(SWITCH_VARIABLE));
    match value {
        Some(value) => std::env::set_var(SWITCH_VARIABLE, value),
        None => std::env::remove_var(SWITCH_VARIABLE),
    }
    drive();
}

/// With the capture timings switch on, a capture writes nothing while it
/// runs and one block when it stops; a stop of a capture already stopped
/// writes none.
#[test]
#[serial]
fn a_capture_with_timings_writes_one_block_when_it_stops() {
    with_timings_switch(Some("1"), || {
        let (tx, _rx) = channel();
        let (blocks_tx, blocks) = mpsc::channel::<String>();
        let mut capture = WindowsCapture::new();
        capture.send_timings_to(blocks_tx);

        capture.start(tx).expect("start should succeed");
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(
            blocks.try_iter().count(),
            0,
            "nothing is written while the capture runs"
        );
        capture.stop().expect("stop should succeed");
        let written: Vec<String> = blocks.try_iter().collect();
        assert_eq!(written.len(), 1, "one block at the stop, got {written:?}");
        assert!(
            written[0].starts_with("capture-timings "),
            "{:?}",
            written[0]
        );
        capture.stop().expect("a second stop is a no-op");
        assert_eq!(blocks.try_iter().count(), 0, "a second stop writes none");
    });
}

/// With the switch unset, a capture whose timings are sent to a channel
/// writes no block: the channel takes the output, the switch turns the
/// timings on.
#[test]
#[serial]
fn a_capture_with_the_timings_switch_unset_writes_no_block() {
    with_timings_switch(None, || {
        let (tx, _rx) = channel();
        let (blocks_tx, blocks) = mpsc::channel::<String>();
        let mut capture = WindowsCapture::new();
        capture.send_timings_to(blocks_tx);
        capture.start(tx).expect("start should succeed");
        capture.stop().expect("stop should succeed");
        assert_eq!(
            blocks.try_iter().count(),
            0,
            "no block with the switch unset"
        );
    });
}

/// A capture started while its timings are held, as a re-record's take
/// is, writes no block at its stop, and the hold lasts to the next start;
/// once the timings measure again, the next capture writes its block.
#[test]
#[serial]
fn a_capture_started_while_its_timings_are_held_writes_no_block() {
    with_timings_switch(Some("1"), || {
        let (blocks_tx, blocks) = mpsc::channel::<String>();
        let mut capture = WindowsCapture::new();
        capture.send_timings_to(blocks_tx);
        capture.set_timings_measuring(false);

        for _ in 0..2 {
            let (tx, _rx) = channel();
            capture.start(tx).expect("start should succeed");
            capture.stop().expect("stop should succeed");
            assert!(!capture.is_active(), "the stop stops the capture");
        }
        assert_eq!(
            blocks.try_iter().count(),
            0,
            "no block for a capture held throughout"
        );

        capture.set_timings_measuring(true);
        let (tx, _rx) = channel();
        capture.start(tx).expect("start should succeed");
        capture.stop().expect("stop should succeed");
        assert_eq!(
            blocks.try_iter().count(),
            1,
            "the next capture writes its block"
        );
    });
}

/// A capture started while its timings are held and told to measure again
/// while it runs, as a re-record cancelled while it records leaves its
/// capture running, writes its block at its stop.
#[test]
#[serial]
fn a_capture_told_to_measure_again_while_it_runs_writes_its_block() {
    with_timings_switch(Some("1"), || {
        let (blocks_tx, blocks) = mpsc::channel::<String>();
        let mut capture = WindowsCapture::new();
        capture.send_timings_to(blocks_tx);
        capture.set_timings_measuring(false);

        let (tx, _rx) = channel();
        capture.start(tx).expect("start should succeed");
        capture.set_timings_measuring(true);
        capture.stop().expect("stop should succeed");
        assert_eq!(
            blocks.try_iter().count(),
            1,
            "the capture measured again while it ran"
        );
    });
}
