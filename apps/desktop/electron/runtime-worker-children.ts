import { spawnSync } from "node:child_process";

interface ProcessRow {
  readonly pid: number;
  readonly parent: number;
  readonly started: number;
}

const WINDOWS_LIST =
  'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks)" }';

export function killDescendants(timeoutMs = 5_000): void {
  const windows = process.platform === "win32";
  const listed = spawnSync(
    windows ? "powershell.exe" : "ps",
    windows
      ? ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_LIST]
      : ["-A", "-o", "pid=,ppid="],
    { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
  );
  if (listed.status !== 0) {
    console.error("[runtime-worker] could not list child processes to stop them");
    return;
  }
  const rows: ProcessRow[] = listed.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((fields) => fields[0])
    .map(([pid = 0, parent = 0, started = 0]) => ({ pid, parent, started }));
  const self = rows.find((row) => row.pid === process.pid);
  if (!self) return;
  const found = [self];
  for (const parent of found) {
    for (const row of rows) {
      if (row.parent !== parent.pid || row.pid === listed.pid) continue;
      if (row.started >= parent.started) found.push(row);
    }
  }
  for (const { pid } of found.slice(1)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      console.error(`[runtime-worker] child ${pid} was not stopped: ${String(error)}`);
    }
  }
}
