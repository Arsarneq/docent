//! Scripted-truth capture-corpus producer (desktop leg; doctrine in
//! docs/verification/scripted-truth-corpus.md).
//!
//! Each test is one corpus session: it creates a controlled window that is
//! DELIBERATELY NOT raised to the foreground (a programmatic raise succeeds
//! locally but is denied on the headless runner, which would make the stream
//! environment-dependent — instead the session's FIRST CLICK activates the
//! window in every environment, so the resulting context_switch is a
//! deterministic part of each session's truth), drives real OS input via
//! Enigo, and serializes the captured ActionEvents — with the same serde
//! shape Tauri's `emit` uses — to
//! `corpus/out/desktop-windows-events/<session>.events.json`. The Node
//! assembler (`scripts/corpus-assemble-desktop.js`) replays the dump through
//! the real frontend pipeline into a `.docent.json` envelope, which
//! `scripts/corpus-compare.js` diffs against the session's committed truth.
//!
//! Window OWNERSHIP is proven by the truth diff itself: the captured element
//! identity (this window's title/class/selector) would differ if input had
//! landed anywhere else, and the corpus baseline would go red. Pure-mouse
//! input lands by position at the hook level and needs no focus; keyboard-
//! driven sessions DO need real focus and must establish it with a
//! real click first (the user_click_switches_window precedent); a session CI
//! cannot sustain is redesigned or retired per the corpus doctrine's
//! retirement rule (STC-14). Tests here only assert the environment contract
//! (bounded stop) and that the dump was written.
//!
//! The session catalogue is corpus/manifest.json; what earns a desktop
//! session — the catalogue criterion — is stated in
//! docs/verification/scripted-truth-corpus.md (Desktop truth sessions,
//! STC-22). Every active session in the catalogue has its driver test in
//! this file, one test per session.
//!
//! `use enigo` auto-classifies this file as an integration test in CI
//! (windows-latest, --test-threads=1); #[serial] guards the shared input layer.

#![cfg(target_os = "windows")]

use std::fs;
use std::path::PathBuf;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use enigo::{Coordinate, Direction, Enigo, Keyboard, Mouse, Settings};
use serial_test::serial;

#[path = "support/desktop_guard.rs"]
mod desktop_guard;
use desktop_guard::DesktopGuard;

use docent_desktop_lib::capture::timing;
use docent_desktop_lib::capture::windows::WindowsCapture;
use docent_desktop_lib::capture::{ActionEvent, ActionPayload, CaptureLayer, ElementDescription};

use windows_core::{
    implement, w, Error as ComError, IUnknown, Interface, Result as ComResult, BSTR, PCWSTR,
};

// Win32 and UIA names come from the crate's own generated bindings and its two
// hand-written modules — the same homes the capture backend reads them from, so
// the fixture and the backend share one type universe. The
// conformance-vector Control-view snapshot walker (see the
// `v_vector_fixture` test at the end of this file) AND the labeled_by fixture's
// UIA OverrideProvider (see the provider section below) use them; the walker
// runs on the test thread against the live fixture window and reuses no
// crate-private capture helper (those are pub(crate)), so the small UIA property
// reads and the control-type-id → name table are self-contained here.
use docent_desktop_lib::capture::uia_core_api::{
    UIA_AutomationIdPropertyId, UIA_ClassNamePropertyId, UIA_ControlTypePropertyId,
    UIA_CulturePropertyId, UIA_IsPasswordPropertyId, UIA_LabeledByPropertyId, UIA_NamePropertyId,
    UIA_TextControlTypeId, UIA_ValueIsReadOnlyPropertyId, UIA_ValueValuePropertyId,
    UiaGetReservedNotSupportedValue, UiaHostProviderFromHwnd, UiaReturnRawElementProvider,
    UiaRootObjectId,
};
use docent_desktop_lib::capture::variant::Variant;
use docent_desktop_lib::capture::win32_bindings::{
    CUIAutomation, CoCreateInstance, CoInitializeEx, CreateWindowExW, DefWindowProcW,
    DestroyWindow, DispatchMessageW, GetMessageW, GetWindowRect, IRawElementProviderFragment,
    IRawElementProviderFragmentRoot, IRawElementProviderFragmentRoot_Impl,
    IRawElementProviderFragment_Impl, IRawElementProviderHwndOverride,
    IRawElementProviderHwndOverride_Impl, IRawElementProviderSimple,
    IRawElementProviderSimple_Impl, IUIAutomation, IUIAutomationElement, IUIAutomationTreeWalker,
    NavigateDirection, ProviderOptions, ProviderOptions_OverrideProvider,
    ProviderOptions_ServerSideProvider, ProviderOptions_UseComThreading, RegisterClassW,
    TranslateMessage, UiaRect, CLSCTX_ALL, COINIT_APARTMENTTHREADED, HWND, LPARAM, LRESULT, MSG,
    PATTERNID, PROPERTYID, RECT, SAFEARRAY, UIA_HWND, VARIANT, WM_GETOBJECT, WNDCLASSW, WPARAM,
    WS_EX_TOPMOST, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
};

#[derive(PartialEq, Clone, Copy)]
enum Child {
    None,
    ScrollEdit,
    TypeEdit,
    PasswordEdit,
    /// A STATIC label (control id 1001) preceding an EDIT (control id 1002),
    /// hosted in a dedicated custom-class window whose WndProc answers
    /// WM_GETOBJECT with a UIA OverrideProvider (see the provider section below).
    /// The Win32 control ids surface as UIA AutomationIds (authored content
    /// provenance), the STATIC supplies the EDIT's UIA Name, the controls carry
    /// distinct class names, and the provider MERGES a real UIA LabeledBy relation
    /// onto the native EDIT (ControlType stays Edit) — so ALL FIVE desktop
    /// strategies (automation_id / role_name / class_name / labeled_by /
    /// tree_path) are exercisable over this window. Used by the conformance-vector
    /// fixture (`v_vector_fixture`), never a manifest corpus session.
    LabeledEdit,
}

/// The authored content AutomationIds the vector fixture assigns (Win32 control
/// ids surfaced by UIA). The snapshot walker preserves the UIA Name of nodes
/// carrying one of these (authored content); every other node's Name is
/// OS-provided and normalized to a locale-stable placeholder.
const FIXTURE_AUTHORED_IDS: &[&str] = &["1001", "1002"];

