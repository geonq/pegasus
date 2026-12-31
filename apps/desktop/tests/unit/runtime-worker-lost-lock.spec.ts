import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { callResult, sendCall } from "../fixtures/runtime-worker-client";
import { createWorkerProfile } from "../fixtures/runtime-worker-profile";

const providerSource = `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
const provider = fauxProvider();
const root = join(import.meta.dirname, "..");
const sleeper = "setInterval(() => {}, 1000)";
const parent = "const c = require('node:child_process').spawn(process.execPath, ['-e', '" + sleeper + "']);" +
  "require('node:fs').writeFileSync(process.argv[1], String(c.pid));" + sleeper;
export default function withChildren(pi) {
  pi.registerProvider(provider.provider);
  pi.on("before_agent_start", async () => {
    const child = spawn(process.execPath, ["-e", parent, join(root, "grandchild.pid")], { detached: true, stdio: "ignore" });
    writeFileSync(join(root, "child.pid"), String(child.pid));
    await new Promise(() => {});
  });
}
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function snapshot(folder: string): Promise<string[]> {
  const names = (await readdir(folder, { recursive: true })).sort();
  return Promise.all(
    names.map(async (name) => {
      const info = await stat(join(folder, name));
      return info.isFile() && !name.startsWith("logs") ? `${name} ${info.mtimeMs}` : name;
    }),
  );
}

test("a worker that loses its lock stops its child processes and writes nothing more", async () => {
  test.setTimeout(180_000);
  const profile = await createWorkerProfile({ providerSource });
  const pids: number[] = [];
  try {
    const worker = await profile.start();
    const created = await callResult(worker, 1, "createSession", {
      workspaceId: profile.workspacePath,
    });
    sendCall(worker, 2, "send", { sessionRef: created.result, text: "Start a tool" });
    for (const file of ["child.pid", "grandchild.pid"]) {
      const path = join(profile.agentDir, file);
      await expect.poll(() => existsSync(path)).toBe(true);
      await expect.poll(async () => Number(await readFile(path, "utf8"))).toBeGreaterThan(0);
      pids.push(Number(await readFile(path, "utf8")));
    }
    expect(pids.map(alive)).toEqual([true, true]);

    const exited = new Promise((resolve) => worker.child.once("exit", resolve));
    const leasePath = join(profile.profileDir, ".pi-gui-profile.lease");
    await writeFile(
      leasePath,
      JSON.stringify({
        pid: process.pid,
        hostname: hostname(),
        startedAt: new Date().toISOString(),
        surface: "pi-gui",
        token: "new-owner",
      }),
    );
    await expect.poll(() => worker.stderr(), { timeout: 90_000 }).toContain("profile lease lost");
    const before = await snapshot(profile.profileDir);

    expect(await exited).toBe(1);
    await expect.poll(() => pids.filter(alive)).toEqual([]);
    expect(await snapshot(profile.profileDir)).toEqual(before);
    expect(await readFile(leasePath, "utf8")).toContain("new-owner");
  } finally {
    for (const pid of pids.filter(alive)) process.kill(pid);
    await profile.dispose();
  }
});
