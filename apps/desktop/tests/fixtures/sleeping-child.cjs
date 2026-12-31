const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  stdio: "ignore",
  windowsHide: true,
});
writeFileSync(join(process.env.PI_APP_USER_DATA_DIR, "sleeper.pid"), String(child.pid));
