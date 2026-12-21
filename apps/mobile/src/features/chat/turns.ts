// The chat's turns as the phone draws them. Pure, no React Native, so node --test runs it.
// Orca's turn bar (NativeChatWorkingStatus) and T3's run fold ("Worked for", "You stopped
// after"): a finished turn folds its work behind one bar under the prompt and keeps its answer.
import type { TranscriptItem, TranscriptTool } from "../../api/types.ts";
import { formatDuration, groupTranscript, type WorkLogRow } from "../../api/worklog.ts";

export type TurnVerdict = "working" | "worked" | "stopped" | "failed";

export function canSendToCurrentChat(live: boolean, stale: boolean): boolean {
  return live && !stale;
}

export function canSendComposer(input: {
  readonly live: boolean;
  readonly sending: boolean;
  readonly editingQueued: boolean;
  readonly hasContent: boolean;
}): boolean {
  return input.live && !input.sending && !input.editingQueued && input.hasContent;
}

export function latestUserPromptId(items: readonly TranscriptItem[] | null): string | undefined {
  if (!items) return undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "message" && "role" in item && item.role === "user") return item.id;
  }
  return undefined;
}

export function currentRunKey(
  chatKey: string,
  running: boolean,
  runningSince?: string,
  latestPromptId?: string,
): string | null {
  if (!running) return null;
  return `${chatKey}:${runningSince ?? latestPromptId ?? "unknown"}`;
}

export function isStopRequestedForRun(requestedFor: string | null, runKey: string | null): boolean {
  return runKey !== null && requestedFor === runKey;
}

export type ChatRow =
  | WorkLogRow
  | {
      readonly kind: "turn";
      readonly id: string;
      readonly verdict: TurnVerdict;
      /** Epoch ms the turn started; the live bar counts from it. */
      readonly startedAt: number;
      /** Set once the turn has ended. */
      readonly durationMs?: number;
      /** Rows hidden behind the bar; 0 means the bar does not unfold. */
      readonly folded: number;
      readonly expanded: boolean;
    }
  /** The running turn's "Thinking…" / "Running a command" line, with a spinner. */
  | { readonly kind: "live"; readonly id: string; readonly label: string }
  /** An error the PC wrote into the chat (a failed run, an extension error): never folded. */
  | {
      readonly kind: "error";
      readonly id: string;
      readonly label: string;
      readonly detail?: string;
    }
  /** Orca's "New" divider above the first row that arrived while the person read back. */
  | { readonly kind: "new"; readonly id: string };

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function at(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? undefined : parsed;
}

function toneOf(item: TranscriptItem | undefined): string | undefined {
  return str((item as { readonly tone?: unknown } | undefined)?.tone);
}

const STOPPED = "Stopped";

/**
 * Rows for the chat list. `running` is the session's own status; `expanded` holds the ids of
 * turn bars the person opened. A turn still running folds nothing, so its work stays in sight.
 */
export function buildChatRows(
  items: readonly TranscriptItem[],
  options: {
    readonly running: boolean;
    readonly runningSince?: string;
    readonly expanded: ReadonlySet<string>;
  },
): ChatRow[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const rows = groupTranscript(items);
  const out: ChatRow[] = [];
  let index = 0;
  // Rows before the first prompt (history the transcript starts in the middle of) stay as they are.
  while (index < rows.length && !isPrompt(rows[index])) {
    out.push(...plain(rows[index]!, byId, false));
    index += 1;
  }
  while (index < rows.length) {
    const prompt = rows[index]!;
    let end = index + 1;
    while (end < rows.length && !isPrompt(rows[end])) end += 1;
    const work = rows.slice(index + 1, end);
    const last = end === rows.length;
    out.push(prompt);
    out.push(...turn(prompt, work, byId, last && options.running, options));
    index = end;
  }
  return out;
}

