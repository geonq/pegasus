// node --test --experimental-strip-types src/features/home/new-chat.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { startPrompt, startThreadFailure } from "./new-chat.ts";

test("photo-only starts omit blank prompts and text prompts are trimmed", () => {
  assert.equal(startPrompt(" \n  "), undefined);
  assert.equal(startPrompt("  fix the test  "), "fix the test");
});

test("a returned start error is not mistaken for an old selected chat", () => {
  assert.equal(
    startThreadFailure({ selectedSessionId: "previous-chat", lastError: "Not a git repository" }),
    "Not a git repository",
  );
  assert.equal(startThreadFailure({ selectedSessionId: "new-chat" }), undefined);
  assert.equal(startThreadFailure(null), "The PC started the chat but did not open it.");
});