// ---------------------------------------------------------------------------
// labeled_by fixture — a UIA OverrideProvider that MERGES a real LabeledBy
// relation onto the native EDIT.
//
// A raw Win32 STATIC→EDIT gives the EDIT its accessible Name but NOT a UIA
// LabeledBy *relation element*. To expose one over a controlled fixture without
// losing the EDIT's native identity, the fixture window (a dedicated custom
// class) answers WM_GETOBJECT with a fragment-root provider implementing
// IRawElementProviderHwndOverride. GetOverrideProviderForHwnd(edit) returns an
// OverrideProvider (ProviderOptions_OverrideProvider) that host-delegates to the
// native EDIT (ControlType / AutomationId / ClassName / Name flow through) and
// supplies ONLY UIA_LabeledBy = a small self-describing LabelProvider whose Name
// is the label text. UIA MERGES the override onto the native element, so a DIRECT
// read (capture's ElementFromPoint / ElementFromHandle) AND a Control-view walk
// both see ControlType=Edit + the real LabeledBy relation. Nothing is fabricated
// in the reader — UIA genuinely reports the relation, exactly as a WPF/XAML
// AutomationProperties.LabeledBy does. `#[implement]` comes from windows-core,
// the crate's Windows dependency that supports the generated bindings; the test
// binaries see it as the library does.
// ---------------------------------------------------------------------------

/// The label text the fixture's EDIT is labeled by (the visible STATIC's text).
const FIXTURE_LABEL_NAME: &str = "Amount";

/// The culture the fixture's EDIT declares: the locale identifier of Danish
/// (Denmark), `da-DK`. It differs from the language of every machine the corpus
/// runs on, so the recorded `language` can only come from this declaration.
const FIXTURE_CULTURE_LCID: i32 = 0x0406;

fn as_hwnd(x: isize) -> HWND {
    HWND(x as *mut core::ffi::c_void)
}

/// The UIA "not supported" sentinel, handed over as an owned `VARIANT` — returned
/// for every property the override does not itself supply, so those fall through
/// to the host (native) provider rather than being blanked. Every VARIANT a
/// provider returns is built through [`Variant`] and handed over by `into_raw`:
/// the caller (UIA) clears it.
unsafe fn not_supported() -> ComResult<VARIANT> {
    Ok(Variant::from(UiaGetReservedNotSupportedValue()?).into_raw())
}

/// A minimal self-describing UIA element (a custom provider object, NOT a bare
/// host provider — a host provider fails to marshal cross-apartment as an
/// element-valued property). It is the target of the EDIT's LabeledBy relation;
/// its Name mirrors the visible STATIC label so the capture's read of the labelling element's name finds it.
/// It is hosted by that STATIC label's window, so it has the identity (RuntimeId)
/// every element of a real window has.
#[implement(IRawElementProviderSimple)]
struct LabelProvider {
    label: isize,
}

impl IRawElementProviderSimple_Impl for LabelProvider_Impl {
    fn ProviderOptions(&self) -> ComResult<ProviderOptions> {
        Ok(ProviderOptions_ServerSideProvider | ProviderOptions_UseComThreading)
    }
    fn GetPatternProvider(&self, _id: PATTERNID) -> ComResult<IUnknown> {
        Err(ComError::empty())
    }
    fn GetPropertyValue(&self, id: PROPERTYID) -> ComResult<VARIANT> {
        if id == UIA_NamePropertyId {
            return Ok(Variant::from(BSTR::from(FIXTURE_LABEL_NAME)).into_raw());
        }
        if id == UIA_ControlTypePropertyId {
            return Ok(Variant::from(UIA_TextControlTypeId.0).into_raw());
        }
        unsafe { not_supported() }
    }
    fn HostRawElementProvider(&self) -> ComResult<IRawElementProviderSimple> {
        unsafe { UiaHostProviderFromHwnd(as_hwnd(self.label)) }
    }
}

/// The EDIT override provider: merges onto the native EDIT (host-delegated), adds
/// ONLY the LabeledBy relation and the declared culture.
#[implement(IRawElementProviderSimple)]
struct EditOverride {
    edit: isize,
    label: isize,
}

impl IRawElementProviderSimple_Impl for EditOverride_Impl {
    fn ProviderOptions(&self) -> ComResult<ProviderOptions> {
        Ok(ProviderOptions_ServerSideProvider
            | ProviderOptions_OverrideProvider
            | ProviderOptions_UseComThreading)
    }
    fn GetPatternProvider(&self, _id: PATTERNID) -> ComResult<IUnknown> {
        Err(ComError::empty())
    }
    fn GetPropertyValue(&self, id: PROPERTYID) -> ComResult<VARIANT> {
        if id == UIA_LabeledByPropertyId {
            let label: IRawElementProviderSimple = LabelProvider { label: self.label }.into();
            return Ok(Variant::from(label.cast::<IUnknown>()?).into_raw());
        }
        if id == UIA_CulturePropertyId {
            return Ok(Variant::from(FIXTURE_CULTURE_LCID).into_raw());
        }
        // ControlType / Name / AutomationId / ClassName fall through to the EDIT.
        unsafe { not_supported() }
    }
    fn HostRawElementProvider(&self) -> ComResult<IRawElementProviderSimple> {
        unsafe { UiaHostProviderFromHwnd(as_hwnd(self.edit)) }
    }
}

/// The fixture window's fragment-root provider: host-delegates its own properties
/// (so the snapshot root and OS chrome are preserved) and, via
/// IRawElementProviderHwndOverride, layers the EditOverride onto the EDIT child.
#[implement(
    IRawElementProviderSimple,
    IRawElementProviderFragment,
    IRawElementProviderFragmentRoot,
    IRawElementProviderHwndOverride
)]
struct FixtureRoot {
    parent: isize,
    edit: isize,
    label: isize,
}

impl IRawElementProviderSimple_Impl for FixtureRoot_Impl {
    fn ProviderOptions(&self) -> ComResult<ProviderOptions> {
        Ok(ProviderOptions_ServerSideProvider | ProviderOptions_UseComThreading)
    }
    fn GetPatternProvider(&self, _id: PATTERNID) -> ComResult<IUnknown> {
        Err(ComError::empty())
    }
    fn GetPropertyValue(&self, _id: PROPERTYID) -> ComResult<VARIANT> {
        unsafe { not_supported() }
    }
    fn HostRawElementProvider(&self) -> ComResult<IRawElementProviderSimple> {
        unsafe { UiaHostProviderFromHwnd(as_hwnd(self.parent)) }
    }
}

