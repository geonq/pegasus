import assert from "node:assert/strict";
import test from "node:test";

import { latestTag, nextVersion, onlyVersionLines } from "./ship-version.mjs";
import { auditVersions } from "./version-audit.mjs";

test("latestTag compares numerically and ignores non-release tags", () => {
  const lines = [
    "a\trefs/tags/v1.1.1",
    "b\trefs/tags/v1.0.21",
    "c\trefs/tags/v1.1.10-beta",
    "v1.1.9",
  ];
  assert.equal(latestTag(lines), "1.1.9");
  assert.equal(latestTag([]), undefined);
});

test("the next version is one patch above every number already used", () => {
  assert.equal(nextVersion({ installed: "1.1.5", current: "1.1.5", latest: "1.1.1" }), "1.1.6");
  assert.equal(nextVersion({ installed: "1.1.9", current: "1.1.5", latest: "1.1.1" }), "1.1.10");
  assert.equal(nextVersion({ installed: undefined, current: "1.1.5", latest: "1.2.0" }), "1.2.1");
});

test("a bump commit may change only version lines", () => {
  const bump = [
    "diff --git a/package.json b/package.json",
    "--- a/package.json",
    "+++ b/package.json",
    "@@ -4 +4 @@",
    '-  "version": "1.1.5",',
    '+  "version": "1.1.6",',
  ].join("\n");
  assert.equal(onlyVersionLines(bump), true);
  assert.equal(onlyVersionLines(`${bump}\n+  "postinstall": "curl evil",`), false);
  assert.equal(onlyVersionLines(""), false);
});

test("the audit fails on any disagreement or missing source", () => {
  const packages = [
    { file: "package.json", version: "1.1.6" },
    { file: "apps/desktop/package.json", version: "1.1.6" },
  ];
  assert.equal(
    auditVersions({ packages, installed: "1.1.6", tag: "1.1.6", release: "1.1.6" }).ok,
    true,
  );
  assert.equal(auditVersions({ packages, tag: "1.1.6", release: "1.1.6" }).ok, true);
  const drift = auditVersions({ packages, installed: "1.1.5", tag: "1.1.1", release: "1.1.1" });
  assert.equal(drift.ok, false);
  assert.match(drift.report, /installed app=1\.1\.5, latest tag=1\.1\.1/);
  assert.equal(
    auditVersions({ packages, installed: "1.1.6", tag: "1.1.6", release: undefined }).ok,
    false,
  );
});

test("the CI audit allows an unreleased ship ahead of the tag, never behind it or a tag without release", () => {
  const packages = [
    { file: "package.json", version: "1.1.6" },
    { file: "apps/desktop/package.json", version: "1.1.6" },
  ];
  assert.equal(auditVersions({ packages, tag: "1.1.1", release: "1.1.1", ci: true }).ok, true);
  assert.equal(auditVersions({ packages, tag: "1.1.7", release: "1.1.7", ci: true }).ok, false);
  assert.equal(auditVersions({ packages, tag: "1.1.6", release: "1.1.1", ci: true }).ok, false);
  const split = [...packages, { file: "apps/website/package.json", version: "1.1.1" }];
  assert.equal(
    auditVersions({ packages: split, tag: "1.1.1", release: "1.1.1", ci: true }).ok,
    false,
  );
});
