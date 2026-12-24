import type { IpcRenderer, IpcRendererEvent } from "electron";
import { desktopIpc } from "../../contracts/ipc";
import {
  closePaneIpc,
  openNewWindowIpc,
  windowActiveChangedIpc,
  type WindowChromeApi,
} from "../../contracts/window-chrome";

export function createWindowChromeBridge(
  ipc: Pick<IpcRenderer, "invoke" | "on" | "removeListener">,
): WindowChromeApi {
  return {
    toggleWindowMaximize: () => ipc.invoke(desktopIpc.toggleWindowMaximize) as Promise<void>,
    minimizeWindow: () => ipc.invoke(desktopIpc.minimizeWindow) as Promise<void>,
    closeWindow: () => ipc.invoke(desktopIpc.closeWindow) as Promise<void>,
    openNewWindow: (target) => ipc.invoke(openNewWindowIpc, target) as Promise<void>,
    closePane: () => ipc.invoke(closePaneIpc) as Promise<void>,
    isWindowMaximized: () => ipc.invoke(desktopIpc.isWindowMaximized) as Promise<boolean>,
    onWindowMaximizedChanged: (listener) => {
      const handler = (_event: IpcRendererEvent, maximized: boolean) => listener(maximized);
      ipc.on(desktopIpc.windowMaximizedChanged, handler);
      return () => {
        ipc.removeListener(desktopIpc.windowMaximizedChanged, handler);
      };
    },
    onWindowActiveChanged: (listener) => {
      const handler = (_event: IpcRendererEvent, active: boolean) => listener(active);
      ipc.on(windowActiveChangedIpc, handler);
      return () => {
        ipc.removeListener(windowActiveChangedIpc, handler);
      };
    },
  };
}
