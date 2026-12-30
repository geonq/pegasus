import { expect, test } from "@playwright/test";
import { sessionKey } from "@pi-gui/session-driver";
import type { TranscriptMessage } from "../../contracts/timeline-types";
import {
  appendAssistantDelta,
  appendThinkingDelta,
} from "../../electron/conversation/app-store-timeline";

const sessionRef = { workspaceId: "workspace", sessionId: "session" };

test("thinking deltas extend the open thinking row, skip blanks, and reopen after other rows", () => {
  const cache = new Map<string, readonly TranscriptMessage[]>();
  const active = new Map<string, string>();
  const state = { transcriptCache: cache, activeAssistantMessageBySession: active };
  const read = () => cache.get(sessionKey(sessionRef)) ?? [];

  appendThinkingDelta(state, sessionRef, "  ");
  expect(read()).toHaveLength(0);

  appendThinkingDelta(state, sessionRef, "Plan: ");
  appendThinkingDelta(state, sessionRef, "look.");
  expect(read().map((item) => item.kind)).toEqual(["thinking"]);
  expect(read()[0]).toMatchObject({ kind: "thinking", text: "Plan: look." });

  appendAssistantDelta(cache, active, sessionRef, "Reply.");
  appendThinkingDelta(state, sessionRef, "More.");
  expect(read().map((item) => item.kind)).toEqual(["thinking", "message", "thinking"]);
  expect(read()[2]).toMatchObject({ text: "More." });

  appendAssistantDelta(cache, active, sessionRef, "Next reply.");
  expect(read().map((item) => item.kind)).toEqual(["thinking", "message", "thinking", "message"]);
  expect(read()[1]).toMatchObject({ text: "Reply." });
  expect(read()[3]).toMatchObject({ text: "Next reply." });
});

test("a blank line between two steps opens no message row", () => {
  const cache = new Map<string, readonly TranscriptMessage[]>();
  const active = new Map<string, string>();
  const state = { transcriptCache: cache, activeAssistantMessageBySession: active };

  appendThinkingDelta(state, sessionRef, "▸ grep\n");
  appendAssistantDelta(cache, active, sessionRef, "\n");
  appendThinkingDelta(state, sessionRef, "▸ view\n");
  appendAssistantDelta(cache, active, sessionRef, "\n");
  appendAssistantDelta(cache, active, sessionRef, "End.");
  appendAssistantDelta(cache, active, sessionRef, "\n\n");
  appendAssistantDelta(cache, active, sessionRef, "Really.");

  expect(cache.get(sessionKey(sessionRef))).toMatchObject([
    { kind: "thinking", text: "▸ grep\n▸ view\n" },
    { kind: "message", text: "End.\n\nReally." },
  ]);
});
