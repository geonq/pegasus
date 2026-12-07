//! The checked-in TypeScript bindings must equal what the Rust schema generates.
//! Regenerate with `corepack pnpm protocol:emit` (sets PEGASUS_EMIT_TS=1).
use pegasus_core::protocol::ts_bindings;

#[test]
fn ts_bindings_are_current() {
    // Runtime, not env!(): a shared CARGO_TARGET_DIR reuses a binary built in another checkout, and
    // its compiled-in path pointed at a deleted worktree (CI read "" and called the file stale).
    let dir = std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| env!("CARGO_MANIFEST_DIR").into());
    let path = format!("{dir}/../../packages/host-protocol/src/generated.ts");
    let path = path.as_str();
    let want = ts_bindings();
    if std::env::var("PEGASUS_EMIT_TS").is_ok_and(|v| v == "1") {
        std::fs::write(path, &want).unwrap();
        return;
    }
    let have = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("cannot read {path}: {e}")).replace("\r\n", "\n");
    assert!(have == want, "packages/host-protocol/src/generated.ts is stale: run `corepack pnpm protocol:emit`");
}
