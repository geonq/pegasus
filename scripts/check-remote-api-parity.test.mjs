import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkRemoteApiParity,
  localApiMethods,
  remoteParityErrors,
} from "./check-remote-api-parity.mjs";

const local = `const localPiDesktopApi = {
  getState: () => ipcRenderer.invoke("x"),
  onSelectedTranscriptChanged: (listener) => () => undefined,
  onSessionTranscriptDelta: (listener) => () => undefined,
} satisfies PiDesktopApi;`;

test("reads the local API keys through satisfies", () =>
  assert.deepEqual(localApiMethods(local), [
    "getState",
    "onSelectedTranscriptChanged",
    "onSessionTranscriptDelta",
  ]));

test("92b138e6: a local event the remote client never names fails with the fix", () => {
  // Shape of the remote client before 92b138e6: it handled the snapshot event only.
  const before = `const REMOTE_METHODS = new Set(["getState"]);
    if (property === "onSelectedTranscriptChanged") {}`;
  const errors = remoteParityErrors(local, before, new Set());
  assert.equal(errors.length, 1);
  assert.match(errors[0], /onSessionTranscriptDelta/);
  assert.match(errors[0], /listener that never fires/);
  assert.match(errors[0], /REMOTE_METHODS, PASS_THROUGH_METHODS or LOCAL_METHODS/);
  const after = `${before}\nif (property === "onSessionTranscriptDelta") {}`;
  assert.deepEqual(remoteParityErrors(local, after, new Set()), []);
});

test("a stale REMOTE_UNAVAILABLE entry fails", () =>
  assert.match(
    remoteParityErrors(
      local,
      `"getState" "onSelectedTranscriptChanged" "onSessionTranscriptDelta"`,
      new Set(["getState"]),
    )[0],
    /remove it from REMOTE_UNAVAILABLE/,
  ));

test("the remote client covers the local API", () =>
  assert.deepEqual(checkRemoteApiParity(process.cwd()), []));