impl IRawElementProviderFragment_Impl for FixtureRoot_Impl {
    fn Navigate(&self, _dir: NavigateDirection) -> ComResult<IRawElementProviderFragment> {
        // The EDIT child is placed by the HWND hierarchy, not fragment navigation.
        Err(ComError::empty())
    }
    fn GetRuntimeId(&self) -> ComResult<*mut SAFEARRAY> {
        Ok(std::ptr::null_mut())
    }
    fn get_BoundingRectangle(&self) -> ComResult<UiaRect> {
        Ok(UiaRect {
            left: 0.0,
            top: 0.0,
            width: 0.0,
            height: 0.0,
        })
    }
    fn GetEmbeddedFragmentRoots(&self) -> ComResult<*mut SAFEARRAY> {
        Ok(std::ptr::null_mut())
    }
    fn SetFocus(&self) -> ComResult<()> {
        Ok(())
    }
    fn FragmentRoot(&self) -> ComResult<IRawElementProviderFragmentRoot> {
        // A fresh instance representing the same (stateless) root.
        Ok(FixtureRoot {
            parent: self.parent,
            edit: self.edit,
            label: self.label,
        }
        .into())
    }
}

impl IRawElementProviderFragmentRoot_Impl for FixtureRoot_Impl {
    fn ElementProviderFromPoint(&self, _x: f64, _y: f64) -> ComResult<IRawElementProviderFragment> {
        Err(ComError::empty())
    }
    fn GetFocus(&self) -> ComResult<IRawElementProviderFragment> {
        Err(ComError::empty())
    }
}

impl IRawElementProviderHwndOverride_Impl for FixtureRoot_Impl {
    fn GetOverrideProviderForHwnd(&self, h: HWND) -> ComResult<IRawElementProviderSimple> {
        if h.0 as isize == self.edit {
            Ok(EditOverride {
                edit: self.edit,
                label: self.label,
            }
            .into())
        } else {
            Err(ComError::empty())
        }
    }
}

thread_local! {
    /// (parent_hwnd, edit_hwnd, label_hwnd) for the fixture window on this pump
    /// thread, set after the children are created; read by [`fixture_wndproc`].
    static FIXTURE_HWNDS: std::cell::Cell<(isize, isize, isize)> = const { std::cell::Cell::new((0, 0, 0)) };
}

/// The fixture window's WndProc: answers the UIA object request with the
/// fragment-root provider, forwards everything else to DefWindowProc.
unsafe extern "system" fn fixture_wndproc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if m == WM_GETOBJECT as u32 && l.0 == UiaRootObjectId as isize {
        let (parent, edit, label) = FIXTURE_HWNDS.with(|c| c.get());
        if parent != 0 && edit != 0 && h.0 as isize == parent {
            let provider: IRawElementProviderSimple = FixtureRoot {
                parent,
                edit,
                label,
            }
            .into();
            return UiaReturnRawElementProvider(h, w, l, Some(&provider));
        }
    }
    DefWindowProcW(h, m, w, l)
}

/// SS_NOTIFY: a bare STATIC answers WM_NCHITTEST with HTTRANSPARENT
/// (click-through); this style makes it hit-testable. Same rationale as
/// capture_integration.rs's constant.
const SS_NOTIFY_STYLE: u32 = 0x0000_0100;

/// The controlled session window, hosted on its OWN thread running a
/// continuous `GetMessageW` pump (the ResponsiveWindow discipline from
/// capture_integration.rs): the pump lets click-driven activation complete
/// and keeps the window responsive to the capture workers' synchronous
/// accessibility queries. Never raised programmatically — the session's first
/// click activates it, deterministically in every environment (see the file
/// header). Fixed position/size: the corpus normalizes coordinates to
/// placeholders, but fixed geometry keeps element resolution deterministic.
struct SessionWindow {
    thread_id: u32,
    handle: Option<std::thread::JoinHandle<()>>,
    hwnd: HWND,
    cx: i32,
    cy: i32,
}

impl SessionWindow {
    fn new(title: &'static str, x: i32, y: i32) -> Self {
        Self::build2(title, x, y, Child::None, false)
    }

    fn build(title: &'static str, x: i32, y: i32, child: Child) -> Self {
        Self::build2(title, x, y, child, false)
    }

