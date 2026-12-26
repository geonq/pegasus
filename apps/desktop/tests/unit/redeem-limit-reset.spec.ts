import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { redeemLimitReset } from "../../electron/usage/account-limits";
import { parseCodexResetOutcome, redeemCodexReset } from "../../electron/usage/codex-limits";
import { openResetRequest, settleResetRequest } from "../../electron/usage/reset-requests";

const realFetch = globalThis.fetch;
let claudeDir = "";

async function signInClaude(slotNumber: number, organizationUuid: string, accountUuid: string) {
  const slot = join(claudeDir, `account-${slotNumber}`);
  await mkdir(slot, { recursive: true });
  await writeFile(
    join(slot, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken: "test-token", expiresAt: Date.now() + 3_600_000 },
    }),
  );
  await writeFile(
    join(slot, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid, organizationUuid } }),
  );
}

test.beforeEach(async () => {
  claudeDir = await mkdtemp(join(tmpdir(), "pi-redeem-"));
  await signInClaude(1, "org-1", "person-1");
});

test.afterEach(async () => {
  globalThis.fetch = realFetch;
  await rm(claudeDir, { recursive: true, force: true });
});

function stubFetch(reply: () => Response) {
  const calls: { url: string; body: Record<string, string> }[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push({
      url: String(url),
      body: JSON.parse(String(init?.body)) as Record<string, string>,
    });
    return reply();
  };
  return calls;
}

test("two clicks at once send one request for the chosen reset", async () => {
  const calls = stubFetch(() => Response.json({ result: "reset" }));
  const redeem = () => redeemLimitReset(claudeDir, "claude-code-account-1", "grant-a");
  const results = await Promise.all([redeem(), redeem()]);
  expect(results.map((result) => result.outcome)).toEqual(["reset", "reset"]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe("https://api.anthropic.com/api/organizations/org-1/reset_rate_limits");
  expect(calls[0]?.body).toMatchObject({ program: "cedar_ember", grant_id: "grant-a" });
});

test("a retry after an unconfirmed reset repeats the same request id", async () => {
  let status = 500;
  const calls = stubFetch(() => Response.json({ result: "reset" }, { status }));
  const redeem = () => redeemLimitReset(claudeDir, "claude-code-account-1", "grant-b");
  expect((await redeem()).outcome).toBe("unconfirmed");
  status = 200;
  expect((await redeem()).outcome).toBe("reset");
  expect(calls[1]?.body.request_id).toBe(calls[0]?.body.request_id);
});

test("a refused retry keeps the unconfirmed request id for the next one", async () => {
  let reply = () => Response.json({}, { status: 500 });
  const calls = stubFetch(() => reply());
  const redeem = () => redeemLimitReset(claudeDir, "claude-code-account-1", "grant-e");
  expect((await redeem()).outcome).toBe("unconfirmed");
  reply = () => Response.json({}, { status: 429 });
  expect((await redeem()).outcome).toBe("refused");
  reply = () => Response.json({ result: "not_limited" });
  expect((await redeem()).outcome).toBe("refused");

  const file = join(claudeDir, "account-1", ".credentials.json");
  const signedIn = await readFile(file, "utf8");
  await writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: "old", expiresAt: 1 } }));
  expect((await redeem()).outcome).toBe("refused");
  await writeFile(file, signedIn);

  reply = () => Response.json({ result: "reset" });
  expect((await redeem()).outcome).toBe("reset");
  expect(calls).toHaveLength(4);
  expect(new Set(calls.map((call) => call.body.request_id)).size).toBe(1);

  await redeem();
  expect(calls[4]?.body.request_id).not.toBe(calls[0]?.body.request_id);
});

test("a reset reported as already used settles its request id", async () => {
  let reply = () => Response.json({}, { status: 500 });
  const calls = stubFetch(() => reply());
  const redeem = () => redeemLimitReset(claudeDir, "claude-code-account-1", "grant-f");
  await redeem();
  reply = () => Response.json({ result: "already_used" });
  expect((await redeem()).outcome).toBe("used");
  await redeem();
  expect(calls[1]?.body.request_id).toBe(calls[0]?.body.request_id);
  expect(calls[2]?.body.request_id).not.toBe(calls[0]?.body.request_id);
  expect(parseCodexResetOutcome({ outcome: "alreadyRedeemed" }).outcome).toBe("used");
});

