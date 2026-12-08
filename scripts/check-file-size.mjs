import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Size ratchet. On 2026-12-08 the files that changed most were also the biggest (app-store.ts 5587
// lines, main.ts 2672 with 8 fix commits in 60 days): every change to them got slower and riskier.
// A source file may not pass LIMIT lines; files already over it are listed in the baseline and may
// only shrink. `--update` lowers the baseline to today's sizes (it never raises one).

export const LIMIT = 800;
export const BASELINE = "scripts/file-size-baseline.json";
const SOURCE = /\.(ts|tsx|mts|cts|mjs|cjs|js|rs|swift|py|ps1|psm1)$/;
const EXEMPT =
  /(^|\/)(node_modules|dist|out|vendor|fixtures?)\/|\.d\.ts$|(^|\/)generated\.ts$|\.min\.js$/;

export const lineCount = (text) =>
  text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

/** sizes: { path: lines } of every checked source file; baseline: { path: allowed lines }. */
export function sizeErrors(sizes, baseline, limit = LIMIT) {
  const errors = [];
  for (const [path, lines] of Object.entries(sizes)) {
    const allowed = baseline[path];
    if (allowed === undefined && lines > limit)
      errors.push(
        `${path}: ${lines} lines, over the ${limit}-line limit. Split it by responsibility (a module per concern, the caller keeps the wiring) instead of growing it.`,
      );
    else if (allowed !== undefined && lines > allowed)
      errors.push(
        `${path}: ${lines} lines, but its ratchet allows ${allowed}. It is already one of the biggest files: move the code you added (or an equal amount) into its own module so the file does not grow.`,
      );
  }
  for (const [path, allowed] of Object.entries(baseline)) {
    const lines = sizes[path];
    if (lines === undefined || lines <= limit)
      errors.push(
        `${BASELINE}: "${path}" is ${lines === undefined ? "gone" : `down to ${lines} lines`}; remove its entry (run \`node scripts/check-file-size.mjs --update\`).`,
      );
    else if (lines < allowed)
      errors.push(
        `${BASELINE}: "${path}" shrank to ${lines} lines (allowed ${allowed}); lock the gain in with \`node scripts/check-file-size.mjs --update\`.`,
      );
  }
  return errors;
}

/** The baseline after a shrink: entries only go down or away, never up, and no new ones appear. */
export function ratchetDown(sizes, baseline, limit = LIMIT) {
  const next = {};
  for (const [path, allowed] of Object.entries(baseline)) {
    const lines = sizes[path];
    if (lines !== undefined && lines > limit) next[path] = Math.min(allowed, lines);
  }
  return next;
}

export function sourceSizes(root) {
  const files = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter((path) => SOURCE.test(path) && !EXEMPT.test(path));
  const sizes = {};
  for (const path of files) {
    try {
      sizes[path] = lineCount(readFileSync(resolve(root, path), "utf8"));
    } catch {
      // Deleted in the working tree but still in the index: not a file to size.
    }
  }
  return sizes;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const baseline = JSON.parse(readFileSync(resolve(root, BASELINE), "utf8"));
  const sizes = sourceSizes(root);
  if (process.argv.includes("--update")) {
    const next = ratchetDown(sizes, baseline);
    writeFileSync(resolve(root, BASELINE), `${JSON.stringify(next, null, 2)}\n`);
    console.log(`${BASELINE}: ${Object.keys(next).length} files over ${LIMIT} lines.`);
  } else {
    const errors = sizeErrors(sizes, baseline);
    if (errors.length) {
      console.error(errors.join("\n"));
      process.exitCode = 1;
    } else
      console.log(
        `File size ratchet passed (${Object.keys(baseline).length} files over ${LIMIT} lines, none grew).`,
      );
  }
}
