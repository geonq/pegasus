import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { BASELINE, lineCount, ratchetDown, sizeErrors, sourceSizes } from "./check-file-size.mjs";

test("counts lines with and without a final newline", () => {
  assert.equal(lineCount("a\nb\n"), 2);
  assert.equal(lineCount("a\nb"), 2);
  assert.equal(lineCount(""), 0);
});

test("a new file over the limit fails; one at the limit passes", () => {
  assert.equal(sizeErrors({ "a.ts": 10 }, {}, 10).length, 0);
  const [error] = sizeErrors({ "a.ts": 11 }, {}, 10);
  assert.match(error, /a\.ts: 11 lines, over the 10-line limit/);
});

test("a baselined file may not grow, and says to move the added code out", () => {
  assert.equal(sizeErrors({ "big.ts": 50 }, { "big.ts": 50 }, 10).length, 0);
  const [error] = sizeErrors({ "big.ts": 51 }, { "big.ts": 50 }, 10);
  assert.match(error, /ratchet allows 50/);
  assert.match(error, /move the code you added/);
});

test("a shrink must be locked in, and a file back under the limit leaves the baseline", () => {
  assert.match(sizeErrors({ "big.ts": 40 }, { "big.ts": 50 }, 10)[0], /shrank to 40/);
  assert.match(sizeErrors({ "big.ts": 9 }, { "big.ts": 50 }, 10)[0], /down to 9 lines; remove/);
  assert.match(sizeErrors({}, { "gone.ts": 50 }, 10)[0], /is gone; remove/);
});

test("--update only lowers or drops entries, never raises one or adds one", () => {
  const next = ratchetDown(
    { "a.ts": 40, "b.ts": 70, "c.ts": 5, "new.ts": 99 },
    { "a.ts": 50, "b.ts": 60, "c.ts": 30, "d.ts": 30 },
    10,
  );
  assert.deepEqual(next, { "a.ts": 40, "b.ts": 60 });
});

test("the repo passes its own ratchet", () => {
  const root = resolve(import.meta.dirname, "..");
  const baseline = JSON.parse(readFileSync(resolve(root, BASELINE), "utf8"));
  assert.deepEqual(sizeErrors(sourceSizes(root), baseline), []);
});
