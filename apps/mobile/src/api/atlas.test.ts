import assert from "node:assert/strict";
import test from "node:test";
import { fetchAtlas, atlasErrorMessage } from "./atlas.ts";

const pairing = { url: "http://100.1.1.1:7777", token: "t".repeat(40), hostName: "My PC" };

test("the host's message wins; otherwise a plain one by status", () => {
  assert.equal(
    atlasErrorMessage(404, '{"version":1,"error":{"code":"x","message":"Not open."}}', "PC"),
    "Not open.",
  );
  assert.match(atlasErrorMessage(401, "nope", "PC"), /Pair it again/);
  assert.match(atlasErrorMessage(500, "", "PC"), /HTTP 500/);
});

test("fetchAtlas posts the workspace with the bearer token and returns the html", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(
      JSON.stringify({ version: 1, result: { html: "<html>", files: 3, reused: 2 } }),
      { status: 200 },
    );
  }) as typeof fetch;
  const map = await fetchAtlas(pairing, "w1");
  assert.deepEqual(map, { html: "<html>", files: 3, reused: 2 });
  assert.equal(calls[0]!.url, "http://100.1.1.1:7777/v1/phone/atlas");
  assert.equal(
    (calls[0]!.init.headers as Record<string, string>).Authorization,
    `Bearer ${pairing.token}`,
  );
  assert.equal(calls[0]!.init.body, '{"workspaceId":"w1"}');
});

test("a refused request and an unreachable PC become readable errors", async () => {
  globalThis.fetch = (async () =>
    new Response('{"error":{"message":"That project is not open on the PC."}}', {
      status: 404,
    })) as typeof fetch;
  await assert.rejects(fetchAtlas(pairing, "w1"), /not open on the PC/);
  globalThis.fetch = (async () => {
    throw new TypeError("Network request failed");
  }) as typeof fetch;
  await assert.rejects(fetchAtlas(pairing, "w1"), /Cannot reach My PC/);
});