export function newTranscriptRows(
  rows: readonly ChatRow[],
  items: readonly TranscriptItem[],
  seenIds: ReadonlySet<string> | null,
): { readonly rows: readonly ChatRow[]; readonly unread: number } {
  if (!seenIds) return { rows, unread: 0 };
  const incoming = items.filter((item) => !seenIds.has(item.id));
  if (incoming.length === 0) return { rows, unread: 0 };

  const incomingIds = new Set(incoming.map((item) => item.id));
  const rowIndexByItemId = new Map<string, number>();
  const turnIndexByPromptId = new Map<string, number>();
  rows.forEach((row, index) => {
    rowIndexByItemId.set(row.id, index);
    if (row.kind === "turn") turnIndexByPromptId.set(row.id.slice("turn:".length), index);
    if (row.kind === "tools") {
      for (const tool of row.tools) rowIndexByItemId.set(tool.id, index);
    }
  });

  let activeTurnIndex: number | undefined;
  let dividerIndex: number | undefined;
  for (const item of items) {
    if (item.kind === "message" && "role" in item && item.role === "user") {
      activeTurnIndex = turnIndexByPromptId.get(item.id);
    }
    if (!incomingIds.has(item.id)) continue;
    const visibleIndex = rowIndexByItemId.get(item.id);
    const index = visibleIndex ?? activeTurnIndex;
    if (index !== undefined && (dividerIndex === undefined || index < dividerIndex)) {
      dividerIndex = index;
    }
  }

  if (dividerIndex === undefined) return { rows, unread: incoming.length };
  const firstIncoming = incoming[0];
  if (!firstIncoming) return { rows, unread: 0 };
  const marked = [
    ...rows.slice(0, dividerIndex),
    { kind: "new" as const, id: `new:${firstIncoming.id}` },
    ...rows.slice(dividerIndex),
  ];
  return { rows: marked, unread: incoming.length };
}

function sameArray(left: readonly unknown[], right: readonly unknown[]): boolean {
  return (
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
  );
}

function sameRow(left: ChatRow, right: ChatRow): boolean {
  const a = left as unknown as Record<string, unknown>;
  const b = right as unknown as Record<string, unknown>;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => {
    const before = a[key];
    const after = b[key];
    return Array.isArray(before) && Array.isArray(after)
      ? sameArray(before, after)
      : Object.is(before, after);
  });
}

export function reuseChatRowIdentities(
  rows: readonly ChatRow[],
  previousRows: readonly ChatRow[],
): ChatRow[] {
  const previousById = new Map(previousRows.map((row) => [row.id, row]));
  return rows.map((row) => {
    const previous = previousById.get(row.id);
    return previous && sameRow(previous, row) ? previous : row;
  });
}

function isPrompt(row: WorkLogRow | undefined): boolean {
  return row?.kind === "message" && row.item.role === "user";
}

/** A row as it draws outside the turn fold: activity rows become live, error or plain lines. */
function plain(
  row: WorkLogRow,
  byId: ReadonlyMap<string, TranscriptItem>,
  live: boolean,
): ChatRow[] {
  if (row.kind !== "activity") return [row];
  const tone = toneOf(byId.get(row.id));
  if (tone === "working") return live ? [{ kind: "live", id: row.id, label: row.label }] : [];
  if (tone === "error") {
    const detail = str((byId.get(row.id) as { readonly detail?: unknown } | undefined)?.detail);
    return [{ kind: "error", id: row.id, label: row.label, ...(detail ? { detail } : {}) }];
  }
  return [row];
}

