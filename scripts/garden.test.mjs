import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, clusterCommits, guardedShas } from "./garden.mjs";

test("classifies fix subjects into clusters", () => {
  assert.equal(classify("Fix Windows state replacement and Git review"), "windows-platform");
  assert.equal(
    classify("Fix remote chat streaming: forward host transcript deltas"),
    "remote-mac-client",
  );
  assert.equal(classify("Stop Pegasus hanging: linear host frame reassembly"), "main-thread-hang");
  assert.equal(classify("Phone fix: scope Stop state to each chat run"), "phone-ui");
});

test("counts guarded commits and skips non-fix commits", () => {
  const clusters = clusterCommits(
    [
      { sha: "923644b05bf5", subject: "Stop Pegasus hanging" },
      { sha: "aaaaaaaa1111", subject: "Fix a freeze while typing" },
      { sha: "bbbbbbbb2222", subject: "Add a usage view" },
    ],
    new Set(["923644b0"]),
  );
  assert.deepEqual(
    clusters.map(({ name, commits, guardedBy }) => [name, commits.length, guardedBy]),
    [["main-thread-hang", 2, 1]],
  );
});

test("reads the fix commits the guards cite", () => {
  const shas = guardedShas(process.cwd());
  for (const sha of ["ef07f18d", "2fe8221c", "bb96ce65", "923644b0", "92b138e6"])
    assert.ok(shas.has(sha), sha);
});