const requestsFile = () => join(claudeDir, "limit-reset-requests.json");
const savedRequests = async () =>
  (JSON.parse(await readFile(requestsFile(), "utf8")) as { requests: unknown[] }).requests;

test("the request id is on disk before the request goes out, and gone once settled", async () => {
  let during: unknown[] = [];
  const ids: string[] = [];
  globalThis.fetch = async (_url, init) => {
    during = await savedRequests();
    ids.push((JSON.parse(String(init?.body)) as { request_id: string }).request_id);
    return Response.json({ result: "reset" });
  };
  await redeemLimitReset(claudeDir, "claude-code-account-1", "grant-g");
  expect(during).toEqual([
    { owner: "claude:org-1:person-1", resetId: "grant-g", requestId: ids[0] },
  ]);
  expect(await savedRequests()).toEqual([]);
});

test("a request id saved by an earlier run of the app is repeated", async () => {
  const requests = [
    { owner: "claude:org-1:person-1", resetId: "grant-h", requestId: "earlier-run" },
    { owner: "claude:org-2:person-2", resetId: "grant-h", requestId: "other-account" },
  ];
  await writeFile(requestsFile(), JSON.stringify({ version: 1, requests }));
  const calls = stubFetch(() => Response.json({ result: "reset" }));
  await redeemLimitReset(claudeDir, "claude-code-account-1", "grant-h");
  expect(calls[0]?.body.request_id).toBe("earlier-run");
  expect(await savedRequests()).toEqual([requests[1]]);
});

for (const [who, organization, person] of [
  ["another account", "org-2", "person-2"],
  ["another person of the same organization", "org-1", "person-2"],
] as const)
  test(`${who} in the same slot neither uses nor clears the open request id`, async () => {
    let status = 500;
    const calls = stubFetch(() => Response.json({ result: "reset" }, { status }));
    const redeem = () => redeemLimitReset(claudeDir, "claude-code-account-1", "grant-j");
    await redeem();
    status = 200;
    await signInClaude(1, organization, person);
    await redeem();
    await signInClaude(1, "org-1", "person-1");
    await redeem();
    const ids = calls.map((call) => call.body.request_id);
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
  });

test("the same Claude account in another slot repeats the open request id", async () => {
  const calls = stubFetch(() => Response.json({}, { status: 500 }));
  await redeemLimitReset(claudeDir, "claude-code-account-1", "grant-n");
  await signInClaude(2, "org-1", "person-1");
  await redeemLimitReset(claudeDir, "claude-code-account-2", "grant-n");
  expect(calls).toHaveLength(2);
  expect(calls[1]?.body.request_id).toBe(calls[0]?.body.request_id);
});

test("a Claude sign-in without an account id sends nothing", async () => {
  await writeFile(
    join(claudeDir, "account-1", ".claude.json"),
    JSON.stringify({ oauthAccount: { organizationUuid: "org-1" } }),
  );
  const calls = stubFetch(() => Response.json({ result: "reset" }));
  const result = await redeemLimitReset(claudeDir, "claude-code-account-1", "grant-o");
  expect(result.outcome).toBe("refused");
  expect(calls).toHaveLength(0);
});

// why: Node stands in for codex.exe, because Pegasus starts "<binary> app-server" in Codex's home folder.
const FAKE_CODEX = `
const { appendFileSync, readFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const state = JSON.parse(readFileSync("state.json", "utf8"));
  if (method === "account/rateLimitResetCredit/consume") appendFileSync("sent.log", params.idempotencyKey + "\\n");
  const result = {
    initialize: {},
    "account/rateLimits/read": { accountId: state.accountId },
    "account/read": { userId: state.userId },
    "account/rateLimitResetCredit/consume": { outcome: state.outcome },
  }[method];
  process.stdout.write(JSON.stringify({ id, result }) + "\\n");
});`;

