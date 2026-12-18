import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const C_LIKE = { line: /^\/\/+/, open: "/*", close: "*/", trailing: true };
const HASH = { line: /^#+/, trailing: false };
const POWERSHELL = { line: /^#+/, open: "<#", close: "#>", trailing: false };
const SYNTAX = new Map([
  ...[
    ".js",
    ".mjs",
    ".cjs",
    ".jsx",
    ".ts",
    ".mts",
    ".cts",
    ".tsx",
    ".rs",
    ".swift",
    ".kt",
    ".java",
    ".c",
    ".h",
    ".cc",
    ".cpp",
    ".hpp",
    ".cs",
    ".go",
    ".css",
    ".scss",
    ".less",
    ".jsonc",
  ].map((ext) => [ext, C_LIKE]),
  ...[".py", ".sh", ".bash", ".yml", ".yaml", ".toml", ".rb"].map((ext) => [ext, HASH]),
  ...[".ps1", ".psm1", ".psd1"].map((ext) => [ext, POWERSHELL]),
]);

const DIRECTIVES = [
  /^eslint(?:-disable|-enable|\s)/,
  /^globals?\s/,
  /^@ts-(?:ignore|expect-error|nocheck|check)\b/,
  /^\/?\s*<reference\b/,
  /^prettier-ignore\b/,
  /^(?:c8|istanbul|v8) ignore\b/,
  /^@(?:type|typedef|satisfies|import|vite-ignore)\b/,
  /^#?requires\s/i,
];
const NOTE = /^(?:shortcut|why):/;
const LICENSE = /\b(?:copyright|spdx-license-identifier|licen[cs]e[ds]?)\b/i;
const HEADER_LINES = 5;
const RUST_SAFETY = /^SAFETY:/;

export const RULE =
  "Prefer names, types and tests. Allowed: license headers, eslint/@ts/prettier/coverage directives, JSDoc @type, SAFETY: (Rust), and rare `shortcut:` or `why:` notes.";

const syntaxFor = (file) => SYNTAX.get(path.extname(file).toLowerCase());

const blankStrings = (line) =>
  line.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, (s) => s[0] + " ".repeat(s.length - 2) + s[0]);

export function findComments(file, lines, firstLine = 1) {
  const syntax = syntaxFor(file);
  if (!syntax) return [];
  const found = [];
  let inBlock = false;
  lines.forEach((raw, index) => {
    const line = raw.replace(/\r$/, "");
    const trimmed = line.trim();
    let text = null;
    let trailing = false;
    if (firstLine + index === 1 && trimmed.startsWith("#!")) return;
    if (inBlock) {
      inBlock = !trimmed.includes(syntax.close);
      text = trimmed.replace(syntax.close, "").replace(/^\*+/, "");
    } else if (syntax.open && trimmed.startsWith(syntax.open)) {
      const rest = trimmed.slice(syntax.open.length);
      inBlock = !rest.includes(syntax.close);
      text = rest.replace(syntax.close, "").replace(/^\*+/, "");
    } else if (syntax.line.test(trimmed)) {
      text = trimmed.replace(syntax.line, "");
    } else if (syntax.trailing && /^\*(?:\s|\/|$)/.test(trimmed)) {
      text = trimmed.replace(/^\*+\/?/, "");
    } else if (syntax.trailing) {
      const match = /(?:^|[\s{(,;])(\/\/|\/\*)/.exec(blankStrings(line));
      if (match) {
        const rest = line.slice(match.index + match[0].length);
        inBlock = match[1] === "/*" && !rest.includes("*/");
        text = rest.replace("*/", "");
        trailing = true;
      }
    }
    if (text !== null)
      found.push({ line: firstLine + index, text: text.trim(), source: line, trailing });
  });
  return found;
}

export function disallowed(file, comments) {
  const rust = path.extname(file).toLowerCase() === ".rs";
  const groups = [];
  for (const comment of comments) {
    const last = groups.at(-1)?.at(-1);
    if (last && !last.trailing && !comment.trailing && comment.line === last.line + 1)
      groups.at(-1).push(comment);
    else groups.push([comment]);
  }
  const wholeGroupAllowed = (group) => {
    const head = group.find((comment) => comment.text) ?? group[0];
    if (NOTE.test(head.text) || (rust && RUST_SAFETY.test(head.text))) return true;
    return group[0].line <= HEADER_LINES && group.some((comment) => LICENSE.test(comment.text));
  };
  return groups
    .filter((group) => !wholeGroupAllowed(group))
    .flat()
    .filter((comment) => comment.text && !DIRECTIVES.some((pattern) => pattern.test(comment.text)));
}

export function addedHunks(diff) {
  const hunks = [];
  let file = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("-")) oldLeft -= 1;
      else if (line.startsWith("+")) {
        newLeft -= 1;
        if (file) hunks.at(-1).lines.push(line.slice(1));
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? null : line.slice(6);
      continue;
    }
    const header = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!header) continue;
    oldLeft = Number(header[1] ?? 1);
    newLeft = Number(header[3] ?? 1);
    if (file) hunks.push({ file, start: Number(header[2]), lines: [] });
  }
  return hunks;
}