    /// plain: a custom-registered class with DefWindowProc — hit-testable
    /// client area but no accessibility content, so element resolution finds
    /// only the window itself and capture falls back to coordinate mode
    /// deterministically (an SS_NOTIFY STATIC always resolves accessibility).
    fn build2(title: &'static str, x: i32, y: i32, child: Child, plain: bool) -> Self {
        use docent_desktop_lib::capture::win32_bindings::GetCurrentThreadId;
        use std::sync::mpsc as smpsc;

        let (tx, rx) = smpsc::channel::<(u32, isize, i32, i32)>();
        let handle = thread::spawn(move || unsafe {
            // The labeled_by fixture hosts a UIA provider on this window; give the
            // pump thread a single-threaded apartment so UIA can marshal the
            // UseComThreading provider's WM_GETOBJECT calls. Other windows carry no
            // provider and stay apartment-free.
            if child == Child::LabeledEdit {
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED as u32);
            }
            let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
            let class = if child == Child::LabeledEdit {
                // Dedicated custom class whose WndProc answers WM_GETOBJECT with
                // the fixture's OverrideProvider (labeled_by coverage). Isolated to
                // this fixture — no other session's window or pump is perturbed.
                static REGISTER_FIXTURE: std::sync::Once = std::sync::Once::new();
                REGISTER_FIXTURE.call_once(|| {
                    let wc = WNDCLASSW {
                        lpfnWndProc: Some(fixture_wndproc),
                        lpszClassName: w!("DocentVectorFixture"),
                        ..Default::default()
                    };
                    let _ = RegisterClassW(&wc);
                });
                w!("DocentVectorFixture")
            } else if plain {
                unsafe extern "system" fn plain_proc(
                    h: HWND,
                    m: u32,
                    w: WPARAM,
                    l: LPARAM,
                ) -> LRESULT {
                    DefWindowProcW(h, m, w, l)
                }
                static REGISTER: std::sync::Once = std::sync::Once::new();
                REGISTER.call_once(|| {
                    let wc = WNDCLASSW {
                        lpfnWndProc: Some(plain_proc),
                        lpszClassName: w!("DocentCorpusPlain"),
                        ..Default::default()
                    };
                    let _ = RegisterClassW(&wc);
                });
                w!("DocentCorpusPlain")
            } else {
                w!("STATIC")
            };
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST as u32,
                class,
                PCWSTR(title_wide.as_ptr()),
                (WS_OVERLAPPEDWINDOW | WS_VISIBLE) as u32 | SS_NOTIFY_STYLE,
                x,
                y,
                600,
                400,
                None,
                None,
                None,
                Some(std::ptr::null()),
            );
            assert!(!hwnd.0.is_null(), "Failed to create session window");
            if child == Child::LabeledEdit {
                use docent_desktop_lib::capture::win32_bindings::{
                    ES_AUTOVSCROLL, HMENU, WS_BORDER, WS_CHILD,
                };
                // A STATIC label (control id 1001) precedes the EDIT so UIA
                // derives the EDIT's Name from it (its accessible name = "Amount");
                // both Win32 control ids surface as UIA AutomationIds (authored
                // content). The custom-class WndProc's OverrideProvider then merges
                // a real LabeledBy relation (→ the label text) onto the native
                // EDIT. Positions keep the EDIT under the window centre so the
                // focus click lands on it.
                let label = CreateWindowExW(
                    0,
                    w!("STATIC"),
                    w!("Amount"),
                    (WS_CHILD | WS_VISIBLE) as u32,
                    10,
                    10,
                    560,
                    24,
                    Some(hwnd),
                    Some(HMENU(1001isize as *mut core::ffi::c_void)),
                    None,
                    Some(std::ptr::null()),
                );
                assert!(!label.0.is_null(), "Failed to create fixture label");
                let edit = CreateWindowExW(
                    0,
                    w!("EDIT"),
                    w!(""),
                    (WS_CHILD | WS_VISIBLE | WS_BORDER | ES_AUTOVSCROLL) as u32,
                    10,
                    44,
                    560,
                    300,
                    Some(hwnd),
                    Some(HMENU(1002isize as *mut core::ffi::c_void)),
                    None,
                    Some(std::ptr::null()),
                );
                assert!(!edit.0.is_null(), "Failed to create fixture edit");
                // Publish (parent, edit) for fixture_wndproc to build the provider
                // when UIA requests the window's element.
                FIXTURE_HWNDS.with(|c| c.set((hwnd.0 as isize, edit.0 as isize, label.0 as isize)));
            } else if child != Child::None {
                use docent_desktop_lib::capture::win32_bindings::{
                    SetWindowTextW, ES_AUTOVSCROLL, ES_MULTILINE, ES_PASSWORD, WS_BORDER, WS_CHILD,
                    WS_VSCROLL,
                };
                // Window and edit styles share one bit space: `WS_*` and `ES_*`
                // are plain `i32` constants here, `dwStyle` a `u32`.
                let mut style = WS_CHILD | WS_VISIBLE | WS_BORDER;
                if child == Child::ScrollEdit {
                    style |= WS_VSCROLL | ES_MULTILINE;
                }
                style |= if child == Child::PasswordEdit {
                    ES_PASSWORD
                } else {
                    ES_AUTOVSCROLL
                };
                let edit = CreateWindowExW(
                    0,
                    w!("EDIT"),
                    w!(""),
                    style as u32,
                    10,
                    10,
                    560,
                    340,
                    Some(hwnd),
                    None,
                    None,
                    Some(std::ptr::null()),
                );
                assert!(!edit.0.is_null(), "Failed to create edit child");
                if child == Child::ScrollEdit {
                    // CR LF: a multiline EDIT breaks a line only there; a
                    // bare LF leaves the text one wrapped paragraph that fits
                    // the box, so nothing would scroll.
                    let lines: String = (1..=80).map(|i| format!("corpus line {i}\r\n")).collect();
                    let wide: Vec<u16> = lines.encode_utf16().chain(std::iter::once(0)).collect();
                    let _ = SetWindowTextW(edit, PCWSTR(wide.as_ptr()));
                }
            }
            let mut rect = RECT::default();
            GetWindowRect(hwnd, &mut rect).ok().expect("GetWindowRect");
            tx.send((
                GetCurrentThreadId(),
                hwnd.0 as isize,
                (rect.left + rect.right) / 2,
                (rect.top + rect.bottom) / 2,
            ))
            .expect("failed to hand back window info");

            // Continuous blocking pump; exits when Drop posts WM_QUIT.
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = DestroyWindow(hwnd);
        });

        let (thread_id, hwnd_raw, cx, cy) = rx.recv().expect("window thread failed to start");
        thread::sleep(Duration::from_millis(100));
        Self {
            thread_id,
            handle: Some(handle),
            hwnd: HWND(hwnd_raw as *mut core::ffi::c_void),
            cx,
            cy,
        }
    }
}

