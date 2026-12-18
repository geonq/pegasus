import { ipcMain, type IpcMainInvokeEvent } from "electron";
import type { DesktopAppViewState, WorkspaceSessionTarget } from "../../contracts/desktop-state";
import { desktopIpc } from "../../contracts/ipc";
import { openNewWindowIpc } from "../../contracts/window-chrome";
import { mainFrameHandler } from "../ipc/main-frame-ipc";
import { expectSessionTarget } from "../ipc/request-validation";
import { hostWindow, type AppSurface } from "./app-surface";
import type { WindowOwner } from "./window-owner";

/** A new window starts on its source window's view, switched to the given chat. */
export function newWindowView(
  windows: Pick<WindowOwner, "viewForWindow">,
  from: AppSurface | null,
  target?: WorkspaceSessionTarget,
): DesktopAppViewState | undefined {
  const view = from ? windows.viewForWindow(from) : undefined;
  if (!target) return view;
  const { workspaceId: selectedWorkspaceId, sessionId: selectedSessionId } = target;
  return { ...view, activeView: "threads", selectedWorkspaceId, selectedSessionId };
}

export function registerWindowChromeIpc(
  windows: Pick<WindowOwner, "windowForSender">,
  openNewWindow: (from: AppSurface, target?: WorkspaceSessionTarget) => void,
): void {
  // A pane's window controls act on the window around it.
  const host = (event: IpcMainInvokeEvent) => hostWindow(windows.windowForSender(event.sender));
  ipcMain.handle(desktopIpc.toggleWindowMaximize, (event) => {
    const window = host(event);
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.handle(desktopIpc.minimizeWindow, (event) => host(event).minimize());
  ipcMain.handle(desktopIpc.closeWindow, (event) => host(event).close());
  ipcMain.handle(desktopIpc.isWindowMaximized, (event) => host(event).isMaximized());
  mainFrameHandler(windows)(
    openNewWindowIpc,
    (raw) => (raw === undefined ? undefined : expectSessionTarget(raw)),
    (target, { window }) => openNewWindow(window, target),
  );
}
