// Action mapping invariants
//
//
// For any native interaction event processed by the Capture_Layer, the
// resulting `ActionEvent` shall:
// (a) include a `timestamp` field with a valid Unix millisecond value,
// (b) set `frame_src` to `null`,
// (c) never have `type` equal to `"navigate"`, and
// (d) have a `type` field matching one of the defined schema action types.

use docent_desktop_lib::capture::action_mapping::{map_event, NativeEvent};
use docent_desktop_lib::capture::{
    CaptureMode, ElementDescription, HeldKeysAtAction, Modifiers, WindowRect,
};
use proptest::prelude::*;

// ---------------------------------------------------------------------------
// Valid schema action types
// ---------------------------------------------------------------------------

/// The set of action types the desktop schema contract defines. The version
/// that contract carries is stamped into each exported file's `docent_format`,
/// never restated here.
/// `packages/desktop/tests/unit/rust-action-types-lock.test.js` holds this list
/// equal to the action types the composed desktop schema declares.
const VALID_ACTION_TYPES: &[&str] = &[
    "click",
    "right_click",
    "type",
    "select",
    "key",
    "focus",
    "drag_start",
    "drop",
    "scroll",
    "context_switch",
    "context_open",
    "context_close",
    "file_dialog",
];

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/// Strategy for a minimal `ElementDescription`.
fn arb_element() -> impl Strategy<Value = ElementDescription> {
    (
        "[a-zA-Z]{1,20}",                       // tag
        prop::option::of("[a-zA-Z0-9_]{1,20}"), // id
        prop::option::of("[a-zA-Z0-9 ]{1,30}"), // name
        prop::option::of("[a-z]{1,15}"),        // role
        prop::option::of("password"),           // element_type
        prop::option::of("[a-zA-Z0-9 ]{1,50}"), // text
        "[a-zA-Z0-9>: ]{0,60}",                 // selector
    )
        .prop_map(
            |(tag, id, name, role, element_type, text, selector)| ElementDescription {
                tag,
                id,
                name,
                role,
                element_type,
                text,
                selector,
                ..Default::default()
            },
        )
}

/// Strategy for `Modifiers`.
fn arb_modifiers() -> impl Strategy<Value = Modifiers> {
    (
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
        any::<bool>(),
    )
        .prop_map(|(ctrl, shift, alt, meta, alt_graph)| Modifiers {
            ctrl,
            shift,
            alt,
            meta,
            alt_graph,
        })
}

/// Strategy for `CaptureMode`.
fn arb_capture_mode() -> impl Strategy<Value = CaptureMode> {
    prop_oneof![
        Just(CaptureMode::Accessibility),
        Just(CaptureMode::Coordinate),
    ]
}

/// Strategy for an optional `WindowRect`.
fn arb_window_rect() -> impl Strategy<Value = Option<WindowRect>> {
    prop::option::of(
        (
            -10_000..=10_000i32,
            -10_000..=10_000i32,
            1..=10_000i32,
            1..=10_000i32,
        )
            .prop_map(|(x, y, width, height)| WindowRect {
                x,
                y,
                width,
                height,
            }),
    )
}

/// Strategy for the keys held at an action: names with their key-downs.
fn arb_held() -> impl Strategy<Value = HeldKeysAtAction> {
    prop::collection::vec(("[a-zA-Z]{1,10}", 1..1000u64), 0..3).prop_map(|keys| {
        let (held_keys, held_presses) = keys.into_iter().unzip();
        HeldKeysAtAction {
            held_keys,
            held_presses,
        }
    })
}

