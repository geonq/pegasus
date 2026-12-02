import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { HostClient, hostEndpoint, type AttachOptions } from "./index.js";
import type { HostEvent } from "./generated.js";

/**
 * The process-wide connection to this profile's `pegasus-host`: finds the binary (override,
 * packaged, or newest dev build), starts the host when none runs, and reconnects when the profile
 * changes. Electron main, the agent driver and tests all go through here, so one process never
 * holds two connections to one host.
 *
 * Env: PEGASUS_HOST=0 disables it; PEGASUS_HOST_PATH overrides the binary; PEGASUS_APP_VERSION
 * (set by a packaged app) lets a newer app replace an older idle host; PEGASUS_HOST_IDLE_SECS
 * shortens the host's idle exit (tests).
 */

const RETRY_COOLDOWN_MS = 30_000;

/** pi's agent dir: PI_CODING_AGENT_DIR or ~/.pi/agent. The driver installs pi's own resolver. */
let agentDirOf = (): string => {
  const dir = process.env.PI_CODING_AGENT_DIR;
  return dir ? resolve(dir.replace(/^~(?=$|[/\\])/, homedir())) : join(homedir(), ".pi", "agent");
};

export function setAgentDirResolver(resolver: () => string): void {
  agentDirOf = resolver;
}

function binaryName(): string {
  return process.platform === "win32" ? "pegasus-host.exe" : "pegasus-host";
}

/** Set by Electron only. */
function resourcesPath(): string | undefined {
  return "resourcesPath" in process && typeof process.resourcesPath === "string"
    ? process.resourcesPath
    : undefined;
}

/**
 * Dev checkout: walk up from the working directory to the repo's crates/target. Electron dev runs,
 * test runners and package scripts all start inside the repo; packaged apps use resourcesPath.
 */
