import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

// pi-ai loads a provider's SDK (openai: about 400 files) with a synchronous import on the first
// request of a run. On a cold disk, with Defender scanning every file, that import held Electron's
// main thread for up to 15 s (logs/main-thread-stalls.log: lazyStream -> openai-completions.lazy.js),
// so a new chat's view, its composer and every other state push waited behind it. A worker imports
// the module first; the main thread's own import then reads warm files (measured on fresh copies:
// 140 ms after a warm read, 730 ms to 8 s cold).
const WARMUP_LIMIT_MS = 30_000;
const warmups = new Map<string, Promise<void>>();

/**
 * Resolves once pi-ai's module for `api` has been imported off the main thread, at once for an
 * api pi-ai does not lazy-load (an extension's), and never rejects: a module that cannot load
 * fails again in the real request, which reports it.
 */
export function warmProviderApi(api: unknown): Promise<void> {
  // pi types Model.api loosely; only a plain api id names one of pi-ai's modules.
  if (typeof api !== "string" || !/^[a-z0-9-]+$/.test(api)) return Promise.resolve();
  let warmup = warmups.get(api);
  if (!warmup) {
    warmup = importInWorker(api);
    warmups.set(api, warmup);
  }
  return warmup;
}

function importInWorker(api: string): Promise<void> {
  let url: string;
  try {
    url = import.meta.resolve(`@earendil-works/pi-ai/api/${api}`);
  } catch {
    url = "";
  }
  // Not one of pi-ai's own apis (an extension's or a test's), so the request loads nothing.
  if (!url.startsWith("file:") || !existsSync(fileURLToPath(url))) return Promise.resolve();
  return new Promise((resolve) => {
    // The worker only warms files; the request's own import reports a module that fails.
    const worker = new Worker(`import(${JSON.stringify(url)}).catch(() => undefined);`, {
      eval: true,
    });
    const limit = setTimeout(() => {
      worker.terminate().catch(() => undefined);
    }, WARMUP_LIMIT_MS);
    limit.unref();
    worker.once("error", (error) => {
      console.warn(`[pi-sdk-driver] provider warmup for ${api} failed:`, error);
    });
    worker.once("exit", () => {
      clearTimeout(limit);
      resolve();
    });
  });
}
