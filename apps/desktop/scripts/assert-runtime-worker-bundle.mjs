import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bundlePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../out/main/runtime-worker.js",
);
if (!existsSync(bundlePath)) {
  console.error(`runtime-worker bundle missing: ${bundlePath}`);
  process.exit(1);
}
const source = readFileSync(bundlePath, "utf8");
const electronImport = /(?:require\s*\(\s*|from\s+|import\s*\(\s*)["']electron["']/g;
const match = electronImport.exec(source);
if (match) {
  const line = source.slice(0, match.index).split("\n").length;
  const context = source.slice(match.index, match.index + 120).split("\n")[0];
  console.error(`runtime-worker bundle requires electron at line ${line}: ${context}`);
  process.exit(1);
}
console.log(`runtime-worker bundle is electron-free (${bundlePath})`);
