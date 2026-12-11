//! The desktop writes no `focus` action (DCP-13, core CP-21): a focus change
//! is what a program did with the person's key or press, and the file holds
//! the key or the press.
//!
//! The format still has the type (session-format.md), so the mapping from a
//! focus event to the action stays in `action_mapping.rs`. This test reads
//! the capture sources and holds that nothing else builds one.

use std::fs;
use std::path::{Path, PathBuf};

/// The one source that may name the focus event and its action: the mapping
/// the format's type lives in.
const MAPPING: &str = "action_mapping.rs";

const BUILDS_A_FOCUS: &[&str] = &["NativeEvent::Focus", "ActionPayload::Focus"];

fn rust_files(dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display())) {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files.extend(rust_files(&path));
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            files.push(path);
        }
    }
    files
}

#[test]
fn regression_1003_no_capture_source_builds_a_focus_action() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut found = Vec::new();
    for path in rust_files(&src) {
        if path.file_name().is_some_and(|name| name == MAPPING) {
            continue;
        }
        let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        for (number, line) in text.lines().enumerate() {
            if BUILDS_A_FOCUS.iter().any(|name| line.contains(name)) {
                found.push(format!(
                    "{}:{}: {}",
                    path.display(),
                    number + 1,
                    line.trim()
                ));
            }
        }
    }
    assert!(
        found.is_empty(),
        "a focus change writes no `focus` action (DCP-13); found:\n{}",
        found.join("\n")
    );
}
