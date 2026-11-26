// node --test --experimental-strip-types src/features/home/new-chat.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canOfferNewWorktree,
  newChatProjectId,
  startPrompt,
  startThreadFailure,
} from "./new-chat.ts";

test("new worktrees are offered only for Git projects", () => {
  assert.equal(canOfferNewWorktree(true), true);
  assert.equal(canOfferNewWorktree(false), false);
  assert.equal(canOfferNewWorktree(undefined), false);
});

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

test("a new chat starts in the chosen project, never a guess", () => {
  const two = [{ id: "pegasus" }, { id: "seher" }];
  assert.equal(newChatProjectId(undefined, "seher", two), "seher");
  assert.equal(newChatProjectId("pegasus", "seher", two), "pegasus");
  // Opened without a project (home "+" on all projects): nothing is chosen, Start stays off.
  assert.equal(newChatProjectId(undefined, undefined, two), "");
  assert.equal(newChatProjectId(undefined, undefined, [{ id: "seher" }]), "seher");
  // A late-arriving state must not freeze an empty choice.
  assert.equal(newChatProjectId(undefined, "seher", []), "seher");
});