function devBinaries(): string[] {
  const found: string[] = [];
  let dir = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    for (const profile of ["release", "debug"]) {
      found.push(join(dir, "crates", "target", profile, binaryName()));
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

/** Where to start the host, and whether a host already running is out of date. */
interface HostBinary {
  readonly path: string;
  readonly stale: boolean;
}

async function resolveBinary(agentDir: string): Promise<HostBinary | undefined> {
  const override = process.env.PEGASUS_HOST_PATH;
  if (override && existsSync(override)) return { path: override, stale: false };
  // Packaged app: electron-builder extraResources puts it next to app.asar.
  const resources = resourcesPath();
  const bundled = resources === undefined ? undefined : join(resources, "bin", binaryName());
  if (bundled && existsSync(bundled)) return runnableCopy(bundled, agentDir);
  // Dev: the most recently built of release/debug, so a stale release build never shadows new code.
  const dev = devBinaries()
    .filter((p) => existsSync(p))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  return dev ? { path: dev, stale: false } : undefined;
}

/**
 * The host outlives the app, and Windows cannot replace a running .exe, so a packaged app runs the
 * host from a per-version copy in the profile; the installer is then always free to replace the
 * bundled binary. A stamp of the bundled binary's size and mtime says whether the copy is current:
 * comparing the two binaries byte for byte on every start blocked the main thread for up to 10 s.
 * When the bundled binary changed but the copy cannot be replaced, a host from the previous install
 * still runs from it: that host is reported stale so attach replaces it.
 */
export async function runnableCopy(bundled: string, agentDir: string): Promise<HostBinary> {
  const version = process.env.PEGASUS_APP_VERSION;
  if (!version || !/^[\w.+-]+$/.test(version)) return { path: bundled, stale: false };
  const root = join(agentDir, "host-bin");
  const target = join(root, version, binaryName());
  const stampFile = `${target}.source`;
  try {
    const source = await stat(bundled);
    const stamp = `${source.size}:${Math.round(source.mtimeMs)}`;
    const [staged, current] = await Promise.all([
      stat(target).catch(() => undefined),
      readFile(stampFile, "utf8").catch(() => undefined),
    ]);
    if (!staged || staged.size !== source.size || current !== stamp) {
      await mkdir(dirname(target), { recursive: true });
      const partial = `${target}.partial`;
      await copyFile(bundled, partial);
      try {
        await rename(partial, target);
      } catch {
        await rm(partial, { force: true });
        // Locked: the previous install's host runs from it. Run the new binary directly this once.
        return { path: bundled, stale: staged !== undefined };
      }
      await writeFile(stampFile, stamp);
    }
    await removeOtherCopies(root, version);
    return { path: target, stale: false };
  } catch (error) {
    console.warn(
      "[pegasus-host] could not stage a runnable copy; running the bundled binary:",
      error,
    );
    return { path: bundled, stale: false };
  }
}

async function removeOtherCopies(root: string, version: string): Promise<void> {
  for (const entry of await readdir(root)) {
    if (entry === version) continue;
    await rm(join(root, entry), { recursive: true, force: true }).catch(() => {
      // Still running from that copy; the next start cleans it up.
    });
  }
}

function attachOptions(binary: HostBinary, agentDir: string): AttachOptions {
  const endpoint = hostEndpoint(agentDir);
  const appVersion = process.env.PEGASUS_APP_VERSION;
  const args = [
    "--endpoint",
    endpoint,
    "--sessions-root",
    join(agentDir, "sessions"),
    "--cache",
    join(agentDir, "pegasus-index-cache.json"),
    "--log-dir",
    join(agentDir, "logs"),
  ];
  const idle = process.env.PEGASUS_HOST_IDLE_SECS;
  if (idle) args.push("--idle-exit-secs", idle);
  return {
    endpoint,
    launch: { binary: binary.path, args },
    client: "pegasus",
    // Without an app version (dev, tests) any host version is accepted.
    appVersion: appVersion ?? "dev",
    replaceMismatched: appVersion !== undefined,
    replaceRunning: binary.stale,
  };
}

let attaching: Promise<HostClient | undefined> | undefined;
let client: { readonly agentDir: string; readonly host: HostClient } | undefined;
let lastFailureAt = 0;
let loggedMissing = false;
const eventListeners = new Set<(event: HostEvent) => void>();
const reconnectListeners = new Set<(host: HostClient) => void>();

/**
 * The profile's host, attached on demand. `retryNow` skips the cooldown after a failed attach
 * (features that need the host, such as terminals, try every time; accelerators back off).
 * Resolves undefined, with the reason logged, when the host is disabled or cannot start.
 */
export async function sharedHost(retryNow = false): Promise<HostClient | undefined> {
  if (process.env.PEGASUS_HOST === "0") return undefined;
  const agentDir = agentDirOf();
  if (client && !client.host.closed && client.agentDir === agentDir) return client.host;
  if (client && client.agentDir !== agentDir) closeSharedHost();
  if (attaching) return attaching;
  if (!retryNow && Date.now() - lastFailureAt < RETRY_COOLDOWN_MS) return undefined;
  // Resolving stages the binary (async file work); it sits inside `attaching` so concurrent callers
  // share one staging and one attach.
  attaching = resolveBinary(agentDir)
    .then(async (binary) => {
      if (!binary) {
        if (!loggedMissing) {
          loggedMissing = true;
          console.warn("[pegasus-host] binary not found; build crates/pegasus-host");
        }
        return undefined;
      }
      const host = await HostClient.attach(attachOptions(binary, agentDir));
      client = { agentDir, host };
      // Through the set, so a listener removed later stops on this connection too.
      host.onEvent((event) => {
        for (const listener of eventListeners) listener(event);
      });
      for (const listener of reconnectListeners) listener(host);
      return host;
    })
    .catch((error: unknown) => {
      lastFailureAt = Date.now();
      console.warn("[pegasus-host] attach failed:", error);
      return undefined;
    })
    .finally(() => {
      attaching = undefined;
    });
  return attaching;
}

/** A host call failed in transport (not a typed refusal): back off before the next attach. */
export function noteHostFailure(): void {
  lastFailureAt = Date.now();
}

/** Receive host events on this and every later connection (reconnects included). */
export function onSharedHostEvent(listener: (event: HostEvent) => void): () => void {
  eventListeners.add(listener);
  return () => eventListeners.delete(listener);
}

/**
 * Called with every connection made after registering: a host that crashed or was replaced comes
 * back without the state earlier calls set up (the phone server), so its owner sets it up again.
 */
export function onSharedHostReconnect(listener: (host: HostClient) => void): () => void {
  reconnectListeners.add(listener);
  return () => reconnectListeners.delete(listener);
}

/** Drop this process's connection; the host keeps running for other clients until idle. */
export function closeSharedHost(): void {
  client?.host.close();
  client = undefined;
}

/** Ask the profile's host to exit now (tests, uninstall). Resolves once it accepted or was absent. */
export async function stopSharedHost(): Promise<void> {
  const host = await sharedHost(true);
  if (host) await host.call("shutdown", { reason: "stop", force: true }).catch(() => undefined);
  closeSharedHost();
}
