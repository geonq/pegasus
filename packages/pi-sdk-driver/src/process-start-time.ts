import { execFile } from "node:child_process";

const QUERY_TIMEOUT_MS = 10_000;

export function readProcessStartTime(pid: number): Promise<string | undefined> {
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin") return Promise.resolve(undefined);
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(undefined);
  const [command, args] = windows
    ? [
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CreationDate.ToFileTimeUtc()`,
        ],
      ]
    : ["/bin/ps", ["-o", "lstart=", "-p", String(pid)]];
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        timeout: QUERY_TIMEOUT_MS,
        windowsHide: true,
        env: windows ? process.env : { ...process.env, LC_ALL: "C", TZ: "UTC" },
      },
      (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined),
    );
  });
}