impl Drop for SessionWindow {
    fn drop(&mut self) {
        use docent_desktop_lib::capture::win32_bindings::{PostThreadMessageW, WM_QUIT};
        unsafe {
            let _ = PostThreadMessageW(self.thread_id, WM_QUIT as u32, WPARAM(0), LPARAM(0));
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

#[derive(serde::Serialize)]
struct Dump<'a> {
    session: &'a str,
    events: &'a [ActionEvent],
}

/// Serialize the session's events to the corpus event-dump location
/// (repo root = CARGO_MANIFEST_DIR/../../..).
fn write_dump(session: &str, events: &[ActionEvent]) {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../corpus/out/desktop-windows-events");
    fs::create_dir_all(&dir).expect("create events dir");
    // Stopping capture fuses the commit flush barrier, which emits an internal
    // `barrier_complete` sentinel on the action stream. Like the sequence id it is
    // Rust↔frontend plumbing with no schema counterpart, so it never belongs in a
    // corpus dump: the assembler (scripts/corpus-assemble-desktop.js) replays each
    // dumped event as a real action, and the dump is the user-action stream the
    // committed truth is diffed against. Exclude it here.
    let events: Vec<ActionEvent> = events
        .iter()
        .filter(|e| {
            !matches!(
                e.payload,
                ActionPayload::BarrierComplete { .. } | ActionPayload::HookSilent { .. }
            )
        })
        .cloned()
        .collect();
    let dump = Dump {
        session,
        events: &events,
    };
    fs::write(
        dir.join(format!("{session}.events.json")),
        serde_json::to_string_pretty(&dump).expect("serialize dump"),
    )
    .expect("write dump");
}

/// The post-script settle of every session `run_mouse_session_with` drives:
/// lets worker describes and coalescing finish, and outlasts the foreground
/// correlation window so the session window's re-activation at the primer's
/// teardown is never read as user input.
const POST_SCRIPT_SETTLE_MS: u64 = 800;
// One window of margin: the foreground event's stamp and the last input's
// are both taken at processing time, not at the event.
const _: () = assert!(POST_SCRIPT_SETTLE_MS > 2 * timing::FOREGROUND_CORRELATION_MS);

/// Run one mouse-driven session: start capture, create the (unraised) session
/// and primer windows, run the scripted input against their centres, stop
/// bounded, write the dump. `scroll_edit` adds the multiline EDIT child to
/// the session window (created on the window's own thread).
fn run_mouse_session_with(
    session: &str,
    child: Child,
    script: impl FnOnce(&mut Enigo, &SessionWindow, &SessionWindow),
) {
    let (tx, rx) = mpsc::channel::<ActionEvent>();
    let mut capture = WindowsCapture::new();
    capture.set_excluded_pid(None);
    capture.start(tx).expect("Failed to start capture");
    thread::sleep(Duration::from_millis(200));

    let win = SessionWindow::build("Docent Corpus Session", 200, 200, child);
    // The PRIMER equalizes the pre-click foreground state across environments:
    // created LAST, it holds the foreground locally (creation from a
    // foreground-privileged process auto-activates — a programmatic, correctly
    // filtered activation), while on a headless runner neither window
    // activates. Either way the session window is NOT foreground when the
    // first scripted click lands, so that click's activation context_switch
    // is a deterministic part of every session's truth.
    let primer = SessionWindow::new("Docent Corpus Primer", 900, 620);
    thread::sleep(Duration::from_millis(200));

    let mut enigo = Enigo::new(&Settings::default()).unwrap();
    script(&mut enigo, &win, &primer);
    // Let worker describes and coalescing settle before stopping.
    thread::sleep(Duration::from_millis(POST_SCRIPT_SETTLE_MS));
    // Destroying the primer is harness teardown, not user input. When the
    // script leaves the primer in the foreground, its destruction makes the OS
    // re-activate the session window; inside the foreground correlation window
    // (DCP-7) the capture would read that code-driven activation as caused by
    // the script's last input and record a context_switch no user performed
    // (CP-6). The settle above outlasts that window with margin, asserted at
    // compile time beside the constant, so teardown stays out of every
    // session's action stream.
    drop(primer);

    drop(win);
    let start = Instant::now();
    capture.stop().unwrap();
    assert!(
        start.elapsed() < Duration::from_secs(20),
        "capture.stop() must not hang (took {:?})",
        start.elapsed()
    );
    let events: Vec<ActionEvent> = rx.try_iter().collect();
    write_dump(session, &events);
}

fn run_mouse_session(
    session: &str,
    script: impl FnOnce(&mut Enigo, &SessionWindow, &SessionWindow),
) {
    run_mouse_session_with(session, Child::None, script)
}

/// Ownership guard (the coordinate_fallback_for_plain_window precedent):
/// the click point must belong to OUR window before input is synthesized —
/// otherwise the click leaks into whatever overlaps that point.
fn assert_owns_point(hwnd: HWND, x: i32, y: i32) {
    use docent_desktop_lib::capture::win32_bindings::{
        GetAncestor, WindowFromPoint, GA_ROOT, POINT,
    };
    let start = Instant::now();
    loop {
        let under = unsafe { WindowFromPoint(POINT { x, y }) };
        let root = unsafe { GetAncestor(under, GA_ROOT as u32) };
        if under == hwnd || root == hwnd {
            return;
        }
        if start.elapsed() > Duration::from_millis(2000) {
            panic!("SETUP FAILURE (environment, not capture): the click point does not belong to the session window - refusing to synthesize input that would leak into another application");
        }
        thread::sleep(Duration::from_millis(50));
    }
}

/// One deliberate left click at the window centre.
#[test]
#[serial]
fn d_click() {
    let _desktop = DesktopGuard::new();
    run_mouse_session("d-click", |enigo, win, _primer| {
        let (cx, cy) = (win.cx, win.cy);
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
    });
}

/// Two rapid clicks — the format has no double_click type, so the truth is
/// two click actions (the double-click identity gap is format-inexpressible
/// and lives with the lint/backlog, not the corpus).
#[test]
#[serial]
fn d_double_click() {
    let _desktop = DesktopGuard::new();
    run_mouse_session("d-double-click", |enigo, win, _primer| {
        let (cx, cy) = (win.cx, win.cy);
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(80));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
    });
}

/// User switches between two windows by clicking each in turn: activation
/// context_switch + click on the session window, then the same pair on the
/// primer — the context-lifecycle class, driven entirely by real clicks.
#[test]
#[serial]
fn d_context_switch() {
    let _desktop = DesktopGuard::new();
    run_mouse_session("d-context-switch", |enigo, win, primer| {
        let ((cx, cy), (px, py)) = ((win.cx, win.cy), (primer.cx, primer.cy));
        enigo.move_mouse(cx, cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(400));
        enigo.move_mouse(px, py, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
    });
}

/// Deterministic application-side selection signal (the completeness-module
/// helper): a synthetic EVENT_OBJECT_SELECTION on the window, which capture
/// records only when correlated with recent real input in the same root.
unsafe fn fire_selection(hwnd: HWND) {
    use docent_desktop_lib::capture::win32_bindings::{
        NotifyWinEvent, CHILDID_SELF, EVENT_OBJECT_SELECTION, OBJID_CLIENT,
    };
    NotifyWinEvent(
        EVENT_OBJECT_SELECTION as u32,
        hwnd,
        OBJID_CLIENT,
        CHILDID_SELF,
    );
}

/// The selection-gate class: a real click activates the session window, and
/// an application selection fired in the SAME root within the correlation
/// window is captured as a select action. (The uncorrelated/cross-root
/// negatives are pinned by the completeness module in capture_integration.rs;
/// the corpus pins the positive stream.)
#[test]
#[serial]
fn d_selection_gate() {
    let _desktop = DesktopGuard::new();
    run_mouse_session("d-selection-gate", |enigo, win, _primer| {
        enigo.move_mouse(win.cx, win.cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        // Past CLICK_REDUNDANCY_MS, still within SELECTION_CORRELATION_MS
        // (both in src/capture/timing.rs).
        thread::sleep(Duration::from_millis(350));
        unsafe { fire_selection(win.hwnd) };
    });
}

/// Wheel scroll over content that REALLY scrolls (a multiline EDIT child,
/// created on the window thread — a cross-thread child deadlocks parent
/// teardown): 5 notches, far past the significance floor
/// (SCROLL_MIN_DISTANCE_PX in src/capture/timing.rs). The settled scroll
/// names the EDIT as its container and its position in percent of its range
/// (docent#228); the scroll-amounts relaxation keeps 0-vs-nonzero visible.
#[test]
#[serial]
fn d_scroll_above_floor() {
    let _desktop = DesktopGuard::new();
    run_mouse_session_with(
        "d-scroll-above-floor",
        Child::ScrollEdit,
        |enigo, win, _primer| {
            enigo.move_mouse(win.cx, win.cy, Coordinate::Abs).unwrap();
            thread::sleep(Duration::from_millis(50));
            enigo.button(enigo::Button::Left, Direction::Click).unwrap();
            thread::sleep(Duration::from_millis(350));
            enigo.scroll(5, enigo::Axis::Vertical).unwrap();
            thread::sleep(Duration::from_millis(600));
        },
    );
}

/// One wheel notch over the really-scrolling EDIT — under the significance
/// floor (SCROLL_MIN_DISTANCE_PX), so current capture discards the scroll
/// entirely (docent#232). The truth carries it.
#[test]
#[serial]
fn d_scroll_floor() {
    let _desktop = DesktopGuard::new();
    run_mouse_session_with(
        "d-scroll-floor",
        Child::ScrollEdit,
        |enigo, win, _primer| {
            enigo.move_mouse(win.cx, win.cy, Coordinate::Abs).unwrap();
            thread::sleep(Duration::from_millis(50));
            enigo.button(enigo::Button::Left, Direction::Click).unwrap();
            thread::sleep(Duration::from_millis(350));
            enigo.scroll(1, enigo::Axis::Vertical).unwrap();
            thread::sleep(Duration::from_millis(600));
        },
    );
}

/// Click the empty single-line EDIT (focus follows the click-driven
/// activation), then type: printable keys buffer and the same-root
/// value-change coalesces them into one type action (docent#220-era
/// semantics). Focus-dependent — the count-determinism hedge applies if the
/// headless runner refuses focus-driven typing.
#[test]
#[serial]
fn d_type_edit() {
    let _desktop = DesktopGuard::new();
    run_mouse_session_with("d-type-edit", Child::TypeEdit, |enigo, win, _primer| {
        enigo.move_mouse(win.cx, win.cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(350));
        // Per-character Key::Unicode clicks with a human-ish cadence: layout
        // VKs, so printables buffer and the value-change supersedes them
        // (enigo.text() would inject VK_PACKET keystrokes — see the session
        // notes: that path leaks phantom keys nondeterministically).
        // The space is typed like any letter and stays in the one type
        // (docent#696).
        for c in "hello you".chars() {
            enigo.key(enigo::Key::Unicode(c), Direction::Click).unwrap();
            thread::sleep(Duration::from_millis(60));
        }
        thread::sleep(Duration::from_millis(600));
    });
}

/// The d-type-edit pattern against an ES_PASSWORD EDIT: the native
/// IsPassword signal masks the typed value at capture — truth pins the exact
/// mask, the redacted flag, and nulled text (the desktop chokepoint contract
/// PR #248 drift-guards; here it runs against a REAL capture).
#[test]
#[serial]
fn d_redaction() {
    let _desktop = DesktopGuard::new();
    run_mouse_session_with("d-redaction", Child::PasswordEdit, |enigo, win, _primer| {
        enigo.move_mouse(win.cx, win.cy, Coordinate::Abs).unwrap();
        thread::sleep(Duration::from_millis(50));
        enigo.button(enigo::Button::Left, Direction::Click).unwrap();
        thread::sleep(Duration::from_millis(350));
        for c in "hunter".chars() {
            enigo.key(enigo::Key::Unicode(c), Direction::Click).unwrap();
            thread::sleep(Duration::from_millis(60));
        }
    });
}

/// A click on the PLAIN custom-class window (DefWindowProc, no accessibility
/// content): element resolution finds only the window, so capture falls back
/// to coordinate mode - screen point + window geometry, no element-identity
/// claims. The ownership guard runs before input (a click-through or covered
/// point must never leak input into another application).
#[test]
#[serial]
fn d_coordinate() {
    let _desktop = DesktopGuard::new();
    let (tx, rx) = mpsc::channel::<ActionEvent>();
    let mut capture = WindowsCapture::new();
    capture.set_excluded_pid(None);
    capture.start(tx).expect("Failed to start capture");
    thread::sleep(Duration::from_millis(200));

    let win = SessionWindow::build2("Docent Corpus Plain", 200, 200, Child::None, true);
    let primer = SessionWindow::new("Docent Corpus Primer", 900, 620);
    thread::sleep(Duration::from_millis(200));
    assert_owns_point(win.hwnd, win.cx, win.cy);

    let mut enigo = Enigo::new(&Settings::default()).unwrap();
    enigo.move_mouse(win.cx, win.cy, Coordinate::Abs).unwrap();
    thread::sleep(Duration::from_millis(50));
    enigo.button(enigo::Button::Left, Direction::Click).unwrap();
    thread::sleep(Duration::from_millis(800));

    drop(primer);
    drop(win);
    let start = Instant::now();
    capture.stop().unwrap();
    assert!(
        start.elapsed() < Duration::from_secs(20),
        "capture.stop() must not hang"
    );
    let events: Vec<ActionEvent> = rx.try_iter().collect();
    write_dump("d-coordinate", &events);
}

// ---------------------------------------------------------------------------
// Conformance-vector fixture (desktop leg; doctrine in docs/verification/scripted-truth-corpus.md
// and docs/technical/locator-resolution.md "Conformance and Vector Scope").
//
// This is a dedicated VECTOR-ONLY fixture, NOT a manifest corpus session: it
// has no truth.docent.json and no known-diffs baseline key (enumerated in
// corpus/vector-fixtures.json). It captures the acted-on element through the
// REAL desktop path and serializes a full-window UIA Control-view snapshot, so
// a committed conformance vector can be assembled from producer-emitted facts
// (never hand-authored). Node assembly + the hygiene locks live in JS
// (scripts/corpus-assemble-desktop-vectors.js,
// packages/shared/tests/unit/conformance-vectors.test.js).
// ---------------------------------------------------------------------------

/// Reserved placeholder for the normalized Name of OS-provided (non-authored)
/// nodes — the corpus's environment-string normalization discipline, so a
/// committed snapshot never freezes an OS-locale string. ASCII + bracketed so
/// it cannot collide with an authored content Name.
const NAME_PLACEHOLDER: &str = "[os-name]";

/// The LabeledBy relation edge carried by a snapshot node.
#[derive(serde::Serialize)]
struct LabeledByEdge {
    target_name: String,
}

/// One serialized node of the UIA Control view — the desktop_node shape in
/// corpus/vector.schema.json. control_type/automation_id/class_name/structure
/// are verbatim (stable, count-relevant); Names are normalized per authored
/// provenance (see [`walk_node`]).
#[derive(serde::Serialize)]
struct SnapshotNode {
    node_id: String,
    control_type: String,
    name: Option<String>,
    automation_id: Option<String>,
    class_name: Option<String>,
    text: Option<String>,
    labeled_by: Option<LabeledByEdge>,
    children: Vec<SnapshotNode>,
}

/// The producer-emitted vector source dump: the acted-on element's real capture
/// facts + the full-window snapshot + the ground-truth node. The Node assembler
/// splits `element` into element_facts + locators, augments labeled_by/tree_path
/// with harness-measured stats over the snapshot, and writes the committed
/// `.vector.json`.
#[derive(serde::Serialize)]
struct VecDump<'a> {
    fixture: &'a str,
    window_title: String,
    element: &'a ElementDescription,
    tree_snapshot: SnapshotNode,
    ground_truth_node_id: String,
}

/// Map a UIA control-type id to its non-localized name. Copied VERBATIM from
/// `capture::windows::control_type_name` (which is `pub(crate)`, so an
/// integration test cannot call it) — the snapshot's control_type MUST match
/// exactly what production records as `element.tag` / `role_name.role` /
/// tree_path segments, or the harness measurement would diverge from capture.
fn control_type_name(id: i32) -> &'static str {
    match id {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50027 => "Thumb",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50034 => "Header",
        50035 => "HeaderItem",
        50036 => "Table",
        50037 => "TitleBar",
        50038 => "Separator",
        50039 => "SemanticZoom",
        50040 => "AppBar",
        _ => "Unknown",
    }
}

/// Read a BSTR property; empty string when absent (total, like the production
/// property helpers).
unsafe fn prop_string(element: &IUIAutomationElement, property_id: PROPERTYID) -> String {
    element
        .GetCurrentPropertyValue(property_id)
        .ok()
        .and_then(|v| {
            // The returned out-value is this call's to clear.
            let v = Variant::from_raw(v);
            v.as_bstr()
                .filter(|b| !b.is_empty())
                .map(|b| String::from_utf16_lossy(b))
        })
        .unwrap_or_default()
}

/// Read an i32 property; 0 when absent or not a `VT_I4` (the reader is strict:
/// a UIA property has one VARTYPE per id, so a mismatch is absence).
unsafe fn prop_i32(element: &IUIAutomationElement, property_id: PROPERTYID) -> i32 {
    element
        .GetCurrentPropertyValue(property_id)
        .ok()
        .and_then(|v| Variant::from_raw(v).as_i32())
        .unwrap_or(0)
}

/// The accessible Name of the element referenced by LabeledBy; empty when none.
/// Mirrors the capture's read of the labelling element's name
/// (`capture::windows::labelling_element` and its Name).
unsafe fn labeled_by_name(element: &IUIAutomationElement) -> String {
    element
        .GetCurrentPropertyValue(UIA_LabeledByPropertyId)
        .ok()
        .and_then(|v| {
            let v = Variant::from_raw(v);
            v.as_unknown()
                .and_then(|unk| unk.cast::<IUIAutomationElement>().ok())
        })
        .map(|label| prop_string(&label, UIA_NamePropertyId))
        .unwrap_or_default()
}

/// Recursively serialize one Control-view node and its descendants, assigning
/// pre-order node ids, marking the ground truth by authored AutomationId, and
/// normalizing OS-provided Names.
#[allow(clippy::too_many_arguments)]
unsafe fn walk_node(
    walker: &IUIAutomationTreeWalker,
    element: &IUIAutomationElement,
    counter: &mut usize,
    depth: usize,
    ground_truth: &mut Option<String>,
    target_automation_id: &str,
) -> SnapshotNode {
    let node_id = format!("d{}", *counter);
    *counter += 1;

    let control_type = control_type_name(prop_i32(element, UIA_ControlTypePropertyId)).to_string();
    let raw_name = prop_string(element, UIA_NamePropertyId);
    let automation_id = prop_string(element, UIA_AutomationIdPropertyId);
    let class_name = prop_string(element, UIA_ClassNamePropertyId);
    let value = prop_string(element, UIA_ValueValuePropertyId);
    // Asked without the property's default, which is read-only; mirrors
    // `capture::windows::value_read_only_reported`.
    let value_read_only = element
        .GetCurrentPropertyValueEx(UIA_ValueIsReadOnlyPropertyId, true)
        .ok()
        .and_then(|answer| Variant::from_raw(answer).as_bool())
        .unwrap_or(false);
    let label = labeled_by_name(element);

    // Authored content provenance (STC-15): a node carrying an authored
    // content AutomationId — or the window root — keeps its Name; every other
    // node's Name is OS-provided and normalized, REGARDLESS of tree position.
    // control_type/automation_id/class_name/structure are always kept verbatim.
    let authored = FIXTURE_AUTHORED_IDS.contains(&automation_id.as_str());
    let is_root = depth == 0;
    let keep_name = authored || is_root;

    if ground_truth.is_none() && !automation_id.is_empty() && automation_id == target_automation_id
    {
        *ground_truth = Some(node_id.clone());
    }

    // text (corroboration only) and the labeled_by edge (an authored label
    // relation) are kept only for authored content; OS nodes carry neither.
    // The text is in the element.text form: a read-only value, else the Name,
    // never a value a person can enter, and none for a password field.
    let is_password = element
        .GetCurrentPropertyValue(UIA_IsPasswordPropertyId)
        .ok()
        .and_then(|answer| Variant::from_raw(answer).as_bool())
        .unwrap_or(false);
    let shown = if is_password {
        ""
    } else if value_read_only && !value.is_empty() {
        value.as_str()
    } else {
        raw_name.as_str()
    };
    let text = if keep_name && !shown.is_empty() {
        Some(shown.chars().take(100).collect())
    } else {
        None
    };
    let name = if raw_name.is_empty() {
        None
    } else if keep_name {
        Some(raw_name)
    } else {
        Some(NAME_PLACEHOLDER.to_string())
    };
    let labeled_by = if keep_name && !label.is_empty() {
        Some(LabeledByEdge { target_name: label })
    } else {
        None
    };

    let mut children = Vec::new();
    if depth < 40 && *counter < 500 {
        let mut next = walker
            .GetFirstChildElement(element)
            .ok()
            .filter(|e| !e.as_raw().is_null());
        while let Some(child) = next {
            children.push(walk_node(
                walker,
                &child,
                counter,
                depth + 1,
                ground_truth,
                target_automation_id,
            ));
            next = walker
                .GetNextSiblingElement(&child)
                .ok()
                .filter(|e| !e.as_raw().is_null());
        }
    }

    SnapshotNode {
        node_id,
        control_type,
        name,
        automation_id: (!automation_id.is_empty()).then_some(automation_id),
        class_name: (!class_name.is_empty()).then_some(class_name),
        text,
        labeled_by,
        children,
    }
}

/// Walk the acted-on top-level window's Control view (window itself included —
/// the spec's desktop bound scope, no excision), returning the snapshot root and
/// the ground-truth node id. New code: production has only an upward ancestor
/// walk (tree_path derivation), never a downward subtree serializer.
unsafe fn walk_window(hwnd: HWND, target_automation_id: &str) -> (SnapshotNode, Option<String>) {
    // UIA works in either apartment; ignore an already-initialized result.
    let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED as u32);
    let uia: IUIAutomation =
        CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL as u32).expect("create UIAutomation");
    let root = uia
        .ElementFromHandle(UIA_HWND(hwnd.0))
        .expect("resolve the window UIA element");
    let walker = uia.ControlViewWalker().expect("control view walker");
    let mut counter = 0usize;
    let mut ground_truth = None;
    let snapshot = walk_node(
        &walker,
        &root,
        &mut counter,
        0,
        &mut ground_truth,
        target_automation_id,
    );
    (snapshot, ground_truth)
}

