// Bundles session-bench.ts with the main checkout's node_modules (worktrees have none).
// usage: node build.mjs <repo-with-node_modules> <out.mjs> [entry.ts]; pi stays external, so put <out.mjs> under
// <repo>/node_modules/.cache where Node resolves it from <repo>/node_modules.
import { createRequire } from "node:module";
import { join } from "node:path";

const [repo, outfile, entry = "session-bench.ts"] = process.argv.slice(2);
const esbuild = createRequire(join(repo, "package.json"))("esbuild");
await esbuild.build({
  entryPoints: [new URL(`./${entry}`, import.meta.url).pathname.replace(/^\/(\w:)/, "$1")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile,
  nodePaths: [
    join(repo, "node_modules"),
    join(repo, "packages", "pi-sdk-driver", "node_modules"),
    join(repo, "apps", "desktop", "node_modules"),
  ],
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  external: ["@earendil-works/*"],
  logLevel: "warning",
});
