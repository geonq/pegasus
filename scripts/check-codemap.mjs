#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXT = /\.[a-z0-9]{1,6}$/;

export function listedPaths(text) {
  const out = new Set();
  for (const [, raw] of text.matchAll(/`([^`\s]+)`/g)) {
    if (raw.includes("://") || /^[-@$<~]/.test(raw)) continue;
    const token = raw.replace(/:\d+(-\d+)?$/, "");
    if (token.includes("/") || EXT.test(token)) out.add(token);
  }
  return [...out].sort();
}

function globExists(root, pattern) {
  const parts = pattern.replace(/\/$/, "").split("/");
  const walk = (dir, i) => {
    if (i === parts.length) return true;
    if (!parts[i].includes("*"))
      return existsSync(path.join(dir, parts[i])) && walk(path.join(dir, parts[i]), i + 1);
    const re = new RegExp(
      `^${parts[i].replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
    );
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    return names.some((n) => re.test(n) && walk(path.join(dir, n), i + 1));
  };
  return walk(root, 0);
}

export function deadLinks(root, files) {
  const problems = [];
  for (const file of files) {
    const text = readFileSync(path.join(root, file), "utf8")
      .replace(/^\s*(```|~~~)[\s\S]*?^\s*\1/gm, "")
      .replace(/`[^`\n]*`/g, "");
    for (const [, target] of text.matchAll(/\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g)) {
      if (/^([a-z]+:|<|\/)/i.test(target)) continue;
      if (!existsSync(path.join(root, path.dirname(file), decodeURI(target))))
        problems.push(`dead link in ${file}: ${target}`);
    }
  }
  return problems;
}

function trackedMarkdown(root) {
  return execFileSync("git", ["-C", root, "ls-files", "-z", "*.md"], { encoding: "utf8" })
    .split("\0")
    .filter((f) => f && existsSync(path.join(root, f)));
}

function topLevelDirs(root) {
  let names;
  try {
    const files = execFileSync("git", ["-C", root, "ls-files", "-z"], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    }).split("\0");
    names = new Set(files.filter((f) => f.includes("/")).map((f) => f.split("/")[0]));
  } catch {
    names = new Set(readdirSync(root).filter((n) => statSync(path.join(root, n)).isDirectory()));
  }
  return [...names].filter((n) => !n.startsWith(".") && existsSync(path.join(root, n))).sort();
}

export function checkCodemap(root) {
  const file = path.join(root, "CODEMAP.md");
  if (!existsSync(file)) return ["CODEMAP.md missing"];
  const text = readFileSync(file, "utf8");
  const problems = listedPaths(text)
    .filter((p) => !globExists(root, p))
    .map((p) => `listed path does not exist: ${p}`);
  for (const dir of topLevelDirs(root)) {
    if (!text.includes(`\`${dir}/\``)) problems.push(`top-level dir not in CODEMAP.md: ${dir}/`);
  }
  return problems;
}

export function selfTest() {
  const root = mkdtempSync(path.join(tmpdir(), "codemap-"));
  try {
    mkdirSync(path.join(root, "src"));
    mkdirSync(path.join(root, "docs"));
    writeFileSync(path.join(root, "src", "a.ts"), "");
    writeFileSync(path.join(root, "docs", "x.md"), "");
    writeFileSync(
      path.join(root, "CODEMAP.md"),
      "`src/` `src/a.ts:3` `npm test` `https://x.y/z` `src/*.ts`\n",
    );
    assert.deepEqual(checkCodemap(root), ["top-level dir not in CODEMAP.md: docs/"]);
    writeFileSync(path.join(root, "CODEMAP.md"), "`src/` `docs/` `src/gone.ts` `docs/*.txt`\n");
    assert.deepEqual(checkCodemap(root), [
      "listed path does not exist: docs/*.txt",
      "listed path does not exist: src/gone.ts",
    ]);
    writeFileSync(
      path.join(root, "docs", "x.md"),
      "[a](../src/a.ts#top) [w](https://x.y) `[c](./no.png)` [b](gone.md)\n",
    );
    assert.deepEqual(deadLinks(root, ["docs/x.md"]), ["dead link in docs/x.md: gone.md"]);
    console.log("check-codemap self-test: ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--self-test") {
    selfTest();
  } else {
    const root = path.resolve(
      process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
    );
    const problems = [...checkCodemap(root), ...deadLinks(root, trackedMarkdown(root))];
    for (const p of problems) console.log(`CODEMAP: ${p}`);
    console.log(
      `CODEMAP check: ${problems.length ? "FAIL" : "ok"} (${problems.length} problem(s))`,
    );
    process.exitCode = problems.length ? 1 : 0;
  }
}