function turn(
  prompt: WorkLogRow,
  work: readonly WorkLogRow[],
  byId: ReadonlyMap<string, TranscriptItem>,
  live: boolean,
  options: { readonly runningSince?: string; readonly expanded: ReadonlySet<string> },
): ChatRow[] {
  const promptItem = prompt.kind === "message" ? prompt.item : undefined;
  const id = `turn:${prompt.id}`;
  const startedAt = at(promptItem?.createdAt);
  if (live) {
    const since = at(options.runningSince) ?? startedAt;
    const rows = work.flatMap((row) => plain(row, byId, true));
    return since === undefined
      ? rows
      : [
          { kind: "turn", id, verdict: "working", startedAt: since, folded: 0, expanded: false },
          ...rows,
        ];
  }
  if (work.length === 0 || startedAt === undefined)
    return work.flatMap((row) => plain(row, byId, false));

  let verdict: TurnVerdict = "worked";
  let endMs = startedAt;
  let finalReply = -1;
  work.forEach((row, position) => {
    if (row.kind === "message" && row.item.role === "assistant") finalReply = position;
    if (row.kind === "custom") return;
    const item = byId.get(row.kind === "tools" ? (row.tools.at(-1)?.id ?? row.id) : row.id);
    const time = at((item as { readonly createdAt?: unknown } | undefined)?.createdAt);
    if (time !== undefined) endMs = Math.max(endMs, time);
    if (row.kind === "activity") {
      const tone = toneOf(byId.get(row.id));
      if (tone === "error") verdict = "failed";
      else if (row.label === STOPPED && verdict !== "failed") verdict = "stopped";
    }
  });

  const kept: ChatRow[] = [];
  const hidden: ChatRow[] = [];
  work.forEach((row, position) => {
    // The "Stopped" row is what the bar now says.
    if (row.kind === "activity" && row.label === STOPPED && toneOf(byId.get(row.id)) !== "error")
      return;
    const stays =
      position === finalReply ||
      row.kind === "ui" ||
      row.kind === "custom" ||
      (row.kind === "message" && row.item.role !== "assistant") ||
      (row.kind === "activity" && toneOf(byId.get(row.id)) === "error");
    (stays ? kept : hidden).push(...plain(row, byId, false));
  });
  const expanded = options.expanded.has(id);
  const bar: ChatRow = {
    kind: "turn",
    id,
    verdict,
    startedAt,
    durationMs: endMs - startedAt,
    folded: hidden.length,
    expanded,
  };
  // An unfolded turn keeps the transcript's order; a folded one shows only what stays.
  if (expanded)
    return [
      bar,
      ...work
        .flatMap((row) => plain(row, byId, false))
        .filter((row) => !(row.kind === "activity" && row.label === STOPPED)),
    ];
  return [bar, ...kept];
}

/** "Worked for 4m 12s", "Stopped after 18s", "Failed after 2m 03s", "Working for 41s". */
export function turnLabel(verdict: TurnVerdict, durationMs: number): string {
  const duration = formatDuration(durationMs);
  switch (verdict) {
    case "working":
      return `Working for ${duration}`;
    case "stopped":
      return `Stopped after ${duration}`;
    case "failed":
      return `Failed after ${duration}`;
    case "worked":
      return `Worked for ${duration}`;
  }
}

// ---- Tool runs as one sentence (Orca native-chat-tool-run-sentence.ts) ----

type Category = "read" | "list" | "search" | "command" | "edit" | "web" | "agent" | "other";

const CATEGORY_OF: Record<string, Category> = {};
for (const name of ["read", "read_file", "view", "project_read", "mac_read"])
  CATEGORY_OF[name] = "read";
for (const name of ["ls", "list", "list_dir", "glob", "project_ls"]) CATEGORY_OF[name] = "list";
for (const name of ["grep", "find", "rg", "search", "find_skills"]) CATEGORY_OF[name] = "search";
for (const name of ["bash", "shell", "powershell", "exec", "mac_exec", "project_shell"])
  CATEGORY_OF[name] = "command";
for (const name of [
  "edit",
  "multi_edit",
  "apply_patch",
  "mac_edit",
  "project_edit",
  "write",
  "create_file",
  "mac_create_file",
  "project_write",
])
  CATEGORY_OF[name] = "edit";
for (const name of ["web_fetch", "fetch", "web_search", "web_browse", "web_fetch_many"])
  CATEGORY_OF[name] = "web";
