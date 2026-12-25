import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { hostEndpoint } from "@pi-gui/host-protocol";
import { stopSharedHost } from "@pi-gui/host-protocol/shared";
import type { RemoteDesktopBroker } from "../../electron/remote/remote-desktop-broker";
import { startRemoteDesktopHttpHost } from "../../electron/remote/remote-desktop-http-host";
import { useIsolatedHost } from "../helpers/isolated-host";

useIsolatedHost();

async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback port was allocated.");
  const { port } = address;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

test("a busy old-protocol host does not stop startup, and phone access starts once it is gone", async () => {
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const savedVersion = process.env.PEGASUS_APP_VERSION;
  await stopSharedHost();
  process.env.PEGASUS_APP_VERSION = "0.1.0";
  const agentDir = await mkdtemp(join(tmpdir(), "pi-gui-unit-busy-host-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const sockets = new Set<Socket>();
  const oldHost = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      const { v, id } = JSON.parse(chunk.subarray(4).toString()) as { v: number; id: number };
      const reply =
        v === 2
          ? { result: { accepted: false, activeWork: 1 } }
          : { error: { code: "unsupported_protocol", message: "v2" } };
      const body = Buffer.from(JSON.stringify({ v: 2, id, ...reply }));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length, 0);
      socket.write(Buffer.concat([header, body]));
    });
  });
  await new Promise<void>((resolve) => oldHost.listen(hostEndpoint(agentDir), resolve));
  const closeOldHost = () => {
    oldHost.close();
    for (const socket of sockets) socket.destroy();
  };
  const port = await freeLoopbackPort();
  const token = randomBytes(32).toString("base64url");
  const broker = {
    subscribe: () => () => undefined,
    invoke: async () => ({ revision: 1 }),
  } as unknown as RemoteDesktopBroker;
  let host: Awaited<ReturnType<typeof startRemoteDesktopHttpHost>> | undefined;
  const getState = () =>
    fetch(`http://127.0.0.1:${port}/v1/invoke`, {
      method: "POST",
      headers: {
        Origin: "file://",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: '{"method":"getState","args":[]}',
    }).then(
      (reply) => reply.status,
      () => 0,
    );
  try {
    host = await startRemoteDesktopHttpHost({
      port,
      allowedOrigins: ["file://"],
      clients: [{ id: "mac-client", token, workspaceIds: ["workspace"] }],
      brokers: new Map([["mac-client", broker]]),
    });
    expect(await getState()).toBe(0);
    closeOldHost();
    await expect.poll(getState, { timeout: 20_000 }).toBe(200);
  } finally {
    closeOldHost();
    await host?.close();
    await stopSharedHost();
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    if (savedVersion === undefined) delete process.env.PEGASUS_APP_VERSION;
    else process.env.PEGASUS_APP_VERSION = savedVersion;
    await rm(agentDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
