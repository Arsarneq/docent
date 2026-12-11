// TEMPORARY diagnostic for docent#1010; removed before merge.
use std::sync::Mutex;
use std::sync::OnceLock;
use std::time::Instant;

static LINES: Mutex<Vec<String>> = Mutex::new(Vec::new());
static START: OnceLock<Instant> = OnceLock::new();

fn now_ms() -> u128 {
    START.get_or_init(Instant::now).elapsed().as_millis()
}

pub fn note(text: &str) {
    let line = format!("{:>7} {:?} {}", now_ms(), std::thread::current().id(), text);
    LINES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .push(line);
}

pub struct Span(String, u128);

pub fn span(name: &str) -> Span {
    note(&format!("> {name}"));
    Span(name.to_string(), now_ms())
}

impl Drop for Span {
    fn drop(&mut self) {
        note(&format!("< {} ({} ms)", self.0, now_ms() - self.1));
    }
}

pub fn dump() -> String {
    LINES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .join("\n")
}
