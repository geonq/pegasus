// A host of the previous protocol (left running by an install) refuses every v3 call with
// unsupported_protocol. The client must ask it, in its own protocol, to exit and start the new host.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOST_PROTOCOL, HostClient, hostEndpoint } from "../dist/index.js";

const exe = process.platform === "win32" ? "pegasus-host.exe" : "pegasus-host";
const binary = fileURLToPath(new URL(`../../../crates/target/debug/${exe}`, import.meta.url));

function frame(value) {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Speaks protocol 2 like the released host: refuses other versions, accepts an idle shutdown. */
function oldHost(endpoint, { busy }) {
  const seen = [];
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
        const request = JSON.parse(buffer.subarray(4, 4 + buffer.readUInt32BE(0)).toString());
        buffer = buffer.subarray(4 + buffer.readUInt32BE(0));
        seen.push(`${request.v}:${request.method}`);
        if (request.v !== 2) {
          socket.write(
            frame({ v: 2, id: request.id, error: { code: "unsupported_protocol", message: "v2" } }),
          );
        } else if (request.method === "shutdown") {
          socket.write(
            frame({ v: 2, id: request.id, result: { accepted: !busy, activeWork: busy ? 1 : 0 } }),
          );
          if (!busy) {
            socket.end();
            server.close();
          }
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(endpoint, () => resolve({ server, seen })));
}

test(
  "a protocol-2 host is asked to exit in protocol 2 and replaced",
  { skip: !existsSync(binary) && "host not built" },
  async () => {
    assert.equal(HOST_PROTOCOL, 3);
    const profile = mkdtempSync(join(tmpdir(), "pegasus-host-upgrade-"));
    const endpoint = hostEndpoint(profile);
    const old = await oldHost(endpoint, { busy: false });
    const launch = {
      binary,
      args: [
        "--endpoint",
        endpoint,
        "--sessions-root",
        join(profile, "sessions"),
        "--log-dir",
        join(profile, "logs"),
        "--idle-exit-secs",
        "30",
      ],
    };
    const client = await HostClient.attach({
      endpoint,
      launch,
      client: "test",
      appVersion: "0.1.0",
    });
    assert.deepEqual(old.seen, ["3:hello", "2:shutdown"]);
    assert.equal(client.hello.protocol, 3);
    assert.equal((await client.call("state.get", { view: "desktop" })).revision, 0);
    await client.call("shutdown", { reason: "test done", force: true });
    client.close();
  },
);

test("a busy protocol-2 host is kept and the attach fails", async () => {
  const profile = mkdtempSync(join(tmpdir(), "pegasus-host-upgrade-busy-"));
  const endpoint = hostEndpoint(profile);
  const old = await oldHost(endpoint, { busy: true });
  await assert.rejects(
    HostClient.attach({
      endpoint,
      launch: { binary: "unused", args: [] },
      client: "test",
      appVersion: "0.1.0",
    }),
    /protocol 2, client 3; kept for 1 active work item/,
  );
  assert.deepEqual(old.seen, ["3:hello", "2:shutdown"]);
  old.server.close();
});
