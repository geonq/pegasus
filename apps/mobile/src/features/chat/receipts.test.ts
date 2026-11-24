// Plain Node tests for dialog receipts: node --test --experimental-strip-types
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PendingDialog } from "../../api/types.ts";
import { outcomeOf, settle } from "./receipts.ts";

const confirm: PendingDialog = { kind: "confirm", requestId: "d1", title: "Run it?", message: "" };
const select: PendingDialog = {
  kind: "select",
  requestId: "d2",
  title: "Which?",
  options: ["Small", "Big"],
};

test("each answer reads as its outcome", () => {
  assert.deepEqual(outcomeOf(confirm, { requestId: "d1", confirmed: true }), {
    outcome: "Allowed",
    tone: "success",
  });
  assert.equal(outcomeOf(confirm, { requestId: "d1", confirmed: false }).outcome, "Declined");
  assert.equal(outcomeOf(confirm, { requestId: "d1", cancelled: true }).outcome, "Not now");
  assert.equal(outcomeOf(select, { requestId: "d2", value: "Small" }).outcome, "Chose Small");
  assert.equal(outcomeOf(confirm, undefined).outcome, "Answered elsewhere");
});

test("only dialogs that left the pending list settle, with their source agent", () => {
  const seen = new Map([
    ["d1", { dialog: confirm }],
    ["d2", { dialog: select, from: "Reviewer" }],
  ]);
  const receipts = settle(seen, new Set(["d1"]), new Map());
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]?.requestId, "d2");
  assert.equal(receipts[0]?.from, "Reviewer");
  assert.equal(receipts[0]?.outcome, "Answered elsewhere");
});
