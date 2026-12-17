//! Two rules on the tests that use real windows, held by reading Rust source.
//! They run on every platform: nothing here calls Windows.
//!
//! **Unit tests run one at a time.** The unit tests of the library run in
//! one process, many at a time, on one desktop. A test that opens a real
//! window or dialog there shares that desktop, its front window and UI
//! Automation with every other such test, so those tests run one at a time:
//! each carries `#[serial_test::serial(real_windows)]`. A test opens a window
//! when it names a listed call, or calls a function that does, through any
//! number of functions in between.
//!
//! **Integration tests hold the desktop guard.** Every test of the files in
//! [`SHARE_THE_DESKTOP`] holds a `DesktopGuard` as its first statement, so
//! it fails where it does not leave the desktop as it found it.
//!
//! The reading goes by the formatter's layout and by name: a call through a
//! method (`value.open()`), a function pointer or a macro is not seen.

use std::fs;
use std::path::{Path, PathBuf};

/// The attribute a test that opens a real window carries.
const ONE_AT_A_TIME: &str = "#[serial_test::serial(real_windows)]";

/// Calls that open a real window or dialog on the desktop.
const OPENS_A_WINDOW: &[&str] = &["CreateWindowExW", "GetOpenFileNameW", "GetSaveFileNameW"];

/// The integration test files whose tests share one desktop.
const SHARE_THE_DESKTOP: &[&str] = &[
    "capture_integration.rs",
    "corpus_capture.rs",
    "control_look_test.rs",
];

/// The first statement of a test that shares the desktop.
const HOLDS_THE_GUARD: &str = "let _desktop = DesktopGuard::new();";

/// The tests of those files that hold no guard, each with its reason.
const WITHOUT_THE_GUARD: &[(&str, &str)] = &[
    // Not a test of its own: another test starts it in a process of its
    // own, to show a window that test's guard then sees and that test ends.
    ("capture_integration.rs", "a_window_in_its_own_process"),
];

/// One function of a source file.
struct Function {
    file: String,
    line: usize,
    name: String,
    /// The type of the `impl` block it stands in, if it stands in one.
    owner: Option<String>,
    /// The attribute lines that stand right above it.
    attributes: Vec<String>,
    body: String,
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

    /// The first statement of the body: the first line after the signature
    /// that is not empty, not a comment and not part of a `use` (which may
    /// end in a comment).
    fn first_statement(&self) -> Option<&str> {
        let mut inside_use = false;
        self.body.lines().skip(1).map(str::trim).find(|line| {
            if inside_use || line.starts_with("use ") {
                let code = line.split("//").next().unwrap_or(line).trim_end();
                inside_use = !code.ends_with(';');
                return false;
            }
            !line.is_empty() && !line.starts_with("//")
        })
    }

    /// The name a caller writes: `Type::name` in an `impl` block, else
    /// `name`.
    fn call_name(&self) -> String {
        match &self.owner {
            Some(owner) => format!("{owner}::{}", self.name),
            None => self.name.clone(),
        }
    }

    /// Whether the body calls `other`: its call name and an opening bracket,
    /// not as the tail of a longer name or a method of a value. Inside the
    /// same `impl` block, `Self::name(` counts too.
    fn calls(&self, other: &Function) -> bool {
        let mut written = vec![format!("{}(", other.call_name())];
        if other.owner.is_some() && other.owner == self.owner {
            written.push(format!("Self::{}(", other.name));
        }
        // The first line is the signature, which names the function itself.
        self.body
            .lines()
            .skip(1)
            .filter(|line| !line.trim_start().starts_with("//"))
            .any(|line| {
                written.iter().any(|call| {
                    line.match_indices(call.as_str()).any(|(at, _)| {
                        !line[..at]
                            .chars()
                            .next_back()
                            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
                    })
                })
            })
    }
}

/// For each function, whether it opens a window: it names a listed call, or
/// calls a function that opens one. Repeated until a round adds none.
fn opens_a_window(all: &[Function]) -> Vec<bool> {
    let mut opens: Vec<bool> = all.iter().map(|f| f.names_any(OPENS_A_WINDOW)).collect();
    loop {
        let mut added = false;
        for index in 0..all.len() {
            if !opens[index]
                && (0..all.len()).any(|other| opens[other] && all[index].calls(&all[other]))
            {
                opens[index] = true;
                added = true;
            }
        }
        if !added {
            return opens;
        }
    }
}

/// The tests among `all` that open a window, each with whether it carries
/// the attribute.
fn window_tests(all: &[Function]) -> Vec<(&Function, bool)> {
    let opens = opens_a_window(all);
    all.iter()
        .zip(opens)
        .filter(|(f, opens)| f.is_test() && *opens)
        .map(|(f, _)| (f, f.attributes.iter().any(|line| line == ONE_AT_A_TIME)))
        .collect()
}

