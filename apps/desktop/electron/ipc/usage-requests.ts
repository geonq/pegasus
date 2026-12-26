import { desktopIpc } from "../../contracts/ipc";
import type { UsageOwner } from "../usage/usage-owner";
import type { mainFrameArgsHandler } from "./main-frame-ipc";
import { expectNonEmptyString } from "./request-validation";

export function registerUsageRequests(
  handle: ReturnType<typeof mainFrameArgsHandler>,
  owner: UsageOwner,
): void {
  handle(desktopIpc.getUsageReport, () => owner.getUsageReport());
  handle(desktopIpc.getAccountStates, () => owner.getAccountStates());
  handle(desktopIpc.getAccountLimits, (_request, rawOptions) =>
    owner.getAccountLimits((rawOptions as { cachedOnly?: unknown } | null)?.cachedOnly === true),
  );
  handle(desktopIpc.redeemLimitReset, (_request, rawAccountId, rawResetId) =>
    owner.redeemLimitReset(
      expectNonEmptyString(rawAccountId, "accountId"),
      expectNonEmptyString(rawResetId, "resetId"),
    ),
  );
  handle(desktopIpc.getClaudeSlots, () => owner.getClaudeSlots());
  handle(desktopIpc.getSignIns, () => owner.getSignIns());
}
