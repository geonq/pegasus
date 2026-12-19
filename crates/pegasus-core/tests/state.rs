//! State records: checked-in TS export, key order, and ui-state round trips.
//! `PEGASUS_UI_STATE_CORPUS=<file listing ui-state paths>` also round-trips every v18/v19 file listed.
use pegasus_core::state::*;
use pegasus_core::state_ts_bindings;
use std::path::PathBuf;

fn repo() -> PathBuf {
    let dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| env!("CARGO_MANIFEST_DIR").into());
    PathBuf::from(dir).join("../..")
}

#[test]
fn state_ts_is_current() {
    let path = repo().join("packages/host-protocol/src/state/generated.ts");
    let want = state_ts_bindings();
    if std::env::var("PEGASUS_EMIT_TS").is_ok_and(|v| v == "1") {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &want).unwrap();
        return;
    }
    let have = std::fs::read_to_string(&path).unwrap_or_default().replace("\r\n", "\n");
    assert!(have == want, "packages/host-protocol/src/state/generated.ts is stale: run `corepack pnpm protocol:emit`");
}

/// Top-level keys in encoded order (`to_value` would sort them).
fn keys<T: serde::Serialize>(v: &T) -> Vec<String> {
    let text = serde_json::to_string(v).unwrap();
    serde_json::from_str::<indexmap::IndexMap<String, serde::de::IgnoredAny>>(&text).unwrap().into_keys().collect()
}

#[test]
fn desktop_state_keys_follow_ts_declaration_order() {
    let ts = std::fs::read_to_string(repo().join("apps/desktop/contracts/desktop-state.ts")).unwrap();
    let body = ts.split("export interface DesktopAppState {").nth(1).unwrap().split("\n}").next().unwrap();
    let declared: Vec<String> = body
        .lines()
        .filter_map(|l| l.trim().strip_prefix("readonly "))
        .map(|l| l.split(['?', ':']).next().unwrap().to_string())
        .collect();
    let mut state = DesktopAppState { editing_queued_message_id: Some("q".into()), last_error: Some("e".into()), ..Default::default() };
    state.revision = 1;
    assert_eq!(keys(&state), declared);
}

#[test]
fn ui_state_keys_follow_writer_order() {
    let ts = std::fs::read_to_string(repo().join("apps/desktop/electron/persistence/ui-state-persistence.ts")).unwrap();
    let body = ts.split("const payload: PersistedUiState = {").nth(1).unwrap().split("\n    };").next().unwrap();
    let written: Vec<String> = body
        .lines()
        .filter(|l| l.starts_with("      ") && !l.starts_with("       "))
        .filter_map(|l| l.trim().split(':').next().filter(|k| k.chars().all(char::is_alphanumeric)).map(String::from))
        .collect();
    assert!(written.len() > 25, "parsed {written:?}");
    let field_order: Vec<String> =
        PERSISTED_KEY_ORDER.iter().map(|k| k.to_string()).filter(|k| written.contains(k)).collect();
    assert_eq!(field_order, written);
}

/// Every PersistedUiState key, in struct order.
const PERSISTED_KEY_ORDER: &[&str] = &[
    "taskWorkbenchTemplatesBySession",
    "selectedWorkspaceId",
    "selectedSessionId",
    "activeView",
    "composerDraft",
    "composerDraftsBySession",
    "extensionCommandCompatibilityByWorkspace",
    "extensionFlagsByWorkspace",
    "extensionFlagsBySession",
    "notificationPreferences",
    "disabledBuiltinExtensions",
    "integratedTerminalShell",
    "lastViewedAtBySession",
    "lastInteractedAtBySession",
    "pinnedAtBySession",
    "snoozedUntilBySession",
    "pinnedSessionOrder",
    "workspaceOrder",
    "modelSettingsScopeMode",
    "appGlobalModelSettings",
    "themeMode",
    "themePresetId",
    "sidebarCollapsed",
    "threadGrouping",
    "workspaceDescriptions",
    "collapsedWorkspaceIds",
    "allowMultiple",
    "enableTransparency",
    "orchestrationChildren",
    "composerAttachmentsBySession",
    "transcripts",
    "version",
];

#[test]
fn persisted_key_order_matches_struct() {
    let all = format!(
        "{{{}}}",
        PERSISTED_KEY_ORDER.iter().map(|k| format!("\"{k}\":{}", sample(k))).collect::<Vec<_>>().join(",")
    );
    let file: PersistedUiState = serde_json::from_str(&all).unwrap();
    assert_eq!(keys(&file), PERSISTED_KEY_ORDER);
}

fn sample(key: &str) -> &'static str {
    match key {
        "version" => "19",
        "activeView" => "\"threads\"",
        "modelSettingsScopeMode" => "\"app-global\"",
        "themeMode" => "\"system\"",
        "themePresetId" => "\"default\"",
        "threadGrouping" => "\"time\"",
        "sidebarCollapsed" | "allowMultiple" | "enableTransparency" => "true",
        "notificationPreferences" => "{}",
        "appGlobalModelSettings" => "{\"enabledModelPatterns\":[]}",
        "orchestrationChildren" | "disabledBuiltinExtensions" | "pinnedSessionOrder" | "workspaceOrder"
        | "collapsedWorkspaceIds" => "[]",
        k if k.ends_with("Id") || k == "composerDraft" || k == "integratedTerminalShell" => "\"x\"",
        _ => "{}",
    }
}