/// The tests among `all` that do not hold the desktop guard as their first
/// statement, those in [`WITHOUT_THE_GUARD`] left out.
fn tests_without_the_guard(all: &[Function]) -> Vec<&Function> {
    all.iter()
        .filter(|f| f.is_test())
        .filter(|f| !WITHOUT_THE_GUARD.contains(&(f.file.as_str(), f.name.as_str())))
        .filter(|f| f.first_statement() != Some(HOLDS_THE_GUARD))
        .collect()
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
        // The `impl` block it stands in: the nearest line above with less
        // indent, when that line opens one.
        let owner = lines[..index]
            .iter()
            .rev()
            .find(|l| !l.trim().is_empty() && l.len() - l.trim_start().len() < indent.len())
            .map(|l| l.trim())
            .filter(|l| l.starts_with("impl") && l.ends_with('{'))
            .and_then(impl_type);
        found.push(Function {
            file: file.to_string(),
            line: index + 1,
            name,
            owner,
            attributes,
            body: lines[index..index + length].join("\n"),
        });
    }
    found
}

/// The type an `impl` line is for: `impl Type {`, `impl Trait for Type {`,
/// with or without type parameters.
fn impl_type(line: &str) -> Option<String> {
    let after = match line.split_once(" for ") {
        Some((_, after)) => after,
        None => {
            let after = line.strip_prefix("impl")?;
            match after.strip_prefix('<') {
                Some(parameters) => parameters.split_once("> ")?.1,
                None => after,
            }
        }
    };
    let name: String = after
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    (!name.is_empty()).then_some(name)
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
    let tests = all.iter().filter(|f| f.is_test()).count();
    let opening = window_tests(&all);
    // The reading can hit: the library has hundreds of tests, some of them
    // open a window themselves, and some through a helper.
    assert!(tests > 300, "only {tests} tests were read");
    assert!(
        opening.iter().any(|(f, _)| f.names_any(OPENS_A_WINDOW)),
        "no test that opens a window itself was read"
    );
    assert!(
        opening.iter().any(|(f, _)| !f.names_any(OPENS_A_WINDOW)),
        "no test that opens a window through a helper was read"
    );

    let missing: Vec<String> = opening
        .iter()
        .filter(|(_, marked)| !marked)
        .map(|(f, _)| f.place())
        .collect();
    assert!(
        missing.is_empty(),
        "these tests open a real window or dialog and do not carry {ONE_AT_A_TIME}:\n  {}",
        missing.join("\n  ")
    );
}

#[test]
fn the_reading_finds_a_function_with_its_attributes_and_body() {
    let text = "mod m {\n    /// Doc.\n    #[test]\n    #[serial_test::serial(real_windows)]\n    fn opens() {\n        open_test_dialog(1);\n    }\n\n    impl Drop for Thing {\n        fn drop(&mut self) {\n            let x = 1;\n        }\n    }\n}\n";
    let found = functions("m.rs", text);
    assert_eq!(found.len(), 2);
    assert!(found[0].is_test());
    assert!(found[0].attributes.iter().any(|line| line == ONE_AT_A_TIME));
    assert_eq!(found[0].call_name(), "opens");
    assert!(!found[1].is_test());
    assert_eq!(found[1].call_name(), "Thing::drop");
    assert_eq!(impl_type("impl Thing {").as_deref(), Some("Thing"));
    assert_eq!(
        impl_type("impl<T: Copy> Thing<T> {").as_deref(),
        Some("Thing")
    );
    assert_eq!(
        impl_type("impl<T> From<T> for Thing<T> {").as_deref(),
        Some("Thing")
    );
    assert!(!found[1].names_any(OPENS_A_WINDOW));
}

/// A source where each test reaches a window by another road, and two reach
/// none.
const ROADS: &str = "\
fn open_many_dialogs() {
    open_two_dialogs();
}

fn open_two_dialogs() {
    open_test_dialog();
    open_test_dialog();
}

fn open_test_dialog() {
    unsafe { GetOpenFileNameW(&mut ofn) };
}

impl ChoiceWindow {
    fn open() -> Self {
        unsafe { CreateWindowExW(0) }
    }

    fn open_twice() -> Self {
        Self::open();
        Self::open()
    }
}

impl OtherWindow {
    fn open() -> Self {
        unsafe { CreateWindowExW(0) }
    }
}

impl Reader {
    fn open() -> Self {
        Reader
    }
}

#[test]
fn directly() {
    unsafe { CreateWindowExW(0) };
}

#[test]
fn through_a_helper() {
    super::open_test_dialog();
}

