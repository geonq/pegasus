import { expect, test } from "@playwright/test";
import { parseClaudeExtraUsage, parseClaudeResets } from "../../electron/usage/claude-resets";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const grant = (over: Record<string, unknown> = {}) => ({
  id: "grant-1",
  label: "Holiday reset",
  resets_left: 1,
  ends_at: "2027-01-10T00:00:00Z",
  usable_now: true,
  paused: false,
  ...over,
});
const usage = (grants: unknown, over: Record<string, unknown> = {}) => ({
  cedar_ember: { eligible: true, next_grant_id: "grant-1", grants, ...over },
});

test("a usable Claude reset keeps its id, count and expiry", () => {
  expect(parseClaudeResets(usage([grant()]), NOW)).toEqual([
    {
      id: "grant-1",
      label: "Holiday reset",
      left: 1,
      expiresAt: Date.parse("2027-01-10T00:00:00Z"),
      usableNow: true,
    },
  ]);
});

test("only the grant Claude names as next is usable", () => {
  const resets = parseClaudeResets(usage([grant(), grant({ id: "grant-2" })]), NOW);
  expect(resets?.map((reset) => reset.usableNow)).toEqual([true, false]);
});

test("a blocked reset says why", () => {
  const blocked = grant({ usable_now: false, unavailable_reason: "needs_limit" });
  expect(parseClaudeResets(usage([blocked]), NOW)?.[0]).toMatchObject({
    usableNow: false,
    blockedReason: "Usable once a limit is reached",
  });
});

test("used, expired and malformed grants are left out", () => {
  const grants = [
    grant({ resets_left: 0 }),
    grant({ ends_at: "2026-12-01T00:00:00Z" }),
    grant({ id: "../other" }),
    null,
  ];
  expect(parseClaudeResets(usage(grants), NOW)).toEqual([]);
});

test("a missing reset block is unknown, an ineligible account has none", () => {
  expect(parseClaudeResets({}, NOW)).toBeUndefined();
  expect(parseClaudeResets(usage([grant()], { eligible: false }), NOW)).toEqual([]);
});

test("extra usage keeps its amounts and leaves out unknown ones", () => {
  expect(
    parseClaudeExtraUsage({
      extra_usage: { is_enabled: true, used_credits: 250, monthly_limit: null, currency: "EUR" },
    }),
  ).toEqual({ enabled: true, used: 250, currency: "EUR" });
  expect(parseClaudeExtraUsage({})).toBeUndefined();
});
