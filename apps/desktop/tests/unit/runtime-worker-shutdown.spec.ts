import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createJiti } from "jiti";
import { pauseAndFlushWorkerStore } from "../../electron/runtime-worker-shutdown";

const jiti = createJiti(__filename);
let acquireProfileOwnerLock: typeof import("@pi-gui/pi-sdk-driver").acquireProfileOwnerLock;
test.beforeAll(async () => {
  ({ acquireProfileOwnerLock } =
    await jiti.import<typeof import("@pi-gui/pi-sdk-driver")>("@pi-gui/pi-sdk-driver"));
});

test("a lost profile lease prevents worker shutdown writes", async () => {
  const profileDir = await mkdtemp(join(tmpdir(), "runtime-worker-lost-lease-"));
  let lock: Awaited<ReturnType<typeof acquireProfileOwnerLock>> | undefined;
  try {
    let markLost: (() => void) | undefined;
    const lost = new Promise<void>((resolve) => {
      markLost = resolve;
    });
    lock = await acquireProfileOwnerLock(profileDir, {
      heartbeatMs: 10,
      ttlMs: 100,
      onLost: () => markLost?.(),
    });
    await writeFile(
      lock.leasePath,
      JSON.stringify({
        pid: process.pid,
        hostname: hostname(),
        startedAt: new Date().toISOString(),
        surface: "new-owner",
        token: "new-owner-token",
      }),
    );
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        lost,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("profile lease loss was not detected")),
            1_000,
          );
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }

    const calls: string[] = [];
    const persisted = await pauseAndFlushWorkerStore(
      {
        pauseRunsForUpdate: async () => calls.push("pause"),
        flushPersistence: async () => calls.push("flush"),
      },
      lock,
    );

    expect(persisted).toBe(false);
    expect(calls).toEqual([]);
  } finally {
    await lock?.release();
    await rm(profileDir, { recursive: true, force: true });
  }
});

test("a lease lost while pausing prevents the final persistence flush", async () => {
  const calls: string[] = [];
  let lost = false;
  const persisted = await pauseAndFlushWorkerStore(
    {
      pauseRunsForUpdate: async () => {
        calls.push("pause");
        lost = true;
      },
      flushPersistence: async () => calls.push("flush"),
    },
    { isLost: () => lost },
  );

  expect(persisted).toBe(false);
  expect(calls).toEqual(["pause"]);
});
