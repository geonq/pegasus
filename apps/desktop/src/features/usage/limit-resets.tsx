import { useState } from "react";
import type {
  AccountLimits,
  ExtraUsage,
  LimitReset,
  LimitResetResult,
} from "../../../contracts/usage";

const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

export function extraUsageLabel(extra: ExtraUsage): string {
  if (!extra.enabled) return "Off";
  const { currency, monthlyLimit, used } = extra;
  if (used === undefined || !currency) return "On";
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency });
  const minorUnits = 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2);
  const spent = `${format.format(used / minorUnits)} used`;
  return monthlyLimit === undefined
    ? spent
    : `${spent} of ${format.format(monthlyLimit / minorUnits)}`;
}

export function LimitResets({
  account,
  onRedeemed,
}: {
  readonly account: AccountLimits;
  readonly onRedeemed: () => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<LimitResetResult | null>(null);
  const { extraUsage, resets } = account;
  // why: the Mac app is a client of the PC, which holds the sign-ins.
  const onThisComputer = window.piApp?.backend !== "windows";

  const redeem = async (reset: LimitReset): Promise<void> => {
    setBusy(true);
    setResult(null);
    try {
      const next = await window.piApp?.redeemLimitReset?.(account.id, reset.id);
      setResult(next ?? { outcome: "refused", message: "Resets are not available here." });
    } catch (error) {
      setResult({
        outcome: "unconfirmed",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
      setConfirming(null);
      onRedeemed();
    }
  };

  return (
    <>
      {resets?.length === 0 ? (
        <div className="usage-limits__reset">
          <span className="usage-limits__label">Resets</span>
          <span className="usage-limits__reset-detail">None saved</span>
        </div>
      ) : null}
      {resets?.map((reset) => (
        <div className="usage-limits__reset" key={reset.id}>
          <span className="usage-limits__label">
            {reset.label}
            {reset.left > 1 ? ` × ${reset.left}` : ""}
          </span>
          <span className="usage-limits__reset-detail">
            {confirming === reset.id
              ? "Use it now? This cannot be undone."
              : [
                  reset.blockedReason,
                  reset.expiresAt ? `Expires ${day.format(reset.expiresAt)}` : undefined,
                  onThisComputer ? undefined : "Use it on the PC",
                ]
                  .filter(Boolean)
                  .join(" · ")}
          </span>
          {onThisComputer ? (
            confirming === reset.id ? (
              <span className="usage-limits__reset-actions">
                <button
                  autoFocus
                  className="button button--ghost"
                  disabled={busy}
                  onClick={() => setConfirming(null)}
                  type="button"
                >
                  Cancel
                </button>
                <button
                  className="button button--primary"
                  disabled={busy}
                  onClick={() => {
                    redeem(reset).catch(console.error);
                  }}
                  type="button"
                >
                  {busy ? "Resetting…" : "Reset limits"}
                </button>
              </span>
            ) : (
              <button
                aria-label={`Use ${reset.label} for ${account.name}`}
                className="button"
                disabled={!reset.usableNow || busy}
                onClick={() => {
                  setResult(null);
                  setConfirming(reset.id);
                }}
                type="button"
              >
                Use reset
              </button>
            )
          ) : null}
        </div>
      ))}
      {result ? (
        <p
          className="usage-limits__reset-result"
          data-outcome={result.outcome}
          role={result.outcome === "reset" ? "status" : "alert"}
        >
          {result.message}
        </p>
      ) : null}
      {extraUsage ? (
        <div className="usage-limits__reset">
          <span className="usage-limits__label">Extra usage</span>
          <span className="usage-limits__reset-detail">{extraUsageLabel(extraUsage)}</span>
        </div>
      ) : null}
    </>
  );
}
