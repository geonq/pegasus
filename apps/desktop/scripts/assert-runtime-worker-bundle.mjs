import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bundlePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../out/main/runtime-worker.js",
);
if (!existsSync(bundlePath)) {
  console.error(`runtime-worker bundle missing: ${bundlePath}`);
  process.exit(1);
}
const source = readFileSync(bundlePath, "utf8");
const electronImport = /(?:require\s*\(\s*|from\s+|import\s*\(\s*)["']electron["']/g;
const match = electronImport.exec(source);
if (match) {
  const line = source.slice(0, match.index).split("\n").length;
  const context = source.slice(match.index, match.index + 120).split("\n")[0];
  console.error(`runtime-worker bundle requires electron at line ${line}: ${context}`);
  process.exit(1);
}
console.log(`runtime-worker bundle is electron-free (${bundlePath})`);

const root = await mkdtemp(path.join(tmpdir(), "pi-worker-bundle-"));
try {
  await startAndStop(path.join(root, "profile"), path.join(root, "agent"));
  console.log("runtime-worker bundle starts and shuts down");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true });
}

function startAndStop(profileDir, agentDir) {
  const child = spawn(
    process.execPath,
    [bundlePath, "--profile", profileDir, "--agent-dir", agentDir],
    {
      env: { ...process.env, PEGASUS_HOST: "0" },
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 120_000,
      windowsHide: true,
    },
  );
  let stderr = "";
  let stdout = "";
  let ready = false;
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (ready || !stdout.includes('"type":"ready"')) return;
    ready = true;
    child.stdin.write(frame({ type: "shutdown" }));
  });
  child.stdin.on("error", () => {});
  child.stdin.write(frame({ type: "hello" }));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (ready && code === 0) resolve();
      else {
        reject(
          new Error(
            `built runtime-worker failed: ready=${ready} code=${code} signal=${signal}\n${stderr}`,
          ),
        );
      }
    });
  });
}

function frame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}
