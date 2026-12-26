import { ipcRenderer } from "electron";
import { desktopIpc } from "../../contracts/ipc";
import type { UsageApi } from "../../contracts/usage";

export const usageApi: Required<UsageApi> = {
  getUsageReport: () => ipcRenderer.invoke(desktopIpc.getUsageReport),
  getAccountStates: () => ipcRenderer.invoke(desktopIpc.getAccountStates),
  getAccountLimits: (options) => ipcRenderer.invoke(desktopIpc.getAccountLimits, options),
  redeemLimitReset: (accountId, resetId) =>
    ipcRenderer.invoke(desktopIpc.redeemLimitReset, accountId, resetId),
  getClaudeSlots: () => ipcRenderer.invoke(desktopIpc.getClaudeSlots),
  getSignIns: () => ipcRenderer.invoke(desktopIpc.getSignIns),
};
