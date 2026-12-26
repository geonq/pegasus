//! The checked-in TypeScript bindings must equal what the Rust schema generates.
//! Regenerate with `corepack pnpm protocol:emit` (sets PEGASUS_EMIT_TS=1).
use pegasus_core::protocol::{ts_bindings, StateCommandKind};

fn repo_file(rel: &str) -> String {
    // Runtime, not env!(): a shared CARGO_TARGET_DIR reuses a binary built in another checkout, and
    // its compiled-in path pointed at a deleted worktree (CI read "" and called the file stale).
    let dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| env!("CARGO_MANIFEST_DIR").into());
    format!("{dir}/../../{rel}")
}

#[test]
fn ts_bindings_are_current() {
    let path = repo_file("packages/host-protocol/src/generated.ts");
    let path = path.as_str();
    let want = ts_bindings();
    if std::env::var("PEGASUS_EMIT_TS").is_ok_and(|v| v == "1") {
        std::fs::write(path, &want).unwrap();
        return;
    }
    let have = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("cannot read {path}: {e}")).replace("\r\n", "\n");
    assert!(have == want, "packages/host-protocol/src/generated.ts is stale: run `corepack pnpm protocol:emit`");
}

#[test]
fn state_command_kinds_equal_the_ipc_handlers() {
    let read = |name: &str| {
        let path = repo_file(&format!("apps/desktop/electron/ipc/{name}"));
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"))
    };
    let desktop = read("register-desktop-ipc.ts");
    let usage = read("usage-requests.ts");
    let mut handled: Vec<String> = Vec::new();
    for (ts, call) in [
        (&desktop, "ipcMain.handle("),
        (&desktop, "ipcMain.on("),
        (&desktop, "ipcMain.once("),
        (&usage, "handle("),
    ] {
        for (at, _) in ts.match_indices(call) {
            let rest = ts[at + call.len()..].trim_start();
            if let Some(key) = rest.strip_prefix("desktopIpc.") {
                let key: String = key.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
                handled.push(key);
            }
        }
    }
    let mut handled_sorted = handled.clone();
    handled_sorted.sort();
    handled_sorted.dedup();
    assert_eq!(handled_sorted.len(), handled.len(), "a desktopIpc key is handled twice");
    let mut kinds: Vec<String> = StateCommandKind::ALL
        .iter()
        .map(|k| serde_json::to_value(k).unwrap().as_str().unwrap().to_string())
        .collect();
    kinds.sort();
    assert_eq!(kinds, handled_sorted);
}