test("Codex resets follow the account Codex reports, without auth.json", async () => {
  const home = join(claudeDir, "codex");
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const system = { win32: "pc-windows-msvc", darwin: "apple-darwin" }[process.platform as string];
  const target = `${arch}-${system ?? "unknown-linux-gnu"}`;
  const bin = join(home, "packages", "app-server-daemon", "releases", `1.0.0-${target}`, "bin");
  await mkdir(bin, { recursive: true });
  const binary = join(bin, process.platform === "win32" ? "codex.exe" : "codex");
  await link(process.execPath, binary).catch(() => copyFile(process.execPath, binary));
  await writeFile(join(home, "app-server.js"), FAKE_CODEX);
  const signIn = (accountId: string | null, userId: string | null, outcome: string) =>
    writeFile(join(home, "state.json"), JSON.stringify({ accountId, userId, outcome }));
  const redeem = () => redeemLimitReset(claudeDir, "openai", "next");
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    await signIn("workspace", "ann", "unclear");
    expect((await redeem()).outcome).toBe("unconfirmed");
    await signIn("workspace", "ben", "reset");
    expect((await redeem()).outcome).toBe("reset");
    await signIn(null, "ann", "reset");
    expect((await redeem()).outcome).toBe("refused");
    await signIn("workspace", null, "reset");
    expect((await redeem()).outcome).toBe("refused");
    expect((await redeemCodexReset("workspace:ann", "next", "never-sent")).outcome).toBe("refused");
    await signIn("workspace", "ann", "reset");
    expect((await redeem()).outcome).toBe("reset");
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  }
  const sent = (await readFile(join(home, "sent.log"), "utf8")).trim().split("\n");
  expect(sent).toHaveLength(3);
  expect(sent[1]).not.toBe(sent[0]);
  expect(sent[2]).toBe(sent[0]);
});

test("a damaged requests file sends nothing even when an older backup exists", async () => {
  const calls = stubFetch(() => Response.json({}, { status: 500 }));
  const redeem = (resetId: string) => redeemLimitReset(claudeDir, "claude-code-account-1", resetId);
  await redeem("grant-k");
  await redeem("grant-l");
  await readFile(`${requestsFile()}.bak`);
  await writeFile(requestsFile(), "not json");
  expect((await redeem("grant-l")).outcome).toBe("refused");
  expect(calls).toHaveLength(2);
});

test("a settled request id is not reused when removing it failed", async () => {
  let saved = "";
  const ids: string[] = [];
  globalThis.fetch = async (_url, init) => {
    ids.push((JSON.parse(String(init?.body)) as { request_id: string }).request_id);
    if (ids.length === 1) {
      saved = await readFile(requestsFile(), "utf8");
      await writeFile(requestsFile(), "not json");
    }
    return Response.json({ result: "reset" });
  };
  const redeem = () => redeemLimitReset(claudeDir, "claude-code-account-1", "grant-m");
  await redeem();
  await writeFile(requestsFile(), saved);
  expect((await redeem()).outcome).toBe("reset");
  expect(ids[1]).not.toBe(ids[0]);
  expect(await savedRequests()).toEqual([]);
});

test("nothing is sent when the request id cannot be saved", async () => {
  await writeFile(requestsFile(), "not json");
  const calls = stubFetch(() => Response.json({ result: "reset" }));
  const result = await redeemLimitReset(claudeDir, "claude-code-account-1", "grant-i");
  expect(result.outcome).toBe("refused");
  expect(calls).toHaveLength(0);
});

test("Codex repeats the open request when it switches between a count and a list", async () => {
  const open = (resetId: string, owner = "openai:chatgpt-1") =>
    openResetRequest(claudeDir, { owner, resetId });
  const first = await open("next");
  expect((await open("next", "openai:chatgpt-2")).repeated).toBe(false);
  const listed = await open("credit-a");
  expect(listed).toEqual({ request: first.request, repeated: true });
  await settleResetRequest(claudeDir, first.request);

  const named = await open("credit-a");
  expect(named.repeated).toBe(false);
  expect((await open("credit-b")).repeated).toBe(false);
  expect((await open("next")).request).toEqual(named.request);
});

test("a refusal says the reset was kept", async () => {
  stubFetch(() => Response.json({ result: "not_limited" }));
  expect(await redeemLimitReset(claudeDir, "claude-code-account-1", "grant-c")).toEqual({
    outcome: "refused",
    message: "No limit is reached, so the reset was kept.",
  });
});

test("an unknown account or malformed reset id sends nothing", async () => {
  const calls = stubFetch(() => Response.json({ result: "reset" }));
  await expect(redeemLimitReset(claudeDir, "antigravity", "grant-d")).rejects.toThrow();
  await expect(redeemLimitReset(claudeDir, "claude-code-account-1", "../x")).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

test("only Codex's own reset outcome counts as a reset", () => {
  expect(parseCodexResetOutcome({ outcome: "reset" }).outcome).toBe("reset");
  expect(parseCodexResetOutcome({ outcome: "noCredit" }).outcome).toBe("refused");
  expect(parseCodexResetOutcome({}).outcome).toBe("unconfirmed");
});
