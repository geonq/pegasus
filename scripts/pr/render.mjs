// Evidence renderers on the repo's Playwright. Usage:
//   node render.mjs terminal <out.png> <log.txt> -- <command...>   run it, save raw log, render the transcript
//   node render.mjs chart <out.png> <before.json> <after.json>     arrays of ms; bars of n/median/p95/max
//   node render.mjs page <out.png> <url-or-file> [width height]    screenshot of a page
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createRequire } from "node:module";

const { chromium } = createRequire("D:/Pi/pi-gui/package.json")("playwright");

const [mode, out, ...rest] = process.argv.slice(2);
const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const pct = (a, p) => a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)];
const stats = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  return { n: a.length, median: pct(a, 50), p95: pct(a, 95), max: a[a.length - 1] };
};

async function shot(html, url, width = 1100, height = 200) {
  const browser = await chromium.launch({ channel: "msedge" });
  const page = await browser.newPage({ viewport: { width, height } });
  if (html) await page.setContent(html);
  else await page.goto(url);
  await page.screenshot({ path: out, fullPage: true });
  await browser.close();
}

if (mode === "terminal") {
  const [log, , ...cmd] = rest;
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8", shell: true });
  const text = `$ ${cmd.join(" ")}\n${r.stdout}${r.stderr}\n[exit ${r.status}]`;
  writeFileSync(log, text);
  await shot(
    `<body style="margin:0;background:#111;color:#ddd;font:14px/1.4 Consolas,monospace"><pre style="margin:16px;white-space:pre-wrap">${esc(text)}</pre></body>`,
  );
  process.exitCode = r.status ?? 1;
} else if (mode === "chart") {
  const rows = rest.map((f, i) => [
    i ? "after" : "before",
    stats(JSON.parse(readFileSync(f, "utf8"))),
  ]);
  const keys = ["median", "p95", "max"];
  const top = Math.max(...rows.flatMap(([, s]) => keys.map((k) => s[k]))) || 1;
  const bar = (v, c) =>
    `<div style="background:${c};width:${(v / top) * 600}px;height:18px"></div>`;
  const body = keys
    .map(
      (k) =>
        `<h3>${k} (ms)</h3>` +
        rows
          .map(
            ([name, s], i) =>
              `<div style="display:flex;gap:8px;align-items:center"><span style="width:60px">${name}</span>${bar(s[k], i ? "#2a9d5c" : "#c0504d")}<span>${s[k]} (n=${s.n})</span></div>`,
          )
          .join(""),
    )
    .join("");
  await shot(
    `<body style="font:14px sans-serif;margin:16px;width:900px">${body}</body>`,
    null,
    940,
  );
} else if (mode === "page") {
  const [target, w, h] = rest;
  await shot(
    null,
    /^https?:|^file:/.test(target) ? target : pathToFileURL(resolve(target)).href,
    +w || 1280,
    +h || 800,
  );
} else {
  console.error("mode: terminal | chart | page");
  process.exitCode = 2;
}
