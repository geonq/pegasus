import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { main, newComments } from "./check-no-new-comments.mjs";

const diffOf = (file, added, start = 1) =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -0,0 +${start},${added.length} @@`,
    ...added.map((line) => `+${line}`),
    "",
  ].join("\n");

const flagged = (file, added, start) => newComments(diffOf(file, added, start)).map((c) => c.line);

test("new line, block, JSDoc and trailing comments are flagged", () => {
  assert.deepEqual(flagged("a.ts", ["// explain", "const a = 1;"]), [1]);
  assert.deepEqual(flagged("a.ts", ["/**", " * Doc", " */", "export const b = 2;"]), [2]);
  assert.deepEqual(flagged("a.ts", ["/** Doc on one line */"]), [1]);
  assert.deepEqual(flagged("a.ts", ["const c = 3; // why not"]), [1]);
  assert.deepEqual(flagged("a.ts", ["  * continued block"], 40), [40]);
  assert.deepEqual(flagged("s.py", ["# note", "x = 1"]), [1]);
  assert.deepEqual(flagged("s.ps1", ["<#", "help", "#>", "$x = 1"]), [2]);
  assert.deepEqual(flagged("lib.rs", ["// plain note", "let x = 1;"]), [1]);
});

test("directives, license headers, SAFETY and shortcut notes pass", () => {
  assert.deepEqual(
    flagged("a.ts", ["// eslint-disable-next-line no-console", "console.log(1);"]),
    [],
  );
  assert.deepEqual(flagged("a.ts", ["/* eslint-disable */"]), []);
  assert.deepEqual(flagged("a.ts", ["// @ts-expect-error wrong upstream type", "f();"]), []);
  assert.deepEqual(flagged("a.ts", ["foo(); // eslint-disable-line"]), []);
  assert.deepEqual(flagged("a.ts", ["// prettier-ignore", "const m = [1,0];"]), []);
  assert.deepEqual(flagged("a.mjs", ["/** @type {import('x').Y} */", "let y;"]), []);
  assert.deepEqual(
    flagged("a.ts", ["// Copyright (c) 2026 Someone", "// SPDX-License-Identifier: MIT", "x();"]),
    [],
  );
  assert.deepEqual(flagged("a.ts", ["// shortcut: linear scan, index when > 10k rows"]), []);
  assert.deepEqual(
    flagged("lib.rs", ["// SAFETY: ptr comes from Box::into_raw", "unsafe { f(p) }"]),
    [],
  );
  assert.deepEqual(flagged("run.sh", ["#!/usr/bin/env bash", "echo hi"]), []);
});

test("a directive does not shield narration on the next line", () => {
  assert.deepEqual(
    flagged("a.ts", [
      "// eslint-disable-next-line no-console",
      "// log the value",
      "console.log(1);",
    ]),
    [2],
  );
  assert.deepEqual(flagged("a.ts", ["/**", " * @type {number}", " */"]), []);
  assert.deepEqual(
    flagged("a.ts", ["/**", " * Adds two numbers.", " * @param a first", " */"]),
    [2, 3],
  );
  assert.deepEqual(
    flagged("a.ts", ["// why: Chromium drops the event", "// when the window is hidden"]),
    [],
  );
});

test("SAFETY is Rust-only and license text deep in a file is a comment", () => {
  assert.deepEqual(flagged("a.ts", ["// SAFETY: trust me"]), [1]);
  assert.deepEqual(flagged("a.ts", ["// Copyright notice moved"], 200), [200]);
});

test("comment markers inside strings and URLs are not comments", () => {
  assert.deepEqual(flagged("a.ts", ['const url = "https://example.com"; const s = "a // b";']), []);
  assert.deepEqual(flagged("a.ts", ["const r = `/* not */`;"]), []);
  assert.deepEqual(flagged("README.md", ["# Heading"]), []);
  assert.deepEqual(flagged("a.json", ['{ "a": "//" }']), []);
});

test("removed lines and unchanged comments do not count", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -3,2 +3,1 @@",
    "-// old comment",
    "-const a = 1;",
    "+const a = 2;",
    "",
  ].join("\n");
  assert.deepEqual(newComments(diff), []);
});

test("the CLI fails on a real git diff that adds a comment and passes once it is removed", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "no-comments-"));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(path.join(repo, "a.ts"), "// legacy comment\nexport const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  writeFileSync(
    path.join(repo, "a.ts"),
    "// legacy comment\n// new narration\nexport const a = 2;\n",
  );
  const errors = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (line) => errors.push(line);
  console.log = () => {};
  try {
    assert.equal(main(["--base", base], { cwd: repo }), 1);
    assert.match(errors.join("\n"), /a\.ts:2: \/\/ new narration/);
    writeFileSync(path.join(repo, "a.ts"), "// legacy comment\nexport const a = 2;\n");
    assert.equal(main(["--base", base], { cwd: repo }), 0);
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
});
