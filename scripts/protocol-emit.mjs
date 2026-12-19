// Regenerates packages/host-protocol/src/generated.ts (protocol.rs) and src/state/generated.ts (state_ts.rs).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const manifest = fileURLToPath(new URL("../crates/Cargo.toml", import.meta.url));
const result = spawnSync(
  "cargo",
  [
    "test",
    "--manifest-path",
    manifest,
    "-q",
    "-p",
    "pegasus-core",
    "--test",
    "protocol",
    "--test",
    "state",
  ],
  { stdio: "inherit", env: { ...process.env, PEGASUS_EMIT_TS: "1" }, windowsHide: true },
);
process.exitCode = result.status ?? 1;
