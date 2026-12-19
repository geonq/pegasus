import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Worktrees pi-gui creates live under the active profile's `<userData>/worktrees`
 * or the legacy shared `~/.pi/worktrees`. Only those nest under the folder that
 * created them; any other checkout the user opens is its own sidebar folder.
 */
export function appWorktreeRootMatcher(profileRoot: string): (path: string) => Promise<boolean> {
  let resolved: { readonly home: string; readonly roots: Promise<string[]> } | undefined;
  return async (path) => {
    // Read HOME per call so tests that point HOME elsewhere see their legacy root.
    const home = homedir();
    if (resolved?.home !== home) {
      // shortcut: roots resolve once per HOME; a root later replaced by a link keeps its old
      // spelling until restart. Re-resolve per refresh if roots ever move at runtime.
      resolved = {
        home,
        roots: Promise.all([profileRoot, join(home, ".pi", "worktrees")].map(canonicalize)),
      };
    }
    const [candidate, roots] = await Promise.all([canonicalize(path), resolved.roots]);
    return roots.some((root) => isStrictlyWithin(root, candidate));
  };
}

function isStrictlyWithin(root: string, candidate: string): boolean {
  const relativePath = relative(root, candidate);
  return (
    relativePath !== "" &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${sep}`) &&
    !isAbsolute(relativePath)
  );
}

/** realpath of the nearest existing ancestor, so missing roots still compare like git's paths. */
async function canonicalize(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(await canonicalize(parent), basename(absolute));
  }
}
