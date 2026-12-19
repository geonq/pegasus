// Builds tests/fixtures/sessions from real pi session files: node make-sessions.mjs <sessions-root>
// Each output file is a slice of one source file (header, the first lines, and every line holding
// a number JSON.stringify prints specially), with secrets redacted and long strings shortened.
// Every output line is still JSON.stringify of a parsed entry, which is what pi writes.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.argv[2];
if (!root) throw new Error("usage: node make-sessions.mjs <sessions-root>");
const out = join(dirname(fileURLToPath(import.meta.url)), "sessions");
const HEAD_LINES = 20;
const MAX_STRING = 400;
const SPECIAL_NUMBER = /[:,[](-?\d+(\.\d+)?e[+-]\d+|-?\d{16,})[,\]}]/;
const SECRET_KEY =
  /^(api[-_]?key|authorization|token|access[-_]?token|refresh[-_]?token|password|secret|cookie|signature|thinkingSignature|encrypted_content)$/i;
const SECRET_TEXT = [
  /\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
  /\b(ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];

const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name.endsWith(".jsonl")) files.push(path);
  }
};
walk(root);

const shorten = (s) => {
  const chars = Array.from(s);
  return chars.length > MAX_STRING ? chars.slice(0, MAX_STRING).join("") : s;
};
const redactText = (s) =>
  SECRET_TEXT.reduce((acc, re) => acc.replace(re, "[redacted]"), shorten(s));
const redact = (value, key) => {
  if (typeof value === "string")
    return key && SECRET_KEY.test(key) ? "[redacted]" : redactText(value);
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === "object") {
    const copy = {};
    for (const [k, v] of Object.entries(value)) copy[redactText(k)] = redact(v, k);
    return copy;
  }
  return value;
};

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
let total = 0;
for (const file of files.sort()) {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const kept = lines.filter((line, i) => i < HEAD_LINES || SPECIAL_NUMBER.test(line));
  const text = kept.map((line) => `${JSON.stringify(redact(JSON.parse(line)))}\n`).join("");
  writeFileSync(join(out, basename(file)), text);
  total += kept.length;
}
console.log(`${files.length} files, ${total} entries -> ${out}`);
