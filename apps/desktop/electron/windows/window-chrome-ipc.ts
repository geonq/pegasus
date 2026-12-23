import type { DesktopAppViewState, WorkspaceSessionTarget } from "../../contracts/desktop-state";
import { desktopIpc } from "../../contracts/ipc";
import { closePaneIpc, openNewWindowIpc } from "../../contracts/window-chrome";
import { mainFrameArgsHandler, type MainFrameRequest } from "../ipc/main-frame-ipc";
import { expectSessionTarget } from "../ipc/request-validation";
import { hostWindow, type AppSurface } from "./app-surface";
import type { WindowOwner } from "./window-owner";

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

export interface WindowPanes {
  open(from: AppSurface, target?: WorkspaceSessionTarget): void;
  closeSurface(from: AppSurface): void;
}

export function registerWindowChromeIpc(
  windows: Pick<WindowOwner, "windowForSender">,
  panes: WindowPanes,
): void {
  const handle = mainFrameArgsHandler(windows);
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
    panes.open(request.window, raw === undefined ? undefined : expectSessionTarget(raw)),
  );
  handle(closePaneIpc, (request) => panes.closeSurface(request.window));
}
