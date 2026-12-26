import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { desktopIpc } from "../../contracts/ipc";
import type { AccountLimits } from "../../contracts/usage";
import { launchDesktop, makeUserDataDir, makeWorkspace } from "../helpers/electron-app";

const proofDir = process.env.PI_APP_LIMIT_RESETS_PROOF_DIR;

test("shows each account's saved resets and uses one only after a confirmation", async () => {
  test.setTimeout(90_000);
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [await makeWorkspace("limit-resets")],
    testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    const asOf = Date.now();
    const expiresAt = asOf + 14 * 86_400_000;
    const accounts: readonly AccountLimits[] = [
      {
        id: "claude-code-account-1",
        name: "Claude · Ada",
        windows: [{ label: "5-hour", usedPercent: 100 }],
        resets: [{ id: "grant-a", label: "Limit reset", left: 2, expiresAt, usableNow: true }],
        extraUsage: { enabled: true, used: 1250, monthlyLimit: 5000, currency: "USD" },
        asOf,
      },
      {
        id: "claude-code-account-2",
        name: "Claude · Grace",
        windows: [{ label: "5-hour", usedPercent: 20 }],
        resets: [
          {
            id: "grant-b",
            label: "Limit reset",
            left: 1,
            expiresAt,
            usableNow: false,
            blockedReason: "Usable once a limit is reached",
          },
        ],
        extraUsage: { enabled: false },
        asOf,
      },
      {
        id: "openai",
        name: "ChatGPT · Alan",
        windows: [{ label: "Weekly", usedPercent: 40 }],
        resets: [],
        asOf,
      },
    ];
    await harness.electronApp.evaluate(
      ({ ipcMain }, { limitsChannel, redeemChannel, value }) => {
        const calls: unknown[][] = [];
        (globalThis as unknown as { redeemCalls: unknown[][] }).redeemCalls = calls;
        ipcMain.removeHandler(limitsChannel);
        ipcMain.handle(limitsChannel, () =>
          calls.length === 0
            ? value
            : value.map((account, index) => (index === 0 ? { ...account, resets: [] } : account)),
        );
        ipcMain.removeHandler(redeemChannel);
        ipcMain.handle(redeemChannel, (_event, ...args) => {
          calls.push(args);
          return { outcome: "reset", message: "Limits reset." };
        });
      },
      {
        limitsChannel: desktopIpc.getAccountLimits,
        redeemChannel: desktopIpc.redeemLimitReset,
        value: accounts,
      },
    );
    const redeemCalls = () =>
      harness.electronApp.evaluate(
        () => (globalThis as unknown as { redeemCalls: unknown[][] }).redeemCalls,
      );
    const picture = async (name: string) => {
      if (!proofDir) return;
      await mkdir(proofDir, { recursive: true });
      await window.screenshot({ path: join(proofDir, `${name}.png`) });
    };

    await window.reload();
    await window.getByRole("button", { name: "Usage", exact: true }).click();
    const limits = window.getByRole("region", { name: "Plan limits" });
    const use = limits.getByRole("button", { name: "Use Limit reset for Claude · Ada" });
    await limits.scrollIntoViewIfNeeded();
    await expect(limits).toContainText("Limit reset × 2");
    await expect(limits).toContainText("$12.50 used of $50.00");
    await expect(limits).toContainText("Usable once a limit is reached");
    await expect(limits).toContainText("None saved");
    await expect(
      limits.getByRole("button", { name: "Use Limit reset for Claude · Grace" }),
    ).toBeDisabled();
    await picture("1-accounts");

    await use.click();
    await expect(limits).toContainText("Use it now? This cannot be undone.");
    await picture("2-confirm");
    await limits.getByRole("button", { name: "Cancel" }).click();
    await expect(use).toBeVisible();
    expect(await redeemCalls()).toEqual([]);

    await use.click();
    await limits.getByRole("button", { name: "Reset limits" }).click();
    await expect(limits.getByText("Limits reset.")).toBeVisible();
    await expect(use).toHaveCount(0);
    expect(await redeemCalls()).toEqual([["claude-code-account-1", "grant-a"]]);
    await picture("3-after");
  } finally {
    await harness.close();
  }
});
