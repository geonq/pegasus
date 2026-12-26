import type { ExtraUsage, LimitReset, LimitResetResult } from "../../contracts/usage";

const GRANT_ID = /^[a-z0-9_-]{1,40}$/;
const BLOCKED: Readonly<Record<string, string>> = {
  cooldown: "Available again after a cooldown",
  needs_limit: "Usable once a limit is reached",
  cannot_clear: "Cannot clear the current limit",
  blocked_five_hour: "Blocked by the 5-hour limit",
  blocked_seven_day: "Blocked by the weekly limit",
  blocked_opus: "Blocked by the Opus limit",
  blocked_sonnet: "Blocked by the Sonnet limit",
};

const REFUSED: Readonly<Record<string, string>> = {
  not_limited: "No limit is reached, so the reset was kept.",
  cooldown: "This account has to wait before its next reset.",
  ineligible: "This account cannot use the reset.",
};

type JsonObject = Record<string, unknown>;

// why: repeating an unconfirmed attempt with the same `requestId` cannot spend a second reset.
export async function redeemClaudeReset(input: {
  readonly accessToken: string;
  readonly organizationUuid: string;
  readonly grantId: string;
  readonly requestId: string;
}): Promise<LimitResetResult> {
  if (!GRANT_ID.test(input.grantId)) throw new TypeError("Invalid reset id.");
  let response: Response;
  let body: JsonObject | undefined;
  try {
    response = await fetch(
      `https://api.anthropic.com/api/organizations/${encodeURIComponent(input.organizationUuid)}/reset_rate_limits`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
          "anthropic-beta": "oauth-2025-04-20",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          program: "cedar_ember",
          grant_id: input.grantId,
          request_id: input.requestId,
        }),
        signal: AbortSignal.timeout(25_000),
      },
    );
    body = asObject(await response.json().catch(() => undefined));
  } catch {
    return UNCONFIRMED;
  }
  if (response.status === 401 || response.status === 403)
    return { outcome: "refused", message: "Claude did not accept this account's sign-in." };
  if (response.status === 429)
    return { outcome: "refused", message: "Claude is busy. Try again in a few minutes." };
  if (!response.ok) return UNCONFIRMED;
  if (body?.result === "reset") return { outcome: "reset", message: "Limits reset." };
  if (body?.result === "already_used")
    return { outcome: "used", message: "This reset was already used." };
  const refused = typeof body?.result === "string" ? REFUSED[body.result] : undefined;
  return refused ? { outcome: "refused", message: refused } : UNCONFIRMED;
}

const UNCONFIRMED: LimitResetResult = {
  outcome: "unconfirmed",
  message: "Claude did not confirm the reset. Refresh to see whether it was used.",
};

export function parseClaudeResets(
  usage: unknown,
  now = Date.now(),
): readonly LimitReset[] | undefined {
  const status = asObject(asObject(usage)?.cedar_ember);
  if (!status || typeof status.eligible !== "boolean") return undefined;
  if (!status.eligible || !Array.isArray(status.grants)) return [];
  return status.grants.flatMap((entry: unknown): LimitReset[] => {
    const grant = asObject(entry);
    const id = grant?.id;
    const left = grant?.resets_left;
    if (!grant || typeof id !== "string" || !GRANT_ID.test(id)) return [];
    if (typeof left !== "number" || !Number.isInteger(left) || left < 1) return [];
    const ends = typeof grant.ends_at === "string" ? Date.parse(grant.ends_at) : Number.NaN;
    if (ends <= now) return [];
    // why: Claude only accepts the grant it names as next.
    const usableNow =
      grant.usable_now === true && grant.paused !== true && status.next_grant_id === id;
    const reason = grant.unavailable_reason;
    return [
      {
        id,
        label: typeof grant.label === "string" && grant.label.trim() ? grant.label : "Limit reset",
        left,
        ...(Number.isNaN(ends) ? {} : { expiresAt: ends }),
        usableNow,
        ...(usableNow
          ? {}
          : {
              blockedReason:
                (typeof reason === "string" ? BLOCKED[reason] : undefined) ??
                "Not usable right now",
            }),
      },
    ];
  });
}

export function parseClaudeExtraUsage(usage: unknown): ExtraUsage | undefined {
  const extra = asObject(asObject(usage)?.extra_usage);
  if (!extra || typeof extra.is_enabled !== "boolean") return undefined;
  return {
    enabled: extra.is_enabled,
    ...(typeof extra.used_credits === "number" ? { used: extra.used_credits } : {}),
    ...(typeof extra.monthly_limit === "number" ? { monthlyLimit: extra.monthly_limit } : {}),
    ...(typeof extra.currency === "string" ? { currency: extra.currency } : {}),
  };
}

function asObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}
