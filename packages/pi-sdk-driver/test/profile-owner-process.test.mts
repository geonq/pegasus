import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireProfileOwnerLock,
  ProfileLeasedError,
  profileOwnerLeasePath,
} from "../dist/profile-owner-lock.js";
import { readProcessStartTime } from "../dist/process-start-time.js";

const unsupported = process.platform !== "win32" && process.platform !== "darwin";

async function withTempDir(fn: (dir: string, leasePath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-profile-process-"));
  try {
    await fn(dir, profileOwnerLeasePath(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeOwner(leasePath: string, processStartedAt?: string): Promise<void> {
  await writeFile(
    leasePath,
    JSON.stringify({
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      surface: "pi-gui",
      token: "other-owner",
      processStartedAt,
    }),
  );
}

async function age(leasePath: string): Promise<void> {
  const old = new Date(Date.now() - 60 * 60_000);
  await utimes(leasePath, old, old);
}

async function recordedStart(leasePath: string): Promise<string | undefined> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const lease = JSON.parse(await readFile(leasePath, "utf8")) as { processStartedAt?: string };
    if (lease.processStartedAt) return lease.processStartedAt;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return undefined;
}

await test("the start time of a running process is stable", { skip: unsupported }, async () => {
  const first = await readProcessStartTime(process.pid);
  assert.ok(first);
  assert.equal(await readProcessStartTime(process.pid), first);
  assert.equal(await readProcessStartTime(999_999), undefined);
});

await test("a live owner keeps its lock however old the heartbeat", { skip: unsupported }, () =>
  withTempDir(async (dir, leasePath) => {
    const running = await readProcessStartTime(process.pid);
    const lock = await acquireProfileOwnerLock(dir, { heartbeatMs: 500 });
    try {
      assert.equal(await recordedStart(leasePath), running);
    } finally {
      await lock.release();
    }
    await writeOwner(leasePath, running);
    await age(leasePath);
    await assert.rejects(acquireProfileOwnerLock(dir), ProfileLeasedError);
    await rm(leasePath);
    await assert.rejects(readFile(leasePath, "utf8"), { code: "ENOENT" });
  }),
);

await test("a reused process id is taken over at once", { skip: unsupported }, () =>
  withTempDir(async (dir, leasePath) => {
    await writeOwner(leasePath, "1");
    const lock = await acquireProfileOwnerLock(dir);
    await lock.release();
  }),
);

await test("without a comparable start time the heartbeat age still decides", () =>
  withTempDir(async (dir, leasePath) => {
    for (const [recorded, running] of [
      [undefined, "2"],
      ["1", undefined],
    ]) {
      const options = { readProcessStartTime: async () => running };
      await writeOwner(leasePath, recorded);
      await assert.rejects(acquireProfileOwnerLock(dir, options), ProfileLeasedError);
      await age(leasePath);
      const lock = await acquireProfileOwnerLock(dir, options);
      await lock.release();
    }
  }),
);
