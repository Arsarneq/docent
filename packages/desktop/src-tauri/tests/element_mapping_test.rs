// Native element mapping completeness
//
//
// For any set of platform-provided accessibility element properties (tag,
// AutomationId, Name, LocalizedControlType, ValuePattern value), the element
// mapping function produces an `ElementDescription` with all required fields
// populated according to the mapping rules.

use docent_desktop_lib::capture::element_mapping::{
    map_element, ChainNode, HeldRegions, NativeElementProperties,
};
use proptest::prelude::*;

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/// Strategy for control-type tags: a mix of representative platform tags and
/// arbitrary non-empty strings. The platform supplies this string (each
/// platform maps its own role system to a tag), so `map_element` treats it as
/// an opaque non-empty label — the generator therefore never yields "".
fn arb_tag() -> impl Strategy<Value = String> {
    prop_oneof![
        // Representative tags a platform backend might supply.
        Just("Button".to_string()),
        Just("Edit".to_string()),
        Just("ComboBox".to_string()),
        Just("TreeItem".to_string()),
        Just("Window".to_string()),
        Just("Unknown".to_string()),
        // Arbitrary non-empty tag-like strings.
        "[A-Za-z][A-Za-z0-9]{0,20}",
    ]
}

/// Strategy for optional string fields (AutomationId, Name, LocalizedControlType, value).
/// Produces a mix of empty strings and non-empty arbitrary strings.
fn arb_optional_string() -> impl Strategy<Value = String> {
    prop_oneof![Just(String::new()), "[a-zA-Z0-9_ ]{1,200}",]
}

/// Strategy for tree path segments.
fn arb_tree_path() -> impl Strategy<Value = Vec<ChainNode>> {
    prop::collection::vec(
        ("[A-Za-z]+", "[A-Za-z0-9 ]*").prop_map(|(tag, name)| ChainNode::named(&tag, &name)),
        0..=5,
    )
}

/// Strategy for a complete `NativeElementProperties` struct.
fn arb_native_properties() -> impl Strategy<Value = NativeElementProperties> {
    (
        arb_tag(),
        arb_optional_string(),
        arb_optional_string(),
        arb_optional_string(),
        any::<bool>(),
        arb_optional_string(),
        any::<bool>(),
        arb_tree_path(),
    )
        .prop_map(
            |(
                tag,
                automation_id,
                name,
                localized_control_type,
                is_password,
                value,
                value_read_only,
                tree_path,
            )| {
                // The element is the chain's last node: its name is that
                // node's, as the walk reads both from the same element.
                let name = tree_path.last().map_or(name, |node| node.name.clone());
                NativeElementProperties {
                    tag,
                    automation_id,
                    name,
                    localized_control_type,
                    is_password,
                    value: Some(value),
                    value_read_only,
                    chain: tree_path,
                    held_regions: HeldRegions::none(),
                    ..Default::default()
                }
            },
        )
}

// ---------------------------------------------------------------------------
// Property test
// ---------------------------------------------------------------------------

/// A text as Session Format (Entered text) compares it with a name: every
/// run of white space one space, no zero-width character, no space at
/// either end, and no difference of case.
fn as_compared(text: &str) -> Vec<char> {
    let kept: String = text
        .chars()
        .filter(|c| {
            !matches!(
                c,
                '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{2060}' | '\u{feff}'
            )
        })
        .collect();
    kept.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
        .chars()
        .collect()
}