/// Strategy for a random `NativeEvent`.
fn arb_native_event() -> impl Strategy<Value = NativeEvent> {
    prop_oneof![
        // Click
        (
            any::<f64>(),
            any::<f64>(),
            arb_modifiers(),
            arb_held(),
            arb_element()
        )
            .prop_map(|(x, y, modifiers, held, element)| NativeEvent::Click {
                x,
                y,
                modifiers,
                held,
                element,
            }),
        // RightClick
        (
            any::<f64>(),
            any::<f64>(),
            arb_modifiers(),
            arb_held(),
            arb_element()
        )
            .prop_map(|(x, y, modifiers, held, element)| NativeEvent::RightClick {
                x,
                y,
                modifiers,
                held,
                element,
            }),
        // TextInput
        (arb_element(), "[a-zA-Z0-9 ]{0,50}", any::<bool>()).prop_map(
            |(element, value, is_password)| NativeEvent::TextInput {
                element,
                value,
                is_password,
            }
        ),
        // Selection
        (arb_element(), "[a-zA-Z0-9 ]{0,50}")
            .prop_map(|(element, value)| NativeEvent::Selection { element, value }),
        // Keyboard
        (
            "[a-zA-Z]{1,10}",
            arb_modifiers(),
            any::<bool>(),
            arb_held(),
            arb_element(),
        )
            .prop_map(
                |(key, modifiers, repeat, held, element)| NativeEvent::Keyboard {
                    key,
                    modifiers,
                    repeat,
                    code: None,
                    input_method: Default::default(),
                    held,
                    element,
                }
            ),
        // Focus
        arb_element().prop_map(|element| NativeEvent::Focus { element }),
        // DragStart
        (arb_modifiers(), arb_held(), arb_element()).prop_map(|(modifiers, held, element)| {
            NativeEvent::DragStart {
                modifiers,
                held,
                element,
            }
        }),
        // Drop
        (
            any::<f64>(),
            any::<f64>(),
            arb_modifiers(),
            arb_held(),
            arb_element(),
            prop::option::of(arb_element()),
        )
            .prop_map(|(x, y, modifiers, held, element, source_element)| {
                NativeEvent::Drop {
                    x,
                    y,
                    modifiers,
                    held,
                    element,
                    source_element,
                }
            }),
        // Scroll
        (
            prop::option::of(arb_element()),
            any::<f64>(),
            any::<f64>(),
            any::<f64>(),
            any::<f64>(),
            arb_modifiers(),
        )
            .prop_map(
                |(element, scroll_top, scroll_left, delta_y, delta_x, modifiers)| {
                    NativeEvent::Scroll {
                        element,
                        scroll_top,
                        scroll_left,
                        delta_y,
                        delta_x,
                        modifiers,
                    }
                },
            ),
        // WindowFocus
        ("[a-z_\\.]{1,30}", prop::option::of("[a-zA-Z0-9 ]{1,50}"))
            .prop_map(|(source, title)| NativeEvent::WindowFocus { source, title }),
        // WindowOpen
        (
            prop::option::of(any::<i64>()),
            prop::option::of("[a-z_\\.]{1,30}")
        )
            .prop_map(|(opener_context_id, source)| NativeEvent::WindowOpen {
                opener_context_id,
                source,
            }),
        // WindowClose
        any::<bool>().prop_map(|window_closing| NativeEvent::WindowClose { window_closing }),
        // FileDialogComplete
        (
            prop_oneof![
                Just("open".to_string()),
                Just("save".to_string()),
                Just("save_as".to_string())
            ],
            "[A-Z]:\\\\[a-zA-Z0-9\\\\]{1,50}",
            "[a-z_\\.]{1,30}",
        )
            .prop_map(|(dialog_type, file_path, source)| {
                NativeEvent::FileDialogComplete {
                    dialog_type,
                    file_path,
                    source,
                }
            }),
    ]
}

// ---------------------------------------------------------------------------
// Property tests
// ---------------------------------------------------------------------------

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    /// Action mapping invariants
    ///
    /// For any random native event, the mapped `ActionEvent`:
    /// (a) has the provided timestamp,
    /// (b) has `frame_src` set to `None` (null),
    /// (c) never has type `"navigate"`,
    /// (d) has a type matching one of the defined schema action types.
    #[test]
    fn action_mapping_invariants(
        event in arb_native_event(),
        timestamp in any::<u64>(),
        context_id in prop::option::of(any::<i64>()),
        capture_mode in arb_capture_mode(),
        window_rect in arb_window_rect(),
    ) {
        let action = map_event(&event, timestamp, context_id, capture_mode, window_rect);

        // (a) Timestamp matches the provided value
        prop_assert_eq!(
            action.timestamp, timestamp,
            "timestamp must match the provided value"
        );

        // (b) frame_src is always None for desktop actions
        prop_assert!(
            action.frame_src.is_none(),
            "frame_src must be None for all desktop actions"
        );

        // (c) Action type is never "navigate"
        // The type is read from the serialized event — the `type` tag the
        // wire carries — so no hand mirror of the serde attribute stands
        // between the mapper and this check.
        let serialized = serde_json::to_value(&action).expect("an ActionEvent serializes");
        let action_type = serialized["type"]
            .as_str()
            .expect("a serialized action carries a string type");
        prop_assert_ne!(
            action_type, "navigate",
            "action type must never be \"navigate\""
        );

        // (d) Action type is one of the defined schema action types
        prop_assert!(
            VALID_ACTION_TYPES.contains(&action_type),
            "action type \"{}\" must be one of the defined schema action types: {:?}",
            action_type,
            VALID_ACTION_TYPES
        );
    }
}
