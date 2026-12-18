import type { DesktopAppViewState, WorkspaceSessionTarget } from "../../contracts/desktop-state";
import { desktopIpc } from "../../contracts/ipc";
import { openNewWindowIpc } from "../../contracts/window-chrome";
import { mainFrameArgsHandler, type MainFrameRequest } from "../ipc/main-frame-ipc";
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
  const handle = mainFrameArgsHandler(windows);
  // A pane's window controls act on the window around it.
  const host = (request: MainFrameRequest) => hostWindow(request.window);
  handle(desktopIpc.toggleWindowMaximize, (request) => {
    const window = host(request);
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  handle(desktopIpc.minimizeWindow, (request) => host(request).minimize());
  handle(desktopIpc.closeWindow, (request) => host(request).close());
  handle(desktopIpc.isWindowMaximized, (request) => host(request).isMaximized());
  handle(openNewWindowIpc, (request, raw) =>
    openNewWindow(request.window, raw === undefined ? undefined : expectSessionTarget(raw)),
  );
}
