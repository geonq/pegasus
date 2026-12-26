import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { redeemLimitReset } from "../../electron/usage/account-limits";
import { parseCodexResetOutcome } from "../../electron/usage/codex-limits";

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