for (const name of ["create_child_thread", "send_message_to_thread", "read_thread"])
  CATEGORY_OF[name] = "agent";

const DONE: Record<Category, readonly [string, string]> = {
  read: ["Read 1 file", "Read # files"],
  list: ["Listed 1 folder", "Listed # folders"],
  search: ["Searched 1 time", "Searched # times"],
  command: ["Ran 1 command", "Ran # commands"],
  edit: ["Edited 1 file", "Edited # files"],
  web: ["Used the web once", "Used the web # times"],
  agent: ["Talked to 1 agent", "Talked to agents # times"],
  other: ["Used 1 tool", "Used # tools"],
};

const LIVE: Record<Category, readonly [string, string]> = {
  read: ["Reading 1 file", "Reading # files"],
  list: ["Listing 1 folder", "Listing # folders"],
  search: ["Searching", "Searching # times"],
  command: ["Running a command", "Running # commands"],
  edit: ["Editing 1 file", "Editing # files"],
  web: ["Using the web", "Using the web # times"],
  agent: ["Talking to an agent", "Talking to agents # times"],
  other: ["Using a tool", "Using # tools"],
};

export function toolCategory(toolName: string): Category {
  return CATEGORY_OF[toolName.toLowerCase()] ?? "other";
}

/**
 * "get_issue" → "Get issue", the quiet tool name after a desktop tool row's label. A copy of
 * apps/desktop/contracts/tool-labels.ts humanToolName (Metro cannot bundle files outside
 * apps/mobile); turns.test.ts checks the two agree.
 */
export function humanToolName(toolName: string): string {
  const words = toolName
    .replace(/^mcp__.+?__/u, "")
    .replace(/^project_/u, "")
    .replace(/[_-]+/gu, " ")
    .trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : toolName;
}

/** "Read 3 files, ran 2 commands and edited 1 file": categories in the order they were first used. */
export function toolRunSentence(tools: readonly TranscriptTool[], live: boolean): string {
  const counts = new Map<Category, number>();
  for (const tool of tools) {
    const category = toolCategory(tool.toolName);
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const copy = live ? LIVE : DONE;
  const clauses = [...counts].map(([category, count], position) => {
    const [one, many] = copy[category];
    const clause = count === 1 ? one : many.replace("#", String(count));
    return position === 0 ? clause : clause.charAt(0).toLowerCase() + clause.slice(1);
  });
  if (clauses.length <= 1) return clauses[0] ?? "";
  return `${clauses.slice(0, -1).join(", ")} and ${clauses.at(-1)}`;
}

/** The unified patch pi's edit tool returned (`details.patch`), when the PC sent the output. */
export function toolPatch(tool: TranscriptTool): string | undefined {
  const output: unknown = (tool as { readonly output?: unknown }).output;
  if (typeof output !== "object" || output === null) return undefined;
  const details: unknown = (output as { readonly details?: unknown }).details;
  if (typeof details !== "object" || details === null) return undefined;
  return str((details as { readonly patch?: unknown }).patch);
}

// ---- Streaming haptics (T3 threadStreamHaptics.ts) ----

export interface StreamMark {
  readonly id: string;
  readonly length: number;
}

const STREAM_TICK_MS = 320;

/** A new reply ticks at once; growth of the same reply ticks at most every 320 ms. */
export function shouldTickStream(
  previous: StreamMark | null,
  latest: StreamMark | null,
  lastTickAt: number,
  now: number,
): boolean {
  if (latest === null) return false;
  if (previous?.id !== latest.id) return true;
  if (latest.length <= previous.length) return false;
  return now - lastTickAt >= STREAM_TICK_MS;
}

// ---- Usage limit (desktop electron/usage/limit-resume.ts) ----

/** A run the provider refused for its usage or rate limit; waiting fixes it. */
export function isLimitFailure(label: string): boolean {
  return /usage.?limit|rate.?limit|hit your limit|too many requests|\b429\b/i.test(label);
}
