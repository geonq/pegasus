#!/usr/bin/env node
// Every app ship is a release, so no version number is ever installed twice. Run in the ship's build copy:
//   node scripts/ship-version.mjs bump [--installed 1.1.5]  commits "Pegasus <next>" on top of geonq/main
//   node scripts/ship-version.mjs publish                   tags it, pushes main and the tag, creates the release
// Installers stay with `pnpm release`; GitHub Actions is off on geonq/pegasus, so release.yml cannot run.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import {
  RELEASE_PACKAGE_PATHS,
  compareVersions,
  readReleasePackages,
  verifyReleaseVersions,
  writeReleaseVersion,
} from "./verify-release-version.mjs";

export const REMOTE = "geonq";
export const REMOTE_URL = "https://github.com/geonq/pegasus.git";
const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;

export const maxVersion = (versions) =>
  versions
    .filter((v) => PLAIN_VERSION.test(v ?? ""))
    .sort(compareVersions)
    .at(-1);

/** Highest vX.Y.Z among `git ls-remote --tags --refs` lines or plain tag names, without the v. */
export const latestTag = (lines) =>
  maxVersion(lines.map((line) => /(?:refs\/tags\/)?v(\d+\.\d+\.\d+)$/.exec(line.trim())?.[1]));

/** True when a diff changes nothing but `"version"` lines. */
export function onlyVersionLines(diff) {
  const changed = diff
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^(?:\+\+\+|---) /.test(line));
  return changed.length > 0 && changed.every((line) => /^[+-]\s*"version": "[^"]+",?$/.test(line));
}

/** One patch above every number already used by package.json, the install or a tag. */
export function nextVersion({ installed, current, latest }) {
  const [major, minor, patch] = maxVersion([current, installed, latest]).split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

async function main() {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const run = (command, args) =>
    execFileSync(command, args, {
      cwd: repoDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const git = (...args) => run("git", args);
  const tryRun = (command, args) => {
    try {
      return run(command, args);
    } catch {
      return "";
    }
  };
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { installed: { type: "string" } },
  });
  const current = verifyReleaseVersions(await readReleasePackages(repoDir));
  git("fetch", "-q", REMOTE, "main");
  const remoteMain = git("rev-parse", `refs/remotes/${REMOTE}/main`);
  const headSha = git("rev-parse", "HEAD");

  if (positionals[0] === "bump") {
    if (headSha !== remoteMain) {
      throw new Error(
        `HEAD ${headSha.slice(0, 10)} is not ${REMOTE}/main; only landed work ships (PR flow: scripts/pr).`,
      );
    }
    const version = nextVersion({
      installed: values.installed,
      current,
      latest: latestTag(git("ls-remote", "--tags", "--refs", REMOTE).split("\n")),
    });
    await writeReleaseVersion(repoDir, version);
    git("commit", "-q", "-m", `Pegasus ${version}`, "--", ...RELEASE_PACKAGE_PATHS);
    console.log(JSON.stringify({ version, sha: git("rev-parse", "HEAD") }));
  } else if (positionals[0] === "publish") {
    const tag = `v${current}`;
    if (git("log", "-1", "--format=%s") !== `Pegasus ${current}`) {
      throw new Error(`HEAD is not the bump commit for ${current}; run bump first.`);
    }
    // A rerun after a partial publish finds main already at HEAD.
    if (headSha !== remoteMain && git("rev-parse", "HEAD^") !== remoteMain) {
      throw new Error(`${REMOTE}/main moved since the bump; ship again.`);
    }
    if (!onlyVersionLines(git("diff", "--unified=0", "HEAD^", "HEAD"))) {
      throw new Error("The bump commit changes more than version lines.");
    }
    const tagged = tryRun("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}^{commit}`]);
    if (tagged && tagged !== headSha) throw new Error(`${tag} already names another commit.`);
    if (!tagged) git("tag", tag);
    // The parent passed the local CI in this ship and the bump only changes version lines, so the
    // pre-push gate is bypassed (it logs the bypass) instead of rerunning every desktop check.
    execFileSync(
      "git",
      ["push", "--atomic", "-q", REMOTE, "HEAD:refs/heads/main", `refs/tags/${tag}`],
      {
        cwd: repoDir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PEGASUS_CI_SKIP: "1" },
      },
    );
    const repo = ["-R", "geonq/pegasus"];
    if (!tryRun("gh", ["release", "view", tag, ...repo, "--json", "tagName"])) {
      run("gh", [
        "release",
        "create",
        tag,
        ...repo,
        "--verify-tag",
        "--latest",
        "--generate-notes",
        "--title",
        `Pegasus ${current}`,
      ]);
    }
    console.log(JSON.stringify({ version: current, tag, sha: headSha }));
  } else {
    throw new Error("usage: ship-version.mjs bump [--installed x.y.z] | publish");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(`ship-version: ${error.message}`);
    process.exit(1);
  });
}