/// Decodes like the TS reader and re-encodes; `Ok(true)` when the bytes are identical.
fn round_trip(text: &str) -> Result<bool, String> {
    let decoded = decode_ui_state(text)?;
    Ok(encode_ui_state(&decoded.file) == text)
}

#[test]
fn fixtures_round_trip_byte_equal() {
    let dir = repo().join("crates/pegasus-core/tests/fixtures/ui-state");
    let mut n = 0;
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(round_trip(&text), Ok(true), "{}", path.display());
        n += 1;
    }
    assert!(n >= 4, "expected the checked-in fixtures in {}", dir.display());
}

#[test]
fn decode_matches_ts_reader_on_edge_cases() {
    let bad = [
        r#"[]"#,
        r#"{"version":20}"#,
        r#"{"version":17,"taskWorkbenchTemplatesBySession":{}}"#,
        r#"{"unknownField":1}"#,
        r#"{"notificationPreferences":{"other":true}}"#,
        r#"{"extensionFlagsBySession":{"":{"a":true}}}"#,
        r#"{"extensionFlagsBySession":{"s":{"a":1}}}"#,
        r#"{"appGlobalModelSettings":{"enabledModelPatterns":[],"defaultThinkingLevel":"huge"}}"#,
        r#"{"composerAttachmentsBySession":{"s":[{"id":"a","name":"n","mimeType":"m"}]}}"#,
        r#"{"orchestrationChildren":[{"id":"c"}]}"#,
    ];
    for text in bad {
        assert!(decode_ui_state(text).is_err(), "{text}");
    }
    let layout = r#"{"visibility":"visible","tools":[{"kind":"worktrees"},{"kind":"files"}],"selection":{"kind":"tool","toolId":"worktrees"},"files":{"workspaceId":"w","tabs":{"tabs":[],"active":null,"line":null,"lineNonce":0,"retained":[]}},"changes":{"workspaceId":"w","selectedPath":null}}"#;
    let text = format!(r#"{{"taskWorkbenchTemplatesBySession":{{"a":{layout},"b":{{"visibility":"x"}}}},"version":19}}"#);
    let decoded = decode_ui_state(&text).unwrap();
    let t = &decoded.templates["a"];
    assert_eq!(t.selection, ToolSelection::Tool { tool_id: "files".into() });
    assert_eq!(t.changes.scope, ReviewScope::Uncommitted);
    assert!(!decoded.templates.contains_key("b"), "a bad layout is dropped, not fatal");
    let line = format!("{text}\n");
    assert_eq!(encode_ui_state(&decode_ui_state(&line).unwrap().file), line);
}

/// Order-preserving JSON value, to compact a pretty file without sorting its keys.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
enum Ordered {
    Null,
    Bool(bool),
    Number(serde_json::Number),
    String(String),
    Array(Vec<Ordered>),
    Object(indexmap::IndexMap<String, Ordered>),
}

fn compact(text: &str) -> String {
    serde_json::to_string(&serde_json::from_str::<Ordered>(text).unwrap()).unwrap() + "\n"
}

#[test]
fn corpus_round_trips_byte_equal() {
    let Ok(list) = std::env::var("PEGASUS_UI_STATE_CORPUS") else { return };
    let (mut seen, mut equal, mut pretty, mut reordered, mut rejected, mut differ) = (0, 0, 0, vec![], vec![], vec![]);
    for path in std::fs::read_to_string(list).unwrap().lines().filter(|l| !l.is_empty()) {
        let Ok(text) = std::fs::read_to_string(path) else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
        if !matches!(v.get("version").and_then(|v| v.as_u64()), Some(18 | 19)) {
            continue;
        }
        seen += 1;
        match decode_ui_state(&text) {
            Err(e) => rejected.push(format!("{path}: {e}")),
            Ok(d) => {
                let out = encode_ui_state(&d.file);
                if out == text {
                    equal += 1;
                } else if out == compact(&text) {
                    pretty += 1;
                } else if serde_json::from_str::<serde_json::Value>(&out).unwrap() == v {
                    reordered.push(path.to_string());
                } else {
                    differ.push(path.to_string());
                }
            }
        }
    }
    let summary = format!(
        "corpus: {seen} v18/v19 files, {equal} byte-equal, {pretty} indented (equal to the compact form, key order kept), {} same values in another key order, {} rejected, {} differ",
        reordered.len(),
        rejected.len(),
        differ.len()
    );
    eprintln!("{summary}");
    let report = [vec![summary], rejected.clone(), reordered.clone(), differ.clone()].concat().join("\n");
    std::fs::write(std::env::temp_dir().join("pegasus-ui-state-corpus.txt"), report).ok();
    assert!(differ.is_empty(), "{:?}", &differ[..differ.len().min(10)]);
}