export function newComments(diff) {
  return addedHunks(diff).flatMap(({ file, start, lines }) =>
    disallowed(file, findComments(file, lines, start)).map((comment) => ({ file, ...comment })),
  );
}

const git = (cwd, args) =>
  execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });

function countAll(cwd, paths) {
  const files = git(cwd, ["ls-files", "-z", "--", ...paths])
    .split("\0")
    .filter((file) => syntaxFor(file));
  const byArea = new Map();
  let total = 0;
  let flagged = 0;
  for (const file of files) {
    const comments = findComments(file, readFileSync(path.join(cwd, file), "utf8").split("\n"));
    const bad = disallowed(file, comments).length;
    total += comments.length;
    flagged += bad;
    const area = file.split("/").slice(0, 2).join("/");
    byArea.set(area, (byArea.get(area) ?? 0) + bad);
  }
  console.log(
    `comment lines: ${total} in ${files.length} source files; ${flagged} would fail the ratchet if added today`,
  );
  for (const [area, count] of [...byArea]
    .filter(([, count]) => count)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)) {
    console.log(`  ${String(count).padStart(6)}  ${area}`);
  }
}

function defaultUpstream(cwd) {
  for (const ref of ["geonq/main", "origin/main", "main"]) {
    try {
      git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${ref}`]);
      return ref;
    } catch {}
  }
  return "main";
}

export function main(argv, { cwd = process.cwd(), upstream } = {}) {
  const args = [...argv];
  const take = (flag) => {
    const at = args.indexOf(flag);
    return at < 0 ? undefined : args.splice(at, 2)[1];
  };
  const all = args.includes("--all") && args.splice(args.indexOf("--all"), 1);
  const baseRef = take("--base");
  const paths = args.length ? args : ["."];
  if (all) {
    countAll(cwd, paths);
    return 0;
  }
  const base = baseRef ?? git(cwd, ["merge-base", "HEAD", upstream ?? defaultUpstream(cwd)]).trim();
  const diff = git(cwd, [
    "diff",
    "-U0",
    "--no-color",
    "--no-ext-diff",
    "--no-renames",
    base,
    "--",
    ...paths,
  ]);
  const found = newComments(diff);
  if (!found.length) {
    console.log(`check-no-new-comments: no new comment lines since ${base.slice(0, 10)}`);
    return 0;
  }
  console.error(
    `check-no-new-comments: ${found.length} new comment line(s) since ${base.slice(0, 10)}. ${RULE}`,
  );
  for (const comment of found)
    console.error(`${comment.file}:${comment.line}: ${comment.source.trim()}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2), { upstream: process.env.NO_COMMENTS_UPSTREAM });
}