#[test]
fn through_a_helper_of_a_helper() {
    open_two_dialogs();
}

#[test]
fn through_a_helper_written_above_its_helper() {
    open_many_dialogs();
}

#[test]
fn through_a_type() {
    ChoiceWindow::open();
}

#[test]
fn through_self_in_the_type() {
    ChoiceWindow::open_twice();
}

#[test]
fn through_another_type_with_the_same_name() {
    OtherWindow::open();
}

#[test]
#[serial_test::serial(real_windows)]
fn marked() {
    open_two_dialogs();
}

#[test]
fn opens_a_file_only() {
    Reader::open();
    File::open(path);
    reopen_test_dialog();
    // open_test_dialog();
}

#[test]
fn opens_nothing() {
    let x = 1;
}
";

#[test]
fn a_test_opens_a_window_by_any_road_of_function_calls() {
    let all = functions("roads.rs", ROADS);
    let found: Vec<(&str, bool)> = window_tests(&all)
        .iter()
        .map(|(f, marked)| (f.name.as_str(), *marked))
        .collect();
    assert_eq!(
        found,
        [
            ("directly", false),
            ("through_a_helper", false),
            ("through_a_helper_of_a_helper", false),
            ("through_a_helper_written_above_its_helper", false),
            ("through_a_type", false),
            ("through_self_in_the_type", false),
            ("through_another_type_with_the_same_name", false),
            ("marked", true),
        ]
    );
}

#[test]
fn every_test_that_shares_the_desktop_holds_the_desktop_guard() {
    let tests = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests");
    let all: Vec<Function> = SHARE_THE_DESKTOP
        .iter()
        .flat_map(|file| {
            let path = tests.join(file);
            let text =
                fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            let found = functions(file, &text);
            // The reading misses none: every line that marks a test, in
            // whichever form, stands above a function read as one.
            let marked = text
                .lines()
                .map(str::trim)
                .filter(|line| line.starts_with("#[test]") || line.contains(", test)]"))
                .count();
            let read = found.iter().filter(|f| f.is_test()).count();
            assert!(read > 0, "no test was read in {file}");
            assert_eq!(
                read, marked,
                "{file} marks {marked} tests and {read} were read: write each as `#[test]` alone on its line, right above the function or its other attributes"
            );
            found
        })
        .collect();
    for (file, name) in WITHOUT_THE_GUARD {
        assert!(
            all.iter()
                .any(|f| f.is_test() && f.file == *file && f.name == *name),
            "{file} has no test {name}: take it off the list of tests without the guard"
        );
    }

    let missing: Vec<String> = tests_without_the_guard(&all)
        .iter()
        .map(|f| f.place())
        .collect();
    assert!(
        missing.is_empty(),
        "these tests share the desktop and do not start with `{HOLDS_THE_GUARD}`:\n  {}",
        missing.join("\n  ")
    );
}

/// A source where one test holds the guard first, also below a `use`, and
/// the others do not.
const GUARDED: &str = "\
mod cases {
    #[test]
    #[serial]
    fn holds_it_first() {
        let _desktop = DesktopGuard::new();
        click();
    }

    #[test]
    fn holds_it_below_a_use() {
        use std::collections::{
            BTreeMap,
            BTreeSet,
        };
        // The guard comes first.

        let _desktop = DesktopGuard::new();
    }

    #[test]
    fn holds_it_below_a_use_with_a_comment() {
        use std::thread; // for the wait
        let _desktop = DesktopGuard::new();
    }

    #[test]
    fn holds_it_below_a_use_and_a_call() {
        use std::thread; // for the wait
        click();
        let _desktop = DesktopGuard::new();
    }

    #[test]
    fn holds_none() {
        click();
    }

    #[test]
    fn holds_it_too_late() {
        click();
        let _desktop = DesktopGuard::new();
    }

    #[test]
    fn holds_it_in_a_comment_only() {
        // let _desktop = DesktopGuard::new();
        click();
    }

    #[test]
    fn drops_it_at_once() {
        let _ = DesktopGuard::new();
    }

    #[test]
    fn is_empty() {
    }

    fn helper() {
        click();
    }
}
";

#[test]
fn a_test_holds_the_guard_only_as_its_first_statement() {
    let all = functions("guarded.rs", GUARDED);
    let found: Vec<&str> = tests_without_the_guard(&all)
        .iter()
        .map(|f| f.name.as_str())
        .collect();
    assert_eq!(
        found,
        [
            "holds_it_below_a_use_and_a_call",
            "holds_none",
            "holds_it_too_late",
            "holds_it_in_a_comment_only",
            "drops_it_at_once",
            "is_empty",
        ]
    );
}
