// node --test --experimental-strip-types src/features/settings/update-status.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runningVersion, updateStatusLabel, type UpdateStatusInput } from "./update-status.ts";

test("the running version names its date, native build and origin", () => {
  const createdAt = new Date("2026-12-24T01:25:51Z");
  const update = runningVersion({ createdAt, embedded: false, runtimeVersion: "native-3" });
  assert.match(update.detail, /24/);
  assert.equal(update.description, "Build native-3, updated from your PC");
  assert.equal(
    runningVersion({ createdAt, embedded: true, runtimeVersion: "native-2" }).description,
    "Build native-2, as installed",
  );
  assert.equal(
    runningVersion({ createdAt: null, embedded: true, runtimeVersion: null }).detail,
    "Unknown",
  );
});

const base: UpdateStatusInput = {
  enabled: true,
  pending: false,
  downloaded: false,
  checking: false,
  downloading: false,
  downloadError: false,
  downloadErrorAtCheck: null,
  lastCheckAt: null,
  checkError: false,
  available: false,
  checked: true,
};

test("a successful later check supersedes an earlier download error", () => {
  const failedDownload = {
    ...base,
    downloadError: true,
    downloadErrorAtCheck: 1_000,
  };
  assert.equal(updateStatusLabel({ ...failedDownload, lastCheckAt: 2_000 }), "Up to date");
  assert.equal(
    updateStatusLabel({ ...failedDownload, lastCheckAt: 2_000, available: true }),
    "Update available",
  );
  assert.equal(
    updateStatusLabel({ ...failedDownload, lastCheckAt: 2_000, checkError: true }),
    "Could not download",
  );
});

test("update status keeps download failures distinct from an up-to-date check", () => {
  assert.equal(
    updateStatusLabel({ ...base, available: true, downloadError: true }),
    "Could not download",
  );
  assert.equal(updateStatusLabel({ ...base, available: true }), "Update available");
  assert.equal(updateStatusLabel({ ...base, downloaded: true }), "Ready");
  assert.equal(updateStatusLabel({ ...base, pending: true }), "Ready");
  assert.equal(updateStatusLabel({ ...base, checkError: true }), "Could not check");
  assert.equal(updateStatusLabel({ ...base, checked: false }), "Not checked yet");
  assert.equal(updateStatusLabel({ ...base, enabled: false }), "Off in this build");
});
