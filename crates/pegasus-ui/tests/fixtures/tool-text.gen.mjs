// Writes tool-text.json: what the current UI's own text helpers return for each input.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { buildSync } = createRequire(import.meta.url)("esbuild");
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const app = "../../../../apps/desktop/";
const read = (path) => readFileSync(here(app + path), "utf8").replaceAll("\r\n", "\n");
const take = (source, name) => {
  const found = new RegExp(`^(?:export )?function ${name}\\([\\s\\S]*?^}$`, "m").exec(source);
  if (!found) throw new Error(`no function ${name}`);
  return found[0].replace(/^export /, "");
};
const item = read("src/features/conversation/timeline-item.tsx");
const diff = read("src/ui/diff-inline.tsx");
const names = [
  "thinkingTitle",
  "isWriteTool",
  "extractFilename",
  "countDiffStats",
  "readableToolInput",
  "readableToolOutput",
  "formatWorkedDuration",
];
const contents = [
  `import { stringifyToolValue } from "./src/features/conversation/tool-output-images";`,
  `export { humanToolName } from "./contracts/tool-labels";`,
  ...names.map((name) => take(item, name)),
  take(diff, "isObj"),
  take(diff, "extractDiffFromOutput"),
  `export { ${names.join(", ")}, extractDiffFromOutput };`,
].join("\n");
const { outputFiles } = buildSync({
  stdin: { contents, resolveDir: here(app), loader: "ts" },
  bundle: true,
  format: "esm",
  write: false,
});
const ts = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

const toolNames = [
  "bash",
  "get_issue",
  "mcp__github__get_issue",
  "mcp__pi__project_shell",
  "project_read",
  "multi-edit",
  "Apply_Patch",
  "__",
  "_x_",
  "",
  "éclair_tool",
  "a  b",
];
const durations = [
  0, 400, 1499, 1500, 59499, 59500, 60000, 61000, 3599600, 3600000, 3660000, 7325000,
];
const titles = [
  "**Plan**\nbody",
  "**Plan**",
  "  \n__Plan the `steps`__  \r\nx",
  "**a** b",
  "**a** b**\n",
  "** **\nx",
  "****",
  "**a_b*c**\n",
  "plain",
  "**open",
  "**a**\n\nb",
  "**a__\nb",
  "**a\nb**",
  "***a***\nb",
];
const inputs = [
  "text",
  null,
  5,
  true,
  [1, "a"],
  {},
  [],
  { command: "ls -la" },
  { timeout: 5, command: "ls", cwd: "/x" },
  { z: 1, a: "two\nlines", m: { y: 1, b: [] } },
  { command: ["a", "b"], z: 1 },
  { command: null, a: 1 },
  { path: "src/a.ts", old: "x" },
  { file_path: null, path: "b.ts" },
  { filePath: "c.ts", path: "d.ts" },
  { file_path: 7, path: "e.ts" },
  { path: "" },
  { n: 1.5, big: 1e21, small: 1e-7, whole: 2.0 },
  { image: { type: "image", data: "abc", mimeType: "image/png" } },
  { image: { type: "image", data: "abc" } },
];
const patch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d";
const outputs = [
  "plain",
  patch,
  "@@ x",
  "",
  null,
  3,
  {},
  { content: [] },
  {
    content: [
      { type: "text", text: "one" },
      { type: "text", text: "two" },
    ],
  },
  {
    content: [
      { type: "text", text: "one" },
      { type: "image", data: "abc", mimeType: "image/png" },
    ],
  },
  { content: [{ type: "image", data: "abc" }] },
  {
    content: [
      { type: "other", v: 1 },
      { type: "text", text: "x" },
    ],
  },
  {
    content: [
      { type: "text", text: "no" },
      { type: "text", text: patch },
    ],
  },
  { content: [null] },
  { diff: patch },
  { diff: "" },
  { details: { diff: patch }, content: [] },
  { diff: 1, details: { diff: 2 }, content: [{ type: "text", text: "@@" }] },
  { b: 1, a: { type: "image", data: "abc", mimeType: "image/gif" } },
];
const or = (value) => value ?? null;
writeFileSync(
  here("tool-text.json"),
  `${JSON.stringify({
    names: toolNames.map((n) => [n, ts.humanToolName(n), ts.isWriteTool(n)]),
    durations: durations.map((ms) => [ms, ts.formatWorkedDuration(ms)]),
    titles: titles.map((t) => [t, or(ts.thinkingTitle(t))]),
    inputs: inputs.map((i) => [i, ts.readableToolInput(i), ts.extractFilename(i)]),
    outputs: outputs.map((o) => [o, ts.readableToolOutput(o), or(ts.extractDiffFromOutput(o))]),
    stats: ["", patch, "+a\n-b\n+++c", "-\n+"].map((d) => [
      d,
      ts.countDiffStats(d).added,
      ts.countDiffStats(d).removed,
    ]),
  })}\n`,
);
