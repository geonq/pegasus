// Cold index.list on a fresh host: one whole-root call, per-folder sequential, per-folder parallel (what the app does).
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { HostClient } from "@pi-gui/host-protocol";

const [fixture, hostBin, withCache] = process.argv.slice(2);
const root = join(fixture, "sessions");
const dirs = readdirSync(root).map((d) => join(root, d));
async function fresh(tag: string) {
  const ep = `\\\\.\\pipe\\pegasus-probe-${process.pid}-${tag}`;
  const cache = join(fixture, "..", "bench", `probe-cache-${tag}.json`);
  rmSync(cache, { force: true });
  const args = [
    "--endpoint",
    ep,
    "--sessions-root",
    root,
    "--idle-exit-secs",
    "5",
    ...(withCache ? ["--cache", cache] : []),
  ];
  return HostClient.attach({
    endpoint: ep,
    launch: { binary: hostBin, args },
    client: "probe",
    appVersion: "probe",
    replaceMismatched: false,
  } as never);
}
for (let i = 0; i < 3; i++) {
  let c = await fresh(`a${i}`);
  let t = performance.now();
  await c.call("index.list", {});
  const whole = performance.now() - t;
  await c.call("shutdown", { reason: "probe", force: true });
  c.close();
  c = await fresh(`b${i}`);
  t = performance.now();
  for (const dir of dirs) await c.call("index.list", { dir });
  const seq = performance.now() - t;
  await c.call("shutdown", { reason: "probe", force: true });
  c.close();
  c = await fresh(`c${i}`);
  t = performance.now();
  await Promise.all(dirs.map((dir) => c.call("index.list", { dir })));
  const par = performance.now() - t;
  await c.call("shutdown", { reason: "probe", force: true });
  c.close();
  console.log(
    JSON.stringify({
      cache: Boolean(withCache),
      whole: Math.round(whole),
      perDirSequential: Math.round(seq),
      perDirParallel: Math.round(par),
    }),
  );
}
process.exit(0);