/// Write the producer-emitted vector source dump to the corpus vectors-out
/// location (repo root = CARGO_MANIFEST_DIR/../../..).
fn write_vecdump(
    fixture: &str,
    window_title: &str,
    element: &ElementDescription,
    tree_snapshot: SnapshotNode,
    ground_truth_node_id: String,
) {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../corpus/out/desktop-windows-vectors");
    fs::create_dir_all(&dir).expect("create vectors-out dir");
    let dump = VecDump {
        fixture,
        window_title: window_title.to_string(),
        element,
        tree_snapshot,
        ground_truth_node_id,
    };
    fs::write(
        dir.join(format!("{fixture}.vecdump.json")),
        serde_json::to_string_pretty(&dump).expect("serialize vecdump"),
    )
    .expect("write vecdump");
}

/// Produce the desktop conformance-vector fixture live: create the labeled-edit
/// fixture window (unraised), focus the EDIT with a real click, type one
/// character (the value-change coalesces into a worker-described `type` whose
/// element carries MEASURED locator stats — an input-time click element is
/// unmeasured), walk the window's Control view, and dump the acted-on element +
/// snapshot + ground truth. `use enigo` classifies this as an integration test;
/// `#[serial]` guards the shared input layer; the fixture needs real focus.
#[test]
#[serial]
fn v_vector_fixture() {
    let _desktop = DesktopGuard::new();
    const FIXTURE: &str = "desktop-fixture";
    const WINDOW_TITLE: &str = "Docent Vector Fixture";
    const TARGET_AUTOMATION_ID: &str = "1002"; // the EDIT's Win32 control id

    let (tx, rx) = mpsc::channel::<ActionEvent>();
    let mut capture = WindowsCapture::new();
    capture.set_excluded_pid(None);
    capture.start(tx).expect("Failed to start capture");
    thread::sleep(Duration::from_millis(200));

    let win = SessionWindow::build(WINDOW_TITLE, 250, 250, Child::LabeledEdit);
    let primer = SessionWindow::new("Docent Corpus Primer", 900, 620);
    thread::sleep(Duration::from_millis(200));

    let mut enigo = Enigo::new(&Settings::default()).unwrap();
    enigo.move_mouse(win.cx, win.cy, Coordinate::Abs).unwrap();
    thread::sleep(Duration::from_millis(50));
    enigo.button(enigo::Button::Left, Direction::Click).unwrap();
    thread::sleep(Duration::from_millis(350));
    // Single layout-VK keystroke (never enigo.text(), which injects VK_PACKET).
    enigo
        .key(enigo::Key::Unicode('x'), Direction::Click)
        .unwrap();
    thread::sleep(Duration::from_millis(700));

    drop(primer);
    thread::sleep(Duration::from_millis(300));

    // Walk the acted-on window's Control view while it is still alive.
    let (snapshot, ground_truth) = unsafe { walk_window(win.hwnd, TARGET_AUTOMATION_ID) };

    let start = Instant::now();
    capture.stop().unwrap();
    assert!(
        start.elapsed() < Duration::from_secs(20),
        "capture.stop() must not hang (took {:?})",
        start.elapsed()
    );
    let events: Vec<ActionEvent> = rx.try_iter().collect();

    // The vector-carrying element is the worker-described `type` element.
    let element = events.iter().find_map(|e| match &e.payload {
        ActionPayload::Type { element, .. } => Some(element.clone()),
        _ => None,
    });

    // Surface an environment shortfall loudly rather than writing a half dump:
    // if the headless runner refuses focus-driven typing, no `type` is captured.
    let element = element.expect(
        "no worker-described `type` action captured — the fixture needs real focus-driven typing",
    );
    let ground_truth_node_id = ground_truth
        .expect("the EDIT (authored automation_id 1002) was not found in the Control view");

    write_vecdump(
        FIXTURE,
        WINDOW_TITLE,
        &element,
        snapshot,
        ground_truth_node_id,
    );

    drop(win);
}
