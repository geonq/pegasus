// Where a turn's wall time goes, from pi's own timestamps in real session files:
// model = previous entry -> assistant message; tool = assistant tool call -> its tool result.
// usage: node turn-split.mjs <sessions dir> <out.json>
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [root, out] = process.argv.slice(2);
const model = [],
  tool = [],
  gapCap = 15 * 60_000;
const toolByName = {};
for (const d of readdirSync(root)) {
  for (const f of readdirSync(join(root, d)).filter((x) => x.endsWith(".jsonl"))) {
    let prev, lastAssistant;
    for (const line of readFileSync(join(root, d, f), "utf8").split("\n")) {
      if (!line) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type !== "message" || !e.timestamp) continue;
      const t = Date.parse(e.timestamp),
        role = e.message?.role;
      if (role === "assistant" && prev !== undefined && t - prev < gapCap) model.push(t - prev);
      if (role === "toolResult" && lastAssistant !== undefined && t - lastAssistant < gapCap) {
        tool.push(t - lastAssistant);
        (toolByName[e.message.toolName] ??= []).push(t - lastAssistant);
      }
      if (role === "assistant") lastAssistant = t;
      if (role === "user") lastAssistant = undefined;
      prev = t;
    }
  }
}
const s = (xs) => {
  const a = [...xs].sort((x, y) => x - y),
    q = (p) => a[Math.min(a.length - 1, Math.ceil(p * a.length) - 1)];
  return {
    n: a.length,
    sumS: Math.round(a.reduce((x, y) => x + y, 0) / 1000),
    median: q(0.5),
    p95: q(0.95),
  };
};
const tools = Object.fromEntries(
  Object.entries(toolByName)
    .map(([k, v]) => [k, s(v)])
    .sort((a, b) => b[1].sumS - a[1].sumS)
    .slice(0, 10),
);
const r = { model: s(model), tool: s(tool), tools };
writeFileSync(out, JSON.stringify(r, null, 2));
console.log(JSON.stringify(r, null, 1));
