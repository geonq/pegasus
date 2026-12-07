import assert from "node:assert/strict";
import { test } from "node:test";
import { bugRuleErrors, checkBugRules, rules } from "./check-bug-rules.mjs";

// Each `bad` snippet is the shipped code before the fix commit the rule names, copied verbatim.
const cases = {
  "os-devnull": {
    bad: `import { devNull, tmpdir } from "node:os";\nconst f = () => devNull;`,
    good: `import { tmpdir } from "node:os";\nconst f = () => "/dev/null";`,
  },
  "path-list-colon": {
    bad: 'process.env.PATH = `${bin}:${previousPath ?? ""}`;\nconst e = { PATH: `${bin}:${process.env.PATH ?? ""}` };',
    good: 'process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;\nconst u = `http://${host}:${port}`;',
  },
  "posix-shell-spawn": {
    bad: 'execFileSync("bash", [verifier, "--normalize-debian-version", version], {});',
    good: 'execFileSync(getShellConfig().shell, [verifier], {}); execFile("git", ["status"]);',
  },
  "native-theme-updated": {
    bad: 'nativeTheme.on("updated", refreshWindowBackgrounds);',
    good: "themeManager.onChange(refreshWindowBackgrounds);",
  },
  "buffer-self-concat": {
    bad: "this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);\nbuffer = Buffer.concat([buffer, chunk]);",
    good: "chunks.push(chunk); const all = Buffer.concat(chunks, size);",
  },
};

test("every rule has a case, names its fix commit and says how to fix", () => {
  assert.deepEqual(rules.map((rule) => rule.id).sort(), Object.keys(cases).sort());
  for (const rule of rules) {
    assert.match(rule.origin, /^[0-9a-f]{8}$/);
    assert.ok(rule.message.length > 40, `${rule.id} explains the fix`);
  }
});

for (const [id, { bad, good }] of Object.entries(cases)) {
  test(`${id}: fails on the pre-fix code, passes on the fixed code`, () => {
    const errors = bugRuleErrors(bad, "old.ts").filter((error) => error.includes(`[${id},`));
    assert.ok(errors.length >= 1, `${id} must flag:\n${bad}`);
    assert.deepEqual(bugRuleErrors(good, "new.ts"), []);
  });
}

test("theme-manager.ts may own the nativeTheme listener", () =>
  assert.deepEqual(
    bugRuleErrors(
      'nativeTheme.on("updated", () => {});',
      "apps/desktop/electron/platform/theme-manager.ts",
    ),
    [],
  ));

test("the repository follows every bug rule", () =>
  assert.deepEqual(checkBugRules(process.cwd()), []));
