// Gardener pass: cluster the fix commits of the last N days and list clusters no guard cites yet.
// Run weekly: `node scripts/garden.mjs [days=7]`. For each unguarded cluster, read the fix diffs and,
// strongest first, make the bug impossible (types/architecture), else add a rule to
// scripts/check-bug-rules.mjs (or a check-*.mjs guard) whose test fails on the pre-fix file and whose
// message says how to fix; prose is the last resort. A rule cites its fix commit as `origin`.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FIX_PATTERN =
  /\b(fix|revert|regress|crash|missing|lost|hang|freez|broke|stale|wrong)/i;

/** First match wins; order from most to least specific. */
export const CLUSTERS = [
  ["phone-ui", /^phone\b/i],
  [
    "windows-platform",
    /\b(windows|win32|path|backslash|devnull|delimiter|bash|cmd\.exe|ebusy|eperm)\b/i,
  ],
  ["remote-mac-client", /\b(remote|mac client|the mac|preload|subscribe)\b/i],
  ["main-thread-hang", /\b(hang|freez|froze|stall|quadratic|main thread|re-?render)/i],
  ["model-resolution", /\b(model|provider|runtime|catalog)\b/i],
  [
    "packaging-runtime-deps",
    /\b(node_modules|package|asar|electron-builder|import time|bundle)\b/i,
  ],
  ["tests-flaky-or-stale", /\b(spec|specs|test|tests|suite|e2e)\b/i],
];

export function classify(subject) {
  for (const [name, pattern] of CLUSTERS) if (pattern.test(subject)) return name;
  return "other";
}

/** commits: [{ sha, subject }]; guarded: Set of short shas cited by guards. */
export function clusterCommits(commits, guarded) {
  const clusters = new Map();
  for (const commit of commits) {
    if (!FIX_PATTERN.test(commit.subject)) continue;
    const name = classify(commit.subject);
    const entry = clusters.get(name) ?? { name, commits: [], guardedBy: 0 };
    entry.commits.push(commit);
    if ([...guarded].some((sha) => commit.sha.startsWith(sha))) entry.guardedBy += 1;
    clusters.set(name, entry);
  }
  return [...clusters.values()].sort((a, b) => b.commits.length - a.commits.length);
}

/** Short shas the guards cite (rule `origin`s and "see <sha>" in guard sources). */
export function guardedShas(root) {
  const shas = new Set();
  for (const file of readdirSync(join(root, "scripts"))) {
    if (!/^check-.*\.mjs$/.test(file) || file.endsWith(".test.mjs")) continue;
    for (const match of readFileSync(join(root, "scripts", file), "utf8").matchAll(
      /\b(?:origin: "|see |)([0-9a-f]{8})\b/g,
    ))
      shas.add(match[1]);
  }
  return shas;
}

function main() {
  const days = Number(process.argv[2] ?? 7);
  const root = process.cwd();
  const log = execFileSync(
    "git",
    ["log", `--since=${days} days ago`, "--no-merges", "--format=%H%x09%s"],
    { cwd: root, encoding: "utf8", windowsHide: true },
  );
  const commits = log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, subject] = line.split("\t");
      return { sha, subject };
    });
  const clusters = clusterCommits(commits, guardedShas(root));
  console.log(`Fix commits in the last ${days} days, by cluster (guarded = cited by a guard):`);
  for (const { name, commits: list, guardedBy } of clusters) {
    const flag = guardedBy === 0 && list.length >= 2 ? "  <- candidate: no guard yet" : "";
    console.log(`\n${name}: ${list.length} fix commit(s), ${guardedBy} guarded${flag}`);
    for (const { sha, subject } of list.slice(0, 5))
      console.log(`  ${sha.slice(0, 8)} ${subject.slice(0, 110)}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