/// Whether `name` holds the entered `text`, as Session Format (Entered text)
/// states it: the name holds the text whole; the text holds the name and the
/// name has four characters or more; the name ends in the text's first four
/// characters or more (fewer where the text is shorter); or the two share a
/// run of eight characters. An empty text is held by no name.
fn holds_text(name: &str, text: &str) -> bool {
    let text = as_compared(text);
    let name = as_compared(name);
    if text.is_empty() || name.is_empty() {
        return false;
    }
    let contains = |whole: &[char], part: &[char]| {
        part.len() <= whole.len() && whole.windows(part.len()).any(|w| w == part)
    };
    if contains(&name, &text) {
        return true;
    }
    if name.len() >= 4 && contains(&text, &name) {
        return true;
    }
    let fewest = text.len().min(4);
    if (fewest..=text.len().min(name.len())).any(|k| name.ends_with(&text[..k])) {
        return true;
    }
    text.len() >= 8 && name.len() >= 8 && text.windows(8).any(|run| contains(&name, run))
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(200))]

    /// Native element mapping completeness
    ///
    /// For any random property set, `map_element` produces an
    /// `ElementDescription` where:
    /// - `tag` is copied verbatim from the platform-supplied `tag`
    /// - `selector` is always a String (may be empty for an empty chain)
    /// - When `is_password` is true, `element_type` is `Some("password")` and
    ///   `text` is `None`
    /// - An element a person can enter text in (a password field, or a value
    ///   not reported read-only) writes a node's name only where the name
    ///   holds none of its value; a password field's value is not known, so
    ///   it writes no name and no `text`
    /// - Otherwise, when a read-only value or the name is non-empty, `text`
    ///   is `Some(...)` with length ≤ 101 chars (100 + ellipsis)
    /// - `id` is `Some(...)` iff `automation_id` is non-empty
    /// - `name` is `Some(...)` iff `name` is non-empty and, for an element a
    ///   person can enter text in, holds none of its value
    /// - `role` is `Some(...)` iff `localized_control_type` is non-empty
    #[test]
    fn element_mapping_completeness(props in arb_native_properties()) {
        let el = map_element(&props);
        // The generated value is always present, so the element is one a
        // person can enter text in unless the value is reported read-only.
        let editable = props.is_password || !props.value_read_only;
        let value = props.value.as_deref().unwrap_or("");
        let withheld = |name: &str| editable && (props.is_password || holds_text(name, value));

        // -- tag is copied verbatim from the platform-supplied tag ----------
        prop_assert!(!el.tag.is_empty(), "tag must be non-empty");
        prop_assert_eq!(
            &el.tag,
            &props.tag,
            "tag must be copied verbatim from props.tag"
        );

        // -- selector is always a String ------------------------------------
        // (may be empty when tree_path is empty)
        if props.chain.is_empty() {
            prop_assert_eq!(&el.selector, "", "selector must be empty for empty tree_path");
        } else {
            let expected_selector = props
                .chain
                .iter()
                .map(|node| {
                    if withheld(&node.name) || node.name.is_empty() {
                        node.tag.clone()
                    } else {
                        format!("{}:{}", node.tag, node.name)
                    }
                })
                .collect::<Vec<_>>()
                .join(" > ");
            prop_assert_eq!(
                &el.selector,
                &expected_selector,
                "selector must be the chain's segments joined with ' > ', without the names that hold an editable element's value"
            );
        }

        // -- password handling ----------------------------------------------
        if props.is_password {
            prop_assert_eq!(
                el.element_type.as_deref(),
                Some("password"),
                "element_type must be Some(\"password\") when is_password is true"
            );
            prop_assert!(
                el.text.is_none(),
                "text must be None for password fields"
            );
        } else {
            prop_assert!(
                el.element_type.is_none(),
                "element_type must be None when is_password is false"
            );
        }

        // -- text truncation ------------------------------------------------
        if withheld(&props.name) {
            prop_assert!(el.text.is_none(), "an element whose name is withheld has no text");
        } else {
            // A value a person can enter is never the text (only a
            // read-only one is), so its source is the name then.
            let value = props
                .value
                .as_deref()
                .filter(|_| props.value_read_only)
                .unwrap_or("");
            let has_text_source = !value.is_empty() || !props.name.is_empty();
            if has_text_source {
                prop_assert!(
                    el.text.is_some(),
                    "text must be Some when value or name is non-empty (and not password)"
                );
                let text = el.text.as_ref().unwrap();
                let char_count = text.chars().count();
                prop_assert!(
                    char_count <= 100,
                    "text length ({} chars) must be at most 100",
                    char_count
                );
                // A source longer than 100 chars is cut, nothing is added, and
                // the cut is marked with the length the source had.
                let source = if !value.is_empty() { value } else { &props.name };
                if source.chars().count() > 100 {
                    prop_assert_eq!(char_count, 100, "a cut text is exactly 100 chars");
                    prop_assert!(el.text_truncated, "a cut text is marked");
                    prop_assert_eq!(
                        el.text_original_length,
                        Some(source.chars().count()),
                        "the mark carries the length before the cut"
                    );
                } else {
                    prop_assert_eq!(
                        text, source,
                        "text must equal source when source is ≤ 100 chars"
                    );
                }
            } else {
                prop_assert!(
                    el.text.is_none(),
                    "text must be None when both value and name are empty"
                );
            }
        }

        // -- id: Some iff automation_id is non-empty ------------------------
        if props.automation_id.is_empty() {
            prop_assert!(
                el.id.is_none(),
                "id must be None when automation_id is empty"
            );
        } else {
            prop_assert_eq!(
                el.id.as_deref(),
                Some(props.automation_id.as_str()),
                "id must be Some(automation_id) when automation_id is non-empty"
            );
        }

        // -- name: Some iff name is non-empty and the element not editable --
        if props.name.is_empty() || withheld(&props.name) {
            prop_assert!(
                el.name.is_none(),
                "name must be None when name is empty or holds the element's value"
            );
        } else {
            prop_assert_eq!(
                el.name.as_deref(),
                Some(props.name.as_str()),
                "name must be Some(name) when name is non-empty"
            );
        }

        // -- role: Some iff localized_control_type is non-empty -------------
        if props.localized_control_type.is_empty() {
            prop_assert!(
                el.role.is_none(),
                "role must be None when localized_control_type is empty"
            );
        } else {
            prop_assert_eq!(
                el.role.as_deref(),
                Some(props.localized_control_type.as_str()),
                "role must be Some(localized_control_type) when localized_control_type is non-empty"
            );
        }
    }
}

