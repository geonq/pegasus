import { expect, test } from "@playwright/test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JsonCatalogStore } from "@pi-gui/catalogs/node";
import { writePersistedUiState } from "../../electron/persistence/app-store-persistence";
import { send, startWorker, type Worker } from "./runtime-worker-client";

export interface WorkerProfile {
  readonly root: string;
  readonly profileDir: string;
  readonly agentDir: string;
  readonly workspacePath: string;
  start(): Promise<Worker>;
  dispose(): Promise<void>;
}

export interface WorkerProfileOptions {
  readonly providerSource?: string;
  readonly settings?: Record<string, unknown>;
}

export const DEFAULT_PROVIDER_SOURCE = `import { fauxProvider } from "@earendil-works/pi-ai";
const provider = fauxProvider();
export default function fakeWorkerProvider(pi) {
  pi.registerProvider(provider.provider);
}
`;

export async function createWorkerProfile(
  options: WorkerProfileOptions = {},
): Promise<WorkerProfile> {
  const root = await mkdtemp(join(tmpdir(), "pi-worker-"));
  const profileDir = join(root, "profile");
  const agentDir = join(root, "agent");
  const workspacePath = join(root, "workspace");
  await Promise.all([
    mkdir(profileDir, { recursive: true }),
    mkdir(join(agentDir, "extensions"), { recursive: true }),
    mkdir(workspacePath, { recursive: true }),
  ]);
  const catalog = new JsonCatalogStore({ catalogFilePath: join(profileDir, "catalogs.json") });
  await catalog.workspaces.upsertWorkspace({
    workspaceId: workspacePath,
    path: workspacePath,
    displayName: "Worker integration",
    lastOpenedAt: "2026-12-31T00:00:00Z",
    sortOrder: 0,
  });
  await writePersistedUiState(join(profileDir, "ui-state.json"), {
    selectedWorkspaceId: workspacePath,
  });
  await symlink(
    resolve(__dirname, "..", "..", "..", "..", "node_modules"),
    join(agentDir, "node_modules"),
    "junction",
  );
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [],
      defaultProvider: "faux",
      defaultModel: "faux-1",
      ...options.settings,
    }),
  );
  await writeFile(
    join(agentDir, "extensions", "faux-provider.ts"),
    options.providerSource ?? DEFAULT_PROVIDER_SOURCE,
  );
  const workers: Worker[] = [];
  return {
    root,
    profileDir,
    agentDir,
    workspacePath,
    async start() {
      const worker = startWorker(["--profile", profileDir, "--agent-dir", agentDir], agentDir);
      workers.push(worker);
      send(worker, { type: "hello" });
      expect(await worker.nextMessage()).toMatchObject({ v: 1, type: "ready" });
      return worker;
    },
    async dispose() {
      for (const worker of workers) {
        if (worker.child.exitCode === null) worker.child.kill();
      }
      await Promise.allSettled(workers.map((worker) => worker.exited));
      await rm(root, { recursive: true, force: true });
    },
  };
}
