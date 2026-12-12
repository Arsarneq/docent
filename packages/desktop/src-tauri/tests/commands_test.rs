//! Unit tests for the persistence commands (load_state, save_state).
//!
//! These test the pure filesystem logic without requiring the full Tauri
//! runtime. We override APPDATA to point to a temp directory so tests
//! don't interfere with real user data.

use std::env;
use std::fs;
use std::path::PathBuf;

use serial_test::serial;

/// Get the session file path (same logic as commands.rs)
fn session_file_path() -> PathBuf {
    let appdata = env::var("APPDATA").expect("APPDATA must be set");
    PathBuf::from(appdata)
        .join("com.docent.desktop")
        .join("session.json")
}

/// A temp directory that `APPDATA` names while this value lives. When it is
/// dropped, `APPDATA` is put back to what it was and the directory removed.
struct TempAppData {
    before: Option<std::ffi::OsString>,
    _dir: tempfile::TempDir,
}

impl Drop for TempAppData {
    fn drop(&mut self) {
        match &self.before {
            Some(value) => env::set_var("APPDATA", value),
            None => env::remove_var("APPDATA"),
        }
    }
}

/// Helper: set APPDATA to a temp directory for test isolation
fn with_temp_appdata(test_name: &str) -> TempAppData {
    let before = env::var_os("APPDATA");
    let dir = tempfile::Builder::new()
        .prefix(&format!("docent-test-{test_name}-"))
        .tempdir()
        .expect("Failed to create temp dir");
    env::set_var("APPDATA", dir.path());
    TempAppData { before, _dir: dir }
}

/// A test leaves `APPDATA` as it found it.
#[test]
#[serial]
fn the_temp_appdata_is_put_back_when_its_test_ends() {
    let before = env::var_os("APPDATA");
    {
        let _tmp = with_temp_appdata("put-back");
        assert_ne!(env::var_os("APPDATA"), before);
    }
    assert_eq!(env::var_os("APPDATA"), before);
}

// We call the commands module functions directly.
// Since they use APPDATA internally, we override it per test.
//
// These tests cover the raw filesystem persistence, so they drive the
// `_impl` entry points with a `DisabledStore`: that keeps load/save byte-exact
// (no secret strip/inject) and, crucially, never touches the machine-global
// Windows Credential Manager — which is shared across the whole test binary and
// would otherwise leak `apiKey` values between #[serial] tests. Secret
// strip/inject has its own dedicated unit tests in `secret_store.rs` and
// `commands.rs`.
use docent_desktop_lib::commands::{load_state_impl, save_state_impl, LoadError, SessionGuard};
use docent_desktop_lib::secret_store::DisabledStore;

/// The filesystem-only store used by every persistence test here.
fn store() -> DisabledStore {
    DisabledStore
}

/// A fresh guard, as a newly started app holds one.
fn guard() -> SessionGuard {
    SessionGuard::default()
}

/// The names of the entries in the session folder, sorted.
fn session_dir_entries() -> Vec<String> {
    let dir = session_file_path().parent().unwrap().to_path_buf();
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

/// Write `bytes` as the session file, creating its folder.
fn write_session_file(bytes: &[u8]) {
    let path = session_file_path();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, bytes).unwrap();
}

/// Load, expecting the file to have been set aside; returns where it was kept.
fn load_expecting_set_aside(guard: &SessionGuard) -> PathBuf {
    match load_state_impl(&store(), guard) {
        Err(LoadError::SetAside { path, kept_as, .. }) => {
            assert_eq!(PathBuf::from(path), session_file_path());
            PathBuf::from(kept_as)
        }
        other => panic!("expected the session file to be set aside, got {other:?}"),
    }
}

#[test]
#[serial]
fn load_state_returns_empty_object_when_no_file_exists() {
    let _tmp = with_temp_appdata("load-missing");

    let result = load_state_impl(&store(), &guard());
    assert!(result.is_ok());
    assert_eq!(result.unwrap(), "{}");
}

#[test]
#[serial]
fn save_state_creates_file_and_directories() {
    let _tmp = with_temp_appdata("save-creates");

    let data = r#"{"projects":[],"settings":{}}"#.to_string();
    let result = save_state_impl(data.clone(), &store(), &guard());
    assert!(result.is_ok());

    // Verify file was written
    let path = session_file_path();
    assert!(path.exists());
    let contents = fs::read_to_string(&path).unwrap();
    assert_eq!(contents, data);
}

