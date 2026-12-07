import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Every rule here is a bug that shipped once. Each names the commit that fixed it and says how
// to write the code instead. Add a rule when a fix shows a pattern a parser can see; `node
// scripts/garden.mjs` lists recent fix clusters that have no rule yet.

const callName = (node) =>
  ts.isIdentifier(node.expression)
    ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : undefined;
const stringArg = (node, index) => {
  const arg = node.arguments[index];
  return arg && ts.isStringLiteralLike(arg) ? arg.text : undefined;
};

/** A template literal that joins a PATH-like list with ":" (only correct on POSIX). */
function joinsPathListWithColon(node) {
  if (!ts.isTemplateExpression(node)) return false;
  const separators = [
    node.head.text,
    ...node.templateSpans.slice(0, -1).map((s) => s.literal.text),
  ];
  if (!separators.some((text) => text.endsWith(":") && !text.endsWith("://"))) return false;
  const parent = node.parent;
  const target =
    parent && ts.isBinaryExpression(parent) && parent.right === node
      ? parent.left.getText()
      : parent && ts.isPropertyAssignment(parent)
        ? parent.name.getText().replace(/["']/g, "")
        : "";
  return /(^|\.)PATH$/.test(target) || /process\.env\.PATH\b/.test(node.getText());
}

export const rules = [
  {
    id: "os-devnull",
    origin: "ef07f18d",
    message:
      'os.devNull is "\\\\.\\nul" on Windows, which git and most CLIs reject as a path. Pass the literal "/dev/null" to git (Git for Windows maps it), or open a real empty file.',
    test: (node) =>
      ts.isImportDeclaration(node) &&
      ["node:os", "os"].includes(node.moduleSpecifier.text) &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings) &&
      node.importClause.namedBindings.elements.some(
        (element) => (element.propertyName ?? element.name).text === "devNull",
      ),
  },
  {
    id: "path-list-colon",
    origin: "2fe8221c",
    message:
      'PATH-style lists are ";"-separated on Windows. Join with path.delimiter: `${dir}${delimiter}${process.env.PATH ?? ""}` (import { delimiter } from "node:path").',
    test: joinsPathListWithColon,
  },
  {
    id: "posix-shell-spawn",
    origin: "2fe8221c",
    message:
      'Windows has no "bash"/"sh" on PATH. Run getShellConfig().shell from @earendil-works/pi-coding-agent, or spawn the tool directly with an argument array.',
    test: (node) =>
      ts.isCallExpression(node) &&
      ["execFile", "execFileSync", "spawn", "spawnSync"].includes(callName(node)) &&
      ["bash", "sh"].includes(stringArg(node, 0)),
  },
  {
    id: "native-theme-updated",
    origin: "bb96ce65",
    message:
      'Windows does not emit nativeTheme "updated" when the app sets themeSource itself, so listeners miss the app\'s own theme switches. Subscribe with themeManager.onChange(listener) (electron/platform/theme-manager.ts).',
    allow: ["apps/desktop/electron/platform/theme-manager.ts"],
    test: (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "on" &&
      node.expression.expression.getText() === "nativeTheme" &&
      stringArg(node, 0) === "updated",
  },
  {
    id: "buffer-self-concat",
    origin: "923644b0",
    message:
      "`x = Buffer.concat([x, chunk])` copies everything pending on every chunk: quadratic, and a multi-MB frame froze the Electron main thread. Keep a chunk list and concat once a whole frame has arrived, or grow a buffer by doubling (HostClient.reserve in packages/host-protocol).",
    test: (node) => {
      if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
        return false;
      const target = node.left.getText();
      let found = false;
      (function visit(child) {
        if (
          ts.isCallExpression(child) &&
          child.expression.getText() === "Buffer.concat" &&
          child.arguments[0] &&
          ts.isArrayLiteralExpression(child.arguments[0]) &&
          child.arguments[0].elements[0]?.getText() === target
        )
          found = true;
        else ts.forEachChild(child, visit);
      })(node.right);
      return found;
    },
  },
];

export function bugRuleErrors(text, filename) {
  const source = ts.createSourceFile(
    filename,
    text,
    ts.ScriptTarget.Latest,
    true,
    filename.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const active = rules.filter((rule) => !rule.allow?.includes(filename));
  const errors = [];
  (function visit(node) {
    for (const rule of active) {
      if (rule.test(node)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart());
        errors.push(`${filename}:${line + 1}: [${rule.id}, see ${rule.origin}] ${rule.message}`);
      }
    }
    ts.forEachChild(node, visit);
  })(source);
  return errors;
}

export function checkBugRules(root) {
  const files = execFileSync(
    "git",
    [
      "ls-files",
      "--",
      "apps/desktop/electron",
      "apps/desktop/src",
      "apps/desktop/tests",
      "apps/desktop/scripts",
      "packages/*/src",
      "packages/*/test",
      "examples/desktop-extensions",
      "scripts",
    ],
    { cwd: root, encoding: "utf8", windowsHide: true },
  )
    .split("\n")
    .filter((file) => /\.(?:[cm]?[jt]sx?)$/.test(file) && !file.includes("/vendor/"));
  return files.flatMap((file) => bugRuleErrors(readFileSync(resolve(root, file), "utf8"), file));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkBugRules(process.cwd());
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else console.log(`Bug rules passed (${rules.length} rules).`);
}
