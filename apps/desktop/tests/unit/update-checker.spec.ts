import { expect, test } from "@playwright/test";
import { compareSemver, newestInstallable } from "../../electron/platform/update-checker";

/**
 * Unit coverage for the version comparison that gates update notifications.
 * The old `latest !== current` check misfired on prereleases and newer-local
 * builds; these cases pin the corrected precedence. Runs in Node — no app.
 */

const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0);

test("compareSemver orders released versions", () => {
  expect(sign(compareSemver("0.80.4", "0.80.3"))).toBe(1);
  expect(sign(compareSemver("0.80.3", "0.80.4"))).toBe(-1);
  expect(sign(compareSemver("0.80.3", "0.80.3"))).toBe(0);
  expect(sign(compareSemver("1.0.0", "0.99.99"))).toBe(1);
  expect(sign(compareSemver("0.9.0", "0.10.0"))).toBe(-1);
});

test("compareSemver treats a release as newer than its prereleases", () => {
  expect(sign(compareSemver("0.81.0", "0.81.0-beta.1"))).toBe(1);
  expect(sign(compareSemver("0.81.0-beta.1", "0.81.0"))).toBe(-1);
  expect(sign(compareSemver("0.81.0-beta.2", "0.81.0-beta.1"))).toBe(1);
  expect(sign(compareSemver("0.81.0-beta.1", "0.81.0-beta.10"))).toBe(-1);
});

test("compareSemver does not flag a newer-local build as an update", () => {
  // current = 0.80.4 (local), latest published = 0.80.3 → not an update.
  expect(compareSemver("0.80.3", "0.80.4")).toBeLessThan(0);
});

test("compareSemver returns equal for unparseable input so no update is claimed", () => {
  expect(compareSemver("weird", "0.80.3")).toBe(0);
  expect(compareSemver("0.80.3", "also-weird")).toBe(0);
});

const release = (version: string, files: readonly string[], extra = {}) => ({
  tag_name: `v${version}`,
  assets: files.map((name) => ({
    name,
    size: 1,
    browser_download_url: `https://github.com/geonq/pegasus/releases/download/v${version}/${name}`,
  })),
  ...extra,
});
const macZip = (version: string) => `Pegasus-${version}-arm64-mac.zip`;

test("an update is only offered when this platform's installer and checksums are attached", () => {
  const releases = [
    release("1.1.9", ["Pegasus-1.1.9-x64-setup.exe", "SHA256SUMS.txt"]),
    release("1.1.8", [macZip("1.1.8")]),
    release("1.1.6", [macZip("1.1.6"), "SHA256SUMS.txt"]),
    release("1.1.7", [macZip("1.1.7"), "SHA256SUMS.txt"]),
  ];
  expect(newestInstallable(releases, macZip)?.version).toBe("1.1.7");
  expect(newestInstallable(releases, () => undefined)).toBeUndefined();
});

test("drafts and prereleases are never offered", () => {
  const files = [macZip("2.0.0"), "SHA256SUMS.txt"];
  expect(newestInstallable([release("2.0.0", files, { draft: true })], macZip)).toBeUndefined();
  expect(
    newestInstallable([release("2.0.0", files, { prerelease: true })], macZip),
  ).toBeUndefined();
});
