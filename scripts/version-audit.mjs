#!/usr/bin/env node
// Fails when the installed app, package.json, the latest tag and the latest GitHub release disagree.
//   node scripts/version-audit.mjs [--installed-exe D:\Pi\app\Pegasus.exe | --no-installed]
//   node scripts/version-audit.mjs --ci   per-commit check: no installed app, and package.json may be
//                                         one unreleased ship ahead of the tag, never behind it
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { REMOTE_URL, latestTag } from "./ship-version.mjs";
import { compareVersions, readReleasePackages } from "./verify-release-version.mjs";

export function auditVersions({ packages, installed, tag, release, ci = false }) {
  const sources = [
    ...packages.map(({ file, version }) => [file, version]),
    ...(installed === undefined ? [] : [["installed app", installed]]),
    ["latest tag", tag],
    ["latest GitHub release", release],
  ];
  const report = sources.map(([name, version]) => `${name}=${version ?? "none"}`).join(", ");
  const versions = new Set(sources.map(([, version]) => version));
  if (!ci) return { ok: versions.size === 1 && !versions.has(undefined), report };
  const pkg = new Set(packages.map(({ version }) => version));
  const [version] = pkg;
  const ok =
    pkg.size === 1 && Boolean(tag) && tag === release && compareVersions(version, tag) >= 0;
  return { ok, report };
}

async function main() {
  const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { values } = parseArgs({
    options: {
      "installed-exe": { type: "string" },
      "no-installed": { type: "boolean" },
      ci: { type: "boolean" },
    },
  });
  const run = (command, args) =>
    execFileSync(command, args, { cwd: repoDir, encoding: "utf8", windowsHide: true }).trim();
  // <Pi>/app beside the main checkout, also from a worktree.
  const gitDir = run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const exe = values["installed-exe"] ?? path.resolve(gitDir, "..", "..", "app", "Pegasus.exe");
  let installed;
  if (!values["no-installed"] && !values.ci) {
    if (!existsSync(exe)) throw new Error(`No installed app at ${exe}; pass --no-installed.`);
    installed = run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Item -LiteralPath '${exe.replaceAll("'", "''")}').VersionInfo.ProductVersion`,
    ]).replace(/\.0$/, "");
  }
  const result = auditVersions({
    packages: await readReleasePackages(repoDir),
    installed,
    tag: latestTag(run("git", ["ls-remote", "--tags", "--refs", REMOTE_URL]).split("\n")),
    release: /^v(.+)$/.exec(
      run("gh", ["api", "repos/geonq/pegasus/releases/latest", "--jq", ".tag_name"]),
    )?.[1],
    ci: values.ci,
  });
  console.log(`${result.ok ? "Versions consistent" : "Version drift"}: ${result.report}`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(`version-audit: ${error.message}`);
    process.exit(2);
  });
}
