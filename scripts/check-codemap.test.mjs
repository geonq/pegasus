import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkCodemap, selfTest } from "./check-codemap.mjs";

test("check-codemap flags missing paths and unmapped top-level dirs", () => selfTest());

test("CODEMAP.md lists only existing paths and every top-level dir", () => {
  assert.deepEqual(checkCodemap(fileURLToPath(new URL("../", import.meta.url))), []);
});
