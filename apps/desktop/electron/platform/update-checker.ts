import { app, net } from "electron";

const RELEASES_URL = "https://api.github.com/repos/geonq/pegasus/releases?per_page=30";

const DOWNLOADS_URL = "https://github.com/geonq/pegasus/releases/download/";

export const CHECKSUMS_ASSET = "SHA256SUMS.txt";

const FETCH_TIMEOUT_MS = 10_000; // give up on a hung request

export type UpdateCheckResult =
  | { status: "up-to-date"; currentVersion: string; latestVersion: string }
  | {
      status: "update-available";

      currentVersion: string;

      latestVersion: string;

      /** Downloadable files of that release (installers, SHA256SUMS.txt). */
      assets: readonly ReleaseAsset[];
    }
  | { status: "error"; message: string };

export interface ReleaseAsset {
  readonly name: string;
  readonly url: string;
  readonly size: number;
}

export type GitHubRelease = {
  tag_name?: string;

  draft?: boolean;

  prerelease?: boolean;

  assets?: readonly { name?: unknown; browser_download_url?: unknown; size?: unknown }[];
};

/** Only assets served from this repository's own release downloads are used. */
export function releaseAssets(release: GitHubRelease): readonly ReleaseAsset[] {
  return (release.assets ?? []).flatMap((asset) => {
    if (typeof asset.name !== "string" || typeof asset.browser_download_url !== "string") return [];
    if (!asset.browser_download_url.startsWith(DOWNLOADS_URL)) return [];
    return [
      {
        name: asset.name,
        url: asset.browser_download_url,
        size: typeof asset.size === "number" ? asset.size : 0,
      },
    ];
  });
}

export function newestInstallable(
  releases: readonly GitHubRelease[],
  assetName: (version: string) => string | undefined,
): { readonly version: string; readonly assets: readonly ReleaseAsset[] } | undefined {
  return releases
    .flatMap((release) => {
      if (release.draft || release.prerelease || !release.tag_name) return [];
      const version = release.tag_name.replace(/^v/, "");
      const assets = releaseAssets(release);
      const names = new Set(assets.map((asset) => asset.name));
      const installer = assetName(version);
      return installer && names.has(installer) && names.has(CHECKSUMS_ASSET)
        ? [{ version, assets }]
        : [];
    })
    .sort((a, b) => compareSemver(b.version, a.version))[0];
}

/**

 * Pure update check — performs the network request and version comparison but

 * never shows UI. Callers decide how to surface the result (auto path shows a

 * deduped notification, the manual menu path shows a dialog).

 */

export async function checkForUpdate(
  assetName: (version: string) => string | undefined,
): Promise<UpdateCheckResult> {
  const controller = new AbortController();

  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let res: Response;

  try {
    res = await net.fetch(RELEASES_URL, {
      headers: { Accept: "application/vnd.github.v3+json" },

      signal: controller.signal,
    });
  } catch (error) {
    const message =
      error instanceof Error && error.name === "AbortError"
        ? "The update check timed out."
        : error instanceof Error
          ? error.message
          : "The update check could not reach GitHub.";

    return { status: "error", message };
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    return {
      status: "error",

      message: `GitHub Releases returned ${res.status}.`,
    };
  }

  let releases: unknown;

  try {
    releases = await res.json();
  } catch {
    return { status: "error", message: "GitHub Releases returned an unreadable response." };
  }

  if (!Array.isArray(releases)) {
    return { status: "error", message: "GitHub Releases returned an unreadable response." };
  }

  const newest = newestInstallable(releases as GitHubRelease[], assetName);

  const current = app.getVersion();

  const latest = newest?.version ?? current;

  // Only an actually newer published version counts as an update — a proper

  // semver compare avoids misfiring on prereleases or newer-local dev builds.

  if (newest && compareSemver(latest, current) > 0) {
    return {
      status: "update-available",

      currentVersion: current,

      latestVersion: latest,

      assets: newest.assets,
    };
  }

  return {
    status: "up-to-date",

    currentVersion: current,

    latestVersion: latest,
  };
}

/**

 * Compare two semver strings. Returns a negative number when `a < b`, zero when

 * equal, positive when `a > b`. Handles prerelease precedence per semver

 * (a release outranks its own prereleases); unparseable inputs compare equal so

 * we never claim an update we can't verify.

 */

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);

  const pb = parseSemver(b);

  if (!pa || !pb) {
    return 0;
  }

  if (pa.nums[0] !== pb.nums[0]) {
    return pa.nums[0] < pb.nums[0] ? -1 : 1;
  }

  if (pa.nums[1] !== pb.nums[1]) {
    return pa.nums[1] < pb.nums[1] ? -1 : 1;
  }

  if (pa.nums[2] !== pb.nums[2]) {
    return pa.nums[2] < pb.nums[2] ? -1 : 1;
  }

  return comparePrerelease(pa.pre, pb.pre);
}

function parseSemver(
  version: string,
): { nums: [number, number, number]; pre: string[] } | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(version.trim());

  if (!match) {
    return undefined;
  }

  return {
    nums: [Number(match[1]), Number(match[2]), Number(match[3])],

    pre: match[4] ? match[4].split(".") : [],
  };
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) {
    return 0;
  }

  // A version without a prerelease tag has higher precedence than one with it.

  if (a.length === 0) {
    return 1;
  }

  if (b.length === 0) {
    return -1;
  }

  const length = Math.min(a.length, b.length);

  for (let index = 0; index < length; index += 1) {
    const left = a[index] ?? "";

    const right = b[index] ?? "";

    const leftNumeric = /^\d+$/.test(left);

    const rightNumeric = /^\d+$/.test(right);

    if (leftNumeric && rightNumeric) {
      const delta = Number(left) - Number(right);

      if (delta !== 0) {
        return delta < 0 ? -1 : 1;
      }
    } else if (leftNumeric) {
      return -1; // numeric identifiers rank lower than alphanumeric
    } else if (rightNumeric) {
      return 1;
    } else if (left !== right) {
      return left < right ? -1 : 1;
    }
  }

  if (a.length === b.length) {
    return 0;
  }

  return a.length < b.length ? -1 : 1;
}
