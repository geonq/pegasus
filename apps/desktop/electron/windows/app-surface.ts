import { BrowserWindow, type WebContents, type WebContentsView } from "electron";

/**
 * A page that shows the app: a whole window (an unsplit window shows the app in its own page),
 * or one pane of a split window. Each surface has its own view state and action queue context.
 */
export type AppSurface = BrowserWindow | PaneSurface;

/** One pane of a split window: an app page in a WebContentsView inside its host window. */
export class PaneSurface {
  constructor(
    readonly view: WebContentsView,
    readonly host: BrowserWindow,
  ) {}

  get webContents(): WebContents {
    return this.view.webContents;
  }

  isDestroyed(): boolean {
    return this.host.isDestroyed() || this.view.webContents.isDestroyed();
  }

  isFocused(): boolean {
    return !this.isDestroyed() && this.host.isFocused() && this.view.webContents.isFocused();
  }

  isMinimized(): boolean {
    return this.host.isMinimized();
  }

  isVisible(): boolean {
    return this.host.isVisible();
  }
}

/** The native window a surface sits in: dialogs, window controls and materials act on it. */
export function hostWindow(surface: AppSurface): BrowserWindow {
  return surface instanceof PaneSurface ? surface.host : surface;
}