#[test]
#[serial]
fn load_state_reads_saved_data() {
    let _tmp = with_temp_appdata("load-saved");

    let data = r#"{"projects":[{"project_id":"abc","name":"Test"}],"settings":{"theme":"dark"}}"#
        .to_string();
    save_state_impl(data.clone(), &store(), &guard()).unwrap();

    let result = load_state_impl(&store(), &guard());
    assert!(result.is_ok());
    assert_eq!(result.unwrap(), data);
}

#[test]
#[serial]
fn save_state_overwrites_existing_file() {
    let _tmp = with_temp_appdata("save-overwrite");

    save_state_impl(r#"{"old":"data"}"#.to_string(), &store(), &guard()).unwrap();
    save_state_impl(r#"{"new":"data"}"#.to_string(), &store(), &guard()).unwrap();

    let result = load_state_impl(&store(), &guard()).unwrap();
    assert_eq!(result, r#"{"new":"data"}"#);
}

#[test]
#[serial]
fn load_state_sets_aside_a_session_path_it_cannot_read() {
    let _tmp = with_temp_appdata("load-unreadable");

    // The session path is a folder, so it cannot be read as a file.
    let path = session_file_path();
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("inside.txt"), "kept").unwrap();

    let g = guard();
    let kept_as = load_expecting_set_aside(&g);

    assert!(
        !path.exists(),
        "the unreadable entry no longer sits at the session path"
    );
    assert_eq!(
        fs::read_to_string(kept_as.join("inside.txt")).unwrap(),
        "kept"
    );
}

#[test]
#[serial]
fn load_state_sets_aside_a_file_that_is_not_json_and_keeps_its_bytes() {
    let _tmp = with_temp_appdata("load-cut-off");

    // A save cut off half-way leaves a file like this one.
    let cut_off = br#"{"projects":[{"project_id":"p1","name":"Checkout fl"#;
    write_session_file(cut_off);

    let g = guard();
    let kept_as = load_expecting_set_aside(&g);

    assert!(!session_file_path().exists());
    assert_eq!(
        kept_as.parent().unwrap(),
        session_file_path().parent().unwrap()
    );
    let name = kept_as.file_name().unwrap().to_string_lossy().into_owned();
    assert!(
        name.starts_with("session.unreadable-") && name.ends_with(".json"),
        "kept as {name}"
    );
    assert_eq!(
        fs::read(&kept_as).unwrap(),
        cut_off,
        "the kept file is byte for byte the one read"
    );
}

#[test]
#[serial]
fn load_state_sets_aside_json_that_is_not_an_object() {
    for (i, text) in ["[1,2,3]", "null", "\"projects\"", "42"].iter().enumerate() {
        let _tmp = with_temp_appdata(&format!("load-not-object-{i}"));
        write_session_file(text.as_bytes());

        let kept_as = load_expecting_set_aside(&guard());
        assert_eq!(fs::read_to_string(&kept_as).unwrap(), *text);
    }
}

#[test]
#[serial]
fn load_state_sets_aside_a_file_that_is_not_text() {
    let _tmp = with_temp_appdata("load-not-utf8");
    let bytes = [0xff_u8, 0xfe, 0x00, 0x7b];
    write_session_file(&bytes);

    let kept_as = load_expecting_set_aside(&guard());
    assert_eq!(fs::read(&kept_as).unwrap(), bytes);
}

#[test]
#[serial]
fn a_save_after_a_set_aside_writes_a_new_file_and_leaves_the_kept_one_alone() {
    let _tmp = with_temp_appdata("save-after-set-aside");
    write_session_file(b"{not json");

    let g = guard();
    let kept_as = load_expecting_set_aside(&g);

    // The app started empty; its first save writes a fresh session file.
    let fresh = r#"{"projects":[],"settings":{}}"#.to_string();
    save_state_impl(fresh.clone(), &store(), &g).unwrap();

    assert_eq!(fs::read_to_string(session_file_path()).unwrap(), fresh);
    assert_eq!(fs::read_to_string(&kept_as).unwrap(), "{not json");
    // Later loads read the fresh file as usual.
    assert_eq!(load_state_impl(&store(), &g).unwrap(), fresh);
}

#[test]
#[serial]
fn a_second_set_aside_never_replaces_the_first() {
    let _tmp = with_temp_appdata("set-aside-twice");

    write_session_file(b"first broken");
    let first = load_expecting_set_aside(&guard());
    write_session_file(b"second broken");
    let second = load_expecting_set_aside(&guard());

    assert_ne!(first, second);
    assert_eq!(fs::read_to_string(&first).unwrap(), "first broken");
    assert_eq!(fs::read_to_string(&second).unwrap(), "second broken");
}

#[test]
#[serial]
fn save_state_leaves_only_the_session_file_behind() {
    let _tmp = with_temp_appdata("save-no-leftovers");

    save_state_impl(r#"{"a":1}"#.to_string(), &store(), &guard()).unwrap();
    save_state_impl(r#"{"a":2}"#.to_string(), &store(), &guard()).unwrap();

    assert_eq!(session_dir_entries(), vec!["session.json".to_string()]);
    assert_eq!(
        fs::read_to_string(session_file_path()).unwrap(),
        r#"{"a":2}"#
    );
}

#[test]
#[serial]
fn round_trip_preserves_valid_json() {
    let _tmp = with_temp_appdata("round-trip");

    let state = serde_json::json!({
        "projects": [{
            "project_id": "019e0000-0000-7000-8000-000000000001",
            "name": "Round Trip Test",
            "created_at": "2026-01-01T00:00:00.000Z",
            "metadata": { "ticket": "PROJ-42", "tags": ["smoke", "login"] },
            "recordings": [{
                "recording_id": "019e0000-0000-7000-8000-000000000002",
                "name": "Flow A",
                "created_at": "2026-01-01T00:00:00.000Z",
                "metadata": { "env": "staging" },
                "steps": [{
                    "uuid": "019e0000-0000-7000-8000-000000000003",
                    "logical_id": "019e0000-0000-7000-8000-000000000004",
                    "step_number": 1,
                    "created_at": "2026-01-01T00:00:00.000Z",
                    "step_type": "validation",
                    "expect": "present",
                    "actions": [{"type": "click", "timestamp": 1000}],
                    "deleted": false
                }]
            }]
        }],
        "settings": {
            "endpointUrl": "http://localhost:3000",
            "apiKey": "secret",
            "theme": "dark",
            "selfCaptureExclusion": true,
            "recordingMode": "simple"
        }
    });

    let json_str = serde_json::to_string(&state).unwrap();
    save_state_impl(json_str.clone(), &store(), &guard()).unwrap();

    let loaded = load_state_impl(&store(), &guard()).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&loaded).unwrap();
    assert_eq!(parsed, state);
}

// ── a failed key-store read keeps the configured keys (DSH-2) ──────────────
//
// These use an enabled in-memory store whose reads can be made to fail, so the
// strip/inject path runs on every platform without the machine's credential
// manager.

use docent_desktop_lib::secret_store::SecretStore;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

#[derive(Default)]
struct FlakyStore {
    map: Mutex<HashMap<String, String>>,
    reads_fail: AtomicBool,
}

impl FlakyStore {
    fn holding(api: &str, sync: &str) -> Self {
        let s = FlakyStore::default();
        s.set("apiKey", api).unwrap();
        s.set("syncApiKey", sync).unwrap();
        s
    }
    fn fail_reads(&self, fail: bool) {
        self.reads_fail.store(fail, Ordering::SeqCst);
    }
    fn held(&self, name: &str) -> Option<String> {
        self.map.lock().unwrap().get(name).cloned()
    }
}

impl SecretStore for FlakyStore {
    fn set(&self, name: &str, value: &str) -> Result<(), String> {
        self.map.lock().unwrap().insert(name.into(), value.into());
        Ok(())
    }
    fn get(&self, name: &str) -> Result<Option<String>, String> {
        if self.reads_fail.load(Ordering::SeqCst) {
            return Err("the credential store is locked".into());
        }
        Ok(self.map.lock().unwrap().get(name).cloned())
    }
    fn delete(&self, name: &str) -> Result<(), String> {
        self.map.lock().unwrap().remove(name);
        Ok(())
    }
}

/// What the panel saves after a load that carried no keys: `persistence.js`
/// defaults an absent key to null and writes the whole settings object back.
fn panel_save_after(loaded: &str) -> String {
    let mut state: serde_json::Value = serde_json::from_str(loaded).unwrap();
    let settings = state
        .as_object_mut()
        .unwrap()
        .entry("settings")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .unwrap();
    for key in ["apiKey", "syncApiKey"] {
        let held = settings.get(key).cloned();
        settings.insert(key.into(), held.unwrap_or(serde_json::Value::Null));
    }
    serde_json::to_string(&state).unwrap()
}

#[test]
#[serial]
fn regression_keys_survive_a_save_after_a_failed_key_store_read_on_load() {
    let _tmp = with_temp_appdata("keys-read-fails");
    let keys = FlakyStore::holding("k1", "k2");
    let g = guard();
    save_state_impl(
        r#"{"settings":{"endpointUrl":"https://api.test","apiKey":"k1","syncApiKey":"k2"}}"#.into(),
        &keys,
        &g,
    )
    .unwrap();

    // A fresh run whose first read of the key store fails.
    let g = guard();
    keys.fail_reads(true);
    let loaded = load_state_impl(&keys, &g).unwrap();
    keys.fail_reads(false);
    save_state_impl(panel_save_after(&loaded), &keys, &g).unwrap();

    assert_eq!(keys.held("apiKey").as_deref(), Some("k1"));
    assert_eq!(keys.held("syncApiKey").as_deref(), Some("k2"));
}

#[test]
#[serial]
fn regression_keys_survive_a_save_after_a_failed_read_when_the_file_was_set_aside() {
    let _tmp = with_temp_appdata("keys-read-fails-set-aside");
    let keys = FlakyStore::holding("k1", "k2");
    write_session_file(b"not json");

    let g = guard();
    keys.fail_reads(true);
    let loaded = match load_state_impl(&keys, &g) {
        Err(LoadError::SetAside { state, .. }) => state,
        other => panic!("expected a set-aside, got {other:?}"),
    };
    keys.fail_reads(false);
    save_state_impl(panel_save_after(&loaded), &keys, &g).unwrap();

    assert_eq!(keys.held("apiKey").as_deref(), Some("k1"));
    assert_eq!(keys.held("syncApiKey").as_deref(), Some("k2"));
}

#[test]
#[serial]
fn a_key_typed_after_a_failed_read_is_still_stored() {
    let _tmp = with_temp_appdata("keys-read-fails-new-key");
    let keys = FlakyStore::holding("k1", "k2");
    write_session_file(br#"{"settings":{"endpointUrl":"https://api.test"}}"#);

    let g = guard();
    keys.fail_reads(true);
    let loaded = load_state_impl(&keys, &g).unwrap();
    keys.fail_reads(false);
    let mut state: serde_json::Value = serde_json::from_str(&panel_save_after(&loaded)).unwrap();
    state["settings"]["apiKey"] = serde_json::json!("k3");
    save_state_impl(state.to_string(), &keys, &g).unwrap();

    assert_eq!(keys.held("apiKey").as_deref(), Some("k3"));
    assert_eq!(keys.held("syncApiKey").as_deref(), Some("k2"));
}

#[test]
#[serial]
fn clearing_a_key_still_clears_it_after_a_successful_read() {
    let _tmp = with_temp_appdata("keys-clear-after-good-read");
    let keys = FlakyStore::holding("k1", "k2");
    write_session_file(br#"{"settings":{"endpointUrl":"https://api.test"}}"#);

    let g = guard();
    let loaded = load_state_impl(&keys, &g).unwrap();
    let mut state: serde_json::Value = serde_json::from_str(&loaded).unwrap();
    state["settings"]["apiKey"] = serde_json::Value::Null;
    save_state_impl(state.to_string(), &keys, &g).unwrap();

    assert_eq!(keys.held("apiKey"), None);
    assert_eq!(keys.held("syncApiKey").as_deref(), Some("k2"));
}

#[test]
#[serial]
fn a_key_clears_once_a_later_load_reads_the_store_again() {
    let _tmp = with_temp_appdata("keys-store-recovers");
    let keys = FlakyStore::holding("k1", "k2");
    write_session_file(br#"{"settings":{"endpointUrl":"https://api.test"}}"#);

    let g = guard();
    keys.fail_reads(true);
    load_state_impl(&keys, &g).unwrap();
    keys.fail_reads(false);
    let loaded = load_state_impl(&keys, &g).unwrap();
    let mut state: serde_json::Value = serde_json::from_str(&loaded).unwrap();
    state["settings"]["apiKey"] = serde_json::Value::Null;
    save_state_impl(state.to_string(), &keys, &g).unwrap();

    assert_eq!(keys.held("apiKey"), None);
    assert_eq!(keys.held("syncApiKey").as_deref(), Some("k2"));
}