/// The description states what provides the element, as the platform read
/// it: the worker judges by it whether the element is in the recording's
/// scope (DCP-14). A provider that named no process is stated as such (`0`),
/// which is not the same as a description read from no provider.
#[test]
fn a_mapped_description_states_the_process_and_window_it_was_read_from() {
    use docent_desktop_lib::capture::ProvidedBy;
    let mapped = map_element(&NativeElementProperties {
        tag: "Button".to_string(),
        process_id: 4242,
        top_level_window: 0x77,
        ..Default::default()
    });
    assert_eq!(
        mapped.provided_by,
        Some(ProvidedBy {
            process_id: 4242,
            window: 0x77
        })
    );
    let unread = map_element(&NativeElementProperties::default());
    assert_eq!(
        unread.provided_by,
        Some(ProvidedBy {
            process_id: 0,
            window: 0
        })
    );
    // Never written: the description serializes without it.
    let written = serde_json::to_string(&mapped).unwrap();
    assert!(
        !written.contains("4242") && !written.contains("provided"),
        "got {written}"
    );
}

#[test]
fn a_name_that_holds_the_value_whole_in_another_case_is_not_written() {
    // The input element_mapping_completeness drew on main 29ccabe: a one-node
    // chain named "K" whose own value, not read-only, is "k". The name holds
    // the value whole once case is folded (Session Format: Entered text), so
    // neither the selector nor the name writes it.
    let props = NativeElementProperties {
        tag: "Button".to_string(),
        name: "K".to_string(),
        value: Some("k".to_string()),
        value_read_only: false,
        chain: vec![ChainNode::named("A", "K")],
        held_regions: HeldRegions::none(),
        ..Default::default()
    };
    let el = map_element(&props);
    assert_eq!(el.selector, "A");
    assert_eq!(el.name, None);
    assert!(holds_text("K", "k"));
}
