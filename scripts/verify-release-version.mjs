import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

export const RELEASE_PACKAGE_PATHS = [
  "package.json",
  "apps/desktop/package.json",
  "apps/website/package.json",
];

const VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/;

const VERSION_LINE_RE = /^(\s*"version":\s*")[^"]+(")/m;

export function compareVersions(a, b) {
  const left = a.split(/[.+-]/).slice(0, 3).map(Number);
  const right = b.split(/[.+-]/).slice(0, 3).map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

/** Rewrites only the version line, so concurrent edits by other agents to the same file survive. */
export async function writeReleaseVersion(repoDir, version) {
  for (const file of RELEASE_PACKAGE_PATHS) {
    const filePath = path.join(repoDir, file);
    const text = await readFile(filePath, "utf8");
    if (!VERSION_LINE_RE.test(text)) throw new Error(`No version field found in ${file}`);
    await writeFile(filePath, text.replace(VERSION_LINE_RE, `$1${version}$2`));
  }
}

export function verifyReleaseVersions(packages, tag) {
  const versions = new Set();
  for (const { file, version } of packages) {
    if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
      throw new Error(`${file} has an invalid release version: ${String(version)}`);
    }
    versions.add(version);
  }

  if (versions.size !== 1) {
    throw new Error(
      `Release version drift: ${packages.map(({ file, version }) => `${file}=${String(version)}`).join(", ")}`,
    );
  }

  const [version] = versions;
  if (tag !== undefined && tag !== `v${version}`) {
    throw new Error(`Release tag ${tag} does not match product version v${version}`);
  }
  return version;
}

export async function readReleasePackages(repoDir) {
  return Promise.all(
    RELEASE_PACKAGE_PATHS.map(async (file) => {
      const packageJson = JSON.parse(await readFile(path.join(repoDir, file), "utf8"));
      return { file, version: packageJson.version };
    }),
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      tag: { type: "string" },
    },
  });
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoDir = path.resolve(scriptDir, "..");
  const packages = await readReleasePackages(repoDir);
  const version = verifyReleaseVersions(packages, values.tag);
  const tagSuffix = values.tag ? ` and tag ${values.tag}` : "";
  console.log(`Release version contract valid for ${version}${tagSuffix}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
