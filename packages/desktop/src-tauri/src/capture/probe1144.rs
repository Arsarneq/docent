// Temporary measurement aid on this branch only, removed before any pull
// request: which accessibility call a capture worker is in when it stops
// answering (docent#1144). Each backend method holds a `Trace`
// for its duration; a watchdog thread prints a line for every call that has
// run for over a second (again at 5, 20 and 60 seconds), with the window in
// front, and the call prints a line of its own when it returns late.
use super::win32_bindings::{
    GetClassNameW, GetCurrentThreadId, GetForegroundWindow, GetWindowThreadProcessId,
};
use std::sync::{Mutex, Once};
use std::time::{Duration, Instant};

struct Call {
    id: u64,
    thread: u32,
    name: &'static str,
    arg: i64,
    since: Instant,
    told: u8,
}

static CALLS: Mutex<Vec<Call>> = Mutex::new(Vec::new());
static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
static WATCH: Once = Once::new();

fn front() -> String {
    unsafe {
        let hwnd = GetForegroundWindow();
        let mut class = [0u16; 128];
        let n = GetClassNameW(hwnd, windows_core::PWSTR(class.as_mut_ptr()), 128);
        let mut pid = 0u32;
        let tid = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        format!(
            "front 0x{:x} class {:?} pid {} tid {} (own pid {})",
            hwnd.0 as usize,
            String::from_utf16_lossy(&class[..n.max(0) as usize]),
            pid,
            tid,
            std::process::id()
        )
    }
}

fn watch() {
    WATCH.call_once(|| {
        std::thread::spawn(|| loop {
            std::thread::sleep(Duration::from_millis(250));
            let mut lines = Vec::new();
            if let Ok(mut calls) = CALLS.lock() {
                for call in calls.iter_mut() {
                    let ms = call.since.elapsed().as_millis();
                    let step = match ms {
                        0..=999 => 0,
                        1000..=4999 => 1,
                        5000..=19999 => 2,
                        20000..=59999 => 3,
                        _ => 4,
                    };
                    if step > call.told {
                        call.told = step;
                        lines.push(format!(
                            "trace1144: thread {} in {}({:#x}) for {} ms",
                            call.thread, call.name, call.arg, ms
                        ));
                    }
                }
            }
            if !lines.is_empty() {
                let front = front();
                for line in lines {
                    eprintln!("{line}; {front}");
                }
            }
        });
    });
}

pub(crate) struct Trace {
    id: u64,
    name: &'static str,
    since: Instant,
}

impl Trace {
    pub(crate) fn enter(name: &'static str, arg: i64) -> Self {
        watch();
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let since = Instant::now();
        if let Ok(mut calls) = CALLS.lock() {
            calls.push(Call {
                id,
                thread: unsafe { GetCurrentThreadId() },
                name,
                arg,
                since,
                told: 0,
            });
        }
        Trace { id, name, since }
    }
}

impl Drop for Trace {
    fn drop(&mut self) {
        if let Ok(mut calls) = CALLS.lock() {
            calls.retain(|c| c.id != self.id);
        }
        let ms = self.since.elapsed().as_millis();
        if ms >= 1000 {
            eprintln!(
                "trace1144: thread {} left {} after {} ms",
                unsafe { GetCurrentThreadId() },
                self.name,
                ms
            );
        }
    }
}
