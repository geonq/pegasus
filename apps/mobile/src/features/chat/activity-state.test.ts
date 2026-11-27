import assert from "node:assert/strict";
import { test } from "node:test";
import type { TranscriptItem } from "../../api/types.ts";
import { activityForTool, activityForTranscript } from "./activity-state.ts";

const at = "2026-11-27T00:00:00.000Z";
const user = (id: string): TranscriptItem => ({
  kind: "message",
  id,
  role: "user",
  text: "go",
  createdAt: at,
});
const reply = (id: string, text = "Here"): TranscriptItem => ({
  kind: "message",
  id,
  role: "assistant",
  text,
  createdAt: at,
});
const tool = (id: string, toolName: string, status: "running" | "success"): TranscriptItem => ({
  kind: "tool",
  id,
  toolName,
  status,
  label: toolName,
  createdAt: at,
});

test("tools map to the desktop's orb states", () => {
  assert.equal(activityForTool("mcp__pi__web_fetch"), "searching");
  assert.equal(activityForTool("ask_user"), "listening");
  assert.equal(activityForTool("project_shell"), "connecting");
});

test("the current turn's running tool wins, then reply text, else solving", () => {
  assert.equal(activityForTranscript([]), "solving");
  assert.equal(activityForTranscript([user("u")]), "solving");
  assert.equal(activityForTranscript([user("u"), reply("a")]), "composing");
  assert.equal(activityForTranscript([user("u"), reply("a", "")]), "solving");
  assert.equal(
    activityForTranscript([user("u"), tool("t", "web_search", "running"), reply("a")]),
    "searching",
  );
  // A running tool from an earlier turn does not leak past the newest prompt.
  assert.equal(activityForTranscript([tool("t", "web_search", "running"), user("u")]), "solving");
  assert.equal(activityForTranscript([user("u"), tool("t", "shell", "success")]), "solving");
});
