import { nativeTheme, type WebContents } from "electron";
import { desktopIpc } from "../../contracts/ipc";
import type { ThemeMode } from "../../contracts/desktop-state";

export class ThemeManager {
  private mode: ThemeMode = "system";
  private readonly pages = new Set<WebContents>();
  private readonly listeners = new Set<() => void>();

  constructor() {
    nativeTheme.on("updated", () => {
      this.broadcast();
    });
  }

  /** An app page (a window's own or a pane's) that follows the theme. */
  trackPage(page: WebContents) {
    if (page.isDestroyed() || this.pages.has(page)) {
      return;
    }
    this.pages.add(page);
    page.once("destroyed", () => {
      this.pages.delete(page);
    });
  }

  /**
   * Runs after every change of the resolved theme source: the app's own setMode and system changes.
   * Windows does not emit nativeTheme "updated" when the app sets themeSource itself.
   */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getMode(): ThemeMode {
    return this.mode;
  }

  getResolvedTheme(): "light" | "dark" {
    if (this.mode === "system") {
      return nativeTheme.shouldUseDarkColors ? "dark" : "light";
    }
    return this.mode;
  }

  setMode(mode: ThemeMode) {
    this.mode = mode;
    if (mode === "system") {
      nativeTheme.themeSource = "system";
    } else {
      nativeTheme.themeSource = mode;
    }
    this.broadcast();
  }

  private broadcast() {
    for (const listener of this.listeners) listener();
    for (const page of this.pages) {
      if (!page.isDestroyed()) page.send(desktopIpc.themeChanged, this.getResolvedTheme());
    }
  }
}
