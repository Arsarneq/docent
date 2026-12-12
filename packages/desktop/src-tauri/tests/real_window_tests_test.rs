//! The unit tests of the library run in one process, many at a time, on one
//! desktop. A test that opens a real window or dialog there shares that
//! desktop, its front window and UI Automation with every other such test,
//! so those tests run one at a time: each carries
//! `#[serial_test::serial(real_windows)]`. These tests read the library's
//! Rust source and fail on one that does not.
//! They run on every platform: nothing here calls Windows.

use std::fs;
use std::path::{Path, PathBuf};

/// The attribute a test that opens a real window carries.
const ONE_AT_A_TIME: &str = "#[serial_test::serial(real_windows)]";

/// Calls that open a real window or dialog on the desktop.
const OPENS_A_WINDOW: &[&str] = &["CreateWindowExW", "GetOpenFileNameW", "GetSaveFileNameW"];

/// The test helpers that open one for a test, as a test calls them. A helper
/// the tests gain is added here; `every_helper_that_opens_a_window_is_listed`
/// fails until it is.
const HELPERS: &[&str] = &["open_test_dialog", "ChoiceWindow::open"];

/// One function of a source file.
struct Function {
    file: String,
    line: usize,
    name: String,
    /// The attribute lines that stand right above it.
    attributes: Vec<String>,
    body: String,
    /// Whether it stands behind the file's first `#[cfg(test)]` line.
    in_test_code: bool,
}

impl Function {
    fn is_test(&self) -> bool {
        self.attributes.iter().any(|line| line == "#[test]")
    }

    fn place(&self) -> String {
        format!("{}:{} {}", self.file, self.line, self.name)
    }

    /// Whether the body names one of `names` as a whole identifier, comments
    /// left out.
    fn names_any(&self, names: &[&str]) -> bool {
        self.body
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .flat_map(|line| line.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')))
            .any(|token| names.contains(&token))
    }

    /// Whether the body calls one of the listed helpers.
    fn calls_a_helper(&self) -> bool {
        HELPERS
            .iter()
            .any(|helper| self.body.contains(&format!("{helper}(")))
    }
}

/// Every Rust source file under `dir`.
fn rust_files(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
        .map(|entry| entry.expect("a directory entry").path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            found.extend(rust_files(&path));
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            found.push(path);
        }
    }
    found
}

/// The functions of `text`, read by the layout the formatter gives every
/// file: a function opens on a line `<indent>fn name(` (or `unsafe fn`,
/// `pub fn` and the like) and ends on the next line that is `<indent>}`.
fn functions(file: &str, text: &str) -> Vec<Function> {
    let lines: Vec<&str> = text.lines().collect();
    let first_test_line = lines.iter().position(|line| line.trim() == "#[cfg(test)]");
    let mut found = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        let trimmed = line.trim_start();
        let Some(after_fn) = trimmed
            .split_once("fn ")
            .filter(|(before, _)| {
                before.split_whitespace().all(|word| {
                    [
                        "pub",
                        "pub(crate)",
                        "pub(super)",
                        "unsafe",
                        "async",
                        "const",
                    ]
                    .contains(&word)
                })
            })
            .map(|(_, after)| after)
        else {
            continue;
        };
        let name: String = after_fn
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
            .collect();
        if name.is_empty() {
            continue;
        }
        let indent = &line[..line.len() - trimmed.len()];
        let closing = format!("{indent}}}");
        let Some(length) = lines[index..].iter().position(|l| *l == closing) else {
            continue;
        };
        let attributes = lines[..index]
            .iter()
            .rev()
            .map(|l| l.trim())
            .take_while(|l| l.starts_with("#[") || l.starts_with("//"))
            .filter(|l| l.starts_with("#["))
            .map(str::to_string)
            .collect();
        found.push(Function {
            file: file.to_string(),
            line: index + 1,
            name,
            attributes,
            body: lines[index..index + length].join("\n"),
            in_test_code: first_test_line.is_some_and(|first| index > first),
        });
    }
    found
}

/// Every function of the library's source.
fn library_functions() -> Vec<Function> {
    let src = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src");
    rust_files(&src)
        .iter()
        .flat_map(|path| {
            let text =
                fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            let file = path
                .strip_prefix(&src)
                .expect("a file under src")
                .to_string_lossy()
                .replace('\\', "/");
            functions(&file, &text)
        })
        .collect()
}

#[test]
fn every_unit_test_that_opens_a_real_window_runs_one_at_a_time() {
    let all = library_functions();
    let tests: Vec<&Function> = all.iter().filter(|f| f.is_test()).collect();
    let opening: Vec<&&Function> = tests
        .iter()
        .filter(|f| f.names_any(OPENS_A_WINDOW) || f.calls_a_helper())
        .collect();
    // The reading can hit: the library has hundreds of tests, and some of
    // them open a window.
    assert!(tests.len() > 300, "only {} tests were read", tests.len());
    assert!(!opening.is_empty(), "no test that opens a window was read");

    let missing: Vec<String> = opening
        .iter()
        .filter(|f| !f.attributes.iter().any(|line| line == ONE_AT_A_TIME))
        .map(|f| f.place())
        .collect();
    assert!(
        missing.is_empty(),
        "these tests open a real window or dialog and do not carry {ONE_AT_A_TIME}:\n  {}",
        missing.join("\n  ")
    );
}

#[test]
fn every_helper_that_opens_a_window_is_listed() {
    let unlisted: Vec<String> = library_functions()
        .iter()
        .filter(|f| f.in_test_code && !f.is_test() && f.names_any(OPENS_A_WINDOW))
        .filter(|f| {
            !HELPERS
                .iter()
                .any(|helper| helper.rsplit("::").next() == Some(f.name.as_str()))
        })
        .map(|f| f.place())
        .collect();
    assert!(
        unlisted.is_empty(),
        "these test helpers open a real window or dialog and are not in HELPERS, \
         so the tests that call them are not held to {ONE_AT_A_TIME}:\n  {}",
        unlisted.join("\n  ")
    );
}

#[test]
fn the_reading_finds_a_function_with_its_attributes_and_body() {
    let text = "mod m {\n    /// Doc.\n    #[test]\n    #[serial_test::serial(real_windows)]\n    fn opens() {\n        open_test_dialog(1);\n    }\n\n    fn plain() {\n        let x = 1;\n    }\n}\n";
    let found = functions("m.rs", text);
    assert_eq!(found.len(), 2);
    assert!(found[0].is_test());
    assert!(found[0].attributes.iter().any(|line| line == ONE_AT_A_TIME));
    assert!(found[0].calls_a_helper());
    assert!(!found[1].is_test());
    assert!(!found[1].calls_a_helper() && !found[1].names_any(OPENS_A_WINDOW));
}
