// node --experimental-strip-types scripts/measure-stream.ts [full|patch]
//
// Replays a realistic run through the phone's real SSE parser and reducer (src/api/sse.ts,
// src/api/live-state.ts): a ~600 KB state (12 projects x 40 chats plus runtime blobs) that changes
// one running chat every 500 ms, plus a streamed transcript row. "full" is what the PC sends today
// (the whole state per change); "patch" is the desktop's own diff (contracts/state-patch.ts).
// Prints wire bytes per second (the phone asks for identity encoding) and ms per event spent on
// JSON.parse plus the reduce. Node on the PC, so Hermes on the phone is slower by some factor.
import { diffDesktopState } from "../../desktop/contracts/state-patch.ts";
import { initialLiveState, reduceLive, type LiveState } from "../src/api/live-state.ts";
import { SseParser } from "../src/api/sse.ts";
import type { DesktopAppState, RemoteEvent } from "../src/api/types.ts";

const mode = process.argv[2] === "patch" ? "patch" : "full";
const TICKS = 240; // 2 minutes of a run at 2 changes per second
const TICK_MS = 500;

function baseState(): DesktopAppState {
  const workspaces = Array.from({ length: 12 }, (_, w) => ({
    id: `D:/Pi/projects/project-${w}`,
    name: `project-${w}`,
    path: `D:/Pi/projects/project-${w}`,
    kind: "primary",
    isGitRepo: true,
    sessions: Array.from({ length: 40 }, (_, s) => ({
      id: `session-${w}-${s}-${"x".repeat(24)}`,
      title: `Chat ${s} about a feature in project ${w}`,
      updatedAt: new Date(Date.UTC(2026, 10, 20, 10, s)).toISOString(),
      lastInteractedAt: new Date(Date.UTC(2026, 10, 20, 10, s)).toISOString(),
      preview: `The last assistant message of chat ${s}, shortened for the sidebar. `.repeat(2),
      status: "idle" as const,
      hasUnseenUpdate: s % 7 === 0,
      config: { provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high" },
    })),
  }));
  const models = Array.from({ length: 180 }, (_, m) => ({
    provider: `provider-${m % 6}`,
    modelId: `model-${m}`,
    label: `Model number ${m} with a long display name`,
    contextWindow: 200_000,
    reasoning: true,
  }));
  return {
    revision: 1,
    workspaces,
    selectedWorkspaceId: workspaces[0]!.id,
    selectedSessionId: workspaces[0]!.sessions[0]!.id,
    runtimeByWorkspace: Object.fromEntries(
      workspaces.map((w) => [w.id, { models, skills: [], commands: [] }]),
    ),
    pinnedSessionOrder: [],
    workspaceOrder: workspaces.map((w) => w.id),
  } as unknown as DesktopAppState;
}

function frame(event: RemoteEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

let state = baseState();
const running = state.workspaces[3]!.sessions[5]!;
const wires: string[] = [];
let previous = state;
for (let tick = 1; tick <= TICKS; tick += 1) {
  const next = structuredClone(previous) as { -readonly [K in keyof DesktopAppState]: any };
  next.revision = previous.revision + 1;
  const ws = next.workspaces[3];
  ws.sessions = ws.sessions.map((s: any) =>
    s.id === running.id
      ? {
          ...s,
          status: "running",
          currentStep: `Step ${tick}: editing src/file-${tick % 9}.ts`,
          updatedAt: new Date(Date.UTC(2026, 10, 20, 11, 0, tick)).toISOString(),
        }
      : s,
  );
  // Unchanged rows keep identity, as the desktop store does.
  next.workspaces = next.workspaces.map((w: any, i: number) =>
    i === 3 ? w : previous.workspaces[i],
  );
  next.runtimeByWorkspace = (previous as any).runtimeByWorkspace;
  const delta: RemoteEvent = {
    type: "sessionTranscriptDelta",
    delta: {
      version: 1,
      sequence: tick,
      workspaceId: ws.id,
      sessionId: running.id,
      patches: [
        {
          type: "update",
          id: "streaming-row",
          item: {
            kind: "message",
            id: "streaming-row",
            role: "assistant",
            text: "A streamed answer. ".repeat(10 + tick),
            createdAt: "2026-11-20T11:00:00.000Z",
          },
        },
      ],
    },
  };
  const stateEvent =
    mode === "full"
      ? frame({ type: "stateChanged", state: next as DesktopAppState })
      : frame({
          type: "statePatch",
          patch: diffDesktopState(previous as never, next as never, tick)! as never,
        });
  wires.push(stateEvent + frame(delta));
  previous = next as DesktopAppState;
}

// Baseline: the stream's first whole state and the open chat's transcript.
const baseline =
  'event: ready\ndata: {"version":1,"resumed":false}\n\n' +
  frame({ type: "stateChanged", state }) +
  frame({
    type: "selectedTranscriptChanged",
    transcript: {
      workspaceId: state.workspaces[3]!.id,
      sessionId: running.id,
      transcript: [
        {
          kind: "message",
          id: "streaming-row",
          role: "assistant",
          text: "",
          createdAt: "2026-11-20T11:00:00.000Z",
        },
      ],
    },
  });

const parser = new SseParser();
let live: LiveState = initialLiveState;
const feed = (wire: string): number => {
  let events = 0;
  for (const message of parser.push(wire)) {
    if (message.event === "ready") {
      live = reduceLive(live, { kind: "streamOpened" }).live;
      continue;
    }
    live = reduceLive(live, { kind: "event", event: JSON.parse(message.data) as RemoteEvent }).live;
    events += 1;
  }
  return events;
};
feed(baseline);
// Warm the JIT on a copy, then measure.
let events = 0;
let bytes = 0;
const start = performance.now();
for (const wire of wires) {
  bytes += Buffer.byteLength(wire, "utf8");
  events += feed(wire);
}
const elapsed = performance.now() - start;
const seconds = (TICKS * TICK_MS) / 1000;
const shown = live.state?.workspaces[3]?.sessions.find((s) => s.id === running.id);
if (shown?.currentStep !== `Step ${TICKS}: editing src/file-${TICKS % 9}.ts`) {
  throw new Error(`reducer ended on the wrong state: ${shown?.currentStep}`);
}
console.log(
  JSON.stringify({
    mode,
    baselineBytes: Buffer.byteLength(baseline, "utf8"),
    stateFrameBytes: Buffer.byteLength(wires[TICKS - 1]!.split("\n\n")[0]!, "utf8"),
    bytesPerSecond: Math.round(bytes / seconds),
    events,
    msPerEvent: Number((elapsed / events).toFixed(3)),
    msPerTick: Number((elapsed / TICKS).toFixed(3)),
  }),
);
