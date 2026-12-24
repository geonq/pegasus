import { app, BrowserWindow, powerMonitor } from "electron";

const USER_AWAY_SECONDS = 60;

export class WindowActivity {
  // why: the launch window is focused before this exists, so no focus event reports it.
  private focusedHost: BrowserWindow | null = BrowserWindow.getFocusedWindow();
  private userAway = false;

  constructor(publish: (host: BrowserWindow, active: boolean) => void) {
    app.on("browser-window-focus", (_event, host) => {
      this.focusedHost = host;
      publish(host, this.isActive(true));
    });
    app.on("browser-window-blur", (_event, host) => {
      if (this.focusedHost === host) this.focusedHost = null;
      publish(host, false);
    });
    setInterval(() => {
      const away = powerMonitor.getSystemIdleTime() >= USER_AWAY_SECONDS;
      if (away === this.userAway) return;
      this.userAway = away;
      if (this.focusedHost && !this.focusedHost.isDestroyed()) {
        publish(this.focusedHost, this.isActive(true));
      }
    }, 1_000);
  }

  isActive(focused: boolean): boolean {
    return focused && !this.userAway;
  }
}
