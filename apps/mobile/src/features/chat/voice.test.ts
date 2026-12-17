// Plain Node tests for voice input's pure logic: node --test --experimental-strip-types
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatElapsed,
  insertAtCursor,
  voiceErrorMessage,
  voiceMimeType,
  voiceRecordingProblem,
  VOICE_MAX_BYTES,
  VOICE_MAX_SECONDS,
} from "./voice.ts";

test("the recording's MIME type is one the PC's decoder reads, by file extension", () => {
  assert.equal(voiceMimeType("file:///var/mobile/Caches/ExpoAudio/abc.m4a"), "audio/mp4");
  assert.equal(voiceMimeType("file:///x/REC.M4A"), "audio/mp4");
  assert.equal(voiceMimeType("file:///x/a.wav?v=1"), "audio/wav");
  assert.equal(voiceMimeType("file:///x/a.3gp"), null);
  assert.equal(voiceMimeType("file:///x/noextension"), null);
});

test("recordings over the PC's 25 MB or 10 minutes, or empty ones, are refused before sending", () => {
  assert.equal(voiceRecordingProblem(1024, 5_000), null);
  assert.equal(voiceRecordingProblem(VOICE_MAX_BYTES, VOICE_MAX_SECONDS * 1000), null);
  assert.equal(voiceRecordingProblem(0, 1_000), "The recording is empty.");
  assert.equal(
    voiceRecordingProblem(VOICE_MAX_BYTES + 1, 1_000),
    "The recording is larger than 25 MB.",
  );
  // The native limit stops at 600 s; a second of slack covers the stop's own latency.
  assert.equal(voiceRecordingProblem(1024, 601_000), null);
  assert.equal(voiceRecordingProblem(1024, 601_001), "The recording is longer than 10 minutes.");
});

test("dictated text lands at the cursor with spaces where words would touch", () => {
  assert.deepEqual(insertAtCursor("", { start: 0, end: 0 }, "Hallo"), {
    draft: "Hallo",
    cursor: 5,
  });
  assert.deepEqual(insertAtCursor("Fix the", { start: 7, end: 7 }, "bug"), {
    draft: "Fix the bug",
    cursor: 11,
  });
  assert.deepEqual(insertAtCursor("Fix bug", { start: 3, end: 3 }, "the"), {
    draft: "Fix the bug",
    cursor: 7,
  });
  // A selection is replaced.
  assert.deepEqual(insertAtCursor("Fix this bug", { start: 4, end: 8 }, "that"), {
    draft: "Fix that bug",
    cursor: 8,
  });
  // A stale selection past the end (the draft shrank) appends instead of throwing.
  assert.deepEqual(insertAtCursor("ab", { start: 9, end: 12 }, "c"), { draft: "ab c", cursor: 4 });
});

test("failures say what to do: link messages as they are, an old PC by name", () => {
  const offline = Object.assign(new Error("Cannot reach PC. Is Tailscale on, on both devices?"), {
    code: "unreachable",
  });
  assert.equal(voiceErrorMessage(offline), offline.message);
  assert.equal(
    voiceErrorMessage(new Error("Remote method is not allowed.")),
    "Voice input needs a newer Pegasus on the PC.",
  );
  assert.equal(
    voiceErrorMessage(new Error("The recording is longer than 10 minutes.")),
    "Voice input failed: The recording is longer than 10 minutes.",
  );
});

test("elapsed time reads like a clock", () => {
  assert.equal(formatElapsed(0), "0:00");
  assert.equal(formatElapsed(7_900), "0:07");
  assert.equal(formatElapsed(102_000), "1:42");
  assert.equal(formatElapsed(600_000), "10:00");
});
