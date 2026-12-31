import { app } from "electron";

let requested = false;

export function requestApplicationRelaunch(): void {
  if (requested) {
    return;
  }
  requested = true;
  app.relaunch();
  app.quit();
}
