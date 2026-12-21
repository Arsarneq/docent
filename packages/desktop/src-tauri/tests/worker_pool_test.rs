// Property tests for the capture worker pool infrastructure.
//
// The principal subjects: sequence numbering, shortest-queue dispatch, typing
// and sticky routing, drag-pair and double-click routing, and the
// dead-worker drain rescues (dispatch-time respawn and shutdown join) — the
// pipeline-level truth-lock — alongside end-to-end action truth-locks over the
// same pipeline (key, right-click, selection, scroll flush, locator pass-through,
// excluded-PID discard, the file-dialog proxy), and the double-click pairing
// the mouse hook keeps (DCP-10). The click-vs-drag threshold itself belongs to
// the Windows provider and is pinned beside it, in the `capture::windows`
// module's own unit tests.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::Arc;

use docent_desktop_lib::capture::action_mapping::PASSWORD_MASK;
use docent_desktop_lib::capture::key_value::{answer_param, Held, LayoutAnswer};
use docent_desktop_lib::capture::value_listener::{
    Carried as CarriedEvent, CarriedValue, FieldKey, Slot,
};
use docent_desktop_lib::capture::worker_pool::{RawEvent, RawEventType, WorkerMessage, WorkerPool};
use docent_desktop_lib::capture::ActionEvent;
use proptest::prelude::*;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Create a default `RawEvent` with the given type and window handle.
fn make_raw_event(event_type: RawEventType, window_handle: i64) -> RawEvent {
    RawEvent {
        event_type,
        sequence_id: 0,
        timestamp: 1000,
        screen_x: 100,
        screen_y: 200,
        window_handle,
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

// ---------------------------------------------------------------------------
// Sequence numbering is monotonically increasing from 1
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(30))]

    /// Sequence numbering
    ///
    /// For any N in 1..1000, assigning ids on the pool's shared sequence counter
    /// the way the Input_Thread does (`fetch_add(1) + 1`) produces exactly the
    /// sequence 1, 2, 3, ..., N with no gaps or duplicates.
    #[test]
    fn sequence_numbering_is_monotonically_increasing(n in 1usize..1000) {
        let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
        let pool = WorkerPool::new(1, action_tx, |_index, _rx, _queue_len, _sender, _pending| {
            std::thread::spawn(|| {
                // Worker does nothing; we only test sequence numbering.
            })
        });

        // Mirror the Input_Thread's assignment (windows.rs input_dispatch_raw_event)
        // on the same shared counter the pool exposes.
        let counter = pool.sequence_counter();
        let ids: Vec<u64> = (0..n)
            .map(|_| counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1)
            .collect();

        // Verify the sequence is exactly 1, 2, ..., N.
        for (i, &id) in ids.iter().enumerate() {
            prop_assert_eq!(
                id,
                (i as u64) + 1,
                "expected sequence_id {} at position {}, got {}",
                i + 1,
                i,
                id
            );
        }

        // Verify max_sequence_id matches the last assigned value.
        prop_assert_eq!(
            pool.max_sequence_id(),
            n as u64,
            "max_sequence_id should be {} after {} calls",
            n,
            n
        );
    }
}

// ---------------------------------------------------------------------------
// Shortest-queue dispatch selects the least busy worker
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(20))]

    /// Shortest-queue dispatch
    ///
    /// For any total number of events dispatched to a 3-worker pool where
    /// workers do NOT consume events (queue_len accumulates), the dispatch
    /// distributes events evenly with lowest-index tie-breaking.
    ///
    /// After N dispatches with no consumption:
    /// - Each worker has either floor(N/3) or ceil(N/3) events.
    /// - Workers with ceil(N/3) events have lower indices than those with
    ///   floor(N/3), verifying lowest-index tie-breaking.
    #[test]
    fn shortest_queue_dispatch_selects_least_busy_worker(
        q0 in 0u64..100,
        q1 in 0u64..100,
        q2 in 0u64..100,
    ) {
        let total = (q0 + q1 + q2) as usize;
        if total == 0 {
            // Nothing to dispatch — property holds vacuously.
            return Ok(());
        }

        let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();

        // Track per-worker event counts. Workers do NOT decrement queue_len,
        // so it accumulates — this lets us verify shortest-queue selection.
        let worker_counts: Vec<Arc<AtomicU64>> = (0..3)
            .map(|_| Arc::new(AtomicU64::new(0)))
            .collect();
        let wc_clone = worker_counts.clone();

        let mut pool = WorkerPool::new(3, action_tx, move |index, rx, _queue_len, _sender, _pending| {
            let wc = Arc::clone(&wc_clone[index]);
            std::thread::spawn(move || {
                loop {
                    match rx.recv() {
                        Ok(WorkerMessage::Event(_)) => {
                            wc.fetch_add(1, Ordering::SeqCst);
                        }
                        Ok(WorkerMessage::Flush(_)) => {}
                        Ok(WorkerMessage::EndTyping | WorkerMessage::PointerPressed)
                    | Ok(WorkerMessage::EndScroll(_))
                            | Ok(WorkerMessage::UnrecordedKey { .. }
                            | WorkerMessage::AccentsNotKnown
                            | WorkerMessage::MarkDropTarget(_))
                            | Ok(WorkerMessage::LookAtFocus)
                            | Ok(WorkerMessage::DescribeFocus { .. }) => {}
                        Ok(WorkerMessage::Shutdown) => break,
                        Err(_) => break,
                    }
                }
            })
        });

        // Dispatch `total` Click events (non-sticky, uses shortest-queue).
        for _ in 0..total {
            pool.dispatch(make_raw_event(RawEventType::Click, 0));
        }

        // Give workers time to receive all events.
        std::thread::sleep(std::time::Duration::from_millis(50));

        let counts: [u64; 3] = [
            worker_counts[0].load(Ordering::SeqCst),
            worker_counts[1].load(Ordering::SeqCst),
            worker_counts[2].load(Ordering::SeqCst),
        ];

        // Verify total is correct.
        prop_assert_eq!(
            counts[0] + counts[1] + counts[2],
            total as u64,
            "total events dispatched should be {}, got {}",
            total,
            counts[0] + counts[1] + counts[2]
        );

        let base = (total / 3) as u64;

        // Each worker should have either `base` or `base+1` events.
        for (i, &count) in counts.iter().enumerate() {
            prop_assert!(
                count == base || count == base + 1,
                "worker {} has {} events, expected {} or {} (total={})",
                i, count, base, base + 1, total
            );
        }

        // Verify tie-breaking: workers with more events (base+1) should
        // have lower indices than workers with fewer events (base).
        for i in 0..3 {
            for j in (i + 1)..3 {
                prop_assert!(
                    counts[i] >= counts[j],
                    "worker {} has fewer events ({}) than worker {} ({}) — \
                     violates lowest-index tie-breaking",
                    i, counts[i], j, counts[j]
                );
            }
        }

        pool.shutdown();
    }
}

// ---------------------------------------------------------------------------
// Sticky selection routing
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(20))]

    /// Selection routing
    ///
    /// Every selection event in one window reaches one worker.
    #[test]
    fn selections_in_one_window_reach_one_worker(
        window_handle in 1i64..10000,
        clicks_between in proptest::collection::vec(proptest::bool::ANY, 2..50),
    ) {
        let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
        let worker_counts: Vec<Arc<AtomicU64>> =
            (0..3).map(|_| Arc::new(AtomicU64::new(0))).collect();
        let wc_clone = worker_counts.clone();

        let mut pool = WorkerPool::new(3, action_tx, move |index, rx, _queue_len, _sender, _pending| {
            let selection = wc_clone[index].clone();
            std::thread::spawn(move || {
                loop {
                    match rx.recv() {
                        Ok(WorkerMessage::Event(raw)) => {
                            if matches!(raw.event_type, RawEventType::Selection) {
                                selection.fetch_add(1, Ordering::SeqCst);
                            }
                        }
                        Ok(WorkerMessage::Shutdown) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
            })
        });

        // Selections in one window, clicks in another between some of them
        // so the queue lengths keep moving.
        for click_between in &clicks_between {
            pool.dispatch(make_raw_event(RawEventType::Selection, window_handle));
            if *click_between {
                pool.dispatch(make_raw_event(RawEventType::Click, window_handle + 1));
            }
        }

        // Give workers time to receive.
        std::thread::sleep(std::time::Duration::from_millis(50));

        let counts: Vec<u64> = worker_counts
            .iter()
            .map(|c| c.load(Ordering::SeqCst))
            .collect();
        let total: u64 = counts.iter().sum();
        prop_assert_eq!(total, clicks_between.len() as u64, "every selection event should arrive");
        let receiving = counts.iter().filter(|c| **c > 0).count();
        prop_assert!(
            receiving <= 1,
            "expected one worker to receive every selection event, got {:?}",
            counts
        );

        pool.shutdown();
    }
}

// ---------------------------------------------------------------------------
// Drag pair routing to same worker
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(20))]

    /// Drag pair routing
    ///
    /// For any drag event, both the DragStart and Drop RawEvents are
    /// dispatched to the same worker index.
    #[test]
    fn drag_pair_routed_to_same_worker(
        src_x in -10000i32..10000,
        src_y in -10000i32..10000,
        dst_x in -10000i32..10000,
        dst_y in -10000i32..10000,
        window_handle in 1i64..10000,
    ) {
        let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();

        // Track which worker receives DragStart and Drop events.
        let worker_events: Vec<Arc<std::sync::Mutex<Vec<String>>>> = (0..3)
            .map(|_| Arc::new(std::sync::Mutex::new(Vec::new())))
            .collect();
        let we_clone = worker_events.clone();

        let mut pool = WorkerPool::new(3, action_tx, move |index, rx, _queue_len, _sender, _pending| {
            let events = Arc::clone(&we_clone[index]);
            std::thread::spawn(move || {
                loop {
                    match rx.recv() {
                        Ok(WorkerMessage::Event(raw)) => {
                            let event_name = match &raw.event_type {
                                RawEventType::DragStart { .. } => "DragStart",
                                RawEventType::Drop { .. } => "Drop",
                                _ => "Other",
                            };
                            events.lock().unwrap().push(event_name.to_string());
                        }
                        Ok(WorkerMessage::Flush(_)) => {}
                        Ok(WorkerMessage::EndTyping | WorkerMessage::PointerPressed)
                    | Ok(WorkerMessage::EndScroll(_))
                            | Ok(WorkerMessage::UnrecordedKey { .. }
                            | WorkerMessage::AccentsNotKnown
                            | WorkerMessage::MarkDropTarget(_))
                            | Ok(WorkerMessage::LookAtFocus)
                            | Ok(WorkerMessage::DescribeFocus { .. }) => {}
                        Ok(WorkerMessage::Shutdown) => break,
                        Err(_) => break,
                    }
                }
            })
        });

        // Dispatch a DragStart followed by a Drop.
        let drag_start = RawEvent {
            event_type: RawEventType::DragStart {
                source_coords: (src_x, src_y),
            },
            sequence_id: 1,
            timestamp: 1000,
            screen_x: src_x,
            screen_y: src_y,
            window_handle,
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
        };

        let drop_event = RawEvent {
            event_type: RawEventType::Drop {
                source_coords: Some((src_x, src_y)),
            },
            sequence_id: 2,
            timestamp: 1001,
            screen_x: dst_x,
            screen_y: dst_y,
            window_handle,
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
        };

        pool.dispatch(drag_start);
        pool.dispatch(drop_event);

        // Give workers time to receive.
        std::thread::sleep(std::time::Duration::from_millis(50));

        // Find which worker got DragStart and which got Drop.
        let mut drag_start_idx: Option<usize> = None;
        let mut drop_idx: Option<usize> = None;

        for (i, events) in worker_events.iter().enumerate() {
            let evts = events.lock().unwrap();
            for evt in evts.iter() {
                if evt == "DragStart" {
                    drag_start_idx = Some(i);
                }
                if evt == "Drop" {
                    drop_idx = Some(i);
                }
            }
        }

        prop_assert!(
            drag_start_idx.is_some(),
            "DragStart event was not received by any worker"
        );
        prop_assert!(
            drop_idx.is_some(),
            "Drop event was not received by any worker"
        );

        prop_assert_eq!(
            drag_start_idx.unwrap(),
            drop_idx.unwrap(),
            "DragStart went to worker {} but Drop went to worker {} — \
             both should go to the same worker",
            drag_start_idx.unwrap(),
            drop_idx.unwrap()
        );

        pool.shutdown();
    }
}

// ---------------------------------------------------------------------------
// Mock AccessibilityBackend for worker_loop tests
// ---------------------------------------------------------------------------

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::AtomicU32;
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use docent_desktop_lib::capture::timing::{
    FOREGROUND_CORRELATION_MS, WINDOW_LIFECYCLE_CORRELATION_MS,
};
use docent_desktop_lib::capture::worker_pool::{
    dispatch_introducing, focus_names_a_part, key_number_param, selection_params, shown_on_screen,
    worker_loop, worker_loop_with_timings, AccessibilityBackend, AltAlone, AtDestroy,
    ContextIntroductions, ControlLook, ControlNature, IntroductionsKept, LeftBehind, OpenedWindow,
    PartFocusNote, PendingBuffers, PendingComposition, ScrollPosition, SelectionControl,
    WindowOpens, FOCUS_EPOCH_PERSON_STEP, KEY_IN_OPEN_MENU, KEY_PRESSED_ALONE,
    VALUE_CHANGE_COMMITS_COMPOSITION, VALUE_CHANGE_WITH_NO_KEY,
};
use docent_desktop_lib::capture::{
    ActionPayload, CaptureError, CaptureMode, ElementDescription, Modifiers, WindowRect,
};

/// A mock accessibility backend for testing the worker_loop.
///
/// Returns fixed element descriptions. For type coalescing tests, the
/// `focused_values` queue provides a sequence of text values that
/// `focused_element()` returns on successive calls.
struct MockBackend {
    /// Queue of text values for `focused_element()`. When empty, falls back
    /// to `default_text`.
    focused_values: Arc<Mutex<VecDeque<String>>>,
    /// Default text value when `focused_values` is exhausted.
    default_text: String,
    /// Fixed element selector returned by all element queries.
    selector: String,
    /// The focused-element and layout questions put to the backend, in the
    /// order they came.
    asked: Arc<Mutex<Vec<&'static str>>>,
    /// The scroll container this backend reads at any point, if any.
    scroll_position: Option<ScrollPosition>,
    /// The points the scroll position was read at, in the order asked.
    scroll_points: Arc<Mutex<Vec<(i32, i32)>>>,
}

impl MockBackend {
    fn new() -> Self {
        Self {
            focused_values: Arc::new(Mutex::new(VecDeque::new())),
            default_text: "hello".to_string(),
            selector: "Edit#input1".to_string(),
            asked: Arc::new(Mutex::new(Vec::new())),
            scroll_position: None,
            scroll_points: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// Create a mock backend with a queue of focused element text values.
    fn with_focused_values(values: Vec<String>) -> Self {
        Self {
            focused_values: Arc::new(Mutex::new(VecDeque::from(values))),
            default_text: "default".to_string(),
            selector: "Edit#input1".to_string(),
            asked: Arc::new(Mutex::new(Vec::new())),
            scroll_position: None,
            scroll_points: Arc::new(Mutex::new(Vec::new())),
        }
    }
}

impl AccessibilityBackend for MockBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }

    /// A stand-in for the Danish layout: its key right of 0 gives `+`.
    fn key_value(&self, layout: i64, key_code: u32, _held: Held) -> u32 {
        self.asked.lock().unwrap().push("layout");
        if layout == DANISH_TEST_LAYOUT && key_code == 0xBB {
            answer_param(Some(LayoutAnswer::Char('+')))
        } else if layout == AX_KEY_TEST_LAYOUT && key_code == 0xE1 {
            answer_param(Some(LayoutAnswer::Char('x')))
        } else if layout == DANISH_TEST_LAYOUT {
            answer_param(Some(LayoutAnswer::Nothing))
        } else {
            0
        }
    }

    fn cleanup(&mut self) {}

    fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
        Some(ElementDescription {
            tag: "Button".to_string(),
            id: Some("btn1".to_string()),
            name: Some("Click Me".to_string()),
            role: Some("button".to_string()),
            element_type: None,
            text: None,
            selector: self.selector.clone(),
            ..Default::default()
        })
    }

    fn focused_element(&self) -> Option<ElementDescription> {
        self.asked.lock().unwrap().push("focused element");
        let text = {
            let mut vals = self.focused_values.lock().unwrap();
            if let Some(v) = vals.pop_front() {
                v
            } else {
                self.default_text.clone()
            }
        };
        Some(ElementDescription {
            tag: "Edit".to_string(),
            id: Some("input1".to_string()),
            name: Some("Text Field".to_string()),
            role: Some("editable text".to_string()),
            element_type: None,
            text: Some(text.clone()),
            value: Some(text),
            selector: self.selector.clone(),
            ..Default::default()
        })
    }

    fn window_title(&self, _window_handle: i64) -> String {
        "Test Window".to_string()
    }

    fn process_name(&self, _window_handle: i64) -> String {
        "test.exe".to_string()
    }

    fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
        None
    }

    fn root_window_handle(&self, window_handle: i64) -> i64 {
        window_handle
    }

    fn window_rect(&self, _window_handle: i64) -> Option<docent_desktop_lib::capture::WindowRect> {
        // Deliberately NOT at the origin: at (0,0) screen coordinates and
        // window-relative coordinates coincide, so any coordinate-space bug is
        // invisible to every assertion written against this mock (issue #141).
        Some(docent_desktop_lib::capture::WindowRect {
            x: 100,
            y: 50,
            width: 1920,
            height: 1080,
        })
    }

    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        None
    }

    fn scroll_position_at_point(&self, x: i32, y: i32) -> Option<ScrollPosition> {
        self.scroll_points.lock().unwrap().push((x, y));
        self.scroll_position.clone()
    }
}

/// Helper: spawn a worker_loop in a background thread and return the channels
/// and handles needed to interact with it.
struct WorkerTestHarness {
    pending: Arc<Mutex<PendingBuffers>>,
    event_tx: mpsc::Sender<WorkerMessage>,
    action_rx: mpsc::Receiver<ActionEvent>,
    _queue_len: Arc<AtomicU64>,
    _excluded_pid: Arc<AtomicU32>,
    thread: Option<thread::JoinHandle<()>>,
}

impl WorkerTestHarness {
    fn new(backend: impl AccessibilityBackend) -> Self {
        Self::timed(
            backend,
            docent_desktop_lib::capture::timing_lines::Timings::off(),
        )
    }

    /// A worker whose timings are kept in `timings`.
    fn timed(
        backend: impl AccessibilityBackend,
        timings: docent_desktop_lib::capture::timing_lines::Timings,
    ) -> Self {
        Self::timed_after(backend, timings, |_| {})
    }

    /// A worker whose timings are kept in `timings`, started once `before`
    /// has sent it what waits in its queue as it starts.
    fn timed_after(
        backend: impl AccessibilityBackend,
        timings: docent_desktop_lib::capture::timing_lines::Timings,
        before: impl FnOnce(&Self),
    ) -> Self {
        let (event_tx, event_rx) = mpsc::channel::<WorkerMessage>();
        let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
        let queue_len = Arc::new(AtomicU64::new(0));
        let excluded_pid = Arc::new(AtomicU32::new(0));

        let ql = Arc::clone(&queue_len);
        let ep = Arc::clone(&excluded_pid);

        let pending = Arc::new(Mutex::new(PendingBuffers::default()));
        let worker_pending = Arc::clone(&pending);
        let mut harness = Self {
            pending: Arc::clone(&pending),
            event_tx,
            action_rx,
            _queue_len: Arc::clone(&queue_len),
            _excluded_pid: excluded_pid,
            thread: None,
        };
        before(&harness);
        harness.thread = Some(thread::spawn(move || {
            worker_loop_with_timings(
                0,
                backend,
                event_rx,
                ql,
                action_tx,
                ep,
                worker_pending,
                None,
                timings,
            );
        }));
        harness
    }

    /// Send a raw event to the worker.
    fn send_event(&self, event: RawEvent) {
        self._queue_len.fetch_add(1, Ordering::SeqCst);
        self.event_tx
            .send(WorkerMessage::Event(Box::new(event)))
            .unwrap();
    }

    /// Wait until the worker has handled every event sent before this call, so
    /// that a change the test makes after it reaches only the events sent
    /// after it. A look at the focus is sent behind those events, and the
    /// worker's ask for the focused control (`focus_looks`), which in a case
    /// with no control only that look makes, shows it was handled.
    fn settled(&self, controls: &Arc<Mutex<Controls>>) {
        let before = controls.lock().unwrap().focus_looks;
        self.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
        for _ in 0..1000 {
            if controls.lock().unwrap().focus_looks > before {
                return;
            }
            thread::sleep(Duration::from_millis(5));
        }
        panic!("the worker did not get to the look at the focus");
    }

    /// Put completed key actions into the worker's held buffer, as keystrokes
    /// buffered a moment ago would sit there.
    fn seed_pending_keys(&self, keys: Vec<ActionEvent>) {
        let mut buffers = self.pending.lock().unwrap();
        buffers.pending_keys = keys;
        buffers.pending_keys_last_timestamp = now_ms();
    }

    /// Send a commit flush marker (docent#298) and return the acknowledging
    /// worker index. Does NOT terminate the worker.
    fn flush(&self) -> usize {
        let (ack_tx, ack_rx) = mpsc::channel::<usize>();
        self.event_tx.send(WorkerMessage::Flush(ack_tx)).unwrap();
        ack_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("worker did not acknowledge flush")
    }

    /// Drain the action events currently available, waiting briefly for each.
    fn drain_actions(&self) -> Vec<ActionEvent> {
        let mut events = Vec::new();
        while let Ok(evt) = self.action_rx.recv_timeout(Duration::from_millis(200)) {
            events.push(evt);
        }
        events
    }

    /// Send shutdown and join the worker thread.
    fn shutdown(mut self) -> Vec<ActionEvent> {
        let _ = self.event_tx.send(WorkerMessage::Shutdown);
        if let Some(handle) = self.thread.take() {
            handle.join().unwrap();
        }
        // Collect all action events.
        let mut events = Vec::new();
        while let Ok(evt) = self.action_rx.try_recv() {
            events.push(evt);
        }
        events
    }
}

// ---------------------------------------------------------------------------
// Sequence_id preservation from RawEvent to ActionEvent
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(20))]

    /// Sequence_id preservation
    ///
    /// For any RawEvent with a given sequence_id processed by a worker,
    /// the resulting ActionEvent carries the same sequence_id value.
    #[test]
    fn sequence_id_preserved_from_raw_to_action(
        seq_id in 1u64..100000,
        event_type_idx in 0u8..3,
    ) {
        let event_type = match event_type_idx {
            0 => RawEventType::Click,
            1 => RawEventType::Foreground,
            _ => RawEventType::Selection,
        };

        let raw = RawEvent {
            event_type,
            sequence_id: seq_id,
            timestamp: 1000,
            screen_x: 100,
            screen_y: 200,
            window_handle: 12345,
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
        };

        let harness = WorkerTestHarness::new(MockBackend::new());
        harness.send_event(raw);

        // Give the worker time to process.
        thread::sleep(Duration::from_millis(100));

        let remaining = harness.shutdown();

        // We should have at least one action event.
        prop_assert!(
            !remaining.is_empty(),
            "expected at least one ActionEvent, got none"
        );

        // The first event should carry the same sequence_id.
        let first = &remaining[0];
        prop_assert_eq!(
            first.sequence_id,
            Some(seq_id),
            "ActionEvent sequence_id should be Some({}), got {:?}",
            seq_id,
            first.sequence_id
        );
    }
}

// ---------------------------------------------------------------------------
// Type event coalescing produces one event per keystroke sequence
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(10))]

    /// Type coalescing
    ///
    /// For any sequence of value-change events for the same element, the
    /// worker emits exactly one `type` ActionEvent with the final value,
    /// when the typing ends (here at the stop).
    #[test]
    fn type_coalescing_produces_one_event_per_keystroke_sequence(
        keystroke_count in 2usize..20,
    ) {
        // Build a sequence of incrementally typed values: "a", "ab", "abc", ...
        let values: Vec<String> = (0..keystroke_count)
            .map(|i| {
                (0..=i)
                    .map(|j| (b'a' + (j % 26) as u8) as char)
                    .collect::<String>()
            })
            .collect();

        let final_value = values.last().unwrap().clone();

        let backend = MockBackend::with_focused_values(values);
        let harness = WorkerTestHarness::new(backend);

        // Send value-change events with the same timestamp base.
        let base_ts = 10000u64;
        for i in 0..keystroke_count {
            let raw = RawEvent {
                event_type: RawEventType::ValueChange,
                sequence_id: (i + 1) as u64,
                timestamp: base_ts + (i as u64 * 10),
                screen_x: 0,
                screen_y: 0,
                window_handle: 100,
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
            };
            harness.send_event(raw);
        }

        // Longer than any pause rule: no pause writes the type.
        thread::sleep(Duration::from_millis(700));

        let events = harness.shutdown();

        // Filter to only Type events.
        let type_events: Vec<&ActionEvent> = events
            .iter()
            .filter(|e| matches!(e.payload, ActionPayload::Type { .. }))
            .collect();

        prop_assert_eq!(
            type_events.len(),
            1,
            "expected exactly 1 type event, got {} (total events: {})",
            type_events.len(),
            events.len()
        );

        // Verify the final value.
        if let ActionPayload::Type { ref value, .. } = type_events[0].payload {
            prop_assert_eq!(
                value,
                &final_value,
                "type event value should be '{}', got '{}'",
                final_value,
                value
            );
        } else {
            prop_assert!(false, "expected Type payload");
        }
    }
}

// ---------------------------------------------------------------------------
// Pending type event is flushed before a context switch
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(10))]

    /// Flush on context change
    ///
    /// When a worker has a pending type event and receives a foreground
    /// event, the type event is emitted before the context_switch event, and
    /// the type event's sequence_id is lower.
    #[test]
    fn pending_type_flushed_before_context_change(
        value_change_count in 1usize..5,
    ) {
        // Build values for the value-change sequence.
        let values: Vec<String> = (0..value_change_count)
            .map(|i| format!("val_{}", i + 1))
            .collect();
        let final_value = values.last().unwrap().clone();

        let backend = MockBackend::with_focused_values(values.clone());
        let harness = WorkerTestHarness::new(backend);

        let base_ts = 10000u64;
        let type_seq_start = 1u64;

        // Send the value-change events of one field's typing.
        for i in 0..value_change_count {
            let raw = RawEvent {
                event_type: RawEventType::ValueChange,
                sequence_id: type_seq_start + i as u64,
                timestamp: base_ts + (i as u64 * 10),
                screen_x: 0,
                screen_y: 0,
                window_handle: 100,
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
            };
            harness.send_event(raw);
        }

        // Small delay to ensure value-change events are processed.
        thread::sleep(Duration::from_millis(100));

        // Now send the context-change event.
        let context_seq = type_seq_start + value_change_count as u64;
        let context_event = RawEvent {
            event_type: RawEventType::Foreground,
            sequence_id: context_seq,
            timestamp: base_ts + 200,
            screen_x: 0,
            screen_y: 0,
            window_handle: 200, // Different window for foreground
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
        };
        harness.send_event(context_event);

        // Give worker time to process.
        thread::sleep(Duration::from_millis(200));

        let events = harness.shutdown();

        // Find the type event and the context event.
        let type_idx = events.iter().position(|e| {
            matches!(e.payload, ActionPayload::Type { .. })
        });
        let context_idx = events.iter().position(|e| {
            matches!(
                e.payload,
                ActionPayload::ContextSwitch { .. }
            )
        });

        prop_assert!(
            type_idx.is_some(),
            "expected a Type event to be emitted (events: {:?})",
            events.iter().map(|e| format!("{:?}", e.payload)).collect::<Vec<_>>()
        );
        prop_assert!(
            context_idx.is_some(),
            "expected a ContextSwitch event to be emitted"
        );

        let ti = type_idx.unwrap();
        let ci = context_idx.unwrap();

        // Type event must come before the context event.
        prop_assert!(
            ti < ci,
            "type event (index {}) should come before context event (index {})",
            ti,
            ci
        );

        // Type event's sequence_id should be lower than context event's.
        let type_seq = events[ti].sequence_id.unwrap_or(0);
        let ctx_seq = events[ci].sequence_id.unwrap_or(0);
        prop_assert!(
            type_seq < ctx_seq,
            "type event sequence_id ({}) should be less than context event sequence_id ({})",
            type_seq,
            ctx_seq
        );

        // Verify the type event has the final value.
        if let ActionPayload::Type { ref value, .. } = events[ti].payload {
            prop_assert_eq!(
                value,
                &final_value,
                "type event value should be '{}', got '{}'",
                final_value,
                value
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Unit tests for worker failure handling
// ---------------------------------------------------------------------------

/// Test: simulate worker panic, verify pool respawns the dead worker and
/// redistributes events to surviving workers while the respawn happens.
/// Note: the first send to a worker that will panic succeeds (the worker
/// panics after receiving the event). The failure is detected on the next
/// dispatch attempt to that worker's channel.
#[test]
fn worker_panic_respawns_and_redistributes() {
    let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();

    // Track how many times each worker index has been spawned.
    let spawn_counts: Vec<Arc<AtomicU64>> = (0..3).map(|_| Arc::new(AtomicU64::new(0))).collect();
    let sc_clone = spawn_counts.clone();

    let worker_counts: Vec<Arc<AtomicU64>> = (0..3).map(|_| Arc::new(AtomicU64::new(0))).collect();
    let wc_clone = worker_counts.clone();

    let mut pool = WorkerPool::new(
        3,
        action_tx,
        move |index, rx, _queue_len, _sender, _pending| {
            let wc = Arc::clone(&wc_clone[index]);
            let sc = Arc::clone(&sc_clone[index]);
            let generation = sc.fetch_add(1, Ordering::SeqCst);
            std::thread::spawn(move || {
                loop {
                    match rx.recv() {
                        Ok(WorkerMessage::Event(_)) => {
                            if index == 0 && generation == 0 {
                                // First-generation worker 0 panics on first event.
                                panic!("simulated worker 0 panic");
                            }
                            wc.fetch_add(1, Ordering::SeqCst);
                        }
                        Ok(WorkerMessage::Flush(_)) => {}
                        Ok(WorkerMessage::EndTyping | WorkerMessage::PointerPressed)
                        | Ok(WorkerMessage::EndScroll(_))
                        | Ok(
                            WorkerMessage::UnrecordedKey { .. }
                            | WorkerMessage::AccentsNotKnown
                            | WorkerMessage::MarkDropTarget(_),
                        )
                        | Ok(WorkerMessage::LookAtFocus)
                        | Ok(WorkerMessage::DescribeFocus { .. }) => {}
                        Ok(WorkerMessage::Shutdown) => break,
                        Err(_) => break,
                    }
                }
            })
        },
    );

    // Dispatch one event to worker 0 (send succeeds, worker panics after recv).
    pool.dispatch(make_raw_event(RawEventType::Click, 0));
    // Give worker 0 time to panic and drop its receiver.
    thread::sleep(Duration::from_millis(100));

    // Dispatch more events. The next attempt to send to worker 0 will fail,
    // triggering a respawn. The event is retried on the fresh worker 0.
    for _ in 0..12 {
        pool.dispatch(make_raw_event(RawEventType::Click, 0));
    }

    thread::sleep(Duration::from_millis(100));

    let count0 = worker_counts[0].load(Ordering::SeqCst);
    let count1 = worker_counts[1].load(Ordering::SeqCst);
    let count2 = worker_counts[2].load(Ordering::SeqCst);

    // All 12 events should have been delivered across the workers.
    // (The first event that triggered the panic is lost — the worker panicked
    // while processing it. But all subsequent events are delivered.)
    assert_eq!(
        count0 + count1 + count2,
        12,
        "all 12 post-panic events should be delivered: w0={}, w1={}, w2={}",
        count0,
        count1,
        count2
    );

    // Worker 0 should have been spawned at least twice (original + respawn).
    assert!(
        spawn_counts[0].load(Ordering::SeqCst) >= 2,
        "worker 0 should have been respawned"
    );

    pool.shutdown();
}

/// Test: workers that keep panicking get respawned, and shutdown still
/// completes cleanly without hanging.
#[test]
fn repeatedly_failing_workers_get_respawned_and_shutdown_completes() {
    let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();

    let spawn_total = Arc::new(AtomicU64::new(0));
    let st_clone = spawn_total.clone();

    // Track when workers have panicked so we know they're dead.
    let panicked_count = Arc::new(AtomicU64::new(0));
    let pc_clone = panicked_count.clone();

    let mut pool = WorkerPool::new(
        3,
        action_tx,
        move |_index, rx, _queue_len, _sender, _pending| {
            st_clone.fetch_add(1, Ordering::SeqCst);
            let pc = pc_clone.clone();
            std::thread::spawn(move || {
                // Each worker panics on first event, but handles Shutdown cleanly.
                match rx.recv() {
                    Ok(WorkerMessage::Event(_)) => {
                        pc.fetch_add(1, Ordering::SeqCst);
                        panic!("simulated worker panic");
                    }
                    Ok(WorkerMessage::Flush(_)) => {}
                    Ok(WorkerMessage::EndTyping | WorkerMessage::PointerPressed)
                    | Ok(WorkerMessage::EndScroll(_))
                    | Ok(
                        WorkerMessage::UnrecordedKey { .. }
                        | WorkerMessage::AccentsNotKnown
                        | WorkerMessage::MarkDropTarget(_),
                    )
                    | Ok(WorkerMessage::LookAtFocus)
                    | Ok(WorkerMessage::DescribeFocus { .. }) => {}
                    Ok(WorkerMessage::Shutdown) => {}
                    Err(_) => {}
                }
            })
        },
    );

    // Initial spawn: 3 workers.
    assert_eq!(spawn_total.load(Ordering::SeqCst), 3);

    // Dispatch events to trigger panics. The first send to each worker
    // succeeds (worker panics after recv). The failure is detected on the
    // next send attempt, which triggers a respawn.
    // Round 1: send 3 events (one to each worker, all succeed, all panic).
    for _ in 0..3 {
        pool.dispatch(make_raw_event(RawEventType::Click, 0));
    }

    // Wait until all 3 workers have actually panicked (not just a fixed sleep).
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while panicked_count.load(Ordering::SeqCst) < 3 {
        if std::time::Instant::now() > deadline {
            panic!(
                "Timed out waiting for workers to panic. Only {} of 3 panicked.",
                panicked_count.load(Ordering::SeqCst)
            );
        }
        thread::sleep(Duration::from_millis(10));
    }

    // Round 2: repeatedly dispatch events until respawns are detected.
    // The pool detects dead workers when send() fails (receiver dropped after
    // thread termination). On fast machines this is immediate; on slow CI
    // runners the thread teardown takes longer.
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while spawn_total.load(Ordering::SeqCst) <= 3 {
        if std::time::Instant::now() > deadline {
            panic!(
                "Timed out waiting for respawns. Total spawns: {} (expected > 3)",
                spawn_total.load(Ordering::SeqCst)
            );
        }
        pool.dispatch(make_raw_event(RawEventType::Click, 0));
        thread::sleep(Duration::from_millis(50));
    }

    // Workers have been respawned (verified by the loop above).
    // Shutdown should complete without hanging.
    pool.shutdown();
}

/// Test: `max_sequence_id` returns 0 before any events dispatched.
#[test]
fn max_sequence_id_returns_zero_initially() {
    let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
    let pool = WorkerPool::new(
        1,
        action_tx,
        |_index, _rx, _queue_len, _sender, _pending| std::thread::spawn(|| {}),
    );

    assert_eq!(
        pool.max_sequence_id(),
        0,
        "max_sequence_id should be 0 before any events dispatched"
    );
}

/// Test: worker shutdown flushes pending type event.
#[test]
fn worker_shutdown_flushes_pending_type_event() {
    let values = vec!["h".to_string(), "he".to_string(), "hel".to_string()];
    let backend = MockBackend::with_focused_values(values);
    let harness = WorkerTestHarness::new(backend);

    // Send the value-change events of one field's typing.
    for i in 0..3 {
        let raw = RawEvent {
            event_type: RawEventType::ValueChange,
            sequence_id: (i + 1) as u64,
            timestamp: 10000 + (i as u64 * 10),
            screen_x: 0,
            screen_y: 0,
            window_handle: 100,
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
        };
        harness.send_event(raw);
    }

    // Small delay to ensure the events are processed.
    thread::sleep(Duration::from_millis(100));

    // The typing has not ended: the stop writes its type.
    let events = harness.shutdown();

    // There should be exactly one Type event with the final value.
    let type_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Type { .. }))
        .collect();

    assert_eq!(
        type_events.len(),
        1,
        "shutdown should flush exactly 1 pending type event, got {}",
        type_events.len()
    );

    if let ActionPayload::Type { ref value, .. } = type_events[0].payload {
        assert_eq!(
            value, "hel",
            "flushed type event should have final value 'hel', got '{}'",
            value
        );
    } else {
        panic!("expected Type payload");
    }
}

/// Regression: #238 — an entered value is written whole, however long; no
/// value is cut.
/// https://github.com/Arsarneq/docent/issues/238
#[test]
fn regression_238_a_typed_value_is_written_whole_whatever_its_length() {
    let values = vec!["h".to_string(), "x".repeat(150)];
    let backend = MockBackend::with_focused_values(values);
    let harness = WorkerTestHarness::new(backend);

    // Send the value-change events of one field's typing.
    for i in 0..2 {
        let raw = RawEvent {
            event_type: RawEventType::ValueChange,
            sequence_id: (i + 1) as u64,
            timestamp: 10000 + (i as u64 * 10),
            screen_x: 0,
            screen_y: 0,
            window_handle: 100,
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
        };
        harness.send_event(raw);
    }

    // Small delay to ensure the events are processed.
    thread::sleep(Duration::from_millis(100));

    // The typing has not ended: the stop writes its type.
    let events = harness.shutdown();

    // There should be exactly one Type event with the final value.
    let type_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Type { .. }))
        .collect();

    assert_eq!(
        type_events.len(),
        1,
        "shutdown should flush exactly 1 pending type event, got {}",
        type_events.len()
    );

    let json = serde_json::to_value(&type_events[0].payload).unwrap();
    assert_eq!(json["value"], "x".repeat(150));
    assert!(json.get("truncated").is_none());
    assert!(json.get("original_length").is_none());
}

/// Regression: #298 — a commit flush drains buffered actions mid-capture, and
/// the worker keeps running afterwards (contrast Shutdown, which drains + exits).
/// https://github.com/Arsarneq/docent/issues/298
#[test]
fn regression_298_flush_drains_pending_and_worker_continues() {
    let values = vec!["h".to_string(), "he".to_string(), "hel".to_string()];
    let harness = WorkerTestHarness::new(MockBackend::with_focused_values(values));

    // Hold a pending type: value changes of a typing that has not ended.
    for i in 0..3 {
        harness.send_event(RawEvent {
            event_type: RawEventType::ValueChange,
            sequence_id: (i + 1) as u64,
            timestamp: 10_000 + (i as u64 * 10),
            screen_x: 0,
            screen_y: 0,
            window_handle: 100,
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
        });
    }
    thread::sleep(Duration::from_millis(50)); // processed, the type held

    // The flush writes the held type, and the worker acknowledges.
    let acked = harness.flush();
    assert_eq!(acked, 0, "the single worker (index 0) should acknowledge");

    let after_flush = harness.drain_actions();
    let type_events: Vec<&ActionEvent> = after_flush
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Type { .. }))
        .collect();
    assert_eq!(
        type_events.len(),
        1,
        "flush should drain exactly one pending type event, got {}",
        type_events.len()
    );
    if let ActionPayload::Type { ref value, .. } = type_events[0].payload {
        assert_eq!(value, "hel", "flushed type should carry the final value");
    } else {
        panic!("expected a Type payload");
    }

    // The worker did NOT exit on the flush: a subsequent event still produces an
    // action (Shutdown would have broken the loop here).
    harness.send_event(RawEvent {
        event_type: RawEventType::Click,
        sequence_id: 4,
        timestamp: 20_000,
        screen_x: 100,
        screen_y: 200,
        window_handle: 100,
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
    });
    let after_click = harness.drain_actions();
    assert!(
        after_click
            .iter()
            .any(|e| matches!(e.payload, ActionPayload::Click { .. })),
        "worker should keep processing after a flush (expected a Click action)"
    );

    let _ = harness.shutdown();
}

/// Regression: #298 — `flush_all` fans the flush to every live worker, drains
/// their buffers into the action stream, emits exactly one `BarrierComplete`
/// sentinel LAST (carrying the barrier id), and reports no wedged workers when
/// all respond.
/// https://github.com/Arsarneq/docent/issues/298
#[test]
fn regression_298_flush_all_drains_workers_and_emits_sentinel_last() {
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    let mut pool = WorkerPool::new(3, action_tx, |index, rx, queue_len, sender, pending| {
        thread::spawn(move || {
            let ep = Arc::new(AtomicU32::new(0));
            let backend = MockBackend::with_focused_values(vec![
                "a".to_string(),
                "ab".to_string(),
                "abc".to_string(),
            ]);
            worker_loop(index, backend, rx, queue_len, sender, ep, pending, None);
        })
    });

    // Buffer a pending type on one worker (value-changes for the same window are
    // sticky-routed to a single worker).
    for i in 0..3 {
        pool.dispatch(RawEvent {
            event_type: RawEventType::ValueChange,
            sequence_id: (i + 1) as u64,
            timestamp: 10_000 + (i as u64 * 10),
            screen_x: 0,
            screen_y: 0,
            window_handle: 100,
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
        });
    }
    thread::sleep(Duration::from_millis(80)); // processed, the type held

    let wedged = pool.flush_all(7, Duration::from_secs(2));
    assert!(
        wedged.is_empty(),
        "no worker should be wedged, got {wedged:?}"
    );

    let mut events = Vec::new();
    while let Ok(evt) = action_rx.recv_timeout(Duration::from_millis(200)) {
        events.push(evt);
    }

    let sentinels: Vec<u64> = events
        .iter()
        .filter_map(|e| match e.payload {
            ActionPayload::BarrierComplete { barrier_id } => Some(barrier_id),
            _ => None,
        })
        .collect();
    assert_eq!(
        sentinels,
        vec![7],
        "exactly one sentinel carrying barrier_id 7"
    );
    assert!(
        matches!(
            events.last().unwrap().payload,
            ActionPayload::BarrierComplete { .. }
        ),
        "the sentinel must be the LAST event on the stream"
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e.payload, ActionPayload::Type { .. })),
        "the buffered type action should have been drained before the sentinel"
    );

    pool.shutdown();
}

/// A mock backend that panics when `element_at_point` is called with
/// specific "poison" coordinates, but works normally for all other events.
struct PoisonEventBackend {
    poison_x: i32,
    poison_y: i32,
}

impl AccessibilityBackend for PoisonEventBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }
    fn cleanup(&mut self) {}

    fn element_at_point(&self, x: i32, y: i32) -> Option<ElementDescription> {
        if x == self.poison_x && y == self.poison_y {
            panic!("poison event triggered panic in element_at_point");
        }
        Some(ElementDescription {
            tag: "Button".to_string(),
            id: Some("btn1".to_string()),
            name: Some("OK".to_string()),
            role: Some("button".to_string()),
            element_type: None,
            text: None,
            selector: "Button#btn1".to_string(),
            ..Default::default()
        })
    }

    fn focused_element(&self) -> Option<ElementDescription> {
        Some(ElementDescription {
            tag: "Edit".to_string(),
            id: Some("input1".to_string()),
            name: Some("Text Field".to_string()),
            role: Some("editable text".to_string()),
            element_type: None,
            text: Some("hello".to_string()),
            value: Some("hello".to_string()),
            selector: "Edit#input1".to_string(),
            ..Default::default()
        })
    }

    fn window_title(&self, _window_handle: i64) -> String {
        "Test".to_string()
    }
    fn process_name(&self, _window_handle: i64) -> String {
        "test.exe".to_string()
    }
    fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
        None
    }
    fn root_window_handle(&self, window_handle: i64) -> i64 {
        window_handle
    }
    fn window_rect(&self, _window_handle: i64) -> Option<docent_desktop_lib::capture::WindowRect> {
        // Non-origin for the same reason as MockBackend's rect: at (0,0) a
        // coordinate-space mix-up is invisible to assertions.
        Some(docent_desktop_lib::capture::WindowRect {
            x: 100,
            y: 50,
            width: 1920,
            height: 1080,
        })
    }
    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        None
    }
}

/// Test: a "poison event" that causes a panic in event processing does NOT
/// kill the worker. The worker catches the panic, drops that single event,
/// and continues processing subsequent events normally.
#[test]
fn poison_event_does_not_kill_worker() {
    let backend = PoisonEventBackend {
        poison_x: 666,
        poison_y: 666,
    };
    let harness = WorkerTestHarness::new(backend);

    // Send a normal click event.
    harness.send_event(RawEvent {
        event_type: RawEventType::Click,
        sequence_id: 1,
        timestamp: 1000,
        screen_x: 100,
        screen_y: 200,
        window_handle: 1,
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
    });

    // Send the poison event (will panic inside element_at_point).
    harness.send_event(RawEvent {
        event_type: RawEventType::Click,
        sequence_id: 2,
        timestamp: 1001,
        screen_x: 666,
        screen_y: 666,
        window_handle: 1,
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
    });

    // Send another normal click event after the poison.
    harness.send_event(RawEvent {
        event_type: RawEventType::Click,
        sequence_id: 3,
        timestamp: 1002,
        screen_x: 100,
        screen_y: 200,
        window_handle: 1,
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
    });

    // Give the worker time to process all three events.
    thread::sleep(Duration::from_millis(200));

    let events = harness.shutdown();

    // We should have exactly 2 Click events (seq 1 and 3).
    // The poison event (seq 2) was dropped after the panic was caught.
    let click_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .collect();

    assert_eq!(
        click_events.len(),
        2,
        "expected 2 click events (poison event dropped), got {}",
        click_events.len()
    );

    assert_eq!(click_events[0].sequence_id, Some(1));
    assert_eq!(click_events[1].sequence_id, Some(3));
}

// ---------------------------------------------------------------------------
// Locator pass-through (issues #138/#139)
// ---------------------------------------------------------------------------

/// A backend whose elements carry locator candidates and provider facts —
/// guards the pipeline against silently stripping them between the backend
/// and the emitted ActionEvent.
struct LocatorBackend;

fn locator_rich_element() -> ElementDescription {
    use docent_desktop_lib::capture::{LocatorEntry, LocatorMatch};
    ElementDescription {
        tag: "Edit".to_string(),
        id: Some("txtAmount".to_string()),
        name: Some("Amount".to_string()),
        role: Some("edit".to_string()),
        element_type: None,
        text: Some("100".to_string()),
        text_truncated: false,
        text_original_length: None,
        selector: "Window:App > Edit:Amount".to_string(),
        position_in_set: Some(2),
        size_of_set: Some(5),
        level: Some(1),
        framework_id: Some("WPF".to_string()),
        language: Some("da-DK".to_string()),
        locators: vec![
            LocatorEntry::AutomationId {
                value: "txtAmount".to_string(),
                stats: LocatorMatch {
                    match_count: Some(1),
                    match_index: Some(Some(0)),
                },
            },
            LocatorEntry::TreePath {
                value: "Window:App > Edit:Amount".to_string(),
            },
        ],
        // The backend emits no latency; the worker stamps it (docent#220).
        described_after_ms: None,
        ..Default::default()
    }
}

impl AccessibilityBackend for LocatorBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }
    fn cleanup(&mut self) {}
    fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
        Some(locator_rich_element())
    }
    fn focused_element(&self) -> Option<ElementDescription> {
        Some(locator_rich_element())
    }
    fn window_title(&self, _window_handle: i64) -> String {
        "App".to_string()
    }
    fn process_name(&self, _window_handle: i64) -> String {
        "test.exe".to_string()
    }
    fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
        None
    }
    fn root_window_handle(&self, window_handle: i64) -> i64 {
        window_handle
    }
    fn window_rect(&self, _window_handle: i64) -> Option<docent_desktop_lib::capture::WindowRect> {
        None
    }
    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        None
    }
}

/// Locator candidates and provider facts produced by the backend must reach
/// the emitted ActionEvent verbatim — nothing in the worker pipeline may
/// strip or rewrite them.
#[test]
fn locators_and_provider_facts_pass_through_the_pipeline_verbatim() {
    let harness = WorkerTestHarness::new(LocatorBackend);
    harness.send_event(RawEvent {
        event_type: RawEventType::Click,
        sequence_id: 1,
        timestamp: 1000,
        screen_x: 10,
        screen_y: 20,
        window_handle: 1,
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
    });

    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    let click = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .expect("expected a Click event");
    if let ActionPayload::Click { ref element, .. } = click.payload {
        // The describe-latency stamp is the ONE deliberate worker-side
        // mutation (docent#220) — everything else must ride verbatim.
        assert!(
            element.described_after_ms.is_some(),
            "dequeue-described element must carry the describe latency"
        );
        let mut unstamped = element.clone();
        unstamped.described_after_ms = None;
        assert_eq!(
            unstamped,
            locator_rich_element(),
            "element must pass through verbatim (modulo the latency stamp)"
        );
    } else {
        unreachable!("filtered to Click above");
    }
}

/// Pre-captured hook clicks were described at the input itself — the worker
/// must export that as a latency of exactly 0, and must not re-describe.
#[test]
fn pre_captured_click_exports_zero_describe_latency() {
    let harness = WorkerTestHarness::new(LocatorBackend);
    harness.send_event(RawEvent {
        event_type: RawEventType::Click,
        sequence_id: 1,
        timestamp: 1000,
        screen_x: 10,
        screen_y: 20,
        window_handle: 1,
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
        pre_captured_element: Some(locator_rich_element()),
        focus_epoch: 0,
        held: Vec::new(),
        window_title: None,
        window_at_input: None,
        file_dialog_at_input: None,
    });

    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    let click = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .expect("expected a Click event");
    if let ActionPayload::Click { ref element, .. } = click.payload {
        assert_eq!(
            element.described_after_ms,
            Some(0),
            "hook pre-captured elements are described at input time"
        );
    } else {
        unreachable!("filtered to Click above");
    }
}

/// Every action states the user's language preference as the platform lists
/// it when the action is built, and states null when the platform could not
/// be read.
#[test]
fn an_action_carries_the_platforms_preferred_languages() {
    let harness = WorkerTestHarness::new(LocatorBackend);
    harness.send_event(RawEvent {
        event_type: RawEventType::Click,
        sequence_id: 1,
        timestamp: 1000,
        screen_x: 10,
        screen_y: 20,
        window_handle: 1,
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
        pre_captured_element: Some(locator_rich_element()),
        focus_epoch: 0,
        held: Vec::new(),
        window_title: None,
        window_at_input: None,
        file_dialog_at_input: None,
    });

    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    let click = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .expect("expected a Click event");
    let expected = docent_desktop_lib::capture::language::preferred_languages();
    assert_eq!(click.preferred_languages, expected);
    let json = serde_json::to_value(click).unwrap();
    match expected {
        Some(languages) => assert_eq!(json["preferred_languages"], serde_json::json!(languages)),
        None => assert!(json["preferred_languages"].is_null()),
    }
    assert!(
        json.as_object()
            .unwrap()
            .contains_key("preferred_languages"),
        "the field is stated on every action, null included"
    );
}

/// A described element whose click downgrades to coordinate mode must shed
/// every element-identity claim (docent#220): coordinate mode records where
/// the user acted, and the schema documents locators as absent there.
#[test]
fn coordinate_downgrade_strips_locators_facts_and_latency() {
    struct WindowElementBackend;
    impl AccessibilityBackend for WindowElementBackend {
        fn init(&mut self) -> Result<(), CaptureError> {
            Ok(())
        }
        fn cleanup(&mut self) {}
        fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
            // A window background: real description, measured locators —
            // but tag "Window" downgrades the click to coordinate mode.
            Some(ElementDescription {
                tag: "Window".to_string(),
                ..locator_rich_element()
            })
        }
        fn focused_element(&self) -> Option<ElementDescription> {
            None
        }
        fn window_title(&self, _window_handle: i64) -> String {
            "App".to_string()
        }
        fn process_name(&self, _window_handle: i64) -> String {
            "test.exe".to_string()
        }
        fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
            None
        }
        fn root_window_handle(&self, window_handle: i64) -> i64 {
            window_handle
        }
        fn window_rect(
            &self,
            _window_handle: i64,
        ) -> Option<docent_desktop_lib::capture::WindowRect> {
            None
        }
        fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
            None
        }
    }

    let harness = WorkerTestHarness::new(WindowElementBackend);
    harness.send_event(RawEvent {
        event_type: RawEventType::Click,
        sequence_id: 1,
        timestamp: 1000,
        screen_x: 10,
        screen_y: 20,
        window_handle: 1,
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
    });

    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    let click = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .expect("expected a Click event");
    assert!(matches!(click.capture_mode, CaptureMode::Coordinate));
    if let ActionPayload::Click { ref element, .. } = click.payload {
        assert!(element.locators.is_empty(), "coordinate mode: no locators");
        assert_eq!(element.position_in_set, None);
        assert_eq!(element.size_of_set, None);
        assert_eq!(element.level, None);
        assert_eq!(element.framework_id, None);
        assert_eq!(element.language, None);
        assert_eq!(element.described_after_ms, None);
    } else {
        unreachable!("filtered to Click above");
    }
}

// ---------------------------------------------------------------------------
// context_open facts (issue #229)
// ---------------------------------------------------------------------------

/// context_open must carry the observed executable path as `source` and must
/// never fabricate an opener: the pipeline does not observe which window
/// caused the create, so `opener_context_id` is null — not a self-reference.
#[test]
fn context_open_carries_process_source_and_no_fabricated_opener() {
    let harness = WorkerTestHarness::new(LocatorBackend);
    harness.send_event(RawEvent {
        event_type: RawEventType::WindowCreate,
        sequence_id: 1,
        timestamp: 1000,
        screen_x: 0,
        screen_y: 0,
        window_handle: 42,
        process_id: 7,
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
    });

    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    let open = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::ContextOpen { .. }))
        .expect("expected a ContextOpen event");
    if let ActionPayload::ContextOpen {
        ref opener_context_id,
        ref source,
    } = open.payload
    {
        assert_eq!(
            *source,
            Some("test.exe".to_string()),
            "source must carry the observed executable path"
        );
        assert_eq!(
            *opener_context_id, None,
            "opener is not observed — null, never the window's own id"
        );
    } else {
        unreachable!("filtered to ContextOpen above");
    }
}

// ---------------------------------------------------------------------------
// Coordinate-space truth-lock (issue #141)
// ---------------------------------------------------------------------------

/// A backend that cannot resolve any element, forcing the coordinate-fallback
/// path, with its window deliberately NOT at the screen origin.
struct NoElementBackend;

impl AccessibilityBackend for NoElementBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }
    fn cleanup(&mut self) {}
    fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
        None
    }
    fn focused_element(&self) -> Option<ElementDescription> {
        None
    }
    fn window_title(&self, _window_handle: i64) -> String {
        "Plain Window".to_string()
    }
    fn process_name(&self, _window_handle: i64) -> String {
        "test.exe".to_string()
    }
    fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
        None
    }
    fn root_window_handle(&self, window_handle: i64) -> i64 {
        window_handle
    }
    fn window_rect(&self, _window_handle: i64) -> Option<docent_desktop_lib::capture::WindowRect> {
        Some(docent_desktop_lib::capture::WindowRect {
            x: 100,
            y: 50,
            width: 1920,
            height: 1080,
        })
    }
    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        None
    }
}

/// Truth-lock for the format's CURRENT coordinate semantics (issue #141):
/// with the window at a non-origin position, a coordinate-fallback click emits
/// the raw SCREEN point — identically in the action's `x`/`y` and in the
/// `coord:` selector — and never a window-relative one. If window-relative
/// values ever ship, they must arrive as new named fields; this test failing
/// on `x`/`y` or `coord:` means emitted meaning changed in place, which the
/// version classifier cannot see (`scripts/bump-schema.js` exists for that).
#[test]
fn coordinate_fallback_emits_screen_space_verbatim_for_non_origin_window() {
    use docent_desktop_lib::capture::CaptureMode;

    let harness = WorkerTestHarness::new(NoElementBackend);
    harness.send_event(RawEvent {
        event_type: RawEventType::Click,
        sequence_id: 1,
        timestamp: 1000,
        screen_x: 412,
        screen_y: 633,
        window_handle: 1,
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
    });

    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    let click = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .expect("expected a Click event from the coordinate-fallback path");

    assert_eq!(click.capture_mode, CaptureMode::Coordinate);
    assert_eq!(
        click.window_rect,
        Some(docent_desktop_lib::capture::WindowRect {
            x: 100,
            y: 50,
            width: 1920,
            height: 1080,
        }),
        "window_rect is carried verbatim (physical pixels)"
    );

    if let ActionPayload::Click {
        x, y, ref element, ..
    } = click.payload
    {
        // Screen space, verbatim: NOT (412-100, 633-50) = (312, 583).
        assert_eq!((x, y), (412.0, 633.0), "action x/y are raw screen values");
        assert_eq!(
            element.selector, "coord:412,633",
            "the coord: selector encodes the same raw screen point"
        );
        assert_eq!(element.tag, "unknown");
        assert_eq!(element.name.as_deref(), Some("Plain Window"));
    } else {
        unreachable!("filtered to Click above");
    }
}

// ---------------------------------------------------------------------------
// Additional unit tests for coverage gaps
// ---------------------------------------------------------------------------

/// Test: scroll accumulator flush on timeout — when the worker receives scroll
/// events and then no more events arrive, the periodic timeout flush emits
/// the accumulated scroll action.
#[test]
fn scroll_accumulator_flushes_on_timeout() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    // Send multiple scroll events (rapid, within debounce window).
    // Use current_timestamp so the debounce calculation works correctly.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;

    for i in 0..5 {
        let raw = RawEvent {
            event_type: RawEventType::Scroll,
            sequence_id: (i + 1) as u64,
            timestamp: now + (i as u64 * 20), // 20ms apart
            screen_x: 500,
            screen_y: 500,
            window_handle: 100,
            process_id: 1,
            key_code: 0,
            modifiers: (false, false, false, false),
            ctrl_alt_read: None,
            scroll_delta: 100.0, // Each scroll event has delta 100 (total 500 > 200 threshold)
            callback_params: [0, 0, 0, 0], // vertical scroll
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
        harness.send_event(raw);
    }

    // Wait for the scroll debounce (300ms) + recv_timeout (50ms) + margin.
    thread::sleep(Duration::from_millis(600));

    let events = harness.shutdown();

    // Should have at least one Scroll action event from the timeout flush.
    let scroll_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Scroll { .. }))
        .collect();

    assert!(
        !scroll_events.is_empty(),
        "expected at least 1 scroll event from timeout flush, got 0 (total events: {})",
        events.len()
    );
}

/// Test: scroll accumulator flush on shutdown — when the worker has pending
/// scroll events and receives Shutdown, the scroll is flushed.
#[test]
fn scroll_accumulator_flushes_on_shutdown() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    // Use current timestamp so the accumulator's debounce check works.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;

    // Send scroll events that exceed the threshold (total > 200 wheel-delta units).
    for i in 0..3 {
        let raw = RawEvent {
            event_type: RawEventType::Scroll,
            sequence_id: (i + 1) as u64,
            timestamp: now + (i as u64 * 10),
            screen_x: 500,
            screen_y: 500,
            window_handle: 100,
            process_id: 1,
            key_code: 0,
            modifiers: (false, false, false, false),
            ctrl_alt_read: None,
            scroll_delta: 150.0,           // total 450 > 200 threshold
            callback_params: [0, 0, 0, 0], // vertical scroll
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
        harness.send_event(raw);
    }

    // Shutdown immediately (before debounce expires).
    // The shutdown path flushes with u64::MAX timestamp which always exceeds debounce.
    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    // Should have a scroll event from the shutdown flush.
    let scroll_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Scroll { .. }))
        .collect();

    assert!(
        !scroll_events.is_empty(),
        "expected scroll event from shutdown flush, got 0 (total events: {})",
        events.len()
    );
}

/// Test: value-change deduplication — consecutive value-change events with
/// the same value should not produce duplicate type events.
#[test]
fn value_change_deduplication_same_value() {
    // All focused_element calls return the same text value.
    let values = vec![
        "same_value".to_string(),
        "same_value".to_string(),
        "same_value".to_string(),
    ];
    let backend = MockBackend::with_focused_values(values);
    let harness = WorkerTestHarness::new(backend);

    // Send three value-change events that all resolve to the same value.
    for i in 0..3 {
        let raw = RawEvent {
            event_type: RawEventType::ValueChange,
            sequence_id: (i + 1) as u64,
            timestamp: 10000 + (i as u64 * 10),
            screen_x: 0,
            screen_y: 0,
            window_handle: 100,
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
        };
        harness.send_event(raw);
    }

    // Longer than the wait of a key that took no text.
    thread::sleep(Duration::from_millis(700));
    let events = harness.shutdown();

    // Should produce at most one type event (dedup suppresses duplicates).
    let type_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Type { .. }))
        .collect();

    assert!(
        type_events.len() <= 1,
        "expected at most 1 type event (dedup same value), got {}",
        type_events.len()
    );
}

/// Test: keyboard event produces a Key action event for control keys.
#[test]
fn keyboard_event_produces_key_action() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    // Send a keyboard event for Enter key (0x0D).
    let raw = RawEvent {
        event_type: RawEventType::Keyboard,
        sequence_id: 1,
        timestamp: 10000,
        screen_x: 0,
        screen_y: 0,
        window_handle: 100,
        process_id: 1,
        key_code: 0x0D, // Enter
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
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    // Should have a Key action event.
    let key_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Key { .. }))
        .collect();

    assert_eq!(
        key_events.len(),
        1,
        "expected 1 key event for Enter, got {}",
        key_events.len()
    );
}

/// Test: keyboard event with modifier-only key (Shift alone) is skipped.
#[test]
fn modifier_only_key_is_skipped() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    // Send a keyboard event for left Shift (0xA0) — modifier-only, should be skipped.
    let raw = RawEvent {
        event_type: RawEventType::Keyboard,
        sequence_id: 1,
        timestamp: 10000,
        screen_x: 0,
        screen_y: 0,
        window_handle: 100,
        process_id: 1,
        key_code: 0xA0, // VK_LSHIFT
        modifiers: (false, true, false, false),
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
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    // Should NOT produce a key event for modifier-only keys.
    let key_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Key { .. }))
        .collect();

    assert_eq!(
        key_events.len(),
        0,
        "expected 0 key events for modifier-only key, got {}",
        key_events.len()
    );
}

/// Test: foreground event produces a ContextSwitch action.
#[test]
fn foreground_event_produces_context_switch() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    let raw = RawEvent {
        event_type: RawEventType::Foreground,
        sequence_id: 1,
        timestamp: 10000,
        screen_x: 0,
        screen_y: 0,
        window_handle: 200,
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
    };
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let ctx_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::ContextSwitch { .. }))
        .collect();

    assert_eq!(
        ctx_events.len(),
        1,
        "expected 1 context_switch event, got {}",
        ctx_events.len()
    );
}

/// A window that has closed by the time its foreground change is described:
/// asked by its handle it names no process ("pid:0", as the Windows backend
/// gives it), while the process the Input_Thread read at the event is still
/// named by its id.
struct ClosedWindowBackend(MockBackend);

impl AccessibilityBackend for ClosedWindowBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }
    fn cleanup(&mut self) {}
    fn element_at_point(&self, x: i32, y: i32) -> Option<ElementDescription> {
        self.0.element_at_point(x, y)
    }
    fn focused_element(&self) -> Option<ElementDescription> {
        self.0.focused_element()
    }
    fn window_title(&self, _window_handle: i64) -> String {
        String::new()
    }
    fn process_name(&self, _window_handle: i64) -> String {
        "pid:0".to_string()
    }
    fn process_name_of(&self, process_id: u32) -> Option<String> {
        (process_id == 4242).then(|| "notepad.exe".to_string())
    }
    fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
        None
    }
    fn root_window_handle(&self, window_handle: i64) -> i64 {
        window_handle
    }
    fn window_rect(&self, _window_handle: i64) -> Option<docent_desktop_lib::capture::WindowRect> {
        None
    }
    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        None
    }
}

// Regression: #761 — a context_switch into a window that closed before the
// worker described it named its source "pid:0"
// https://github.com/Arsarneq/docent/issues/761
#[test]
fn regression_761_context_switch_names_its_source_by_the_event_process() {
    let harness = WorkerTestHarness::new(ClosedWindowBackend(MockBackend::new()));
    let mut raw = make_raw_event(RawEventType::Foreground, 66168);
    raw.sequence_id = 1;
    raw.process_id = 4242;
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let sources: Vec<&str> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::ContextSwitch { source, .. } => Some(source.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        sources,
        vec!["notepad.exe"],
        "the switch is named by the process read at the event, not by the closed window"
    );
}

// Regression: #801 — a context_switch into a window that closed, of a process
// that had exited, before the worker described it named its source "pid:0"
// https://github.com/Arsarneq/docent/issues/801
#[test]
fn regression_801_context_switch_of_an_exited_process_names_the_event_process_id() {
    let harness = WorkerTestHarness::new(ClosedWindowBackend(MockBackend::new()));
    let mut raw = make_raw_event(RawEventType::Foreground, 66168);
    raw.sequence_id = 1;
    // Not 4242: ClosedWindowBackend names no other process by its id, as the
    // Windows backend names none that has exited.
    raw.process_id = 4243;
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let sources: Vec<&str> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::ContextSwitch { source, .. } => Some(source.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        sources,
        vec!["pid:4243"],
        "a process that cannot be read is named by the id read at the event"
    );
}

// A window that opened and closed again before a worker got to its open (a
// menu chosen from at once, while the worker still describes the click that
// opened it) is named by the process read at the event, as a switch is.
#[test]
fn a_context_open_of_a_window_closed_before_the_worker_names_the_event_process() {
    let harness = WorkerTestHarness::new(ClosedWindowBackend(MockBackend::new()));
    let mut raw = make_raw_event(RawEventType::WindowCreate, 66168);
    raw.sequence_id = 1;
    raw.process_id = 4242;
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let sources: Vec<Option<&str>> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::ContextOpen { source, .. } => Some(source.as_deref()),
            _ => None,
        })
        .collect();
    assert_eq!(
        sources,
        vec![Some("notepad.exe")],
        "the open is named by the process read at the event, not by the closed window"
    );
}

// A window that closed before a worker got to its open, of a process that has
// exited, is named by the id read at the event.
#[test]
fn a_context_open_of_an_exited_process_names_the_event_process_id() {
    let harness = WorkerTestHarness::new(ClosedWindowBackend(MockBackend::new()));
    let mut raw = make_raw_event(RawEventType::WindowCreate, 66168);
    raw.sequence_id = 1;
    raw.process_id = 4243;
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let sources: Vec<Option<&str>> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::ContextOpen { source, .. } => Some(source.as_deref()),
            _ => None,
        })
        .collect();
    assert_eq!(
        sources,
        vec![Some("pid:4243")],
        "a process that cannot be read is named by the id read at the event"
    );
}

// Regression: #801 — a context_switch into a window that closed before the
// worker described it was written with no title
// https://github.com/Arsarneq/docent/issues/801
#[test]
fn regression_801_context_switch_into_a_closed_window_states_the_title_read_at_the_event() {
    let harness = WorkerTestHarness::new(ClosedWindowBackend(MockBackend::new()));
    let mut raw = make_raw_event(RawEventType::Foreground, 66168);
    raw.sequence_id = 1;
    raw.process_id = 4242;
    raw.window_title = Some("Untitled - Notepad".to_string());
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let titles: Vec<Option<&str>> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::ContextSwitch { title, .. } => Some(title.as_deref()),
            _ => None,
        })
        .collect();
    assert_eq!(
        titles,
        vec![Some("Untitled - Notepad")],
        "the switch states the title read at the event, not the closed window's"
    );
}

/// The title read with the event is written even where the window's title
/// has changed by the time the switch is described (docent#801).
#[test]
fn a_context_switch_states_the_title_read_at_the_event_over_the_window_s_later_title() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let mut raw = make_raw_event(RawEventType::Foreground, 200);
    raw.sequence_id = 1;
    raw.window_title = Some("*Untitled - Notepad".to_string());
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let titles: Vec<Option<&str>> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::ContextSwitch { title, .. } => Some(title.as_deref()),
            _ => None,
        })
        .collect();
    assert_eq!(titles, vec![Some("*Untitled - Notepad")]);
}

/// A process the backend cannot name by its id leaves the switch named by
/// its window, as before.
#[test]
fn a_context_switch_whose_process_has_no_name_by_id_is_named_by_its_window() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let mut raw = make_raw_event(RawEventType::Foreground, 200);
    raw.sequence_id = 1;
    raw.process_id = 4242;
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let sources: Vec<&str> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::ContextSwitch { source, .. } => Some(source.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(sources, vec!["test.exe"]);
}

/// Test: right-click event produces a RightClick action.
#[test]
fn right_click_event_produces_right_click_action() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    let raw = RawEvent {
        event_type: RawEventType::RightClick,
        sequence_id: 1,
        timestamp: 10000,
        screen_x: 300,
        screen_y: 400,
        window_handle: 100,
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
    };
    harness.send_event(raw);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let rc_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::RightClick { .. }))
        .collect();

    assert_eq!(
        rc_events.len(),
        1,
        "expected 1 right_click event, got {}",
        rc_events.len()
    );
}

/// Test: excluded PID events are discarded.
#[test]
fn excluded_pid_events_are_discarded() {
    let backend = MockBackend::new();
    let (event_tx, event_rx) = mpsc::channel::<WorkerMessage>();
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    let queue_len = Arc::new(AtomicU64::new(0));
    let excluded_pid = Arc::new(AtomicU32::new(42)); // Exclude PID 42

    let ql = Arc::clone(&queue_len);
    let ep = Arc::clone(&excluded_pid);

    let thread_handle = thread::spawn(move || {
        let pending = std::sync::Arc::new(Mutex::new(PendingBuffers::default()));
        worker_loop(0, backend, event_rx, ql, action_tx, ep, pending, None);
    });

    // Send an event from the excluded PID.
    queue_len.fetch_add(1, Ordering::SeqCst);
    event_tx
        .send(WorkerMessage::Event(Box::new(RawEvent {
            event_type: RawEventType::Click,
            sequence_id: 1,
            timestamp: 10000,
            screen_x: 100,
            screen_y: 200,
            window_handle: 100,
            process_id: 42, // Excluded PID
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
        })))
        .unwrap();

    // Send a normal event from a different PID.
    queue_len.fetch_add(1, Ordering::SeqCst);
    event_tx
        .send(WorkerMessage::Event(Box::new(RawEvent {
            event_type: RawEventType::Click,
            sequence_id: 2,
            timestamp: 10001,
            screen_x: 100,
            screen_y: 200,
            window_handle: 100,
            process_id: 99, // Not excluded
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
        })))
        .unwrap();

    thread::sleep(Duration::from_millis(200));
    let _ = event_tx.send(WorkerMessage::Shutdown);
    thread_handle.join().unwrap();

    // Collect events.
    let mut events = Vec::new();
    while let Ok(evt) = action_rx.try_recv() {
        events.push(evt);
    }

    // Only the non-excluded event should produce an action.
    let click_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .collect();

    assert_eq!(
        click_events.len(),
        1,
        "expected 1 click event (excluded PID filtered), got {}",
        click_events.len()
    );
    assert_eq!(click_events[0].sequence_id, Some(2));
}

/// Test: selection events immediately after a click are suppressed by the
/// input thread (verified in capture_integration.rs::select_suppressed_after_click).
/// This test verifies the worker-level behaviour: if a selection event DOES
/// arrive at the worker (i.e. wasn't filtered by the input thread), it produces
/// a select action.
#[test]
fn selection_event_produces_select_action() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(RawEvent {
        event_type: RawEventType::Selection,
        sequence_id: 1,
        timestamp: 1000,
        screen_x: 100,
        screen_y: 200,
        window_handle: 1234,
        process_id: 1,
        key_code: 0,
        modifiers: (false, false, false, false),
        ctrl_alt_read: None,
        scroll_delta: 0.0,
        callback_params: [0, 0, 0, 0],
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
    });

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let select_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Select { .. }))
        .collect();

    assert_eq!(
        select_events.len(),
        1,
        "expected 1 select event, got {}",
        select_events.len()
    );
}

/// Test: modifier-only keys (Shift, Ctrl, Alt variants) are skipped by
/// the keyboard handler — they produce no action events.
/// Note: VK_LWIN/VK_RWIN (0x5B/0x5C) produce "Meta" and ARE captured.
/// Covers issue #59 acceptance criteria: verify modifier-variant keys are suppressed.
#[test]
fn modifier_only_keys_produce_no_events() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    // VK_LSHIFT = 0xA0, VK_RSHIFT = 0xA1, VK_LCONTROL = 0xA2,
    // VK_RCONTROL = 0xA3, VK_LMENU = 0xA4, VK_RMENU = 0xA5
    // These are all given the empty name, and skipped.
    for vk in [0xA0u32, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5] {
        harness.send_event(RawEvent {
            event_type: RawEventType::Keyboard,
            sequence_id: 1,
            timestamp: 1000,
            screen_x: 0,
            screen_y: 0,
            window_handle: 1234,
            process_id: 1,
            key_code: vk,
            modifiers: (false, false, false, false),
            ctrl_alt_read: None,
            scroll_delta: 0.0,
            callback_params: [0, 0, 0, 0],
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
        });
    }

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(
        events.len(),
        0,
        "modifier-only keys should produce no events, got {}",
        events.len()
    );
}

/// Regression: a Shift, Ctrl or Alt press the hook was handed by its generic
/// code (`VK_SHIFT`, `VK_CONTROL`, `VK_MENU`), as a program sending input by
/// virtual-key code alone may send it, was written as a `key` named `Shift`,
/// `Control` or `Alt`, and ended the typing in the field; a press of Shift,
/// Ctrl or Alt is no `key` by whichever code it comes (DCP-9, DCP-13), in an
/// edit field and in a password field alike.
#[test]
fn regression_noissue_a_shift_ctrl_or_alt_press_by_its_generic_code_is_no_key() {
    let presses = [
        (0x10, (false, true, false, false)),
        (0x11, (true, false, false, false)),
        (0x12, (false, false, true, false)),
    ];
    for (vk, modifiers) in presses {
        let press = |seq: u64, timestamp: u64| {
            let mut raw = layout_key(seq, timestamp, vk);
            raw.modifiers = modifiers;
            raw
        };

        // An edit field: A, the press, B, and the value they made.
        let gate = closed_gate();
        open_gate(&gate);
        let harness = WorkerTestHarness::new(TypingBackend::edit(&gate, "ab"));
        let t = now_ms();
        harness.send_event(layout_key(1, t, 0x41));
        harness.send_event(press(2, t + 1));
        harness.send_event(layout_key(3, t + 2, 0x42));
        harness.send_event(value_change(4, t + 6, 1234));
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();
        assert_eq!(
            types_and_keys(&events),
            vec!["type ab"],
            "vk {vk:#x} in an edit field: one `type` and no `key`, got {events:?}"
        );

        // A password field: P, the press, W.
        let gate = closed_gate();
        open_gate(&gate);
        let harness = WorkerTestHarness::new(TypingBackend::password(&gate));
        let t = now_ms();
        harness.send_event(layout_key(1, t, 0x50));
        harness.send_event(press(2, t + 1));
        harness.send_event(layout_key(3, t + 2, 0x57));
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();
        assert_eq!(
            types_and_keys(&events),
            vec!["type ••••••••"],
            "vk {vk:#x} in a password field: one masked `type` and no `key`, got {events:?}"
        );
    }
}

/// Test: Win+L key combo — the L key with meta modifier IS captured as a key
/// event (our code doesn't suppress it). The actual suppression of Win+L
/// happens at the OS kernel level — the low-level hook never receives it.
/// This test documents that if Win+L somehow reached our code, it would be
/// captured as a normal key event (Meta+L).
#[test]
fn win_l_key_combo_is_captured_if_received() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    // VK_L = 0x4C, meta = true
    harness.send_event(RawEvent {
        event_type: RawEventType::Keyboard,
        sequence_id: 1,
        timestamp: 1000,
        screen_x: 0,
        screen_y: 0,
        window_handle: 1234,
        process_id: 1,
        key_code: 0x4C,                         // VK_L
        modifiers: (false, false, false, true), // meta = true
        scroll_delta: 0.0,
        ctrl_alt_read: None,
        callback_params: [0, 0, 0, 0],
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
    });

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    // The key event IS emitted (our code doesn't suppress Win+L — the OS does).
    let key_events: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Key { .. }))
        .collect();

    assert_eq!(
        key_events.len(),
        1,
        "Win+L should be captured if it reaches the worker (OS suppresses it before our hook)"
    );
}

// ---------------------------------------------------------------------------
// Unicode-injected keystrokes (VK_PACKET) — docent#260
// ---------------------------------------------------------------------------
//
// Text injected with `SendInput` and `KEYEVENTF_UNICODE` (IME results, remote
// desktop stacks, software keyboards, automation) reaches the low-level hook as
// `VK_PACKET` (0xE7) keydowns whose scan code is the injected UTF-16 code unit;
// the hook hands that unit to the worker in `callback_params[0]`. These pin the
// worker's side: such a keystroke is printable input, buffered like a layout
// printable so a value change supersedes it, and named by its character when
// no value change arrives.

const VK_PACKET: u32 = 0xE7;

/// A `VK_PACKET` keydown carrying one UTF-16 code unit, as the hook builds it.
fn packet_key(seq: u64, timestamp: u64, unit: u16) -> RawEvent {
    RawEvent {
        event_type: RawEventType::Keyboard,
        sequence_id: seq,
        timestamp,
        screen_x: 0,
        screen_y: 0,
        window_handle: 1234,
        process_id: 1,
        key_code: VK_PACKET,
        modifiers: (false, false, false, false),
        ctrl_alt_read: None,
        scroll_delta: 0.0,
        callback_params: [i64::from(unit), 0, 0, 0],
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

fn key_names_of(events: &[ActionEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, .. } => Some(key.clone()),
            _ => None,
        })
        .collect()
}

/// Regression for docent#260: injected keystrokes followed by the value change
/// they caused are recorded as the one `type`, with no `key` beside it.
#[test]
fn regression_260_injected_keys_are_superseded_by_the_type() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    for (i, unit) in "h i".encode_utf16().enumerate() {
        harness.send_event(packet_key(i as u64 + 1, t + i as u64, unit));
    }
    let mut value_change = make_raw_event(RawEventType::ValueChange, 1234);
    value_change.sequence_id = 4;
    value_change.timestamp = t + 3;
    harness.send_event(value_change);

    // Past KEY_TEXT_WAIT_MS (500 ms): a key no value change took would be written by now.
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "injected keystrokes must be superseded by the type, got {events:?}"
    );
    let type_count = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Type { .. }))
        .count();
    assert_eq!(
        type_count, 1,
        "expected the one coalesced type, got {events:?}"
    );
}

/// Regression for docent#260: with no value change (a control that is not
/// editable), injected keystrokes are written as keys named by the character
/// they carried — never `VK_0xE7`, which names no key the person pressed.
#[test]
fn regression_260_injected_keys_without_a_type_are_named_by_their_character() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    for (i, unit) in "h é".encode_utf16().enumerate() {
        harness.send_event(packet_key(i as u64 + 1, t + i as u64, unit));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    // A space carries the name a layout space key gets.
    assert_eq!(key_names_of(&events), vec!["h", "Space", "é"]);
}

/// A code unit that is no character on its own — either half of a surrogate
/// pair, or a control character — is still buffered (so a value change
/// supersedes it), and when written it carries `Unidentified`, the key value
/// for a key whose identity is not known, rather than a made-up name.
#[test]
fn regression_260_injected_units_that_are_no_character_are_unidentified() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    // U+1F600 as its surrogate pair, then a carriage return.
    let units: Vec<u16> = "😀\r".encode_utf16().collect();
    assert_eq!(units.len(), 3);
    for (i, unit) in units.iter().enumerate() {
        harness.send_event(packet_key(i as u64 + 1, t + i as u64, *unit));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        key_names_of(&events),
        vec!["Unidentified".to_string(); 3],
        "no unit should be named VK_0xE7 or by a lone surrogate, got {events:?}"
    );
}

/// The supersede rule holds for the units that are no character too: a value
/// change after an injected surrogate pair leaves only the `type`.
#[test]
fn regression_260_injected_surrogate_pair_is_superseded_by_the_type() {
    let backend = MockBackend::new();
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    let units: Vec<u16> = "😀".encode_utf16().collect();
    for (i, unit) in units.iter().enumerate() {
        harness.send_event(packet_key(i as u64 + 1, t + i as u64, *unit));
    }
    let mut value_change = make_raw_event(RawEventType::ValueChange, 1234);
    value_change.sequence_id = 3;
    value_change.timestamp = t + 2;
    harness.send_event(value_change);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
}

// ---------------------------------------------------------------------------
// Sacred-buffer drains on the dead-worker paths
// ---------------------------------------------------------------------------
//
// Every action that has reached a worker's held buffers must survive any
// commit or stop (DCP-12). These pin the two dead-worker paths that used to
// drop them: the dispatch-time respawn (fresh buffers installed over the dead
// worker's) and shutdown's join-of-an-already-finished worker (joined without
// the detach branch's rescue drain). Origin: the flush-barrier dual review on
// https://github.com/Arsarneq/docent/pull/400.

/// A completed-but-held key ActionEvent for seeding a worker's buffers.
fn held_key(key: &str) -> ActionEvent {
    ActionEvent {
        timestamp: 1,
        context_id: Some(42),
        capture_mode: CaptureMode::Accessibility,
        frame_src: None,
        window_rect: None,
        preferred_languages: None,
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
            held: Default::default(),
            element: ElementDescription {
                tag: "Edit".to_string(),
                selector: "win > edit".to_string(),
                ..Default::default()
            },
        },
    }
}

/// Names of the Key actions in a slice of events, in order.
fn held_key_names(events: &[ActionEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, .. } => Some(key.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn respawn_drains_the_dead_workers_held_buffers() {
    use std::sync::atomic::AtomicUsize;

    let spawn_count = Arc::new(AtomicUsize::new(0));
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    // Seeded-signal channel: the dying worker signals AFTER it has seeded its
    // buffers and dropped its receiver, so the test proceeds exactly when the
    // death is observable — no timing sleep to race a loaded machine.
    let (seeded_tx, seeded_rx) = mpsc::channel::<()>();
    let spawn_count_in_closure = Arc::clone(&spawn_count);

    let mut pool = WorkerPool::new(
        1,
        action_tx,
        move |_index, rx, _queue_len, _sender, pending| {
            let generation = spawn_count_in_closure.fetch_add(1, Ordering::SeqCst);
            let seeded = seeded_tx.clone();
            thread::spawn(move || {
                if generation == 0 {
                    // First generation: buffer completed actions, then die
                    // without draining (models a worker killed outside the
                    // per-event panic guard). Signal only after the receiver is
                    // dropped, so a dispatch after the signal deterministically
                    // observes the death.
                    pending.lock().unwrap().pending_keys = vec![held_key("k1"), held_key("k2")];
                    drop(rx);
                    let _ = seeded.send(());
                } else {
                    // Replacement: a well-behaved worker.
                    while let Ok(msg) = rx.recv() {
                        if matches!(msg, WorkerMessage::Shutdown) {
                            break;
                        }
                    }
                }
            })
        },
    );

    seeded_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("the seeded worker must report before the test proceeds");

    // Dispatch: the pool finds the worker dead, respawns it in place, and — the
    // guarantee under test — drains the dead worker's held buffers into the
    // action stream instead of replacing them with fresh empty ones. The drain
    // runs synchronously inside the respawn, so the actions are already on the
    // channel when dispatch returns.
    pool.dispatch(make_raw_event(RawEventType::Click, 100));

    let events: Vec<ActionEvent> = action_rx.try_iter().collect();
    assert_eq!(
        held_key_names(&events),
        vec!["k1", "k2"],
        "the dead worker's held completed actions must be drained at respawn"
    );

    pool.shutdown();
}

#[test]
fn shutdown_drains_the_buffers_of_an_already_dead_worker() {
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    // Seeded-signal channel — same discipline as the respawn test above: the
    // signal follows the receiver drop, so shutdown deterministically finds a
    // dead (or imminently finished) worker rather than racing a sleep.
    let (seeded_tx, seeded_rx) = mpsc::channel::<()>();
    let mut pool = WorkerPool::new(
        1,
        action_tx,
        move |_index, rx, _queue_len, _sender, pending| {
            let seeded = seeded_tx.clone();
            thread::spawn(move || {
                // Buffer completed actions, then die without draining. At
                // shutdown this worker reports finished (not wedged), so it is
                // joined — and the join branch must drain what it held, exactly
                // as the detach branch rescues a wedged worker's buffers.
                pending.lock().unwrap().pending_keys = vec![held_key("d1"), held_key("d2")];
                drop(rx);
                let _ = seeded.send(());
            })
        },
    );

    seeded_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("the seeded worker must report before the test proceeds");

    pool.shutdown();

    let events: Vec<ActionEvent> = action_rx.try_iter().collect();
    assert_eq!(
        held_key_names(&events),
        vec!["d1", "d2"],
        "an already-dead worker's held completed actions must be drained at shutdown"
    );
}

// ---------------------------------------------------------------------------
// Typing across the pool: one `type`, no `key` beside it (DCP-9)
// ---------------------------------------------------------------------------
//
// The worker tests above feed one worker. These feed the pool, where a burst of
// keystrokes arrives while every worker is still busy describing an earlier
// event, and the value changes the burst caused arrive behind it.

use std::sync::Condvar;

/// The latch a [`TypingBackend`] waits on before answering a focused-element
/// query: closed, every worker stays inside its first query; opened, they run.
type Gate = Arc<(Mutex<bool>, Condvar)>;

fn closed_gate() -> Gate {
    Arc::new((Mutex::new(false), Condvar::new()))
}

fn open_gate(gate: &Gate) {
    *gate.0.lock().unwrap() = true;
    gate.1.notify_all();
}

/// A backend whose focused element is one edit field holding `text`, of
/// `element_type` (`Some("password")` for a password field), described only
/// once `gate` is open.
struct TypingBackend {
    gate: Gate,
    element_type: Option<String>,
    text: Option<String>,
    /// The field's text as it stands now, where a test types it in over time.
    live_text: Option<Arc<Mutex<String>>>,
    /// Whether the element has a value at all (a document that reports its
    /// text some other way has none).
    has_value: bool,
}

impl TypingBackend {
    fn edit(gate: &Gate, text: &str) -> Self {
        Self {
            gate: Arc::clone(gate),
            element_type: None,
            text: Some(text.to_string()),
            live_text: None,
            has_value: true,
        }
    }

    /// An edit field whose text is whatever `live_text` holds when it is read.
    fn edit_live(gate: &Gate, live_text: &Arc<Mutex<String>>) -> Self {
        Self {
            gate: Arc::clone(gate),
            element_type: None,
            text: None,
            live_text: Some(Arc::clone(live_text)),
            has_value: true,
        }
    }

    fn password(gate: &Gate) -> Self {
        Self {
            gate: Arc::clone(gate),
            element_type: Some("password".to_string()),
            text: None,
            live_text: None,
            has_value: true,
        }
    }
}

impl AccessibilityBackend for TypingBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }

    fn cleanup(&mut self) {}

    fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
        None
    }

    fn focused_element(&self) -> Option<ElementDescription> {
        let (open, signal) = &*self.gate;
        let guard = open.lock().unwrap();
        // Bounded, so a test that never opens the gate fails instead of hanging.
        let _open = signal
            .wait_timeout_while(guard, Duration::from_secs(10), |open| !*open)
            .unwrap();
        Some(ElementDescription {
            tag: "Edit".to_string(),
            id: Some("field1".to_string()),
            name: Some("Field".to_string()),
            role: Some("editable text".to_string()),
            element_type: self.element_type.clone(),
            // As the mapping gives them: the text of a field a person types in
            // is its name, never its value; the value is the value.
            text: match &self.live_text {
                Some(_) => Some("Field".to_string()),
                None => self.text.clone(),
            },
            value: match &self.live_text {
                Some(live) if self.has_value => Some(live.lock().unwrap().clone()),
                Some(_) => None,
                None => self.text.clone(),
            },
            selector: "Edit#field1".to_string(),
            ..Default::default()
        })
    }

    fn window_title(&self, _window_handle: i64) -> String {
        "Test Window".to_string()
    }

    fn process_name(&self, _window_handle: i64) -> String {
        "test.exe".to_string()
    }

    fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
        None
    }

    fn root_window_handle(&self, window_handle: i64) -> i64 {
        window_handle
    }

    fn window_rect(&self, _window_handle: i64) -> Option<docent_desktop_lib::capture::WindowRect> {
        None
    }

    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        None
    }
}

/// The input-method fields of the one `key` action among `events`, as the
/// action is written for the panel: each field's JSON value, `None` where the
/// field is left out.
fn input_method_fields_of(
    events: &[ActionEvent],
) -> (Option<serde_json::Value>, Option<serde_json::Value>) {
    let keys: Vec<&ActionEvent> = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Key { .. }))
        .collect();
    assert_eq!(keys.len(), 1, "one key action, got {events:?}");
    let written = serde_json::to_value(keys[0]).unwrap();
    (
        written.get("input_method_open").cloned(),
        written.get("input_method_conversion_mode").cloned(),
    )
}

/// A key press states what the keyboard hook read of the input method at the
/// press: whether one was on, and its conversion mode as the system gave it.
#[test]
fn regression_237_a_key_states_the_input_method_read_at_its_press() {
    for (name, state, open, mode) in [
        (
            "on, native full-shape",
            InputMethodState {
                open: true,
                conversion_mode: Some(0x9),
            },
            true,
            9,
        ),
        (
            "off",
            InputMethodState {
                open: false,
                conversion_mode: Some(0),
            },
            false,
            0,
        ),
        (
            "off with a mode left set",
            InputMethodState {
                open: false,
                conversion_mode: Some(0x19),
            },
            false,
            0x19,
        ),
    ] {
        let harness = WorkerTestHarness::new(MockBackend::new());
        let mut enter = layout_key(1, now_ms(), 0x0D);
        enter.callback_params[0] |= input_method_param(Some(state));
        harness.send_event(enter);
        thread::sleep(Duration::from_millis(100));
        let events = harness.shutdown();

        assert_eq!(
            input_method_fields_of(&events),
            (Some(serde_json::json!(open)), Some(serde_json::json!(mode))),
            "{name}: got {events:?}"
        );
    }
}

/// A key press whose open status was read and whose conversion mode was not
/// states the open status alone.
#[test]
fn regression_237_a_key_states_the_open_status_alone_where_the_mode_was_not_read() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let mut enter = layout_key(1, now_ms(), 0x0D);
    enter.callback_params[0] |= input_method_param(Some(InputMethodState {
        open: true,
        conversion_mode: None,
    }));
    harness.send_event(enter);
    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    assert_eq!(
        input_method_fields_of(&events),
        (Some(serde_json::json!(true)), None),
        "got {events:?}"
    );
}

/// A key press whose input method was not read (no input-method window, no
/// answer in time, a key attributed to no window) leaves both fields out.
#[test]
fn regression_237_a_key_whose_input_method_was_not_read_leaves_the_fields_out() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    harness.send_event(layout_key(1, now_ms(), 0x0D));
    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    assert_eq!(
        input_method_fields_of(&events),
        (None, None),
        "got {events:?}"
    );
}

/// The name, repeat mark and `code` of each key action written, as the file
/// states them.
fn keys_as_written(events: &[ActionEvent]) -> Vec<(String, bool, Option<String>)> {
    events
        .iter()
        .map(|e| serde_json::to_value(e).unwrap())
        .filter(|v| v["type"] == "key")
        .map(|v| {
            (
                v["key"].as_str().unwrap().to_string(),
                v["repeat"].as_bool().unwrap(),
                v.get("code").and_then(|c| c.as_str()).map(str::to_string),
            )
        })
        .collect()
}

/// A repeated press of the Enter key (scan code 0x1C) at which `state` was
/// read of the input method.
fn enter_with_input_method(state: Option<InputMethodState>) -> RawEvent {
    let mut enter = layout_key(1, now_ms(), 0x0D);
    enter.callback_params[0] = 0x1C | input_method_param(state);
    enter.callback_params[3] = KEY_REPEAT_PARAM;
    enter
}

/// A key pressed where an input method was read as on is `Unidentified`:
/// whether the input method took it cannot be read. Its physical key and its
/// repeat mark are facts of the press and stay.
#[test]
fn regression_237_a_key_pressed_with_an_input_method_on_is_unidentified() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    harness.send_event(enter_with_input_method(Some(InputMethodState {
        open: true,
        conversion_mode: Some(9),
    })));
    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    assert_eq!(
        keys_as_written(&events),
        vec![("Unidentified".to_string(), true, Some("Enter".to_string()))],
        "got {events:?}"
    );
    assert_eq!(
        input_method_fields_of(&events),
        (Some(serde_json::json!(true)), Some(serde_json::json!(9))),
        "got {events:?}"
    );
}

/// A key keeps its name where the input method was read as off, and where
/// nothing was read of it.
#[test]
fn regression_237_a_key_keeps_its_name_where_no_input_method_was_read_as_on() {
    for (name, state) in [
        (
            "read as off",
            Some(InputMethodState {
                open: false,
                conversion_mode: Some(0x19),
            }),
        ),
        ("not read", None),
    ] {
        let harness = WorkerTestHarness::new(MockBackend::new());
        harness.send_event(enter_with_input_method(state));
        thread::sleep(Duration::from_millis(100));
        let events = harness.shutdown();

        assert_eq!(
            keys_as_written(&events),
            vec![("Enter".to_string(), true, Some("Enter".to_string()))],
            "{name}: got {events:?}"
        );
    }
}

/// What the keyboard hook reads from a US layout for a key pressed with no
/// modifier (`RawEvent::key_value`), for the letters, the digits, the space
/// bar and the numeric keypad; nothing read for every other code, which a
/// test states for itself ([`gives`]).
fn us_key_value(key_code: u32) -> u32 {
    let character = match key_code {
        0x20 => ' ',
        0x30..=0x39 => char::from(key_code as u8),
        0x41..=0x5A => char::from(key_code as u8).to_ascii_lowercase(),
        0x60..=0x69 => char::from(b'0' + (key_code - 0x60) as u8),
        0x6A => '*',
        0x6B => '+',
        0x6D => '-',
        0x6E => '.',
        0x6F => '/',
        _ => return 0,
    };
    answer_param(Some(LayoutAnswer::Char(character)))
}

/// The layout handle the mock backend answers for as the Danish layout.
const DANISH_TEST_LAYOUT: i64 = 0x0406_0406;
/// A layout the mock backend answers for with a character on code `0xE1`.
const AX_KEY_TEST_LAYOUT: i64 = 0x0411_0411;

/// `raw`, with `character` as what the layout gave the press.
fn gives(mut raw: RawEvent, character: char) -> RawEvent {
    raw.key_value = answer_param(Some(LayoutAnswer::Char(character)));
    raw
}

/// A keydown of a layout key (`key_code` is its virtual-key code), named as
/// a US layout names it with no modifier ([`us_key_value`]).
fn layout_key(seq: u64, timestamp: u64, key_code: u32) -> RawEvent {
    let mut raw = make_raw_event(RawEventType::Keyboard, 1234);
    raw.sequence_id = seq;
    raw.timestamp = timestamp;
    raw.key_code = key_code;
    raw.key_value = us_key_value(key_code);
    raw
}

fn value_change(seq: u64, timestamp: u64, window_handle: i64) -> RawEvent {
    let mut raw = make_raw_event(RawEventType::ValueChange, window_handle);
    raw.sequence_id = seq;
    raw.timestamp = timestamp;
    raw
}

/// Type one character into the live field: the text gains it, and its key and
/// the value change the key caused are handed to `send`, the next two
/// sequence ids taken from `seq`. Waits for the worker to have processed both.
fn type_character(
    live: &Arc<Mutex<String>>,
    character: char,
    seq: &mut u64,
    mut send: impl FnMut(RawEvent),
) {
    live.lock().unwrap().push(character);
    let t = now_ms();
    *seq += 1;
    send(layout_key(*seq, t, character.to_ascii_uppercase() as u32));
    *seq += 1;
    send(value_change(*seq, t + 5, 1234));
    thread::sleep(Duration::from_millis(100));
}

fn type_values_of(events: &[ActionEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Type { value, .. } => Some(value.clone()),
            _ => None,
        })
        .collect()
}

/// Regression: twelve keystrokes typed as one burst into an edit field were
/// recorded as the `type` plus eight `key` actions, out of typing order. The
/// burst arrived while the workers were busy, so shortest-queue dispatch spread
/// the keystrokes over all three; the value changes reached one worker, which
/// discarded only the keystrokes it held itself, and the other two workers
/// wrote theirs as keys when the debounce ran out.
#[test]
fn regression_noissue_a_typing_burst_over_busy_workers_records_one_type() {
    let gate = closed_gate();
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    let worker_gate = Arc::clone(&gate);
    let mut pool = WorkerPool::new(
        3,
        action_tx,
        move |index, rx, queue_len, sender, pending| {
            let backend = TypingBackend::edit(&worker_gate, "hello docent");
            thread::spawn(move || {
                let ep = Arc::new(AtomicU32::new(0));
                worker_loop(index, backend, rx, queue_len, sender, ep, pending, None);
            })
        },
    );

    // The burst: every keystroke is dispatched before any worker has answered.
    let t = now_ms();
    let mut seq = 0;
    for unit in "hello docent".encode_utf16() {
        seq += 1;
        pool.dispatch(packet_key(seq, t, unit));
    }
    // The value changes the burst caused, from the edit control's own window.
    for _ in 0..3 {
        seq += 1;
        pool.dispatch(value_change(seq, t + 5, 5678));
    }
    open_gate(&gate);

    // Past KEY_TEXT_WAIT_MS (500 ms): a key no value change took would be written by now.
    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    let events: Vec<ActionEvent> = action_rx.try_iter().collect();

    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "the type supersedes every keystroke of the burst, got {events:?}"
    );
    assert_eq!(
        type_values_of(&events),
        vec!["hello docent"],
        "expected the one coalesced type, got {events:?}"
    );
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(20))]

    /// Typing routing
    ///
    /// For any mix of keyboard and value-change events over any windows, with
    /// clicks between them loading the queues, one worker receives every
    /// keyboard and value-change event.
    #[test]
    fn keyboard_and_value_change_events_reach_one_worker(
        events in proptest::collection::vec((0u8..3, 1i64..6), 2..60),
    ) {
        let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
        let typing_counts: Vec<Arc<AtomicU64>> = (0..3)
            .map(|_| Arc::new(AtomicU64::new(0)))
            .collect();
        let tc_clone = typing_counts.clone();

        // Workers never dequeue until shutdown, so the queue lengths the
        // dispatcher reads are exactly what the test dispatched.
        let mut pool = WorkerPool::new(3, action_tx, move |index, rx, _queue_len, _sender, _pending| {
            let tc = Arc::clone(&tc_clone[index]);
            std::thread::spawn(move || {
                loop {
                    match rx.recv() {
                        Ok(WorkerMessage::Event(raw)) => {
                            if matches!(
                                raw.event_type,
                                RawEventType::Keyboard | RawEventType::ValueChange
                            ) {
                                tc.fetch_add(1, Ordering::SeqCst);
                            }
                        }
                        Ok(WorkerMessage::Flush(_)) => {}
                        Ok(WorkerMessage::EndTyping | WorkerMessage::PointerPressed)
                    | Ok(WorkerMessage::EndScroll(_))
                            | Ok(WorkerMessage::UnrecordedKey { .. }
                            | WorkerMessage::AccentsNotKnown
                            | WorkerMessage::MarkDropTarget(_))
                            | Ok(WorkerMessage::LookAtFocus)
                            | Ok(WorkerMessage::DescribeFocus { .. }) => {}
                        Ok(WorkerMessage::Shutdown) => break,
                        Err(_) => break,
                    }
                }
            })
        });

        let mut typing_total = 0u64;
        for (kind, window_handle) in &events {
            let event_type = match kind {
                0 => RawEventType::Keyboard,
                1 => RawEventType::ValueChange,
                _ => RawEventType::Click,
            };
            if *kind < 2 {
                typing_total += 1;
            }
            pool.dispatch(make_raw_event(event_type, *window_handle));
        }
        pool.shutdown();

        let counts: Vec<u64> = typing_counts
            .iter()
            .map(|c| c.load(Ordering::SeqCst))
            .collect();
        prop_assert_eq!(counts.iter().sum::<u64>(), typing_total);
        prop_assert!(
            counts.iter().filter(|&&c| c > 0).count() <= 1,
            "keyboard and value-change events reached more than one worker: {:?}",
            counts
        );
    }
}

/// Regression: typing into a password field that reports no value change was
/// recorded as `key` actions; it is the field's one masked `type`.
#[test]
fn regression_noissue_typing_in_a_password_field_that_reports_no_value_change_is_one_masked_type() {
    let gate = closed_gate();
    open_gate(&gate);
    let harness = WorkerTestHarness::new(TypingBackend::password(&gate));

    let t = now_ms();
    // 0x50 = P, 0x57 = W.
    harness.send_event(layout_key(1, t, 0x50));
    harness.send_event(layout_key(2, t + 1, 0x57));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "typing in a password field is its masked type, got {events:?}"
    );
    assert_eq!(type_values_of(&events), vec!["••••••••"]);
}

/// Regression: a control key processed before the password field's value
/// change put `key` actions for the typing ahead of the masked `type`, and a
/// second `type` behind the control key; it is one masked `type`, then the
/// control key.
#[test]
fn regression_noissue_enter_right_behind_typing_in_a_password_field_writes_no_character_key() {
    let gate = closed_gate();
    open_gate(&gate);
    let harness = WorkerTestHarness::new(TypingBackend::password(&gate));

    let t = now_ms();
    harness.send_event(packet_key(1, t, u16::from(b'p')));
    harness.send_event(packet_key(2, t + 1, u16::from(b'w')));
    harness.send_event(layout_key(3, t + 2, 0x0D)); // Enter
    harness.send_event(value_change(4, t + 6, 1234));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    // The typing, then the control key, and nothing after it: the value change
    // finds the masked type already recorded for the field.
    assert_eq!(
        types_and_keys(&events),
        vec!["type ••••••••", "key Enter"],
        "the typing is one masked type ahead of the control key, got {events:?}"
    );
}

/// In a password field with an input method read as on, which presses are
/// text is decided by the key's own name: a letter joins the masked `type`,
/// and Enter stays a `key`, written `Unidentified`.
#[test]
fn regression_237_in_a_password_field_with_an_input_method_on_enter_stays_a_key() {
    let gate = closed_gate();
    open_gate(&gate);
    let harness = WorkerTestHarness::new(TypingBackend::password(&gate));
    let on = input_method_param(Some(InputMethodState {
        open: true,
        conversion_mode: Some(9),
    }));

    let t = now_ms();
    let mut letter = layout_key(1, t, 0x50); // P
    letter.callback_params[0] |= on;
    harness.send_event(letter);
    let mut enter = layout_key(2, t + 1, 0x0D);
    enter.callback_params[0] |= on;
    harness.send_event(enter);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["type ••••••••", "key Unidentified"],
        "got {events:?}"
    );
}

/// The `key_enters_no_text` mark of each `key` action in `events`, as the
/// action is written for the frontend: `None` where the action carries none.
fn no_text_marks(events: &[ActionEvent]) -> Vec<Option<serde_json::Value>> {
    events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Key { .. }))
        .map(|e| {
            serde_json::to_value(e)
                .unwrap()
                .get("key_enters_no_text")
                .cloned()
        })
        .collect()
}

/// A key written `Unidentified` for the input method no longer says by its
/// name whether it enters text, which the frontend's sensitive-field rule
/// goes by. The worker, which knows the key, marks the one that enters no
/// character (docent#237); a typing key, and a key that kept its name, carry
/// no mark.
#[test]
fn regression_237_a_key_unnamed_for_the_input_method_says_where_it_enters_no_text() {
    let on = input_method_param(Some(InputMethodState {
        open: true,
        conversion_mode: Some(9),
    }));
    let off = input_method_param(Some(InputMethodState {
        open: false,
        conversion_mode: Some(0),
    }));

    for (code, param, expected) in [
        (0x0D, on, Some(serde_json::json!(true))), // Enter, unnamed
        (0x70, on, Some(serde_json::json!(true))), // F1, unnamed
        (0x4E, on, None),                          // N, unnamed, a typing key
        (0x0D, off, None),                         // Enter, named
    ] {
        let harness = WorkerTestHarness::new(MockBackend::new());
        let mut key = layout_key(1, now_ms(), code);
        key.callback_params[0] |= param;
        harness.send_event(key);
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();
        assert_eq!(
            no_text_marks(&events),
            vec![expected],
            "key code {code:#x}, got {events:?}"
        );
    }
}

/// A typing key pressed with an input method read as on, into a control that
/// reports no value change for it, is written as a key and is `Unidentified`.
#[test]
fn regression_237_a_typing_key_with_an_input_method_on_and_no_value_change_is_unidentified() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let mut letter = layout_key(1, now_ms(), 0x4E); // N
    letter.callback_params[0] |= input_method_param(Some(InputMethodState {
        open: true,
        conversion_mode: Some(9),
    }));
    harness.send_event(letter);
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["key Unidentified"],
        "got {events:?}"
    );
}

/// In a password field the space bar, the numeric keypad, a key the name
/// table does not know and an AltGr combination enter characters too; each
/// belongs to the masked type. A shortcut (Ctrl+V) stays a key.
#[test]
fn regression_noissue_every_text_entering_key_in_a_password_field_joins_the_masked_type() {
    let gate = closed_gate();
    open_gate(&gate);
    let harness = WorkerTestHarness::new(TypingBackend::password(&gate));

    let t = now_ms();
    harness.send_event(layout_key(1, t, 0x20)); // space bar
    harness.send_event(layout_key(2, t + 1, 0x65)); // numeric keypad 5
    harness.send_event(layout_key(3, t + 2, 0x6B)); // numeric keypad +
    harness.send_event(layout_key(6, t + 3, 0x6C)); // numeric keypad separator
    harness.send_event(layout_key(7, t + 3, 0xE2)); // a layout's extra key
    let mut alt_gr = layout_key(4, t + 3, 0x32); // AltGr+2
    alt_gr.modifiers = (true, false, true, false);
    harness.send_event(alt_gr);
    let mut paste = layout_key(5, t + 4, 0x56); // Ctrl+V
    paste.modifiers = (true, false, false, false);
    harness.send_event(paste);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(key_names_of(&events), vec!["v"], "got {events:?}");
    assert_eq!(type_values_of(&events), vec!["••••••••"], "got {events:?}");
}

/// Alt held with the keys of the numeric keypad enters the character with
/// that code: in a password field each such key belongs to the masked type,
/// with NumLock on (the keypad's digit codes) and off (the navigation codes
/// without the extended mark). Alt with a letter, and Alt with a navigation
/// key of the main block (extended), stay keys.
#[test]
fn regression_noissue_a_character_code_entered_with_alt_and_the_keypad_in_a_password_field_joins_the_masked_type(
) {
    let gate = closed_gate();
    open_gate(&gate);
    let harness = WorkerTestHarness::new(TypingBackend::password(&gate));

    let alt = (false, false, true, false);
    let t = now_ms();
    for (i, key_code) in [0x60, 0x62, 0x63, 0x63, 0x23].into_iter().enumerate() {
        // keypad 0, 2, 3, 3, then keypad 1 with NumLock off (End, not extended)
        let mut key = layout_key(1 + i as u64, t + i as u64, key_code);
        key.modifiers = alt;
        harness.send_event(key);
    }
    let mut letter = layout_key(6, t + 5, 0x41); // Alt+A
    letter.modifiers = alt;
    harness.send_event(letter);
    let mut end = layout_key(7, t + 6, 0x23); // Alt+End of the main block
    end.modifiers = alt;
    end.callback_params[0] |= KEY_EXTENDED_PARAM;
    harness.send_event(end);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(key_names_of(&events), vec!["a", "End"], "got {events:?}");
    assert_eq!(type_values_of(&events), vec!["••••••••"], "got {events:?}");
}

/// Keys buffered for a control that reports no value change are written as
/// keys when typing starts in a password field; the masked type does not
/// supersede them.
#[test]
fn keys_typed_before_a_password_field_survive_its_masked_type() {
    let gate = closed_gate();
    open_gate(&gate);
    let harness = WorkerTestHarness::new(TypingBackend::password(&gate));

    let t = now_ms();
    harness.seed_pending_keys(vec![held_key("1"), held_key("2")]);
    harness.send_event(layout_key(1, t, 0x50));
    thread::sleep(Duration::from_millis(100));
    harness.flush();
    let events = harness.shutdown();

    assert_eq!(held_key_names(&events), vec!["1", "2"], "got {events:?}");
    assert_eq!(type_values_of(&events), vec!["••••••••"], "got {events:?}");
}

// Repeated keystrokes: every press is recorded, however many and however fast.
// Nothing in the pipeline collapses equal neighbours; these pin that for a
// short run ("keep") and a long one, in a control that reports no value change
// (each press is its own `key`, in typing order) and in an edit field (the one
// `type` carries the field's text).

fn burst_through_busy_pool(text: &str, value_changes: usize) -> Vec<ActionEvent> {
    let gate = closed_gate();
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    let worker_gate = Arc::clone(&gate);
    let field_text = text.to_string();
    let mut pool = WorkerPool::new(
        3,
        action_tx,
        move |index, rx, queue_len, sender, pending| {
            let backend = TypingBackend::edit(&worker_gate, &field_text);
            thread::spawn(move || {
                let ep = Arc::new(AtomicU32::new(0));
                worker_loop(index, backend, rx, queue_len, sender, ep, pending, None);
            })
        },
    );

    let t = now_ms();
    let mut seq = 0;
    for c in text.chars() {
        seq += 1;
        // Layout keys: the virtual-key code of a letter is its upper-case ASCII.
        pool.dispatch(layout_key(seq, t, c.to_ascii_uppercase() as u32));
    }
    for _ in 0..value_changes {
        seq += 1;
        pool.dispatch(value_change(seq, t + 5, 5678));
    }
    open_gate(&gate);

    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    action_rx.try_iter().collect()
}

/// The `key` of each letter of `text` typed with no modifier.
fn letter_keys(text: &str) -> Vec<String> {
    text.chars().map(|c| c.to_string()).collect()
}

#[test]
fn repeated_keystrokes_with_no_value_change_are_each_recorded_in_order() {
    let long_run = format!("k{}p", "e".repeat(24));
    for text in ["keep", long_run.as_str()] {
        let events = burst_through_busy_pool(text, 0);
        assert_eq!(
            key_names_of(&events),
            letter_keys(text),
            "every press of {text:?} is its own key, in typing order"
        );
        assert_eq!(type_values_of(&events), Vec::<String>::new());
    }
}

#[test]
fn repeated_keystrokes_in_an_edit_field_are_the_one_type_with_every_character() {
    let long_run = format!("k{}p", "e".repeat(24));
    for text in ["keep", long_run.as_str()] {
        let events = burst_through_busy_pool(text, 3);
        assert_eq!(
            key_names_of(&events),
            Vec::<String>::new(),
            "got {events:?}"
        );
        assert_eq!(type_values_of(&events), vec![text.to_string()]);
    }
}

/// Regression: text typed with a pause of more than 500 ms between
/// the keys was recorded as one `type` per key, each holding the field's text
/// so far ("k", "ke", "kee", "keep"): the pending `type` was written whenever
/// no value change had followed it for that long. How fast a person types is
/// no part of what they typed.
#[test]
fn regression_719_text_typed_with_pauses_between_the_keys_is_one_type() {
    let gate = closed_gate();
    open_gate(&gate);
    let live = Arc::new(Mutex::new(String::new()));
    let harness = WorkerTestHarness::new(TypingBackend::edit_live(&gate, &live));

    let mut seq = 0;
    for character in "keep".chars() {
        type_character(&live, character, &mut seq, |raw| harness.send_event(raw));
        // Longer than the old pause rule (500 ms) and the worker's tick.
        thread::sleep(Duration::from_millis(600));
    }
    let events = harness.shutdown();

    assert_eq!(type_values_of(&events), vec!["keep"], "got {events:?}");
    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
}

/// Regression: a field emptied by a key was recorded with its name as the
/// `type` value. An element's text falls back to its name where its value is
/// empty, and the `type` value was read from that text.
#[test]
fn regression_720_a_field_emptied_by_a_key_is_the_empty_type_not_its_name() {
    let gate = closed_gate();
    open_gate(&gate);
    let live = Arc::new(Mutex::new("a".to_string()));
    let harness = WorkerTestHarness::new(TypingBackend::edit_live(&gate, &live));

    live.lock().unwrap().clear();
    let t = now_ms();
    harness.send_event(layout_key(1, t, 0x08)); // Backspace
    harness.send_event(value_change(2, t + 5, 1234));
    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    assert_eq!(key_names_of(&events), vec!["Backspace"], "got {events:?}");
    assert_eq!(type_values_of(&events), vec![""], "got {events:?}");
}

/// An element that has no value gives a value change no `type`: its name is
/// not what was typed, and the keys stay the record.
#[test]
fn a_value_change_on_an_element_with_no_value_keeps_the_keys() {
    let gate = closed_gate();
    open_gate(&gate);
    let live = Arc::new(Mutex::new(String::new()));
    let mut backend = TypingBackend::edit_live(&gate, &live);
    backend.has_value = false;
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(layout_key(1, t, 0x41));
    harness.send_event(value_change(2, t + 5, 1234));
    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    assert_eq!(
        type_values_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
    assert_eq!(key_names_of(&events), vec!["a"], "got {events:?}");
}

/// The events that end the typing in a field, each with the name it is
/// reported under when its case fails.
fn typing_enders() -> Vec<(&'static str, RawEventType)> {
    vec![
        ("click", RawEventType::Click),
        ("right click", RawEventType::RightClick),
        (
            "drag start",
            RawEventType::DragStart {
                source_coords: (0, 0),
            },
        ),
        (
            "drop",
            RawEventType::Drop {
                source_coords: Some((0, 0)),
            },
        ),
        ("foreground", RawEventType::Foreground),
    ]
}

/// A field's `type` is written when the typing in it ends, and a click, a
/// drag or a window change ends it, whichever worker
/// that event is routed to: the text typed before it is one `type`, written
/// while the recording still runs, and the text typed after it is the next.
#[test]
fn regression_719_the_event_that_ends_the_typing_writes_the_type() {
    for (name, ender) in typing_enders() {
        let gate = closed_gate();
        open_gate(&gate);
        let live = Arc::new(Mutex::new(String::new()));
        let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
        let worker_gate = Arc::clone(&gate);
        let worker_live = Arc::clone(&live);
        let mut pool = WorkerPool::new(
            3,
            action_tx,
            move |index, rx, queue_len, sender, pending| {
                let backend = TypingBackend::edit_live(&worker_gate, &worker_live);
                thread::spawn(move || {
                    let ep = Arc::new(AtomicU32::new(0));
                    worker_loop(index, backend, rx, queue_len, sender, ep, pending, None);
                })
            },
        );
        let mut seq = 0;
        type_character(&live, 'a', &mut seq, |raw| pool.dispatch(raw));
        type_character(&live, 'b', &mut seq, |raw| pool.dispatch(raw));
        let typed_until = seq;
        let mut end = make_raw_event(ender, 1234);
        end.sequence_id = typed_until + 1;
        end.timestamp = now_ms();
        pool.dispatch(end);
        thread::sleep(Duration::from_millis(200));
        let before_stop: Vec<ActionEvent> = action_rx.try_iter().collect();
        assert_eq!(
            type_values_of(&before_stop),
            vec!["ab"],
            "{name}: the typing it ended is written at once, got {before_stop:?}"
        );
        let written = before_stop
            .iter()
            .find(|e| matches!(e.payload, ActionPayload::Type { .. }))
            .unwrap();
        assert_eq!(
            written.sequence_id,
            Some(typed_until),
            "{name}: the type is ordered ahead of the event that ended it"
        );

        // The ending event took the next id.
        seq += 1;
        type_character(&live, 'c', &mut seq, |raw| pool.dispatch(raw));
        pool.shutdown();
        let after: Vec<ActionEvent> = action_rx.try_iter().collect();
        assert_eq!(
            type_values_of(&after),
            vec!["abc"],
            "{name}: the text typed after it is the next type, got {after:?}"
        );
    }
}

/// A window the recording keeps nothing of comes to the front (the
/// recorder's own window to complete the step, or a window outside the
/// application recorded): no event of that window reaches the pool, and the typing has ended all the same. Told so, the pool has the
/// `type` written at once, with no further key or click in the application
/// (docent#768), and the text typed on return is the next `type`.
#[test]
fn regression_768_leaving_for_a_window_not_recorded_writes_the_type() {
    let gate = closed_gate();
    open_gate(&gate);
    let live = Arc::new(Mutex::new(String::new()));
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    let worker_gate = Arc::clone(&gate);
    let worker_live = Arc::clone(&live);
    let mut pool = WorkerPool::new(
        3,
        action_tx,
        move |index, rx, queue_len, sender, pending| {
            let backend = TypingBackend::edit_live(&worker_gate, &worker_live);
            thread::spawn(move || {
                let ep = Arc::new(AtomicU32::new(0));
                worker_loop(index, backend, rx, queue_len, sender, ep, pending, None);
            })
        },
    );
    let mut seq = 0;
    type_character(&live, 'a', &mut seq, |raw| pool.dispatch(raw));
    type_character(&live, 'b', &mut seq, |raw| pool.dispatch(raw));
    let typed_until = seq;
    pool.end_typing();
    thread::sleep(Duration::from_millis(200));
    let before_stop: Vec<ActionEvent> = action_rx.try_iter().collect();
    assert_eq!(
        type_values_of(&before_stop),
        vec!["ab"],
        "the typing is written when the person leaves, got {before_stop:?}"
    );
    assert_eq!(
        before_stop.len(),
        1,
        "and nothing beside it, got {before_stop:?}"
    );
    assert_eq!(before_stop[0].sequence_id, Some(typed_until));

    type_character(&live, 'c', &mut seq, |raw| pool.dispatch(raw));
    pool.shutdown();
    let after: Vec<ActionEvent> = action_rx.try_iter().collect();
    assert_eq!(
        type_values_of(&after),
        vec!["abc"],
        "the text typed on return is the next type, got {after:?}"
    );
}

/// Leaving with nothing typed writes nothing.
#[test]
fn regression_768_leaving_with_nothing_typed_writes_nothing() {
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    let mut pool = WorkerPool::new(
        3,
        action_tx,
        move |index, rx, queue_len, sender, pending| {
            let backend = MockBackend::new();
            thread::spawn(move || {
                let ep = Arc::new(AtomicU32::new(0));
                worker_loop(index, backend, rx, queue_len, sender, ep, pending, None);
            })
        },
    );
    pool.end_typing();
    pool.shutdown();
    let written: Vec<ActionEvent> = action_rx.try_iter().collect();
    assert!(written.is_empty(), "got {written:?}");
}

/// What each worker of a three-worker pool is sent when `events` are
/// dispatched in order: "event" for an event, "end typing" and "look at
/// focus" for the signals.
fn messages_sent_for(events: Vec<RawEvent>) -> Vec<Vec<&'static str>> {
    let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
    let sent: Vec<Arc<Mutex<Vec<&'static str>>>> =
        (0..3).map(|_| Arc::new(Mutex::new(Vec::new()))).collect();
    let worker_sent = sent.clone();
    let mut pool = WorkerPool::new(
        3,
        action_tx,
        move |index, rx, _queue_len, _sender, _pending| {
            let sent = Arc::clone(&worker_sent[index]);
            thread::spawn(move || loop {
                match rx.recv() {
                    Ok(WorkerMessage::Event(_)) => sent.lock().unwrap().push("event"),
                    Ok(WorkerMessage::EndTyping | WorkerMessage::PointerPressed) => {
                        sent.lock().unwrap().push("end typing")
                    }
                    Ok(WorkerMessage::EndScroll(_)) => sent.lock().unwrap().push("end scroll"),
                    Ok(WorkerMessage::LookAtFocus) => sent.lock().unwrap().push("look at focus"),
                    Ok(WorkerMessage::DescribeFocus { .. }) => {
                        sent.lock().unwrap().push("describe focus")
                    }
                    Ok(
                        WorkerMessage::UnrecordedKey { .. }
                        | WorkerMessage::AccentsNotKnown
                        | WorkerMessage::MarkDropTarget(_),
                    ) => sent.lock().unwrap().push("unrecorded key"),
                    Ok(WorkerMessage::Flush(_)) => {}
                    Ok(WorkerMessage::Shutdown) | Err(_) => break,
                }
            })
        },
    );
    for event in events {
        pool.dispatch(event);
    }
    pool.shutdown();
    let result = sent.iter().map(|w| w.lock().unwrap().clone()).collect();
    result
}

/// The event that ends the typing is routed like any other, to a worker that
/// is seldom the typing worker; the dispatcher tells the typing worker, in
/// the order of the events, so the `type` it holds goes out.
#[test]
fn regression_719_the_typing_worker_is_told_when_the_typing_ends() {
    for (name, ender) in typing_enders() {
        // These workers never report an event done, so the typing worker's
        // queue stays the longest and the ending event goes to another.
        let sent = messages_sent_for(vec![layout_key(1, 1000, 0x41), make_raw_event(ender, 1234)]);
        assert!(
            sent.iter()
                .any(|worker| worker.starts_with(&["event", "end typing"])),
            "{name}: the worker that got the key is told behind it, got {sent:?}"
        );
    }
}

/// A window that comes to the front has the typing worker look at the
/// control focused in it, behind the end of the typing (docent#761); no other
/// event does.
#[test]
fn a_window_that_comes_to_the_front_has_the_typing_worker_look_at_its_focus() {
    let sent = messages_sent_for(vec![
        layout_key(1, 1000, 0x41),
        make_raw_event(RawEventType::Foreground, 1234),
    ]);
    assert!(
        sent.iter()
            .any(|worker| worker == &["event", "end typing", "look at focus"]),
        "got {sent:?}"
    );
    for (name, event_type) in typing_enders()
        .into_iter()
        .filter(|(_, t)| !matches!(t, RawEventType::Foreground))
        .chain([
            ("scroll", RawEventType::Scroll),
            ("key", RawEventType::Keyboard),
        ])
    {
        let sent = messages_sent_for(vec![
            layout_key(1, 1000, 0x41),
            make_raw_event(event_type, 1234),
        ]);
        assert!(
            sent.iter().all(|w| !w.contains(&"look at focus")),
            "{name}: got {sent:?}"
        );
    }
}

/// Before any key, the look chooses the typing worker, and the keys follow
/// it there.
#[test]
fn a_look_before_any_key_chooses_the_typing_worker() {
    let sent = messages_sent_for(vec![
        make_raw_event(RawEventType::Foreground, 1234),
        layout_key(2, 1000, 0x41),
    ]);
    assert!(
        sent.iter()
            .any(|worker| worker.ends_with(&["look at focus", "event"])),
        "got {sent:?}"
    );
}

/// An event that ends no typing sends the typing worker nothing.
#[test]
fn an_event_that_ends_no_typing_sends_the_typing_worker_nothing() {
    for event_type in [
        RawEventType::Scroll,
        RawEventType::ValueChange,
        RawEventType::Keyboard,
        RawEventType::Selection,
    ] {
        let sent = messages_sent_for(vec![
            layout_key(1, 1000, 0x41),
            make_raw_event(event_type.clone(), 1234),
        ]);
        assert!(
            sent.iter().all(|w| !w.contains(&"end typing")),
            "{event_type:?}: got {sent:?}"
        );
    }
}

/// Regression: a worker told to shut down drained the events still queued
/// behind that message only up to the first message that was no event, so
/// the typing queued behind an end-of-typing signal or a commit's flush marker
/// was lost at the stop.
#[test]
fn regression_719_the_shutdown_drain_reads_past_messages_that_are_no_event() {
    let gate = closed_gate();
    let live = Arc::new(Mutex::new("ab".to_string()));
    let harness = WorkerTestHarness::new(TypingBackend::edit_live(&gate, &live));

    // The worker holds on the first key until the gate opens; everything
    // else queues behind it, the shutdown ahead of the rest.
    let t = now_ms();
    harness.send_event(layout_key(1, t, 0x41));
    thread::sleep(Duration::from_millis(100));
    harness.event_tx.send(WorkerMessage::Shutdown).unwrap();
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    harness.send_event(layout_key(2, t + 1, 0x42));
    let (ack_tx, ack_rx) = mpsc::channel::<usize>();
    harness.event_tx.send(WorkerMessage::Flush(ack_tx)).unwrap();
    harness.send_event(value_change(3, t + 2, 1234));
    open_gate(&gate);
    let events = harness.shutdown();

    assert_eq!(type_values_of(&events), vec!["ab"], "got {events:?}");
    assert!(
        ack_rx.try_recv().is_ok(),
        "a flush marker read during the drain is acknowledged"
    );
}

/// A value change that reaches the worker after the click that ended the
/// typing is the click's effect, not the text of the key before it: it is no
/// `type` and marks the field, and that key is its `key` (DCP-9).
#[test]
fn a_value_change_arriving_after_the_click_is_no_type_and_marks_the_field() {
    let gate = closed_gate();
    open_gate(&gate);
    let live = Arc::new(Mutex::new(String::new()));
    let harness = WorkerTestHarness::new(TypingBackend::edit_live(&gate, &live));

    let mut seq = 0;
    type_character(&live, 'a', &mut seq, |raw| harness.send_event(raw));
    // The second key's value change is late: the click is dispatched first.
    let t = now_ms();
    harness.send_event(layout_key(3, t, 0x42));
    let mut click = make_raw_event(RawEventType::Click, 1234);
    click.sequence_id = 4;
    click.timestamp = t + 1;
    harness.send_event(click);
    live.lock().unwrap().push('b');
    harness.send_event(value_change(5, t + 2, 1234));
    thread::sleep(Duration::from_millis(100));
    let mut seq = 5;
    type_character(&live, 'c', &mut seq, |raw| harness.send_event(raw));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["type a", "key b", "key c"],
        "got {events:?}"
    );
}

/// The value change that commits an input method composition pending on the
/// field is the field's `type`, also where it reaches the worker after the
/// click that moved the person away: the input method committed the text the
/// person composed, so the click is not its cause and the field is not marked
/// (DCP-9, text an input method commits).
#[test]
fn a_composition_committed_after_the_click_is_the_fields_type() {
    let gate = closed_gate();
    open_gate(&gate);
    let live = Arc::new(Mutex::new(String::new()));
    let harness = WorkerTestHarness::new(TypingBackend::edit_live(&gate, &live));

    let mut seq = 0;
    type_character(&live, 'a', &mut seq, |raw| harness.send_event(raw));
    let t = now_ms();
    harness.send_event(layout_key(3, t, 0x42));
    let mut click = make_raw_event(RawEventType::Click, 1234);
    click.sequence_id = 4;
    click.timestamp = t + 1;
    harness.send_event(click);
    live.lock().unwrap().push('b');
    let mut commit = value_change(5, t + 2, 1234);
    commit.callback_params[2] = VALUE_CHANGE_COMMITS_COMPOSITION;
    harness.send_event(commit);
    thread::sleep(Duration::from_millis(100));
    let mut seq = 5;
    type_character(&live, 'c', &mut seq, |raw| harness.send_event(raw));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        // The commit takes the field's value, and the field is not marked:
        // the key typed after it goes on with the same `type`.
        vec!["type a", "type abc"],
        "got {events:?}"
    );
}

/// A composition is pending on a control from a printable keystroke pressed
/// there with no menu open and the input method read as on, until that
/// control's next value change, which is its commit, and only that one
/// (DCP-9, text an input method commits).
#[test]
fn a_composition_is_pending_from_a_typing_key_with_the_input_method_on_to_its_commit() {
    const N: u32 = 0x4E;
    const SPACE: u32 = 0x20;
    const END: u32 = 0x23;
    const PROCESS_KEY: u32 = 0xE5;

    let mut pending = PendingComposition::default();
    assert!(!pending.take_commit(7), "nothing is pending at first");

    pending.key_down(7, 1, Some(true), N, true);
    assert!(
        pending.is_pending_on(7),
        "a composition is pending on the control"
    );
    assert!(!pending.is_pending_on(8));
    assert!(pending.is_pending_on(7), "asking ends nothing");
    assert!(
        !pending.take_commit(8),
        "another control's change commits nothing"
    );
    assert!(
        pending.take_commit(7),
        "the control's next change is the commit"
    );
    assert!(!pending.take_commit(7), "and only that one");
    assert!(!pending.is_pending_on(7), "the commit ends the composition");

    pending.key_down(7, 1, Some(false), N, true);
    assert!(
        !pending.take_commit(7),
        "a key with the input method off composes nothing"
    );

    pending.key_down(7, 1, Some(true), END, true);
    assert!(
        !pending.take_commit(7),
        "a key that is no typing key composes nothing"
    );

    pending.key_down(7, 1, Some(true), SPACE, true);
    pending.key_down(9, 1, Some(true), PROCESS_KEY, true);
    assert!(
        !pending.take_commit(7),
        "the pending composition moved with the typing"
    );
    assert!(pending.take_commit(9));

    pending.key_down(0, 1, Some(true), N, true);
    assert!(
        !pending.take_commit(0),
        "a key on no control composes nothing"
    );
}

/// Regression (docent#1113): the person composes in one program, clicks
/// into another and types there before the first program, held at its first
/// use of the input method, has committed. The keys typed in the second
/// program ended the composition pending in the first, so the commit that
/// came once the first program answered was no `type`, and the composed text
/// was in no action. A key in another program's thread of windows ends
/// nothing in this one: each has its own pending composition (DCP-9, text an
/// input method commits).
#[test]
fn regression_1113_keys_typed_in_another_program_leave_a_pending_composition_to_its_commit() {
    const N: u32 = 0x4E;
    const I: u32 = 0x49;
    const SPACE: u32 = 0x20;
    const S: u32 = 0x53;
    const E: u32 = 0x45;
    const ENTER: u32 = 0x0D;
    const FIRST: (i64, u32) = (7, 100);
    const SECOND: (i64, u32) = (8, 200);

    // The run of 2026-12-19: `n` read with the input method on, `i` and
    // Space unread, then `s`, `e` in the second Notepad with its input
    // method read as off, and only then the first Notepad's value change.
    let mut pending = PendingComposition::default();
    pending.key_down(FIRST.0, FIRST.1, Some(true), N, true);
    pending.key_down(FIRST.0, FIRST.1, None, I, true);
    pending.key_down(FIRST.0, FIRST.1, None, SPACE, true);
    pending.key_down(SECOND.0, SECOND.1, Some(false), S, true);
    pending.key_down(SECOND.0, SECOND.1, Some(false), E, true);
    assert!(
        pending.is_pending_on(FIRST.0),
        "typing in another program ends nothing in the first"
    );
    assert!(
        pending.take_commit(FIRST.0),
        "the first program's late value change is the commit"
    );
    assert!(!pending.take_commit(FIRST.0), "and only that one");

    // Unread keys, a shortcut and Escape in the second program end nothing
    // in the first either.
    pending.key_down(FIRST.0, FIRST.1, Some(true), N, true);
    pending.key_down(SECOND.0, SECOND.1, None, S, true);
    pending.key_down(SECOND.0, SECOND.1, Some(false), S, false);
    pending.key_down(SECOND.0, SECOND.1, Some(false), 0x1B, true);
    assert!(pending.is_pending_on(FIRST.0));

    // A composition started in the second program is its own: both commit,
    // in either order.
    pending.key_down(SECOND.0, SECOND.1, Some(true), N, true);
    assert!(pending.is_pending_on(FIRST.0) && pending.is_pending_on(SECOND.0));
    assert!(pending.take_commit(SECOND.0));
    assert!(pending.take_commit(FIRST.0));

    // Within one program the rule stands: a key on another control of the
    // same thread ends the composition, and what ends one in the second
    // program ends it there.
    pending.key_down(FIRST.0, FIRST.1, Some(true), N, true);
    pending.key_down(9, FIRST.1, Some(true), ENTER, true);
    assert!(
        !pending.is_pending_on(FIRST.0),
        "a key on another control of the same program ends it"
    );
    pending.key_down(FIRST.0, FIRST.1, Some(true), N, true);
    pending.key_down(SECOND.0, SECOND.1, Some(true), N, true);
    pending.key_down(SECOND.0, SECOND.1, Some(true), 0x1B, true);
    assert!(
        !pending.is_pending_on(SECOND.0),
        "Escape gives the second up"
    );
    assert!(pending.is_pending_on(FIRST.0), "and leaves the first");

    // A press on a field and a window closing end that field's own.
    pending.key_down(SECOND.0, SECOND.1, Some(true), N, true);
    pending.pointer_press_on(SECOND.0);
    assert!(!pending.is_pending_on(SECOND.0) && pending.is_pending_on(FIRST.0));
    pending.window_gone(FIRST.0);
    assert!(!pending.is_pending_on(FIRST.0));

    // More programs composing at once than are kept: the oldest is let go,
    // the newest are kept.
    for program in 1..=5u32 {
        pending.key_down(i64::from(program) * 10, program, Some(true), N, true);
    }
    assert!(!pending.is_pending_on(10), "the oldest is let go");
    for program in 2..=5i64 {
        assert!(pending.take_commit(program * 10), "program {program}");
    }
}

/// What ends a composition with no commit, so that no later change of the
/// field is taken for one: a shortcut or a key with a menu open starts none;
/// Escape gives it up; a key with the input method off, or a key on another
/// control, ends it; a pointer press on the field itself, and the field's
/// window closing, end it (DCP-9).
#[test]
fn a_composition_ends_with_no_commit_at_escape_a_press_on_its_field_or_its_window_closing() {
    const N: u32 = 0x4E;
    const C: u32 = 0x43;
    const ESCAPE: u32 = 0x1B;
    const BACKSPACE: u32 = 0x08;
    const END: u32 = 0x23;
    const SPACE: u32 = 0x20;

    let mut pending = PendingComposition::default();
    pending.key_down(7, 1, Some(true), C, false);
    assert!(
        !pending.is_pending_on(7),
        "a shortcut or a key in an open menu composes nothing"
    );

    pending.key_down(7, 1, Some(true), N, true);
    pending.key_down(7, 1, Some(true), C, false);
    assert!(
        !pending.is_pending_on(7),
        "a shortcut or a key in an open menu ends a composition, so a paste or a menu command is no commit"
    );
    pending.key_down(7, 1, Some(true), N, true);
    pending.key_down(7, 1, None, N, true);
    pending.key_down(7, 1, None, SPACE, true);
    assert!(
        pending.is_pending_on(7),
        "a key whose input method state was not read (the program busy composing) ends nothing"
    );
    pending.key_down(8, 1, None, N, true);
    assert!(
        !pending.is_pending_on(7),
        "an unread key on another control still ends it"
    );
    pending.key_down(7, 1, None, N, true);
    assert!(
        !pending.is_pending_on(7),
        "an unread key starts no composition"
    );

    pending.key_down(7, 1, Some(true), N, true);
    pending.key_down(7, 1, Some(true), ESCAPE, true);
    assert!(!pending.is_pending_on(7), "Escape gives the composition up");

    pending.key_down(7, 1, Some(true), N, true);
    pending.key_down(7, 1, Some(true), BACKSPACE, true);
    assert!(pending.is_pending_on(7), "Backspace edits the composition");
    pending.key_down(7, 1, Some(false), BACKSPACE, true);
    assert!(
        !pending.is_pending_on(7),
        "a key with the input method off ends it"
    );

    pending.key_down(7, 1, Some(true), N, true);
    pending.key_down(8, 1, Some(true), END, true);
    assert!(
        !pending.is_pending_on(7),
        "a key on another control ends it"
    );

    pending.key_down(7, 1, Some(true), N, true);
    pending.pointer_press_on(8);
    assert!(
        pending.is_pending_on(7),
        "a press elsewhere is the move away"
    );
    pending.pointer_press_on(7);
    assert!(
        !pending.is_pending_on(7),
        "a press on the field itself ends it"
    );

    pending.key_down(7, 1, Some(true), N, true);
    pending.window_gone(8);
    assert!(pending.is_pending_on(7));
    pending.window_gone(7);
    assert!(
        !pending.is_pending_on(7),
        "the field's window closing ends it"
    );
}

/// A scroll or a pointer move is no end to the typing: the text typed around
/// it stays the one `type`.
#[test]
fn a_scroll_between_the_keys_leaves_the_typing_one_type() {
    let gate = closed_gate();
    open_gate(&gate);
    let live = Arc::new(Mutex::new(String::new()));
    let harness = WorkerTestHarness::new(TypingBackend::edit_live(&gate, &live));

    let mut seq = 0;
    for character in "ab".chars() {
        type_character(&live, character, &mut seq, |raw| harness.send_event(raw));
        seq += 1;
        let mut scroll = make_raw_event(RawEventType::Scroll, 1234);
        scroll.sequence_id = seq;
        scroll.timestamp = now_ms();
        scroll.scroll_delta = 10.0;
        harness.send_event(scroll);
    }
    let events = harness.shutdown();

    assert_eq!(type_values_of(&events), vec!["ab"], "got {events:?}");
}

// Regression: #810 — a wheel turn over a window the session had not
// introduced has a foreground event dispatched ahead of it, which ended the
// typing in the field, so one text was written as two type actions
// https://github.com/Arsarneq/docent/issues/810
#[test]
fn regression_810_a_wheel_over_a_window_not_yet_introduced_leaves_the_typing_one_type() {
    let gate = closed_gate();
    open_gate(&gate);
    let live = Arc::new(Mutex::new(String::new()));
    let harness = WorkerTestHarness::new(TypingBackend::edit_live(&gate, &live));

    let mut seq = 0;
    for character in "ab".chars() {
        type_character(&live, character, &mut seq, |raw| harness.send_event(raw));
    }
    // The wheel over the second window, as the Input_Thread dispatches it:
    // the switch that introduces that window, then the scroll.
    seq += 1;
    let mut switch = make_raw_event(RawEventType::Foreground, 5678);
    switch.sequence_id = seq;
    switch.timestamp = now_ms();
    switch.callback_params[3] = docent_desktop_lib::capture::worker_pool::SWITCH_BEFORE_ITS_ACTION;
    harness.send_event(switch);
    seq += 1;
    let mut scroll = make_raw_event(RawEventType::Scroll, 5678);
    scroll.sequence_id = seq;
    scroll.timestamp = now_ms();
    scroll.scroll_delta = 10.0;
    harness.send_event(scroll);
    type_character(&live, 'c', &mut seq, |raw| harness.send_event(raw));
    let events = harness.shutdown();

    assert_eq!(type_values_of(&events), vec!["abc"], "got {events:?}");
}

/// The switch dispatched ahead of a first action over an inactive window is
/// marked, so it ends no typing (docent#810); one into the window in front
/// counts as that window's activation (DCP-20) and is not.
#[test]
fn a_switch_ahead_of_an_action_is_marked_only_for_a_window_not_in_front() {
    use docent_desktop_lib::capture::worker_pool::{switch_before_event, SWITCH_BEFORE_ITS_ACTION};
    let mut action = make_raw_event(RawEventType::Scroll, 5678);
    action.timestamp = 4321;

    let inactive = switch_before_event(&action, 5678, 1234, 42, Some("B".to_string()));
    assert!(matches!(inactive.event_type, RawEventType::Foreground));
    assert_eq!(inactive.window_handle, 5678);
    assert_eq!(inactive.process_id, 42);
    assert_eq!(inactive.timestamp, 4321);
    assert_eq!(inactive.window_title.as_deref(), Some("B"));
    assert_eq!(inactive.callback_params[3], SWITCH_BEFORE_ITS_ACTION);

    let in_front = switch_before_event(&action, 5678, 5678, 42, None);
    assert_eq!(in_front.callback_params[3], 0);
}

/// Regression: the last recorded value was kept per selector alone, so a value
/// typed in one window hid the same value arriving in another window whose
/// element has an equal selector (two documents of one application).
#[test]
fn regression_noissue_the_same_value_in_a_second_window_is_its_own_type() {
    let gate = closed_gate();
    open_gate(&gate);
    let harness = WorkerTestHarness::new(TypingBackend::edit(&gate, "keep"));

    let t = now_ms();
    harness.send_event(value_change(1, t, 100));
    harness.send_event(value_change(2, t + 1, 200));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        type_values_of(&events),
        vec!["keep", "keep"],
        "got {events:?}"
    );
    let contexts: Vec<Option<i64>> = events.iter().map(|e| e.context_id).collect();
    assert_eq!(contexts, vec![Some(100), Some(200)]);
}

// ---------------------------------------------------------------------------
// A key or value change described late names its own element, or none
// ---------------------------------------------------------------------------
//
// A worker describes a keystroke or a value change by asking for the focused
// element when it gets to the event. By then focus may have moved: the window
// closed, the person went to another window or another control. These tests
// move the focus between the event and its description.

/// What the screen looks like at the moment a worker asks.
#[derive(Clone)]
struct FocusScene {
    epoch: u64,
    foreground: i64,
    element: ElementDescription,
}

fn scene_element(tag: &str, selector: &str, text: Option<&str>) -> ElementDescription {
    ElementDescription {
        tag: tag.to_string(),
        id: Some(selector.to_string()),
        name: Some(selector.to_string()),
        text: text.map(str::to_string),
        value: text.map(str::to_string),
        selector: selector.to_string(),
        ..Default::default()
    }
}

/// A backend whose focus the test moves; it counts focused-element queries.
/// An element's identity is its `id`: two descriptions with one `id` are the
/// same element, whatever their selectors say.
struct MovingFocusBackend {
    scene: Arc<Mutex<FocusScene>>,
    queries: Arc<AtomicU64>,
    marked: Mutex<Option<String>>,
    /// The element marked by the call to `focused_element_marked` before the
    /// last.
    marked_before: Mutex<Option<String>>,
    /// The focused-element query fails.
    fails: bool,
    /// The backend cannot say whether the focused element is the marked one.
    no_marks: bool,
    /// The element at any point is the focused one (a drop on the field).
    points_at_focus: bool,
    /// The provider the element at a point is described with, where the test
    /// sets one (the focused element keeps its own).
    point_provider: Option<docent_desktop_lib::capture::ProvidedBy>,
    controls: Arc<Mutex<Controls>>,
    /// Making a description whole moves the focus, as the person can while
    /// a large window is searched: the person's half of the count steps on,
    /// and the whole description names itself `(whole)`.
    whole_moves_focus: bool,
    /// What making a description whole reads instead of the first
    /// description, where the test sets it: the element as it stands at the
    /// second read.
    whole_read: Option<fn(&ElementDescription) -> ElementDescription>,
}

/// The controls (window handles that take the keyboard focus) of the dialog,
/// as the test arranges them, and how often the backend was asked about them.
#[derive(Default)]
struct Controls {
    /// The control that holds the keyboard focus right now.
    focused: i64,
    /// Live controls that can hold the focus only themselves.
    own: HashMap<i64, ElementDescription>,
    /// Live windows that hold other focusable elements.
    shared: Vec<i64>,
    /// The title of the dialog.
    title: String,
    descriptions: u64,
    value_reads: u64,
    nature_looks: u64,
    /// The number of the latest key the Input_Thread dispatched, by window;
    /// a window not in it answers `0`, the platform numbering none.
    latest_keys: HashMap<i64, u64>,
    /// Scripted value reads, first first: the value a control read answers
    /// and the number of the latest key dispatched in the control's window
    /// once the read finished, or `None` where the read answers nothing.
    reads: VecDeque<Option<(&'static str, u64)>>,
    /// The dialog's window answers no message in time (a hung program).
    hung: bool,
    /// The focused element is the desktop itself (a menu is open).
    desktop_focused: bool,
    /// The id of the process that owns the dialog.
    process_id: u32,
    /// The control a selection event is about, as the backend resolves it.
    selection: Option<SelectionControl>,
    /// The values a field's own value-change event carried (desktop capture
    /// DCP-18), in the order the desktop received them: the id of the element
    /// the event came from, the number of the latest key of its window when
    /// the desktop received the event, and what the event brought.
    carried: Vec<Carried>,
    /// The ids of the elements whose value the worker asked to have watched,
    /// in the order asked.
    watched: Vec<String>,
    /// How many times the worker asked to watch no field.
    ended: u64,
    /// How many times the worker asked which control holds the focus.
    focus_looks: u64,
    /// The value listener's slot, holding the events of the field watched
    /// last (see `watch_value`).
    slot: Arc<Slot>,
    /// The controls that answer, when asked now, that they are password
    /// fields, whatever their description said.
    password: Vec<i64>,
    /// The controls whose window carries the password style now, whatever
    /// their description said (an edit control a program turned in place).
    password_style: Vec<i64>,
    /// Events of a field received only after the worker's ask for a carried
    /// value numbered as given (counted from 1), each kept as `carry` keeps
    /// it once that ask is answered.
    later: Vec<(u64, Carried)>,
    /// How many times the worker asked for a carried value.
    asks: u64,
    /// The element each focus report names (window, object id, child id), as
    /// the accessibility interfaces give it; a report not in it gives none.
    reported: HashMap<(i64, i64, i64), ElementDescription>,
    /// How many times the worker asked for the element of a focus report.
    report_looks: u64,
}

/// One value a field's own value-change event carried, as [`Controls`]
/// holds it.
type Carried = (&'static str, u64, Ev);

/// What a field's own value-change event brought, as the test gives it.
#[derive(Clone, Copy, Debug)]
enum Ev {
    /// Its password answer read no password field, and it carried this text.
    Text(&'static str),
    /// Its password answer read a password field.
    Password,
    /// It brought no password answer.
    NoAnswer,
}

/// The event `event` is, as the listener keeps it.
fn carried_event(event: Ev) -> CarriedEvent {
    match event {
        Ev::Text(text) => CarriedEvent::Value(text.to_string()),
        Ev::Password => CarriedEvent::Password,
        Ev::NoAnswer => CarriedEvent::NoAnswer,
    }
}

impl Controls {
    /// The field's own event `carried`, received now: the slot keeps it where
    /// its field is the one watched.
    fn carry(&mut self, carried: Carried) {
        self.carried.push(carried);
        let (element, stamp, event) = carried;
        if self.watched.last().map(String::as_str) == Some(element) {
            let watch = self.watched.len() as u64;
            self.slot.keep(watch, stamp, carried_event(event));
        }
    }

    fn nature(&self, control: i64) -> ControlNature {
        if let Some(element) = self.own.get(&control) {
            ControlNature::Own {
                password: element.element_type.as_deref() == Some("password"),
            }
        } else if self.shared.contains(&control) {
            ControlNature::Shared
        } else {
            ControlNature::Gone
        }
    }
}

/// A backend with the handles a test moves its focus and its controls by.
type WithControls = (
    MovingFocusBackend,
    Arc<Mutex<FocusScene>>,
    Arc<AtomicU64>,
    Arc<Mutex<Controls>>,
);

impl MovingFocusBackend {
    fn new(scene: FocusScene) -> (Self, Arc<Mutex<FocusScene>>, Arc<AtomicU64>) {
        let scene = Arc::new(Mutex::new(scene));
        let queries = Arc::new(AtomicU64::new(0));
        (
            Self {
                scene: Arc::clone(&scene),
                queries: Arc::clone(&queries),
                marked: Mutex::new(None),
                marked_before: Mutex::new(None),
                fails: false,
                no_marks: false,
                points_at_focus: false,
                point_provider: None,
                controls: Arc::default(),
                whole_moves_focus: false,
                whole_read: None,
            },
            scene,
            queries,
        )
    }

    /// A backend that also knows the dialog's controls.
    fn with_controls(scene: FocusScene, controls: Controls) -> WithControls {
        let (mut backend, scene, queries) = Self::new(scene);
        backend.controls = Arc::new(Mutex::new(controls));
        let controls = Arc::clone(&backend.controls);
        (backend, scene, queries, controls)
    }
}

impl AccessibilityBackend for MovingFocusBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }

    fn cleanup(&mut self) {}

    fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
        self.points_at_focus.then(|| {
            let mut element = self.scene.lock().unwrap().element.clone();
            if self.point_provider.is_some() {
                element.provided_by = self.point_provider;
            }
            element
        })
    }

    fn focused_element(&self) -> Option<ElementDescription> {
        self.queries.fetch_add(1, Ordering::SeqCst);
        if self.fails {
            return None;
        }
        Some(self.scene.lock().unwrap().element.clone())
    }

    fn focused_is_desktop(&self) -> bool {
        self.controls.lock().unwrap().desktop_focused
    }

    fn focused_element_marked(&self) -> Option<ElementDescription> {
        // Nothing is marked unless this call describes an element.
        let before = self.marked.lock().unwrap().take();
        *self.marked_before.lock().unwrap() = before;
        let element = self.focused_element()?;
        *self.marked.lock().unwrap() = element.id.clone();
        Some(element)
    }

    fn settle_marked(&self, mut first: ElementDescription) -> ElementDescription {
        if let Some(read) = self.whole_read {
            return read(&first);
        }
        if self.whole_moves_focus {
            self.scene.lock().unwrap().epoch += 1 << 32;
            first.selector = format!("{} (whole)", first.selector);
        }
        first
    }

    fn same_as_marked_before(&self) -> Option<bool> {
        if self.no_marks {
            return None;
        }
        let marked = self.marked.lock().unwrap().clone()?;
        let before = self.marked_before.lock().unwrap().clone()?;
        Some(marked == before)
    }

    fn focused_is_marked(&self) -> Option<bool> {
        if self.no_marks {
            return None;
        }
        let focused = self.scene.lock().unwrap().element.id.clone();
        Some(focused.is_some() && focused == *self.marked.lock().unwrap())
    }

    fn focus_epoch(&self) -> u64 {
        self.scene.lock().unwrap().epoch
    }

    /// Top-level windows are compared, as the platform's backend compares
    /// them: a value change comes from a control inside the window.
    fn is_foreground_window(&self, window_handle: i64) -> bool {
        self.scene.lock().unwrap().foreground == self.root_window_handle(window_handle)
    }

    fn focused_control(&self) -> i64 {
        let mut controls = self.controls.lock().unwrap();
        controls.focus_looks += 1;
        controls.focused
    }

    fn control_nature(&self, control: i64) -> ControlNature {
        let mut controls = self.controls.lock().unwrap();
        controls.nature_looks += 1;
        controls.nature(control)
    }

    fn describe_control(&self, control: i64) -> ControlLook {
        let mut controls = self.controls.lock().unwrap();
        controls.descriptions += 1;
        if let Some(element) = controls.own.get(&control) {
            ControlLook::Own(Box::new(element.clone()))
        } else if controls.shared.contains(&control) {
            ControlLook::Shared
        } else {
            ControlLook::Gone
        }
    }

    fn describe_focus_event(
        &self,
        window: i64,
        object: i64,
        child: i64,
    ) -> Option<ElementDescription> {
        let mut controls = self.controls.lock().unwrap();
        controls.report_looks += 1;
        controls.reported.get(&(window, object, child)).cloned()
    }

    fn control_value(&self, control: i64) -> Option<String> {
        let mut controls = self.controls.lock().unwrap();
        controls.value_reads += 1;
        if let Some(answer) = controls.reads.pop_front() {
            let (value, latest) = answer?;
            controls
                .latest_keys
                .insert(self.root_window_handle(control), latest);
            return Some(value.to_string());
        }
        controls.own.get(&control).and_then(|e| e.text.clone())
    }

    fn control_is_password(&self, control: i64) -> bool {
        self.controls.lock().unwrap().password.contains(&control)
    }

    fn control_has_password_style(&self, control: i64) -> bool {
        self.controls
            .lock()
            .unwrap()
            .password_style
            .contains(&control)
    }

    fn keys_dispatched(&self, window: i64) -> u64 {
        let controls = self.controls.lock().unwrap();
        controls.latest_keys.get(&window).copied().unwrap_or(0)
    }

    /// Notes the field asked for by its id: the control's, or the marked
    /// element's. Its watch is its place among the fields asked for, and the
    /// listener's slot keeps, in the order given, each event the test gave
    /// for that field.
    fn watch_value(&self, control: i64, _window: i64) -> u64 {
        let id = if control != 0 {
            let controls = self.controls.lock().unwrap();
            controls.own.get(&control).and_then(|e| e.id.clone())
        } else {
            self.marked.lock().unwrap().clone()
        };
        let Some(id) = id else { return 0 };
        let mut controls = self.controls.lock().unwrap();
        let key = field_key(&id);
        controls.watched.push(id);
        let watch = controls.watched.len() as u64;
        controls.slot.begin_field(watch, Some(key));
        let id = controls.watched.last().cloned().unwrap_or_default();
        for &(element, stamp, event) in &controls.carried {
            if element == id {
                controls.slot.keep(watch, stamp, carried_event(event));
            }
        }
        watch
    }

    /// What the listener's slot gives for `watch` and the key numbered
    /// `number`.
    fn carried_value(&self, watch: u64, number: u64) -> Option<CarriedValue> {
        let mut controls = self.controls.lock().unwrap();
        let given = controls.slot.take(watch, number);
        controls.asks += 1;
        let asks = controls.asks;
        let arriving: Vec<Carried> = controls
            .later
            .iter()
            .filter(|(after, _)| *after == asks)
            .map(|(_, carried)| *carried)
            .collect();
        for carried in arriving {
            controls.carry(carried);
        }
        given
    }

    fn watch_field_marked_before(&self, watch: u64) -> bool {
        self.controls.lock().unwrap().slot.marked_before(watch)
    }

    fn end_value_watch(&self) {
        let mut controls = self.controls.lock().unwrap();
        controls.ended += 1;
        controls.slot.begin(0);
    }

    fn answers_promptly(&self, control: i64) -> bool {
        !(self.controls.lock().unwrap().hung && self.root_window_handle(control) == DIALOG)
    }

    /// The dialog's process is the test's to set; every other window, the
    /// dialog's owner among them, is in the process the test events come from.
    fn process_id_of(&self, window_handle: i64) -> u32 {
        if window_handle == DIALOG {
            self.controls.lock().unwrap().process_id
        } else {
            EVENT_PROCESS
        }
    }

    fn window_title(&self, _window_handle: i64) -> String {
        self.controls.lock().unwrap().title.clone()
    }

    fn process_name(&self, _window_handle: i64) -> String {
        "test.exe".to_string()
    }

    fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
        None
    }

    fn root_window_handle(&self, window_handle: i64) -> i64 {
        // The dialog's fields are windows inside it, alive or gone.
        if window_handle == FIELD || window_handle == OTHER_FIELD {
            DIALOG
        } else {
            window_handle
        }
    }

    fn window_rect(&self, _window_handle: i64) -> Option<docent_desktop_lib::capture::WindowRect> {
        None
    }

    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        None
    }

    fn selection_control(&self, _raw: &RawEvent) -> Option<SelectionControl> {
        self.controls.lock().unwrap().selection.clone()
    }
}

const DIALOG: i64 = 1234;
const OTHER_WINDOW: i64 = 999;

fn file_name_field(text: &str) -> FocusScene {
    FocusScene {
        epoch: 1,
        foreground: DIALOG,
        element: scene_element("Edit", "Dialog > Edit:File name", Some(text)),
    }
}

/// A key or value change of the dialog, dispatched while its field had focus.
fn in_dialog(mut raw: RawEvent) -> RawEvent {
    raw.window_handle = DIALOG;
    raw.focus_epoch = 1;
    raw
}

/// `key` and `type` actions as `"key <name> on <selector>"` and
/// `"type <value> on <selector>"`, in the order written.
fn typed_actions_of(events: &[ActionEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, element, .. } => {
                Some(format!("key {key} on {}", element.selector))
            }
            ActionPayload::Type { value, element, .. } => {
                Some(format!("type {value} on {}", element.selector))
            }
            _ => None,
        })
        .collect()
}

/// Regression for docent#688: Backspace pressed in a dialog's field was
/// described after the dialog had closed and named the document behind it.
/// With nothing known about the dialog's field, the key names no element.
#[test]
fn regression_688_a_key_described_after_its_window_closed_names_no_element() {
    let (backend, _scene, _) = MovingFocusBackend::new(FocusScene {
        epoch: 2,
        foreground: OTHER_WINDOW,
        element: scene_element("Edit", "Document > Edit:Text Editor", Some("text")),
    });
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x08))); // Backspace

    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    assert_eq!(typed_actions_of(&events), vec!["key Backspace on "]);
    let element = events
        .iter()
        .find_map(|e| match &e.payload {
            ActionPayload::Key { element, .. } => Some(element),
            _ => None,
        })
        .unwrap();
    assert_eq!(element.tag, "Unknown", "got {element:?}");
}

/// Regression for docent#688 and docent#689: Enter pressed in a field was
/// described after focus had gone to another window (the recorder's own, in
/// the report). The field was described for the keys before it, under the same
/// focus, so Enter is recorded on the field.
#[test]
fn regression_688_a_late_key_is_recorded_on_the_element_its_focus_was_described_as() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field("a"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(packet_key(1, t, u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    *scene.lock().unwrap() = FocusScene {
        epoch: 2,
        foreground: OTHER_WINDOW,
        element: scene_element("Edit", "Recorder > Edit:narration-input", Some("")),
    };
    harness.send_event(in_dialog(layout_key(2, t + 1, 0x0D))); // Enter

    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key a on Dialog > Edit:File name",
            "key Enter on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
}

/// Regression for docent#690: a value change described after focus had gone to
/// another window was recorded as a `type` on the newly focused element, with
/// that element's name as the value. It is no `type`; the keys it would have
/// superseded are kept, on their own field.
#[test]
fn regression_690_a_value_change_described_after_focus_left_its_window_is_no_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field("hi"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(packet_key(1, t, u16::from(b'h'))));
    harness.send_event(in_dialog(packet_key(2, t + 1, u16::from(b'i'))));
    thread::sleep(Duration::from_millis(150));
    *scene.lock().unwrap() = FocusScene {
        epoch: 2,
        foreground: OTHER_WINDOW,
        element: scene_element("Window", "Window:Calculator", Some("Calculator")),
    };
    harness.send_event(in_dialog(value_change(3, t + 2, DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key h on Dialog > Edit:File name",
            "key i on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
}

/// Regression for docent#690: the same inside one window. Focus went from the
/// field to a button of the same dialog before the value change was described;
/// the button is not the element the value change belongs to.
#[test]
fn regression_690_a_value_change_described_after_focus_moved_within_its_window_is_no_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field("hi"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(packet_key(1, t, u16::from(b'h'))));
    harness.send_event(in_dialog(packet_key(2, t + 1, u16::from(b'i'))));
    thread::sleep(Duration::from_millis(150));
    *scene.lock().unwrap() = FocusScene {
        epoch: 2,
        foreground: DIALOG,
        element: scene_element("Button", "Dialog > Button:Save", Some("Save")),
    };
    harness.send_event(in_dialog(value_change(3, t + 2, DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key h on Dialog > Edit:File name",
            "key i on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
}

/// A focus change was counted, but the same element of the same window is
/// still focused (a program that reports focus again while one types): the
/// value change is the field's `type` as before.
#[test]
fn a_value_change_after_a_counted_focus_change_back_on_the_same_element_is_its_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field("hi"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(packet_key(1, t, u16::from(b'h'))));
    harness.send_event(in_dialog(packet_key(2, t + 1, u16::from(b'i'))));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().epoch = 2;
    harness.send_event(in_dialog(value_change(3, t + 2, DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type hi on Dialog > Edit:File name"],
        "got {events:?}"
    );
}

/// Keys typed into a password field and described after focus left it stay
/// part of the field's masked `type`: the field was described as a password
/// field under the same focus.
#[test]
fn late_keys_of_a_password_field_stay_in_its_masked_type() {
    let mut field = file_name_field("");
    field.element.element_type = Some("password".to_string());
    field.element.text = None;
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(packet_key(1, t, u16::from(b'p'))));
    thread::sleep(Duration::from_millis(150));
    *scene.lock().unwrap() = FocusScene {
        epoch: 2,
        foreground: OTHER_WINDOW,
        element: scene_element("Edit", "Document > Edit:Text Editor", Some("text")),
    };
    harness.send_event(in_dialog(packet_key(2, t + 1, u16::from(b'w'))));
    harness.send_event(in_dialog(layout_key(3, t + 2, 0x0D))); // Enter

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "type •••••••• on Dialog > Edit:File name",
            "key Enter on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
}

/// Text keys whose window was gone before the first of them could be
/// described: nothing shows the field was not a password field, so no
/// character is written. They are one masked `type` on no element; the
/// control key behind them is a key on no element.
#[test]
fn text_keys_described_after_their_window_closed_are_one_masked_type() {
    let (backend, _scene, _) = MovingFocusBackend::new(FocusScene {
        epoch: 2,
        foreground: OTHER_WINDOW,
        element: scene_element("Edit", "Document > Edit:Text Editor", Some("text")),
    });
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(packet_key(1, t, u16::from(b'p'))));
    harness.send_event(in_dialog(value_change(2, t + 1, DIALOG)));
    harness.send_event(in_dialog(packet_key(3, t + 2, u16::from(b'w'))));
    harness.send_event(in_dialog(value_change(4, t + 3, DIALOG)));
    harness.send_event(in_dialog(layout_key(5, t + 4, 0x0D))); // Enter

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type •••••••• on ", "key Enter on "],
        "got {events:?}"
    );
}

/// A `type` is pending for the first character when the window closes; the
/// value changes of the later characters are dropped. The pending `type` must
/// not discard their keys when it is written: the recording holds the `type`
/// and then every later key.
#[test]
fn keys_kept_after_a_dropped_value_change_survive_the_pending_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field("r"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(packet_key(1, t, u16::from(b'r'))));
    harness.send_event(in_dialog(value_change(2, t + 1, DIALOG)));
    thread::sleep(Duration::from_millis(100));
    *scene.lock().unwrap() = FocusScene {
        epoch: 2,
        foreground: OTHER_WINDOW,
        element: scene_element("Edit", "Document > Edit:Text Editor", Some("text")),
    };
    harness.send_event(in_dialog(packet_key(3, t + 2, u16::from(b'e'))));
    harness.send_event(in_dialog(value_change(4, t + 3, DIALOG)));
    harness.send_event(in_dialog(packet_key(5, t + 4, u16::from(b'p'))));
    harness.send_event(in_dialog(value_change(6, t + 5, DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "type r on Dialog > Edit:File name",
            "key e on Dialog > Edit:File name",
            "key p on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
}

/// Backspace starts a new focus count behind itself, so the value change it
/// causes carries a count no key was described under. Described after focus
/// moved to a button of the same window, it is still no `type` on the button:
/// the button is not the element the last key was recorded on.
#[test]
fn regression_690_a_value_change_under_a_count_of_its_own_is_checked_against_the_last_key() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field("ab"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(packet_key(1, t, u16::from(b'a'))));
    harness.send_event(in_dialog(layout_key(2, t + 1, 0x08))); // Backspace
    thread::sleep(Duration::from_millis(150));
    *scene.lock().unwrap() = FocusScene {
        epoch: 3,
        foreground: DIALOG,
        element: scene_element("Button", "Dialog > Button:Save", Some("Save")),
    };
    let mut late = value_change(3, t + 2, DIALOG);
    late.focus_epoch = 2;
    harness.send_event(late);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key a on Dialog > Edit:File name",
            "key Backspace on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
}

/// A program moves the focus to its next field without reporting it (no focus
/// change is counted). While the key's window is in front and the count
/// stands, the remembered element is confirmed against the focused one, so
/// the next key is described afresh, on the field it went to.
#[test]
fn a_focus_move_the_program_did_not_report_is_noticed_at_the_next_key() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(layout_key(1, t, 0x70))); // F1, on the first field
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = scene_element("Edit", "Dialog > Edit:Second", Some(""));
    harness.send_event(in_dialog(layout_key(2, t + 1, 0x71))); // F2

    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key F1 on Dialog > Edit:File name",
            "key F2 on Dialog > Edit:Second"
        ],
        "got {events:?}"
    );
}

/// The first character changes the window's title, and with it the selector
/// of the field (an editor whose title gains a "modified" mark). The value
/// change is still the `type` of the element the key went to: it is the same
/// element, described differently.
#[test]
fn a_value_change_on_the_same_element_under_a_changed_selector_is_its_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(packet_key(1, t, u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.selector = "*Dialog > Edit:File name".to_string();
        scene.element.text = Some("h".to_string());
        scene.element.value = Some("h".to_string());
    }
    harness.send_event(in_dialog(value_change(2, t + 1, DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type h on *Dialog > Edit:File name"],
        "got {events:?}"
    );
}

/// The window's title changes while the person types on (an editor adds or
/// drops its "modified" mark), and the selector of the field with it. The
/// typing is one `type` still: the field is the same, under another title.
#[test]
fn regression_734_typing_across_a_change_of_the_window_title_is_one_type() {
    let mut field = file_name_field("");
    field.element.selector = "Window:Untitled - Editor > Edit:Text".to_string();
    field.element.place_in_window = Some("Edit:Text".to_string());
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);

    let mut seq = 0;
    for (text, selector) in [
        ("h", "Window:Untitled - Editor > Edit:Text"),
        ("hi", "Window:*Untitled - Editor > Edit:Text"),
        ("hi!", "Window:*Untitled - Editor > Edit:Text"),
    ] {
        seq += 1;
        let unit = u16::from(*text.as_bytes().last().unwrap());
        harness.send_event(in_dialog(packet_key(seq, now_ms(), unit)));
        thread::sleep(Duration::from_millis(150));
        {
            let mut scene = scene.lock().unwrap();
            scene.element.selector = selector.to_string();
            scene.element.text = Some(text.to_string());
            scene.element.value = Some(text.to_string());
        }
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type hi! on Window:Untitled - Editor > Edit:Text"],
        "got {events:?}"
    );
}

/// A page that writes the field's value into its own title while the person
/// types (docent#899): in a Chromium-engine window the page's title also
/// names elements below the window's root (a pane and the document), so the
/// field's place under the window changes with every key. The focused element
/// stays the one typed into, so the typing is one `type`, and no letter is a
/// `key`.
#[test]
fn regression_899_typing_under_a_page_title_that_names_elements_below_the_window_is_one_type() {
    let (backend, scene, _) = MovingFocusBackend::new(field_under_title(""));
    let harness = WorkerTestHarness::new(backend);

    type_under_changing_title(&harness, &scene, "hi!", false);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        vec!["type hi! on Dialog > Edit:File name"],
        "got {events:?}"
    );
}

/// The same page, typed faster (docent#899): the values of the first keys are
/// read after a later key was dispatched, and the last is read in time. The
/// value read in time supersedes the keys kept after the late reads (desktop
/// capture DCP-18), so the field has one `type` and no letter is also a key.
#[test]
fn regression_899_late_reads_under_a_changing_page_title_leave_one_type() {
    type_with_late_reads(true);
}

/// A field described by focus, whose first values are read after a later key
/// was dispatched and whose last value is read in time: that value supersedes
/// the keys kept after the late reads, and the field has one `type` and no
/// `key` (desktop capture DCP-18).
#[test]
fn late_reads_of_a_field_described_by_focus_then_one_read_in_time_leave_one_type() {
    type_with_late_reads(false);
}

/// Type "abc" into a field described by focus: the values of `a` and `b` are
/// read after the next key was dispatched, that of `c` in time. Where
/// `title_changes`, the page title below the window shows each value.
fn type_with_late_reads(title_changes: bool) {
    let (backend, scene, _, controls) =
        MovingFocusBackend::with_controls(field_under_title(""), Controls::default());
    let harness = WorkerTestHarness::new(backend);

    let mut seq = 0;
    // (value after the key, the latest key dispatched when it is read)
    for (number, (text, latest)) in [("a", 2), ("ab", 3), ("abc", 3)].into_iter().enumerate() {
        seq += 1;
        let mut key = in_dialog(packet_key(
            seq,
            now_ms(),
            u16::from(*text.as_bytes().last().unwrap()),
        ));
        key.callback_params[3] |= key_number_param(number as u64 + 1);
        harness.send_event(key);
        thread::sleep(Duration::from_millis(150));
        show_under_title(&scene, if title_changes { text } else { "" }, Some(text));
        controls.lock().unwrap().latest_keys.insert(DIALOG, latest);
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        vec!["type abc on Dialog > Edit:File name"],
        "got {events:?}"
    );
}

/// A field's place under its window, with a title held below the window's
/// root (a page's title in a browser) that shows `title`.
fn place_under_title(title: &str) -> String {
    format!("Pane:{title} - Browser\u{1f}Document:{title}\u{1f}Edit:field")
}

/// A field in a window whose page title, held below the window's root,
/// starts as `title`.
fn field_under_title(title: &str) -> FocusScene {
    let mut field = file_name_field("");
    field.element.place_in_window = Some(place_under_title(title));
    field
}

/// Show `value` in the scene's field, under the page title `title`.
fn show_under_title(scene: &Mutex<FocusScene>, title: &str, value: Option<&str>) {
    let mut scene = scene.lock().unwrap();
    scene.element.place_in_window = Some(place_under_title(title));
    scene.element.text = value.map(str::to_string);
    scene.element.value = value.map(str::to_string);
}

/// Type `text` one character at a time, each key followed by its value
/// change, the page title changing with every value.
fn type_under_changing_title(
    harness: &WorkerTestHarness,
    scene: &Mutex<FocusScene>,
    text: &str,
    masked: bool,
) {
    let mut seq = 0;
    for (i, c) in text.char_indices() {
        let typed = &text[..i + c.len_utf8()];
        seq += 1;
        harness.send_event(in_dialog(packet_key(seq, now_ms(), c as u16)));
        thread::sleep(Duration::from_millis(150));
        show_under_title(scene, typed, (!masked).then_some(typed));
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
    }
}

/// Typing in a password field under a title that changes below the window is
/// one masked `type`: the field is the same element throughout.
#[test]
fn typing_in_a_password_field_under_a_title_that_changes_below_the_window_is_one_masked_type() {
    let mut field = field_under_title("");
    field.element.element_type = Some("password".to_string());
    field.element.text = None;
    field.element.value = None;
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);

    type_under_changing_title(&harness, &scene, "abc", true);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(type_values_of(&events).len(), 1, "got {events:?}");
    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
}

/// Where the platform cannot say whether the element is the one described
/// before, the place is all there is: no value read at another place is taken
/// for the keys described at the first one, and they are `key` actions
/// (desktop capture DCP-9, One field or two). A key that enters text at the
/// other place could have gone to either field, so it names neither and its
/// character is masked (DCP-16). The scene moves the place by a name in it; a
/// field's own place holds control types alone, so there it is the structure
/// above the field that makes another place.
#[test]
fn with_no_identity_answer_another_place_under_the_window_is_another_field() {
    let (mut backend, scene, _) = MovingFocusBackend::new(field_under_title(""));
    backend.no_marks = true;
    let harness = WorkerTestHarness::new(backend);

    type_under_changing_title(&harness, &scene, "hi!", false);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key h on Dialog > Edit:File name",
            "type \u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022} on ",
        ],
        "got {events:?}"
    );
}

/// Where the platform cannot say whether the element is the one typed into
/// before and the field's place under the window is not known, the selector
/// is all there is, and it holds the window's title: the value read under the
/// new title is not the `type` of the key before it, which stays a `key`
/// (desktop capture DCP-9, One field or two).
#[test]
fn with_no_identity_answer_and_no_place_a_change_of_the_window_title_parts_the_field() {
    let mut field = file_name_field("");
    field.element.selector = "Window:Untitled - Editor > Edit:Text".to_string();
    let (mut backend, scene, _) = MovingFocusBackend::new(field);
    backend.no_marks = true;
    let harness = WorkerTestHarness::new(backend);

    let mut seq = 0;
    for (text, selector) in [
        ("h", "Window:Untitled - Editor > Edit:Text"),
        ("hi", "Window:*Untitled - Editor > Edit:Text"),
    ] {
        seq += 1;
        let unit = u16::from(*text.as_bytes().last().unwrap());
        harness.send_event(in_dialog(packet_key(seq, now_ms(), unit)));
        thread::sleep(Duration::from_millis(150));
        {
            let mut scene = scene.lock().unwrap();
            scene.element.selector = selector.to_string();
            scene.element.text = Some(text.to_string());
            scene.element.value = Some(text.to_string());
        }
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        vec![
            "type h on Window:Untitled - Editor > Edit:Text",
            "key i on Window:Untitled - Editor > Edit:Text",
        ],
        "got {events:?}"
    );
}

/// Where the platform cannot say whether the element is the one typed into
/// before, typing in a password field under a title that changes below the
/// window is still written only as the field's masked `type`, and no key is
/// written as a `key`.
#[test]
fn with_no_identity_answer_typing_in_a_password_field_under_a_changing_title_is_only_masked_types()
{
    let mut field = field_under_title("");
    field.element.element_type = Some("password".to_string());
    field.element.text = None;
    field.element.value = None;
    let (mut backend, scene, _) = MovingFocusBackend::new(field);
    backend.no_marks = true;
    let harness = WorkerTestHarness::new(backend);

    type_under_changing_title(&harness, &scene, "abc", true);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    let values = type_values_of(&events);
    assert!(!values.is_empty(), "got {events:?}");
    assert!(values.iter().all(|v| v == "••••••••"), "got {events:?}");
    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
}

/// The field's text pasted over itself with Ctrl+V while the page title below
/// the window changes: the paste key is its `key`, and the field's report of
/// the pasted text is no `type` (core CP-21, DCP-9; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_the_same_text_pasted_over_itself_under_a_changing_title_writes_no_type() {
    let (backend, scene, _) = MovingFocusBackend::new(field_under_title(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    show_under_title(&scene, "h", Some("h"));
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(ctrl_v(3)));
    thread::sleep(Duration::from_millis(150));
    show_under_title(&scene, "h - pasted", Some("h"));
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        types_and_keys(&events),
        vec!["type h", "key v"],
        "got {events:?}"
    );
}

/// Another element at the same place, with the same description, is another
/// field: the platform says it is not the element described before.
#[test]
fn another_element_at_the_same_place_is_another_field() {
    let (backend, scene, _) = MovingFocusBackend::new(field_under_title(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    show_under_title(&scene, "", Some("h"));
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    // The program puts another element in the field's place, focused.
    {
        let mut scene = scene.lock().unwrap();
        scene.element.id = Some("another".to_string());
    }
    show_under_title(&scene, "", Some(""));
    harness.send_event(in_dialog(packet_key(3, now_ms(), u16::from(b'x'))));
    thread::sleep(Duration::from_millis(150));
    show_under_title(&scene, "", Some("x"));
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(type_values_of(&events), vec!["h", "x"], "got {events:?}");
}

/// A value change reported again, with no key, after the page title below the
/// window changed, is the same change of the same field and adds nothing
/// (desktop capture DCP-13).
#[test]
fn a_value_reported_again_under_a_title_that_changed_below_the_window_is_written_once() {
    let (backend, scene, _) = MovingFocusBackend::new(field_under_title(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    show_under_title(&scene, "h", Some("h"));
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    show_under_title(&scene, "h - saved", Some("h"));
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(type_values_of(&events), vec!["h"], "got {events:?}");
}

/// A dead key, then Tab, and the program enters the bare accent with the tab,
/// the page title below the window changing at the value: the field is the
/// one the two keys were pressed in, so they are keys and what the program
/// entered is no `type` (desktop capture DCP-17).
#[test]
fn a_dead_key_and_the_key_behind_it_are_keys_under_a_title_that_changes_below_the_window() {
    let (backend, scene, _) = MovingFocusBackend::new(field_under_title(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x09)));
    thread::sleep(Duration::from_millis(150));
    show_under_title(&scene, "\u{b4}\t", Some("\u{b4}\t"));
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert!(type_values_of(&events).is_empty(), "got {events:?}");
    assert_eq!(key_names_of(&events), vec!["Dead", "Tab"], "got {events:?}");
}

/// Where the backend cannot say whether the focused element is still the
/// marked one, the description decides whether a value change is the key's:
/// by the field's place under the window, across a title change too.
#[test]
fn regression_734_a_value_change_under_another_title_is_the_key_s_where_no_mark_tells() {
    let mut field = file_name_field("");
    field.element.selector = "Window:Untitled - Editor > Edit:Text".to_string();
    field.element.place_in_window = Some("Edit:Text".to_string());
    let (mut backend, scene, _) = MovingFocusBackend::new(field);
    backend.no_marks = true;
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.selector = "Window:*Untitled - Editor > Edit:Text".to_string();
        scene.element.text = Some("h".to_string());
        scene.element.value = Some("h".to_string());
    }
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type h on Window:*Untitled - Editor > Edit:Text"],
        "got {events:?}"
    );
}

/// Two sibling text fields share a place and a selector, both being control
/// types alone, and the backend cannot say whether the focused element is the
/// one typed into before. `first` and `second` say what the provider reports
/// of each. Returns every `type` written, as the provider's name or id of its
/// element and its value.
fn types_into_two_sibling_fields_with_no_identity_answer(
    first: (Option<&str>, Option<&str>),
    second: (Option<&str>, Option<&str>),
) -> Vec<(Option<String>, String)> {
    let sibling = |(name, id): (Option<&str>, Option<&str>), value: &str| {
        let mut element = scene_element("Edit", "Window:Form > Pane > Edit", Some(value));
        element.name = None;
        element.raw_name = name.map(str::to_string);
        element.id = id.map(str::to_string);
        element.place_in_window = Some("Pane\u{1f}Edit".to_string());
        element
    };
    let mut field = file_name_field("");
    field.element = sibling(first, "");
    let (mut backend, scene, _) = MovingFocusBackend::new(field);
    backend.no_marks = true;
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = sibling(first, "a");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    // The program moves the focus to the sibling field (a form that advances
    // by itself): a focus change is counted, and nothing else tells.
    let after_the_move = |mut raw: RawEvent| {
        raw.window_handle = DIALOG;
        raw.focus_epoch = 2;
        raw
    };
    {
        let mut scene = scene.lock().unwrap();
        scene.epoch = 2;
        scene.element = sibling(second, "");
    }
    harness.send_event(after_the_move(packet_key(3, now_ms(), u16::from(b'7'))));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = sibling(second, "7");
    harness.send_event(after_the_move(value_change(4, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    // No key is left as a `key` action: each is its field's `type`.
    assert_eq!(key_names_of(&events), Vec::<String>::new(), "{events:?}");
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Type { value, element } => Some((
                element
                    .provider_name()
                    .or(element.id.as_deref())
                    .map(str::to_string),
                value.clone(),
            )),
            _ => None,
        })
        .collect()
}

/// The value typed into a field the provider names differently is never the
/// value of the field typed into before: the field's sensitivity is judged by
/// the element its `type` names.
#[test]
fn sibling_fields_of_one_type_named_differently_stay_two_fields_where_no_identity_tells() {
    let types = types_into_two_sibling_fields_with_no_identity_answer(
        (Some("Full name"), None),
        (Some("Social security number"), None),
    );
    assert_eq!(
        types,
        vec![
            (Some("Full name".to_string()), "a".to_string()),
            (Some("Social security number".to_string()), "7".to_string()),
        ]
    );
}

/// The same where the two fields have no name and differ in the id their
/// provider reports, which the sensitivity rule reads as well.
#[test]
fn sibling_fields_of_one_type_with_different_ids_stay_two_fields_where_no_identity_tells() {
    let types = types_into_two_sibling_fields_with_no_identity_answer(
        (None, Some("fullname")),
        (None, Some("ssn")),
    );
    assert_eq!(
        types,
        vec![
            (Some("fullname".to_string()), "a".to_string()),
            (Some("ssn".to_string()), "7".to_string()),
        ]
    );
}

/// With nothing the provider reports telling the two apart, the place decides
/// and the typing goes on as one field's.
#[test]
fn a_field_described_alike_at_one_place_is_one_field_where_no_identity_tells() {
    let types = types_into_two_sibling_fields_with_no_identity_answer(
        (Some("Full name"), Some("fullname")),
        (Some("Full name"), Some("fullname")),
    );
    assert_eq!(types.len(), 1, "got {types:?}");
}

/// How the worker comes to a key pressed in a form whose program moves the
/// focus between two sibling fields by itself, with no focus change counted.
#[derive(Clone, Copy, Debug)]
enum UncountedMove {
    /// UI Automation cannot say whether the focused element is the one typed
    /// into before.
    NoIdentityAnswer,
    /// UI Automation answers, and a value change with no key behind it
    /// described the field the focus moved to.
    MarkedByAFill,
    /// UI Automation answers that another element has the focus.
    AnotherElementAnswered,
}

/// Typing in field `from`, then the program moves the focus to field `to`
/// with no focus change counted, and the worker comes to keys `7` and `8`,
/// both pressed before it came to either, after the move; `counted_after` has a focus change counted before the worker comes
/// to it. The key may have gone to either field: the move can have come
/// before or after it. Returns every `key` and `type` written, as the
/// provider's name of its element (none for no element) and the key's name
/// or the type's value.
fn keys_after_an_uncounted_move(
    from: &str,
    to: &str,
    how: UncountedMove,
    counted_after: bool,
) -> Vec<(Option<String>, String)> {
    events_after_an_uncounted_move(from, to, how, counted_after)
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, element, .. } => {
                Some((element.provider_name().map(str::to_string), key.clone()))
            }
            ActionPayload::Type { value, element } => {
                Some((element.provider_name().map(str::to_string), value.clone()))
            }
            _ => None,
        })
        .collect()
}

/// [`keys_after_an_uncounted_move`], the actions as written.
fn events_after_an_uncounted_move(
    from: &str,
    to: &str,
    how: UncountedMove,
    counted_after: bool,
) -> Vec<ActionEvent> {
    let sibling = |name: &str, value: &str| {
        let mut element = scene_element("Edit", "Window:Form > Pane > Edit", Some(value));
        element.name = None;
        element.raw_name = Some(name.to_string());
        element.id = Some(name.to_string());
        element.place_in_window = Some("Pane\u{1f}Edit".to_string());
        element
    };
    let mut field = file_name_field("");
    field.element = sibling(from, "");
    let (mut backend, scene, _) = MovingFocusBackend::new(field);
    backend.no_marks = matches!(how, UncountedMove::NoIdentityAnswer);
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = sibling(from, "a");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = sibling(to, "");
    if matches!(how, UncountedMove::MarkedByAFill) {
        let mut no_key = in_dialog(value_change(3, now_ms(), DIALOG));
        no_key.callback_params[2] = VALUE_CHANGE_WITH_NO_KEY;
        harness.send_event(no_key);
        thread::sleep(Duration::from_millis(150));
    }
    if counted_after {
        scene.lock().unwrap().epoch = 2;
    }
    // Two keys pressed before the worker comes to either.
    harness.send_event(in_dialog(packet_key(4, now_ms(), u16::from(b'7'))));
    harness.send_event(in_dialog(packet_key(5, now_ms(), u16::from(b'8'))));

    thread::sleep(Duration::from_millis(900));
    harness.shutdown()
}

/// A key the worker comes to after a program moved the focus between two
/// fields with no focus change counted, while UI Automation cannot say whether
/// the field typed into before still has the focus, could have gone to either
/// field, and so could every key pressed before the worker described the
/// field after the move. None of them is in clear: they name neither field and
/// their characters are masked, in either order of the fields.
#[test]
fn regression_noissue_a_text_key_after_an_unconfirmed_focus_move_is_in_clear_nowhere() {
    for how in [
        UncountedMove::NoIdentityAnswer,
        UncountedMove::MarkedByAFill,
    ] {
        for (from, to) in [
            ("Full name", "Social security number"),
            ("Social security number", "Notes"),
        ] {
            let written = keys_after_an_uncounted_move(from, to, how, false);
            assert!(
                !written
                    .iter()
                    .any(|(_, text)| text.contains('7') || text.contains('8')),
                "{how:?} from {from} to {to}: got {written:?}"
            );
            assert!(
                written.iter().any(|(name, text)| {
                    name.as_deref() != Some(from)
                        && name.as_deref() != Some(to)
                        && !text.is_empty()
                        && text.chars().all(|c| c == '\u{2022}')
                }),
                "{how:?} from {from} to {to}: got {written:?}"
            );
        }
    }
}

/// Where UI Automation answers that another field has the focus, a key that
/// enters text is written on that field, and it carries the field typed into
/// before, so that the storage chokepoint masks it where that field was a
/// sensitive one: the key may have gone there. Every key that enters text
/// pressed before the field after the move was described carries it too. A
/// key on the field typed into before carries none.
#[test]
fn regression_noissue_a_text_key_after_a_move_ui_automation_tells_carries_the_field_before() {
    let events = events_after_an_uncounted_move(
        "Social security number",
        "Notes",
        UncountedMove::AnotherElementAnswered,
        false,
    );
    let keys: Vec<(String, Option<String>, Option<String>)> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, element, .. } => Some((
                key.clone(),
                element.provider_name().map(str::to_string),
                element.moved_from.first().and_then(|m| m.name.clone()),
            )),
            _ => None,
        })
        .collect();
    let social = Some("Social security number".to_string());
    for typed in ["7", "8"] {
        assert!(
            keys.iter().any(|(key, on, from)| key == typed
                && on.as_deref() == Some("Notes")
                && *from == social),
            "key {typed}: got {keys:?}"
        );
    }
    assert!(
        keys.iter()
            .filter(|(_, on, _)| *on == social)
            .all(|(_, _, from)| from.is_none()),
        "got {keys:?}"
    );
}

/// Two unreported moves in one burst of keys: A to B, then B to C, UI
/// Automation answering each time that another field has the focus. A key
/// pressed before B was described could have gone to A as well as to B, so it
/// carries both fields before, and the chokepoint masks it since A is
/// sensitive.
#[test]
fn regression_noissue_a_key_behind_two_told_focus_moves_carries_every_field_before() {
    let sibling = |name: &str, value: &str| {
        let mut element = scene_element("Edit", "Window:Form > Pane > Edit", Some(value));
        element.name = None;
        element.raw_name = Some(name.to_string());
        element.id = Some(name.to_string());
        element.place_in_window = Some("Pane\u{1f}Edit".to_string());
        element
    };
    let mut field = file_name_field("");
    field.element = sibling("Social security number", "");
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = sibling("Social security number", "a");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    // Both keys are pressed in A, before the worker comes to either.
    let pressed = now_ms();
    scene.lock().unwrap().element = sibling("Notes", "");
    harness.send_event(in_dialog(packet_key(3, pressed, u16::from(b'7'))));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = sibling("Comment", "");
    harness.send_event(in_dialog(packet_key(4, pressed, u16::from(b'8'))));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    let carried: Vec<(String, Vec<String>)> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, element, .. } => Some((
                key.clone(),
                element
                    .moved_from
                    .iter()
                    .filter_map(|m| m.name.clone())
                    .collect(),
            )),
            _ => None,
        })
        .collect();
    assert!(
        carried
            .iter()
            .any(|(key, from)| key == "8"
                && from.iter().any(|name| name == "Social security number")),
        "got {carried:?}"
    );
}

/// A field whose own value-change event answered a password field (DCP-11),
/// though its provider reports none, is a password field as the field before
/// an unreported move: the key after the move carries it as one.
#[test]
fn regression_noissue_a_field_its_event_answered_a_password_field_is_one_as_the_field_before() {
    let sibling = |name: &str, value: &str| {
        let mut element = scene_element("Edit", "Window:Form > Pane > Edit", Some(value));
        element.name = None;
        element.raw_name = Some(name.to_string());
        element.id = Some(name.to_string());
        element.place_in_window = Some("Pane\u{1f}Edit".to_string());
        element
    };
    let mut field = file_name_field("");
    field.element = sibling("Code entry 1", "");
    let (backend, scene, _queries, controls) = MovingFocusBackend::with_controls(
        field,
        Controls {
            latest_keys: HashMap::from([(DIALOG, 1)]),
            ..Default::default()
        },
    );
    let harness = WorkerTestHarness::new(backend);
    let numbered = |raw: RawEvent, number: u64| {
        let mut raw = in_dialog(raw);
        raw.callback_params[3] |= key_number_param(number);
        raw
    };

    harness.send_event(numbered(packet_key(1, now_ms(), u16::from(b'4')), 1));
    thread::sleep(Duration::from_millis(150));
    controls
        .lock()
        .unwrap()
        .carry(("Code entry 1", 1, Ev::Password));
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = sibling("Code entry 2", "");
    controls.lock().unwrap().latest_keys.insert(DIALOG, 2);
    harness.send_event(numbered(packet_key(3, now_ms(), u16::from(b'7')), 2));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    let seven: Vec<Option<String>> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, element, .. } if key == "7" => Some(
                element
                    .moved_from
                    .iter()
                    .find_map(|m| m.element_type.clone()),
            ),
            _ => None,
        })
        .collect();
    assert_eq!(seven, vec![Some("password".to_string())], "got {events:?}");
}

/// The open case a later focus change leaves: where a focus change is counted
/// before the worker comes to the key, the present no longer speaks for it,
/// and the key takes the field typed into before, wherever it went.
#[test]
fn regression_noissue_a_key_described_after_a_later_focus_change_takes_the_field_before() {
    let written = keys_after_an_uncounted_move(
        "Full name",
        "Social security number",
        UncountedMove::NoIdentityAnswer,
        true,
    );
    assert!(
        written
            .iter()
            .any(|(name, text)| name.as_deref() == Some("Full name") && text == "7"),
        "got {written:?}"
    );
}

/// The key's element was described before its place under the window could
/// be read, and the value change that followed read it. A later value change
/// of the field under another title is still the field's: the place the
/// first value change read is remembered for the key.
#[test]
fn regression_734_the_place_a_value_change_read_is_remembered_for_the_key() {
    let mut field = file_name_field("");
    field.element.selector = "Window:Untitled - Editor > Edit:Text".to_string();
    let (mut backend, scene, _) = MovingFocusBackend::new(field);
    backend.no_marks = true;
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.place_in_window = Some("Edit:Text".to_string());
        scene.element.text = Some("h".to_string());
        scene.element.value = Some("h".to_string());
    }
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.selector = "Window:*Untitled - Editor > Edit:Text".to_string();
        scene.element.text = Some("hello".to_string());
        scene.element.value = Some("hello".to_string());
    }
    // The field completes the word itself: a value change with no key.
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(type_values_of(&events), vec!["hello"], "got {events:?}");
}

/// The field remembered for the typing is described again at a value change
/// that came with a change of the title and a focus change the program made.
/// It is the remembered field still, so its mark is the fresh one, and a key
/// pressed after the focus has really gone elsewhere is found out: it is
/// recorded on the element that has the focus, not on the remembered field.
#[test]
fn regression_734_the_remembered_field_is_known_again_under_another_title() {
    let mut field = file_name_field("");
    field.element.selector = "Window:Untitled - Editor > Edit:Text".to_string();
    field.element.place_in_window = Some("Edit:Text".to_string());
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        // A focus change the program made, counted since the key.
        scene.epoch = 2;
        scene.element.selector = "Window:*Untitled - Editor > Edit:Text".to_string();
        scene.element.text = Some("h".to_string());
        scene.element.value = Some("h".to_string());
    }
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.epoch = 1;
        let mut other = scene_element("Edit", "Window:*Untitled - Editor > Edit:Other", None);
        other.place_in_window = Some("Edit:Other".to_string());
        scene.element = other;
    }
    harness.send_event(in_dialog(packet_key(3, now_ms(), u16::from(b'x'))));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    let actions = typed_actions_of(&events);
    assert!(
        actions.contains(&"key x on Window:*Untitled - Editor > Edit:Other".to_string()),
        "got {actions:?}"
    );
}

/// A value typed, undone and typed again, in an editor whose title gains and
/// drops an unsaved mark: the second typing was compared with the value kept
/// from the first under the same title, and neither its `type` nor its key
/// was written.
#[test]
fn regression_736_a_value_typed_undone_and_typed_again_is_recorded() {
    let mut field = file_name_field("");
    field.element.selector = "Window:doc - Editor > Edit:Text".to_string();
    field.element.place_in_window = Some("Edit:Text".to_string());
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);
    let set = |selector: &str, value: &str| {
        let mut scene = scene.lock().unwrap();
        scene.element.selector = selector.to_string();
        scene.element.text = Some(value.to_string());
        scene.element.value = Some(value.to_string());
    };

    // Type h: the title gains the mark.
    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    set("Window:*doc - Editor > Edit:Text", "h");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    // Ctrl+Z: the text is gone and the mark with it.
    let mut undo = layout_key(3, now_ms(), 0x5A);
    undo.modifiers = (true, false, false, false);
    harness.send_event(in_dialog(undo));
    thread::sleep(Duration::from_millis(150));
    set("Window:doc - Editor > Edit:Text", "");
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    // Type h again.
    harness.send_event(in_dialog(packet_key(5, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    set("Window:*doc - Editor > Edit:Text", "h");
    harness.send_event(in_dialog(value_change(6, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    // The emptied value is carried forward into the second typing.
    assert_eq!(
        typed_actions_of(&events),
        vec![
            "type h on Window:*doc - Editor > Edit:Text",
            "key z on Window:*doc - Editor > Edit:Text",
            "type h on Window:doc - Editor > Edit:Text"
        ],
        "got {events:?}"
    );
}

/// A field's text is replaced by typing the same text again (select all, then
/// the same character). The value is the one already recorded, and the person
/// typed it all the same: the typing is written.
#[test]
fn regression_736_the_same_text_typed_over_itself_is_recorded() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    let set = |value: &str| {
        let mut scene = scene.lock().unwrap();
        scene.element.text = Some(value.to_string());
        scene.element.value = Some(value.to_string());
    };

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    set("h");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    // Ctrl+A selects the text; it ends the typing.
    let mut select_all = layout_key(3, now_ms(), 0x41);
    select_all.modifiers = (true, false, false, false);
    harness.send_event(in_dialog(select_all));
    thread::sleep(Duration::from_millis(150));
    // h again, over the selection: the value is h as before.
    harness.send_event(in_dialog(packet_key(4, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(value_change(5, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "type h on Dialog > Edit:File name",
            "key a on Dialog > Edit:File name",
            "type h on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
}

/// docent#998 (https://github.com/Arsarneq/docent/issues/998): a value pasted,
/// undone and brought back, then a key typed, in an editor whose title gains
/// and drops an unsaved mark. The field took a paste, so it keeps its mark
/// through the undo and the redo: every key is a `key`, and no `type` holds
/// the pasted text (DCP-9).
#[test]
fn regression_998_undo_and_redo_in_a_pasted_field_write_no_type() {
    let mut field = file_name_field("");
    field.element.selector = "Window:doc - Editor > Edit:Text".to_string();
    field.element.place_in_window = Some("Edit:Text".to_string());
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);
    let set = |selector: &str, value: &str| {
        let mut scene = scene.lock().unwrap();
        scene.element.selector = selector.to_string();
        scene.element.text = Some(value.to_string());
        scene.element.value = Some(value.to_string());
    };
    let mut seq = 0;
    for (code, selector, value) in [
        (0x56, "Window:*doc - Editor > Edit:Text", "h"), // Ctrl+V
        (0x5A, "Window:doc - Editor > Edit:Text", ""),   // Ctrl+Z
        (0x59, "Window:*doc - Editor > Edit:Text", "h"), // Ctrl+Y
    ] {
        seq += 1;
        let mut key = layout_key(seq, now_ms(), code);
        key.modifiers = (true, false, false, false);
        harness.send_event(in_dialog(key));
        thread::sleep(Duration::from_millis(150));
        set(selector, value);
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
    }
    harness.send_event(in_dialog(layout_key(seq + 1, now_ms(), 0x58)));
    thread::sleep(Duration::from_millis(150));
    set("Window:*doc - Editor > Edit:Text", "hx");
    harness.send_event(in_dialog(value_change(seq + 2, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["key v", "key z", "key y", "key x"],
        "got {events:?}"
    );
}

/// Ctrl+V, Ctrl+Shift+V or Shift+Insert in a field: the key is its `key`, and
/// the field's value change behind it, the pasted text, is no `type` (core
/// CP-21, DCP-9; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_paste_key_writes_its_key_and_no_type() {
    for (name, code, modifiers) in [
        ("Ctrl+V", 0x56, (true, false, false, false)),
        ("Ctrl+Shift+V", 0x56, (true, true, false, false)),
        ("Shift+Insert", 0x2D, (false, true, false, false)),
    ] {
        let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
        let harness = WorkerTestHarness::new(backend);
        let mut paste = layout_key(1, now_ms(), code);
        paste.modifiers = modifiers;
        harness.send_event(in_dialog(paste));
        thread::sleep(Duration::from_millis(150));
        field_holds(&scene, "h");
        harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));

        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();

        assert_eq!(
            type_values_of(&events),
            Vec::<String>::new(),
            "{name}: got {events:?}"
        );
        assert_eq!(key_names_of(&events).len(), 1, "{name}: got {events:?}");
    }
}

/// The pasted text reported after the next key: it is no `type` all the same
/// (DCP-9; docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_paste_reported_after_the_next_key_writes_no_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(ctrl_v(1)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x0D)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "h");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["key v", "key Enter"],
        "got {events:?}"
    );
}

/// A paste key marks its field whether or not the program pasted anything:
/// the typing after it is written as keys (DCP-9; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_paste_key_that_pasted_nothing_marks_the_field() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "h");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    // Ctrl+V with nothing to paste: the program reports no change for it.
    harness.send_event(in_dialog(ctrl_v(3)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(packet_key(4, now_ms(), u16::from(b'x'))));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "hx");
    harness.send_event(in_dialog(value_change(5, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["type h", "key v", "key x"],
        "got {events:?}"
    );
}

/// A paste the program reports twice writes its key and no `type` (DCP-9;
/// docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_value_change_reported_twice_after_a_paste_writes_no_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(ctrl_v(1)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "h");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(types_and_keys(&events), vec!["key v"], "got {events:?}");
}

/// Typing after a paste key in the same field is written as keys: a `type`
/// would hold the field's whole value, the pasted text with it (core CP-21,
/// DCP-9; docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_typing_after_a_paste_key_is_written_as_keys() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(ctrl_v(1)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "h");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    let mut seq = 2;
    for (unit, value) in [(b'x', "hx"), (b'y', "hxy")] {
        seq += 1;
        harness.send_event(in_dialog(packet_key(seq, now_ms(), u16::from(unit))));
        thread::sleep(Duration::from_millis(100));
        field_holds(&scene, value);
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(100));
    }
    harness.send_event(in_dialog(layout_key(seq + 1, now_ms(), 0x0D)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["key v", "key x", "key y", "key Enter"],
        "got {events:?}"
    );
}

/// A field that took a paste keeps its mark when it is emptied: the typing
/// after is keys (DCP-9; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_pasted_field_emptied_is_still_written_as_keys() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(ctrl_v(1)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "h");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(3, now_ms(), 0x08)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "");
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(packet_key(5, now_ms(), u16::from(b'z'))));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "z");
    harness.send_event(in_dialog(value_change(6, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["key v", "key Backspace", "key z"],
        "got {events:?}"
    );
}

/// Text typed ahead of a paste key in the same field is its `type`, written
/// ahead of the key; the paste after it writes nothing more (DCP-9;
/// docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_typing_before_a_paste_key_is_its_type_ahead_of_the_key() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    let mut seq = 0;
    for (unit, value) in [(b'a', "a"), (b'b', "ab")] {
        seq += 1;
        harness.send_event(in_dialog(packet_key(seq, now_ms(), u16::from(unit))));
        thread::sleep(Duration::from_millis(100));
        field_holds(&scene, value);
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(100));
    }
    harness.send_event(in_dialog(ctrl_v(seq + 1)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "abh");
    harness.send_event(in_dialog(value_change(seq + 2, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["type ab", "key v"],
        "got {events:?}"
    );
}

/// A dead key and the key after it, typed into a field that took a paste,
/// are `key` actions, and no `type` is written (DCP-17, DCP-9; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_dead_key_in_a_pasted_field_is_a_key() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(ctrl_v(1)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "h");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(4, now_ms(), 0x45)));
    thread::sleep(Duration::from_millis(100));
    field_holds(&scene, "h\u{e9}");
    harness.send_event(in_dialog(value_change(5, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        type_values_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
    let keys = key_names_of(&events);
    assert_eq!(keys.len(), 3, "got {events:?}");
    assert_eq!(&keys[..2], ["v", "Dead"], "got {events:?}");
}

/// The Danish acute accent key, a dead key: the keyboard hook reads its
/// accent from the layout with the dead-key flag in bit 31.
fn dead_key(seq: u64) -> RawEvent {
    let mut key = layout_key(seq, now_ms(), 0xDD);
    key.callback_params = [0x0D, 0, 0, 0x8000_0000 | i64::from(u32::from('\u{b4}'))];
    key.key_value = answer_param(Some(LayoutAnswer::Dead('\u{b4}')));
    in_dialog(key)
}

/// A dead key is text where the character key after it enters text, however
/// long the person waits between the two: the wait for a value change does
/// not make it a key, because a dead key enters nothing by itself.
#[test]
fn regression_744_a_dead_key_is_text_when_the_next_key_enters_text() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(900));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x45)));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.text = Some("\u{e9}".to_string());
        scene.element.value = Some("\u{e9}".to_string());
    }
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(type_values_of(&events), vec!["\u{e9}"], "got {events:?}");
    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
}

/// A dead key is a `key` where no character follows it: the key that is no
/// text writes it ahead of itself.
#[test]
fn regression_744_a_dead_key_is_a_key_when_no_character_follows() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(900));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x08)));

    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    assert_eq!(
        key_names_of(&events),
        vec!["Dead", "Backspace"],
        "got {events:?}"
    );
}

// Regression: #774 — a key that is no typing key followed a dead key, the
// program entered the bare accent with it (Notepad at Tab: the accent and a
// tab character), and the file held the key and then a `type` with the
// accent: no action for the dead key, and its accent as text behind the key.
// The person pressed two keys, and what the program entered is their effect.
// https://github.com/Arsarneq/docent/issues/774
#[test]
fn regression_774_a_dead_key_and_the_key_behind_it_are_keys_where_the_program_enters_the_accent() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x09)));
    field_holds(&scene, "\u{b4}\t");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["key Dead", "key Tab"],
        "got {events:?}"
    );
}

// Regression: #774 — the same behind typed text and with a pause before the
// key that is no typing key (Enter): the file held `type` "c", `key` Enter
// and a `type` with the accent the program entered at Enter. The text typed
// first is its own `type`, then the two keys in the order pressed.
// https://github.com/Arsarneq/docent/issues/774
#[test]
fn regression_774_a_dead_key_behind_typed_text_and_the_key_behind_it_are_keys() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x43)));
    field_holds(&scene, "c");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.send_event(dead_key(3));
    thread::sleep(Duration::from_millis(900));
    harness.send_event(in_dialog(layout_key(4, now_ms(), 0x0D)));
    field_holds(&scene, "c\u{b4}\r\n");
    harness.send_event(in_dialog(value_change(5, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["type c", "key Dead", "key Enter"],
        "got {events:?}"
    );
}

/// A dead key still waiting when the typing ends (a pointer press, a window
/// change) is written then, ahead of what follows.
#[test]
fn regression_744_a_dead_key_waiting_is_written_when_the_typing_ends() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(900));
    assert_eq!(
        key_names_of(&harness.drain_actions()),
        Vec::<String>::new(),
        "the dead key waits for the key after it"
    );
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    let written = harness.drain_actions();
    let _ = harness.shutdown();

    assert_eq!(key_names_of(&written), vec!["Dead"], "got {written:?}");
}

/// Text is typed, then a dead key: the field's `type` is still held when the
/// typing ends, and the dead key behind it took no part in that text. It is
/// written as a `key` behind the `type`, whatever ends the typing.
#[test]
fn regression_744_a_dead_key_behind_typed_text_is_written_behind_the_type() {
    for ender in ["end of typing", "commit", "stop"] {
        let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
        let harness = WorkerTestHarness::new(backend);

        harness.send_event(in_dialog(layout_key(1, now_ms(), 0x43)));
        {
            let mut scene = scene.lock().unwrap();
            scene.element.text = Some("c".to_string());
            scene.element.value = Some("c".to_string());
        }
        harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
        harness.send_event(dead_key(3));
        thread::sleep(Duration::from_millis(900));

        let mut events = Vec::new();
        match ender {
            "end of typing" => {
                harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
                events.extend(harness.drain_actions());
            }
            "commit" => {
                harness.flush();
                events.extend(harness.drain_actions());
            }
            _ => {}
        }
        events.extend(harness.shutdown());

        assert_eq!(
            types_and_keys(&events),
            vec!["type c", "key Dead"],
            "{ender}: got {events:?}"
        );
    }
}

/// A dead key and the character key after it are both keys where the control
/// took no text from them.
#[test]
fn regression_744_a_dead_key_and_its_character_are_keys_where_no_text_was_taken() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x45)));
    thread::sleep(Duration::from_millis(900));
    let written = harness.drain_actions();
    let _ = harness.shutdown();

    assert_eq!(key_names_of(&written), vec!["Dead", "e"], "got {written:?}");
}

/// Type "h" into the dialog's field, so the field's last recorded value is
/// "h".
fn type_h(harness: &WorkerTestHarness, scene: &Arc<Mutex<FocusScene>>) {
    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    field_holds(scene, "h");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
}

/// Ctrl+V, numbered `seq`, of the US layout.
fn ctrl_v(seq: u64) -> RawEvent {
    let mut paste = layout_key(seq, now_ms(), 0x56);
    paste.modifiers = (true, false, false, false);
    paste
}

/// `raw`, dispatched under the focus epoch `epoch`.
fn at_epoch(mut raw: RawEvent, epoch: u64) -> RawEvent {
    raw.focus_epoch = epoch;
    raw
}

/// The dialog's second field, at its own place under the window.
fn other_field(value: &str) -> ElementDescription {
    let mut other = scene_element("Edit", "Dialog > Edit:Other", Some(value));
    other.place_in_window = Some("Edit:Other".to_string());
    other
}

/// The dialog's file-name field, at its place under the window, holding
/// `value`.
fn file_name_at_its_place(value: &str) -> ElementDescription {
    let mut field = scene_element("Edit", "Dialog > Edit:File name", Some(value));
    field.place_in_window = Some("Edit:File name".to_string());
    field
}

/// The case in docent#998: Ctrl+V in the file-name field, then the person goes
/// to the other field and types `b`, then back to the file-name field and
/// types `x`. `in_window` is the window the other field is in.
fn paste_then_other_field_then_back(
    harness: &WorkerTestHarness,
    scene: &Arc<Mutex<FocusScene>>,
    in_window: i64,
) {
    harness.send_event(in_dialog(ctrl_v(1)));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = file_name_at_its_place("h");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.epoch = 2;
        scene.foreground = in_window;
        scene.element = other_field("");
    }
    let mut b = at_epoch(packet_key(3, now_ms(), u16::from(b'b')), 2);
    b.window_handle = in_window;
    harness.send_event(b);
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = other_field("b");
    let mut b_change = at_epoch(value_change(4, now_ms(), in_window), 2);
    b_change.window_handle = in_window;
    harness.send_event(b_change);
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.epoch = 3;
        scene.foreground = DIALOG;
        scene.element = file_name_at_its_place("h");
    }
    harness.send_event(at_epoch(
        in_dialog(packet_key(5, now_ms(), u16::from(b'x'))),
        3,
    ));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = file_name_at_its_place("hx");
    harness.send_event(at_epoch(in_dialog(value_change(6, now_ms(), DIALOG)), 3));
}

/// The case in docent#998 (
/// https://github.com/Arsarneq/docent/issues/998): a paste key in field A,
/// typing in field B, then typing in A again. UI Automation said B is another
/// element than A, so B's typing is its `type`; A keeps its mark across the
/// focus moves, and its typing is keys (DCP-9).
#[test]
fn regression_998_a_pasted_field_keeps_its_mark_after_typing_in_another_field() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    paste_then_other_field_then_back(&harness, &scene, DIALOG);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key v on Dialog > Edit:File name",
            "type b on Dialog > Edit:Other",
            "key x on Dialog > Edit:File name",
        ],
        "got {events:?}"
    );
}

/// The same case where UI Automation gives no answer whether B is another
/// element than A: in a window that holds a field that took a paste, a field
/// not confirmed to be another field is taken for it, and its typing is keys
/// (DCP-9; docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_field_not_told_from_a_pasted_one_is_written_as_keys() {
    let (mut backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    backend.no_marks = true;
    let harness = WorkerTestHarness::new(backend);

    paste_then_other_field_then_back(&harness, &scene, DIALOG);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key v on Dialog > Edit:File name",
            "key b on Dialog > Edit:Other",
            "key x on Dialog > Edit:File name",
        ],
        "got {events:?}"
    );
}

/// A field of another window is another field, whatever UI Automation said:
/// its typing is its `type` (DCP-9; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_field_in_another_window_takes_its_type() {
    let (mut backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    backend.no_marks = true;
    let harness = WorkerTestHarness::new(backend);

    paste_then_other_field_then_back(&harness, &scene, OTHER_WINDOW);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key v on Dialog > Edit:File name",
            "type b on Dialog > Edit:Other",
            "key x on Dialog > Edit:File name",
        ],
        "got {events:?}"
    );
}

/// A password field: the field `file_name_field` describes, flagged a
/// password field, its text and value unread.
fn password_field() -> FocusScene {
    let mut field = file_name_field("");
    field.element.element_type = Some("password".to_string());
    field.element.text = None;
    field.element.value = None;
    field
}

/// Typing in a password field that took a paste is the field's one masked
/// `type`, and no key names a character typed (DCP-9, DCP-11; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_typing_in_a_pasted_password_field_is_its_masked_type() {
    let (backend, _scene, _) = MovingFocusBackend::new(password_field());
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(ctrl_v(1)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    let mut seq = 2;
    for unit in *b"ab" {
        seq += 1;
        harness.send_event(in_dialog(packet_key(seq, now_ms(), u16::from(unit))));
        thread::sleep(Duration::from_millis(100));
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(100));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        types_and_keys(&events),
        vec!["key v", "type ••••••••"],
        "got {events:?}"
    );
}

/// A key that enters no character in a password field that took a paste
/// writes its `key` and no masked `type`: a masked `type` there would only
/// tell that the length changed (DCP-9; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_backspace_in_a_pasted_password_field_writes_no_masked_type() {
    let (backend, _scene, _) = MovingFocusBackend::new(password_field());
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(ctrl_v(1)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(3, now_ms(), 0x08)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        types_and_keys(&events),
        vec!["key v", "key Backspace"],
        "got {events:?}"
    );
}

/// A value change with no key pressed in its window in the second before it
/// (a paste chosen from a menu with the mouse, a program's fill) marks the
/// field that has the focus and writes nothing; the typing after it is keys
/// (DCP-7, DCP-9; docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_value_change_with_no_key_marks_the_field() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    field_holds(&scene, "pasted");
    let mut no_key = in_dialog(value_change(1, now_ms(), DIALOG));
    no_key.callback_params[2] = VALUE_CHANGE_WITH_NO_KEY;
    harness.send_event(no_key);
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(packet_key(2, now_ms(), u16::from(b'x'))));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "pastedx");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(types_and_keys(&events), vec!["key x"], "got {events:?}");
}

/// A typing key pressed while the system reports a menu open, in a password
/// field: it is the field's masked `type`, and no `key` names it (DCP-11,
/// DCP-13; docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_typing_key_into_a_password_field_with_a_menu_open_is_its_masked_type() {
    let (backend, _scene, _) = MovingFocusBackend::new(password_field());
    let harness = WorkerTestHarness::new(backend);

    let mut p = in_dialog(layout_key(1, now_ms(), 0x50));
    p.callback_params[2] |= KEY_IN_OPEN_MENU;
    harness.send_event(p);
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        types_and_keys(&events),
        vec!["type ••••••••"],
        "got {events:?}"
    );
}

/// The key codes of the Alt key: generic, left and right.
const VK_MENU: u32 = 0x12;
const VK_LMENU: u32 = 0xA4;
const VK_RMENU: u32 = 0xA5;

/// An Alt pressed and released with no other input between acts by itself
/// (it opens the menu bar), so it is a `key`; the unmarked press the hook sends
/// first, as every such press of Alt, writes nothing (DCP-13; docent#759,
/// https://github.com/Arsarneq/docent/issues/759).
#[test]
fn regression_759_an_alt_pressed_and_released_alone_is_a_key() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    let pressed_at = now_ms();
    harness.send_event(in_dialog(layout_key(1, pressed_at, VK_LMENU)));
    thread::sleep(Duration::from_millis(150));
    let mut alone = in_dialog(layout_key(2, pressed_at, VK_LMENU));
    alone.callback_params[2] |= KEY_PRESSED_ALONE;
    harness.send_event(alone);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(types_and_keys(&events), vec!["key Alt"], "got {events:?}");
    let ActionPayload::Key { modifiers, .. } = &events[0].payload else {
        panic!("a key: {events:?}");
    };
    assert!(
        !modifiers.alt && !modifiers.ctrl && !modifiers.shift && !modifiers.meta,
        "the Alt is the key, and no modifier of itself: {modifiers:?}"
    );
    assert_eq!(events[0].timestamp, pressed_at, "the time of the press");
    let ActionPayload::Key { element, .. } = &events[0].payload else {
        panic!("a key: {events:?}");
    };
    assert_eq!(
        element.selector, "Dialog > Edit:File name",
        "the element that had the focus at the press"
    );
}

/// An Alt pressed alone enters no character: in a password field it is the
/// `key`, and no masked `type` (DCP-9, DCP-11; docent#759,
/// https://github.com/Arsarneq/docent/issues/759).
#[test]
fn regression_759_an_alt_pressed_alone_in_a_password_field_is_a_key_and_no_type() {
    let (backend, _scene, _) = MovingFocusBackend::new(password_field());
    let harness = WorkerTestHarness::new(backend);

    let mut alone = in_dialog(layout_key(1, now_ms(), VK_LMENU));
    alone.callback_params[2] |= KEY_PRESSED_ALONE;
    harness.send_event(alone);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(types_and_keys(&events), vec!["key Alt"], "got {events:?}");
}

/// Which Alt key-down the release finds pressed alone: one with nothing held
/// at it and no key or pointer input since.
mod alt_pressed_alone {
    use super::*;

    fn alt_down(key_code: u32) -> RawEvent {
        layout_key(7, 1_000, key_code)
    }

    #[test]
    fn an_alt_released_with_nothing_between_is_handed_back_marked() {
        let mut alt = AltAlone::default();
        alt.key_down(&alt_down(VK_LMENU), false);
        let alone = alt.key_up(VK_LMENU).expect("pressed alone");
        assert_eq!(alone.key_code, VK_LMENU);
        assert_eq!(alone.timestamp, 1_000, "the press, with its own time");
        assert_ne!(alone.callback_params[2] & KEY_PRESSED_ALONE, 0);
        assert!(alt.key_up(VK_LMENU).is_none(), "handed back once");
    }

    #[test]
    fn a_key_pressed_while_the_alt_is_down_makes_it_a_modifier() {
        let mut alt = AltAlone::default();
        alt.key_down(&alt_down(VK_MENU), false);
        alt.key_down(&layout_key(8, 1_010, 0x46), false);
        assert!(alt.key_up(VK_MENU).is_none());
    }

    #[test]
    fn a_pointer_press_or_a_wheel_while_the_alt_is_down_makes_it_a_modifier() {
        let mut alt = AltAlone::default();
        alt.key_down(&alt_down(VK_MENU), false);
        alt.other_input();
        assert!(alt.key_up(VK_MENU).is_none());
    }

    #[test]
    fn the_repeats_of_a_held_alt_change_nothing() {
        let mut alt = AltAlone::default();
        alt.key_down(&alt_down(VK_MENU), false);
        alt.key_down(&alt_down(VK_MENU), true);
        assert!(
            alt.key_up(VK_MENU).is_some(),
            "still alone after its repeats"
        );

        alt.key_down(&alt_down(VK_MENU), false);
        alt.key_down(&layout_key(8, 1_010, 0x46), false);
        alt.key_down(&alt_down(VK_MENU), true);
        assert!(
            alt.key_up(VK_MENU).is_none(),
            "a repeat does not make it alone again"
        );
    }

    #[test]
    fn an_alt_pressed_with_a_modifier_held_is_not_alone() {
        // Ctrl with Alt is AltGr, Shift with Alt switches the layout, and the
        // Windows key with Alt is the system's.
        for held in [
            (true, false, false, false),
            (false, true, false, false),
            (false, false, false, true),
        ] {
            let mut alt = AltAlone::default();
            let mut down = alt_down(VK_MENU);
            down.modifiers = held;
            alt.key_down(&down, false);
            assert!(alt.key_up(VK_MENU).is_none(), "held {held:?}");
        }
    }

    #[test]
    fn an_alt_pressed_while_the_other_alt_is_down_is_not_alone_and_ends_the_first() {
        let mut alt = AltAlone::default();
        alt.key_down(&alt_down(VK_LMENU), false);
        let mut right = alt_down(VK_RMENU);
        right.modifiers = (false, false, true, false);
        alt.key_down(&right, false);
        assert!(alt.key_up(VK_LMENU).is_none());
        assert!(alt.key_up(VK_RMENU).is_none());
    }

    #[test]
    fn only_the_release_of_the_alt_that_waits_hands_it_back() {
        let mut alt = AltAlone::default();
        alt.key_down(&alt_down(VK_RMENU), false);
        assert!(alt.key_up(VK_LMENU).is_none());
        let alone = alt.key_up(VK_RMENU).expect("pressed alone");
        assert_eq!(alone.key_code, VK_RMENU);
    }

    #[test]
    fn the_release_of_another_key_hands_back_nothing_and_keeps_the_alt() {
        let mut alt = AltAlone::default();
        alt.key_down(&alt_down(VK_MENU), false);
        assert!(alt.key_up(0x46).is_none());
        assert!(alt.key_up(VK_MENU).is_some());
    }
}

/// A one-worker pool over `scene`, so the dispatcher and the typing worker
/// both act on what a test dispatches, with the scene to change and the
/// actions written.
fn one_worker_pool(
    scene: FocusScene,
) -> (
    WorkerPool,
    Arc<Mutex<FocusScene>>,
    mpsc::Receiver<ActionEvent>,
) {
    let (backend, scene, _) = MovingFocusBackend::new(scene);
    let (pool, action_rx) = one_worker_pool_over(backend);
    (pool, scene, action_rx)
}

/// A one-worker pool over `backend`.
fn one_worker_pool_over(backend: MovingFocusBackend) -> (WorkerPool, mpsc::Receiver<ActionEvent>) {
    let backend = Arc::new(Mutex::new(Some(backend)));
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    let pool = WorkerPool::new(
        1,
        action_tx,
        move |index, rx, queue_len, sender, pending| {
            let backend = backend
                .lock()
                .unwrap()
                .take()
                .expect("one worker, spawned once");
            thread::spawn(move || {
                let ep = Arc::new(AtomicU32::new(0));
                worker_loop(index, backend, rx, queue_len, sender, ep, pending, None);
            })
        },
    );
    (pool, action_rx)
}

/// A drag of text dropped on the dialog's field marks the field: the typing
/// after it is keys, and no `type` holds the dropped text (DCP-9; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_drop_on_a_field_marks_it() {
    let (mut backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    backend.points_at_focus = true;
    let (mut pool, action_rx) = one_worker_pool_over(backend);

    let mut drag = make_raw_event(
        RawEventType::DragStart {
            source_coords: (10, 10),
        },
        DIALOG,
    );
    drag.sequence_id = 1;
    pool.dispatch(drag);
    let mut drop = make_raw_event(
        RawEventType::Drop {
            source_coords: Some((10, 10)),
        },
        DIALOG,
    );
    drop.sequence_id = 2;
    pool.dispatch(drop);
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "h");
    pool.dispatch(in_dialog(packet_key(3, now_ms(), u16::from(b'x'))));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "hx");
    pool.dispatch(in_dialog(value_change(4, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    let events: Vec<ActionEvent> = action_rx.try_iter().collect();
    assert_eq!(types_and_keys(&events), vec!["key x"], "got {events:?}");
}

/// A drop on a field marks it even where the field, described at the drop's
/// point, would not be written: the mark writes nothing, and the typing after
/// it must still be keys. Here the provider's process could not be read at
/// the drop (DCP-9, DCP-14).
#[test]
fn a_drop_marks_its_field_where_the_point_s_provider_named_no_process() {
    let (mut backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    backend.points_at_focus = true;
    backend.point_provider = Some(docent_desktop_lib::capture::ProvidedBy {
        process_id: 0,
        window: DIALOG,
    });
    let (mut pool, action_rx) = one_worker_pool_over(backend);

    let mut drag = make_raw_event(
        RawEventType::DragStart {
            source_coords: (10, 10),
        },
        DIALOG,
    );
    drag.sequence_id = 1;
    pool.dispatch(drag);
    let mut drop = make_raw_event(
        RawEventType::Drop {
            source_coords: Some((10, 10)),
        },
        DIALOG,
    );
    drop.sequence_id = 2;
    pool.dispatch(drop);
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "h");
    pool.dispatch(in_dialog(packet_key(3, now_ms(), u16::from(b'x'))));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "hx");
    pool.dispatch(in_dialog(value_change(4, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    let events: Vec<ActionEvent> = action_rx.try_iter().collect();
    assert_eq!(types_and_keys(&events), vec!["key x"], "got {events:?}");
}

/// "h" typed into the dialog's field and the program's report of it,
/// dispatched as the Input_Thread dispatches them.
fn dispatch_typing_of_h(pool: &mut WorkerPool, scene: &Arc<Mutex<FocusScene>>) {
    pool.dispatch(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    field_holds(scene, "h");
    pool.dispatch(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
}

/// A click whose element is `tag`, as the Input_Thread describes it at the
/// release.
fn click_on(tag: &str) -> RawEvent {
    let mut click = make_raw_event(RawEventType::Click, 1234);
    click.sequence_id = 2;
    click.pre_captured_element = Some(ElementDescription {
        tag: tag.to_string(),
        ..file_name_field("").element
    });
    click
}

/// A click on a menu item, numbered `seq`.
fn menu_item_click(seq: u64) -> RawEvent {
    let mut click = click_on("MenuItem");
    click.sequence_id = seq;
    click
}

/// The same text set again after a click on a menu item: its reports cannot
/// be told from the program reporting the last change again, so no second
/// `type` is written (DCP-13).
#[test]
fn regression_751_the_same_text_set_again_after_a_click_on_a_menu_item_is_not_written() {
    let (mut pool, scene, action_rx) = one_worker_pool(file_name_field(""));
    dispatch_typing_of_h(&mut pool, &scene);

    pool.dispatch(menu_item_click(3));
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(in_dialog(value_change(5, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    let events: Vec<ActionEvent> = action_rx.try_iter().collect();

    assert_eq!(type_values_of(&events), vec!["h"], "got {events:?}");
}

/// After a click on a menu item that changed no text (Save, Copy), a report
/// that repeats the field's value is not written, also after a key.
#[test]
fn regression_751_a_click_on_a_menu_item_that_changed_nothing_writes_no_type() {
    let (mut pool, scene, action_rx) = one_worker_pool(file_name_field(""));
    dispatch_typing_of_h(&mut pool, &scene);

    pool.dispatch(menu_item_click(3));
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(in_dialog(layout_key(4, now_ms(), 0x24)));
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(in_dialog(value_change(5, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(in_dialog(value_change(6, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    let events: Vec<ActionEvent> = action_rx.try_iter().collect();

    assert_eq!(type_values_of(&events), vec!["h"], "got {events:?}");
}

/// Other text set after a click on a menu item (a paste chosen with the
/// mouse), behind a key pressed in its window in the second before it: the
/// click is the person's action and the change its effect, so it is no
/// `type`, and the field is marked; the typing after it is keys (core CP-6,
/// CP-21; DCP-9; docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_751_other_text_set_after_a_click_on_a_menu_item_writes_no_type_and_marks_the_field() {
    let (mut pool, scene, action_rx) = one_worker_pool(file_name_field(""));
    dispatch_typing_of_h(&mut pool, &scene);

    pool.dispatch(menu_item_click(3));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "hg");
    pool.dispatch(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(in_dialog(value_change(5, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(in_dialog(packet_key(6, now_ms(), u16::from(b'x'))));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "hgx");
    pool.dispatch(in_dialog(value_change(7, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    let events: Vec<ActionEvent> = action_rx.try_iter().collect();

    assert_eq!(
        types_and_keys(&events),
        vec!["type h", "key x"],
        "got {events:?}"
    );
}

/// A paste chosen with the mouse in a field the person moved to by a key
/// (Tab, then a right-click and Paste in the field's menu), in the second
/// after that key: the value change is no `type` and marks the field, and the
/// typing after it is keys (core CP-6, CP-21; DCP-9; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_paste_chosen_with_the_mouse_after_a_key_moved_to_the_field_marks_it() {
    let mut arranged = field_controls("");
    arranged.own.insert(OTHER_FIELD, other_field(""));
    let (backend, scene, _queries, controls) =
        MovingFocusBackend::with_controls(file_name_field(""), arranged);
    let (mut pool, action_rx) = one_worker_pool_over(backend);
    let other_holds = |text: &str| {
        controls
            .lock()
            .unwrap()
            .own
            .get_mut(&OTHER_FIELD)
            .unwrap()
            .text = Some(text.to_string());
        field_holds(&scene, text);
    };
    let in_other = |raw: RawEvent| {
        let mut raw = at_epoch(in_dialog(raw), 2);
        raw.callback_params[1] = OTHER_FIELD;
        raw
    };

    pool.dispatch(in_field(layout_key(1, now_ms(), 0x09))); // Tab
    thread::sleep(Duration::from_millis(150));
    {
        controls.lock().unwrap().focused = OTHER_FIELD;
        let mut scene = scene.lock().unwrap();
        scene.epoch = 2;
        scene.element = other_field("");
    }
    let mut right_click = make_raw_event(RawEventType::RightClick, DIALOG);
    right_click.sequence_id = 2;
    pool.dispatch(right_click);
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(menu_item_click(3));
    thread::sleep(Duration::from_millis(150));
    other_holds("pasted");
    pool.dispatch(at_epoch(control_value_change(4, now_ms(), OTHER_FIELD), 2));
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(in_other(packet_key(5, now_ms(), u16::from(b'x'))));
    thread::sleep(Duration::from_millis(150));
    other_holds("pastedx");
    pool.dispatch(at_epoch(control_value_change(6, now_ms(), OTHER_FIELD), 2));

    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    let events: Vec<ActionEvent> = action_rx.try_iter().collect();

    assert_eq!(
        types_and_keys(&events),
        vec!["key Tab", "key x"],
        "got {events:?}"
    );
}

/// A password field reads as one bullet per character. Its change to text
/// of the same length with neither a typing key nor a paste key, after the
/// first value written, reads as no change and is not written (DCP-13).
#[test]
fn regression_751_a_password_fields_same_length_change_with_no_typing_or_paste_key_is_not_written()
{
    let mut field = file_name_field("");
    field.element.element_type = Some("password".to_string());
    let (mut pool, scene, action_rx) = one_worker_pool(field);
    dispatch_typing_of_h(&mut pool, &scene);

    // After a click on a menu item, the field changes to other text of the
    // same length.
    pool.dispatch(menu_item_click(3));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "\u{2022}");
    pool.dispatch(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    pool.dispatch(in_dialog(value_change(5, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    let events: Vec<ActionEvent> = action_rx.try_iter().collect();

    assert_eq!(type_values_of(&events), vec!["••••••••"], "got {events:?}");
}

/// A paste key the program reports no value change for (the same text
/// pasted over itself in a field of a program built on the Chromium engine,
/// DCP-13) leaves the paste key's `key` and no `type`.
#[test]
fn regression_751_a_paste_key_with_no_value_change_is_its_key_and_no_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    type_h(&harness, &scene);

    // Select all and paste the same text: the program reports nothing.
    for (seq, code) in [(3, 0x41), (4, 0x56)] {
        let mut key = layout_key(seq, now_ms(), code);
        key.modifiers = (true, false, false, false);
        harness.send_event(in_dialog(key));
        thread::sleep(Duration::from_millis(150));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(type_values_of(&events), vec!["h"], "got {events:?}");
    assert_eq!(key_names_of(&events), vec!["a", "v"], "got {events:?}");
}

/// Paste chosen in Notepad's Edit menu by Alt+E, then P, with the system
/// reporting the menu open at P (DCP-13): P is its `key`, the field's value
/// change behind it is no `type` and marks the field, and the typing after
/// it is keys (docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_key_into_an_open_menu_is_its_key_and_marks_the_field() {
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    let harness = WorkerTestHarness::new(backend);
    let control_holds = |text: &str| {
        controls.lock().unwrap().own.get_mut(&FIELD).unwrap().text = Some(text.to_string());
    };

    // "alpha one" is written in the field before the menu is worked.
    harness.send_event(in_field(packet_key(1, now_ms(), u16::from(b'x'))));
    thread::sleep(Duration::from_millis(150));
    control_holds("alpha one");
    harness.send_event(control_value_change(2, now_ms(), FIELD));
    thread::sleep(Duration::from_millis(150));

    let mut alt_e = in_field(layout_key(3, now_ms(), 0x45));
    alt_e.modifiers = (false, false, true, false);
    harness.send_event(alt_e);
    thread::sleep(Duration::from_millis(150));
    let mut p = in_field(layout_key(4, now_ms(), 0x50));
    p.callback_params[2] |= KEY_IN_OPEN_MENU;
    harness.send_event(p);
    thread::sleep(Duration::from_millis(150));
    control_holds("alpha onepasted");
    harness.send_event(control_value_change(5, now_ms(), FIELD));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_field(layout_key(6, now_ms(), 0x58)));
    thread::sleep(Duration::from_millis(150));
    control_holds("alpha onepastedx");
    harness.send_event(control_value_change(7, now_ms(), FIELD));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        types_and_keys(&events),
        vec!["type alpha one", "key e", "key p", "key x"],
        "got {events:?}"
    );
}

// Regression: a `type` read from its control wrote the value it read as the
// element's text, so the element's identity carried what the person entered;
// the element keeps the text it was described with (session format, `text`).
#[test]
fn regression_noissue_a_type_on_its_control_keeps_the_entered_value_out_of_the_element_text() {
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    let harness = WorkerTestHarness::new(backend);

    // The control was described with its name as its text; its value is read
    // apart from that description.
    controls.lock().unwrap().own.get_mut(&FIELD).unwrap().text = Some("File name".to_string());
    harness.send_event(in_field(packet_key(1, now_ms(), u16::from(b'x'))));
    thread::sleep(Duration::from_millis(150));
    controls
        .lock()
        .unwrap()
        .reads
        .push_back(Some(("alpha one", 0)));
    harness.send_event(control_value_change(2, now_ms(), FIELD));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    let texts: Vec<Option<String>> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Type { element, .. } => Some(element.text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(type_values_of(&events), vec!["alpha one"], "got {events:?}");
    assert_eq!(texts, vec![Some("File name".to_string())], "got {events:?}");
}

/// A program that reports one change twice writes one `type`: the second
/// report repeats the field's value and no key was typed for it.
#[test]
fn regression_736_a_value_change_reported_twice_is_one_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.text = Some("h".to_string());
        scene.element.value = Some("h".to_string());
    }
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    // Enter ends the typing; the program then reports the value once more.
    harness.send_event(in_dialog(layout_key(3, now_ms(), 0x0D)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(type_values_of(&events), vec!["h"], "got {events:?}");
}

/// A top-level window is not always a `Window` to the accessibility tree: the
/// title can sit in a segment of another kind. The field is told by its place
/// under the window, whatever the window's segment says.
#[test]
fn regression_734_typing_across_a_title_change_of_a_window_of_another_kind_is_one_type() {
    let mut field = file_name_field("");
    field.element.selector = "Pane:Desktop 1 > Pane:doc - Editor > Edit".to_string();
    field.element.place_in_window = Some("Edit".to_string());
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);

    let mut seq = 0;
    for (text, selector) in [
        ("a", "Pane:Desktop 1 > Pane:doc - Editor > Edit"),
        ("ab", "Pane:Desktop 1 > Pane:doc > changed - Editor > Edit"),
    ] {
        seq += 1;
        let unit = u16::from(*text.as_bytes().last().unwrap());
        harness.send_event(in_dialog(packet_key(seq, now_ms(), unit)));
        thread::sleep(Duration::from_millis(150));
        {
            let mut scene = scene.lock().unwrap();
            scene.element.selector = selector.to_string();
            scene.element.text = Some(text.to_string());
            scene.element.value = Some(text.to_string());
        }
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type ab on Pane:Desktop 1 > Pane:doc - Editor > Edit"],
        "got {events:?}"
    );
}

/// Two keys are pressed before the first value change arrives, and the title
/// changes between them. Both are the field's typing: the first is not
/// written as a key when the second arrives.
#[test]
fn regression_734_keys_buffered_across_a_title_change_are_the_field_s_one_type() {
    let mut field = file_name_field("");
    field.element.selector = "Window:Untitled - Editor > Edit:Text".to_string();
    field.element.place_in_window = Some("Edit:Text".to_string());
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'h'))));
    thread::sleep(Duration::from_millis(100));
    scene.lock().unwrap().element.selector = "Window:*Untitled - Editor > Edit:Text".to_string();
    harness.send_event(in_dialog(packet_key(2, now_ms(), u16::from(b'i'))));
    thread::sleep(Duration::from_millis(100));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.text = Some("hi".to_string());
        scene.element.value = Some("hi".to_string());
    }
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    let actions = typed_actions_of(&events);
    assert_eq!(actions.len(), 1, "got {actions:?}");
    assert!(actions[0].starts_with("type hi on "), "got {actions:?}");
}

/// Two documents of one window differ in a segment under the window's root.
/// They are two fields: text typed into the second is not carried into the
/// `type` pending for the first, and each keeps its own last value.
#[test]
fn regression_734_two_documents_of_one_window_stay_two_fields() {
    let mut field = file_name_field("");
    field.element.selector = "Window:Frame > Window:a.txt > Edit".to_string();
    field.element.place_in_window = Some("Window:a.txt\u{1f}Edit".to_string());
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);

    let mut seq = 0;
    for (selector, place) in [
        (
            "Window:Frame > Window:a.txt > Edit",
            "Window:a.txt\u{1f}Edit",
        ),
        (
            "Window:Frame > Window:b.txt > Edit",
            "Window:b.txt\u{1f}Edit",
        ),
    ] {
        {
            let mut scene = scene.lock().unwrap();
            // Another element: the mark on the first is not on this one.
            scene.element.id = Some(selector.to_string());
            scene.element.selector = selector.to_string();
            scene.element.place_in_window = Some(place.to_string());
            scene.element.text = Some(String::new());
            scene.element.value = Some(String::new());
        }
        seq += 1;
        harness.send_event(in_dialog(packet_key(seq, now_ms(), u16::from(b'5'))));
        thread::sleep(Duration::from_millis(150));
        {
            let mut scene = scene.lock().unwrap();
            scene.element.text = Some("5".to_string());
            scene.element.value = Some("5".to_string());
        }
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "type 5 on Window:Frame > Window:a.txt > Edit",
            "type 5 on Window:Frame > Window:b.txt > Edit"
        ],
        "got {events:?}"
    );
}

/// One window shows one record after another under a title that names it.
/// The same value typed into the same field of the next record is recorded:
/// the last value is kept for the field under the title it had.
#[test]
fn regression_734_the_same_value_typed_under_another_title_is_recorded() {
    let mut field = file_name_field("");
    field.element.selector = "Window:Order 1001 - App > Edit:Quantity".to_string();
    field.element.place_in_window = Some("Edit:Quantity".to_string());
    let (backend, scene, _) = MovingFocusBackend::new(field);
    let harness = WorkerTestHarness::new(backend);

    let mut seq = 0;
    for selector in [
        "Window:Order 1001 - App > Edit:Quantity",
        "Window:Order 1002 - App > Edit:Quantity",
    ] {
        {
            let mut scene = scene.lock().unwrap();
            scene.element.selector = selector.to_string();
            scene.element.text = Some(String::new());
            scene.element.value = Some(String::new());
        }
        seq += 1;
        harness.send_event(in_dialog(packet_key(seq, now_ms(), u16::from(b'5'))));
        thread::sleep(Duration::from_millis(150));
        {
            let mut scene = scene.lock().unwrap();
            scene.element.text = Some("5".to_string());
            scene.element.value = Some("5".to_string());
        }
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
        // Enter saves the record and ends the typing.
        seq += 1;
        harness.send_event(in_dialog(layout_key(seq, now_ms(), 0x0D)));
        thread::sleep(Duration::from_millis(150));
    }

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(type_values_of(&events), vec!["5", "5"], "got {events:?}");
}

/// The person typed one character and clicked elsewhere in the same window
/// before the character could be described. The focused element is then not
/// the character's, and nothing shows what its field was: no element is
/// named and the character is not written.
#[test]
fn a_first_text_key_described_after_the_person_moved_focus_is_masked_on_no_element() {
    let (backend, _scene, _) = MovingFocusBackend::new(FocusScene {
        // One person-made focus move later than the key below.
        epoch: (1 << 32) | 1,
        foreground: DIALOG,
        element: scene_element("Edit", "Dialog > Edit:Other field", Some("")),
    });
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b's'))));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type •••••••• on "],
        "got {events:?}"
    );
}

/// The focused element is read for a key, and the focus stood across that
/// read; the person moves the focus only while the rest of its description
/// (the search of a large window) is made. The key is its field's, with its
/// character and the whole description, not a key on no element.
#[test]
fn a_focus_move_while_a_key_s_description_is_made_whole_leaves_the_key_its_field() {
    let (mut backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    backend.whole_moves_focus = true;
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b's'))));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["key s on Dialog > Edit:File name (whole)"],
        "got {events:?}"
    );
}

/// A focus-moving key counts itself in the person's half right behind its own
/// dispatch. Described after that, as the first key under its count, it is
/// still its own: recorded on the focused element, not on none.
#[test]
fn a_focus_moving_key_is_not_made_unknowable_by_its_own_count() {
    let (backend, _scene, _) = MovingFocusBackend::new(FocusScene {
        // The Tab below, counted.
        epoch: (1 << 32) | 1,
        foreground: DIALOG,
        element: scene_element("Edit", "Dialog > Edit:File name", Some("")),
    });
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x09))); // Tab

    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["key Tab on Dialog > Edit:File name"],
        "got {events:?}"
    );
}

/// A program reported a focus change of its own after the key (the count's
/// low half moved, the person did nothing): the key is recorded on the
/// focused element of its window, with its character, as before.
#[test]
fn a_first_text_key_behind_a_program_reported_focus_change_keeps_its_character() {
    let (backend, _scene, _) = MovingFocusBackend::new(FocusScene {
        epoch: 5,
        foreground: DIALOG,
        element: scene_element("Edit", "Dialog > Edit:File name", Some("")),
    });
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b's'))));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["key s on Dialog > Edit:File name"],
        "got {events:?}"
    );
}

/// The key's window is in front but gives no focused element (the query
/// failed): nothing shows what the field was, so a text key is not written
/// with its character.
#[test]
fn a_text_key_whose_window_gives_no_focused_element_is_masked() {
    let (mut backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    backend.fails = true;
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b's'))));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x0D))); // Enter

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type •••••••• on ", "key Enter on "],
        "got {events:?}"
    );
}

/// A run of one key repeated, pressed under one focus, is described once and
/// comes out as the one `type` with every character.
#[test]
fn repeated_keys_under_one_focus_are_described_once_and_typed_exactly() {
    let text = format!("k{}p", "e".repeat(24));
    let (backend, _scene, queries) = MovingFocusBackend::new(file_name_field(&text));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    for (i, unit) in text.encode_utf16().enumerate() {
        harness.send_event(in_dialog(packet_key(i as u64 + 1, t + i as u64, unit)));
    }
    harness.send_event(in_dialog(value_change(27, t + 30, DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![format!("type {text} on Dialog > Edit:File name")],
        "got {events:?}"
    );
    // One query for the 26 keys, one for the value change's value.
    assert_eq!(queries.load(Ordering::SeqCst), 2);
}

/// The keys after which the Input_Thread starts a new focus epoch: every key
/// that can move the focus, never a plain typing key.
#[test]
fn only_plain_typing_keys_keep_the_focus_epoch() {
    use docent_desktop_lib::capture::worker_pool::key_may_move_focus;
    let none = (false, false, false, false);
    let alt_gr = (true, false, true, false);
    let ctrl = (true, false, false, false);
    let shift = (false, true, false, false);

    // Letters, digits, space, keypad, punctuation, an injected character.
    for vk in [0x41, 0x5A, 0x30, 0x20, 0x65, 0xBB, 0xE2, VK_PACKET] {
        assert!(!key_may_move_focus(vk, none), "vk {vk:#x}");
        assert!(!key_may_move_focus(vk, shift), "vk {vk:#x} with Shift");
        assert!(!key_may_move_focus(vk, alt_gr), "vk {vk:#x} with AltGr");
        assert!(key_may_move_focus(vk, ctrl), "vk {vk:#x} with Ctrl");
    }
    // Shift, Control and lock keys alone.
    for vk in [0x10, 0x11, 0xA0, 0xA3, 0x14, 0x90] {
        assert!(!key_may_move_focus(vk, none), "vk {vk:#x}");
    }
    // Alt alone opens a menu; as the Alt of AltGr (Control is down) it does not.
    for vk in [0x12, 0xA4, 0xA5] {
        assert!(key_may_move_focus(vk, none), "vk {vk:#x}");
        assert!(!key_may_move_focus(vk, ctrl), "vk {vk:#x} with Ctrl");
    }
    // The extra punctuation keys of other layouts type characters.
    for vk in [0xC1, 0xC2, 0xE1, 0xE4, 0xE6] {
        assert!(!key_may_move_focus(vk, none), "vk {vk:#x}");
    }
    // Tab, Enter, Escape, an arrow, F6, the Windows key, an unknown key.
    for vk in [0x09, 0x0D, 0x1B, 0x25, 0x75, 0x5B, 0xFF] {
        assert!(key_may_move_focus(vk, none), "vk {vk:#x}");
    }
}

// ---------------------------------------------------------------------------
// File dialog proxy: a file confirmed by a double-click in the item view
// ---------------------------------------------------------------------------

use docent_desktop_lib::capture::worker_pool::{
    ClickPress, DoubleClickBounds, DoubleClickTracker, CLICK_COMPLETES_DOUBLE_CLICK,
    CLICK_IS_MIDDLE_BUTTON,
};

/// The windows of a Notepad Open dialog, as the mouse hook names them: the
/// items view a click on a file lands in (a child of the dialog), the dialog
/// itself, and Notepad's editor, which a click lands in once the dialog has
/// closed.
const ITEMS_VIEW: i64 = 0x0510;
const OPEN_DIALOG: i64 = 0x0500;
const EDITOR: i64 = 0x0610;
/// Notepad's main window, behind its Open dialog.
const NOTEPAD_MAIN: i64 = 0x0600;

/// A backend modelling an Open dialog showing `directory`, whose File name
/// field holds `file_name`: its read answers for any window inside the
/// dialog, and for no other window (the dialog is gone once the second click
/// of a double-click is processed).
struct FileDialogBackend {
    directory: &'static str,
    file_name: &'static str,
    /// The file on disk the shown path names, as `(shown path, file)`.
    on_disk: Option<(&'static str, &'static str)>,
    /// The dialog type its title gives.
    dialog_type: &'static str,
    reads: Arc<AtomicU64>,
}

impl FileDialogBackend {
    fn showing(directory: &'static str, file_name: &'static str) -> (Self, Arc<AtomicU64>) {
        let reads = Arc::new(AtomicU64::new(0));
        (
            Self {
                directory,
                file_name,
                on_disk: None,
                dialog_type: "open",
                reads: Arc::clone(&reads),
            },
            reads,
        )
    }
}

impl AccessibilityBackend for FileDialogBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }
    fn cleanup(&mut self) {}
    fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
        None
    }
    fn focused_element(&self) -> Option<ElementDescription> {
        None
    }
    fn window_title(&self, window_handle: i64) -> String {
        if self.root_window_handle(window_handle) == OPEN_DIALOG {
            "Open".to_string()
        } else {
            "license.txt - Notepad".to_string()
        }
    }
    fn process_name(&self, window_handle: i64) -> String {
        // A window that has closed names no process.
        if window_handle == CLOSED_SAVE_BUTTON {
            String::new()
        } else {
            "notepad.exe".to_string()
        }
    }
    fn process_name_of(&self, _process_id: u32) -> Option<String> {
        Some("notepad.exe".to_string())
    }
    fn read_file_dialog_path(&self, window_handle: i64) -> Option<(String, String)> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        if self.root_window_handle(window_handle) != OPEN_DIALOG {
            return None;
        }
        Some((
            self.dialog_type.to_string(),
            format!("{}\\{}", self.directory, self.file_name),
        ))
    }
    fn file_on_disk(&self, shown_path: &str) -> Option<String> {
        self.on_disk
            .filter(|(shown, _)| *shown == shown_path)
            .map(|(_, file)| file.to_string())
    }
    fn root_window_handle(&self, window_handle: i64) -> i64 {
        match window_handle {
            ITEMS_VIEW | OPEN_DIALOG => OPEN_DIALOG,
            EDITOR | NOTEPAD_MAIN => NOTEPAD_MAIN,
            other => other,
        }
    }
    fn window_rect(&self, window_handle: i64) -> Option<docent_desktop_lib::capture::WindowRect> {
        let x = if self.root_window_handle(window_handle) == OPEN_DIALOG {
            200
        } else {
            0
        };
        Some(docent_desktop_lib::capture::WindowRect {
            x,
            y: 100,
            width: 800,
            height: 600,
        })
    }
    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        None
    }
}

/// The element a click on an item's name cell in the dialog's item view is
/// described as (the Details view, as the issue's recording shows it).
fn item_name_cell(item: &str) -> ElementDescription {
    ElementDescription {
        tag: "Edit".to_string(),
        name: Some("Name".to_string()),
        selector: format!(
            "Pane:Desktop 1 > Window:license.txt - Notepad > Window:Open > Pane > \
             Pane:Shell Folder View > List:Items View > Group:A long time ago > \
             ListItem:{item} > Edit:Name"
        ),
        ..Default::default()
    }
}

/// The dialog's Open button.
fn open_button() -> ElementDescription {
    ElementDescription {
        tag: "Button".to_string(),
        name: Some("Open".to_string()),
        selector: "Pane:Desktop 1 > Window:license.txt - Notepad > Window:Open > Button:Open"
            .to_string(),
        ..Default::default()
    }
}

/// Notepad's editor, where the second click of the double-click is described
/// once the dialog has closed.
fn notepad_editor() -> ElementDescription {
    ElementDescription {
        tag: "Edit".to_string(),
        name: Some("Text Editor".to_string()),
        selector: "Pane:Desktop 1 > Window:license.txt - Notepad > Edit:Text Editor".to_string(),
        ..Default::default()
    }
}

/// A left click as the mouse hook dispatches it; `completes_double_click`
/// marks the second press of a double-click.
fn left_click(
    sequence_id: u64,
    timestamp: u64,
    window_handle: i64,
    element: ElementDescription,
    completes_double_click: bool,
) -> RawEvent {
    RawEvent {
        event_type: RawEventType::Click,
        sequence_id,
        timestamp,
        screen_x: 2539,
        screen_y: 665,
        window_handle,
        process_id: 7,
        key_code: 0,
        modifiers: (false, false, false, false),
        ctrl_alt_read: None,
        scroll_delta: 0.0,
        callback_params: [
            if completes_double_click {
                CLICK_COMPLETES_DOUBLE_CLICK
            } else {
                0
            },
            0,
            0,
            0,
        ],
        key_value: 0,
        keyboard_layout: 0,
        keyboard_thread: 0,
        caps_lock: false,
        pre_captured_element: Some(element),
        focus_epoch: 0,
        held: Vec::new(),
        window_title: None,
        window_at_input: None,
        file_dialog_at_input: None,
    }
}

fn file_dialogs(events: &[ActionEvent]) -> Vec<(String, String, String, Option<i64>, u64)> {
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::FileDialog {
                dialog_type,
                file_path,
                source,
            } => Some((
                dialog_type.clone(),
                file_path.clone(),
                source.clone(),
                e.context_id,
                e.sequence_id.unwrap_or(0),
            )),
            _ => None,
        })
        .collect()
}

fn click_count(events: &[ActionEvent]) -> usize {
    events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .count()
}

// Regression: #692 — a file opened by a double-click in a file dialog's item
// view recorded no folder, so the file could not be located from the file.
// https://github.com/Arsarneq/docent/issues/692
#[test]
fn regression_692_double_click_on_a_file_records_the_file_and_its_folder() {
    let (backend, _reads) = FileDialogBackend::showing("C:\\Users\\u\\Downloads", "license.txt");
    let harness = WorkerTestHarness::new(backend);

    // The first click selects license.txt in the dialog; the second, 160 ms
    // later at the same point, completes the double-click, and by its
    // release the dialog has closed: it is described in Notepad's editor.
    harness.send_event(left_click(
        1,
        1000,
        ITEMS_VIEW,
        item_name_cell("license.txt"),
        false,
    ));
    harness.send_event(left_click(2, 1160, EDITOR, notepad_editor(), true));

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(click_count(&events), 2, "both clicks are recorded");
    assert_eq!(
        file_dialogs(&events),
        vec![(
            "open".to_string(),
            "C:\\Users\\u\\Downloads\\license.txt".to_string(),
            "notepad.exe".to_string(),
            Some(OPEN_DIALOG),
            2,
        )],
        "the double-click records the file it opened, with the dialog's folder, \
         in the dialog's context and beside the second click"
    );
}

/// A double-click on a folder navigates the dialog: selecting a folder leaves
/// the File name field as it was, so the read at the first click does not
/// name the item, and nothing is recorded beyond the two clicks.
#[test]
fn double_click_on_a_folder_in_a_file_dialog_records_no_file_dialog() {
    // The File name still holds a file selected earlier.
    let (backend, _reads) = FileDialogBackend::showing("C:\\Users\\u\\Downloads", "license.txt");
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(left_click(
        1,
        1000,
        ITEMS_VIEW,
        item_name_cell("Archive"),
        false,
    ));
    harness.send_event(left_click(
        2,
        1160,
        ITEMS_VIEW,
        item_name_cell("Archive"),
        true,
    ));

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(click_count(&events), 2, "both clicks are recorded");
    assert!(
        file_dialogs(&events).is_empty(),
        "a folder is no file chosen"
    );
}

/// Two clicks on a file that do not make a double-click select it twice and
/// confirm nothing: no file_dialog, and each click reads the dialog afresh.
#[test]
fn two_clicks_on_a_file_that_are_no_double_click_record_no_file_dialog() {
    let (backend, reads) = FileDialogBackend::showing("C:\\Users\\u\\Downloads", "license.txt");
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(left_click(
        1,
        1000,
        ITEMS_VIEW,
        item_name_cell("license.txt"),
        false,
    ));
    harness.send_event(left_click(
        2,
        3000,
        ITEMS_VIEW,
        item_name_cell("license.txt"),
        false,
    ));

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(click_count(&events), 2);
    assert!(file_dialogs(&events).is_empty());
    assert_eq!(
        reads.load(Ordering::SeqCst),
        2,
        "each item click reads the dialog"
    );
}

/// A double-click whose first click was on no list item reads no dialog and
/// records no file_dialog: only a click on an item reads the dialog.
#[test]
fn a_double_click_off_the_item_view_reads_no_dialog_and_records_no_file_dialog() {
    let (backend, reads) = FileDialogBackend::showing("C:\\Users\\u\\Downloads", "license.txt");
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(left_click(1, 1000, EDITOR, notepad_editor(), false));
    harness.send_event(left_click(2, 1160, EDITOR, notepad_editor(), true));

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(click_count(&events), 2);
    assert!(file_dialogs(&events).is_empty());
    assert_eq!(
        reads.load(Ordering::SeqCst),
        0,
        "no item click, no dialog read"
    );
}

/// The file a click selected is held for the click right after it only: a
/// double-click whose first click selected nothing does not confirm a file an
/// earlier click selected.
#[test]
fn a_file_selected_before_another_click_is_not_confirmed_by_a_later_double_click() {
    let (backend, _reads) = FileDialogBackend::showing("C:\\Users\\u\\Downloads", "license.txt");
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(left_click(
        1,
        1000,
        ITEMS_VIEW,
        item_name_cell("license.txt"),
        false,
    ));
    harness.send_event(left_click(2, 3000, EDITOR, notepad_editor(), false));
    harness.send_event(left_click(3, 3160, EDITOR, notepad_editor(), true));

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(click_count(&events), 3);
    assert!(file_dialogs(&events).is_empty());
}

/// A click on the dialog's Open button reads the dialog at that click, from
/// the button's window, and records the file beside it.
#[test]
fn a_click_on_the_open_button_records_the_file_and_its_folder() {
    let (backend, _reads) = FileDialogBackend::showing("C:\\Users\\u\\Downloads", "license.txt");
    let harness = WorkerTestHarness::new(backend);

    let open_button = open_button();
    harness.send_event(left_click(1, 1000, ITEMS_VIEW, open_button, false));

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(click_count(&events), 1);
    assert_eq!(
        file_dialogs(&events),
        vec![(
            "open".to_string(),
            "C:\\Users\\u\\Downloads\\license.txt".to_string(),
            "notepad.exe".to_string(),
            Some(OPEN_DIALOG),
            1,
        )]
    );
}

/// With file extensions hidden, the dialog shows "license" for license.txt,
/// in its item view and its File name field alike: the file_dialog names the
/// file on disk the text names, not the text, whichever way the pick is
/// confirmed.
#[test]
fn regression_692_a_file_shown_without_its_extension_is_recorded_as_the_file() {
    for by_double_click in [true, false] {
        let (mut backend, _reads) =
            FileDialogBackend::showing("C:\\Users\\u\\Downloads", "license");
        backend.on_disk = Some((
            "C:\\Users\\u\\Downloads\\license",
            "C:\\Users\\u\\Downloads\\license.txt",
        ));
        let harness = WorkerTestHarness::new(backend);
        if by_double_click {
            harness.send_event(left_click(
                1,
                1000,
                ITEMS_VIEW,
                item_name_cell("license"),
                false,
            ));
            harness.send_event(left_click(2, 1160, EDITOR, notepad_editor(), true));
        } else {
            harness.send_event(left_click(1, 1000, ITEMS_VIEW, open_button(), false));
        }

        thread::sleep(Duration::from_millis(200));
        let events = harness.shutdown();

        let recorded: Vec<String> = file_dialogs(&events).into_iter().map(|d| d.1).collect();
        assert_eq!(
            recorded,
            vec!["C:\\Users\\u\\Downloads\\license.txt".to_string()],
            "confirmed by {}",
            if by_double_click {
                "a double-click"
            } else {
                "the Open button"
            }
        );
    }
}

/// A Save dialog's File name text names the file to be written, which need
/// not exist: a file already there that the shell displays under the same
/// text ("report" for report.pdf, saving a report as .docx) is not the
/// file chosen, so a Save records the text as the dialog shows it.
#[test]
fn a_save_records_the_text_not_a_file_displayed_under_it() {
    for dialog_type in ["save", "save_as"] {
        let (mut backend, _reads) = FileDialogBackend::showing("C:\\Users\\u\\Documents", "report");
        backend.dialog_type = dialog_type;
        backend.on_disk = Some((
            "C:\\Users\\u\\Documents\\report",
            "C:\\Users\\u\\Documents\\report.pdf",
        ));
        let harness = WorkerTestHarness::new(backend);
        harness.send_event(left_click(1, 1000, ITEMS_VIEW, save_button(), false));

        thread::sleep(Duration::from_millis(200));
        let events = harness.shutdown();

        let recorded: Vec<(String, String)> = file_dialogs(&events)
            .into_iter()
            .map(|d| (d.0, d.1))
            .collect();
        assert_eq!(
            recorded,
            vec![(
                dialog_type.to_string(),
                "C:\\Users\\u\\Documents\\report".to_string()
            )]
        );
    }
}

fn save_button() -> ElementDescription {
    ElementDescription {
        tag: "Button".to_string(),
        name: Some("Save".to_string()),
        selector: "Pane:Desktop 1 > Window:Untitled - Notepad > Window:Save As > Button:Save"
            .to_string(),
        ..Default::default()
    }
}

/// The Save As dialog's Save button, after its release closed the dialog:
/// the button's window is gone, so the backend reads no dialog there.
const CLOSED_SAVE_BUTTON: i64 = 0x0520;

// Regression: #1109 — a left click on a file dialog's Save button wrote the
// click and no file_dialog: the release closes the dialog before the click's
// worker reads it.
// https://github.com/Arsarneq/docent/issues/1109
#[test]
fn regression_1109_a_save_button_click_writes_the_dialog_read_at_its_release() {
    let (backend, _reads) = FileDialogBackend::showing("C:\\Users\\u\\Documents", "delete_me.txt");
    let harness = WorkerTestHarness::new(backend);
    let mut click = left_click(1, 1000, CLOSED_SAVE_BUTTON, save_button(), false);
    // The mouse hook read the dialog while it held the button's release.
    click.file_dialog_at_input = Some((
        "save_as".to_string(),
        "C:\\Users\\u\\Documents\\delete_me.txt".to_string(),
    ));
    harness.send_event(click);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(click_count(&events), 1, "the click is recorded");
    let recorded: Vec<(String, String, String, u64)> = file_dialogs(&events)
        .into_iter()
        .map(|d| (d.0, d.1, d.2, d.4))
        .collect();
    assert_eq!(
        recorded,
        vec![(
            "save_as".to_string(),
            "C:\\Users\\u\\Documents\\delete_me.txt".to_string(),
            "notepad.exe".to_string(),
            1,
        )],
        "the file the Save button saved is written beside its click, as the \
         dialog showed it at the release"
    );
}

/// A Save button whose release gave no dialog read (no answer within the
/// budget) is read by its worker, as before: where the dialog is still
/// there the file is written.
#[test]
fn a_save_button_click_with_no_read_at_its_release_reads_the_dialog_itself() {
    let (backend, reads) = FileDialogBackend::showing("C:\\Users\\u\\Documents", "delete_me.txt");
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(left_click(1, 1000, ITEMS_VIEW, save_button(), false));

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(
        reads.load(Ordering::SeqCst),
        1,
        "the worker read the dialog"
    );
    assert_eq!(
        file_dialogs(&events)
            .into_iter()
            .map(|d| d.1)
            .collect::<Vec<_>>(),
        vec!["C:\\Users\\u\\Documents\\delete_me.txt".to_string()]
    );
}

// ---------------------------------------------------------------------------
// Double-click pairing (DCP-10)
// ---------------------------------------------------------------------------

/// The system's default bounds: 500 ms, a 4 x 4 rectangle.
const BOUNDS: DoubleClickBounds = DoubleClickBounds {
    max_interval_ms: 500,
    width: 4,
    height: 4,
};

fn press(time_ms: u32, x: i32, y: i32) -> ClickPress {
    ClickPress {
        time_ms,
        x,
        y,
        window: 7,
    }
}

#[test]
fn a_second_press_within_the_time_and_rectangle_completes_a_double_click() {
    let mut tracker = DoubleClickTracker::new();
    assert!(!tracker.left_click(press(1000, 100, 100), BOUNDS));
    assert!(tracker.left_click(press(1500, 102, 98), BOUNDS));
}

#[test]
fn a_second_press_too_late_far_or_in_another_window_starts_a_new_pair() {
    let mut tracker = DoubleClickTracker::new();
    assert!(!tracker.left_click(press(1000, 100, 100), BOUNDS));
    assert!(!tracker.left_click(press(1501, 100, 100), BOUNDS), "late");
    assert!(
        !tracker.left_click(press(1600, 103, 100), BOUNDS),
        "too far on x"
    );
    assert!(
        !tracker.left_click(press(1700, 103, 103), BOUNDS),
        "too far on y"
    );
    let other_window = ClickPress {
        window: 8,
        ..press(1750, 103, 103)
    };
    assert!(!tracker.left_click(other_window, BOUNDS), "another window");
    // Each press that completed nothing started a new pair.
    assert!(tracker.left_click(
        ClickPress {
            window: 8,
            ..press(1800, 103, 103)
        },
        BOUNDS
    ));
}

#[test]
fn the_press_after_a_double_click_starts_a_new_pair() {
    let mut tracker = DoubleClickTracker::new();
    assert!(!tracker.left_click(press(1000, 100, 100), BOUNDS));
    assert!(tracker.left_click(press(1100, 100, 100), BOUNDS));
    assert!(
        !tracker.left_click(press(1200, 100, 100), BOUNDS),
        "third press"
    );
    assert!(
        tracker.left_click(press(1300, 100, 100), BOUNDS),
        "fourth press"
    );
}

#[test]
fn a_broken_pair_completes_no_double_click() {
    let mut tracker = DoubleClickTracker::new();
    assert!(!tracker.left_click(press(1000, 100, 100), BOUNDS));
    tracker.break_pair();
    assert!(!tracker.left_click(press(1100, 100, 100), BOUNDS));
}

#[test]
fn the_double_click_interval_is_measured_across_the_input_clock_wrapping() {
    let mut tracker = DoubleClickTracker::new();
    assert!(!tracker.left_click(press(u32::MAX - 100, 100, 100), BOUNDS));
    assert!(tracker.left_click(press(200, 100, 100), BOUNDS));
}

/// A click that completes a double-click reaches the worker that took the
/// click before it, even when another worker's queue is shorter; any other
/// click takes the shortest queue.
#[test]
fn a_click_completing_a_double_click_routes_to_the_previous_clicks_worker() {
    let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
    let received: Vec<Arc<Mutex<Vec<u64>>>> =
        (0..3).map(|_| Arc::new(Mutex::new(Vec::new()))).collect();
    let rec = received.clone();
    // The stub workers record what reaches them and never shorten their
    // queue, so each dispatch lengthens the chosen worker's queue.
    let mut pool = WorkerPool::new(
        3,
        action_tx,
        move |index, rx, _queue_len, _sender, _pending| {
            let got = Arc::clone(&rec[index]);
            thread::spawn(move || loop {
                match rx.recv() {
                    Ok(WorkerMessage::Event(raw)) => got.lock().unwrap().push(raw.sequence_id),
                    Ok(WorkerMessage::Flush(_))
                    | Ok(WorkerMessage::EndTyping | WorkerMessage::PointerPressed)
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
        },
    );

    let click = |seq: u64, double: bool| RawEvent {
        sequence_id: seq,
        ..left_click(seq, 1000 + seq, ITEMS_VIEW, item_name_cell("a.txt"), double)
    };
    pool.dispatch(click(1, false)); // shortest queue: worker 0
    pool.dispatch(click(2, true)); // the pair's second: worker 0 again
    pool.dispatch(click(3, false)); // shortest queue: worker 1
    pool.dispatch(click(4, true)); // the pair's second: worker 1 again
    thread::sleep(Duration::from_millis(100));

    let at = |i: usize| received[i].lock().unwrap().clone();
    assert_eq!(at(0), vec![1, 2]);
    assert_eq!(at(1), vec![3, 4]);
    assert!(at(2).is_empty());
    pool.shutdown();
}

/// A middle-button press, which the mouse hook dispatches as a click marked
/// as the middle button's, confirms no dialog: a middle press on the Open
/// button writes no file_dialog, and one on an item reads no dialog.
#[test]
fn regression_692_a_middle_press_on_the_open_button_records_no_file_dialog() {
    let (backend, reads) = FileDialogBackend::showing("C:\\Users\\u\\Downloads", "license.txt");
    let harness = WorkerTestHarness::new(backend);

    let open_button = open_button();
    let middle = |seq: u64, element: ElementDescription| RawEvent {
        callback_params: [CLICK_IS_MIDDLE_BUTTON, 0, 0, 0],
        ..left_click(seq, 1000 + seq, ITEMS_VIEW, element, false)
    };
    harness.send_event(middle(1, open_button));
    harness.send_event(middle(2, item_name_cell("license.txt")));

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(
        click_count(&events),
        2,
        "both presses are recorded as clicks"
    );
    assert!(
        file_dialogs(&events).is_empty(),
        "a middle press confirms nothing"
    );
    assert_eq!(
        reads.load(Ordering::SeqCst),
        0,
        "a middle press reads no dialog"
    );
}

/// The File name test cannot tell a folder from a file of the same name: a
/// double-click on a folder whose name the File name already holds (typed
/// there earlier, for example) writes a file_dialog naming that folder, as
/// the desktop capture document's exception list states (DCP-13).
#[test]
fn a_double_click_on_a_folder_the_file_name_already_names_writes_a_file_dialog() {
    let (backend, _reads) = FileDialogBackend::showing("C:\\Users\\u\\Documents", "Invoices");
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(left_click(
        1,
        1000,
        ITEMS_VIEW,
        item_name_cell("Invoices"),
        false,
    ));
    harness.send_event(left_click(
        2,
        1160,
        ITEMS_VIEW,
        item_name_cell("Invoices"),
        true,
    ));

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    assert_eq!(click_count(&events), 2);
    assert_eq!(
        file_dialogs(&events),
        vec![(
            "open".to_string(),
            "C:\\Users\\u\\Documents\\Invoices".to_string(),
            "notepad.exe".to_string(),
            Some(OPEN_DIALOG),
            2,
        )]
    );
}

// ---------------------------------------------------------------------------
// A keystroke's control is settled when the key is pressed
// ---------------------------------------------------------------------------
//
// The Input_Thread reads which control holds the keyboard focus when a key is
// pressed and stamps the key with it. A control that can hold the focus only
// itself is described once; its later keys and its value changes need no
// focused-element query, so they are recorded on it however late a worker
// gets to them.

/// The dialog's file-name field as a control of its own.
const FIELD: i64 = 77;
/// Another field of the dialog.
const OTHER_FIELD: i64 = 88;

/// The dialog with its file-name field focused, holding `text`.
fn field_controls(text: &str) -> Controls {
    Controls {
        focused: FIELD,
        own: HashMap::from([(
            FIELD,
            scene_element("Edit", "Dialog > Edit:File name", Some(text)),
        )]),
        ..Default::default()
    }
}

/// What a focused-element query would answer: never the file-name field, so
/// a `type` or key on the field shows the query was not what named it.
fn save_button_focused() -> FocusScene {
    FocusScene {
        epoch: 1,
        foreground: DIALOG,
        element: scene_element("Button", "Dialog > Button:Save", None),
    }
}

/// A key of the dialog pressed while the file-name field held the focus.
fn in_field(raw: RawEvent) -> RawEvent {
    let mut raw = in_dialog(raw);
    raw.callback_params[1] = FIELD;
    raw
}

/// A value change a control reported about itself.
fn control_value_change(seq: u64, timestamp: u64, control: i64) -> RawEvent {
    let mut raw = value_change(seq, timestamp, control);
    raw.callback_params = [-4, 0, 0, 0]; // OBJID_CLIENT, CHILDID_SELF
    raw.focus_epoch = 1;
    raw
}

/// From the hands-on run of 2026-11-19: a file name typed into a Save As
/// dialog whose descriptions took a second each. The first key was described
/// in time; the keys behind it and Enter were reached after Enter had closed
/// the dialog, and were recorded on no element, the text masked. They carry
/// the field's handle, and the field was described for the first key.
#[test]
fn keys_reached_after_their_dialog_closed_are_recorded_on_the_control_they_were_pressed_in() {
    let (backend, scene, queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("c"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'c'))));
    thread::sleep(Duration::from_millis(150));
    // Enter was pressed and the dialog is gone.
    *scene.lock().unwrap() = FocusScene {
        epoch: 2 + FOCUS_EPOCH_PERSON_STEP,
        foreground: OTHER_WINDOW,
        element: scene_element("Edit", "Document > Edit:Text Editor", Some("text")),
    };
    {
        let mut controls = controls.lock().unwrap();
        controls.focused = 0;
        controls.own.clear();
    }
    harness.send_event(in_field(packet_key(2, t + 1, u16::from(b'o'))));
    harness.send_event(in_field(packet_key(3, t + 2, u16::from(b'p'))));
    harness.send_event(in_field(layout_key(4, t + 3, 0x0D))); // Enter

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key c on Dialog > Edit:File name",
            "key o on Dialog > Edit:File name",
            "key p on Dialog > Edit:File name",
            "key Enter on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
    assert_eq!(controls.lock().unwrap().descriptions, 1);
    assert_eq!(queries.load(Ordering::SeqCst), 0);
}

/// From the hands-on run of 2026-11-19: a program reported a focus change
/// while a file name was typed (the field's suggestion list), Enter closed
/// the dialog, and Enter was reached after that. Its control could not be
/// looked at again, and Enter was recorded on no element. Enter enters no
/// text, so what the control had become cannot put a character on record: it
/// stays on the control it was pressed in.
#[test]
fn a_key_that_enters_no_text_keeps_its_control_when_the_control_closed_before_the_second_look() {
    let (backend, scene, queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("c"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'c'))));
    thread::sleep(Duration::from_millis(150));
    close_the_dialog(&scene, &controls);
    let mut enter = in_field(layout_key(2, t + 1, 0x0D));
    enter.focus_epoch = 2;
    enter.callback_params[2] = 1;
    harness.send_event(enter);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key c on Dialog > Edit:File name",
            "key Enter on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
    assert_eq!(queries.load(Ordering::SeqCst), 0);
}

/// The same for a key that enters text: nothing shows the control had not
/// become a password field before it closed, so the key is held to the
/// password rule and names no element.
#[test]
fn a_text_key_whose_control_closed_before_the_second_look_is_masked_on_no_element() {
    let (backend, scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("c"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'c'))));
    thread::sleep(Duration::from_millis(150));
    close_the_dialog(&scene, &controls);
    let mut key = in_field(packet_key(2, t + 1, u16::from(b'o')));
    key.focus_epoch = 2;
    key.callback_params[2] = 1;
    harness.send_event(key);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["key c on Dialog > Edit:File name", "type •••••••• on "],
        "got {events:?}"
    );
}

/// From the hands-on run of 2026-11-19: the file-name field's suggestion list
/// reported a focus change while the name was typed at a person's speed. The
/// next character waited for a second look at the field, the dialog was busy,
/// Enter closed it, and the character was masked on no element. A focus
/// change that names no part of the control says nothing about the control:
/// it is not looked at again, and the key is the control's with no call.
#[test]
fn a_focus_change_that_names_no_part_of_the_control_asks_for_no_second_look() {
    let (backend, scene, queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("c"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'c'))));
    thread::sleep(Duration::from_millis(150));
    close_the_dialog(&scene, &controls);
    let mut key = in_field(packet_key(2, t + 1, u16::from(b'o')));
    key.focus_epoch = 2;
    harness.send_event(key);
    let mut enter = in_field(layout_key(3, t + 2, 0x0D));
    enter.focus_epoch = 2;
    harness.send_event(enter);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key c on Dialog > Edit:File name",
            "key o on Dialog > Edit:File name",
            "key Enter on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
    assert_eq!(controls.lock().unwrap().nature_looks, 0);
    assert_eq!(queries.load(Ordering::SeqCst), 0);
}

// Known defect: #766 — a character typed in a field not known yet and
// described only after the person pressed a shortcut in the same field is
// written as the masked `type` on no element. Seen on a busy machine as
// #1111 and #1144.
// https://github.com/Arsarneq/docent/issues/766
//
// The outcome is the one DCP-16 and DCP-11 give today. No keystroke was
// recorded in the field before, so its control is not known, and the
// shortcut counts as the person moving the focus: the row of DCP-16's first
// table for a control not known does not apply, and the last row of its
// second table gives no element; DCP-11 then writes a key that enters text
// as the masked `type`. A field already known keeps the key, however late.
//
// The character was pressed in the file-name field, which is still focused
// and is no password field. The shortcut behind it can have moved the focus
// or changed what the field is, and the field read at the press can be one
// the focus was leaving, so nothing read afterwards shows where the
// character went. Until something does, this is what the file holds: no
// element and no character, never the character on an element it may not
// have gone to.
#[test]
fn a_text_key_described_after_a_later_shortcut_in_its_field_is_masked_on_no_element() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        FocusScene {
            // The shortcut pressed behind the character, counted.
            epoch: (1 << 32) | 1,
            foreground: DIALOG,
            element: scene_element("Edit", FIELD_ID, Some("")),
        },
        field_controls(""),
    );
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_field(packet_key(1, now_ms(), u16::from(b's'))));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type •••••••• on "],
        "got {events:?}"
    );
}

/// The Input_Thread's note of the focus changes that named a part of a
/// window: each has a number of its own, and a window that never had one
/// answers 0. A window pushed out of the note must not answer what a worker
/// may have kept from before its latest change (0 from a first look before
/// any change, or an older number): it answers the number of the latest
/// change pushed out, which is its own latest or a later one.
#[test]
fn the_part_focus_note_never_answers_a_number_from_before_a_windows_latest_change() {
    let mut note = PartFocusNote::default();
    assert_eq!(note.of(77), 0);
    let before_any_change = note.of(77);

    note.add(77);
    let first = note.of(77);
    assert_ne!(first, 0);
    assert_eq!(note.of(88), 0);

    note.add(88);
    note.add(77);
    let latest = note.of(77);
    assert!(latest > note.of(88));
    assert!(note.of(88) > first);

    for window in 100..100 + PartFocusNote::WINDOWS as i64 {
        note.add(window);
    }
    // 77 and 88 are pushed out. Neither answers a number it had before its
    // latest change, and 77 does not answer the 0 of before any change.
    assert!(note.of(77) >= latest);
    assert_ne!(note.of(77), before_any_change);
    assert_ne!(note.of(77), first);
    assert_ne!(note.of(88), 0);
    // A window still in the note answers its own number.
    let last = 100 + PartFocusNote::WINDOWS as i64 - 1;
    assert!(note.of(last) > note.of(77));
}

/// A focus change names a window as a whole by the window's own object or
/// its client area with no child; anything else names a part of it.
#[test]
fn a_focus_change_names_a_part_unless_it_names_the_window_or_its_client_area() {
    assert!(!focus_names_a_part(0, 0)); // OBJID_WINDOW, CHILDID_SELF
    assert!(!focus_names_a_part(-4, 0)); // OBJID_CLIENT, CHILDID_SELF
    assert!(focus_names_a_part(-4, 3));
    assert!(focus_names_a_part(-4, -1207));
    assert!(focus_names_a_part(-25, 0));
    assert!(focus_names_a_part(12, 0));
}

/// Enter was pressed and the dialog is gone: another window is in front and
/// the dialog's controls no longer exist.
fn close_the_dialog(scene: &Arc<Mutex<FocusScene>>, controls: &Arc<Mutex<Controls>>) {
    *scene.lock().unwrap() = FocusScene {
        epoch: 2 + FOCUS_EPOCH_PERSON_STEP,
        foreground: OTHER_WINDOW,
        element: scene_element("Edit", "Document > Edit:Text Editor", Some("text")),
    };
    let mut controls = controls.lock().unwrap();
    controls.focused = 0;
    controls.own.clear();
}

/// A value change a control reports about itself is that control's `type`,
/// read from the control: no focused-element query, whatever has the focus by
/// then. Repeated keys are in the value exactly as typed.
#[test]
fn a_value_change_of_the_keys_control_is_its_type_whatever_has_focus_by_then() {
    let text = format!("k{}p", "e".repeat(24));
    let (backend, scene, queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(&text));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    for (i, unit) in text.encode_utf16().enumerate() {
        harness.send_event(in_field(packet_key(i as u64 + 1, t + i as u64, unit)));
    }
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().epoch = 2;
    controls.lock().unwrap().focused = OTHER_FIELD;
    harness.send_event(control_value_change(27, t + 30, FIELD));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![format!("type {text} on Dialog > Edit:File name")],
        "got {events:?}"
    );
    assert_eq!(queries.load(Ordering::SeqCst), 0);
    let controls = controls.lock().unwrap();
    assert_eq!((controls.descriptions, controls.value_reads), (1, 1));
}

/// Regression for docent#1113, measured on a hosted Windows machine with the
/// composing program held: the person composed in one program, clicked into
/// another and typed there, and the first program committed after that. The
/// commit reached the worker flagged as its field's, but the latest key was
/// the other program's, so the worker looked for the field at the focus and
/// wrote no `type`. The commit names its own control: it is that control's
/// `type`, read from it, whatever was typed elsewhere since (DCP-9, text an
/// input method commits).
#[test]
fn regression_1113_a_commit_behind_keys_typed_in_another_program_is_its_own_fields_type() {
    assert_eq!(
        commit_behind_keys_typed_elsewhere(true),
        vec![
            "key n on Dialog > Edit:File name",
            "key i on Dialog > Edit:File name",
            "type \u{306b} on Dialog > Edit:File name",
            "type se on Document > Edit:Text Editor",
        ],
        "the commit is the composing field's type, and what was typed in the \
         other program stays that program's"
    );
}

/// The same course where the other program reports no value change for its
/// second key: the commit is no text of that key, which stays buffered and is
/// written as a `key` (DCP-9, DCP-13).
#[test]
fn a_commit_leaves_the_keys_waiting_in_another_program_to_that_program() {
    assert_eq!(
        commit_behind_keys_typed_elsewhere(false),
        vec![
            "key n on Dialog > Edit:File name",
            "key i on Dialog > Edit:File name",
            "type s on Document > Edit:Text Editor",
            "key e on Document > Edit:Text Editor",
            "type \u{306b} on Dialog > Edit:File name",
        ]
    );
}

/// Composes in the dialog's field, types `s` and `e` in another program, and
/// has the first program commit while `e` waits for its value change, which
/// comes afterwards only where `second_reported`. Answers the keys and types
/// written, in the order of the recording.
fn commit_behind_keys_typed_elsewhere(second_reported: bool) -> Vec<String> {
    let mut arranged = field_controls("\u{306b}");
    // The other program's field is a window of its own, in no dialog.
    const ELSEWHERE: i64 = 4242;
    arranged.own.insert(
        ELSEWHERE,
        scene_element("Edit", "Document > Edit:Text Editor", Some("s")),
    );
    let (backend, scene, queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), arranged);
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(layout_key(1, t, 0x4E))); // n
    harness.send_event(in_field(layout_key(2, t + 1, 0x49))); // i
    thread::sleep(Duration::from_millis(150));
    // The person is in the other program now, and types there.
    *scene.lock().unwrap() = FocusScene {
        epoch: 2 + FOCUS_EPOCH_PERSON_STEP,
        foreground: ELSEWHERE,
        element: scene_element("Edit", "Document > Edit:Text Editor", Some("s")),
    };
    controls.lock().unwrap().focused = ELSEWHERE;
    let mut other_key = layout_key(3, t + 2, 0x53); // s
    other_key.window_handle = ELSEWHERE;
    other_key.focus_epoch = 2 + FOCUS_EPOCH_PERSON_STEP;
    other_key.callback_params[1] = ELSEWHERE;
    harness.send_event(other_key);
    let mut other_change = control_value_change(4, t + 3, ELSEWHERE);
    other_change.focus_epoch = 2 + FOCUS_EPOCH_PERSON_STEP;
    harness.send_event(other_change);
    thread::sleep(Duration::from_millis(150));
    // A second key there, whose value change the other program has not
    // reported when the first program commits.
    let mut second_key = layout_key(5, t + 4, 0x45); // e
    second_key.window_handle = ELSEWHERE;
    second_key.focus_epoch = 2 + FOCUS_EPOCH_PERSON_STEP;
    second_key.callback_params[1] = ELSEWHERE;
    harness.send_event(second_key);
    thread::sleep(Duration::from_millis(40));
    let mut commit = control_value_change(6, t + 5, FIELD);
    commit.callback_params[2] = VALUE_CHANGE_COMMITS_COMPOSITION;
    harness.send_event(commit);
    thread::sleep(Duration::from_millis(40));
    if second_reported {
        controls.lock().unwrap().own.insert(
            ELSEWHERE,
            scene_element("Edit", "Document > Edit:Text Editor", Some("se")),
        );
        let mut second_change = control_value_change(7, t + 6, ELSEWHERE);
        second_change.focus_epoch = 2 + FOCUS_EPOCH_PERSON_STEP;
        harness.send_event(second_change);
    }

    thread::sleep(Duration::from_millis(1500));
    let mut events = harness.shutdown();
    assert_eq!(
        queries.load(Ordering::SeqCst),
        0,
        "no focused-element query"
    );
    // In the order of the recording: the commit is written at once, the
    // other program's `type` when its typing ends.
    events.sort_by_key(|e| e.sequence_id);
    typed_actions_of(&events)
}

/// Only the value change of the control the keys went to is their `type`. One
/// from another control of the window, or from a part of the control that is
/// not the control itself (its scroll bar), says nothing about them: it is
/// passed over, and the keys wait for their own.
#[test]
fn a_value_change_from_elsewhere_in_the_window_is_passed_over() {
    let mut arranged = field_controls("hi");
    arranged.own.insert(
        OTHER_FIELD,
        scene_element("Edit", "Dialog > Edit:Other", Some("zz")),
    );
    let (backend, _scene, _, _) =
        MovingFocusBackend::with_controls(save_button_focused(), arranged);
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'h'))));
    harness.send_event(in_field(packet_key(2, t + 1, u16::from(b'i'))));
    harness.send_event(control_value_change(3, t + 2, OTHER_FIELD));
    let mut scroll_bar = control_value_change(4, t + 3, FIELD);
    scroll_bar.callback_params = [-5, 0, 0, 0]; // OBJID_VSCROLL
    harness.send_event(scroll_bar);
    harness.send_event(control_value_change(5, t + 4, FIELD));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["type hi on Dialog > Edit:File name"],
        "got {events:?}"
    );
}

/// The handle is read on the hook, possibly before the program acted on what
/// the person did just before (Tab, then a character at once). So the first
/// key after the person did something that can move the focus is taken on its
/// handle only once the present confirms it. Reached after the person moved
/// the focus again, nothing confirms it: the key names no element, masked.
#[test]
fn a_first_key_after_a_focus_move_reached_too_late_is_not_taken_on_its_handle() {
    let (backend, scene, _, _) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("a"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().epoch = 1 + 2 * FOCUS_EPOCH_PERSON_STEP;
    let mut late = in_field(packet_key(2, t + 1, u16::from(b'x')));
    late.focus_epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
    harness.send_event(late);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec!["key a on Dialog > Edit:File name", "type •••••••• on "],
        "got {events:?}"
    );
}

/// The same first key reached in time, with the focus in another control by
/// then (the program had acted on the Tab after the hook read the handle): it
/// is described from the focused element, as a key without a handle is.
#[test]
fn a_first_key_after_a_focus_move_whose_handle_the_present_contradicts_is_described_by_focus() {
    let (backend, scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("a"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    *scene.lock().unwrap() = FocusScene {
        epoch: 1 + FOCUS_EPOCH_PERSON_STEP,
        foreground: DIALOG,
        element: scene_element("Edit", "Dialog > Edit:Other", Some("")),
    };
    controls.lock().unwrap().focused = OTHER_FIELD;
    let mut key = in_field(packet_key(2, t + 1, u16::from(b'x')));
    key.focus_epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
    harness.send_event(key);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key a on Dialog > Edit:File name",
            "key x on Dialog > Edit:Other"
        ],
        "got {events:?}"
    );
}

/// A program moved the focus without the person doing anything (a field that
/// advances by itself) after the hook read the handle. Reached while nothing
/// was counted since the key, the present contradicts the handle and the key
/// is described from the focused element.
#[test]
fn a_later_key_whose_handle_the_present_contradicts_is_described_by_focus() {
    let (backend, scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("a"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().element = scene_element("Edit", "Dialog > Edit:Other", Some(""));
    controls.lock().unwrap().focused = OTHER_FIELD;
    harness.send_event(in_field(packet_key(2, t + 1, u16::from(b'b'))));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key a on Dialog > Edit:File name",
            "key b on Dialog > Edit:Other"
        ],
        "got {events:?}"
    );
}

/// A window that holds other focusable elements (a browser's page, a canvas
/// of controls) does not say which of them a key went to: its keys are
/// described from the focused element, and the window is looked at once.
#[test]
fn a_window_that_holds_other_focusable_elements_is_described_by_focus() {
    let (backend, _scene, queries, controls) = MovingFocusBackend::with_controls(
        file_name_field("ab"),
        Controls {
            focused: FIELD,
            shared: vec![FIELD],
            ..Default::default()
        },
    );
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'a'))));
    harness.send_event(in_field(packet_key(2, t + 1, u16::from(b'b'))));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key a on Dialog > Edit:File name",
            "key b on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
    assert_eq!(controls.lock().unwrap().descriptions, 1);
    assert!(queries.load(Ordering::SeqCst) >= 1);
}

/// A password control: its keys are the masked `type`, and its value is never
/// read.
#[test]
fn keys_of_a_password_control_are_its_masked_type_and_its_value_is_not_read() {
    let mut arranged = field_controls("");
    let field = arranged.own.get_mut(&FIELD).unwrap();
    field.element_type = Some("password".to_string());
    field.text = None;
    let (backend, _scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), arranged);
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'p'))));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(in_field(packet_key(3, t + 2, u16::from(b'w'))));
    harness.send_event(control_value_change(4, t + 3, FIELD));
    harness.send_event(in_field(layout_key(5, t + 4, 0x0D))); // Enter

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "type •••••••• on Dialog > Edit:File name",
            "key Enter on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
    assert_eq!(controls.lock().unwrap().value_reads, 0);
}

/// A control's description names its window (the title is in the selector).
/// Under the same title the description is kept across what the person does;
/// once the title has changed, the control is described again.
#[test]
fn a_control_is_described_again_only_when_its_windows_title_changed() {
    for (retitled, expected_second, expected_descriptions) in [
        (false, "key b on Dialog > Edit:File name", 1),
        (true, "key b on Saved > Edit:File name", 2),
    ] {
        let (backend, scene, _, controls) =
            MovingFocusBackend::with_controls(save_button_focused(), field_controls("a"));
        let harness = WorkerTestHarness::new(backend);

        let t = now_ms();
        harness.send_event(in_field(packet_key(1, t, u16::from(b'a'))));
        thread::sleep(Duration::from_millis(150));
        scene.lock().unwrap().epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
        if retitled {
            let mut controls = controls.lock().unwrap();
            controls.title = "Saved".to_string();
            controls.own.get_mut(&FIELD).unwrap().selector = "Saved > Edit:File name".to_string();
        }
        let mut key = in_field(packet_key(2, t + 1, u16::from(b'b')));
        key.focus_epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
        harness.send_event(key);

        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key a on Dialog > Edit:File name", expected_second],
            "retitled {retitled}: got {events:?}"
        );
        assert_eq!(
            controls.lock().unwrap().descriptions,
            expected_descriptions,
            "retitled {retitled}"
        );
    }
}

/// The control is gone when its value change is reached: there is no value to
/// read, so there is no `type`, and the keys stay keys on their control.
#[test]
fn a_value_change_of_a_control_that_is_gone_keeps_its_keys() {
    let (backend, _scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("hi"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'h'))));
    harness.send_event(in_field(packet_key(2, t + 1, u16::from(b'i'))));
    thread::sleep(Duration::from_millis(150));
    controls.lock().unwrap().own.clear();
    harness.send_event(control_value_change(3, t + 2, FIELD));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key h on Dialog > Edit:File name",
            "key i on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
}

/// A field that shows its text until the person unticks "show password": the
/// same control, the same window title, now a password field. What a control
/// is gets looked at again at the first key after anything the person did, so
/// the keys typed after the click are the masked `type`.
#[test]
fn a_control_that_became_a_password_field_is_masked_from_the_next_key_on() {
    let (backend, scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("a"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
    {
        let mut controls = controls.lock().unwrap();
        let field = controls.own.get_mut(&FIELD).unwrap();
        field.element_type = Some("password".to_string());
        field.text = None;
    }
    for (i, unit) in b"se".iter().copied().enumerate() {
        let mut key = in_field(packet_key(2 + i as u64, t + 1 + i as u64, u16::from(unit)));
        key.focus_epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
        harness.send_event(key);
    }
    let mut change = control_value_change(4, t + 3, FIELD);
    change.focus_epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
    harness.send_event(change);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key a on Dialog > Edit:File name",
            "type •••••••• on Dialog > Edit:File name"
        ],
        "got {events:?}"
    );
    assert_eq!(controls.lock().unwrap().value_reads, 0);
}

/// A window that held nothing focusable when it was first looked at (a page
/// not loaded yet) and holds focusable elements now: its keys are described
/// from the focused element from the next key after anything the person did.
#[test]
fn a_control_that_came_to_hold_focusable_elements_is_described_by_focus() {
    let (backend, scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("a"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    *scene.lock().unwrap() = FocusScene {
        epoch: 1 + FOCUS_EPOCH_PERSON_STEP,
        foreground: DIALOG,
        element: scene_element("Edit", "Dialog > Page > Edit:Search", Some("")),
    };
    {
        let mut controls = controls.lock().unwrap();
        controls.own.clear();
        controls.shared.push(FIELD);
    }
    let mut key = in_field(packet_key(2, t + 1, u16::from(b'b')));
    key.focus_epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
    harness.send_event(key);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key a on Dialog > Edit:File name",
            "key b on Dialog > Page > Edit:Search"
        ],
        "got {events:?}"
    );
}

/// A `type` is pending for one field when the person types into another
/// whose value change is not the control's own (and so is passed over). The
/// pending `type` is the first field's: it is written when the key for the
/// other field arrives, and does not take that key with it later.
#[test]
fn a_key_on_another_element_is_not_superseded_by_the_pending_type() {
    let mut arranged = field_controls("hi");
    arranged.own.insert(
        OTHER_FIELD,
        scene_element("Edit", "Dialog > Edit:Other", Some("z")),
    );
    let (backend, scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), arranged);
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'h'))));
    harness.send_event(in_field(packet_key(2, t + 1, u16::from(b'i'))));
    harness.send_event(control_value_change(3, t + 2, FIELD));
    thread::sleep(Duration::from_millis(150));
    scene.lock().unwrap().epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
    controls.lock().unwrap().focused = OTHER_FIELD;
    let mut key = in_dialog(packet_key(4, t + 3, u16::from(b'z')));
    key.callback_params[1] = OTHER_FIELD;
    key.focus_epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
    harness.send_event(key);
    let mut part = control_value_change(5, t + 4, OTHER_FIELD);
    part.callback_params = [-25, 0, 0, 0]; // not the control's own object
    harness.send_event(part);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "type hi on Dialog > Edit:File name",
            "key z on Dialog > Edit:Other"
        ],
        "got {events:?}"
    );
}

/// A program can change what a control is with the person doing nothing: a
/// page finishes loading and puts the focus into its password input. That
/// focus change names a part of the control and the next key carries its
/// number, so the control is looked at again at that key, and a control that now holds a focused password field is
/// described from the focused element: its characters are the masked `type`.
#[test]
fn a_control_is_looked_at_again_after_a_focus_change_the_program_made() {
    let (backend, scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("a"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'a'))));
    thread::sleep(Duration::from_millis(150));
    let mut password = scene_element("Edit", "Dialog > Page > Edit:Password", None);
    password.element_type = Some("password".to_string());
    *scene.lock().unwrap() = FocusScene {
        epoch: 2,
        foreground: DIALOG,
        element: password,
    };
    {
        let mut controls = controls.lock().unwrap();
        controls.own.clear();
        controls.shared.push(FIELD);
    }
    let mut key = in_field(packet_key(2, t + 1, u16::from(b's')));
    key.focus_epoch = 2;
    key.callback_params[2] = 1; // a focus change named a part of the control
    harness.send_event(key);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();

    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key a on Dialog > Edit:File name",
            "type •••••••• on Dialog > Page > Edit:Password"
        ],
        "got {events:?}"
    );
}

// ---------------------------------------------------------------------------
// Context introduction
// ---------------------------------------------------------------------------

const NOTEPAD: i64 = 4321;

/// A raw event of `event_type` in `window`, pressing `key_code` with
/// `modifiers` where it is a key.
fn event_in(
    event_type: RawEventType,
    window: i64,
    key_code: u32,
    modifiers: (bool, bool, bool, bool),
) -> RawEvent {
    let mut raw = make_raw_event(event_type, window);
    raw.key_code = key_code;
    raw.modifiers = modifiers;
    raw
}

fn key_in(window: i64, key_code: u32) -> RawEvent {
    event_in(
        RawEventType::Keyboard,
        window,
        key_code,
        (false, false, false, false),
    )
}

const NO_MODIFIERS: (bool, bool, bool, bool) = (false, false, false, false);
const VK_LCONTROL: u32 = 0xA2;
const VK_LSHIFT: u32 = 0xA0;

/// Regression for docent#708: Notepad's Save As dialog, opened with
/// Ctrl+Shift+S, came in front later than its activation correlates with the
/// keys, so no `context_switch` was written for it, and the dialog's first
/// `key` was its context's first action. A key in a window whose context the
/// session has not introduced has a `context_switch` into that window
/// dispatched before it; once introduced, the window takes no further one.
/// https://github.com/Arsarneq/docent/issues/708
#[test]
fn regression_708_a_key_in_a_dialog_whose_activation_was_not_recorded_is_introduced_by_a_switch() {
    let mut contexts = ContextIntroductions::default();
    // Typing in Notepad, the session's first context.
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x42), NOTEPAD, NOTEPAD));
    // Ctrl+Shift+S in Notepad.
    assert!(!contexts.switch_before(&key_in(NOTEPAD, VK_LCONTROL), NOTEPAD, NOTEPAD));
    assert!(!contexts.switch_before(&key_in(NOTEPAD, VK_LSHIFT), NOTEPAD, NOTEPAD));
    let save_as = event_in(
        RawEventType::Keyboard,
        NOTEPAD,
        0x53,
        (true, true, false, false),
    );
    assert!(!contexts.switch_before(&save_as, NOTEPAD, NOTEPAD));
    // The dialog's activation correlated with nothing: no foreground event
    // was dispatched. Its first key is introduced by a switch.
    assert!(contexts.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
    // Its next keys, its value change and its Enter take none.
    assert!(!contexts.switch_before(&key_in(DIALOG, 0x47), DIALOG, DIALOG));
    let value_change = event_in(RawEventType::ValueChange, DIALOG, 0, NO_MODIFIERS);
    assert!(!contexts.switch_before(&value_change, DIALOG, DIALOG));
    assert!(!contexts.switch_before(&key_in(DIALOG, 0x0D), DIALOG, DIALOG));
    // Back in Notepad, introduced already: no switch.
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x43), NOTEPAD, NOTEPAD));
}

/// A value change dispatched only to mark the field that has the focus (no
/// key in its window in the second before it, DCP-7) writes no action, so it
/// introduces no window: the window's first action takes the switch
/// (docent#998, https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_value_change_that_only_marks_introduces_no_window() {
    let mut contexts = ContextIntroductions::default();
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    let mut marks = event_in(RawEventType::ValueChange, DIALOG, 0, NO_MODIFIERS);
    marks.callback_params[2] = VALUE_CHANGE_WITH_NO_KEY;
    assert!(!contexts.switch_before(&marks, DIALOG, DIALOG));
    assert!(contexts.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
}

/// A window that the session introduced by a dispatched `context_switch` or
/// `context_open` takes no further switch before its actions; a click is an
/// action like a key.
#[test]
fn a_window_introduced_by_a_switch_or_an_open_takes_no_further_switch() {
    let mut contexts = ContextIntroductions::default();
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    let switch = event_in(RawEventType::Foreground, DIALOG, 0, NO_MODIFIERS);
    assert!(!contexts.switch_before(&switch, DIALOG, DIALOG));
    assert!(!contexts.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
    let open = event_in(RawEventType::WindowCreate, OTHER_WINDOW, 0, NO_MODIFIERS);
    assert!(!contexts.switch_before(&open, OTHER_WINDOW, OTHER_WINDOW));
    let click = event_in(RawEventType::Click, OTHER_WINDOW, 0, NO_MODIFIERS);
    assert!(!contexts.switch_before(&click, OTHER_WINDOW, OTHER_WINDOW));
    // A click is the first action of a window nothing introduced.
    let click = event_in(RawEventType::Click, 777, 0, NO_MODIFIERS);
    assert!(contexts.switch_before(&click, 777, 777));
    // A close introduces nothing and asks for no switch.
    let close = event_in(RawEventType::WindowDestroy, 778, 0, NO_MODIFIERS);
    assert!(!contexts.switch_before(&close, 778, 778));
    assert!(contexts.switch_before(&key_in(778, 0x41), 778, 778));
}

/// A Shift, Ctrl or Alt press that is not written is dropped by the worker (DCP-13), so it
/// neither introduces a window nor is the session's first context: the next
/// key is.
#[test]
fn a_lone_modifier_press_introduces_no_window() {
    let mut contexts = ContextIntroductions::default();
    assert!(!contexts.switch_before(&key_in(DIALOG, VK_LSHIFT), DIALOG, DIALOG));
    // Notepad's key is the session's first action.
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    assert!(!contexts.switch_before(&key_in(DIALOG, VK_LSHIFT), DIALOG, DIALOG));
    assert!(contexts.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
    // An event with no window takes none.
    assert!(!contexts.switch_before(&key_in(0, 0x46), 0, 0));
}

/// A window an action lands in without being in front (the window under a
/// wheel) is introduced, but its switch does not stand for the activation of
/// the window in front: a later click or correlated activation into that
/// window is still written.
#[test]
fn a_switch_into_an_inactive_window_does_not_swallow_its_later_activation() {
    const B: i64 = 555;
    let mut contexts = ContextIntroductions::default();
    // Notepad in front and introduced.
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    // A wheel over inactive B: B is introduced by a switch.
    let wheel = event_in(RawEventType::Scroll, B, 0, NO_MODIFIERS);
    assert!(contexts.switch_before(&wheel, B, NOTEPAD));
    // A key in Notepad, still in front: no switch.
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x42), NOTEPAD, NOTEPAD));
    // The person clicks into B (or B's activation correlates): written.
    assert!(contexts.activation_switches(B));
    // And not twice.
    assert!(!contexts.activation_switches(B));
}

/// A switch dispatched before an action in the window in front stands for
/// that window's activation: a late foreground change into it is not
/// written again.
#[test]
fn a_switch_into_the_window_in_front_stands_for_its_late_activation() {
    let mut contexts = ContextIntroductions::default();
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    assert!(contexts.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
    assert!(!contexts.activation_switches(DIALOG));
    // Back to Notepad by a correlated activation: written.
    assert!(contexts.activation_switches(NOTEPAD));
}

/// A window a click opens comes in front right behind its `context_open`:
/// that activation is the open's own (core CP-17, DCP-7) and writes no
/// `context_switch`. On the code before the fix the window's switch was the
/// only record of it, and after the open was written the switch followed it.
#[test]
fn regression_noissue_the_activation_of_a_window_right_behind_its_open_writes_no_switch() {
    const OPENED: i64 = 600;
    let mut contexts = ContextIntroductions::default();
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    let open = event_in(RawEventType::WindowCreate, OPENED, 0, NO_MODIFIERS);
    contexts.note_open(OPENED, 1_000);
    assert!(!contexts.switch_before(&open, OPENED, NOTEPAD));
    // In front 4 ms after the open: the open's own activation.
    assert!(!contexts.foreground_switches(OPENED, 1_004, false));
    // It counts as the window in front: a late second report writes nothing,
    // and a click back into Notepad is a switch.
    assert!(!contexts.activation_switches(OPENED));
    assert!(contexts.press_switches(NOTEPAD, OPENED));
}

/// A window that was opened without coming in front, and that the person
/// brings in front later, takes its `context_switch`: only the activation
/// within the foreground correlation window of the open is the open's own.
#[test]
fn an_activation_late_after_the_open_is_the_persons_and_is_written() {
    const OPENED: i64 = 600;
    let mut contexts = ContextIntroductions::default();
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    contexts.note_open(OPENED, 1_000);
    let open = event_in(RawEventType::WindowCreate, OPENED, 0, NO_MODIFIERS);
    assert!(!contexts.switch_before(&open, OPENED, NOTEPAD));
    assert!(contexts.foreground_switches(OPENED, 1_000 + FOREGROUND_CORRELATION_MS + 1, false));
    // And the activation of another window right behind the open is not the
    // open's.
    let mut contexts = ContextIntroductions::default();
    contexts.note_open(OPENED, 1_000);
    assert!(contexts.foreground_switches(DIALOG, 1_004, false));
}

/// After the window the input went to closed, the system puts another window
/// in front. Into a window the recording introduced that is a cascade (core
/// CP-17) and writes nothing; into one it has not introduced it is that
/// window's establishment and is written.
#[test]
fn regression_noissue_the_activation_behind_a_closed_window_is_written_only_into_a_new_context() {
    const CLOSED: i64 = 700;
    const NEVER_SEEN: i64 = 701;
    let mut contexts = ContextIntroductions::default();
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    assert!(contexts.press_switches(CLOSED, NOTEPAD));
    let switch = event_in(RawEventType::Foreground, CLOSED, 0, NO_MODIFIERS);
    assert!(!contexts.switch_before(&switch, CLOSED, NOTEPAD));
    let click = event_in(RawEventType::Click, CLOSED, 0, NO_MODIFIERS);
    assert!(!contexts.switch_before(&click, CLOSED, CLOSED));
    // The click closed the window; Notepad, introduced, comes in front.
    assert!(!contexts.foreground_switches(NOTEPAD, 2_000, true));
    // Notepad counts as the window in front from then on.
    assert!(!contexts.activation_switches(NOTEPAD));
    assert!(contexts.press_switches(CLOSED, NOTEPAD));
    // A window the recording never introduced, in front behind a close.
    assert!(contexts.foreground_switches(NEVER_SEEN, 3_000, true));
    // With the window the input went to still there, an activation is a
    // switch as before.
    assert!(contexts.foreground_switches(NOTEPAD, 4_000, false));
}

/// Whether the window the input went to is gone when another comes in front
/// ([`LeftBehind::gone`]): it was the window in front, the input went to it,
/// the input was no key the system takes (an Alt+Tab is the person's own
/// switch, DCP-6), and it is no longer shown.
#[test]
fn the_window_left_behind_is_gone_only_where_the_input_went_to_it_and_it_is_no_longer_shown() {
    const B: i64 = 555;
    let closed = LeftBehind {
        was_in_front: B,
        input_root: B,
        input_is_system_key: false,
        still_shown: false,
    };
    assert!(closed.gone(NOTEPAD));
    assert!(!LeftBehind {
        still_shown: true,
        ..closed
    }
    .gone(NOTEPAD));
    assert!(!LeftBehind {
        input_is_system_key: true,
        ..closed
    }
    .gone(NOTEPAD));
    assert!(!LeftBehind {
        input_root: NOTEPAD,
        ..closed
    }
    .gone(NOTEPAD));
    assert!(!LeftBehind {
        was_in_front: 0,
        input_root: 0,
        ..closed
    }
    .gone(NOTEPAD));
    // A second report of the same window's activation leaves nothing behind.
    assert!(!closed.gone(B));
}

// Regression for docent#1088: after Enter in Start search, Windows puts the
// shell's own window in front for a moment before the program it starts
// (explorer.exe, class `ApplicationManager_DesktopShellWindow`: not visible,
// cloaked by the shell, 0 by 0, read on a Windows 10 PC). The person cannot
// see or act in it, so a foreground change into it is no context (DCP-7) and
// it was written as a `context_switch` with no title and no `window_rect`.
#[test]
fn regression_1088_a_window_is_on_screen_only_when_visible_and_with_an_area() {
    let rect = WindowRect {
        x: 48,
        y: 400,
        width: 784,
        height: 640,
    };
    assert!(shown_on_screen(true, Some(&rect)));
    // The shell's window behind Start search, as read on the PC.
    assert!(!shown_on_screen(false, None));
    assert!(!shown_on_screen(false, Some(&rect)));
    assert!(!shown_on_screen(true, None));
}

/// A titled, unowned window of process 42, as read at its open.
fn as_read() -> OpenedWindow {
    OpenedWindow {
        process_id: 42,
        titled: true,
        owned: false,
    }
}

/// The close of a window whose open was written (DCP-7's destroy row) is
/// written from what was read at the open: a destroyed window can be gone
/// before its destroy is looked at, and its close was then lost with the
/// window's process and title.
#[test]
fn regression_noissue_the_close_of_an_opened_window_is_written_though_the_window_is_gone() {
    let opened = as_read();
    // Gone: nothing read at the destroy.
    assert!(opened.close_is_written(at_destroy(None, false, true)));
    // Still there, titled.
    assert!(opened.close_is_written(at_destroy(Some(true), false, true)));
    // Its title emptied by the time it closes, late after the input, or the
    // window in front: no close.
    assert!(!opened.close_is_written(at_destroy(Some(false), false, true)));
    assert!(!opened.close_is_written(at_destroy(None, false, false)));
    assert!(!opened.close_is_written(at_destroy(None, true, true)));
    // Untitled at its open and gone, or owned.
    assert!(!OpenedWindow {
        titled: false,
        ..opened
    }
    .close_is_written(at_destroy(None, false, true)));
    assert!(OpenedWindow {
        titled: false,
        ..opened
    }
    .close_is_written(at_destroy(Some(true), false, true)));
    assert!(!OpenedWindow {
        owned: true,
        ..opened
    }
    .close_is_written(at_destroy(Some(true), false, true)));
}

/// What is read at a destroy, within the scope filters.
fn at_destroy(titled_now: Option<bool>, in_front: bool, correlated: bool) -> AtDestroy {
    AtDestroy {
        titled_now,
        in_front,
        correlated,
        in_scope: true,
    }
}

/// The scope filters can change while a window is open (another target is
/// picked, or Docent's own windows are excluded). The close of a window whose
/// process they no longer keep is not written (DCP-5): the process is the one
/// read at the open, since a destroyed window gives none.
#[test]
fn the_close_of_a_window_the_scope_filters_no_longer_keep_is_not_written() {
    let out_of_scope = AtDestroy {
        in_scope: false,
        ..at_destroy(None, false, true)
    };
    assert!(!as_read().close_is_written(out_of_scope));
}

/// A window a press opens has its open held until the release. Where the
/// window is destroyed before that release, neither its open nor its close is
/// written: an open behind the close would name a window that is gone.
#[test]
fn a_window_destroyed_while_its_open_is_held_writes_no_open_and_no_close() {
    const INPUT: u64 = 10_000;
    let mut opens = WindowOpens::default();
    opens.created(600, INPUT, INPUT + 2);
    assert!(opens.shown(600, INPUT + 25, as_read));
    opens.hold(600);
    assert!(opens.take_held(600));
    assert!(!opens.take_held(600));

    // Released first: the open was written, so the destroy is a close's.
    opens.created(601, INPUT, INPUT + 2);
    assert!(opens.shown(601, INPUT + 25, as_read));
    opens.hold(601);
    opens.release_held();
    assert!(!opens.take_held(601));
    assert_eq!(opens.destroyed(601), Some(as_read()));
}

/// Windows reports a window created before it is shown, so the open of a
/// window created under an input is written at its first showing, where both
/// fall within `WINDOW_LIFECYCLE_CORRELATION_MS` of that input (DCP-7). On
/// the code before the fix the open was asked for at the creation, where no
/// window is visible yet, and was never written.
#[test]
fn regression_noissue_the_open_of_a_window_created_under_an_input_is_written_when_it_is_shown() {
    const INPUT: u64 = 10_000;
    let mut opens = WindowOpens::default();
    opens.created(600, INPUT, INPUT + 2);
    assert!(opens.shown(600, INPUT + 25, as_read));
    // Once: a second showing opens nothing.
    assert!(!opens.shown(600, INPUT + 30, as_read));
    // Its close is the close of an opened window, once.
    assert_eq!(opens.destroyed(600), Some(as_read()));
    assert_eq!(opens.destroyed(600), None);
}

#[test]
fn a_window_not_created_under_an_input_or_shown_late_after_it_is_not_opened() {
    const INPUT: u64 = 10_000;
    let late = WINDOW_LIFECYCLE_CORRELATION_MS + 1;
    let mut opens = WindowOpens::default();
    // Shown, never seen created (it was there before, hidden).
    assert!(!opens.shown(600, INPUT + 5, as_read));
    // Created late after the input.
    opens.created(601, INPUT, INPUT + late);
    assert!(!opens.shown(601, INPUT + late + 1, as_read));
    // Created under the input, shown late after it: not opened, and a later
    // showing under another input does not open it either.
    opens.created(602, INPUT, INPUT + 2);
    assert!(!opens.shown(602, INPUT + late, as_read));
    assert!(!opens.shown(602, INPUT + late + 1, as_read));
    assert_eq!(opens.destroyed(602), None);
    // Created under the input and destroyed before it was shown.
    opens.created(603, INPUT, INPUT + 2);
    assert_eq!(opens.destroyed(603), None);
    assert!(!opens.shown(603, INPUT + 3, as_read));
    // With no input yet (timestamp 0) nothing is created under one.
    opens.created(604, 0, 50);
    assert!(!opens.shown(604, 51, as_read));
}

/// A window created under an input and never shown is forgotten once that
/// input is past, so a handle the system gives out again is not taken for it.
#[test]
fn a_window_created_and_never_shown_is_forgotten_with_its_input() {
    const INPUT: u64 = 10_000;
    let mut opens = WindowOpens::default();
    opens.created(600, INPUT, INPUT + 2);
    assert_eq!(opens.waiting(), 1);
    let next_input = INPUT + 5_000;
    opens.created(601, next_input, next_input + 2);
    assert_eq!(opens.waiting(), 1);
    assert!(!opens.shown(600, next_input + 3, as_read));
    assert!(opens.shown(601, next_input + 4, as_read));
}

/// The session's first context counts only before every switch and open: an
/// action after a switch into one window, in another window, takes a switch.
#[test]
fn an_action_after_a_switch_is_not_the_sessions_first_context() {
    let mut contexts = ContextIntroductions::default();
    let switch = event_in(RawEventType::Foreground, NOTEPAD, 0, NO_MODIFIERS);
    assert!(!contexts.switch_before(&switch, NOTEPAD, NOTEPAD));
    assert!(contexts.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
}

/// A capture started in a recording that holds actions, with no record of
/// the windows it introduced in this run of the app (the app started again,
/// or another recording was open last): its first action is not the
/// recording's first context, so the window it is in takes a switch, as
/// every window does until the session introduces it. On the code before the
/// fix every capture session took its first action as the recording's first
/// context.
#[test]
fn regression_1125_a_capture_in_a_recording_with_actions_switches_first() {
    let mut kept = IntroductionsKept::default();
    let mut contexts = kept.session_for("r1", &[NOTEPAD]);
    assert!(contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    // Introduced from then on.
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x42), NOTEPAD, NOTEPAD));
    // A wheel over an inactive window, which like the issue's drop relies on
    // this record alone: a switch.
    let wheel = event_in(RawEventType::Scroll, DIALOG, 0, NO_MODIFIERS);
    assert!(contexts.switch_before(&wheel, DIALOG, NOTEPAD));
}

/// A capture started in a recording that holds no action yet takes its
/// first action as the recording's first context, as it always has.
#[test]
fn a_capture_in_a_recording_that_holds_no_action_starts_in_its_first_context() {
    let mut contexts = IntroductionsKept::default().session_for("r1", &[]);
    assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    assert!(contexts.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
}

/// The capture the panel starts again in the same recording (after a step
/// commit, Pause and Resume) keeps the windows it introduced in this run of
/// the app that the recording still holds: a switch into one of them would
/// be no establishment (core CP-17) and none is written.
#[test]
fn regression_1125_a_capture_started_again_keeps_the_windows_the_recording_holds() {
    let mut kept = IntroductionsKept::default();
    let mut first = kept.session_for("r1", &[]);
    assert!(!first.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    assert!(first.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
    kept.keep("r1", &first);

    let mut again = kept.session_for("r1", &[NOTEPAD, DIALOG]);
    assert!(!again.switch_before(&key_in(NOTEPAD, 0x42), NOTEPAD, NOTEPAD));
    assert!(!again.switch_before(&key_in(DIALOG, 0x47), DIALOG, DIALOG));
}

/// The windows only the discarded actions held (the step's Clear, a
/// cancelled re-record) are introduced again: the next action in one takes
/// its switch, and the windows the recording still holds take none.
#[test]
fn regression_1125_a_window_only_discarded_actions_held_takes_its_switch_again() {
    let mut kept = IntroductionsKept::default();
    let mut first = kept.session_for("r1", &[]);
    assert!(!first.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    assert!(first.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
    kept.keep("r1", &first);

    let mut again = kept.session_for("r1", &[NOTEPAD]);
    assert!(again.switch_before(&key_in(DIALOG, 0x47), DIALOG, DIALOG));
    assert!(!again.switch_before(&key_in(NOTEPAD, 0x42), NOTEPAD, NOTEPAD));
}

/// A capture in another recording keeps nothing of the last one's windows,
/// whatever handles its actions hold.
#[test]
fn a_capture_in_another_recording_keeps_none_of_the_last_ones_windows() {
    let mut kept = IntroductionsKept::default();
    let mut first = kept.session_for("r1", &[]);
    assert!(!first.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    kept.keep("r1", &first);

    let mut other = kept.session_for("r2", &[NOTEPAD]);
    assert!(other.switch_before(&key_in(NOTEPAD, 0x42), NOTEPAD, NOTEPAD));
}

/// A return to an earlier recording in the same run of the app keeps the
/// windows that recording introduced: another recording's captures in
/// between leave them as they were.
#[test]
fn regression_1125_a_return_to_an_earlier_recording_keeps_its_windows() {
    let mut kept = IntroductionsKept::default();
    let mut first = kept.session_for("r1", &[]);
    assert!(!first.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
    kept.keep("r1", &first);
    let mut other = kept.session_for("r2", &[]);
    assert!(!other.switch_before(&key_in(DIALOG, 0x46), DIALOG, DIALOG));
    kept.keep("r2", &other);

    let mut back = kept.session_for("r1", &[NOTEPAD]);
    assert!(!back.switch_before(&key_in(NOTEPAD, 0x42), NOTEPAD, NOTEPAD));
    assert!(back.switch_before(&key_in(DIALOG, 0x47), DIALOG, DIALOG));
}

/// The process every test event comes from (`make_raw_event`).
const EVENT_PROCESS: u32 = 1;

/// The Input_Thread's dispatch of one event: the switch ahead of it where
/// the window needs one, then the event.
#[test]
fn a_dispatched_event_is_sent_behind_the_switch_into_its_window() {
    let mut contexts = ContextIntroductions::default();
    let mut sent: Vec<(String, i64)> = Vec::new();
    let mut dispatch = |contexts: &mut ContextIntroductions, event: RawEvent, root: i64| {
        dispatch_introducing(
            contexts,
            event,
            root,
            NOTEPAD,
            |action| {
                event_in(
                    RawEventType::Foreground,
                    action.window_handle,
                    0,
                    NO_MODIFIERS,
                )
            },
            |event| {
                sent.push((format!("{:?}", event.event_type), event.window_handle));
            },
        )
    };
    // The session's first key, in Notepad, takes no switch.
    dispatch(&mut contexts, key_in(NOTEPAD, 0x41), NOTEPAD);
    // A key in the dialog takes a switch ahead of it.
    dispatch(&mut contexts, key_in(DIALOG, 0x46), DIALOG);
    // A close takes none.
    const B: i64 = 558;
    dispatch(
        &mut contexts,
        event_in(RawEventType::WindowDestroy, B, 0, NO_MODIFIERS),
        B,
    );
    assert_eq!(
        sent,
        vec![
            ("Keyboard".to_string(), NOTEPAD),
            ("Foreground".to_string(), DIALOG),
            ("Keyboard".to_string(), DIALOG),
            ("WindowDestroy".to_string(), B),
        ]
    );
}

/// What the Input_Thread notes of a context it introduces: `is_introduced`
/// tells whether `ContextIntroductions` has introduced a window, which it does
/// with the window's first switch, open or action, and not with a close.
#[test]
fn a_window_is_introduced_by_its_first_switch_open_or_action() {
    let mut contexts = ContextIntroductions::default();
    assert!(!contexts.is_introduced(NOTEPAD));
    contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD);
    assert!(contexts.is_introduced(NOTEPAD));
    let close = event_in(RawEventType::WindowDestroy, DIALOG, 0, NO_MODIFIERS);
    contexts.switch_before(&close, DIALOG, NOTEPAD);
    assert!(!contexts.is_introduced(DIALOG));
    let open = event_in(RawEventType::WindowCreate, DIALOG, 0, NO_MODIFIERS);
    contexts.switch_before(&open, DIALOG, NOTEPAD);
    assert!(contexts.is_introduced(DIALOG));
}

/// A right or middle press into an inactive window not introduced yet writes
/// one switch into it: the switch dispatched at the press, before the press,
/// and neither the press nor the activation it causes adds another.
#[test]
fn a_right_press_into_an_inactive_window_writes_one_switch() {
    const B: i64 = 556;
    for event_type in [RawEventType::RightClick, RawEventType::Click] {
        let mut contexts = ContextIntroductions::default();
        assert!(!contexts.switch_before(&key_in(NOTEPAD, 0x41), NOTEPAD, NOTEPAD));
        let mut switches = 0;
        if contexts.press_switches(B, NOTEPAD) {
            switches += 1;
            let switch = event_in(RawEventType::Foreground, B, 0, NO_MODIFIERS);
            assert!(!contexts.switch_before(&switch, B, NOTEPAD));
        }
        let press = event_in(event_type, B, 0, NO_MODIFIERS);
        if contexts.switch_before(&press, B, NOTEPAD) {
            switches += 1;
        }
        // The press activates B; its foreground change correlates.
        if contexts.activation_switches(B) {
            switches += 1;
        }
        assert_eq!(switches, 1);
    }
}

/// A key attributed to no window (a key the system takes while Docent's own
/// window is in front, DCP-14) is dispatched with window handle 0: there is no
/// window to introduce, so it takes no switch and introduces nothing, and the
/// next action in an introduced window takes none either.
#[test]
fn a_key_attributed_to_no_window_introduces_no_context() {
    const DOCENT: i64 = 777;
    let mut contexts = ContextIntroductions::default();
    // Notepad in front and introduced.
    let foreground = event_in(
        RawEventType::Foreground,
        NOTEPAD,
        0,
        (false, false, false, false),
    );
    assert!(!contexts.switch_before(&foreground, NOTEPAD, NOTEPAD));
    // The Windows key over Docent's window: no window, no switch.
    let win_key = event_in(
        RawEventType::Keyboard,
        0,
        0x5B,
        (false, false, false, false),
    );
    assert!(!contexts.switch_before(&win_key, 0, DOCENT));
    let e = event_in(RawEventType::Keyboard, 0, 0x45, (false, false, false, true));
    assert!(!contexts.switch_before(&e, 0, DOCENT));
    // Notepad, introduced before, needs no switch afterwards.
    let key = event_in(
        RawEventType::Keyboard,
        NOTEPAD,
        0x41,
        (false, false, false, false),
    );
    assert!(!contexts.switch_before(&key, NOTEPAD, NOTEPAD));
}

/// A press in the window in front switches nothing.
#[test]
fn a_press_in_the_window_in_front_switches_nothing() {
    let mut contexts = ContextIntroductions::default();
    assert!(!contexts.press_switches(NOTEPAD, NOTEPAD));
}

// ---------------------------------------------------------------------------
// Keys that enter a character, and repeated presses of a held key (docent#696)
// ---------------------------------------------------------------------------

/// Regression: a space typed through the keyboard layout inside a typing burst
/// was written as a `key` between two `type` actions, the first cut off at the
/// space. The space bar enters a character like any letter, so the field's
/// one `type` carries it.
#[test]
fn regression_696_a_space_typed_into_an_edit_field_stays_in_the_one_type() {
    let events = burst_through_busy_pool("hi you there", 3);
    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
    assert_eq!(type_values_of(&events), vec!["hi you there".to_string()]);
}

/// A space pressed where no value change follows (a button, a checkbox) is
/// the `key` `Space`, in its place among the other keys.
#[test]
fn regression_696_a_space_with_no_value_change_is_the_key_space() {
    let events = burst_through_busy_pool("a b", 0);
    assert_eq!(key_names_of(&events), vec!["a", "Space", "b"]);
    assert_eq!(type_values_of(&events), Vec::<String>::new());
}

/// A key's modifiers: `(ctrl, shift, alt, meta)`.
type Mods = (bool, bool, bool, bool);
/// No modifier held.
const PLAIN: Mods = (false, false, false, false);
/// AltGr: the keyboard reports it as Ctrl and Alt held together.
const ALT_GR: Mods = (true, false, true, false);

/// A burst of layout keys, each with its modifiers, into an edit field holding `field_text`, with `value_changes` behind it.
fn layout_burst(keys: &[(u32, Mods)], field_text: &str, value_changes: usize) -> Vec<ActionEvent> {
    let gate = closed_gate();
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    let worker_gate = Arc::clone(&gate);
    let field_text = field_text.to_string();
    let mut pool = WorkerPool::new(
        3,
        action_tx,
        move |index, rx, queue_len, sender, pending| {
            let backend = TypingBackend::edit(&worker_gate, &field_text);
            thread::spawn(move || {
                let ep = Arc::new(AtomicU32::new(0));
                worker_loop(index, backend, rx, queue_len, sender, ep, pending, None);
            })
        },
    );
    let t = now_ms();
    let mut seq = 0;
    for (key_code, modifiers) in keys {
        seq += 1;
        let mut raw = layout_key(seq, t, *key_code);
        raw.modifiers = *modifiers;
        pool.dispatch(raw);
    }
    for _ in 0..value_changes {
        seq += 1;
        pool.dispatch(value_change(seq, t + 5, 5678));
    }
    open_gate(&gate);
    thread::sleep(Duration::from_millis(900));
    pool.shutdown();
    action_rx.try_iter().collect()
}

/// The burst a numeric keypad types: `1`, `2`, the decimal key, `5`
/// (VK_NUMPAD1, VK_NUMPAD2, VK_DECIMAL, VK_NUMPAD5).
fn keypad_burst(field_text: &str, value_changes: usize) -> Vec<ActionEvent> {
    let keys = [0x61, 0x62, 0x6E, 0x65].map(|key_code| (key_code, PLAIN));
    layout_burst(&keys, field_text, value_changes)
}

/// Regression: a character typed with AltGr (`@` as AltGr+2 on many layouts)
/// and a layout key the name table has no name for (the extra key of an ISO
/// keyboard, VK_OEM_102) were written as keys that cut the field's `type` in
/// two, as the space was. Every key that enters a character is typing.
#[test]
fn regression_696_altgr_and_unnamed_layout_keys_stay_in_the_one_type() {
    // a, AltGr+2, b, VK_OEM_102.
    let keys = [(0x41, PLAIN), (0x32, ALT_GR), (0x42, PLAIN), (0xE2, PLAIN)];
    let events = layout_burst(&keys, "a@b<", 3);
    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
    assert_eq!(type_values_of(&events), vec!["a@b<".to_string()]);
}

/// With no value change behind them the same keys are keys, in order, each
/// with the modifiers it was pressed with.
#[test]
fn regression_696_altgr_and_unnamed_layout_keys_with_no_value_change_are_keys() {
    let keys = [(0x41, PLAIN), (0x32, ALT_GR), (0xE2, PLAIN)];
    let events = layout_burst(&keys, "", 0);
    assert_eq!(key_names_of(&events), vec!["a", "2", "Unidentified"]);
}

/// A shortcut is no typing: Ctrl+S right behind typed keys is written at
/// once, behind the keys typed before it.
#[test]
fn a_shortcut_behind_typed_keys_is_a_key_in_its_place() {
    let ctrl = (true, false, false, false);
    let events = layout_burst(&[(0x41, PLAIN), (0x53, ctrl), (0x42, PLAIN)], "", 0);
    assert_eq!(key_names_of(&events), vec!["a", "s", "b"]);
}

/// Regression: a numeric-keypad key typed into an edit field was written as a
/// `key` that cut the field's `type` in two, as the space was.
#[test]
fn regression_696_keypad_keys_typed_into_an_edit_field_stay_in_the_one_type() {
    let events = keypad_burst("12.5", 3);
    assert_eq!(
        key_names_of(&events),
        Vec::<String>::new(),
        "got {events:?}"
    );
    assert_eq!(type_values_of(&events), vec!["12.5".to_string()]);
}

#[test]
fn regression_696_keypad_keys_with_no_value_change_are_keys_in_order() {
    let events = keypad_burst("", 0);
    assert_eq!(key_names_of(&events), vec!["1", "2", ".", "5"]);
}

fn key_repeats_of(events: &[ActionEvent]) -> Vec<(String, bool)> {
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, repeat, .. } => Some((key.clone(), *repeat)),
            _ => None,
        })
        .collect()
}

/// A key-down the hook marked as a repeat (the repeat mark in the fourth
/// callback parameter) is a `key` with `repeat` true; the press itself carries
/// false. Every press is written.
#[test]
fn regression_696_a_held_key_writes_every_press_and_marks_the_repeats() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let t = now_ms();
    // Enter pressed and held: the press, then two presses key repeat made.
    for (seq, repeat) in [(1, 0), (2, KEY_REPEAT_PARAM), (3, KEY_REPEAT_PARAM)] {
        let mut raw = layout_key(seq, t, 0x0D);
        raw.callback_params[3] = repeat;
        harness.send_event(raw);
    }
    // A buffered key (a letter with no value change) keeps its mark too.
    for (seq, repeat) in [(4, 0), (5, KEY_REPEAT_PARAM)] {
        let mut raw = layout_key(seq, t, 0x41);
        raw.callback_params[3] = repeat;
        harness.send_event(raw);
    }
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        key_repeats_of(&events),
        vec![
            ("Enter".to_string(), false),
            ("Enter".to_string(), true),
            ("Enter".to_string(), true),
            ("a".to_string(), false),
            ("a".to_string(), true),
        ]
    );
}

fn key_codes_of(events: &[ActionEvent]) -> Vec<(String, Option<&'static str>)> {
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, code, .. } => Some((key.clone(), *code)),
            _ => None,
        })
        .collect()
}

/// A `key` names the physical key that was pressed in `code`, read from the
/// hook's scan code and extended mark: the two Enter keys differ there, and a
/// key is named the same on every layout (docent#717).
#[test]
fn regression_717_a_key_names_the_physical_key_that_was_pressed() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let t = now_ms();
    // (virtual-key code, scan code, extended mark)
    let presses: [(u32, i64, bool); 5] = [
        (0x0D, 0x1C, false), // Enter
        (0x0D, 0x1C, true),  // Enter on the numeric keypad
        (0xBB, 0x0C, false), // the key right of 0 (`+` on a Danish layout)
        (0x25, 0x4B, true),  // the left arrow
        (0x25, 0x4B, false), // 4 on the numeric keypad with NumLock off
    ];
    for (i, (key_code, scan, extended)) in presses.into_iter().enumerate() {
        let mut raw = layout_key(i as u64 + 1, t, key_code);
        raw.callback_params[0] = scan | if extended { KEY_EXTENDED_PARAM } else { 0 };
        harness.send_event(raw);
    }
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    let codes: Vec<Option<&str>> = key_codes_of(&events).into_iter().map(|(_, c)| c).collect();
    // The field is written into the file under that name.
    let numpad_enter = events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Key { .. }))
        .nth(1)
        .expect("the second key");
    assert_eq!(
        serde_json::to_value(numpad_enter).unwrap()["code"],
        "NumpadEnter"
    );
    assert_eq!(
        codes,
        vec![
            Some("Enter"),
            Some("NumpadEnter"),
            Some("Minus"),
            Some("ArrowLeft"),
            Some("Numpad4"),
        ]
    );
}

/// A key attributed to no window (a key the system takes) was pressed on a
/// physical key like any other, and states it.
#[test]
fn regression_717_a_key_attributed_to_no_window_names_its_physical_key() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let mut raw = layout_key(1, now_ms(), 0x5B); // the left Windows key
    raw.window_handle = 0;
    raw.callback_params[0] = 0x5B | KEY_EXTENDED_PARAM;
    harness.send_event(raw);
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    let codes: Vec<Option<&str>> = key_codes_of(&events).into_iter().map(|(_, c)| c).collect();
    assert_eq!(codes, vec![Some("MetaLeft")]);
}

/// An injected character has no physical key (its scan code is the character's
/// code unit), and neither has a key the hook gave no scan code: the `key`
/// carries no `code`, and the field is left out of the file.
#[test]
fn regression_717_a_key_with_no_physical_key_carries_no_code() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let t = now_ms();
    harness.send_event(packet_key(1, t, 0x1C)); // a code unit that is also Enter's scan code
    harness.send_event(layout_key(2, t, 0x0D)); // Enter with scan code 0
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    let keys = key_codes_of(&events);
    assert_eq!(keys.len(), 2, "{keys:?}");
    assert!(keys.iter().all(|(_, code)| code.is_none()), "{keys:?}");
    for event in events
        .iter()
        .filter(|e| matches!(e.payload, ActionPayload::Key { .. }))
    {
        let json = serde_json::to_value(event).unwrap();
        assert!(json.get("code").is_none(), "{json}");
    }
}

// ---------------------------------------------------------------------------
// Typing keys on a control that takes no typed text (docent#696)
// ---------------------------------------------------------------------------

/// The dialog with one of its controls focused.
fn dialog_control(tag: &str, selector: &str) -> FocusScene {
    FocusScene {
        epoch: 1,
        foreground: DIALOG,
        element: scene_element(tag, selector, Some("")),
    }
}

/// A space pressed on a button is the key that presses it. A value change the
/// press causes elsewhere in the window (the field a "Clear" button empties)
/// is no typing into the button: it supersedes no key and is no `type`.
#[test]
fn regression_696_a_space_on_a_button_survives_a_value_change_in_its_window() {
    for (tag, selector) in [
        ("Button", "Dialog > Button:Clear"),
        ("CheckBox", "Dialog > CheckBox:Remember"),
        ("RadioButton", "Dialog > RadioButton:First"),
        ("Hyperlink", "Dialog > Hyperlink:More"),
        ("MenuItem", "Dialog > MenuItem:Open"),
        ("SplitButton", "Dialog > SplitButton:Paste"),
        ("TabItem", "Dialog > TabItem:General"),
    ] {
        let (backend, _scene, _) = MovingFocusBackend::new(dialog_control(tag, selector));
        let harness = WorkerTestHarness::new(backend);

        let t = now_ms();
        harness.send_event(in_dialog(layout_key(1, t, 0x20)));
        harness.send_event(in_dialog(value_change(2, t + 5, DIALOG)));

        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();
        assert_eq!(
            typed_actions_of(&events),
            vec![format!("key Space on {selector}")],
            "got {events:?}"
        );
    }
}

/// A typing key on such a control is written at once: no value change can
/// make it text, so nothing is waited for.
#[test]
fn a_typing_key_on_a_button_is_written_without_waiting() {
    let (backend, _scene, _) =
        MovingFocusBackend::new(dialog_control("Button", "Dialog > Button:Seven"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(layout_key(1, t, 0x67))); // keypad 7
    harness.send_event(in_dialog(layout_key(2, t + 1, 0x20)));

    // Well inside KEY_TEXT_WAIT_MS (500 ms).
    thread::sleep(Duration::from_millis(200));
    let early = harness.drain_actions();
    assert_eq!(
        typed_actions_of(&early),
        vec![
            "key 7 on Dialog > Button:Seven",
            "key Space on Dialog > Button:Seven"
        ],
        "got {early:?}"
    );
    harness.shutdown();
}

/// Enter on a button, and a value change its press causes elsewhere in the
/// window: the key, and no `type` on the button.
#[test]
fn a_value_change_behind_enter_on_a_button_is_no_type_on_the_button() {
    let (backend, _scene, _) =
        MovingFocusBackend::new(dialog_control("Button", "Dialog > Button:Clear"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(layout_key(1, t, 0x0D)));
    harness.send_event(in_dialog(value_change(2, t + 5, DIALOG)));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        vec!["key Enter on Dialog > Button:Clear"],
        "got {events:?}"
    );
}

/// Keys buffered on one element are not superseded by typing into another:
/// a letter pressed on a pane (which may or may not take text), then, focus
/// having moved, a letter typed into a field whose value change follows. The
/// first is a key on the pane, the second the field's `type`.
#[test]
fn regression_696_keys_buffered_on_one_element_survive_typing_into_another() {
    let (backend, scene, _) =
        MovingFocusBackend::new(dialog_control("Pane", "Dialog > Pane:Board"));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(in_dialog(layout_key(1, t, 0x58))); // x, on the pane
    thread::sleep(Duration::from_millis(100));
    *scene.lock().unwrap() = FocusScene {
        epoch: 2,
        foreground: DIALOG,
        element: scene_element("Edit", "Dialog > Edit:Name", Some("a")),
    };
    let mut key = in_dialog(layout_key(2, t + 100, 0x41)); // a, in the field
    key.focus_epoch = 2;
    harness.send_event(key);
    let mut change = in_dialog(value_change(3, t + 105, DIALOG));
    change.focus_epoch = 2;
    harness.send_event(change);

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        vec![
            "key x on Dialog > Pane:Board",
            "type a on Dialog > Edit:Name"
        ],
        "got {events:?}"
    );
}

// ---------------------------------------------------------------------------
// The keys that were down at an action (docent#706), and the modifiers held
// at a pointer action (docent#239)
// ---------------------------------------------------------------------------

use docent_desktop_lib::capture::held_keys::{
    input_method_param, HeldKeys, HeldPress, InputMethodState, KEY_EXTENDED_PARAM, KEY_REPEAT_PARAM,
};
use docent_desktop_lib::capture::HeldKeysAtAction;

/// Keys the hook found down at an event: `(key code, scan code, key-down)`.
fn held_presses(keys: &[(u32, u32, u64)]) -> Vec<HeldPress> {
    keys.iter()
        .map(|&(key_code, scan_code, press)| HeldPress {
            key_code,
            scan_code,
            press,
            key_value: 0,
            layout: 0,
            held: 0,
            input_method_on: false,
        })
        .collect()
}

/// A key that is held, pressed where an input method was read as on, is
/// named `Unidentified` among the held keys, as its own `key` action names it.
#[test]
fn regression_237_a_held_key_pressed_with_an_input_method_on_is_unidentified() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let mut click = make_raw_event(RawEventType::Click, 100);
    click.sequence_id = 3;
    click.timestamp = now_ms();
    click.held = held_presses(&[(0x0D, 0x1C, 1), (0x20, 0x39, 2)]);
    click.held[0].input_method_on = true;
    harness.send_event(click);
    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    let held: Vec<HeldKeysAtAction> = held_statements_of(&events)
        .into_iter()
        .map(|(_, _, held)| held)
        .collect();
    assert_eq!(held, vec![stated(&["Unidentified", "Space"], &[1, 2])]);
}

/// What an action states about held keys: `(names, key-downs)`.
fn stated(names: &[&str], presses: &[u64]) -> HeldKeysAtAction {
    HeldKeysAtAction {
        held_keys: names.iter().map(|n| n.to_string()).collect(),
        held_presses: presses.to_vec(),
    }
}

/// Each action that states held keys, as `(type, modifiers, held)`.
fn held_statements_of(events: &[ActionEvent]) -> Vec<(&'static str, Mods, HeldKeysAtAction)> {
    let mods = |m: &Modifiers| (m.ctrl, m.shift, m.alt, m.meta);
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key {
                modifiers, held, ..
            } => Some(("key", mods(modifiers), held.clone())),
            ActionPayload::Click {
                modifiers, held, ..
            } => Some(("click", mods(modifiers), held.clone())),
            ActionPayload::RightClick {
                modifiers, held, ..
            } => Some(("right_click", mods(modifiers), held.clone())),
            ActionPayload::DragStart {
                modifiers, held, ..
            } => Some(("drag_start", mods(modifiers), held.clone())),
            ActionPayload::Drop {
                modifiers, held, ..
            } => Some(("drop", mods(modifiers), held.clone())),
            _ => None,
        })
        .collect()
}

/// Regression for docent#706: Tab pressed while Space was held down was
/// recorded like any Tab, so the Space that pressed nothing (its release went
/// to another element) read as a press of its button. A key states the keys
/// that were down at it, by the names their own key actions carry, in the
/// order they went down, each with the key-down it is down by.
#[test]
fn regression_706_a_key_states_the_keys_that_were_down_at_it() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let t = now_ms();
    let mut tab = layout_key(4, t, 0x09);
    tab.held = held_presses(&[
        (0x20, 0x39, 1),
        (VK_PACKET, u32::from(b'x'), 2),
        (VK_PACKET, u32::from(b' '), 3),
    ]);
    harness.send_event(tab);
    // A buffered key (a letter with no value change) states them too.
    let mut letter = layout_key(5, t, 0x41);
    letter.held = held_presses(&[(0x0D, 0x1C, 2)]);
    harness.send_event(letter);
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        held_statements_of(&events),
        vec![
            ("key", PLAIN, stated(&["Space", "x", "Space"], &[1, 2, 3])),
            ("key", PLAIN, stated(&["Enter"], &[2])),
        ]
    );
}

/// Regression for docent#706 and docent#239: a click, a right-click and both
/// halves of a drag made with a key or a modifier held down were recorded like
/// plain ones. Each states the modifiers held and the keys that were down.
#[test]
fn regression_706_pointer_actions_state_modifiers_and_held_keys() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let ctrl_shift = (true, true, false, false);
    let pointer_events = [
        RawEventType::Click,
        RawEventType::RightClick,
        RawEventType::DragStart {
            source_coords: (10, 10),
        },
        RawEventType::Drop {
            source_coords: Some((10, 10)),
        },
    ];
    for (i, event_type) in pointer_events.into_iter().enumerate() {
        let mut raw = make_raw_event(event_type, 100);
        raw.sequence_id = i as u64 + 10;
        raw.timestamp = now_ms();
        raw.modifiers = ctrl_shift;
        raw.held = held_presses(&[(0x20, 0x39, 3)]);
        harness.send_event(raw);
    }
    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();
    let space = stated(&["Space"], &[3]);
    assert_eq!(
        held_statements_of(&events),
        vec![
            ("click", ctrl_shift, space.clone()),
            ("right_click", ctrl_shift, space.clone()),
            ("drag_start", ctrl_shift, space.clone()),
            ("drop", ctrl_shift, space),
        ]
    );
}

/// docent#691 with docent#696: the layout character and the repeat mark share
/// the fourth callback parameter. A punctuation key pressed and then repeated
/// is named by its layout's character both times, and only the key-down key
/// repeat made is marked a repeat.
#[test]
fn regression_691_a_repeated_punctuation_key_is_named_by_its_layout_and_marked_repeat() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let t = now_ms();
    // Danish layout: VK_OEM_PLUS (0xBB) enters '+'.
    let mut press = gives(layout_key(1, t, 0xBB), '+');
    press.callback_params[3] = '+' as i64;
    harness.send_event(press);
    let mut repeat = gives(layout_key(2, t, 0xBB), '+');
    repeat.callback_params[3] = '+' as i64 | KEY_REPEAT_PARAM;
    harness.send_event(repeat);
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        key_repeats_of(&events),
        vec![("+".to_string(), false), ("+".to_string(), true)]
    );
}

/// docent#691 with docent#706: a held key is named as its own key action
/// names it, so a punctuation key held down is named by the character its
/// layout gave it at its key-down, on a key pressed while it is held and on
/// the pointer actions made while it is held. Driven through the hook's
/// record, which stamps each event at its dispatch.
#[test]
fn regression_691_a_held_punctuation_key_is_named_by_its_layout_character() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let mut record = HeldKeys::new();
    let t = now_ms();
    let not_down = |_| false;
    // Danish '+' (VK_OEM_PLUS, scan code 0x0C) goes down and is dispatched.
    assert!(!record.on_hook_message(0x0100, 0xBB, 0x0C, not_down));
    let mut plus = layout_key(1, t, 0xBB);
    plus.callback_params = [0x0C, 0, 0, '+' as i64];
    plus.key_value = 0;
    plus.keyboard_layout = DANISH_TEST_LAYOUT;
    record.stamp(&mut plus);
    harness.send_event(plus);
    // Tab pressed while it is held.
    assert!(!record.on_hook_message(0x0100, 0x09, 0x0F, not_down));
    let mut tab = layout_key(2, t, 0x09);
    tab.callback_params[0] = 0x0F;
    record.stamp(&mut tab);
    harness.send_event(tab);
    record.on_hook_message(0x0101, 0x09, 0x0F, not_down);
    // A click, a drag and its drop made while it is held.
    let mut click = make_raw_event(RawEventType::Click, 100);
    click.sequence_id = 3;
    click.timestamp = t;
    record.stamp(&mut click);
    harness.send_event(click);
    let mut drag_start = make_raw_event(
        RawEventType::DragStart {
            source_coords: (10, 10),
        },
        100,
    );
    drag_start.sequence_id = 4;
    drag_start.timestamp = t;
    // The mouse hook reads a drag start's keys at the threshold.
    drag_start.held = record.dispatched_down(None);
    harness.send_event(drag_start);
    let mut drop = make_raw_event(
        RawEventType::Drop {
            source_coords: Some((10, 10)),
        },
        100,
    );
    drop.sequence_id = 5;
    drop.timestamp = t;
    record.stamp(&mut drop);
    harness.send_event(drop);
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    let plus_held = stated(&["+"], &[1]);
    assert_eq!(
        held_statements_of(&events),
        vec![
            ("key", PLAIN, stated(&[], &[])),
            ("key", PLAIN, plus_held.clone()),
            ("click", PLAIN, plus_held.clone()),
            ("drag_start", PLAIN, plus_held.clone()),
            ("drop", PLAIN, plus_held),
        ]
    );
}

/// The layout is asked what a key gives only after the key's element is
/// settled: asking can take long at a layout's first key (its table is built
/// then), and the element must be the one that had the focus at the press,
/// not the one that has it after that wait.
#[test]
fn a_keys_element_is_settled_before_the_layout_is_asked_for_its_name() {
    let backend = MockBackend::new();
    let asked = Arc::clone(&backend.asked);
    let harness = WorkerTestHarness::new(backend);
    let mut plus = layout_key(1, now_ms(), 0xBB);
    plus.key_value = 0;
    plus.keyboard_layout = DANISH_TEST_LAYOUT;
    harness.send_event(plus);
    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    let keys: Vec<String> = events
        .iter()
        .map(|e| serde_json::to_value(e).unwrap())
        .filter(|v| v["type"] == "key")
        .map(|v| v["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(keys, vec!["+"]);
    let asked = asked.lock().unwrap();
    let first = |what: &str| asked.iter().position(|a| *a == what);
    assert!(
        first("focused element") < first("layout"),
        "asked in this order: {asked:?}"
    );
    assert!(first("focused element").is_some());
}

/// Code 0xE1 is a typing key like the other punctuation codes: named by
/// what its layout gives it, with no rule of its own, so its input always
/// has a record.
#[test]
fn code_0xe1_is_named_from_its_layout_like_any_typing_key() {
    let keys_written = |layout: i64| {
        let harness = WorkerTestHarness::new(MockBackend::new());
        let mut key = layout_key(1, now_ms(), 0xE1);
        key.key_value = 0;
        key.keyboard_layout = layout;
        harness.send_event(key);
        thread::sleep(Duration::from_millis(900));
        harness
            .shutdown()
            .iter()
            .map(|e| serde_json::to_value(e).unwrap())
            .filter(|v| v["type"] == "key")
            .map(|v| v["key"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    assert_eq!(keys_written(DANISH_TEST_LAYOUT), vec!["Unidentified"]);
    assert_eq!(keys_written(0), vec!["Unidentified"]);
    assert_eq!(keys_written(AX_KEY_TEST_LAYOUT), vec!["x"]);
}

/// An action with no key down states so: `held_keys` is written, empty, and
/// the key-downs (internal to the frontend's filter) are not.
#[test]
fn an_action_with_no_key_down_writes_an_empty_held_keys() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let mut click = make_raw_event(RawEventType::Click, 100);
    click.sequence_id = 1;
    click.timestamp = now_ms();
    harness.send_event(click);
    let mut enter = layout_key(2, now_ms(), 0x0D);
    enter.held = held_presses(&[(0x20, 0x39, 1)]);
    harness.send_event(enter);
    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();
    let written: Vec<serde_json::Value> = events
        .iter()
        .map(|e| serde_json::to_value(e).unwrap())
        .filter(|v| v["type"] == "click" || v["type"] == "key")
        .collect();
    assert_eq!(written.len(), 2, "got {written:?}");
    assert_eq!(written[0]["held_keys"], serde_json::json!([]));
    assert!(written[0].get("held_presses").is_none(), "{:?}", written[0]);
    assert_eq!(
        written[0]["modifiers"],
        serde_json::json!({"ctrl": false, "shift": false, "alt": false, "meta": false, "alt_graph": false})
    );
    assert_eq!(written[1]["held_keys"], serde_json::json!(["Space"]));
    assert_eq!(written[1]["held_presses"], serde_json::json!([1]));
    // The payload's own grouping is not part of what is written.
    assert!(written[1].get("held").is_none(), "{:?}", written[1]);
}

// ---------------------------------------------------------------------------
// A typed value is taken only when it was read in time (docent#761)
// ---------------------------------------------------------------------------
//
// The Input_Thread numbers the keys it dispatches per window. A value read
// for a value change is taken only while no later key of the window was
// dispatched by the time the read finished; the `type` keeps the last value
// taken, and the keys after it are written as keys after it.

/// The file-name field's selector, as the `type` and `key` actions name it.
const IN_FIELD: &str = "on Dialog > Edit:File name";

/// A key typed into the dialog's field, numbered `number` among the dialog's
/// keys.
fn numbered_in_field(raw: RawEvent, number: u64) -> RawEvent {
    let mut raw = in_field(raw);
    raw.callback_params[3] |= key_number_param(number);
    raw
}

/// The field's controls, with the value reads the test scripts.
fn field_with_reads(reads: &[(&'static str, u64)]) -> Controls {
    Controls {
        reads: reads.iter().copied().map(Some).collect(),
        ..field_controls("")
    }
}

/// The field's controls, with the value reads the test scripts, a read that
/// answers nothing among them (`None`).
fn field_with_answers(reads: &[Option<(&'static str, u64)>]) -> Controls {
    Controls {
        reads: reads.iter().copied().collect(),
        ..field_controls("")
    }
}

/// `a`, `a`, Backspace typed into the field, each key followed by the value
/// change it caused, the reads answering as `reads` scripts.
fn type_aa_backspace(reads: &[(&'static str, u64)]) -> Vec<String> {
    let (backend, _scene, _queries, _controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_with_reads(reads));
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'a')), 2));
    harness.send_event(control_value_change(4, t + 3, FIELD));
    harness.send_event(numbered_in_field(layout_key(5, t + 4, 0x08), 3)); // Backspace
    harness.send_event(control_value_change(6, t + 5, FIELD));
    thread::sleep(Duration::from_millis(300));
    typed_actions_of(&harness.shutdown())
}

/// `field` the actions, each as `typed_actions_of` writes it.
fn on_field(actions: &[&str]) -> Vec<String> {
    actions.iter().map(|a| format!("{a} {IN_FIELD}")).collect()
}

/// A program made the field a password field after it was described as a
/// plain one (no event told the desktop): the value change is read from the
/// field as it is now, a password field, so the key is one masked `type`,
/// whether the field answers a value read or refuses it, and its character is
/// written nowhere.
#[test]
fn regression_noissue_a_field_that_became_a_password_field_after_its_description_writes_a_masked_type(
) {
    for reads in [vec![Some(("s", 1))], vec![None]] {
        let controls = Controls {
            reads: reads.into_iter().collect(),
            password: vec![FIELD],
            ..field_controls("")
        };
        let (backend, _scene, _queries, controls) =
            MovingFocusBackend::with_controls(save_button_focused(), controls);
        let harness = WorkerTestHarness::new(backend);
        let t = now_ms();
        harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b's')), 1));
        harness.send_event(control_value_change(2, t + 1, FIELD));
        thread::sleep(Duration::from_millis(300));
        let actions = typed_actions_of(&harness.shutdown());
        let masked = format!("type {PASSWORD_MASK}");
        assert_eq!(
            actions,
            on_field(&[masked.as_str()]),
            "one masked type, no key naming the character"
        );
        assert_eq!(
            controls.lock().unwrap().value_reads,
            0,
            "the value is not read"
        );
    }
}

/// A program turned an edit control into a password field in place after it
/// was described as a plain one, and no value change of it comes: the keys
/// typed into it are its masked `type` from the first, read from the window's
/// style at each key, and no key names a character nor is its value read.
#[test]
fn regression_noissue_keys_typed_into_an_edit_control_turned_password_in_place_are_its_masked_type()
{
    let controls = Controls {
        password_style: vec![FIELD],
        ..field_controls("")
    };
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), controls);
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    for (i, c) in b"sef".iter().copied().enumerate() {
        let n = i as u64 + 1;
        harness.send_event(numbered_in_field(packet_key(n, t + n, u16::from(c)), n));
    }
    thread::sleep(Duration::from_millis(300));
    let actions = typed_actions_of(&harness.shutdown());
    let masked = format!("type {PASSWORD_MASK}");
    assert_eq!(actions, on_field(&[masked.as_str()]), "one masked type");
    assert_eq!(
        controls.lock().unwrap().value_reads,
        0,
        "the value is not read"
    );
}

/// A program turned an edit control into a password field in place while
/// the person typed into it: the keys of that field still buffered when a key
/// first finds the style (no value change came for them) are part of its
/// masked `type`, not keys naming their characters.
#[test]
fn regression_noissue_keys_buffered_before_an_edit_control_turned_password_join_its_masked_type() {
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(numbered_in_field(packet_key(2, t + 1, u16::from(b'b')), 2));
    thread::sleep(Duration::from_millis(100));
    controls.lock().unwrap().password_style.push(FIELD);
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'c')), 3));
    thread::sleep(Duration::from_millis(300));
    let actions = typed_actions_of(&harness.shutdown());
    let masked = format!("type {PASSWORD_MASK}");
    assert_eq!(actions, on_field(&[masked.as_str()]), "one masked type");
}

/// The same where the key's control cannot be described and its element is
/// the focused one: the control it was pressed in carries the style, so its
/// keys are the field's masked `type` all the same.
#[test]
fn regression_noissue_keys_named_by_the_focus_in_an_edit_control_turned_password_are_masked() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        FocusScene {
            epoch: 1,
            foreground: DIALOG,
            element: scene_element("Edit", "Dialog > Edit:File name", Some("")),
        },
        Controls {
            focused: FIELD,
            password_style: vec![FIELD],
            ..Default::default()
        },
    );
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    for (i, c) in b"sef".iter().copied().enumerate() {
        let n = i as u64 + 1;
        harness.send_event(numbered_in_field(packet_key(n, t + n, u16::from(c)), n));
    }
    thread::sleep(Duration::from_millis(300));
    let actions = typed_actions_of(&harness.shutdown());
    assert!(
        actions.iter().all(|a| !a.starts_with("key ")),
        "no key names a character: {actions:?}"
    );
    assert!(
        actions
            .iter()
            .any(|a| a.starts_with(&format!("type {PASSWORD_MASK}"))),
        "a masked type: {actions:?}"
    );
}

/// A character code entered with Alt and the keypad into an edit control a
/// program turned into a password field in place is part of its masked
/// `type`, as in any password field: no key spells the code.
#[test]
fn regression_noissue_an_alt_code_typed_into_an_edit_control_turned_password_is_masked() {
    let controls = Controls {
        password_style: vec![FIELD],
        ..field_controls("")
    };
    let (backend, _scene, _queries, _controls) =
        MovingFocusBackend::with_controls(save_button_focused(), controls);
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    for (i, key_code) in [0x60, 0x69, 0x67].into_iter().enumerate() {
        let n = i as u64 + 1;
        let mut key = numbered_in_field(layout_key(n, t + n, key_code), n);
        key.modifiers = (false, false, true, false);
        harness.send_event(key);
    }
    thread::sleep(Duration::from_millis(300));
    let actions = typed_actions_of(&harness.shutdown());
    assert!(
        actions.iter().all(|a| !a.starts_with("key ")),
        "no key spells the code: {actions:?}"
    );
}

/// Keys of the field still waiting when a key that enters no text first
/// finds the style (a Backspace) are the field's masked `type`, not keys.
#[test]
fn regression_noissue_keys_waiting_when_a_backspace_finds_an_edit_control_turned_password_are_masked(
) {
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(numbered_in_field(packet_key(2, t + 1, u16::from(b'b')), 2));
    thread::sleep(Duration::from_millis(100));
    controls.lock().unwrap().password_style.push(FIELD);
    harness.send_event(numbered_in_field(layout_key(3, t + 2, 0x08), 3)); // Backspace
    harness.send_event(numbered_in_field(packet_key(4, t + 3, u16::from(b'c')), 4));
    thread::sleep(Duration::from_millis(300));
    let actions = typed_actions_of(&harness.shutdown());
    assert!(
        !actions
            .iter()
            .any(|a| a.starts_with("key a ") || a.starts_with("key b ")),
        "no key names a character typed: {actions:?}"
    );
}

/// An edit control whose window carries no password style is typed into as
/// before: its keys and its value change are written as they were typed.
#[test]
fn regression_noissue_an_edit_control_with_no_password_style_keeps_its_keys() {
    let (backend, _scene, _queries, _controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b's')), 1));
    thread::sleep(Duration::from_millis(300));
    let actions = typed_actions_of(&harness.shutdown());
    assert_eq!(actions, on_field(&["key s"]));
}

/// Once the field has answered that it is a password field, it is one for
/// the keys after: a key whose value change never comes (the capture stops
/// first) is part of the masked `type`, not a key naming its character.
#[test]
fn regression_noissue_a_key_after_a_field_answered_it_is_a_password_field_is_masked() {
    let controls = Controls {
        password: vec![FIELD],
        ..field_controls("")
    };
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), controls);
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b's')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'e')), 2));
    thread::sleep(Duration::from_millis(300));
    let actions = typed_actions_of(&harness.shutdown());
    assert!(
        actions.iter().all(|a| !a.starts_with("key ")),
        "no key names a character: {actions:?}"
    );
    assert_eq!(
        controls.lock().unwrap().value_reads,
        0,
        "the value is not read"
    );
}

/// A dead key in a field that answers it is a password field does not read
/// the field's value to name what its accent may join.
#[test]
fn regression_noissue_a_dead_key_in_a_field_that_answers_password_reads_no_value() {
    let controls = Controls {
        password: vec![FIELD],
        ..field_controls("")
    };
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), controls);
    let harness = WorkerTestHarness::new(backend);
    let mut key = dead_key(1);
    key.callback_params[1] = FIELD;
    harness.send_event(key);
    thread::sleep(Duration::from_millis(300));
    harness.shutdown();
    assert_eq!(
        controls.lock().unwrap().value_reads,
        0,
        "the value is not read"
    );
}

// Regression: #761 — the value of the second `a` was read after the
// Backspace had landed, and the `type` written at the Backspace held "a"
// where the person had "aa".
// https://github.com/Arsarneq/docent/issues/761
#[test]
fn regression_761_a_value_read_after_a_later_key_is_not_the_type() {
    let actions = type_aa_backspace(&[
        ("a", 1), // read before the second `a` was dispatched
        ("a", 3), // read after the Backspace was dispatched
        ("a", 3), // the Backspace's own change, read in time
    ]);
    assert_eq!(
        actions,
        on_field(&["type a", "key a", "key Backspace"]),
        "the type keeps the value read in time; the key after it is a key"
    );
}

/// The issue's runs: every read of the run was made after the Backspace was
/// dispatched (the first value change waited on the field's description). No
/// value was read in time, so every key is a key, none dropped or doubled;
/// the Backspace's own change, read in time, is the field's next `type`.
#[test]
fn regression_761_a_run_with_no_value_read_in_time_is_its_keys() {
    let actions = type_aa_backspace(&[("a", 3), ("a", 3), ("a", 3)]);
    assert_eq!(
        actions,
        on_field(&["key a", "key a", "key Backspace", "type a"])
    );
}

/// KNOWN OPEN CASE, not the behavior wanted (docent#762): the program raised
/// the value change of the first `a` only after the second `a` was
/// dispatched, and the read, made before the Backspace, found the second `a`
/// not yet applied. The read counts (no key after the second `a` had been
/// dispatched), so the `type` holds "a"; the second `a` is in neither the
/// `type` nor a `key`. The worker has nothing that tells this read from one
/// that holds the second `a`. Pinned so a change to it is seen. For a field
/// whose value-change event carries the value, taking that value closes it;
/// for a field whose event carries none, what remains is closed or marked as
/// not known, as DCP-18 states.
#[test]
fn open_case_762_a_value_read_in_time_can_lack_the_last_key_before_it() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("a", 2), ("a", 3)]),
    );
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(numbered_in_field(packet_key(2, t + 1, u16::from(b'a')), 2));
    harness.send_event(control_value_change(3, t + 2, FIELD)); // raised for the first `a`
    harness.send_event(numbered_in_field(layout_key(4, t + 3, 0x08), 3)); // Backspace
    harness.send_event(control_value_change(5, t + 4, FIELD)); // raised for the second `a`
    thread::sleep(Duration::from_millis(300));
    assert_eq!(
        typed_actions_of(&harness.shutdown()),
        on_field(&["type a", "key Backspace"]),
        "the open case: the second `a` is recorded nowhere"
    );
}

/// Keys are numbered per window: a key pressed in another window before the
/// field's value was read makes the read no later, and the value is the
/// field's `type`.
#[test]
fn a_key_in_another_window_leaves_a_read_in_time() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        Controls {
            latest_keys: HashMap::from([(OTHER_WINDOW, 2)]),
            ..field_with_reads(&[("a", 1)])
        },
    );
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD)); // read after `x`
    let mut x = packet_key(3, t + 2, u16::from(b'x'));
    x.window_handle = OTHER_WINDOW;
    x.focus_epoch = 1;
    x.callback_params[3] |= key_number_param(2);
    harness.send_event(x);
    thread::sleep(Duration::from_millis(300));
    let field: Vec<String> = typed_actions_of(&harness.shutdown())
        .into_iter()
        .filter(|a| a.ends_with(IN_FIELD))
        .collect();
    assert_eq!(field, on_field(&["type a"]));
}

/// A value read late in the middle of a run splits nothing: the next value
/// read in time supersedes the keys kept after the late one, and the field
/// has one `type`.
#[test]
fn a_late_read_followed_by_a_read_in_time_leaves_one_type() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("a", 2), ("ab", 2)]),
    );
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'b')), 2));
    harness.send_event(control_value_change(4, t + 3, FIELD));
    thread::sleep(Duration::from_millis(300));
    assert_eq!(
        typed_actions_of(&harness.shutdown()),
        on_field(&["type ab"])
    );
}

/// The keys kept after the value read in time survive a commit or a stop: the
/// drain writes them after the `type`.
#[test]
fn keys_kept_after_the_type_are_written_by_a_drain() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("a", 1), ("ab", 3)]),
    );
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'b')), 2));
    harness.send_event(control_value_change(4, t + 3, FIELD));
    thread::sleep(Duration::from_millis(300));
    harness.flush();
    assert_eq!(
        typed_actions_of(&harness.drain_actions()),
        on_field(&["type a", "key b"])
    );
    harness.shutdown();
}

/// A pause ends nothing for kept keys either: they had a value change, so the
/// wait for keys that took no text does not write them, and a value read in
/// time after the pause makes them part of the one `type`, not doubled.
#[test]
fn keys_kept_after_the_type_wait_through_a_pause() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("a", 1), ("ab", 3), ("abc", 3)]),
    );
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'b')), 2));
    harness.send_event(control_value_change(4, t + 3, FIELD));
    thread::sleep(Duration::from_millis(900));
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(5, t, u16::from(b'c')), 3));
    harness.send_event(control_value_change(6, t + 1, FIELD));
    thread::sleep(Duration::from_millis(300));
    assert_eq!(
        typed_actions_of(&harness.shutdown()),
        on_field(&["type abc"])
    );
}

/// The same rule where the key's element is described by focus: a value
/// read after a later key of the window was dispatched is not taken.
#[test]
fn regression_761_a_value_described_after_a_later_key_is_not_the_type() {
    let (backend, _scene, _queries, controls) = MovingFocusBackend::with_controls(
        FocusScene {
            epoch: 1,
            foreground: DIALOG,
            element: scene_element("Edit", "Dialog > Edit:Name", Some("a")),
        },
        Controls {
            latest_keys: HashMap::from([(DIALOG, 3)]),
            ..Default::default()
        },
    );
    let harness = WorkerTestHarness::new(backend);
    let numbered = |raw: RawEvent, number: u64| {
        let mut raw = in_dialog(raw);
        raw.callback_params[3] |= key_number_param(number);
        raw
    };
    let t = now_ms();
    harness.send_event(numbered(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(in_dialog(value_change(2, t + 1, DIALOG)));
    harness.send_event(numbered(packet_key(3, t + 2, u16::from(b'a')), 2));
    harness.send_event(in_dialog(value_change(4, t + 3, DIALOG)));
    harness.send_event(numbered(layout_key(5, t + 4, 0x08), 3)); // Backspace
    harness.send_event(in_dialog(value_change(6, t + 5, DIALOG)));
    thread::sleep(Duration::from_millis(300));
    assert_eq!(
        typed_actions_of(&harness.shutdown()),
        vec![
            "key a on Dialog > Edit:Name",
            "key a on Dialog > Edit:Name",
            "key Backspace on Dialog > Edit:Name",
            "type a on Dialog > Edit:Name"
        ]
    );
    drop(controls);
}

// ---------------------------------------------------------------------------
// The focused control is looked at ahead of its keys (docent#761)
// ---------------------------------------------------------------------------

/// Capture started, or a window came to the front: the typing worker looks at
/// the control that holds the focus, so the first key typed into it takes no
/// description, and the field's first value is read without waiting on one.
/// The key only looks again at what the control is.
#[test]
fn the_focused_control_is_described_ahead_of_its_first_key() {
    let (backend, _scene, queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls("c"));
    let harness = WorkerTestHarness::new(backend);
    harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
    thread::sleep(Duration::from_millis(150));
    assert_eq!(
        controls.lock().unwrap().descriptions,
        1,
        "described on the look"
    );

    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'c'))));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    assert_eq!(typed_actions_of(&events), on_field(&["type c"]));
    let controls = controls.lock().unwrap();
    assert_eq!(controls.descriptions, 1, "the key took no description");
    assert_eq!(controls.nature_looks, 1, "the key looked at what it is");
    assert_eq!(queries.load(Ordering::SeqCst), 0);
}

/// A look with no focused control, or at a control already known, describes
/// nothing.
#[test]
fn a_look_with_nothing_new_in_focus_describes_nothing() {
    let (backend, _scene, _queries, controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        Controls {
            focused: 0,
            ..field_controls("c")
        },
    );
    let harness = WorkerTestHarness::new(backend);
    harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
    thread::sleep(Duration::from_millis(100));
    assert_eq!(controls.lock().unwrap().descriptions, 0);
    controls.lock().unwrap().focused = FIELD;
    harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
    harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
    thread::sleep(Duration::from_millis(100));
    assert_eq!(controls.lock().unwrap().descriptions, 1);
    assert!(harness.shutdown().is_empty(), "a look writes nothing");
}

/// A look at a control whose program answers no message in time describes
/// nothing: no key waits on the look, and the first key describes the
/// control itself.
#[test]
fn a_look_at_a_control_whose_program_answers_late_describes_nothing() {
    let (backend, _scene, _queries, controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        Controls {
            hung: true,
            ..field_controls("c")
        },
    );
    let harness = WorkerTestHarness::new(backend);
    harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
    thread::sleep(Duration::from_millis(100));
    assert_eq!(controls.lock().unwrap().descriptions, 0);
    let t = now_ms();
    harness.send_event(in_field(packet_key(1, t, u16::from(b'c'))));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    thread::sleep(Duration::from_millis(300));
    assert_eq!(typed_actions_of(&harness.shutdown()), on_field(&["type c"]));
    assert_eq!(
        controls.lock().unwrap().descriptions,
        1,
        "the key described it"
    );
}

/// A look at a control of the excluded process (Docent's own window in
/// front) describes nothing.
#[test]
fn a_look_at_a_control_of_the_excluded_process_describes_nothing() {
    let (backend, _scene, _queries, controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        Controls {
            process_id: 42,
            ..field_controls("c")
        },
    );
    let harness = WorkerTestHarness::new(backend);
    harness._excluded_pid.store(42, Ordering::SeqCst);
    harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
    thread::sleep(Duration::from_millis(100));
    assert_eq!(controls.lock().unwrap().descriptions, 0);
    harness._excluded_pid.store(7, Ordering::SeqCst);
    harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
    thread::sleep(Duration::from_millis(100));
    assert_eq!(
        controls.lock().unwrap().descriptions,
        1,
        "another process excluded"
    );
    harness.shutdown();
}

/// `type` and `key` actions as `typed_actions_of` writes them, in the order
/// the recording holds them: by sequence id, as the frontend orders them
/// (DCP-2), the `type` under the id of its last value change.
fn typed_in_recorded_order(events: &[ActionEvent]) -> Vec<String> {
    let mut events: Vec<&ActionEvent> = events.iter().collect();
    events.sort_by_key(|e| e.sequence_id);
    typed_actions_of(&events.into_iter().cloned().collect::<Vec<_>>())
}

/// `1` read in time, `5` read only after `x` was dispatched, and `x`, which
/// the field refused (no value change), sent into the field.
fn one_five_refused_x(harness: &WorkerTestHarness) {
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'1')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'5')), 2));
    harness.send_event(control_value_change(4, t + 3, FIELD)); // read after `x`
    harness.send_event(numbered_in_field(packet_key(5, t + 4, u16::from(b'x')), 3));
}

/// A key that got no value change, buffered behind a kept key, is written
/// once the wait for keys that took no text has passed, and the commit then
/// writes the `type` and the kept key: every key once.
#[test]
fn a_key_with_no_value_change_behind_a_kept_key_is_written_after_the_wait() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("1", 1), ("15", 3)]),
    );
    let harness = WorkerTestHarness::new(backend);
    one_five_refused_x(&harness);
    thread::sleep(Duration::from_millis(1200));
    let mut events = harness.drain_actions();
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["key x"]),
        "the wait writes `x` alone"
    );
    harness.flush();
    events.extend(harness.drain_actions());
    harness.shutdown();
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type 1", "key 5", "key x"])
    );
}

/// The same keys drained by a commit before the wait has passed: the drain
/// writes the `type`, the kept key and the key behind it.
#[test]
fn a_commit_writes_every_buffered_key_behind_the_type() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("1", 1), ("15", 3)]),
    );
    let harness = WorkerTestHarness::new(backend);
    one_five_refused_x(&harness);
    thread::sleep(Duration::from_millis(150));
    harness.flush();
    let events = harness.drain_actions();
    harness.shutdown();
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type 1", "key 5", "key x"])
    );
}

/// And by a stop.
#[test]
fn a_stop_writes_every_buffered_key_behind_the_type() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("1", 1), ("15", 3)]),
    );
    let harness = WorkerTestHarness::new(backend);
    one_five_refused_x(&harness);
    assert_eq!(
        typed_in_recorded_order(&harness.shutdown()),
        on_field(&["type 1", "key 5", "key x"])
    );
}

/// KNOWN OPEN CASE, not the behavior wanted (docent#762): a value change no
/// buffered key carries the text of (here a suggestion the field accepted at
/// Tab), read only after a later key was dispatched, is not taken, and no key
/// carries its text: the accepted text is recorded nowhere. Taking the late
/// value could record a value the person never had.
#[test]
fn open_case_762_an_accepted_suggestion_read_late_is_recorded_nowhere() {
    let (backend, _scene, _queries, _controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_with_reads(&[("hello", 2)]));
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(layout_key(1, t, 0x09), 1)); // Tab
    harness.send_event(control_value_change(2, t + 1, FIELD)); // read after Enter
    harness.send_event(numbered_in_field(layout_key(3, t + 2, 0x0D), 2)); // Enter
    thread::sleep(Duration::from_millis(300));
    assert_eq!(
        typed_actions_of(&harness.shutdown()),
        on_field(&["key Tab", "key Enter"]),
        "the open case: the accepted text is recorded nowhere"
    );
}

// The value a field's own value-change event carried (desktop capture DCP-18,
// docent#762). Where the desktop received the event before a later key of the
// field's window was dispatched, the value holds nothing a later key did, and
// it is the field's `type` in place of a read, on the field the keys were
// recorded on (DCP-16). One received after a later key, or from another
// field, is not taken, and a password field's is never taken (DCP-11).

/// The file-name field's id, as its own value-change event names it.
const FIELD_ID: &str = "Dialog > Edit:File name";
/// The id of the dialog's next field.
const NEXT_FIELD_ID: &str = "Dialog > Edit:Next";

/// `a` and `b` typed into the field's control, then the value change the
/// program raised for `b`, then Enter: the field's value is read only after
/// Enter was dispatched (the scripted read answers "ab" with key 3 dispatched).
/// The field's own event carried `carried`.
fn type_ab_enter_read_late(
    arranged: Controls,
    carried: &[Carried],
) -> (Vec<ActionEvent>, Arc<Mutex<Controls>>) {
    let (backend, _scene, _queries, controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        Controls {
            reads: VecDeque::from([Some(("ab", 3))]),
            ..arranged
        },
    );
    controls.lock().unwrap().carried.extend_from_slice(carried);
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(numbered_in_field(packet_key(2, t + 1, u16::from(b'b')), 2));
    harness.send_event(control_value_change(3, t + 2, FIELD)); // raised for `b`
    harness.send_event(numbered_in_field(layout_key(4, t + 3, 0x0D), 3)); // Enter
    thread::sleep(Duration::from_millis(300));
    (harness.shutdown(), controls)
}

/// The identity the stand-in backend gives a field: its id's bytes.
fn field_key(id: &str) -> FieldKey {
    FieldKey::from(id.bytes().map(i64::from).collect::<Vec<i64>>())
}

/// A field an earlier watch's event answered a password field for stays one
/// at key time: in a later watch, keys typed into it and ended before any
/// value change arrives are its masked `type`, never keys named by their
/// characters.
#[test]
fn keys_typed_into_a_field_marked_by_an_earlier_watch_are_its_masked_type() {
    let arranged = field_controls("");
    arranged.slot.begin_field(1000, Some(field_key(FIELD_ID)));
    arranged.slot.keep(1000, 1, CarriedEvent::Password);
    arranged.slot.begin(0);
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), arranged);
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'x')), 1));
    harness.send_event(numbered_in_field(packet_key(2, t + 1, u16::from(b'y')), 2));
    harness.send_event(numbered_in_field(layout_key(3, t + 2, 0x0D), 3)); // Enter
    let events = harness.shutdown();
    let typed = typed_actions_of(&events);
    assert!(
        !typed
            .iter()
            .any(|a| a.contains("key x") || a.contains("key y")),
        "got {events:?}"
    );
    assert_eq!(
        typed,
        on_field(&["type ••••••••", "key Enter"]),
        "got {events:?}"
    );
    assert!(controls.lock().unwrap().watched.len() <= 1);
}

/// A password answer that arrives while keys of the same, first watch of the
/// field are still buffered leaves those keys to the value change it masks:
/// none of them is written as a key named by its character.
#[test]
fn keys_buffered_before_a_password_answer_of_the_same_watch_are_not_written_as_keys() {
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(numbered_in_field(packet_key(2, t + 1, u16::from(b'b')), 2));
    thread::sleep(Duration::from_millis(150));
    controls.lock().unwrap().carry((FIELD_ID, 1, Ev::Password));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'c')), 3));
    harness.send_event(control_value_change(4, t + 3, FIELD));
    harness.send_event(numbered_in_field(layout_key(5, t + 4, 0x0D), 4)); // Enter
    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();
    let typed = typed_actions_of(&events);
    assert!(
        !typed
            .iter()
            .any(|a| a.starts_with("key a") || a.starts_with("key b") || a.starts_with("key c")),
        "got {typed:?}"
    );
}

/// What the file holds when no value of the field was taken: the keys alone.
fn keys_alone() -> Vec<String> {
    on_field(&["key a", "key b", "key Enter"])
}

/// The value the field's event carried, received while `b` was the latest key,
/// is the `type`, and the field is not read for it.
#[test]
fn a_value_the_fields_event_carried_before_a_later_key_is_the_type_with_no_read() {
    let (events, controls) =
        type_ab_enter_read_late(field_controls(""), &[(FIELD_ID, 2, Ev::Text("ab"))]);
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type ab", "key Enter"]),
        "got {events:?}"
    );
    assert_eq!(
        controls.lock().unwrap().value_reads,
        0,
        "the carried value, not a read"
    );
}

/// A carried value is the field's value, never its text, as a value read is:
/// the `type`'s element keeps the text it was described with (session format,
/// `text`).
#[test]
fn a_carried_value_on_its_control_keeps_the_entered_value_out_of_the_element_text() {
    let (events, _controls) = type_ab_enter_read_late(
        field_controls("File name"),
        &[(FIELD_ID, 2, Ev::Text("ab"))],
    );
    let types: Vec<(String, Option<String>)> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Type { value, element, .. } => {
                Some((value.clone(), element.text.clone()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        types,
        vec![("ab".to_string(), Some("File name".to_string()))],
        "got {events:?}"
    );
}

/// A carried value received before `b` was dispatched may lack `b`: it is not
/// the value of `b`'s change, and the late read leaves the keys.
#[test]
fn a_carried_value_received_before_the_last_key_is_not_taken() {
    let (events, _controls) =
        type_ab_enter_read_late(field_controls(""), &[(FIELD_ID, 1, Ev::Text("a"))]);
    assert_eq!(typed_actions_of(&events), keys_alone(), "got {events:?}");
}

/// A carried value received after Enter was dispatched could hold what Enter
/// did: it is not taken.
#[test]
fn a_carried_value_received_after_a_later_key_is_not_taken() {
    let (events, _controls) =
        type_ab_enter_read_late(field_controls(""), &[(FIELD_ID, 3, Ev::Text("ab"))]);
    assert_eq!(typed_actions_of(&events), keys_alone(), "got {events:?}");
}

/// A value another field's event carried is no value of this field.
#[test]
fn a_value_another_fields_event_carried_is_not_taken() {
    let (events, _controls) =
        type_ab_enter_read_late(field_controls(""), &[(NEXT_FIELD_ID, 2, Ev::Text("zz"))]);
    assert_eq!(typed_actions_of(&events), keys_alone(), "got {events:?}");
}

/// An event whose own password answer reads a password field makes the value
/// change a password field's, also where the field's description reads no
/// password field: the `type` is the mask on an element written as a password
/// field, with no text, and the field is not read.
#[test]
fn an_event_that_reads_a_password_field_gives_the_masked_type() {
    let (events, controls) =
        type_ab_enter_read_late(field_controls("File name"), &[(FIELD_ID, 2, Ev::Password)]);
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type ••••••••", "key Enter"]),
        "got {events:?}"
    );
    let typed: Vec<(Option<String>, Option<String>)> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Type { element, .. } => {
                Some((element.element_type.clone(), element.text.clone()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        typed,
        vec![(Some("password".to_string()), None)],
        "got {events:?}"
    );
    assert_eq!(controls.lock().unwrap().value_reads, 0);
}

/// An event that brought no password answer brings no value: the field is
/// read as without the event.
#[test]
fn an_event_with_no_password_answer_brings_no_value_and_the_field_is_read() {
    let (events, controls) =
        type_ab_enter_read_late(field_controls(""), &[(FIELD_ID, 2, Ev::NoAnswer)]);
    assert_eq!(typed_actions_of(&events), keys_alone(), "got {events:?}");
    assert_eq!(controls.lock().unwrap().value_reads, 1);
}

/// A field described as a password field takes no carried value, even one
/// whose event read it as no password field, and is not watched: its `type`
/// is the mask, and the carried text is in no action.
#[test]
fn a_password_field_takes_no_carried_value_and_is_not_watched() {
    let mut arranged = field_controls("");
    let field = arranged.own.get_mut(&FIELD).unwrap();
    field.element_type = Some("password".to_string());
    field.text = None;
    let (events, controls) =
        type_ab_enter_read_late(arranged, &[(FIELD_ID, 2, Ev::Text("secret"))]);
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type ••••••••", "key Enter"]),
        "got {events:?}"
    );
    assert!(!format!("{events:?}").contains("secret"), "got {events:?}");
    let controls = controls.lock().unwrap();
    assert_eq!(controls.value_reads, 0);
    assert!(
        controls.watched.is_empty(),
        "watched {:?}",
        controls.watched
    );
}

/// A carried value received after the worker has read the field in time
/// changes nothing: a second value change for the same key reads the field
/// again, and the value read stays the `type`.
#[test]
fn a_carried_value_received_after_the_read_changes_nothing() {
    let (backend, _scene, _queries, controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("ab", 2), ("ab", 2)]),
    );
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(numbered_in_field(packet_key(2, t + 1, u16::from(b'b')), 2));
    harness.send_event(control_value_change(3, t + 2, FIELD));
    reads_reach(&controls, 1);
    controls.lock().unwrap().carry((FIELD_ID, 2, Ev::Text("a")));
    harness.send_event(control_value_change(4, now_ms(), FIELD)); // the same key's
    harness.send_event(numbered_in_field(layout_key(5, now_ms(), 0x0D), 3)); // Enter
    let events = harness.shutdown();
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type ab", "key Enter"]),
        "got {events:?}"
    );
}

/// Wait until the worker has read a control's value `count` times. A case
/// whose next value change is handled only after such a read can then give
/// the stand-in what came after the read.
fn reads_reach(controls: &Arc<Mutex<Controls>>, count: u64) {
    for _ in 0..1000 {
        if controls.lock().unwrap().value_reads >= count {
            return;
        }
        thread::sleep(Duration::from_millis(5));
    }
    panic!("the worker did not read the control {count} times");
}

// A value change that is no `type` leaves the keys typed before it buffered:
// a value taken later in the same typing covers every key up to its own, so
// none of them is written beside it (DCP-18).

/// `a` and `b` typed into the field's control: `a`'s value is read after `b`
/// was dispatched, and `b`'s value change finds the control answering
/// nothing. Then `c` and its value change, whose value the scripted reads
/// or the `carried` values give. The reads answer in the order the script
/// gives them: the first after `b`, the second nothing, then `rest`.
fn type_abc_with_a_dropped_change(
    rest: &[Option<(&'static str, u64)>],
    carried: &[Carried],
) -> Vec<ActionEvent> {
    let mut reads = vec![Some(("a", 2)), None];
    reads.extend_from_slice(rest);
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_with_answers(&reads));
    controls.lock().unwrap().carried.extend_from_slice(carried);
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD)); // read after `b`
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'b')), 2));
    harness.send_event(control_value_change(4, t + 3, FIELD)); // answers nothing
    harness.send_event(numbered_in_field(packet_key(5, t + 4, u16::from(b'c')), 3));
    harness.send_event(control_value_change(6, t + 5, FIELD));
    harness.shutdown()
}

/// The value of `c`, read in time, holds what `a` and `b` entered: it is the
/// one `type`, and no key of the typing is written beside it.
#[test]
fn a_dropped_value_change_leaves_earlier_keys_to_a_value_read_in_time() {
    let events = type_abc_with_a_dropped_change(&[Some(("abc", 3))], &[]);
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type abc"]),
        "got {events:?}"
    );
}

/// The same with the value of `c` carried by the field's own event.
#[test]
fn a_dropped_value_change_leaves_earlier_keys_to_a_carried_value() {
    let events = type_abc_with_a_dropped_change(&[], &[(FIELD_ID, 3, Ev::Text("abc"))]);
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type abc"]),
        "got {events:?}"
    );
}

/// On a field described by focus: `b`'s value change finds the focus moved
/// off the field by the program, and is no `type`. The value of `c`, read in
/// time once the focus is back, is the one `type`.
#[test]
fn a_value_change_dropped_off_the_marked_field_leaves_earlier_keys_to_a_later_value() {
    let (backend, scene, _queries, controls) =
        MovingFocusBackend::with_controls(file_name_field(""), Controls::default());
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(numbered_in_dialog(
        packet_key(1, now_ms(), u16::from(b'a')),
        1,
    ));
    harness.settled(&controls);
    show_value(&scene, "a");
    controls.lock().unwrap().latest_keys.insert(DIALOG, 2); // read after `b`
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    harness.send_event(numbered_in_dialog(
        packet_key(3, now_ms(), u16::from(b'b')),
        2,
    ));
    harness.settled(&controls);
    let field = scene.lock().unwrap().element.clone();
    scene.lock().unwrap().element = scene_element("Button", "Dialog > Button:Save", None);
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    harness.settled(&controls);
    scene.lock().unwrap().element = field;
    show_value(&scene, "abc");
    controls.lock().unwrap().latest_keys.insert(DIALOG, 3);
    harness.send_event(numbered_in_dialog(
        packet_key(5, now_ms(), u16::from(b'c')),
        3,
    ));
    harness.send_event(in_dialog(value_change(6, now_ms(), DIALOG)));
    let events = harness.shutdown();
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type abc"]),
        "got {events:?}"
    );
}

/// With no later value taken, the keys come out when the typing ends, after
/// the `type` taken before them, in the order pressed: `a` read in time, `b`
/// read after `c`, `c`'s value change answering nothing, then Enter.
#[test]
fn keys_a_dropped_value_change_leaves_come_out_when_the_typing_ends() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_answers(&[Some(("a", 1)), Some(("ab", 3)), None]),
    );
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD)); // in time
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'b')), 2));
    harness.send_event(control_value_change(4, t + 3, FIELD)); // read after `c`
    harness.send_event(numbered_in_field(packet_key(5, t + 4, u16::from(b'c')), 3));
    harness.send_event(control_value_change(6, t + 5, FIELD)); // answers nothing
    harness.send_event(numbered_in_field(layout_key(7, t + 6, 0x0D), 4)); // Enter
    let events = harness.shutdown();
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type a", "key b", "key c", "key Enter"]),
        "got {events:?}"
    );
}

// A `type` pending at a value change that is no `type` stays the field's one
// `type`: a value taken later in the same typing is its value (DCP-16,
// DCP-18).

/// `a` typed into the field's control and its value read in time, so its
/// `type` is pending; then `b`, whose value change finds the control
/// answering nothing; then what `then` sends. The reads answer in the order
/// the script gives them: "a" in time, nothing, then `rest`.
fn type_a_then_b_with_a_dropped_change(
    rest: &[Option<(&'static str, u64)>],
    carried: &[Carried],
    then: impl FnOnce(&WorkerTestHarness, u64),
) -> Vec<ActionEvent> {
    let mut reads = vec![Some(("a", 1)), None];
    reads.extend_from_slice(rest);
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_with_answers(&reads));
    controls.lock().unwrap().carried.extend_from_slice(carried);
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD)); // in time
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'b')), 2));
    harness.send_event(control_value_change(4, t + 3, FIELD)); // answers nothing
    then(&harness, t + 4);
    harness.shutdown()
}

/// `c` and its value change, sent at `t`.
fn then_c_and_its_value_change(harness: &WorkerTestHarness, t: u64) {
    harness.send_event(numbered_in_field(packet_key(5, t, u16::from(b'c')), 3));
    harness.send_event(control_value_change(6, t + 1, FIELD));
}

/// The value of `c`, read in time, is the value of the `type` pending since
/// `a`: the typing is one `type`, and no key of it is written beside it.
#[test]
fn a_type_pending_at_a_dropped_value_change_takes_a_later_value_read_in_time() {
    let events =
        type_a_then_b_with_a_dropped_change(&[Some(("abc", 3))], &[], then_c_and_its_value_change);
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type abc"]),
        "got {events:?}"
    );
}

/// The same with the value of `c` carried by the field's own event.
#[test]
fn a_type_pending_at_a_dropped_value_change_takes_a_later_carried_value() {
    let events = type_a_then_b_with_a_dropped_change(
        &[],
        &[(FIELD_ID, 3, Ev::Text("abc"))],
        then_c_and_its_value_change,
    );
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type abc"]),
        "got {events:?}"
    );
}

/// With no later value taken, the pending `type` and then the key come out
/// when the typing ends, in the order typed, ahead of the Enter that ended
/// it.
#[test]
fn a_type_pending_at_a_dropped_value_change_comes_out_ahead_of_its_keys_when_the_typing_ends() {
    let events = type_a_then_b_with_a_dropped_change(&[], &[], |harness, t| {
        harness.send_event(numbered_in_field(layout_key(5, t, 0x0D), 3)); // Enter
    });
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type a", "key b", "key Enter"]),
        "got {events:?}"
    );
}

/// A pause ends nothing for the key either: its value change came, so the
/// wait for keys that took no text does not write it, and the value of `c`,
/// read in time after the pause, makes it part of the one `type`.
#[test]
fn a_key_kept_at_a_dropped_value_change_waits_through_a_pause() {
    let events = type_a_then_b_with_a_dropped_change(&[Some(("abc", 3))], &[], |harness, _| {
        thread::sleep(Duration::from_millis(900));
        then_c_and_its_value_change(harness, now_ms());
    });
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type abc"]),
        "got {events:?}"
    );
}

/// A dead key waiting for the key after it when the value change comes is
/// no key after the pending `type`: what it was is not decided yet. `c` and
/// its value, a dead key, a value change that gives no value, then Enter,
/// with which the program enters the accent. The `type` pending since `c` is
/// written at Enter, and the dead key is written once, behind it, as the key
/// Enter makes it (docent#774).
#[test]
fn a_dead_key_waiting_at_a_dropped_value_change_is_no_key_after_the_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x43)));
    field_holds(&scene, "c");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.text = None;
        scene.element.value = None;
    }
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "c");
    harness.send_event(in_dialog(layout_key(5, now_ms(), 0x0D)));
    field_holds(&scene, "c\u{b4}\r\n");
    harness.send_event(in_dialog(value_change(6, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type c", "key Dead", "key Enter"]
    );
}

/// On a field described by focus, with a `type` pending: the value of `a`
/// is read in time, `b`'s value change finds the focus moved off the field
/// by the program and is no `type`, and the value of `c`, read in time once
/// the focus is back, is the value of the `type` pending since `a`.
#[test]
fn a_type_pending_at_a_value_change_dropped_off_the_marked_field_takes_a_later_value() {
    let (backend, scene, _queries, controls) =
        MovingFocusBackend::with_controls(file_name_field(""), Controls::default());
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(numbered_in_dialog(
        packet_key(1, now_ms(), u16::from(b'a')),
        1,
    ));
    harness.settled(&controls);
    show_value(&scene, "a");
    controls.lock().unwrap().latest_keys.insert(DIALOG, 1); // read in time
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    harness.send_event(numbered_in_dialog(
        packet_key(3, now_ms(), u16::from(b'b')),
        2,
    ));
    harness.settled(&controls);
    let field = scene.lock().unwrap().element.clone();
    scene.lock().unwrap().element = scene_element("Button", "Dialog > Button:Save", None);
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    harness.settled(&controls);
    scene.lock().unwrap().element = field;
    show_value(&scene, "abc");
    controls.lock().unwrap().latest_keys.insert(DIALOG, 3);
    harness.send_event(numbered_in_dialog(
        packet_key(5, now_ms(), u16::from(b'c')),
        3,
    ));
    harness.send_event(in_dialog(value_change(6, now_ms(), DIALOG)));
    let events = harness.shutdown();
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type abc"]),
        "got {events:?}"
    );
}

// The value change of a key takes the value an event carried for that key
// also where the worker gets to it after later keys carried values of their
// own (DCP-18).

/// `a` and `b` typed into the field's control, each followed by its value
/// change, then the key `ender`: every read of the field comes after `ender`
/// was dispatched. The field's own events, `carried`, were all received
/// before the worker got to the first value change.
fn type_ab_then_with_events(ender: u32, carried: &[Carried]) -> Vec<ActionEvent> {
    let (backend, _scene, _queries, controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("ab", 3), ("ab", 3)]),
    );
    controls.lock().unwrap().carried.extend_from_slice(carried);
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'b')), 2));
    harness.send_event(control_value_change(4, t + 3, FIELD));
    harness.send_event(numbered_in_field(layout_key(5, t + 4, ender), 3));
    harness.shutdown()
}

/// Events stamped with `a`, `b` and Enter, all received before the worker got
/// to `a`'s value change: each value change takes the value carried for its
/// own key, and the one `type` holds both letters.
#[test]
fn each_value_change_takes_the_value_carried_for_its_own_key_when_later_keys_carried_values_too() {
    let events = type_ab_then_with_events(
        0x0D,
        &[
            (FIELD_ID, 1, Ev::Text("a")),
            (FIELD_ID, 2, Ev::Text("ab")),
            (FIELD_ID, 3, Ev::Text("ab")),
        ],
    );
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type ab", "key Enter"]),
        "got {events:?}"
    );
}

/// The event of `b` came only after Tab was dispatched: the `type` holds the
/// value carried for `a`, then `b` and Tab are keys.
#[test]
fn a_last_key_whose_event_came_after_the_next_key_is_a_key_behind_the_value_taken_before_it() {
    let events = type_ab_then_with_events(
        0x09,
        &[(FIELD_ID, 1, Ev::Text("a")), (FIELD_ID, 3, Ev::Text("ab"))],
    );
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type a", "key b", "key Tab"]),
        "got {events:?}"
    );
}

/// `a` typed, its value carried in time; then `b` and `c`, and only then the
/// value changes raised for them, then Enter. The event of `b` came after `c`
/// was dispatched and carried "ab"; the event of `c`, carrying "abc", came
/// before Enter but only after the worker had taken "ab" for `c`. Each value
/// is taken for its own value change: the one `type` holds "abc".
#[test]
fn a_later_event_of_a_key_given_a_value_is_taken_for_the_next_value_change() {
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_with_reads(&[("abc", 4)]));
    {
        let mut controls = controls.lock().unwrap();
        controls
            .carried
            .extend_from_slice(&[(FIELD_ID, 1, Ev::Text("a")), (FIELD_ID, 3, Ev::Text("ab"))]);
        controls.later.push((2, (FIELD_ID, 3, Ev::Text("abc"))));
    }
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'b')), 2));
    harness.send_event(numbered_in_field(packet_key(4, t + 3, u16::from(b'c')), 3));
    harness.send_event(control_value_change(5, t + 4, FIELD)); // raised for `b`
    harness.send_event(control_value_change(6, t + 5, FIELD)); // raised for `c`
    harness.send_event(numbered_in_field(layout_key(7, t + 6, 0x0D), 4)); // Enter
    let events = harness.shutdown();
    assert_eq!(
        typed_in_recorded_order(&events),
        on_field(&["type abc", "key Enter"]),
        "got {events:?}"
    );
}

/// An earlier event of the field answered a password field, and a newer one
/// answered no password field and carried a value: the value change is a
/// password field's, its `type` the mask, and the value is in no action.
#[test]
fn a_password_answer_that_is_not_the_newest_event_gives_the_masked_type() {
    let (events, controls) = type_ab_enter_read_late(
        field_controls("File name"),
        &[(FIELD_ID, 1, Ev::Password), (FIELD_ID, 2, Ev::Text("ab"))],
    );
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type ••••••••", "key Enter"]),
        "got {events:?}"
    );
    assert!(!format!("{events:?}").contains("\"ab\""), "got {events:?}");
    assert_eq!(controls.lock().unwrap().value_reads, 0);
}

/// The field's events received while `b` was the latest key carried "ab",
/// then brought no password answer: `b` has no value from an event, and the
/// field is read as without one.
#[test]
fn an_event_with_no_password_answer_after_a_value_of_its_key_brings_that_key_no_value() {
    let (events, controls) = type_ab_enter_read_late(
        field_controls(""),
        &[(FIELD_ID, 2, Ev::Text("ab")), (FIELD_ID, 2, Ev::NoAnswer)],
    );
    assert_eq!(typed_actions_of(&events), keys_alone(), "got {events:?}");
    assert_eq!(controls.lock().unwrap().value_reads, 1);
}

/// A field described as a password field takes none of the values its events
/// carried, whichever key each was received at: its `type` is the mask.
#[test]
fn a_password_field_takes_none_of_the_values_its_events_carried_for_any_key() {
    let mut arranged = field_controls("");
    let field = arranged.own.get_mut(&FIELD).unwrap();
    field.element_type = Some("password".to_string());
    field.text = None;
    let (events, controls) = type_ab_enter_read_late(
        arranged,
        &[
            (FIELD_ID, 1, Ev::Text("s")),
            (FIELD_ID, 2, Ev::Text("se")),
            (FIELD_ID, 3, Ev::Text("sec")),
        ],
    );
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type ••••••••", "key Enter"]),
        "got {events:?}"
    );
    let written = format!("{events:?}");
    assert!(
        !written.contains("\"s\"") && !written.contains("\"se\"") && !written.contains("\"sec\""),
        "got {events:?}"
    );
    assert!(controls.lock().unwrap().watched.is_empty());
}

/// A paste whose value the field's event carried before Enter was dispatched:
/// the pasted text is no `type` all the same (DCP-9, DCP-18; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_a_carried_value_after_a_paste_key_is_no_type() {
    let (backend, _scene, _queries, controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("pasted", 2)]),
    );
    controls
        .lock()
        .unwrap()
        .carried
        .push((FIELD_ID, 1, Ev::Text("pasted")));
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    let mut ctrl_v = numbered_in_field(layout_key(1, t, 0x56), 1);
    ctrl_v.modifiers = (true, false, false, false);
    harness.send_event(ctrl_v);
    harness.send_event(control_value_change(2, t + 1, FIELD)); // read after Enter
    harness.send_event(numbered_in_field(layout_key(3, t + 2, 0x0D), 2)); // Enter
    thread::sleep(Duration::from_millis(300));
    assert_eq!(
        typed_in_recorded_order(&harness.shutdown()),
        on_field(&["key v", "key Enter"])
    );
}

/// Typing into a field that took a paste, where the field's own event answers
/// a password field at the value change and the key's description did not:
/// the typing is the field's masked `type`, and no `key` names a character
/// typed (DCP-9, DCP-11; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_typing_in_a_pasted_field_its_event_answers_a_password_field_is_its_masked_type() {
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    controls
        .lock()
        .unwrap()
        .carried
        .push((FIELD_ID, 3, Ev::Password));
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    let mut ctrl_v = numbered_in_field(layout_key(1, t, 0x56), 1);
    ctrl_v.modifiers = (true, false, false, false);
    harness.send_event(ctrl_v);
    harness.send_event(numbered_in_field(packet_key(2, t + 1, u16::from(b'a')), 2));
    harness.send_event(numbered_in_field(packet_key(3, t + 2, u16::from(b'b')), 3));
    harness.send_event(control_value_change(4, t + 3, FIELD)); // raised for `b`
    harness.send_event(numbered_in_field(layout_key(5, t + 4, 0x0D), 4)); // Enter
    thread::sleep(Duration::from_millis(300));
    assert_eq!(
        typed_in_recorded_order(&harness.shutdown()),
        on_field(&["key v", "type ••••••••", "key Enter"])
    );
}

/// The same with no control: the field of a window that took a paste, not
/// confirmed to be another field than the pasted one, whose own event answers
/// a password field at the value change. The typing is its masked `type`,
/// and no `key` names a character typed (DCP-9, DCP-11; docent#998,
/// https://github.com/Arsarneq/docent/issues/998).
#[test]
fn regression_998_typing_in_a_field_taken_for_a_pasted_one_its_event_answers_a_password_field_is_its_masked_type(
) {
    let (mut backend, scene, _queries, controls) =
        MovingFocusBackend::with_controls(file_name_field(""), Controls::default());
    backend.no_marks = true;
    controls
        .lock()
        .unwrap()
        .carried
        .push(("Dialog > Edit:Other", 3, Ev::Password));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(in_dialog(ctrl_v(1)));
    thread::sleep(Duration::from_millis(150));
    {
        let mut scene = scene.lock().unwrap();
        scene.epoch = 2;
        scene.element = other_field("");
    }
    harness.send_event(at_epoch(
        numbered_in_dialog(packet_key(2, now_ms(), u16::from(b'a')), 2),
        2,
    ));
    harness.send_event(at_epoch(
        numbered_in_dialog(packet_key(3, now_ms(), u16::from(b'b')), 3),
        2,
    ));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(at_epoch(in_dialog(value_change(4, now_ms(), DIALOG)), 2));

    thread::sleep(Duration::from_millis(900));
    let events = harness.shutdown();
    assert_eq!(
        types_and_keys(&events),
        vec!["key v", "type ••••••••"],
        "got {events:?}"
    );
}

/// Show `value` in the scene's field.
fn show_value(scene: &Mutex<FocusScene>, value: &str) {
    let mut scene = scene.lock().unwrap();
    scene.element.text = Some(value.to_string());
    scene.element.value = Some(value.to_string());
}

/// The dialog's next field, focused after a focus change the person made.
fn next_field_focused() -> FocusScene {
    FocusScene {
        epoch: 2,
        foreground: DIALOG,
        element: scene_element("Edit", NEXT_FIELD_ID, Some("")),
    }
}

/// A key of the dialog, numbered `number` among the dialog's keys.
fn numbered_in_dialog(raw: RawEvent, number: u64) -> RawEvent {
    let mut raw = in_dialog(raw);
    raw.callback_params[3] |= key_number_param(number);
    raw
}

/// Where the person is when the worker gets to the value change raised for
/// `b` (see [`type_ab_then_by_focus`]).
enum AfterB {
    /// Still in the field typed into.
    Stays,
    /// In the dialog's next field.
    NextField,
    /// In another window, brought to the front.
    OtherWindow,
}

/// `a` and `b` typed into a field described by focus, then `ender`. The value
/// of `a` is read in time; that of `b` only after `ender` was dispatched, and,
/// as `after_b` says, after the focus or the window left the field. The
/// field's own event carried "ab" while `b` was the latest key.
fn type_ab_then_by_focus(ender: u32, after_b: AfterB) -> Vec<ActionEvent> {
    let (backend, scene, _queries, controls) =
        MovingFocusBackend::with_controls(file_name_field(""), Controls::default());
    controls
        .lock()
        .unwrap()
        .carried
        .push((FIELD_ID, 2, Ev::Text("ab")));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(numbered_in_dialog(
        packet_key(1, now_ms(), u16::from(b'a')),
        1,
    ));
    thread::sleep(Duration::from_millis(150));
    show_value(&scene, "a");
    controls.lock().unwrap().latest_keys.insert(DIALOG, 1);
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(numbered_in_dialog(
        packet_key(3, now_ms(), u16::from(b'b')),
        2,
    ));
    thread::sleep(Duration::from_millis(150));
    controls.lock().unwrap().latest_keys.insert(DIALOG, 3);
    match after_b {
        AfterB::Stays => show_value(&scene, "ab"),
        AfterB::NextField => *scene.lock().unwrap() = next_field_focused(),
        AfterB::OtherWindow => {
            *scene.lock().unwrap() = FocusScene {
                epoch: 2,
                foreground: OTHER_WINDOW,
                element: scene_element("Edit", "Document > Edit:Text Editor", Some("text")),
            }
        }
    }
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG))); // raised for `b`
    thread::sleep(Duration::from_millis(150));
    let mut end = numbered_in_dialog(layout_key(5, now_ms(), ender), 3);
    end.focus_epoch = scene.lock().unwrap().epoch;
    harness.send_event(end);
    thread::sleep(Duration::from_millis(900));
    harness.shutdown()
}

/// The measured case of a field described by focus: Enter came before the
/// last letter's value was read. The value the event carried is the `type`.
#[test]
fn a_value_carried_before_enter_in_a_field_described_by_focus_is_the_type() {
    let events = type_ab_then_by_focus(0x0D, AfterB::Stays);
    assert_eq!(
        typed_actions_of(&events),
        on_field(&["type ab", "key Enter"]),
        "got {events:?}"
    );
}

/// Tab moved the focus to the next field before the last letter's value was
/// read: the value the event carried is the `type` of the field the keys were
/// recorded on, and `b` is no `key`.
#[test]
fn a_value_carried_before_tab_moved_the_focus_is_the_type_of_the_field_typed_into() {
    let events = type_ab_then_by_focus(0x09, AfterB::NextField);
    let actions = typed_actions_of(&events);
    assert!(
        actions.contains(&format!("type ab {IN_FIELD}")),
        "got {actions:?}"
    );
    assert!(
        !actions.iter().any(|a| a.starts_with("key b ")),
        "got {actions:?}"
    );
}

/// Another window came to the front before the last letter's value was read:
/// the value the event carried is the `type` of the field the keys were
/// recorded on, and `b` is no `key`.
#[test]
fn a_value_carried_before_another_window_came_to_the_front_is_the_type_of_the_field_typed_into() {
    let events = type_ab_then_by_focus(0x0D, AfterB::OtherWindow);
    let actions = typed_actions_of(&events);
    assert!(
        actions.contains(&format!("type ab {IN_FIELD}")),
        "got {actions:?}"
    );
    assert!(
        !actions.iter().any(|a| a.starts_with("key b ")),
        "got {actions:?}"
    );
}

/// The field being typed into is watched for its value, once however many
/// keys go to it, and the next field typed into is watched in its turn.
#[test]
fn the_field_being_typed_into_is_watched_once_and_then_the_next() {
    let (backend, scene, _queries, controls) =
        MovingFocusBackend::with_controls(file_name_field(""), Controls::default());
    let harness = WorkerTestHarness::new(backend);
    for (seq, unit) in [(1, b'a'), (2, b'b')] {
        harness.send_event(in_dialog(packet_key(seq, now_ms(), u16::from(unit))));
        thread::sleep(Duration::from_millis(150));
    }
    *scene.lock().unwrap() = next_field_focused();
    let mut x = in_dialog(packet_key(3, now_ms(), u16::from(b'x')));
    x.focus_epoch = 2;
    harness.send_event(x);
    thread::sleep(Duration::from_millis(300));
    harness.shutdown();
    assert_eq!(
        controls.lock().unwrap().watched,
        vec![FIELD_ID.to_string(), NEXT_FIELD_ID.to_string()]
    );
}

/// The `type` a carried value makes on a field described by focus states
/// when its element was described: when the worker settled the latest key's
/// element, not when it got to the value change (session format,
/// `described_after_ms`).
#[test]
fn a_carried_value_by_focus_states_when_its_key_described_the_field() {
    let (backend, _scene, _queries, controls) =
        MovingFocusBackend::with_controls(file_name_field(""), Controls::default());
    controls
        .lock()
        .unwrap()
        .carried
        .push((FIELD_ID, 2, Ev::Text("ab")));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(numbered_in_dialog(
        packet_key(1, now_ms(), u16::from(b'a')),
        1,
    ));
    let b_at = now_ms();
    harness.send_event(numbered_in_dialog(packet_key(2, b_at, u16::from(b'b')), 2));
    // The worker gets to the value change raised for `b` well after `b`.
    thread::sleep(Duration::from_millis(400));
    harness.send_event(in_dialog(value_change(3, b_at + 1, DIALOG)));
    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    let typed: Vec<(String, Option<u64>)> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Type { value, element, .. } => {
                Some((value.clone(), element.described_after_ms))
            }
            _ => None,
        })
        .collect();
    assert_eq!(typed.len(), 1, "got {events:?}");
    assert_eq!(typed[0].0, "ab", "got {events:?}");
    assert!(
        typed[0].1.is_some_and(|ms| ms < 200),
        "described {:?} ms after the value change",
        typed[0].1
    );
}

/// A field described by focus that reads as a password field from the latest
/// key on (the person ticked "hide"): that key ends the watch, and the value
/// its event carried with a no-password answer is not taken. The value change
/// is the field's masked `type`, and the text is in no action.
#[test]
fn a_field_that_turns_password_while_typed_into_takes_no_carried_value() {
    let (backend, scene, _queries, controls) =
        MovingFocusBackend::with_controls(file_name_field(""), Controls::default());
    controls
        .lock()
        .unwrap()
        .carried
        .push((FIELD_ID, 2, Ev::Text("ab")));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(numbered_in_dialog(
        packet_key(1, now_ms(), u16::from(b'a')),
        1,
    ));
    thread::sleep(Duration::from_millis(150));
    let epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
    {
        let mut scene = scene.lock().unwrap();
        scene.epoch = epoch;
        scene.element.element_type = Some("password".to_string());
        scene.element.text = None;
        scene.element.value = None;
    }
    let mut b = numbered_in_dialog(packet_key(2, now_ms(), u16::from(b'b')), 2);
    b.focus_epoch = epoch;
    harness.send_event(b);
    thread::sleep(Duration::from_millis(150));
    controls.lock().unwrap().latest_keys.insert(DIALOG, 2);
    let ended = controls.lock().unwrap().ended;
    let mut change = in_dialog(value_change(3, now_ms(), DIALOG));
    change.focus_epoch = epoch;
    harness.send_event(change);
    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    assert_eq!(ended, 1, "the password-described key ended the watch");
    let types = type_values_of(&events);
    assert!(!types.is_empty(), "got {events:?}");
    assert!(
        types.iter().all(|value| value == "••••••••"),
        "got {events:?}"
    );
    assert!(!format!("{events:?}").contains("\"ab\""), "got {events:?}");
}

/// The field watched since its first key, re-described as a password field at
/// a later key: that key ends the watch and starts none, and the carried text
/// is in no action.
#[test]
fn a_key_described_as_a_password_field_ends_the_watch_of_its_own_field() {
    let (backend, scene, _, controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    controls
        .lock()
        .unwrap()
        .carried
        .push((FIELD_ID, 3, Ev::Text("ase")));
    let harness = WorkerTestHarness::new(backend);

    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    thread::sleep(Duration::from_millis(150));
    let epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
    scene.lock().unwrap().epoch = epoch;
    {
        let mut controls = controls.lock().unwrap();
        let field = controls.own.get_mut(&FIELD).unwrap();
        field.element_type = Some("password".to_string());
        field.text = None;
        field.value = None;
    }
    for (i, unit) in b"se".iter().copied().enumerate() {
        let number = 2 + i as u64;
        let mut key = numbered_in_field(packet_key(number, t + number, u16::from(unit)), number);
        key.focus_epoch = epoch;
        harness.send_event(key);
    }
    thread::sleep(Duration::from_millis(150));
    let ended = controls.lock().unwrap().ended;
    let mut change = control_value_change(4, t + 4, FIELD);
    change.focus_epoch = epoch;
    harness.send_event(change);
    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    assert_eq!(ended, 1, "the first password-described key ended the watch");
    assert_eq!(controls.lock().unwrap().watched, vec![FIELD_ID.to_string()]);
    assert!(!format!("{events:?}").contains("ase"), "got {events:?}");
}

/// A key that types no text into the field (Backspace) ends the watch and
/// takes none: its own value change is read, not taken from an event.
#[test]
fn a_key_that_types_no_text_ends_the_watch() {
    let (backend, _scene, _queries, controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        field_with_reads(&[("a", 1), ("", 2)]),
    );
    controls
        .lock()
        .unwrap()
        .carried
        .push((FIELD_ID, 2, Ev::Text("x")));
    let harness = WorkerTestHarness::new(backend);
    let t = now_ms();
    harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
    harness.send_event(control_value_change(2, t + 1, FIELD));
    harness.send_event(numbered_in_field(layout_key(3, t + 2, 0x08), 2)); // Backspace
    thread::sleep(Duration::from_millis(150));
    let ended = controls.lock().unwrap().ended;
    harness.send_event(control_value_change(4, t + 3, FIELD));
    thread::sleep(Duration::from_millis(300));
    let events = harness.shutdown();

    assert_eq!(ended, 1, "Backspace ended the watch");
    assert!(
        !type_values_of(&events).contains(&"x".to_string()),
        "got {events:?}"
    );
    assert_eq!(controls.lock().unwrap().value_reads, 2);
}

/// The `type` and `key` actions of a recording, each as one word and its
/// text, in the order they were written.
fn types_and_keys(events: &[ActionEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Type { value, .. } => Some(format!("type {value}")),
            ActionPayload::Key { key, .. } => Some(format!("key {key}")),
            _ => None,
        })
        .collect()
}

#[test]
fn a_key_ahead_of_a_waiting_dead_key_is_written_once_when_its_value_comes_after_the_typing_ends() {
    // X, a dead key, the typing ends (a click), and only then the program
    // reports X's text. The dead key is a key: no character followed it. X is
    // the text of the `type`, and is not written as a key beside it.
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x58)));
    harness.send_event(dead_key(2));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    {
        let mut scene = scene.lock().unwrap();
        scene.element.text = Some("x".to_string());
        scene.element.value = Some("x".to_string());
    }
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["key Dead", "type x"]
    );
}

#[test]
fn a_value_change_of_an_earlier_key_leaves_a_waiting_dead_key_to_be_written() {
    // C, a dead key, then C's value change, then the typing ends. The dead
    // key entered nothing; the value change is C's.
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x43)));
    harness.send_event(dead_key(2));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.text = Some("c".to_string());
        scene.element.value = Some("c".to_string());
    }
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type c", "key Dead"]
    );
}

#[test]
fn a_value_reported_again_behind_a_waiting_dead_key_leaves_it_to_be_written() {
    // C and its value change, a dead key, then the program reports the same
    // value once more, then the typing ends.
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x43)));
    {
        let mut scene = scene.lock().unwrap();
        scene.element.text = Some("c".to_string());
        scene.element.value = Some("c".to_string());
    }
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type c", "key Dead"]
    );
}

/// A dead key as the hook read it for the press itself: the layout asked
/// about the key with the modifiers held (docent#769).
fn dead_key_as_pressed(seq: u64, modifiers: (bool, bool, bool, bool), dead: bool) -> RawEvent {
    key_as_pressed(seq, modifiers, dead.then_some('\u{60}'))
}

/// The same with the accent the layout named for the press: `None` for a key
/// that is no dead key as pressed.
fn key_as_pressed(seq: u64, modifiers: (bool, bool, bool, bool), accent: Option<char>) -> RawEvent {
    use docent_desktop_lib::capture::held_keys::{dead_as_pressed_param, AsPressed};
    let mut key = dead_key(seq);
    key.modifiers = modifiers;
    // The Danish acute key: a dead key with no modifier and with Shift, and
    // `|` with AltGr.
    if accent.is_none() {
        key.key_value = answer_param(Some(LayoutAnswer::Char('|')));
    }
    key.callback_params[3] |= dead_as_pressed_param(Some(match accent {
        Some(accent) => AsPressed::DeadKey {
            accent: accent as u16,
        },
        None => AsPressed::NoDeadKey,
    }));
    key
}

/// Set the value the dialog's field holds.
fn field_holds(scene: &std::sync::Mutex<FocusScene>, value: &str) {
    let mut scene = scene.lock().unwrap();
    scene.element.text = Some(value.to_string());
    scene.element.value = Some(value.to_string());
}

/// A dead key pressed twice: the program enters both accents as characters
/// at the second press. The `type` holds them, and neither press is a `key`
/// beside it (docent#769).
#[test]
fn regression_769_a_dead_key_pressed_twice_is_the_text_the_program_enters() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(900));
    harness.send_event(dead_key(2));
    field_holds(&scene, "\u{b4}\u{b4}");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type \u{b4}\u{b4}"]
    );
}

/// The same where the second press is a key dead with Shift (the grave
/// accent on the Danish acute key): both accents are in the `type`
/// (docent#769).
#[test]
fn regression_769_a_dead_key_and_a_shifted_dead_key_are_the_text_the_program_enters() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(key_as_pressed(
        2,
        (false, true, false, false),
        Some('\u{60}'),
    ));
    field_holds(&scene, "\u{b4}\u{60}");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type \u{b4}\u{60}"]
    );
}

/// A dead key pressed three times: the first two are the text the program
/// entered at the second press, and the third still waits for the key after
/// it. With no such key it is a `key` when the typing ends.
#[test]
fn a_dead_key_pressed_a_third_time_waits_behind_the_text_of_the_first_two() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(2));
    harness.send_event(dead_key(3));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "\u{b4}\u{b4}");
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type \u{b4}\u{b4}", "key Dead"]
    );
}

/// A dead key and then a key that is no typing key, in a program that enters
/// nothing for the two (Tab in a dialog moves the focus): both are keys, in
/// the order pressed, once the wait for a value change is over.
#[test]
fn a_dead_key_and_a_key_that_enters_nothing_are_keys_in_the_order_pressed() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x09)));
    thread::sleep(Duration::from_millis(900));
    let mut written = Vec::new();
    while let Ok(event) = harness.action_rx.try_recv() {
        written.push(event);
    }
    assert_eq!(
        types_and_keys(&written),
        vec!["key Dead", "key Tab"],
        "written at the wait, before the recording stops"
    );
    assert!(types_and_keys(&harness.shutdown()).is_empty());
}

/// The same where the person clicks before the wait is over: the two keys
/// are written ahead of the click, in the order pressed.
#[test]
fn a_dead_key_and_the_key_behind_it_are_written_ahead_of_a_click() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x09)));
    harness.send_event(click_on("Button"));
    let events = harness.shutdown();
    let order: Vec<String> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Key { key, .. } => Some(format!("key {key}")),
            ActionPayload::Click { .. } => Some("click".to_string()),
            _ => None,
        })
        .collect();
    assert_eq!(order, vec!["key Dead", "key Tab", "click"]);
}

/// A dead key waits for the key behind it. A key that is no typing key
/// settles it at once: both are written when that key is pressed, in the
/// order pressed, with no wait for a value of the field.
#[test]
fn a_dead_key_and_the_key_behind_it_are_written_when_that_key_is_pressed() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    assert!(harness.action_rx.try_recv().is_err(), "a dead key waits");
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x25)));
    thread::sleep(Duration::from_millis(150));
    let mut written = Vec::new();
    while let Ok(event) = harness.action_rx.try_recv() {
        written.push(event);
    }
    assert_eq!(types_and_keys(&written), vec!["key Dead", "key ArrowLeft"]);
    assert!(types_and_keys(&harness.shutdown()).is_empty());
}

/// A dead key, a key that is no typing key, and a value that holds no more
/// of the accent than before (the program took the key and dropped the
/// accent): the same two keys, and no `type` for what the key behind the
/// dead key entered by itself (its tab character).
#[test]
fn a_dead_key_and_the_key_behind_it_are_keys_where_the_program_drops_the_accent() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x43)));
    field_holds(&scene, "c");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    harness.send_event(in_dialog(layout_key(4, now_ms(), 0x09)));
    field_holds(&scene, "c\t");
    harness.send_event(in_dialog(value_change(5, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type c", "key Dead", "key Tab"]
    );
}

/// Typing `c`, then a key that is no typing key whose own text the program
/// enters in the field (`after`), and then `more` typed (`""` for none).
fn typed_then_key_with_its_own_text(vk: u32, after: &str, more: &str) -> Vec<String> {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x43)));
    field_holds(&scene, "c");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(3, now_ms(), vk)));
    field_holds(&scene, after);
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    let mut seq = 4;
    let mut held = after.to_string();
    for character in more.chars() {
        seq += 1;
        harness.send_event(in_dialog(layout_key(
            seq,
            now_ms(),
            character.to_ascii_uppercase() as u32,
        )));
        held.push(character);
        field_holds(&scene, &held);
        seq += 1;
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
    }
    thread::sleep(Duration::from_millis(900));
    types_and_keys(&harness.shutdown())
}

// Regression: #1116 — a Tab pressed in Notepad after typing was written as
// its `key` and again as a second `type` holding the text and the tab
// character the key entered by itself.
// https://github.com/Arsarneq/docent/issues/1116
#[test]
fn regression_1116_a_tab_that_enters_a_tab_character_is_its_key_and_no_type() {
    assert_eq!(
        typed_then_key_with_its_own_text(0x09, "c\t", ""),
        vec!["type c", "key Tab"]
    );
}

// Regression: #1116 — the same for Enter and the line break it enters in a
// field of several lines.
// https://github.com/Arsarneq/docent/issues/1116
#[test]
fn regression_1116_an_enter_that_enters_a_line_break_is_its_key_and_no_type() {
    assert_eq!(
        typed_then_key_with_its_own_text(0x0D, "c\r\n", ""),
        vec!["type c", "key Enter"]
    );
}

/// Text typed after a Tab that entered its tab character is the field's
/// `type`, holding the field's whole value.
#[test]
fn text_typed_after_a_tab_that_entered_its_tab_character_is_the_whole_value() {
    assert_eq!(
        typed_then_key_with_its_own_text(0x09, "c\t", "d"),
        vec!["type c", "key Tab", "type c\td"]
    );
}

/// A Tab whose change of the field is more than its own text (it replaced
/// the text selected) is its `key` and the field's `type`: the key does not
/// state what it replaced.
#[test]
fn a_tab_that_replaced_the_text_selected_is_its_key_and_the_type() {
    assert_eq!(
        typed_then_key_with_its_own_text(0x09, "\t", ""),
        vec!["type c", "key Tab", "type \t"]
    );
}

/// An Enter pressed first in a field that held text before any typing there:
/// its line break is its effect and no `type`, the field's text before it
/// being read at the press.
#[test]
fn an_enter_pressed_first_in_a_field_holding_text_is_its_key_and_no_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field("abc"));
    field_holds(&scene, "abc");
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x0D)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "abc\r\n");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    assert_eq!(types_and_keys(&harness.shutdown()), vec!["key Enter"]);
}

/// An Enter pressed first in a field that gives its empty value: its line
/// break is its effect and no `type`.
#[test]
fn an_enter_pressed_first_in_an_empty_field_is_its_key_and_no_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    field_holds(&scene, "");
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x0D)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "\r\n");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    assert_eq!(types_and_keys(&harness.shutdown()), vec!["key Enter"]);
}

/// A key read after the program took it: the text the field was read to hold
/// at the key already holds the key's own text, and the value that comes is
/// the same. The text before the key is that value less the key's own text.
fn key_read_after_the_program_took_it(vk: u32, held: &str) -> Vec<String> {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    field_holds(&scene, held);
    harness.send_event(in_dialog(layout_key(1, now_ms(), vk)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    types_and_keys(&harness.shutdown())
}

// Regression: #1147 — on the real Notepad the key's element is read after the
// program took the Enter, so the field already held the line break at the
// read and the value that came was the same.
// https://github.com/Arsarneq/docent/issues/1147
#[test]
fn regression_1147_an_enter_read_after_the_program_took_it_is_its_key_and_no_type() {
    assert_eq!(
        key_read_after_the_program_took_it(0x0D, "\r\n"),
        vec!["key Enter"]
    );
}

/// The same for a Tab and its tab character.
#[test]
fn a_tab_read_after_the_program_took_it_is_its_key_and_no_type() {
    assert_eq!(
        key_read_after_the_program_took_it(0x09, "\t"),
        vec!["key Tab"]
    );
}

/// A value that ends in two tab characters holds more than the key's own
/// text: the field's `type`.
#[test]
fn a_tab_read_after_the_program_took_it_holding_two_tabs_is_its_key_and_the_type() {
    assert_eq!(
        key_read_after_the_program_took_it(0x09, "x\t\t"),
        vec!["key Tab", "type x\t\t"]
    );
}

/// The same in a field that held text before the Enter.
#[test]
fn an_enter_read_after_the_program_took_it_in_a_field_holding_text_is_its_key_and_no_type() {
    assert_eq!(
        key_read_after_the_program_took_it(0x0D, "abc\r\n"),
        vec!["key Enter"]
    );
}

/// A field that gained two tab characters for one Tab: more than the key's
/// own text, so the field's `type`.
#[test]
fn a_tab_that_entered_two_tab_characters_is_its_key_and_the_type() {
    assert_eq!(
        typed_then_key_with_its_own_text(0x09, "c\t\t", ""),
        vec!["type c", "key Tab", "type c\t\t"]
    );
}

/// A field that held the accent already: the file is the same whether the
/// value after the dead key and Tab holds one more of it or as many as
/// before.
#[test]
fn a_dead_key_and_the_key_behind_it_are_keys_whatever_the_field_gained() {
    for after in ["\u{b4}\u{b4}\t", "\u{b4}\t"] {
        let (backend, scene, _) = MovingFocusBackend::new(file_name_field("\u{b4}"));
        field_holds(&scene, "\u{b4}");
        let harness = WorkerTestHarness::new(backend);
        harness.send_event(dead_key(1));
        thread::sleep(Duration::from_millis(150));
        harness.send_event(in_dialog(layout_key(2, now_ms(), 0x09)));
        field_holds(&scene, after);
        harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(900));
        assert_eq!(
            types_and_keys(&harness.shutdown()),
            vec!["key Dead", "key Tab"],
            "{after:?}"
        );
    }
}

// Regression: #773 — a dead key, ArrowLeft and the dead key again: the
// program entered both accents at the second dead key, and the file held
// the dead keys as keys and a `type` with their accents beside them.
// https://github.com/Arsarneq/docent/issues/773
#[test]
fn regression_773_a_dead_key_behind_a_dead_key_that_is_a_key_is_a_key_whatever_the_program_enters()
{
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
    field_holds(&scene, "a");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(4, now_ms(), 0x25)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(5));
    field_holds(&scene, "\u{b4}\u{b4}a");
    harness.send_event(in_dialog(value_change(6, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type a", "key Dead", "key ArrowLeft", "key Dead"]
    );
}

/// What the program entered at that second dead key leaves no accent
/// waiting, so a dead key pressed twice after it is the text the program
/// enters, as anywhere (desktop capture DCP-17).
#[test]
fn a_dead_key_pressed_twice_behind_a_dead_key_that_took_the_waiting_accent_is_text() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x25)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    field_holds(&scene, "\u{b4}\u{b4}");
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(5));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(6));
    field_holds(&scene, "\u{b4}\u{b4}\u{b4}\u{b4}");
    harness.send_event(in_dialog(value_change(7, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec![
            "key Dead",
            "key ArrowLeft",
            "key Dead",
            "type \u{b4}\u{b4}\u{b4}\u{b4}"
        ]
    );
}

/// Only what the program enters of the accent and of the key's own text is
/// the two keys' effect. Text that comes into the field behind them by
/// another way (a panel that inserts a character) is the field's `type`.
#[test]
fn text_that_comes_behind_a_dead_key_and_the_key_behind_it_by_no_key_is_a_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x25)));
    thread::sleep(Duration::from_millis(150));
    field_holds(&scene, "X");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["key Dead", "key ArrowLeft", "type X"]
    );
}

/// A key behind a dead key that takes text out of the field (Backspace), and
/// a key pressed after the two that does (Delete): the value behind it is
/// written as behind any key that enters no text (DCP-9), since it is not
/// the accent or the key's own text entered.
#[test]
fn a_value_that_lost_text_behind_a_dead_key_and_the_key_behind_it_is_a_type() {
    for (keys, expected) in [
        (
            vec![0x08u32],
            vec!["type ab", "key Dead", "key Backspace", "type a"],
        ),
        (
            vec![0x25, 0x2E],
            vec![
                "type ab",
                "key Dead",
                "key ArrowLeft",
                "key Delete",
                "type a",
            ],
        ),
    ] {
        let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
        let harness = WorkerTestHarness::new(backend);
        harness.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
        harness.send_event(in_dialog(layout_key(2, now_ms(), 0x42)));
        field_holds(&scene, "ab");
        harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(150));
        harness.send_event(dead_key(4));
        thread::sleep(Duration::from_millis(150));
        let mut seq = 5;
        for vk in keys {
            harness.send_event(in_dialog(layout_key(seq, now_ms(), vk)));
            seq += 1;
            thread::sleep(Duration::from_millis(150));
        }
        field_holds(&scene, "a");
        harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(900));
        harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
        assert_eq!(types_and_keys(&harness.shutdown()), expected);
    }
}

/// An Enter pressed after the key behind the dead key: its line break is its
/// own effect too, as behind any key that enters text by itself (DCP-9), and
/// no `type`.
#[test]
fn the_text_of_a_key_pressed_after_the_key_behind_a_dead_key_is_its_own_effect() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x0D)));
    field_holds(&scene, "\u{b4}\r\n");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(4, now_ms(), 0x0D)));
    field_holds(&scene, "\u{b4}\r\n\r\n");
    harness.send_event(in_dialog(value_change(5, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["key Dead", "key Enter", "key Enter"]
    );
}

/// Behind a dead key and an arrow, a dead key written at the end of the
/// typing, and then a dead key at which the program enters both accents:
/// that last one is alone when the text comes, so it is a key and the text
/// is no `type`.
#[test]
fn a_dead_key_behind_one_written_at_the_end_of_the_typing_is_a_key_where_accents_waited() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
    field_holds(&scene, "a");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(4, now_ms(), 0x25)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(5));
    thread::sleep(Duration::from_millis(150));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(6));
    field_holds(&scene, "\u{b4}\u{b4}a");
    harness.send_event(in_dialog(value_change(7, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec![
            "type a",
            "key Dead",
            "key ArrowLeft",
            "key Dead",
            "key Dead"
        ]
    );
}

/// Two dead keys pressed behind a dead key and Enter are a dead key pressed
/// twice: the text the program enters at the second is the field's `type`.
#[test]
fn two_dead_keys_behind_a_dead_key_and_the_key_behind_it_are_text() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x0D)));
    field_holds(&scene, "\u{b4}\r\n");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(4));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(5));
    field_holds(&scene, "\u{b4}\r\n\u{b4}\u{b4}");
    harness.send_event(in_dialog(value_change(6, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["key Dead", "key Enter", "type \u{b4}\r\n\u{b4}\u{b4}"]
    );
}

/// A dead key written as a key because the typing ended makes nothing of the
/// dead key pressed next: what the program enters at that one is the field's
/// `type`, as for a dead key pressed twice.
#[test]
fn a_dead_key_written_at_the_end_of_the_typing_leaves_the_next_dead_key_to_the_text_entered() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
    field_holds(&scene, "a");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    thread::sleep(Duration::from_millis(150));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(4));
    field_holds(&scene, "a\u{b4}\u{b4}");
    harness.send_event(in_dialog(value_change(5, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type a", "key Dead", "type a\u{b4}\u{b4}"]
    );
}

/// In a password field nothing of this applies: a dead key there is the
/// field's masked `type` as any key that enters text, never a `key`, and no
/// accent is in the file (DCP-9, DCP-11).
#[test]
fn a_dead_key_and_enter_in_a_password_field_write_no_key_for_the_dead_key() {
    let (backend, _scene, _) = MovingFocusBackend::new(password_field());
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x0D)));
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    let events = harness.shutdown();
    assert!(!format!("{events:?}").contains('\u{b4}'), "got {events:?}");
    assert_eq!(
        types_and_keys(&events),
        vec![
            "type \u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}",
            "key Enter"
        ],
        "got {events:?}"
    );
}

/// A dead key pressed twice where the field gained no accent: two keys.
#[test]
fn a_dead_key_pressed_twice_is_two_keys_where_the_field_gained_no_accent() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
    field_holds(&scene, "a");
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(4));
    harness.send_event(in_dialog(value_change(5, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type a", "key Dead", "key Dead"]
    );
}

/// The hand run of #773 on Windows: `a`, `b`, the dead key, ArrowLeft, the
/// dead key and at once `x`, the field's value read only after the `x`. The
/// field gained both accents, so the second dead key took the accent that
/// waited and is a key; `x` is the text typed behind it.
#[test]
fn regression_773_a_character_key_pressed_before_the_value_of_the_second_dead_key_is_read() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x42)));
    field_holds(&scene, "ab");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(4));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(5, now_ms(), 0x25)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(6));
    harness.send_event(in_dialog(layout_key(7, now_ms(), 0x58)));
    field_holds(&scene, "a\u{b4}\u{b4}xb");
    harness.send_event(in_dialog(value_change(8, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec![
            "type ab",
            "key Dead",
            "key ArrowLeft",
            "key Dead",
            "type a\u{b4}\u{b4}xb"
        ]
    );
}

/// The same keys in a program that dropped the first accent at the arrow:
/// the field gained one accent, entered with the `x`, so the second dead key
/// is text as a dead key before a character key is anywhere.
#[test]
fn a_dead_key_and_a_character_key_are_text_where_no_accent_waited_behind_the_keys() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x42)));
    field_holds(&scene, "ab");
    harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(4));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(5, now_ms(), 0x25)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(6));
    harness.send_event(in_dialog(layout_key(7, now_ms(), 0x58)));
    field_holds(&scene, "a\u{b4}xb");
    harness.send_event(in_dialog(value_change(8, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type ab", "key Dead", "key ArrowLeft", "type a\u{b4}xb"]
    );
}

/// `a`, `b`, a dead key, ArrowLeft, the dead key and `x` in a field read
/// through its control, with the field's value as `reads` give it at each
/// key's number. The value change of the second dead key is taken up before
/// the `x` where `before_x`, and behind it otherwise; one more follows.
fn dead_key_arrow_dead_key_and_a_character(
    reads: &[(&'static str, u64)],
    before_x: bool,
) -> Vec<String> {
    let dead_in_field = |seq: u64, number: u64| {
        let mut dead = dead_key(seq);
        dead.callback_params[1] = FIELD;
        numbered_in_field(dead, number)
    };
    let (backend, _scene, _queue, _controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_with_reads(reads));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(numbered_in_field(layout_key(1, now_ms(), 0x41), 1));
    harness.send_event(control_value_change(2, now_ms(), FIELD));
    harness.send_event(numbered_in_field(layout_key(3, now_ms(), 0x42), 2));
    harness.send_event(control_value_change(4, now_ms(), FIELD));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_in_field(5, 3));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(numbered_in_field(layout_key(6, now_ms(), 0x25), 4));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_in_field(7, 5));
    let x = numbered_in_field(layout_key(9, now_ms(), 0x58), 6);
    if before_x {
        harness.send_event(control_value_change(8, now_ms(), FIELD));
        harness.send_event(x);
    } else {
        harness.send_event(x);
        harness.send_event(control_value_change(8, now_ms(), FIELD));
    }
    harness.send_event(control_value_change(10, now_ms(), FIELD));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    types_and_keys(&harness.shutdown())
}

/// The value change of the second dead key is read only after the `x` was
/// dispatched, so its value is not taken; the value read in time behind it
/// still shows that dead key's accent beside the one that waited, and the
/// dead key is a key ahead of the `type`.
#[test]
fn regression_773_the_value_of_the_second_dead_key_read_after_the_character_key_was_dispatched() {
    assert_eq!(
        dead_key_arrow_dead_key_and_a_character(
            &[
                ("a", 1),
                ("ab", 2),
                ("ab", 3),
                ("ab", 5),
                ("a\u{b4}\u{b4}b", 6),
                ("a\u{b4}\u{b4}xb", 6)
            ],
            true
        ),
        vec![
            "type ab",
            "key Dead",
            "key ArrowLeft",
            "key Dead",
            "type a\u{b4}\u{b4}xb"
        ]
    );
}

/// The program is ahead of the reader: the field read at the second dead
/// key's press already holds what the program entered at it. What the field
/// gained is counted from before the first dead key, so the second is a key
/// all the same.
#[test]
fn regression_773_the_field_read_at_the_second_dead_key_already_holds_its_accents() {
    assert_eq!(
        dead_key_arrow_dead_key_and_a_character(
            &[
                ("a", 1),
                ("ab", 2),
                ("ab", 3),
                ("a\u{b4}\u{b4}b", 5),
                ("a\u{b4}\u{b4}b", 6),
                ("a\u{b4}\u{b4}xb", 6)
            ],
            false
        ),
        vec![
            "type ab",
            "key Dead",
            "key ArrowLeft",
            "key Dead",
            "type a\u{b4}\u{b4}xb"
        ]
    );
}

/// Text typed in the field after such keys is its `type` as before, holding
/// the field's whole value, and a dead key pressed twice after it is text
/// again.
#[test]
fn text_typed_behind_a_dead_key_and_the_key_behind_it_is_its_type() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(dead_key(1));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(2, now_ms(), 0x25)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(in_dialog(layout_key(3, now_ms(), 0x58)));
    field_holds(&scene, "x");
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.send_event(dead_key(5));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(6));
    field_holds(&scene, "x\u{b4}\u{b4}");
    harness.send_event(in_dialog(value_change(7, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["key Dead", "key ArrowLeft", "type x\u{b4}\u{b4}"]
    );
}

#[test]
fn a_key_that_is_dead_only_unshifted_is_no_dead_key_when_pressed_with_shift() {
    // The layout marks the key as dead for the press with no modifier. With
    // Shift it enters a character of its own (the German `^` key enters `°`),
    // so its value change makes it text and it is not written as a key. This
    // holds where the hook asked about the press (and was told it is not
    // dead) and where it could not ask.
    for asked in [true, false] {
        let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
        let harness = WorkerTestHarness::new(backend);
        let key = if asked {
            dead_key_as_pressed(1, (false, true, false, false), false)
        } else {
            let mut key = dead_key(1);
            key.modifiers = (false, true, false, false);
            key
        };
        harness.send_event(key);
        {
            let mut scene = scene.lock().unwrap();
            scene.element.text = Some("\u{b0}".to_string());
            scene.element.value = Some("\u{b0}".to_string());
        }
        harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
        thread::sleep(Duration::from_millis(900));
        harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
        assert_eq!(
            types_and_keys(&harness.shutdown()),
            vec!["type \u{b0}"],
            "asked: {asked}"
        );
    }
}

/// A field a program made a password field after it was described shows in
/// the block as a masked field does: its value change fills no value step,
/// since the ask whether it is a password field is timed with the read it
/// spares.
#[test]
fn a_field_that_answers_it_is_a_password_field_fills_no_value_step() {
    let controls = Controls {
        password: vec![FIELD],
        ..field_with_reads(&[("s", 1)])
    };
    let (backend, _scene, _queries, _controls) =
        MovingFocusBackend::with_controls(save_button_focused(), controls);
    let block = block_of(backend, |harness| {
        let t = now_ms();
        harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b's')), 1));
        harness.send_event(control_value_change(2, t + 1, FIELD));
    });
    let value = block
        .lines()
        .find(|l| l.starts_with("capture-timings value-change value "));
    assert!(value.is_some_and(|l| l.ends_with(" -")), "{block:?}");
    let total = block
        .lines()
        .find(|l| l.starts_with("capture-timings value-change total "));
    assert!(total.is_some_and(|l| !l.ends_with(" -")), "{block:?}");
}

/// A key that is dead with Shift or with AltGr held (the Danish acute key
/// with Shift is the grave accent, the diaeresis key with AltGr the tilde) is
/// a dead key as much as with no modifier: it waits for the key after it
/// however long the person takes, and is part of that key's text, with no
/// `key` beside it (docent#769).
#[test]
fn regression_769_a_key_dead_with_shift_or_altgr_is_text_when_the_next_key_enters_text() {
    for (name, modifiers, text) in [
        ("Shift", (false, true, false, false), "\u{e8}"),
        ("AltGr", (true, false, true, false), "\u{f1}"),
    ] {
        let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
        let harness = WorkerTestHarness::new(backend);

        harness.send_event(dead_key_as_pressed(1, modifiers, true));
        thread::sleep(Duration::from_millis(900));
        harness.send_event(in_dialog(layout_key(2, now_ms(), 0x45)));
        {
            let mut scene = scene.lock().unwrap();
            scene.element.text = Some(text.to_string());
            scene.element.value = Some(text.to_string());
        }
        harness.send_event(in_dialog(value_change(3, now_ms(), DIALOG)));

        thread::sleep(Duration::from_millis(900));
        assert_eq!(
            types_and_keys(&harness.shutdown()),
            vec![format!("type {text}")],
            "{name}"
        );
    }
}

/// A key the layout marks dead with no modifier, pressed with a modifier that
/// makes it an ordinary character (the Danish acute key with AltGr enters
/// `|`), is no dead key: with no value change it is written as a `key` after
/// the wait, not held for the key after it (docent#769).
#[test]
fn regression_769_a_key_not_dead_as_pressed_is_an_ordinary_key() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);

    harness.send_event(dead_key_as_pressed(1, (true, false, true, false), false));
    thread::sleep(Duration::from_millis(900));
    let written_at_the_wait = types_and_keys(&harness.shutdown());
    assert_eq!(written_at_the_wait, vec!["key |"]);
}

#[test]
fn a_key_that_took_no_text_is_written_ahead_of_the_dead_key_behind_it_when_the_typing_ends() {
    // X and a dead key in a control that reports no value change, a pause
    // longer than the wait, then the typing ends (a click). Both are keys,
    // written in the order they were pressed, and before what ended the
    // typing.
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x58)));
    harness.send_event(dead_key(2));
    thread::sleep(Duration::from_millis(900));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    thread::sleep(Duration::from_millis(30));
    assert_eq!(
        types_and_keys(&harness.drain_actions()),
        vec!["key x", "key Dead"]
    );
    harness.shutdown();
}

#[test]
fn a_value_reported_again_while_only_a_dead_key_waits_is_no_second_type() {
    // C and its value, a dead key, a value change that gives no value (no
    // `type`: the pending one stays pending), and then the program reports the
    // field's value once more. Only the dead key is buffered, and it enters
    // nothing, so the report is a repeat and no text typed over itself.
    let set_value = |scene: &Arc<Mutex<FocusScene>>, value: Option<&str>| {
        let mut scene = scene.lock().unwrap();
        scene.element.text = value.map(str::to_string);
        scene.element.value = value.map(str::to_string);
    };
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::new(backend);
    harness.send_event(in_dialog(layout_key(1, now_ms(), 0x43)));
    set_value(&scene, Some("c"));
    harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.send_event(dead_key(3));
    set_value(&scene, None);
    harness.send_event(in_dialog(value_change(4, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    set_value(&scene, Some("c"));
    harness.send_event(in_dialog(value_change(5, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(150));
    harness.event_tx.send(WorkerMessage::EndTyping).unwrap();
    assert_eq!(
        types_and_keys(&harness.shutdown()),
        vec!["type c", "key Dead"]
    );
}

// ---------------------------------------------------------------------------
// Capture timings (the switch that keeps the longest durations)
// ---------------------------------------------------------------------------

/// The words a block of capture timings may hold beside numbers and the
/// placeholder, written out here as the oracle the block is held to.
const TIMING_WORDS: &[&str] = &[
    "capture-timings",
    "key-hook",
    "key",
    "value-change",
    "look-ahead",
    "input-method-window",
    "open-status",
    "conversion-mode",
    "window",
    "settle",
    "settle-focus-count",
    "settle-foreground",
    "settle-focused-control",
    "settle-title",
    "settle-nature",
    "settle-describe",
    "describe",
    "name",
    "modifiers",
    "held",
    "languages",
    "buffers",
    "value",
    "focus-count",
    "focused-control",
    "root",
    "process",
    "answer",
    "title",
    "total",
    "described",
    "skipped",
    "no-focus-count",
    "no-focused-control",
    "known",
    "own-process",
    "no-answer",
    "gone",
];

/// Whether a token is a duration or a count: digits, and at most one dot
/// between digits.
fn is_number_token(token: &str) -> bool {
    let mut parts = token.split('.');
    let whole = parts.next().unwrap_or("");
    let tenths = parts.next();
    parts.next().is_none()
        && !whole.is_empty()
        && whole.chars().all(|c| c.is_ascii_digit())
        && tenths.is_none_or(|t| !t.is_empty() && t.chars().all(|c| c.is_ascii_digit()))
}

/// The words naming a subject, a step and a look's ending in a block of
/// capture timings.
const TIMING_SUBJECTS: &[&str] = &["key-hook", "key", "value-change", "look-ahead"];
const TIMING_SKIP_REASONS: &[&str] = &[
    "no-focus-count",
    "no-focused-control",
    "known",
    "own-process",
    "no-answer",
    "gone",
];

/// Holds `block` to its line format: a step line is
/// `capture-timings <subject> <step> <ms or ->`, a look line is
/// `capture-timings look-ahead described <count>` or
/// `capture-timings look-ahead skipped <reason> <count>`, and nothing else.
fn assert_block_closed(block: &str) {
    let is_count = |t: &str| !t.is_empty() && t.chars().all(|c| c.is_ascii_digit());
    for line in block.lines() {
        let tokens: Vec<&str> = line.split(' ').collect();
        let well_formed = match tokens.as_slice() {
            ["capture-timings", "look-ahead", "described", count] => is_count(count),
            ["capture-timings", "look-ahead", "skipped", reason, count] => {
                TIMING_SKIP_REASONS.contains(reason) && is_count(count)
            }
            ["capture-timings", subject, step, value] => {
                TIMING_SUBJECTS.contains(subject)
                    && TIMING_WORDS.contains(step)
                    && !TIMING_SUBJECTS.contains(step)
                    && !["capture-timings", "described", "skipped"].contains(step)
                    && !TIMING_SKIP_REASONS.contains(step)
                    && (is_number_token(value) || *value == "-")
            }
            _ => false,
        };
        assert!(well_formed, "{line:?} is no line of the block's format");
    }
}

/// `block`, held to its line format, with every number made `0`: what is
/// left is its shape.
fn shape_of(block: &str) -> String {
    assert_block_closed(block);
    block
        .lines()
        .map(|line| {
            line.split(' ')
                .map(|t| if is_number_token(t) { "0" } else { t })
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// `block` with every number and placeholder left out: its labels.
fn labels_of(block: &str) -> String {
    block
        .lines()
        .map(|line| {
            line.split(' ')
                .filter(|t| !is_number_token(t) && *t != "-")
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Runs a typing worker on `backend` with timings kept as `on` says and
/// written to a channel, has `drive` send it messages, and stops it. Returns
/// what was written while the worker ran, and what was written when the
/// capture stopped.
fn timed_capture(
    on: bool,
    backend: impl AccessibilityBackend,
    drive: impl FnOnce(&WorkerTestHarness),
) -> (Vec<String>, Vec<String>, Vec<ActionEvent>) {
    use docent_desktop_lib::capture::timing_lines::Timings;
    let (tx, rx) = mpsc::channel();
    let timings = Timings::sending_to(on, tx);
    let harness = WorkerTestHarness::timed(backend, timings.clone());
    drive(&harness);
    thread::sleep(Duration::from_millis(300));
    let actions = harness.shutdown();
    let while_running = rx.try_iter().collect();
    timings.write_block();
    (while_running, rx.try_iter().collect(), actions)
}

/// The one block written when a capture on `backend` of `drive` stopped.
fn block_of(backend: impl AccessibilityBackend, drive: impl FnOnce(&WorkerTestHarness)) -> String {
    let (_, mut at_stop, _) = timed_capture(true, backend, drive);
    assert_eq!(at_stop.len(), 1, "one block at the stop, got {at_stop:?}");
    at_stop.remove(0)
}

/// The kind of field typed into.
#[derive(Clone, Copy, Debug)]
enum TypedField {
    /// A normal edit field.
    Edit,
    /// A field the recording masks.
    Masked,
    /// A field that cannot be described.
    Undescribed,
}

/// How the worker finds the field's element.
#[derive(Clone, Copy, Debug)]
enum TypedPath {
    /// By asking for the focused element.
    Focus,
    /// By the control the key was pressed in.
    Control,
}

/// The dialog's file-name field as `field` makes it.
fn typed_field_element(field: TypedField) -> ElementDescription {
    let mut element = scene_element("Edit", "Dialog > Edit:File name", Some(""));
    if matches!(field, TypedField::Masked) {
        element.element_type = Some("password".to_string());
    }
    element
}

/// What is typed: how many characters, each behind a Shift press where
/// `shifted`, after a dead key where `dead`, then Enter where `enter`.
#[derive(Clone, Copy, Debug)]
struct Typed {
    characters: u64,
    shifted: bool,
    dead: bool,
    enter: bool,
}

/// The one block written when `typed` was typed into `field`, found by
/// `path`, each key followed by the value change it caused.
fn typing_block(field: TypedField, path: TypedPath, typed: Typed) -> String {
    let undescribed = matches!(field, TypedField::Undescribed);
    let mut backend = match path {
        TypedPath::Focus => {
            MovingFocusBackend::new(FocusScene {
                epoch: 1,
                foreground: DIALOG,
                element: typed_field_element(field),
            })
            .0
        }
        TypedPath::Control => {
            let own = if undescribed {
                HashMap::new()
            } else {
                HashMap::from([(FIELD, typed_field_element(field))])
            };
            MovingFocusBackend::with_controls(
                save_button_focused(),
                Controls {
                    focused: FIELD,
                    own,
                    ..Default::default()
                },
            )
            .0
        }
    };
    backend.fails = undescribed;
    let in_place = move |raw: RawEvent| match path {
        TypedPath::Focus => in_dialog(raw),
        TypedPath::Control => in_field(raw),
    };
    let change = move |seq: u64, t: u64| match path {
        TypedPath::Focus => in_dialog(value_change(seq, t, DIALOG)),
        TypedPath::Control => control_value_change(seq, t, FIELD),
    };
    block_of(backend, |harness| {
        let t = now_ms();
        let mut seq = 0;
        if typed.dead {
            seq += 1;
            let mut dead = dead_key(seq);
            if matches!(path, TypedPath::Control) {
                dead.callback_params[1] = FIELD;
            }
            harness.send_event(dead);
        }
        for i in 0..typed.characters {
            if typed.shifted {
                seq += 1;
                harness.send_event(in_place(layout_key(seq, t + seq, 0x10))); // Shift
            }
            seq += 1;
            let mut key = layout_key(seq, t + seq, 0x41 + i as u32);
            if typed.shifted {
                key.modifiers = (false, true, false, false);
            }
            harness.send_event(in_place(key));
            seq += 1;
            harness.send_event(change(seq, t + seq));
        }
        if typed.enter {
            seq += 1;
            harness.send_event(in_place(layout_key(seq, t + seq, 0x0D))); // Enter
        }
    })
}

/// With the switch on nothing is written while the capture runs, and one
/// block is written when it stops.
#[test]
fn with_the_timing_switch_on_one_block_is_written_when_the_capture_stops() {
    let gate = closed_gate();
    open_gate(&gate);
    let (while_running, at_stop, _) =
        timed_capture(true, TypingBackend::edit(&gate, "ab"), |harness| {
            harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
            let t = now_ms();
            harness.send_event(layout_key(1, t, 0x41));
            harness.send_event(layout_key(2, t + 1, 0x42));
            harness.send_event(value_change(3, t + 5, 1234));
            harness.send_event(layout_key(4, t + 6, 0x0D)); // Enter
        });
    assert_eq!(
        while_running,
        Vec::<String>::new(),
        "nothing is written while the capture runs"
    );
    assert_eq!(at_stop.len(), 1, "one block at the stop, got {at_stop:?}");
}

/// A line with a token more than its format, a count among them, fails the
/// format check and so every shape.
#[test]
fn a_timing_line_with_a_count_fails_the_block_checks() {
    let lines = [
        "capture-timings key settle 0.0 3",
        "capture-timings key settle 3 0.0",
        "capture-timings look-ahead described 1 2",
        "capture-timings look-ahead skipped gone 1 2",
        "capture-timings key described 1",
        "capture-timings key settle",
    ];
    for line in lines {
        let closed = std::panic::catch_unwind(|| assert_block_closed(line));
        assert!(closed.is_err(), "{line:?} passes the format check");
        let shaped = std::panic::catch_unwind(|| shape_of(line));
        assert!(shaped.is_err(), "{line:?} has a shape");
    }
    assert_block_closed(
        "capture-timings key settle 0.0\ncapture-timings look-ahead skipped gone 1",
    );
}

/// Typing one character or four, with or without Shift and a dead key, gives
/// the same block for each field and each path: a normal edit field, a
/// masked field and a field that cannot be described, each found by its
/// control and by the focus. A step shows only whether it was taken at all,
/// never how many times or for what.
#[test]
fn the_timing_block_has_one_shape_whatever_was_typed_into_any_field() {
    let typings = [
        Typed {
            characters: 1,
            shifted: false,
            dead: false,
            enter: true,
        },
        Typed {
            characters: 4,
            shifted: false,
            dead: false,
            enter: true,
        },
        Typed {
            characters: 1,
            shifted: true,
            dead: false,
            enter: true,
        },
        Typed {
            characters: 4,
            shifted: true,
            dead: false,
            enter: true,
        },
        Typed {
            characters: 1,
            shifted: false,
            dead: true,
            enter: true,
        },
        Typed {
            characters: 4,
            shifted: true,
            dead: true,
            enter: true,
        },
    ];
    for field in [
        TypedField::Edit,
        TypedField::Masked,
        TypedField::Undescribed,
    ] {
        for path in [TypedPath::Focus, TypedPath::Control] {
            let first = shape_of(&typing_block(field, path, typings[0]));
            for typed in &typings[1..] {
                assert_eq!(
                    shape_of(&typing_block(field, path, *typed)),
                    first,
                    "{field:?} by {path:?}, {typed:?}"
                );
            }
        }
    }
}

/// Every key and value change typed is measured, in a masked field as in
/// any other.
#[test]
fn keys_and_value_changes_typed_into_a_masked_field_are_measured() {
    for path in [TypedPath::Focus, TypedPath::Control] {
        let typed = Typed {
            characters: 2,
            shifted: false,
            dead: false,
            enter: false,
        };
        let block = typing_block(TypedField::Masked, path, typed);
        for subject in ["key", "value-change"] {
            let label = format!("capture-timings {subject} total ");
            let total = block.lines().find(|l| l.starts_with(&label));
            assert!(
                total.is_some_and(|l| !l.ends_with(" -")),
                "{subject} by {path:?}: {block:?}"
            );
        }
    }
}

/// A press of Shift, Ctrl or Alt that is not written is not measured.
#[test]
fn a_press_of_shift_ctrl_or_alt_that_is_not_written_is_not_measured() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let block = block_of(backend, |harness| {
        let t = now_ms();
        for (i, code) in [0x10, 0x11, 0x12, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5]
            .into_iter()
            .enumerate()
        {
            harness.send_event(in_dialog(layout_key(i as u64 + 1, t + i as u64, code)));
        }
    });
    for line in block
        .lines()
        .filter(|l| l.starts_with("capture-timings key "))
    {
        assert!(line.ends_with(" -"), "{line:?} of {block:?}");
    }
}

/// A value read after a later key of its window was dispatched is not taken,
/// and its value change is measured all the same: a slow read shows.
#[test]
fn a_value_change_read_too_late_in_an_edit_field_is_measured() {
    let (backend, _scene, _queries, _controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_with_reads(&[("a", 2)]));
    let block = block_of(backend, |harness| {
        let t = now_ms();
        harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
        harness.send_event(control_value_change(2, t + 1, FIELD));
    });
    for step in ["value", "total"] {
        let label = format!("capture-timings value-change {step} ");
        let line = block.lines().find(|l| l.starts_with(&label));
        assert!(
            line.is_some_and(|l| !l.ends_with(" -")),
            "{step} measured: {block:?}"
        );
    }
}

/// A capture whose value reads were all overtaken by a later key gives the
/// block of one whose reads all came in time: a late read shows nowhere.
#[test]
fn late_reads_and_reads_in_time_give_one_shape() {
    let block = |latest_key: u64| {
        let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
            save_button_focused(),
            field_with_reads(&[("a", latest_key)]),
        );
        block_of(backend, |harness| {
            let t = now_ms();
            harness.send_event(numbered_in_field(packet_key(1, t, u16::from(b'a')), 1));
            harness.send_event(control_value_change(2, t + 1, FIELD));
        })
    };
    assert_eq!(shape_of(&block(2)), shape_of(&block(1)));
}

/// The lines of the block for the steps of keys, or of value changes,
/// filled where one was measured.
fn steps_filled(block: &str, subject: &str) -> Vec<bool> {
    let prefix = format!("capture-timings {subject} ");
    block
        .lines()
        .filter(|l| l.starts_with(&prefix))
        .map(|l| !l.ends_with(" -"))
        .collect()
}

/// Whether a key and a value change were each measured, in the one block
/// a capture wrote at its stop; `None` where it wrote none.
fn measured_in(blocks: &[String]) -> Option<(bool, bool)> {
    assert!(
        blocks.len() <= 1,
        "at most one block at a stop, got {blocks:?}"
    );
    blocks.first().map(|block| {
        (
            steps_filled(block, "key").contains(&true),
            steps_filled(block, "value-change").contains(&true),
        )
    })
}

/// Runs a typing worker with timings on, held from the start where
/// `held_at_start` says, has `drive` type into the dialog with the
/// timings at hand, and stops it. Returns the blocks written at the stop.
fn held_capture(
    held_at_start: bool,
    drive: impl FnOnce(&WorkerTestHarness, &docent_desktop_lib::capture::timing_lines::Timings),
) -> Vec<String> {
    use docent_desktop_lib::capture::timing_lines::Timings;
    let (tx, rx) = mpsc::channel();
    let timings = Timings::sending_to(true, tx).with_measuring(!held_at_start);
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::timed(backend, timings.clone());
    drive(&harness, &timings);
    thread::sleep(Duration::from_millis(300));
    harness.shutdown();
    timings.write_block();
    rx.try_iter().collect()
}

/// Types a key and waits for the worker to handle it.
fn typed_key(harness: &WorkerTestHarness, seq: u64) {
    harness.send_event(in_dialog(layout_key(seq, now_ms(), 0x41)));
    thread::sleep(Duration::from_millis(300));
}

/// Reports a value change and waits for the worker to handle it.
fn changed_value(harness: &WorkerTestHarness, seq: u64) {
    harness.send_event(in_dialog(value_change(seq, now_ms(), DIALOG)));
    thread::sleep(Duration::from_millis(300));
}

/// A capture held from its start to its stop, as a re-record's take is
/// (a pause during it, a commit of it), measures nothing and writes no
/// block.
#[test]
fn a_capture_held_throughout_writes_no_block() {
    let blocks = held_capture(true, |harness, _| {
        typed_key(harness, 1);
        changed_value(harness, 2);
    });
    assert_eq!(measured_in(&blocks), None, "got {blocks:?}");
}

/// Held while it runs, a capture keeps what it measured before and
/// measures nothing after: the block at its stop holds only what came
/// before.
#[test]
fn a_capture_held_while_it_runs_keeps_what_came_before() {
    let blocks = held_capture(false, |harness, timings| {
        typed_key(harness, 1);
        timings.set_measuring(false);
        changed_value(harness, 2);
    });
    assert_eq!(measured_in(&blocks), Some((true, false)), "got {blocks:?}");
}

/// Told to measure again while it runs, a capture measures what comes
/// after and nothing before.
#[test]
fn a_capture_measuring_again_while_it_runs_measures_what_comes_after() {
    let blocks = held_capture(true, |harness, timings| {
        typed_key(harness, 1);
        timings.set_measuring(true);
        changed_value(harness, 2);
    });
    assert_eq!(measured_in(&blocks), Some((false, true)), "got {blocks:?}");
}

/// An event that waits in the worker's queue while the capture is held,
/// and is handled once it measures again, is measured: a key of a
/// re-record's take handled after the re-record ended is in the block.
#[test]
fn an_event_handled_after_measuring_again_is_measured() {
    use docent_desktop_lib::capture::timing_lines::Timings;
    let (tx, rx) = mpsc::channel();
    let timings = Timings::sending_to(true, tx).with_measuring(false);
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let harness = WorkerTestHarness::timed_after(backend, timings.clone(), |queued| {
        queued.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
        timings.set_measuring(true);
    });
    thread::sleep(Duration::from_millis(300));
    harness.shutdown();
    timings.write_block();
    let blocks: Vec<String> = rx.try_iter().collect();
    assert_eq!(measured_in(&blocks), Some((true, false)), "got {blocks:?}");
}

/// With the timings off, holding them or measuring again changes
/// nothing: no block either way.
#[test]
fn timings_off_stay_off_held_or_not() {
    use docent_desktop_lib::capture::timing_lines::Timings;
    for measuring in [false, true] {
        let (tx, rx) = mpsc::channel();
        let timings = Timings::sending_to(false, tx).with_measuring(!measuring);
        let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
        let harness = WorkerTestHarness::timed(backend, timings.clone());
        typed_key(&harness, 1);
        timings.set_measuring(measuring);
        changed_value(&harness, 2);
        harness.shutdown();
        timings.write_block();
        assert_eq!(rx.try_iter().count(), 0, "no block with the timings off");
    }
}

/// A value change whose description gives no element (its window was left
/// before the worker got to it) is measured: a description that fails slowly
/// shows under `describe`.
#[test]
fn a_value_change_whose_description_gives_no_element_is_measured() {
    let (backend, scene, _) = MovingFocusBackend::new(file_name_field(""));
    let block = block_of(backend, |harness| {
        harness.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
        thread::sleep(Duration::from_millis(100));
        scene.lock().unwrap().foreground = OTHER_WINDOW;
        harness.send_event(in_dialog(value_change(2, now_ms(), DIALOG)));
    });
    for step in ["describe", "total"] {
        let label = format!("capture-timings value-change {step} ");
        let line = block.lines().find(|l| l.starts_with(&label));
        assert!(
            line.is_some_and(|l| !l.ends_with(" -")),
            "{step} measured: {block:?}"
        );
    }
}

/// The block holds only fixed words, numbers and the placeholder, whatever
/// was typed and wherever, and its labels are the same with nothing typed: no
/// key, no character, no value, no element reaches it.
#[test]
fn a_timing_block_holds_only_fixed_words_numbers_and_the_placeholder() {
    const SECRET: &str = "Hunter2Secret";
    let mut blocks = Vec::new();
    for backend in ["masked", "edit", "none"] {
        let gate = closed_gate();
        open_gate(&gate);
        let typing = match backend {
            "masked" => TypingBackend::password(&gate),
            _ => TypingBackend::edit(&gate, SECRET),
        };
        let (_, at_stop, _) = timed_capture(true, typing, |harness| {
            if backend == "none" {
                return;
            }
            harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
            let t = now_ms();
            for (i, c) in "HUNTER".chars().enumerate() {
                harness.send_event(layout_key(i as u64 + 1, t + i as u64, c as u32));
            }
            harness.send_event(value_change(20, t + 10, 1234));
            harness.send_event(layout_key(21, t + 11, 0x0D)); // Enter
        });
        assert_eq!(at_stop.len(), 1, "one block at the stop, got {at_stop:?}");
        blocks.push(at_stop[0].clone());
    }
    for block in &blocks {
        assert_block_closed(block);
        for text in [
            SECRET, "HUNTER", "Hunter", "Field", "Edit", "Enter", "\u{2022}",
        ] {
            assert!(!block.contains(text), "{block:?} holds {text:?}");
        }
        assert_eq!(labels_of(block), labels_of(&blocks[2]), "{block:?}");
    }
    assert!(
        blocks[1]
            .lines()
            .any(|l| l.starts_with("capture-timings key total ") && !l.ends_with(" -")),
        "the keys typed are timed: {:?}",
        blocks[1]
    );
}

/// With the switch off nothing is written, and the actions are the same as
/// with it on: the timings read the worker's steps and change none of them.
/// `described_after_ms` is measured afresh in each run, so it is left out of
/// the comparison.
#[test]
fn with_the_timing_switch_off_nothing_is_written_and_the_actions_are_the_same() {
    let run = |on: bool| {
        let gate = closed_gate();
        open_gate(&gate);
        let (while_running, at_stop, actions) =
            timed_capture(on, TypingBackend::edit(&gate, "ab"), |harness| {
                harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
                let t = 1_000_000;
                harness.send_event(layout_key(1, t, 0x41));
                harness.send_event(layout_key(2, t + 1, 0x42));
                harness.send_event(value_change(3, t + 5, 1234));
                harness.send_event(layout_key(4, t + 6, 0x0D)); // Enter
            });
        let actions = actions
            .iter()
            .map(|a| {
                let mut written = serde_json::to_value(a).unwrap();
                if let Some(element) = written.get_mut("element") {
                    element["described_after_ms"] = serde_json::Value::Null;
                }
                written
            })
            .collect::<Vec<_>>();
        let written: Vec<String> = while_running.into_iter().chain(at_stop).collect();
        (written, actions)
    };
    let (off_written, off_actions) = run(false);
    let (on_written, on_actions) = run(true);
    assert_eq!(
        off_written,
        Vec::<String>::new(),
        "with the switch off nothing is written"
    );
    assert!(
        !on_written.is_empty(),
        "with the switch on a block is written"
    );
    assert_eq!(
        on_actions, off_actions,
        "the actions do not depend on the switch"
    );
}

/// The duration on the block's line for `step` of a key, in ms; `None`
/// where none was measured.
fn key_ms(block: &str, step: &str) -> Option<f64> {
    let label = format!("capture-timings key {step} ");
    block
        .lines()
        .find_map(|line| line.strip_prefix(label.as_str()))
        .and_then(|value| value.parse().ok())
}

/// The lines for the calls inside the settling of a key that can wait.
const SETTLE_PARTS: [&str; 6] = [
    "settle-focus-count",
    "settle-foreground",
    "settle-focused-control",
    "settle-title",
    "settle-nature",
    "settle-describe",
];

/// Each call inside the settling of a key that can wait on the system or on
/// a program has a line of its own. The first key in a control reads the
/// focus count, the focused control and the title of its window and
/// describes the control; the next checks that its window is in front; the
/// first key after the person did something else looks at what the control
/// is.
#[test]
fn each_wait_of_a_keys_settling_has_a_line() {
    let (backend, scene, _queries, _controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    let block = block_of(backend, |harness| {
        let t = now_ms();
        harness.send_event(in_field(layout_key(1, t, 0x41)));
        harness.send_event(in_field(layout_key(2, t + 1, 0x42)));
        thread::sleep(Duration::from_millis(150));
        scene.lock().unwrap().epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
        let mut key = in_field(layout_key(3, t + 2, 0x43));
        key.focus_epoch = 1 + FOCUS_EPOCH_PERSON_STEP;
        harness.send_event(key);
    });
    for step in SETTLE_PARTS {
        assert!(key_ms(&block, step).is_some(), "{step} measured: {block:?}");
    }
}

/// A key's `settle` line is the whole of its settling: with one key typed,
/// the calls inside it take no longer together than it does, and it takes no
/// longer than the key's whole handling.
#[test]
fn the_waits_of_a_keys_settling_are_inside_its_settle_line() {
    let (backend, _scene, _queries, _controls) =
        MovingFocusBackend::with_controls(save_button_focused(), field_controls(""));
    let block = block_of(backend, |harness| {
        harness.send_event(in_field(layout_key(1, now_ms(), 0x41)));
    });
    assert!(
        key_ms(&block, "settle-describe").is_some(),
        "the first key in a control describes it: {block:?}"
    );
    let parts: f64 = SETTLE_PARTS
        .iter()
        .filter_map(|step| key_ms(&block, step))
        .sum();
    let settle = key_ms(&block, "settle").expect("the settling is measured");
    let total = key_ms(&block, "total").expect("the key is measured");
    // Each line is cut to a tenth of a ms; the margin is for the sum of
    // tenths as floating point.
    assert!(parts <= settle + 0.05, "{parts} within {settle}: {block:?}");
    assert!(settle <= total + 0.05, "{settle} within {total}: {block:?}");
}

/// A key the focus describes, its handle settling nothing, makes no call in
/// its settling: the `settle` line is measured and no line of a call is.
#[test]
fn a_key_described_by_focus_measures_no_call_of_the_settling() {
    let (backend, _scene, _) = MovingFocusBackend::new(file_name_field(""));
    let block = block_of(backend, |harness| {
        harness.send_event(in_dialog(layout_key(1, now_ms(), 0x41)));
    });
    assert!(key_ms(&block, "settle").is_some(), "{block:?}");
    for step in SETTLE_PARTS {
        let label = format!("capture-timings key {step} -");
        assert!(block.lines().any(|l| l == label), "{step}: {block:?}");
    }
}

/// A look ahead at a control that is gone by the time it is described counts
/// under `gone`, not as a control described.
#[test]
fn a_look_ahead_at_a_gone_control_counts_under_gone() {
    let (backend, _scene, _queries, _controls) = MovingFocusBackend::with_controls(
        save_button_focused(),
        Controls {
            focused: 999,
            ..field_controls("c")
        },
    );
    let (_, at_stop, _) = timed_capture(true, backend, |harness| {
        harness.event_tx.send(WorkerMessage::LookAtFocus).unwrap();
    });
    assert_eq!(at_stop.len(), 1, "one block at the stop, got {at_stop:?}");
    let lines: Vec<&str> = at_stop[0].lines().collect();
    assert!(
        lines.contains(&"capture-timings look-ahead skipped gone 1"),
        "{lines:?}"
    );
    assert!(
        lines.contains(&"capture-timings look-ahead described 0"),
        "{lines:?}"
    );
}

// ---------------------------------------------------------------------------
// The element the desktop found and the mode it used (drag, drop, select)
// ---------------------------------------------------------------------------

mod element_found {
    use super::*;
    use docent_desktop_lib::capture::{LocatorEntry, LocatorMatch};

    /// A backend that answers each question with what the case gives it.
    struct FoundBackend {
        /// What each point query gives, in order; the last answer repeats.
        at_point: Mutex<VecDeque<Option<ElementDescription>>>,
        focused: Option<ElementDescription>,
        selected: Option<(ElementDescription, String)>,
    }

    impl AccessibilityBackend for FoundBackend {
        fn init(&mut self) -> Result<(), CaptureError> {
            Ok(())
        }
        fn cleanup(&mut self) {}
        fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
            let mut answers = self.at_point.lock().unwrap();
            if answers.len() > 1 {
                answers.pop_front().flatten()
            } else {
                answers.front().cloned().flatten()
            }
        }
        fn focused_element(&self) -> Option<ElementDescription> {
            self.focused.clone()
        }
        fn window_title(&self, _window_handle: i64) -> String {
            "Fruit Picker".to_string()
        }
        fn process_name(&self, _window_handle: i64) -> String {
            "picker.exe".to_string()
        }
        fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
            None
        }
        fn root_window_handle(&self, window_handle: i64) -> i64 {
            window_handle
        }
        fn window_rect(
            &self,
            _window_handle: i64,
        ) -> Option<docent_desktop_lib::capture::WindowRect> {
            None
        }
        fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
            self.selected.clone()
        }
    }

    fn described(tag: &str, name: &str) -> ElementDescription {
        ElementDescription {
            tag: tag.to_string(),
            name: Some(name.to_string()),
            role: Some(tag.to_lowercase()),
            selector: format!("Window:Fruit Picker > {tag}:{name}"),
            framework_id: Some("Win32".to_string()),
            language: Some("da-DK".to_string()),
            position_in_set: Some(1),
            size_of_set: Some(3),
            locators: vec![LocatorEntry::AutomationId {
                value: format!("{tag}1"),
                stats: LocatorMatch {
                    match_count: Some(1),
                    match_index: Some(Some(0)),
                },
            }],
            ..Default::default()
        }
    }

    fn raw(event_type: RawEventType, sequence_id: u64) -> RawEvent {
        RawEvent {
            event_type,
            sequence_id,
            timestamp: 1000 + sequence_id,
            screen_x: 140,
            screen_y: 260,
            window_handle: 4242,
            process_id: 7,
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

    /// Runs a drag that begins on `from` and is dropped on `to`, and gives
    /// the two actions.
    fn drag_and_drop(
        from: Option<ElementDescription>,
        to: Option<ElementDescription>,
    ) -> (ActionEvent, ActionEvent) {
        let harness = WorkerTestHarness::new(FoundBackend {
            at_point: Mutex::new(VecDeque::from([from, to])),
            focused: None,
            selected: None,
        });
        harness.send_event(raw(
            RawEventType::DragStart {
                source_coords: (140, 260),
            },
            1,
        ));
        harness.send_event(raw(
            RawEventType::Drop {
                source_coords: Some((140, 260)),
            },
            2,
        ));
        thread::sleep(Duration::from_millis(200));
        let events = harness.shutdown();
        let start = events
            .iter()
            .find(|e| matches!(e.payload, ActionPayload::DragStart { .. }))
            .expect("a drag_start")
            .clone();
        let drop = events
            .iter()
            .find(|e| matches!(e.payload, ActionPayload::Drop { .. }))
            .expect("a drop")
            .clone();
        (start, drop)
    }

    fn select_with(
        focused: Option<ElementDescription>,
        selected: Option<(ElementDescription, String)>,
    ) -> (ElementDescription, String, CaptureMode) {
        let harness = WorkerTestHarness::new(FoundBackend {
            at_point: Mutex::new(VecDeque::from([None])),
            focused,
            selected,
        });
        harness.send_event(raw(RawEventType::Selection, 1));
        thread::sleep(Duration::from_millis(200));
        let events = harness.shutdown();
        let select = events
            .iter()
            .find(|e| matches!(e.payload, ActionPayload::Select { .. }))
            .expect("a select");
        match &select.payload {
            ActionPayload::Select { element, value } => {
                (element.clone(), value.clone(), select.capture_mode.clone())
            }
            _ => unreachable!(),
        }
    }

    fn element_of(event: &ActionEvent) -> &ElementDescription {
        match &event.payload {
            ActionPayload::DragStart { element, .. } | ActionPayload::Drop { element, .. } => {
                element
            }
            _ => panic!("not a drag action"),
        }
    }

    // Regression: a drag or drop with no control at its point was written under
    // capture_mode accessibility, which the desktop capture document (DCP-3)
    // keeps for a resolved control; a click in the same place is coordinate.
    #[test]
    fn regression_noissue_drag_and_drop_with_nothing_at_the_point_are_coordinate_mode() {
        let (start, drop) = drag_and_drop(None, None);
        for action in [&start, &drop] {
            assert_eq!(action.capture_mode, CaptureMode::Coordinate);
            let element = element_of(action);
            assert_eq!(element.selector, "coord:140,260");
            assert_eq!(element.described_after_ms, None);
        }
    }

    // Regression: a drop over a window or a generic pane was written under
    // capture_mode accessibility with the pane's locators, where a click there
    // is coordinate mode without them (DCP-3). The dragged item keeps the
    // description its drag_start wrote.
    #[test]
    fn regression_noissue_a_drop_over_a_pane_is_coordinate_mode() {
        let (start, drop) = drag_and_drop(
            Some(described("ListItem", "Apple")),
            Some(described("Pane", "Canvas")),
        );
        assert_eq!(start.capture_mode, CaptureMode::Accessibility);
        assert_eq!(drop.capture_mode, CaptureMode::Coordinate);
        let element = element_of(&drop);
        assert_eq!(element.tag, "Pane");
        assert!(element.locators.is_empty());
        assert_eq!(element.position_in_set, None);
        assert_eq!(element.framework_id, None);
        assert_eq!(element.language, None);
        assert_eq!(element.described_after_ms, None);
        match &drop.payload {
            ActionPayload::Drop {
                source_element: Some(source),
                ..
            } => {
                assert_eq!(source.tag, "ListItem");
                assert_eq!(source.locators.len(), 1);
                assert!(source.described_after_ms.is_some());
            }
            _ => panic!("the drop names the dragged item"),
        }
    }

    /// A drag_start has no point in the format: one begun on a pane keeps
    /// the pane's locators under accessibility mode (a departure the session
    /// format's `drag_start` row states), so the recording still says where.
    #[test]
    fn a_drag_begun_on_a_pane_keeps_its_locators() {
        let (start, _) = drag_and_drop(Some(described("Pane", "Canvas")), None);
        assert_eq!(start.capture_mode, CaptureMode::Accessibility);
        assert_eq!(element_of(&start).locators.len(), 1);
    }

    /// A drag between resolved controls stays in accessibility mode with
    /// their locators.
    #[test]
    fn a_drag_and_drop_between_controls_are_accessibility_mode() {
        let (start, drop) = drag_and_drop(
            Some(described("ListItem", "Apple")),
            Some(described("List", "Basket")),
        );
        for action in [&start, &drop] {
            assert_eq!(action.capture_mode, CaptureMode::Accessibility);
            assert_eq!(element_of(action).locators.len(), 1);
        }
    }

    /// A drop whose drag began outside the scope names no source, and leaves
    /// the element a drag start before it described to that drag's own drop.
    #[test]
    fn a_drop_with_no_drag_start_in_the_scope_names_no_source() {
        let harness = WorkerTestHarness::new(FoundBackend {
            at_point: Mutex::new(VecDeque::from([
                Some(described("ListItem", "Apple")),
                Some(described("List", "Basket")),
                Some(described("List", "Crate")),
            ])),
            focused: None,
            selected: None,
        });
        harness.send_event(raw(
            RawEventType::DragStart {
                source_coords: (140, 260),
            },
            1,
        ));
        harness.send_event(raw(
            RawEventType::Drop {
                source_coords: None,
            },
            2,
        ));
        harness.send_event(raw(
            RawEventType::Drop {
                source_coords: Some((140, 260)),
            },
            3,
        ));
        thread::sleep(Duration::from_millis(200));
        let events = harness.shutdown();
        let sources: Vec<_> = events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Drop { source_element, .. } => {
                    Some(source_element.as_ref().map(|s| s.tag.clone()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(sources, vec![None, Some("ListItem".to_string())]);
    }

    // Regression: an action's context and window rectangle were read from its
    // window when a worker got to the event, so a window closed in the
    // meantime gave the action its own handle as context (no switch
    // introduced it) and no rectangle (DCP-20). The Input_Thread's reading at
    // the input stands, whatever the window is by then.
    #[test]
    fn regression_noissue_a_window_closed_before_the_worker_keeps_its_context_and_rect() {
        use docent_desktop_lib::capture::worker_pool::WindowAtInput;
        use docent_desktop_lib::capture::WindowRect;
        let rect = WindowRect {
            x: 100,
            y: 50,
            width: 800,
            height: 600,
        };
        let harness = WorkerTestHarness::new(FoundBackend {
            at_point: Mutex::new(VecDeque::from([Some(described("Button", "Plant"))])),
            focused: None,
            selected: None,
        });
        // The backend's window is gone: its root is the handle itself and it
        // has no rectangle, as a destroyed window reads.
        let mut click = raw(RawEventType::Click, 1);
        click.window_at_input = Some(WindowAtInput {
            root: 9000,
            rect: Some(rect.clone()),
        });
        harness.send_event(click);
        thread::sleep(Duration::from_millis(200));
        let events = harness.shutdown();
        let click = events
            .iter()
            .find(|e| matches!(e.payload, ActionPayload::Click { .. }))
            .expect("a click");
        assert_eq!(
            click.context_id,
            Some(9000),
            "the top-level window at the input"
        );
        assert_eq!(click.window_rect, Some(rect), "the rectangle at the input");
    }

    // Regression: a select whose control could not be described wrote an
    // invented element (tag ListItem, role listitem), facts nobody observed.
    // It now writes the stand-in a key with no element writes, a departure
    // that docent#713 tracks for the key.
    #[test]
    fn regression_noissue_select_with_no_control_writes_the_unknown_stand_in() {
        let (element, value, _) = select_with(None, None);
        assert_eq!(element.tag, "Unknown");
        assert_eq!(element.role, None);
        assert_eq!(element.selector, "");
        assert_eq!(element.name.as_deref(), Some("Fruit Picker"));
        assert!(element.locators.is_empty());
        assert_eq!(value, "");
    }

    // Regression: a select in a list wrote the selected item as its element;
    // the select's element is the control, its value the item, as on the
    // extension (core CP-19).
    #[test]
    fn regression_noissue_select_element_is_the_list_and_value_its_item() {
        let (element, value, mode) = select_with(
            Some(described("List", "Fruit")),
            Some((described("ListItem", "Banana"), "Banana".to_string())),
        );
        assert_eq!(element.tag, "List");
        assert_eq!(element.name.as_deref(), Some("Fruit"));
        assert_eq!(value, "Banana");
        assert_eq!(mode, CaptureMode::Accessibility);
    }

    /// A select on a control that is no container (an editable combo box's
    /// field) gives its value, which its text no longer carries.
    #[test]
    fn a_select_on_a_field_gives_its_value() {
        let mut field = described("Edit", "Country");
        field.text = Some("Country".to_string());
        field.value = Some("Norway".to_string());
        let (element, value, _) = select_with(Some(field), None);
        assert_eq!(element.tag, "Edit");
        assert_eq!(value, "Norway");
    }

    /// With the control undescribed, an item still read gives the value, and
    /// the element is the stand-in, not the item.
    #[test]
    fn a_select_with_no_control_but_an_item_writes_the_stand_in_and_the_item() {
        let (element, value, _) = select_with(
            None,
            Some((described("ListItem", "Banana"), "Banana".to_string())),
        );
        assert_eq!(element.tag, "Unknown");
        assert_eq!(value, "Banana");
    }
}

// ---------------------------------------------------------------------------
// Selections: the control the choice was made in, as on the extension.
// Measured on Notepad's Font dialog on Windows: an arrow key in the Font combo
// box wrote three `select`s and a `type`, all on the combo's edit field, and a
// mouse pick wrote no `select`.
// ---------------------------------------------------------------------------

mod selection_control {
    use super::*;

    /// Notepad's Font combo box, whose own edit field is the dialog's field.
    fn font_combo(holds_focus: bool) -> SelectionControl {
        let mut element = scene_element("ComboBox", "Dialog > ComboBox:Font:", None);
        element.name = Some("Font:".to_string());
        SelectionControl {
            element,
            item: Some("Curlz MT".to_string()),
            nothing_chosen: false,
            holds_focus,
            own_edit: FIELD,
        }
    }

    /// A list of its own, with no edit field.
    fn fruit_list() -> SelectionControl {
        let mut element = scene_element("List", "Dialog > List:Fruit", None);
        element.name = Some("Fruit".to_string());
        SelectionControl {
            element,
            item: Some("Banana".to_string()),
            nothing_chosen: false,
            holds_focus: true,
            own_edit: 0,
        }
    }

    fn controls_with(
        selection: Option<SelectionControl>,
        reads: &[(&'static str, u64)],
    ) -> Controls {
        Controls {
            selection,
            ..field_with_reads(reads)
        }
    }

    /// A selection the dialog reported behind the key numbered `key_number`.
    fn after_key(seq: u64, timestamp: u64, key_number: u64) -> RawEvent {
        let mut raw = make_raw_event(RawEventType::Selection, DIALOG);
        raw.sequence_id = seq;
        raw.timestamp = timestamp;
        raw.callback_params = selection_params(-4, 0, key_number, 0);
        raw
    }

    /// A selection the dialog reported behind the click made at `click`.
    fn after_click(seq: u64, timestamp: u64, click: u64) -> RawEvent {
        let mut raw = make_raw_event(RawEventType::Selection, DIALOG);
        raw.sequence_id = seq;
        raw.timestamp = timestamp;
        raw.callback_params = selection_params(-4, 0, 0, click);
        raw
    }

    fn arrow_down(seq: u64, timestamp: u64, number: u64) -> RawEvent {
        numbered_in_field(layout_key(seq, timestamp, 0x28), number)
    }

    fn selects_of(events: &[ActionEvent]) -> Vec<(String, String)> {
        events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Select { element, value } => {
                    Some((element.selector.clone(), value.clone()))
                }
                _ => None,
            })
            .collect()
    }

    fn run(controls: Controls, events: Vec<RawEvent>) -> Vec<ActionEvent> {
        let (backend, _scene, _queries, _controls) =
            MovingFocusBackend::with_controls(save_button_focused(), controls);
        let harness = WorkerTestHarness::new(backend);
        for event in events {
            harness.send_event(event);
        }
        thread::sleep(Duration::from_millis(300));
        harness.shutdown()
    }

    fn the_font_select() -> Vec<(String, String)> {
        vec![(
            "Dialog > ComboBox:Font:".to_string(),
            "Curlz MT".to_string(),
        )]
    }

    // Regression: an arrow key in a combo box wrote a `select` on the combo's
    // edit field (the focused element) and a `type` of the item's name, which
    // the person never typed. The select names the combo box, and the edit
    // field's value change for the same key is that select.
    #[test]
    fn regression_noissue_an_arrow_key_in_a_combo_box_is_its_select_and_no_type() {
        let t = now_ms();
        let events = run(
            controls_with(Some(font_combo(true)), &[("Curlz MT", 1)]),
            vec![
                arrow_down(1, t, 1),
                after_key(2, t + 1, 1),
                control_value_change(3, t + 2, FIELD),
            ],
        );
        assert_eq!(selects_of(&events), the_font_select(), "got {events:?}");
        assert_eq!(
            type_values_of(&events),
            Vec::<String>::new(),
            "got {events:?}"
        );
    }

    /// The program can report the edit field's change before the selection.
    #[test]
    fn an_arrow_key_in_a_combo_box_writes_no_type_when_the_value_change_comes_first() {
        let t = now_ms();
        let events = run(
            controls_with(Some(font_combo(true)), &[("Curlz MT", 1)]),
            vec![
                arrow_down(1, t, 1),
                control_value_change(2, t + 1, FIELD),
                after_key(3, t + 2, 1),
            ],
        );
        assert_eq!(selects_of(&events), the_font_select(), "got {events:?}");
        assert_eq!(
            type_values_of(&events),
            Vec::<String>::new(),
            "got {events:?}"
        );
    }

    /// Text typed into the combo's edit field before the arrow key is still
    /// the person's typing.
    #[test]
    fn typing_before_the_arrow_key_keeps_its_type() {
        let t = now_ms();
        let events = run(
            controls_with(Some(font_combo(true)), &[("Cu", 1), ("Curlz MT", 2)]),
            vec![
                numbered_in_field(packet_key(1, t, u16::from(b'u')), 1),
                control_value_change(2, t + 1, FIELD),
                arrow_down(3, t + 2, 2),
                after_key(4, t + 3, 2),
                control_value_change(5, t + 4, FIELD),
            ],
        );
        assert_eq!(type_values_of(&events), vec!["Cu"], "got {events:?}");
        assert_eq!(selects_of(&events), the_font_select(), "got {events:?}");
    }

    // Regression: choosing a font made the dialog refill its style and size
    // lists, and each refill was written as a `select` on the focused field.
    // A list the person did not act in changed by the program's doing.
    #[test]
    fn regression_noissue_a_list_the_program_changes_writes_no_select() {
        let t = now_ms();
        let events = run(
            controls_with(Some(font_combo(false)), &[]),
            vec![after_key(1, t, 1)],
        );
        assert_eq!(selects_of(&events), Vec::new(), "got {events:?}");
    }

    // Regression: one choice reported twice by its control was written as two
    // `select`s.
    #[test]
    fn regression_noissue_one_choice_reported_twice_is_one_select() {
        let t = now_ms();
        let events = run(
            controls_with(Some(font_combo(true)), &[]),
            vec![after_key(1, t, 1), after_key(2, t + 1, 1)],
        );
        assert_eq!(selects_of(&events), the_font_select(), "got {events:?}");
    }

    /// The same item chosen again by a later key is a new choice.
    #[test]
    fn the_same_choice_by_a_later_key_is_another_select() {
        let t = now_ms();
        let events = run(
            controls_with(Some(font_combo(true)), &[]),
            vec![after_key(1, t, 1), after_key(2, t + 1, 2)],
        );
        assert_eq!(selects_of(&events).len(), 2, "got {events:?}");
    }

    // Regression: a mouse pick in a list wrote no `select`; the extension
    // writes the click and the select. The select names the list.
    #[test]
    fn regression_noissue_a_mouse_pick_in_a_list_writes_its_select() {
        let t = now_ms();
        let events = run(
            controls_with(Some(fruit_list()), &[]),
            vec![after_click(1, t, t - 5)],
        );
        assert_eq!(
            selects_of(&events),
            vec![("Dialog > List:Fruit".to_string(), "Banana".to_string())],
            "got {events:?}"
        );
    }

    /// A selection behind a click in no list, combo box, tree or data grid (a
    /// tab, for one) adds nothing to the click.
    #[test]
    fn a_selection_behind_a_click_outside_a_list_writes_nothing() {
        let t = now_ms();
        let events = run(controls_with(None, &[]), vec![after_click(1, t, t - 5)]);
        assert_eq!(selects_of(&events), Vec::new(), "got {events:?}");
    }

    /// A tree of its own.
    fn folder_tree() -> SelectionControl {
        let mut element = scene_element("Tree", "Dialog > Tree:Folders", None);
        element.name = Some("Folders".to_string());
        SelectionControl {
            element,
            item: Some("Documents".to_string()),
            nothing_chosen: false,
            holds_focus: true,
            own_edit: 0,
        }
    }

    /// A click on an item of a tree is the click alone, as on the extension.
    #[test]
    fn a_mouse_pick_in_a_tree_writes_no_select() {
        let t = now_ms();
        let events = run(
            controls_with(Some(folder_tree()), &[]),
            vec![after_click(1, t, t - 5)],
        );
        assert_eq!(selects_of(&events), Vec::new(), "got {events:?}");
    }

    /// A key in a tree still writes its select.
    #[test]
    fn a_key_in_a_tree_writes_its_select() {
        let t = now_ms();
        let events = run(
            controls_with(Some(folder_tree()), &[]),
            vec![after_key(1, t, 1)],
        );
        assert_eq!(
            selects_of(&events),
            vec![("Dialog > Tree:Folders".to_string(), "Documents".to_string())],
            "got {events:?}"
        );
    }

    /// `C`, `u` typed into the combo box's edit field, its list moving to the
    /// item they start, each selection reported before or after the edit
    /// field's change, then Tab.
    fn type_cu_in_the_combo(selection_first: bool) -> Vec<ActionEvent> {
        let t = now_ms();
        let mut events = Vec::new();
        let mut seq = 0;
        for (n, (letter, read)) in [(b'C', "C"), (b'u', "Cu")].into_iter().enumerate() {
            let number = n as u64 + 1;
            let _ = read;
            seq += 1;
            events.push(numbered_in_field(
                packet_key(seq, t + seq, u16::from(letter)),
                number,
            ));
            let select = after_key(seq + 1, t + seq + 1, number);
            let change = control_value_change(seq + 2, t + seq + 2, FIELD);
            if selection_first {
                events.extend([select, change]);
            } else {
                events.extend([change, select]);
            }
            seq += 2;
        }
        seq += 1;
        events.push(numbered_in_field(layout_key(seq, t + seq, 0x09), 3));
        run(
            controls_with(Some(font_combo(true)), &[("C", 1), ("Cu", 2)]),
            events,
        )
    }

    // Review finding: letters typed into a combo box's edit field whose list
    // moves to the item they start were written as keys, or lost, where the
    // rule for an arrow key's select was applied to them. Typing stays a
    // `type`.
    #[test]
    fn letters_typed_in_a_combo_box_stay_their_type_when_the_selection_comes_first() {
        let events = type_cu_in_the_combo(true);
        assert_eq!(type_values_of(&events), vec!["Cu"], "got {events:?}");
    }

    #[test]
    fn letters_typed_in_a_combo_box_stay_their_type_when_the_value_change_comes_first() {
        let events = type_cu_in_the_combo(false);
        assert_eq!(type_values_of(&events), vec!["Cu"], "got {events:?}");
    }

    // Measured on Windows (Notepad's Font box, `c` then `o` typed): the combo
    // box's list followed the letters, cleared its choice, and each letter
    // wrote a `select` whose value was the combo box's own name. Letters are
    // typing, and the `type` is their record, as on the extension.
    #[test]
    fn regression_noissue_letters_typed_in_a_combo_box_write_no_select() {
        let events = type_cu_in_the_combo(true);
        assert_eq!(selects_of(&events), Vec::new(), "got {events:?}");
        assert_eq!(type_values_of(&events), vec!["Cu"], "got {events:?}");
    }

    // A control whose selection holds no item had nothing chosen: no
    // `select`, rather than one whose value is the control's own name.
    #[test]
    fn regression_noissue_a_control_left_with_no_item_chosen_writes_no_select() {
        let mut combo = font_combo(true);
        combo.item = None;
        combo.nothing_chosen = true;
        let t = now_ms();
        let events = run(controls_with(Some(combo), &[]), vec![after_key(1, t, 1)]);
        assert_eq!(selects_of(&events), Vec::new(), "got {events:?}");
    }
}

/// A wheel event of a scroll still settling: `delta` wheel-delta units, made
/// at `timestamp`, numbered `sequence_id`.
fn wheel_event(sequence_id: u64, timestamp: u64, delta: f64) -> RawEvent {
    let mut raw = make_raw_event(RawEventType::Scroll, 100);
    raw.sequence_id = sequence_id;
    raw.timestamp = timestamp;
    raw.scroll_delta = delta;
    raw
}

/// Wall-clock milliseconds, so the worker's debounce tick (which compares
/// against the real clock) holds buffered keys until the test's own events land.
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

/// A pool of three workers, as the capture runs, over the stand-in backend,
/// and the stream its actions arrive on.
fn three_worker_pool() -> (WorkerPool, mpsc::Receiver<ActionEvent>) {
    let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
    let pool = WorkerPool::new(3, action_tx, |index, rx, queue_len, sender, pending| {
        thread::spawn(move || {
            let ep = Arc::new(AtomicU32::new(0));
            worker_loop(
                index,
                MockBackend::new(),
                rx,
                queue_len,
                sender,
                ep,
                pending,
                None,
            );
        })
    });
    (pool, action_rx)
}

/// The scroll and the action of the press after it, in the order the panel's
/// reorder buffer puts them (by sequence number, an unnumbered action where it
/// arrives), with the scroll's number and time.
fn in_panel_order(events: &[ActionEvent]) -> Vec<(&'static str, Option<u64>, u64)> {
    let mut placed: Vec<(&'static str, Option<u64>, u64)> = Vec::new();
    for e in events {
        let name = match e.payload {
            ActionPayload::Scroll { .. } => "scroll",
            ActionPayload::Click { .. } => "click",
            ActionPayload::Key { .. } => "key",
            _ => continue,
        };
        let at = match e.sequence_id {
            None => placed.len(),
            Some(seq) => placed
                .iter()
                .position(|(_, other, _)| other.is_some_and(|o| o > seq))
                .unwrap_or(placed.len()),
        };
        placed.insert(at, (name, e.sequence_id, e.timestamp));
    }
    placed
}

/// The array order is the person's order (replay-sufficiency.md, Field
/// Taxonomy). A click made while the scroll before it is still settling ends
/// that scroll (core CP-16): the scroll is written ahead of the click,
/// numbered as the last wheel event it holds and timed no later than the
/// click; the wheel turned after the click is the next scroll. It was one
/// scroll, written when it settled, unnumbered, and so stood behind the
/// click. The click goes to another worker than the wheel events, as a click
/// can.
#[test]
fn a_scroll_still_settling_is_written_ahead_of_the_click_after_it() {
    let (mut pool, actions) = three_worker_pool();
    let now = now_ms();
    for i in 0..3 {
        pool.dispatch(wheel_event(i + 1, now + i * 10, 150.0));
    }
    let mut click = make_raw_event(RawEventType::Click, 100);
    click.sequence_id = 4;
    click.timestamp = now + 60;
    pool.dispatch(click);
    for i in 4..7 {
        pool.dispatch(wheel_event(i + 1, now + 70 + (i - 4) * 10, 150.0));
    }

    thread::sleep(Duration::from_millis(100));
    pool.shutdown();
    let events: Vec<ActionEvent> = actions.try_iter().collect();

    let placed = in_panel_order(&events);
    let order: Vec<&str> = placed.iter().map(|(name, _, _)| *name).collect();
    assert_eq!(
        order,
        ["scroll", "click", "scroll"],
        "the click ends the scroll before it, which is written ahead of it"
    );
    assert_eq!(placed[0].1, Some(3), "numbered as its last wheel event");
    assert_eq!(
        placed[2].1,
        Some(7),
        "the scroll after the click is its own"
    );
    assert!(placed[0].2 <= now + 60, "timed no later than the click");
    // The scroll the click ends is in the window its wheel events were made
    // in, the click's window here.
    let scroll = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::Scroll { .. }) && e.sequence_id == Some(3))
        .expect("the scroll the click ends");
    let click = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .expect("the click");
    assert!(scroll.context_id.is_some(), "the scroll names its window");
    assert_eq!(scroll.context_id, click.context_id);
    assert_eq!(scroll.window_rect, click.window_rect);
}

/// A key pressed while a scroll is still settling ends it the same way.
#[test]
fn a_scroll_still_settling_is_written_ahead_of_the_key_after_it() {
    let (mut pool, actions) = three_worker_pool();
    let now = now_ms();
    for i in 0..3 {
        pool.dispatch(wheel_event(i + 1, now + i * 10, 150.0));
    }
    let mut key = make_raw_event(RawEventType::Keyboard, 100);
    key.sequence_id = 4;
    key.timestamp = now + 60;
    key.key_code = 0x1B; // Escape
    pool.dispatch(key);
    for i in 4..7 {
        pool.dispatch(wheel_event(i + 1, now + 70 + (i - 4) * 10, 150.0));
    }

    thread::sleep(Duration::from_millis(100));
    pool.shutdown();
    let events: Vec<ActionEvent> = actions.try_iter().collect();

    let placed = in_panel_order(&events);
    let order: Vec<&str> = placed.iter().map(|(name, _, _)| *name).collect();
    assert_eq!(
        order,
        ["scroll", "key", "scroll"],
        "the key ends the scroll before it, which is written ahead of it"
    );
    assert_eq!(placed[0].1, Some(3));
    assert!(placed[0].2 <= now + 60, "timed no later than the key");
}

/// A press dispatched after a wheel event tells the worker holding the scroll
/// to end it, behind the wheel event on that worker's queue, whichever worker
/// the press itself goes to; a press with no wheel event before it tells it
/// nothing.
#[test]
fn a_press_after_a_wheel_event_ends_the_scroll_on_the_worker_holding_it() {
    let sent = messages_sent_for(vec![
        make_raw_event(RawEventType::Scroll, 100),
        make_raw_event(RawEventType::Click, 100),
        make_raw_event(RawEventType::Click, 100),
    ]);
    // The worker that got the wheel event is told to end its scroll after it.
    assert!(
        sent.iter().any(|worker| {
            let event = worker.iter().position(|m| *m == "event");
            let end = worker.iter().position(|m| *m == "end scroll");
            matches!((event, end), (Some(event), Some(end)) if event < end)
        }),
        "got {sent:?}"
    );
    assert_eq!(
        sent.iter()
            .flatten()
            .filter(|m| **m == "end scroll")
            .count(),
        1,
        "got {sent:?}"
    );
}

/// Wheel events that reach a busy worker late are one scroll where the
/// person left less than the debounce between them: the time the worker reads
/// them decides nothing.
#[test]
fn wheel_events_read_late_are_one_scroll_where_they_were_made_close_together() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let made = now_ms() - 2_000;
    for i in 0..3 {
        harness.send_event(wheel_event(i + 1, made + i * 10, 120.0));
    }

    thread::sleep(Duration::from_millis(100));
    let events = harness.shutdown();

    let scrolls: Vec<f64> = events
        .iter()
        .filter_map(|e| match e.payload {
            ActionPayload::Scroll { delta_y, .. } => Some(delta_y),
            _ => None,
        })
        .collect();
    assert_eq!(scrolls, [360.0], "one scroll of the three wheel events");
}

/// A scroll that settles by itself is numbered as its last wheel event too, so
/// an action the panel received before it, made after it, stays behind it.
#[test]
fn a_scroll_that_settles_is_numbered_as_its_last_wheel_event() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    let now = now_ms();
    for i in 0..3 {
        harness.send_event(wheel_event(i + 1, now + i * 10, 150.0));
    }

    thread::sleep(Duration::from_millis(600));
    let events = harness.shutdown();

    let scroll = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::Scroll { .. }))
        .expect("the scroll settles and is written");
    assert_eq!(scroll.sequence_id, Some(3));
}

// ---------------------------------------------------------------------------
// A click described after its window left the point (docent#682)
// ---------------------------------------------------------------------------

/// The window that held a click's point at the input has gone by the time
/// the worker describes the point: another window's element shows there now.
struct WindowGoneBackend(MockBackend);

/// The window under the point when the worker asks: not the clicked one.
const WINDOW_NOW_AT_POINT: i64 = 77001;

impl AccessibilityBackend for WindowGoneBackend {
    fn init(&mut self) -> Result<(), CaptureError> {
        Ok(())
    }
    fn cleanup(&mut self) {}
    fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
        Some(ElementDescription {
            tag: "Edit".to_string(),
            name: Some("Size".to_string()),
            text: Some("1 KB".to_string()),
            selector: "Window:Files > ListItem:notes.txt > Edit:Size".to_string(),
            ..Default::default()
        })
    }
    fn root_window_at_point(&self, _x: i32, _y: i32) -> i64 {
        WINDOW_NOW_AT_POINT
    }
    fn focused_element(&self) -> Option<ElementDescription> {
        self.0.focused_element()
    }
    fn window_title(&self, _window_handle: i64) -> String {
        String::new()
    }
    fn process_name(&self, _window_handle: i64) -> String {
        "pid:0".to_string()
    }
    fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
        None
    }
    fn root_window_handle(&self, window_handle: i64) -> i64 {
        window_handle
    }
    fn window_rect(&self, _window_handle: i64) -> Option<docent_desktop_lib::capture::WindowRect> {
        None
    }
    fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
        None
    }
}

// Regression: #682 — a click whose window closed before the worker described
// it was written on the element of the window that showed at its point then,
// under the clicked window's context
// https://github.com/Arsarneq/docent/issues/682
#[test]
fn regression_682_a_click_whose_window_left_the_point_names_no_other_windows_element() {
    use docent_desktop_lib::capture::worker_pool::WindowAtInput;
    let harness = WorkerTestHarness::new(WindowGoneBackend(MockBackend::new()));
    let mut click = make_raw_event(RawEventType::Click, 66168);
    click.sequence_id = 1;
    click.window_title = Some("Game".to_string());
    let rect = docent_desktop_lib::capture::WindowRect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    };
    click.window_at_input = Some(WindowAtInput {
        root: 66168,
        rect: Some(rect.clone()),
    });
    harness.send_event(click);

    thread::sleep(Duration::from_millis(200));
    let events = harness.shutdown();

    let written = events
        .iter()
        .find(|e| matches!(e.payload, ActionPayload::Click { .. }))
        .expect("the click is written");
    let ActionPayload::Click { element, .. } = &written.payload else {
        unreachable!()
    };
    assert_eq!(written.context_id, Some(66168), "in the window clicked");
    assert_eq!(
        written.window_rect,
        Some(rect),
        "with its rectangle at the click"
    );
    assert_eq!(
        written.capture_mode,
        CaptureMode::Coordinate,
        "nothing of the window clicked could be described: a coordinate click"
    );
    assert_eq!(element.selector, "coord:100,200", "at the click's point");
    assert_eq!(
        element.name.as_deref(),
        Some("Game"),
        "named by the clicked window's title, read at the click"
    );
}

// ---------------------------------------------------------------------------
// docent#228: where a settled scroll leaves its container
// ---------------------------------------------------------------------------

/// A list that scrolls vertically only, 42.5 % down its range.
fn scrolled_list() -> ScrollPosition {
    ScrollPosition {
        element: ElementDescription {
            tag: "List".to_string(),
            name: Some("Files".to_string()),
            selector: "List#files".to_string(),
            ..Default::default()
        },
        vertical_percent: 42.5,
        horizontal_percent: -1.0,
    }
}

/// Five wheel events of 100 each, 20 ms apart from now, at the given points.
fn send_wheel_at(harness: &WorkerTestHarness, points: &[(i32, i32)]) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    for (i, &(x, y)) in points.iter().enumerate() {
        let mut raw = make_raw_event(RawEventType::Scroll, 100);
        raw.sequence_id = i as u64 + 1;
        raw.timestamp = now + i as u64 * 20;
        raw.screen_x = x;
        raw.screen_y = y;
        raw.scroll_delta = 100.0;
        harness.send_event(raw);
    }
}

/// The one scroll among `events`: its element, `scroll_top` and `scroll_left`.
fn the_scroll(events: &[ActionEvent]) -> (Option<ElementDescription>, f64, f64) {
    let scrolls: Vec<_> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Scroll {
                element,
                scroll_top,
                scroll_left,
                ..
            } => Some((element.clone(), *scroll_top, *scroll_left)),
            _ => None,
        })
        .collect();
    assert_eq!(scrolls.len(), 1, "one scroll expected, got {scrolls:?}");
    scrolls.into_iter().next().unwrap()
}

/// docent#228: a scroll that settles with no later input carries the
/// container under its last wheel event and the position it was left at, as
/// read when it settled, never a 0 nobody read.
#[test]
fn regression_228_a_settled_scroll_carries_its_container_and_the_position_read() {
    let mut backend = MockBackend::new();
    backend.scroll_position = Some(scrolled_list());
    let points = backend.scroll_points.clone();
    let harness = WorkerTestHarness::new(backend);
    send_wheel_at(
        &harness,
        &[(100, 100), (100, 100), (100, 100), (100, 100), (640, 360)],
    );
    thread::sleep(Duration::from_millis(600));
    let events = harness.shutdown();

    let (element, top, left) = the_scroll(&events);
    let mut element = element.expect("the scroll names its container");
    // A worker describe carries its observed gap to the action's timestamp
    // (session format, `described_after_ms`), like any other worker describe.
    assert!(
        element.described_after_ms.is_some(),
        "the read stamps its gap: {element:?}"
    );
    element.described_after_ms = None;
    assert_eq!(element, scrolled_list().element);
    assert_eq!(top, 42.5);
    assert_eq!(left, -1.0);
    assert_eq!(
        *points.lock().unwrap(),
        vec![(640, 360)],
        "read once, at the last wheel point"
    );
}

/// The modifiers of the one scroll among `events`.
fn the_scroll_modifiers(events: &[ActionEvent]) -> Modifiers {
    let scrolls: Vec<_> = events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Scroll { modifiers, .. } => Some(modifiers.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(scrolls.len(), 1, "one scroll expected, got {scrolls:?}");
    scrolls.into_iter().next().unwrap()
}

/// Wheel events at one point, each with the modifiers given as the hook
/// reads them: (ctrl, shift, alt, meta).
fn send_wheel_with(harness: &WorkerTestHarness, held: &[(bool, bool, bool, bool)]) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    for (i, &modifiers) in held.iter().enumerate() {
        let mut raw = make_raw_event(RawEventType::Scroll, 100);
        raw.sequence_id = i as u64 + 1;
        raw.timestamp = now + i as u64 * 20;
        raw.screen_x = 640;
        raw.screen_y = 360;
        raw.scroll_delta = -120.0;
        raw.modifiers = modifiers;
        harness.send_event(raw);
    }
}

const NO_KEY: (bool, bool, bool, bool) = (false, false, false, false);
const SHIFT_HELD: (bool, bool, bool, bool) = (false, true, false, false);
const CTRL_HELD: (bool, bool, bool, bool) = (true, false, false, false);

// Regression: #1096 — a wheel turned with Shift held, which Chrome scrolls
// sideways, was written as a vertical scroll with nothing saying Shift was
// held, so the file could not say what the person did.
// https://github.com/Arsarneq/docent/issues/1096
#[test]
fn regression_1096_a_wheel_turned_with_shift_held_writes_shift() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    send_wheel_with(&harness, &[SHIFT_HELD; 3]);
    thread::sleep(Duration::from_millis(600));
    let events = harness.shutdown();

    let modifiers = the_scroll_modifiers(&events);
    assert!(
        modifiers.shift,
        "Shift was held at the wheel: {modifiers:?}"
    );
    assert!(!modifiers.ctrl && !modifiers.alt && !modifiers.meta && !modifiers.alt_graph);
}

/// The modifiers and vertical delta of every scroll written, in order.
fn the_scrolls_keys(events: &[ActionEvent]) -> Vec<(Modifiers, f64)> {
    events
        .iter()
        .filter_map(|e| match &e.payload {
            ActionPayload::Scroll {
                modifiers, delta_y, ..
            } => Some((modifiers.clone(), *delta_y)),
            _ => None,
        })
        .collect()
}

/// #1096: a change in the keys held ends the scroll. Shift held for two
/// notches and let go for two more, within the debounce, is two scrolls, each
/// with the keys held at its own notches, so a consumer turns two notches
/// with Shift and two without.
#[test]
fn regression_1096_a_change_in_the_keys_held_ends_the_scroll() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    send_wheel_with(&harness, &[SHIFT_HELD, SHIFT_HELD, NO_KEY, NO_KEY]);
    thread::sleep(Duration::from_millis(600));
    let scrolls = the_scrolls_keys(&harness.shutdown());

    assert_eq!(scrolls.len(), 2, "two scrolls expected, got {scrolls:?}");
    assert!(scrolls[0].0.shift, "the first two notches had Shift held");
    assert!(!scrolls[1].0.shift, "the last two notches had no key held");
    assert_eq!(scrolls[0].1, scrolls[1].1, "two notches each");
}

/// #1096: notches with the same keys held stay one scroll.
#[test]
fn regression_1096_the_same_keys_held_stay_one_scroll() {
    let harness = WorkerTestHarness::new(MockBackend::new());
    send_wheel_with(&harness, &[CTRL_HELD; 4]);
    thread::sleep(Duration::from_millis(600));
    assert!(the_scroll_modifiers(&harness.shutdown()).ctrl);
}

/// docent#228: where no scroll container is found at the point, the scroll
/// names no element and its position is the 0 the docs state as not read.
#[test]
fn regression_228_no_container_found_leaves_the_position_unread() {
    let backend = MockBackend::new();
    let points = backend.scroll_points.clone();
    let harness = WorkerTestHarness::new(backend);
    send_wheel_at(&harness, &[(640, 360); 5]);
    thread::sleep(Duration::from_millis(600));
    let events = harness.shutdown();

    assert_eq!(the_scroll(&events), (None, 0.0, 0.0));
    assert_eq!(*points.lock().unwrap(), vec![(640, 360)]);
}

/// docent#228: a scroll written before it settled (here at the stop) is not
/// read: the container may still be moving, so the position is not known.
#[test]
fn regression_228_a_scroll_written_before_it_settled_is_not_read() {
    let mut backend = MockBackend::new();
    backend.scroll_position = Some(scrolled_list());
    let points = backend.scroll_points.clone();
    let harness = WorkerTestHarness::new(backend);
    send_wheel_at(&harness, &[(640, 360); 5]);
    thread::sleep(Duration::from_millis(50));
    let events = harness.shutdown();

    assert_eq!(the_scroll(&events), (None, 0.0, 0.0));
    assert!(
        points.lock().unwrap().is_empty(),
        "no read for a scroll not settled"
    );
}

// ---------------------------------------------------------------------------
// The element described at its focus change (desktop capture DCP-16,
// docent#996). Seen on Windows in Notepad's Save As dialog, whose parts share
// one window handle: an Escape was described after it had closed the dialog,
// and a Shift+Tab after the person had pressed on, and each named no element.
// ---------------------------------------------------------------------------

mod described_at_its_focus_change {
    use super::*;
    use docent_desktop_lib::capture::{LocatorEntry, LocatorMatch};

    /// The object id of a window's client area in a focus report.
    const CLIENT: i64 = -4;
    /// The count of the focus report that named the part.
    const AT_REPORT: u64 = 2;

    /// A part of the dialog's item view, with a locator.
    fn part(tag: &str, name: &str) -> ElementDescription {
        let mut element = scene_element(tag, &format!("Dialog > {tag}:{name}"), None);
        element.locators = vec![LocatorEntry::AutomationId {
            value: name.to_string(),
            stats: LocatorMatch {
                match_count: Some(1),
                match_index: Some(Some(0)),
            },
        }];
        element
    }

    /// The document behind the dialog, in front once the dialog closed.
    fn dialog_closed() -> FocusScene {
        FocusScene {
            epoch: AT_REPORT + FOCUS_EPOCH_PERSON_STEP + 1,
            foreground: OTHER_WINDOW,
            element: scene_element("Edit", "Document > Edit:Text Editor", Some("text")),
        }
    }

    /// A worker over `scene` whose accessibility interfaces give `named` for
    /// the focus report on child `3` of the dialog's item view.
    fn worker(
        scene: FocusScene,
        named: Option<ElementDescription>,
    ) -> (
        WorkerTestHarness,
        Arc<Mutex<FocusScene>>,
        Arc<Mutex<Controls>>,
    ) {
        let mut controls = Controls::default();
        if let Some(element) = named {
            controls.reported.insert((FIELD, CLIENT, 3), element);
        }
        let (backend, scene, _, controls) = MovingFocusBackend::with_controls(scene, controls);
        (WorkerTestHarness::new(backend), scene, controls)
    }

    /// The focus report on child `3` of the dialog's item view, counted as
    /// `epoch`, handed to the worker to describe.
    fn report(harness: &WorkerTestHarness, epoch: u64) {
        harness.pending.lock().unwrap().focus_looks.expect(epoch);
        harness
            .event_tx
            .send(WorkerMessage::DescribeFocus {
                window: FIELD,
                object: CLIENT,
                child: 3,
                epoch,
            })
            .unwrap();
    }

    /// A key of the dialog pressed under the count `epoch`.
    fn key_under(seq: u64, key_code: u32, epoch: u64) -> RawEvent {
        let mut key = in_dialog(layout_key(seq, now_ms(), key_code));
        key.focus_epoch = epoch;
        key
    }

    fn the_key_element(events: &[ActionEvent]) -> ElementDescription {
        events
            .iter()
            .find_map(|e| match &e.payload {
                ActionPayload::Key { element, .. } => Some(element.clone()),
                _ => None,
            })
            .expect("a key")
    }

    // Regression for docent#996: Escape pressed in a dialog closed the dialog
    // before a worker described the key, and the key named no element (tag
    // `Unknown`, no locator candidates), though a program had reported the
    // focus change that brought the focus to the part before the key.
    #[test]
    fn regression_996_a_key_that_closed_its_window_names_the_element_its_focus_change_named() {
        let (harness, _scene, _) = worker(dialog_closed(), Some(part("SplitButton", "Name")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x1B, AT_REPORT)); // Escape
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Escape on Dialog > SplitButton:Name"],
            "got {events:?}"
        );
        let element = the_key_element(&events);
        assert_eq!(element.tag, "SplitButton");
        assert_eq!(element.locators.len(), 1, "its locator candidates");
        assert!(
            element.described_after_ms.is_some(),
            "stamped like any element"
        );
    }

    // Regression for docent#996: a Shift+Tab described after the person had
    // pressed the next key named no element, though the dialog was still in
    // front. It names the element of its own focus change, not the one that
    // has the focus by then.
    #[test]
    fn regression_996_a_key_described_after_the_person_pressed_on_names_its_own_element() {
        let pressed_on = FocusScene {
            epoch: AT_REPORT + 2 * FOCUS_EPOCH_PERSON_STEP + 1,
            foreground: DIALOG,
            element: part("Button", "Cancel"),
        };
        let (harness, _scene, _) = worker(pressed_on, Some(part("SplitButton", "Name")));
        report(&harness, AT_REPORT);
        let mut key = key_under(1, 0x09, AT_REPORT); // Tab
        key.modifiers = (false, true, false, false);
        harness.send_event(key);
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Tab on Dialog > SplitButton:Name"],
            "got {events:?}"
        );
    }

    /// A key pressed under another count than the report's had a focus change
    /// between the two: the report's element is not the key's.
    #[test]
    fn a_key_under_another_count_than_the_report_names_no_element() {
        let (harness, _scene, _) = worker(dialog_closed(), Some(part("SplitButton", "Name")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x1B, AT_REPORT + 1));
        harness.send_event(key_under(2, 0x1B, AT_REPORT + FOCUS_EPOCH_PERSON_STEP));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Escape on ", "key Escape on "],
            "got {events:?}"
        );
    }

    /// A report in another window says nothing of a key of the dialog, also
    /// under one count.
    #[test]
    fn a_report_in_another_window_gives_a_key_no_element() {
        let mut controls = Controls::default();
        controls
            .reported
            .insert((OTHER_WINDOW, CLIENT, 3), part("Edit", "Elsewhere"));
        let (backend, _scene, _, _controls) =
            MovingFocusBackend::with_controls(dialog_closed(), controls);
        let harness = WorkerTestHarness::new(backend);
        harness
            .event_tx
            .send(WorkerMessage::DescribeFocus {
                window: OTHER_WINDOW,
                object: CLIENT,
                child: 3,
                epoch: AT_REPORT,
            })
            .unwrap();
        harness.send_event(key_under(1, 0x1B, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(typed_actions_of(&events), vec!["key Escape on "]);
    }

    /// A key that names an element today names the same one: the element of
    /// the focus change is taken only where nothing else gives one.
    #[test]
    fn a_key_whose_focused_element_is_read_does_not_take_the_reports() {
        let in_front = FocusScene {
            epoch: AT_REPORT,
            foreground: DIALOG,
            element: part("Edit", "File name"),
        };
        let (harness, _scene, _) = worker(in_front, Some(part("SplitButton", "Name")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x1B, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Escape on Dialog > Edit:File name"]
        );
    }

    /// The dialog in front after a program reported a focus change behind
    /// the key pressed under [`AT_REPORT`]: the key's own step, then the
    /// report, and `element` has the focus.
    fn focus_arrived_at(element: ElementDescription) -> FocusScene {
        FocusScene {
            epoch: AT_REPORT + FOCUS_EPOCH_PERSON_STEP + 1,
            foreground: DIALOG,
            element,
        }
    }

    // Regression for docent#996: a Tab pressed on "File name:" in a save
    // dialog and described after the program had reported the focus at the
    // next control was recorded on that next control, though the field it
    // was pressed on had been described at its own focus change.
    #[test]
    fn regression_996_a_key_described_after_a_reported_focus_change_names_the_element_it_was_pressed_on(
    ) {
        let (harness, _scene, _) = worker(
            focus_arrived_at(part("ComboBox", "Save as type")),
            Some(part("Edit", "File name")),
        );
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x09, AT_REPORT)); // Tab
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Tab on Dialog > Edit:File name"],
            "got {events:?}"
        );
        let element = the_key_element(&events);
        assert_eq!(element.locators.len(), 1, "its locator candidates");
        assert!(element.described_after_ms.is_some());
    }

    /// With no element described at the key's own focus change, the key is
    /// recorded on the focused element as the worker finds it.
    #[test]
    fn a_key_behind_a_reported_focus_change_with_no_description_names_the_focused_element() {
        let (harness, _scene, _) = worker(focus_arrived_at(part("ComboBox", "Save as type")), None);
        harness.send_event(key_under(1, 0x09, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Tab on Dialog > ComboBox:Save as type"],
            "got {events:?}"
        );
    }

    /// A key that enters text is not recorded on the element described at
    /// its focus change: that element was not read for the key.
    #[test]
    fn a_text_key_behind_a_reported_focus_change_does_not_take_the_described_element() {
        // A text key takes no step of its own: the report alone moved the
        // count.
        let reported = FocusScene {
            epoch: AT_REPORT + 1,
            foreground: DIALOG,
            element: part("ComboBox", "Save as type"),
        };
        let (harness, _scene, _) = worker(reported, Some(part("Edit", "File name")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x41, AT_REPORT)); // a
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key a on Dialog > ComboBox:Save as type"],
            "got {events:?}"
        );
    }

    /// The key's own step alone is no reported focus change: the key keeps
    /// the focused element, and with it the value changes behind it.
    #[test]
    fn a_key_with_no_reported_focus_change_since_its_press_names_the_focused_element() {
        let own_step_only = FocusScene {
            epoch: AT_REPORT + FOCUS_EPOCH_PERSON_STEP,
            foreground: DIALOG,
            element: part("ComboBox", "Save as type"),
        };
        let (harness, _scene, _) = worker(own_step_only, Some(part("Edit", "File name")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x09, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Tab on Dialog > ComboBox:Save as type"],
            "got {events:?}"
        );
    }

    /// Where the element described at the focus change is the one that has
    /// the focus, the key is recorded on the element read for it, and a
    /// value change behind it is still that element's `type`.
    #[test]
    fn a_key_whose_described_element_still_has_the_focus_keeps_its_value_change() {
        let still_there = focus_arrived_at(scene_element(
            "Edit",
            "Dialog > Edit:File name",
            Some("typed"),
        ));
        let (harness, _scene, _) = worker(still_there, Some(part("Edit", "File name")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x08, AT_REPORT)); // Backspace
        let mut change = in_dialog(value_change(2, now_ms(), DIALOG));
        change.focus_epoch = AT_REPORT + FOCUS_EPOCH_PERSON_STEP + 1;
        harness.send_event(change);
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec![
                "key Backspace on Dialog > Edit:File name",
                "type typed on Dialog > Edit:File name"
            ],
            "got {events:?}"
        );
    }

    /// A value change behind a key recorded on the element of its focus
    /// change is the focused element's, not the key's: it writes no `type`.
    #[test]
    fn a_value_change_behind_a_key_recorded_on_the_element_it_was_pressed_on_writes_no_type() {
        let next = focus_arrived_at(scene_element("Edit", "Dialog > Edit:Next", Some("typed")));
        let (harness, _scene, _) = worker(next, Some(part("Edit", "File name")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x08, AT_REPORT)); // Backspace
        let mut change = in_dialog(value_change(2, now_ms(), DIALOG));
        change.focus_epoch = AT_REPORT + FOCUS_EPOCH_PERSON_STEP + 1;
        harness.send_event(change);
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Backspace on Dialog > Edit:File name"],
            "got {events:?}"
        );
    }

    /// A paste key recorded on the element it was pressed on marks that
    /// element, and the mark covers the window's fields: typing afterwards
    /// in the field that has the focus, whose value can hold what a program
    /// pasted there, writes no `type` with that value.
    #[test]
    fn a_paste_key_recorded_on_the_element_it_was_pressed_on_keeps_the_pasted_text_out() {
        let next = focus_arrived_at(scene_element(
            "Edit",
            "Dialog > Edit:Next",
            Some("pasted textx"),
        ));
        let (harness, _scene, _) = worker(next, Some(part("Edit", "File name")));
        report(&harness, AT_REPORT);
        let mut paste = key_under(1, 0x56, AT_REPORT); // Ctrl+V
        paste.modifiers = (true, false, false, false);
        harness.send_event(paste);
        thread::sleep(Duration::from_millis(200));
        let arrived = AT_REPORT + FOCUS_EPOCH_PERSON_STEP + 1;
        harness.send_event(key_under(2, 0x58, arrived)); // x
        let mut change = in_dialog(value_change(3, now_ms(), DIALOG));
        change.focus_epoch = arrived;
        harness.send_event(change);
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();

        let written = typed_actions_of(&events);
        assert_eq!(
            written.first().map(String::as_str),
            Some("key v on Dialog > Edit:File name"),
            "got {events:?}"
        );
        assert!(
            written.iter().all(|action| !action.contains("pasted text")),
            "got {events:?}"
        );
    }

    /// An element described in another top-level window is not the key's.
    #[test]
    fn a_key_behind_a_reported_focus_change_takes_no_element_of_another_window() {
        let (harness, _scene, _) = worker(focus_arrived_at(part("ComboBox", "Save as type")), None);
        let looks = Arc::clone(&harness.pending.lock().unwrap().focus_looks);
        looks.expect(AT_REPORT);
        looks.answer(AT_REPORT, OTHER_WINDOW, Some(part("Edit", "Elsewhere")));
        harness.send_event(key_under(1, 0x09, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Tab on Dialog > ComboBox:Save as type"],
            "got {events:?}"
        );
    }

    /// A key that has the focused element does not wait for a description
    /// still on its way: it is written on the focused element at once, and
    /// the description stays for a key that needs it.
    #[test]
    fn a_key_that_has_the_focused_element_does_not_wait_for_a_description_on_its_way() {
        let (harness, scene, _) = worker(focus_arrived_at(part("ComboBox", "Save as type")), None);
        let looks = Arc::clone(&harness.pending.lock().unwrap().focus_looks);
        looks.expect(AT_REPORT);
        let started = std::time::Instant::now();
        harness.send_event(key_under(1, 0x09, AT_REPORT));
        let mut events = Vec::new();
        while events.is_empty() && started.elapsed() < Duration::from_secs(3) {
            events.extend(harness.drain_actions());
        }
        let waited = started.elapsed();
        // The description comes, the dialog closes: the next key under the
        // count takes it.
        looks.answer(AT_REPORT, DIALOG, Some(part("Edit", "File name")));
        *scene.lock().unwrap() = dialog_closed();
        harness.send_event(key_under(2, 0x1B, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        events.extend(harness.shutdown());

        // A key that waited would take the half second and the drain's own
        // quiet time on top.
        assert!(
            waited < Duration::from_millis(600),
            "no wait for the description, waited {waited:?}"
        );
        assert_eq!(
            typed_actions_of(&events),
            vec![
                "key Tab on Dialog > ComboBox:Save as type",
                "key Escape on Dialog > Edit:File name"
            ],
            "got {events:?}"
        );
    }

    /// Where the accessibility interfaces give no element for the report, the
    /// focused element is the report's while the count stands and the window
    /// is in front.
    #[test]
    fn a_report_that_names_no_element_takes_the_focused_one_while_the_count_stands() {
        let at_report = FocusScene {
            epoch: AT_REPORT,
            foreground: DIALOG,
            element: part("SplitButton", "Name"),
        };
        let (harness, scene, controls) = worker(at_report, None);
        report(&harness, AT_REPORT);
        harness.settled(&controls);
        *scene.lock().unwrap() = dialog_closed();
        harness.send_event(key_under(1, 0x1B, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Escape on Dialog > SplitButton:Name"],
            "got {events:?}"
        );
    }

    /// While a menu is open the focused element is the desktop itself: it
    /// names no control and takes no key, so a report that names no element
    /// describes nothing and the key is recorded on no element.
    #[test]
    fn a_report_that_names_no_element_takes_none_while_the_desktop_is_focused() {
        let at_report = FocusScene {
            epoch: AT_REPORT,
            foreground: DIALOG,
            element: part("SplitButton", "Name"),
        };
        let (harness, scene, controls) = worker(at_report, None);
        controls.lock().unwrap().desktop_focused = true;
        report(&harness, AT_REPORT);
        harness.settled(&controls);
        *scene.lock().unwrap() = dialog_closed();
        harness.send_event(key_under(1, 0x1B, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(typed_actions_of(&events), vec!["key Escape on "]);
    }

    /// The focused element read after the count moved on is not the report's.
    #[test]
    fn a_report_that_names_no_element_takes_none_once_the_count_moved() {
        let moved_on = FocusScene {
            epoch: AT_REPORT + 1,
            foreground: DIALOG,
            element: part("Button", "Cancel"),
        };
        let (harness, scene, controls) = worker(moved_on, None);
        report(&harness, AT_REPORT);
        harness.settled(&controls);
        *scene.lock().unwrap() = dialog_closed();
        harness.send_event(key_under(1, 0x1B, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(typed_actions_of(&events), vec!["key Escape on "]);
    }

    /// A window that does not answer is not asked for the report's element
    /// (a busy or hung program).
    #[test]
    fn a_report_in_a_window_that_does_not_answer_is_not_described() {
        let (harness, _scene, controls) =
            worker(dialog_closed(), Some(part("SplitButton", "Name")));
        controls.lock().unwrap().hung = true;
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x1B, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(typed_actions_of(&events), vec!["key Escape on "]);
        assert_eq!(controls.lock().unwrap().report_looks, 0);
    }

    /// A key that enters text, on an element that can take typed text, stays
    /// the masked `type` on no element: the description is as old as the
    /// focus change, and nothing shows the field had not become a password
    /// field since (DCP-11).
    #[test]
    fn a_text_key_on_a_field_described_at_its_focus_change_stays_masked_on_no_element() {
        let (harness, _scene, _) = worker(dialog_closed(), Some(part("Edit", "File name")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x41, AT_REPORT)); // a
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["type •••••••• on "],
            "got {events:?}"
        );
    }

    /// A dead key counts as a key that enters text, as in a password field
    /// (DCP-9): on an element described at its focus change it stays the
    /// masked `type` on no element too, and no `key` (DCP-17).
    #[test]
    fn a_dead_key_on_a_field_described_at_its_focus_change_stays_masked_on_no_element() {
        let (harness, _scene, _) = worker(dialog_closed(), Some(part("Edit", "File name")));
        report(&harness, AT_REPORT);
        let mut dead = super::dead_key(1);
        dead.focus_epoch = AT_REPORT;
        harness.send_event(dead);
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["type •••••••• on "],
            "got {events:?}"
        );
    }

    /// A key that enters text takes no element that was not read for the key
    /// itself, whatever the element is: it stays the masked `type` on no
    /// element (DCP-11).
    #[test]
    fn a_text_key_on_a_control_that_takes_no_text_stays_masked_on_no_element() {
        let (harness, _scene, _) = worker(dialog_closed(), Some(part("Button", "Save")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x20, AT_REPORT)); // space bar
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["type •••••••• on "],
            "got {events:?}"
        );
    }

    /// A report that sixteen later ones pushed out is not described when its
    /// turn comes: no key can take it, and the program is not asked.
    #[test]
    fn a_report_no_key_can_take_any_more_is_not_described() {
        let (harness, _scene, controls) = worker(dialog_closed(), Some(part("Button", "Save")));
        let looks = Arc::clone(&harness.pending.lock().unwrap().focus_looks);
        for later in 0..=16 {
            looks.expect(AT_REPORT + later);
        }
        harness
            .event_tx
            .send(WorkerMessage::DescribeFocus {
                window: FIELD,
                object: CLIENT,
                child: 3,
                epoch: AT_REPORT,
            })
            .unwrap();
        thread::sleep(Duration::from_millis(200));
        harness.shutdown();

        assert_eq!(controls.lock().unwrap().report_looks, 0);
    }

    /// A value change behind a key recorded on the element of its focus
    /// change writes no `type`: the element was not read for the key.
    #[test]
    fn a_value_change_behind_such_a_key_writes_no_type() {
        let pressed_on = FocusScene {
            epoch: AT_REPORT + 2 * FOCUS_EPOCH_PERSON_STEP + 1,
            foreground: DIALOG,
            element: scene_element("Edit", "Dialog > Edit:File name", Some("typed")),
        };
        let (harness, _scene, _) = worker(pressed_on, Some(part("SplitButton", "Name")));
        report(&harness, AT_REPORT);
        harness.send_event(key_under(1, 0x09, AT_REPORT)); // Tab
        let mut change = in_dialog(value_change(2, now_ms(), DIALOG));
        change.focus_epoch = AT_REPORT + 2 * FOCUS_EPOCH_PERSON_STEP + 1;
        harness.send_event(change);
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Tab on Dialog > SplitButton:Name"],
            "got {events:?}"
        );
    }

    /// A key reached while the description of its focus change is still
    /// being made on another worker waits for it.
    #[test]
    fn a_key_waits_for_the_description_of_its_focus_change() {
        let (harness, _scene, _) = worker(dialog_closed(), None);
        let looks = Arc::clone(&harness.pending.lock().unwrap().focus_looks);
        looks.expect(AT_REPORT);
        harness.send_event(key_under(1, 0x1B, AT_REPORT));
        thread::sleep(Duration::from_millis(150));
        looks.answer(AT_REPORT, DIALOG, Some(part("SplitButton", "Name")));
        thread::sleep(Duration::from_millis(300));
        let events = harness.shutdown();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Escape on Dialog > SplitButton:Name"],
            "got {events:?}"
        );
    }

    /// A description that does not come is waited for once: the first key
    /// that asked for it waits half a second, and the keys under the same
    /// count behind it do not wait again.
    #[test]
    fn a_description_that_does_not_come_is_waited_for_once() {
        let (harness, _scene, _) = worker(dialog_closed(), None);
        let looks = Arc::clone(&harness.pending.lock().unwrap().focus_looks);
        looks.expect(AT_REPORT);
        let started = std::time::Instant::now();
        for seq in 1..=4 {
            harness.send_event(key_under(seq, 0x1B, AT_REPORT));
        }
        let mut events = Vec::new();
        while events.len() < 4 && started.elapsed() < Duration::from_secs(5) {
            events.extend(harness.drain_actions());
        }
        let waited = started.elapsed();
        // Come too late: the keys were written with no element.
        looks.answer(AT_REPORT, DIALOG, Some(part("SplitButton", "Name")));
        harness.shutdown();

        assert_eq!(typed_actions_of(&events), vec!["key Escape on "; 4]);
        assert!(
            waited >= Duration::from_millis(450) && waited < Duration::from_millis(1400),
            "one wait of half a second for four keys, waited {waited:?}"
        );
    }

    /// A pool of `count` workers that note what they are sent: `key` for an
    /// event and `look` for a focus report to describe.
    fn noting_pool(count: usize) -> (WorkerPool, Vec<Arc<Mutex<Vec<&'static str>>>>) {
        let (action_tx, _action_rx) = mpsc::channel::<ActionEvent>();
        let sent: Vec<Arc<Mutex<Vec<&'static str>>>> = (0..count).map(|_| Arc::default()).collect();
        let worker_sent = sent.clone();
        let pool = WorkerPool::new(
            count,
            action_tx,
            move |index, rx, _len, _sender, _pending| {
                let sent = Arc::clone(&worker_sent[index]);
                thread::spawn(move || loop {
                    match rx.recv() {
                        Ok(WorkerMessage::Event(_)) => sent.lock().unwrap().push("key"),
                        Ok(WorkerMessage::DescribeFocus { .. }) => {
                            sent.lock().unwrap().push("look")
                        }
                        Ok(WorkerMessage::Shutdown) | Err(_) => break,
                        Ok(_) => {}
                    }
                })
            },
        );
        (pool, sent)
    }

    /// The description is made by a worker other than the one the keys go
    /// to, so no key waits behind it.
    #[test]
    fn the_pool_has_a_worker_other_than_the_typing_worker_describe_the_report() {
        let (mut pool, sent) = noting_pool(3);
        pool.dispatch(key_under(1, 0x09, AT_REPORT));
        for _ in 0..4 {
            pool.describe_focus(FIELD, CLIENT, 3, AT_REPORT);
        }
        pool.shutdown();
        let sent: Vec<Vec<&'static str>> = sent.iter().map(|w| w.lock().unwrap().clone()).collect();
        let typing: Vec<_> = sent.iter().filter(|w| w.contains(&"key")).collect();
        assert_eq!(
            typing,
            vec![&vec!["key"]],
            "one worker got the key and no look: {sent:?}"
        );
        assert_eq!(sent.iter().flatten().filter(|m| **m == "look").count(), 4);
    }

    /// A description waiting in a worker's queue counts as work of that
    /// worker: the next one goes to the other, and neither piles up.
    #[test]
    fn descriptions_are_spread_over_the_workers_by_what_waits_in_their_queues() {
        let (mut pool, sent) = noting_pool(3);
        pool.dispatch(key_under(1, 0x09, AT_REPORT));
        for _ in 0..4 {
            pool.describe_focus(FIELD, CLIENT, 3, AT_REPORT);
        }
        pool.shutdown();
        let looks: Vec<usize> = sent
            .iter()
            .map(|w| w.lock().unwrap().iter().filter(|m| **m == "look").count())
            .filter(|n| *n > 0)
            .collect();
        assert_eq!(looks, vec![2, 2]);
    }

    /// A pool of one worker describes no report: its keys would wait behind
    /// the description. Nor does a platform that counts no focus changes.
    #[test]
    fn a_pool_of_one_worker_and_a_platform_with_no_focus_count_describe_no_report() {
        let (mut pool, sent) = noting_pool(1);
        pool.describe_focus(FIELD, CLIENT, 3, AT_REPORT);
        pool.shutdown();
        assert!(sent[0].lock().unwrap().is_empty());

        let (mut pool, sent) = noting_pool(3);
        pool.describe_focus(FIELD, CLIENT, 3, 0);
        pool.shutdown();
        assert!(sent.iter().all(|w| w.lock().unwrap().is_empty()));
    }

    /// Through the pool: one worker describes the report while the typing
    /// worker takes the key, and the key names the report's element.
    #[test]
    fn regression_996_through_the_pool_the_key_names_the_element_another_worker_described() {
        let mut controls = Controls::default();
        controls
            .reported
            .insert((FIELD, CLIENT, 3), part("SplitButton", "Name"));
        let scene = Arc::new(Mutex::new(dialog_closed()));
        let controls = Arc::new(Mutex::new(controls));
        let (action_tx, action_rx) = mpsc::channel::<ActionEvent>();
        let mut pool = WorkerPool::new(2, action_tx, move |index, rx, len, sender, pending| {
            let (mut backend, _, _) = MovingFocusBackend::new(dialog_closed());
            backend.scene = Arc::clone(&scene);
            backend.controls = Arc::clone(&controls);
            thread::spawn(move || {
                worker_loop(
                    index,
                    backend,
                    rx,
                    len,
                    sender,
                    Arc::new(AtomicU32::new(0)),
                    pending,
                    None,
                );
            })
        });
        pool.describe_focus(FIELD, CLIENT, 3, AT_REPORT);
        pool.dispatch(key_under(1, 0x1B, AT_REPORT));
        thread::sleep(Duration::from_millis(300));
        pool.shutdown();
        let events: Vec<ActionEvent> = action_rx.try_iter().collect();

        assert_eq!(
            typed_actions_of(&events),
            vec!["key Escape on Dialog > SplitButton:Name"],
            "got {events:?}"
        );
    }
}

/// The same keys with a pause before the `x`, in a program ahead of the
/// reader: the field read at the second dead key's press already holds its
/// accents, and its value change is taken before the `x`. The dead key is a
/// key with no `type`, and the `x` is the field's `type`.
#[test]
fn regression_773_a_dead_key_whose_field_was_read_ahead_is_a_key_before_a_later_character_key() {
    assert_eq!(
        dead_key_arrow_dead_key_and_a_character(
            &[
                ("a", 1),
                ("ab", 2),
                ("ab", 3),
                ("a\u{b4}\u{b4}b", 5),
                ("a\u{b4}\u{b4}b", 5),
                ("a\u{b4}\u{b4}xb", 6)
            ],
            true
        ),
        vec![
            "type ab",
            "key Dead",
            "key ArrowLeft",
            "key Dead",
            "type a\u{b4}\u{b4}xb"
        ]
    );
}

// ---------------------------------------------------------------------------
// An element a worker describes for an event, and the process that provides
// it (DCP-14): the scope filters judged the event's process, and the element
// is written only where they keep its own.
// ---------------------------------------------------------------------------

mod described_element_scope {
    use super::*;
    use docent_desktop_lib::capture::{CaptureMode, ProvidedBy};

    /// A process the scope filters leave out (not the target, or Docent's).
    const LEFT_OUT: u32 = 77;
    /// A process, other than the event's, that the scope filters keep.
    const KEPT: u32 = 55;
    /// What the left-out program shows; never to be written.
    const ITS_TEXT: &str = "Private notes";

    /// The rectangle a window handle stands for in these cases.
    fn rect_of(window_handle: i64) -> docent_desktop_lib::capture::WindowRect {
        docent_desktop_lib::capture::WindowRect {
            x: window_handle as i32,
            y: 7,
            width: 640,
            height: 480,
        }
    }

    /// A backend whose focused element and element at every point is
    /// `element`, and whose scope filters keep every process but
    /// [`LEFT_OUT`]. `asked` lists the processes the filters were asked about.
    struct ScopeBackend {
        element: ElementDescription,
        selection: Option<SelectionControl>,
        /// The selected item, read from the focus again after the element:
        /// the focus can have moved on between the two reads.
        selected_item: Option<ElementDescription>,
        /// No element can be described: only the selected item is read.
        describes_nothing: bool,
        asked: Arc<Mutex<Vec<(u32, i64)>>>,
    }

    /// An element `process_id` provides, in `window` (`0`: none resolved).
    fn provided(tag: &str, process_id: u32, window: i64) -> ElementDescription {
        let mut element = scene_element(tag, &format!("Other > {tag}:{ITS_TEXT}"), Some(ITS_TEXT));
        element.provided_by = Some(ProvidedBy { process_id, window });
        element
    }

    fn backend(element: ElementDescription) -> ScopeBackend {
        ScopeBackend {
            element,
            selection: None,
            selected_item: None,
            describes_nothing: false,
            asked: Arc::new(Mutex::new(Vec::new())),
        }
    }

    impl AccessibilityBackend for ScopeBackend {
        fn init(&mut self) -> Result<(), CaptureError> {
            Ok(())
        }
        fn cleanup(&mut self) {}
        fn element_at_point(&self, _x: i32, _y: i32) -> Option<ElementDescription> {
            Some(self.element.clone())
        }
        fn focused_element(&self) -> Option<ElementDescription> {
            (!self.describes_nothing).then(|| self.element.clone())
        }
        fn selection_control(&self, _raw: &RawEvent) -> Option<SelectionControl> {
            self.selection.clone()
        }
        fn window_title(&self, _window_handle: i64) -> String {
            "Recorded".to_string()
        }
        fn process_name(&self, _window_handle: i64) -> String {
            "recorded.exe".to_string()
        }
        fn read_file_dialog_path(&self, _window_handle: i64) -> Option<(String, String)> {
            None
        }
        fn root_window_handle(&self, window_handle: i64) -> i64 {
            window_handle
        }
        fn window_rect(
            &self,
            window_handle: i64,
        ) -> Option<docent_desktop_lib::capture::WindowRect> {
            Some(rect_of(window_handle))
        }
        fn selected_item_name(&self, _window_handle: i64) -> Option<(ElementDescription, String)> {
            let item = self.selected_item.clone()?;
            let name = item.text.clone().unwrap_or_default();
            Some((item, name))
        }
        fn process_id_of(&self, window_handle: i64) -> u32 {
            // The event's window is its process's; every other window is
            // another process's.
            if window_handle == DIALOG {
                EVENT_PROCESS
            } else {
                KEPT
            }
        }
        fn scope_keeps_process(&self, process_id: u32, window: i64) -> bool {
            self.asked.lock().unwrap().push((process_id, window));
            process_id != LEFT_OUT
        }
        /// The scrolled container at every point is `element`.
        fn scroll_position_at_point(&self, _x: i32, _y: i32) -> Option<ScrollPosition> {
            Some(ScrollPosition {
                element: self.element.clone(),
                vertical_percent: 40.0,
                horizontal_percent: -1.0,
            })
        }
    }

    /// What one event of `event_type`, named `DIALOG` and of
    /// [`EVENT_PROCESS`], writes against `backend`.
    fn written(backend: ScopeBackend, event_type: RawEventType) -> Vec<ActionEvent> {
        written_for(backend, make_raw_event(event_type, DIALOG))
    }

    fn written_for(backend: ScopeBackend, mut raw: RawEvent) -> Vec<ActionEvent> {
        let harness = WorkerTestHarness::new(backend);
        raw.sequence_id = 1;
        harness.send_event(raw);
        thread::sleep(Duration::from_millis(100));
        harness.shutdown()
    }

    /// The elements written, each with its action's mode and context.
    fn elements_of(events: &[ActionEvent]) -> Vec<(&ElementDescription, CaptureMode, Option<i64>)> {
        events
            .iter()
            .flat_map(|e| {
                let elements: Vec<&ElementDescription> = match &e.payload {
                    ActionPayload::Focus { element }
                    | ActionPayload::Select { element, .. }
                    | ActionPayload::Click { element, .. }
                    | ActionPayload::RightClick { element, .. }
                    | ActionPayload::DragStart { element, .. } => vec![element],
                    ActionPayload::Drop {
                        element,
                        source_element,
                        ..
                    } => std::iter::once(element).chain(source_element).collect(),
                    _ => vec![],
                };
                elements
                    .into_iter()
                    .map(|element| (element, e.capture_mode.clone(), e.context_id))
            })
            .collect()
    }

    /// Nothing written holds a word the left-out program shows.
    fn assert_nothing_of_the_left_out_program(events: &[ActionEvent]) {
        let written = serde_json::to_string(events).unwrap();
        assert!(!written.contains(ITS_TEXT), "got {written}");
        assert!(!written.contains("Other >"), "got {written}");
    }

    // ---- select ----------------------------------------------------------

    fn list_control(process_id: u32, window: i64) -> SelectionControl {
        SelectionControl {
            element: provided("List", process_id, window),
            item: Some(ITS_TEXT.to_string()),
            nothing_chosen: false,
            holds_focus: true,
            own_edit: 0,
        }
    }

    /// The control of a selection is read from the focus where the event's
    /// window names none: a control a left-out process provides writes no
    /// `select`.
    #[test]
    fn a_select_in_a_control_a_left_out_process_provides_writes_nothing() {
        let mut scope = backend(provided("List", LEFT_OUT, DIALOG));
        scope.selection = Some(list_control(LEFT_OUT, DIALOG));
        let events = written(scope, RawEventType::Selection);
        assert_eq!(elements_of(&events), vec![], "got {events:?}");
        assert_nothing_of_the_left_out_program(&events);
    }

    /// Where no control was read, the focused element stands for it: one a
    /// left-out process provides writes no `select`, whatever it is (a list,
    /// or a field whose value would be the `select`'s).
    #[test]
    fn a_select_described_from_a_focused_element_of_a_left_out_process_writes_nothing() {
        for tag in ["List", "Edit"] {
            let events = written(backend(provided(tag, LEFT_OUT, 0)), RawEventType::Selection);
            assert_eq!(elements_of(&events), vec![], "{tag}: got {events:?}");
            assert_nothing_of_the_left_out_program(&events);
        }
    }

    /// As DCP-14 states it: a control in another window of
    /// another process is not the one the event's window reported, also
    /// where the filters keep that process.
    #[test]
    fn a_select_in_a_control_in_another_process_s_window_writes_nothing() {
        let mut scope = backend(provided("List", KEPT, NOTEPAD));
        scope.selection = Some(list_control(KEPT, NOTEPAD));
        let events = written(scope, RawEventType::Selection);
        assert_eq!(elements_of(&events), vec![], "got {events:?}");
        let events = written(
            backend(provided("List", KEPT, NOTEPAD)),
            RawEventType::Selection,
        );
        assert_eq!(elements_of(&events), vec![], "got {events:?}");
    }

    /// The item chosen is read from the focus after the control was
    /// described, and the focus can have moved on in between: an item a
    /// left-out process provides, or one in another process's window, is
    /// not the `select`'s value. The control's own name is, as where no
    /// item is readable.
    #[test]
    fn a_select_takes_no_value_from_an_item_outside_the_scope() {
        for item in [
            provided("ListItem", LEFT_OUT, DIALOG),
            provided("ListItem", 0, DIALOG),
            provided("ListItem", KEPT, NOTEPAD),
        ] {
            let mut list = scene_element("List", "Dialog > List:Fruit", None);
            list.provided_by = Some(ProvidedBy {
                process_id: EVENT_PROCESS,
                window: DIALOG,
            });
            let mut scope = backend(list);
            scope.selected_item = Some(item.clone());
            let events = written(scope, RawEventType::Selection);
            let values: Vec<&str> = events
                .iter()
                .filter_map(|e| match &e.payload {
                    ActionPayload::Select { value, .. } => Some(value.as_str()),
                    _ => None,
                })
                .collect();
            assert_eq!(values, vec!["Dialog > List:Fruit"], "{item:?}");
            assert_nothing_of_the_left_out_program(&events);
        }
    }

    /// Where the control could not be described, the `select` is the
    /// stand-in with the item as its value: an item outside the scope
    /// leaves the value empty.
    #[test]
    fn a_select_on_an_undescribed_control_takes_no_value_from_an_item_outside_the_scope() {
        let mut scope = backend(provided("List", EVENT_PROCESS, DIALOG));
        scope.describes_nothing = true;
        scope.selected_item = Some(provided("ListItem", LEFT_OUT, DIALOG));
        let events = written(scope, RawEventType::Selection);
        let selects: Vec<(&str, &str)> = events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Select { element, value } => {
                    Some((element.tag.as_str(), value.as_str()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(selects, vec![("Unknown", "")], "got {events:?}");
        assert_nothing_of_the_left_out_program(&events);
    }

    /// An item the event's own process provides is the value, as before.
    #[test]
    fn a_select_takes_the_value_of_an_item_in_scope() {
        let mut scope = backend(provided("List", EVENT_PROCESS, DIALOG));
        scope.selected_item = Some(provided("ListItem", EVENT_PROCESS, DIALOG));
        let events = written(scope, RawEventType::Selection);
        assert!(
            events.iter().any(|e| matches!(
                &e.payload,
                ActionPayload::Select { value, .. } if value == ITS_TEXT
            )),
            "got {events:?}"
        );
    }

    /// A control a kept process provides inside the event's window is
    /// written.
    #[test]
    fn a_select_in_a_control_a_kept_process_provides_inside_the_events_window_is_written() {
        let mut scope = backend(provided("List", KEPT, DIALOG));
        scope.selection = Some(list_control(KEPT, DIALOG));
        let events = written(scope, RawEventType::Selection);
        assert_eq!(elements_of(&events).len(), 1, "got {events:?}");
    }

    /// An element the event's own process provides is that process's, which
    /// the filters judged before the event reached a worker.
    #[test]
    fn the_filters_are_not_asked_again_about_the_events_own_process() {
        let scope = backend(provided("Button", EVENT_PROCESS, 0));
        let asked = scope.asked.clone();
        let events = written(scope, RawEventType::Click);
        assert_eq!(elements_of(&events).len(), 1, "got {events:?}");
        assert_eq!(*asked.lock().unwrap(), vec![]);
    }

    // ---- click, right-click, drag start, drop ----------------------------

    /// The stand-in of a point where nothing resolved (DCP-3), named by the
    /// window the input was in.
    fn is_the_stand_in(element: &ElementDescription) -> bool {
        element.tag == "unknown"
            && element.name.as_deref() == Some("Recorded")
            && element.selector == "coord:100,200"
            && element.locators.is_empty()
    }

    /// The person's press is in the recording's scope and is written; the
    /// element a left-out process provides at its point by the time a worker
    /// describes it is not.
    #[test]
    fn a_press_whose_point_holds_an_element_of_a_left_out_process_is_written_with_the_stand_in() {
        for event_type in [
            RawEventType::Click,
            RawEventType::RightClick,
            RawEventType::DragStart {
                source_coords: (100, 200),
            },
            RawEventType::Drop {
                source_coords: None,
            },
        ] {
            let events = written(
                backend(provided("Button", LEFT_OUT, NOTEPAD)),
                event_type.clone(),
            );
            let elements = elements_of(&events);
            assert_eq!(elements.len(), 1, "{event_type:?}: got {events:?}");
            let (element, mode, context) = &elements[0];
            assert!(is_the_stand_in(element), "{event_type:?}: got {element:?}");
            assert_eq!(*mode, CaptureMode::Coordinate, "{event_type:?}");
            assert_eq!(*context, Some(DIALOG), "{event_type:?}");
            assert_nothing_of_the_left_out_program(&events);
        }
    }

    /// A drop states where its drag began: the stand-in its drag start
    /// wrote, not the element of the left-out process.
    #[test]
    fn a_drop_names_the_stand_in_its_drag_start_wrote() {
        let harness = WorkerTestHarness::new(backend(provided("Button", LEFT_OUT, NOTEPAD)));
        let mut start = make_raw_event(
            RawEventType::DragStart {
                source_coords: (100, 200),
            },
            DIALOG,
        );
        start.sequence_id = 1;
        let mut drop = make_raw_event(
            RawEventType::Drop {
                source_coords: Some((100, 200)),
            },
            DIALOG,
        );
        drop.sequence_id = 2;
        harness.send_event(start);
        harness.send_event(drop);
        thread::sleep(Duration::from_millis(100));
        let events = harness.shutdown();
        let elements = elements_of(&events);
        assert_eq!(elements.len(), 3, "got {events:?}");
        assert!(elements
            .iter()
            .all(|(element, _, _)| is_the_stand_in(element)));
        assert_nothing_of_the_left_out_program(&events);
    }

    /// The description made at the click, which the hook waited on, is
    /// judged the same way.
    #[test]
    fn a_click_described_at_the_click_on_an_element_of_a_left_out_process_takes_the_stand_in() {
        let mut click = make_raw_event(RawEventType::Click, DIALOG);
        click.pre_captured_element = Some(provided("Button", LEFT_OUT, NOTEPAD));
        // The point now holds an element of the event's own process: the
        // click was described at the click, and nothing is described again.
        let events = written_for(backend(provided("Button", EVENT_PROCESS, DIALOG)), click);
        let elements = elements_of(&events);
        assert_eq!(elements.len(), 1, "got {events:?}");
        assert!(is_the_stand_in(elements[0].0), "got {:?}", elements[0].0);
        assert_eq!(elements[0].1, CaptureMode::Coordinate);
        assert_nothing_of_the_left_out_program(&events);
    }

    /// An application whose window a frame of another process holds: the
    /// press is the frame's process's, the element the application's, which
    /// the filters keep. It is written as described.
    #[test]
    fn a_press_on_an_element_a_kept_process_provides_is_written_as_described() {
        for event_type in [
            RawEventType::Click,
            RawEventType::DragStart {
                source_coords: (100, 200),
            },
            RawEventType::Drop {
                source_coords: None,
            },
        ] {
            let scope = backend(provided("Button", KEPT, DIALOG));
            let asked = scope.asked.clone();
            let events = written(scope, event_type.clone());
            let elements = elements_of(&events);
            assert_eq!(elements.len(), 1, "{event_type:?}: got {events:?}");
            assert_eq!(elements[0].0.tag, "Button", "{event_type:?}");
            assert_eq!(elements[0].1, CaptureMode::Accessibility, "{event_type:?}");
            assert_eq!(*asked.lock().unwrap(), vec![(KEPT, DIALOG)]);
        }
    }

    /// The container a settled scroll is read at, against `backend`: the
    /// scroll's one element, `None` where it names none.
    fn scroll_container(backend: ScopeBackend) -> Option<ElementDescription> {
        let harness = WorkerTestHarness::new(backend);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        for i in 0..5 {
            let mut raw = make_raw_event(RawEventType::Scroll, DIALOG);
            raw.sequence_id = i + 1;
            raw.timestamp = now + i * 20;
            raw.scroll_delta = 100.0;
            harness.send_event(raw);
        }
        thread::sleep(Duration::from_millis(600));
        let events = harness.shutdown();
        let scrolls: Vec<_> = events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Scroll { element, .. } => Some(element.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(scrolls.len(), 1, "one scroll expected, got {events:?}");
        scrolls.into_iter().next().unwrap()
    }

    /// The container is read after the scroll settled, when the window at
    /// the point can have changed: a container a left-out process provides is
    /// not written, and the scroll is.
    #[test]
    fn a_settled_scroll_names_no_container_a_left_out_process_provides() {
        assert_eq!(
            scroll_container(backend(provided("List", LEFT_OUT, DIALOG))),
            None
        );
    }

    #[test]
    fn a_settled_scroll_names_no_container_in_another_process_s_window() {
        assert_eq!(
            scroll_container(backend(provided("List", KEPT, DIALOG + 1))),
            None
        );
    }

    #[test]
    fn a_settled_scroll_names_a_container_a_kept_process_provides_inside_its_window() {
        let container = scroll_container(backend(provided("List", KEPT, DIALOG)));
        assert_eq!(container.map(|c| c.tag), Some("List".to_string()));
    }

    /// A stand-in is read from no provider and states none: a platform that
    /// states no provider for its elements writes them as before.
    #[test]
    fn an_element_that_states_no_provider_is_written() {
        let mut element = provided("Button", LEFT_OUT, DIALOG);
        element.provided_by = None;
        let scope = backend(element);
        let asked = scope.asked.clone();
        let events = written(scope, RawEventType::Click);
        assert_eq!(elements_of(&events)[0].0.tag, "Button", "got {events:?}");
        assert_eq!(*asked.lock().unwrap(), vec![]);
    }
}

/// The second read of a keystroke's field (the one that makes its
/// description whole) cannot make a password field less sensitive, nor move
/// the keystroke to another program, nor leave it no field.
mod second_read_of_a_keys_field {
    use super::*;

    fn password_field() -> FocusScene {
        let mut element = scene_element("Edit", "Dialog > Edit:Password", None);
        element.element_type = Some("password".to_string());
        element.provided_by = Some(docent_desktop_lib::capture::ProvidedBy {
            process_id: 41,
            window: DIALOG,
        });
        FocusScene {
            epoch: 5,
            foreground: DIALOG,
            element,
        }
    }

    fn keys_typed_with(
        whole_read: Option<fn(&ElementDescription) -> ElementDescription>,
    ) -> Vec<ActionEvent> {
        let (mut backend, _scene, _) = MovingFocusBackend::new(password_field());
        backend.whole_read = whole_read;
        let harness = WorkerTestHarness::new(backend);
        harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b's'))));
        thread::sleep(Duration::from_millis(900));
        harness.shutdown()
    }

    fn masked_on_the_password_field() -> Vec<String> {
        vec!["type •••••••• on Dialog > Edit:Password".to_string()]
    }

    #[test]
    fn a_field_gone_by_the_second_read_keeps_the_first_description() {
        // What the platform's whole read gives of an element gone by then:
        // its kind and path unknown, every other property at its default.
        let events = keys_typed_with(Some(|_| ElementDescription {
            tag: "Unknown".into(),
            selector: "Unknown".into(),
            ..Default::default()
        }));
        assert_eq!(typed_actions_of(&events), masked_on_the_password_field());
    }

    #[test]
    fn a_second_read_that_finds_no_password_style_leaves_the_key_masked() {
        let events = keys_typed_with(Some(|first| ElementDescription {
            element_type: None,
            value: Some("s".into()),
            text: Some("s".into()),
            ..first.clone()
        }));
        assert_eq!(typed_actions_of(&events), masked_on_the_password_field());
    }

    #[test]
    fn the_program_of_the_key_is_the_first_reads() {
        let events = keys_typed_with(Some(|first| ElementDescription {
            provided_by: Some(docent_desktop_lib::capture::ProvidedBy {
                process_id: 77,
                window: 9,
            }),
            ..first.clone()
        }));
        let processes: Vec<_> = events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Type { element, .. } | ActionPayload::Key { element, .. } => {
                    Some(element.provided_by.map(|p| p.process_id))
                }
                _ => None,
            })
            .collect();
        assert_eq!(processes, vec![Some(41)]);
    }

    /// A field the storage judges sensitive by its name or id (a card
    /// number, say) whose second read gives other ones: the key carries the
    /// first read's facts, by which the storage still masks it.
    #[test]
    fn the_first_reads_field_facts_go_with_the_key() {
        let (mut backend, _scene, _) = MovingFocusBackend::new(FocusScene {
            epoch: 5,
            foreground: DIALOG,
            element: scene_element("Edit", "Dialog > Edit:cardNumber", None),
        });
        backend.whole_read = Some(|first| ElementDescription {
            id: Some("Dialog > Edit:Notes".into()),
            name: Some("Notes".into()),
            raw_name: None,
            ..first.clone()
        });
        let harness = WorkerTestHarness::new(backend);
        harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'4'))));
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();
        let carried: Vec<_> = events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Type { element, .. } | ActionPayload::Key { element, .. } => Some(
                    element
                        .moved_from
                        .iter()
                        .filter_map(|f| f.id.clone())
                        .collect::<Vec<_>>(),
                ),
                _ => None,
            })
            .collect();
        assert_eq!(carried, vec![vec!["Dialog > Edit:cardNumber".to_string()]]);
    }

    /// The same field's value change, a `type`: its element keeps the first
    /// read's id and name, by which the storage masks a value.
    #[test]
    fn a_field_whose_second_read_lost_its_name_and_id_keeps_the_first_reads() {
        let (mut backend, _scene, _) = MovingFocusBackend::new(FocusScene {
            epoch: 5,
            foreground: DIALOG,
            element: scene_element("Edit", "Dialog > Edit:cardNumber", None),
        });
        backend.whole_read = Some(|first| ElementDescription {
            id: None,
            name: None,
            raw_name: None,
            ..first.clone()
        });
        let harness = WorkerTestHarness::new(backend);
        harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b'4'))));
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();
        let facts: Vec<_> = events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Type { element, .. } | ActionPayload::Key { element, .. } => Some((
                    element.id.clone(),
                    element.provider_name().map(str::to_string),
                )),
                _ => None,
            })
            .collect();
        let card = Some("Dialog > Edit:cardNumber".to_string());
        assert_eq!(facts, vec![(card.clone(), card)]);
    }

    #[test]
    fn a_second_read_whose_own_kind_is_unknown_keeps_the_first_description() {
        let events = keys_typed_with(Some(|first| ElementDescription {
            tag: "Edit".into(),
            selector: "Unknown".into(),
            element_type: None,
            ..first.clone()
        }));
        assert_eq!(typed_actions_of(&events), masked_on_the_password_field());
    }

    /// A second read that says password where the first did not, its own
    /// kind unknown: the field is a password field all the same.
    #[test]
    fn a_gone_second_read_that_says_password_masks_the_key() {
        let (mut backend, _scene, _) = MovingFocusBackend::new(FocusScene {
            epoch: 5,
            foreground: DIALOG,
            element: scene_element("Edit", "Dialog > Edit:Password", None),
        });
        backend.whole_read = Some(|first| ElementDescription {
            selector: "Unknown".into(),
            element_type: Some("password".into()),
            ..first.clone()
        });
        let harness = WorkerTestHarness::new(backend);
        harness.send_event(in_dialog(packet_key(1, now_ms(), u16::from(b's'))));
        thread::sleep(Duration::from_millis(900));
        let events = harness.shutdown();
        assert_eq!(typed_actions_of(&events), masked_on_the_password_field());
    }

    #[test]
    fn a_password_fields_whole_read_keeps_no_text() {
        let events = keys_typed_with(Some(|first| ElementDescription {
            text: Some("QXJZ".into()),
            ..first.clone()
        }));
        let texts: Vec<_> = events
            .iter()
            .filter_map(|e| match &e.payload {
                ActionPayload::Type { element, .. } | ActionPayload::Key { element, .. } => {
                    Some(element.text.clone())
                }
                _ => None,
            })
            .collect();
        assert_eq!(texts, vec![None]);
    }
}
