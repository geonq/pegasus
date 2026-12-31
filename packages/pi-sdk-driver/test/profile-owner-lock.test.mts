import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireProfileOwnerLock,
  ProfileLeasedError,
  profileOwnerLeasePath,
} from "../dist/profile-owner-lock.js";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-profile-lock-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await test("a second lock on the same profile is refused while the owner is alive", async () => {
  await withTempDir(async (dir) => {
    const first = await acquireProfileOwnerLock(dir);
    try {
      await assert.rejects(acquireProfileOwnerLock(dir), (error: unknown) => {
        assert.ok(error instanceof ProfileLeasedError);
        assert.equal(error.code, "PROFILE_LEASED");
        assert.equal(error.holder.pid, process.pid);
        return true;
      });
    } finally {
      await first.release();
    }
    assert.equal(first.isLost(), false);
    const next = await acquireProfileOwnerLock(dir);
    await next.release();
  });
});

await test("a dead owner's lock is taken over", async () => {
  await withTempDir(async (dir) => {
    const leasePath = profileOwnerLeasePath(dir);
    await writeFile(
      leasePath,
      JSON.stringify({
        pid: 999_999,
        hostname: hostname(),
        startedAt: new Date(0).toISOString(),
        surface: "pi-gui",
        token: "dead-owner",
      }),
    );
    const lock = await acquireProfileOwnerLock(dir, { isPidAlive: () => false });
    try {
      assert.equal(lock.isLost(), false);
      const held = JSON.parse(await readFile(leasePath, "utf8")) as { pid: number; token?: string };
      assert.equal(held.pid, process.pid);
      assert.equal(held.token, lock.identity.token);
    } finally {
      await lock.release();
    }
  });
});

await test("heartbeat refreshes the profile lease and reports a stolen one", async () => {
  await withTempDir(async (dir) => {
    let markLost: (() => void) | undefined;
    const lost = new Promise<void>((resolve) => {
      markLost = resolve;
    });
    const lock = await acquireProfileOwnerLock(dir, {
      heartbeatMs: 20,
      ttlMs: 500,
      onLost: () => markLost?.(),
    });
    try {
      const leasePath = lock.leasePath;
      const before = (await stat(leasePath)).mtimeMs;
      let refreshed = false;
      for (let i = 0; i < 50; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if ((await stat(leasePath)).mtimeMs > before) {
          refreshed = true;
          break;
        }
      }
      assert.equal(refreshed, true);
      await rm(leasePath);
      for (let i = 0; i < 50 && !lock.isLost(); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(lock.isLost(), true);
      await lost;
    } finally {
      await lock.release();
    }
  });
});

await test("release removes the lease and stops the heartbeat", async () => {
  await withTempDir(async (dir) => {
    const lock = await acquireProfileOwnerLock(dir, {
      heartbeatMs: 10,
      onLost: () => {
        throw new Error("released lock must not report lost");
      },
    });
    await lock.release();
    await lock.release();
    await assert.rejects(stat(lock.leasePath), { code: "ENOENT" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(lock.isLost(), false);
    await assert.rejects(stat(lock.leasePath), { code: "ENOENT" });
  });
});
