import type {
  AccountLimits,
  AccountStatus,
  ClaudeSlot,
  LimitResetResult,
  SignInStatus,
  UsageReport,
} from "../../contracts/usage";
import { readAccountLimits, redeemLimitReset } from "./account-limits";
import { readAccountStates } from "./account-states";
import { readClaudeSlots } from "./claude-slots";
import { collectUsage } from "./collect-usage";

export interface UsageOwner {
  readonly getUsageReport: () => Promise<UsageReport>;
  readonly getAccountStates: () => Promise<readonly AccountStatus[]>;
  readonly getAccountLimits: (cachedOnly: boolean) => Promise<readonly AccountLimits[]>;
  readonly redeemLimitReset: (accountId: string, resetId: string) => Promise<LimitResetResult>;
  readonly getClaudeSlots: () => Promise<readonly ClaudeSlot[]>;
  readonly getSignIns: () => readonly SignInStatus[];
}

export function createUsageOwner(
  claudeDir: string,
  getSignIns: UsageOwner["getSignIns"],
): UsageOwner {
  return {
    getUsageReport: () => collectUsage(),
    getAccountStates: () => readAccountStates(),
    getAccountLimits: (cachedOnly) => readAccountLimits(claudeDir, { cachedOnly }),
    redeemLimitReset: (accountId, resetId) => redeemLimitReset(claudeDir, accountId, resetId),
    getClaudeSlots: () => readClaudeSlots(claudeDir),
    getSignIns,
  };
}
