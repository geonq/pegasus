const { spawn } = require("node:child_process");
const { join } = require("node:path");

const pidFile = join(process.env.PI_APP_USER_DATA_DIR, "sleeper.pid");
const parent = `
const sleeper = require("node:child_process").spawn(
  process.execPath,
  ["-e", "setInterval(() => {}, 1000)"],
  { detached: true, stdio: "ignore", windowsHide: true },
);
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
setInterval(() => {}, 1000);
`;
spawn(process.execPath, ["-e", parent], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  stdio: "ignore",
  windowsHide: true,
});
