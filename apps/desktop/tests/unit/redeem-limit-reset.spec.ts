import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { redeemLimitReset } from "../../electron/usage/account-limits";
import { parseCodexResetOutcome } from "../../electron/usage/codex-limits";
import { openResetRequest, settleResetRequest } from "../../electron/usage/reset-requests";

const realFetch = globalThis.fetch;
let claudeDir = "";

test.beforeEach(async () => {
  claudeDir = await mkdtemp(join(tmpdir(), "pi-redeem-"));
  const slot = join(claudeDir, "account-1");
  await mkdir(slot);
  await writeFile(
    join(slot, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken: "test-token", expiresAt: Date.now() + 3_600_000 },
    }),
  );
  await writeFile(
    join(slot, ".claude.json"),
    JSON.stringify({ oauthAccount: { organizationUuid: "org-1" } }),
  );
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
    { accountId: "claude-code-account-1", owner: "org-1", resetId: "grant-g", requestId: ids[0] },
  ]);
  expect(await savedRequests()).toEqual([]);
});

test("a request id saved by an earlier run of the app is repeated", async () => {
  const requests = [
    {
      accountId: "claude-code-account-1",
      owner: "org-1",
      resetId: "grant-h",
      requestId: "earlier-run",
    },
    {
      accountId: "claude-code-account-2",
      owner: "org-2",
      resetId: "grant-h",
      requestId: "other-account",
    },
  ];
  await writeFile(requestsFile(), JSON.stringify({ version: 1, requests }));
  const calls = stubFetch(() => Response.json({ result: "reset" }));
  await redeemLimitReset(claudeDir, "claude-code-account-1", "grant-h");
  expect(calls[0]?.body.request_id).toBe("earlier-run");
  expect(await savedRequests()).toEqual([requests[1]]);
});

test("another account in the same slot neither uses nor clears the open request id", async () => {
  const profile = join(claudeDir, "account-1", ".claude.json");
  const signIn = (organizationUuid: string) =>
    writeFile(profile, JSON.stringify({ oauthAccount: { organizationUuid } }));
  let status = 500;
  const calls = stubFetch(() => Response.json({ result: "reset" }, { status }));
  const redeem = () => redeemLimitReset(claudeDir, "claude-code-account-1", "grant-j");
  await redeem();
  status = 200;
  await signIn("org-2");
  await redeem();
  await signIn("org-1");
  await redeem();
  const ids = calls.map((call) => call.body.request_id);
  expect(ids[1]).not.toBe(ids[0]);
  expect(ids[2]).toBe(ids[0]);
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
  const open = (resetId: string, owner = "chatgpt-1") =>
    openResetRequest(claudeDir, { accountId: "openai", owner, resetId });
  const first = await open("next");
  expect((await open("next", "chatgpt-2")).repeated).toBe(false);
  expect((await open("next", "")).request).toEqual(first.request);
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
