import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readJsonWithBackup, writeFileAtomicQueued } from "../persistence/atomic-file-write";
import { NEXT_CODEX_RESET } from "./codex-limits";

export interface ResetRequest {
  readonly accountId: string;
  readonly owner: string;
  readonly resetId: string;
  readonly requestId: string;
}

let queue: Promise<unknown> = Promise.resolve();
const settled = new Set<string>();

// why: the id is saved before it is sent, so a crash or restart cannot turn a retry into a second reset.
export function openResetRequest(
  claudeDir: string,
  { accountId, owner, resetId }: Omit<ResetRequest, "requestId">,
): Promise<{ readonly request: ResetRequest; readonly repeated: boolean }> {
  return inOrder(async () => {
    const requests = (await readRequests(claudeDir)).filter(
      (entry) => !settled.has(entry.requestId),
    );
    const open = requests.filter(
      (entry) => entry.accountId === accountId && (entry.owner === owner || !entry.owner || !owner),
    );
    const earlier =
      open.find((entry) => entry.resetId === resetId) ??
      // why: Codex may name a reset it only counted before, or the reverse; both can be the same one.
      (accountId === "openai"
        ? open.find((entry) => resetId === NEXT_CODEX_RESET || entry.resetId === NEXT_CODEX_RESET)
        : undefined);
    if (earlier) return { request: earlier, repeated: true };
    const request = { accountId, owner, resetId, requestId: randomUUID() };
    await writeRequests(claudeDir, [...requests, request]);
    return { request, repeated: false };
  });
}

export function settleResetRequest(claudeDir: string, request: ResetRequest): Promise<void> {
  settled.add(request.requestId);
  return inOrder(async () => {
    const requests = await readRequests(claudeDir);
    await writeRequests(
      claudeDir,
      requests.filter((entry) => entry.requestId !== request.requestId),
    );
  });
}

function inOrder<T>(action: () => Promise<T>): Promise<T> {
  const result = queue.then(action);
  queue = result.catch(() => undefined);
  return result;
}

const requestsFile = (claudeDir: string) => join(claudeDir, "limit-reset-requests.json");

async function readRequests(claudeDir: string): Promise<readonly ResetRequest[]> {
  const file = requestsFile(claudeDir);
  const { value, corrupted, recovered } = await readJsonWithBackup(file);
  // why: the backup is one save behind, so it can miss an open request.
  if (corrupted || recovered) throw new Error(`${file} is damaged or missing.`);
  return value === undefined ? [] : decodeRequests(value);
}

function writeRequests(claudeDir: string, requests: readonly ResetRequest[]): Promise<void> {
  const contents = `${JSON.stringify({ version: 1, requests }, null, 2)}\n`;
  return writeFileAtomicQueued(requestsFile(claudeDir), contents, decodeRequests);
}

function decodeRequests(value: unknown): readonly ResetRequest[] {
  const file = value as { version?: unknown; requests?: unknown } | null;
  if (file?.version !== 1 || !Array.isArray(file.requests) || !file.requests.every(isResetRequest))
    throw new Error("The saved limit reset requests are invalid.");
  return file.requests;
}

function isResetRequest(value: unknown): value is ResetRequest {
  const entry = value as Partial<Record<keyof ResetRequest, unknown>> | null;
  return (
    typeof entry?.accountId === "string" &&
    typeof entry.owner === "string" &&
    typeof entry.resetId === "string" &&
    typeof entry.requestId === "string"
  );
}
