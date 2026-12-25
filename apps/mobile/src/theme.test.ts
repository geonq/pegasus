import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { themeTokensFor } from "../../desktop/contracts/theme.ts";

const sourceRoot = dirname(fileURLToPath(import.meta.url));
const themeSource = readFileSync(join(sourceRoot, "theme.ts"), "utf8");

type Color = { readonly r: number; readonly g: number; readonly b: number; readonly a: number };

function objectBlock(source: string, marker: string): string {
  const markerAt = source.indexOf(marker);
  assert.notEqual(markerAt, -1, `Missing object marker: ${marker}`);
  const openAt = source.indexOf("{", markerAt + marker.length);
  assert.notEqual(openAt, -1, `Missing object body: ${marker}`);

  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = openAt; index < source.length; index += 1) {
    const current = source[index];
    const next = source[index + 1];
    if (current === undefined) break;

    if (lineComment) {
      if (current === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (current === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (current === "\\") escaped = true;
      else if (current === quote) quote = null;
      continue;
    }
    if (current === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (current === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (current === "'" || current === '"' || current === "`") {
      quote = current;
      continue;
    }
    if (current === "{") depth += 1;
    else if (current === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openAt, index + 1);
    }
  }
  assert.fail(`Unclosed object: ${marker}`);
}

function stringProperty(source: string, name: string): string {
  const match = new RegExp(`(?:^|\\n)\\s*${name}:\\s*([\"'])([^\"']+)\\1`, "u").exec(source);
  assert.ok(match, `Missing string property: ${name}`);
  return match[2]!;
}

function parseColor(value: string): Color {
  const hex = /^#([\da-f]{6})$/iu.exec(value);
  if (hex) {
    const number = Number.parseInt(hex[1]!, 16);
    return {
      r: (number >> 16) & 255,
      g: (number >> 8) & 255,
      b: number & 255,
      a: 1,
    };
  }
  const rgba =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(\d*\.?\d+))?\s*\)$/iu.exec(
      value,
    );
  assert.ok(rgba, `Unsupported color token: ${value}`);
  return {
    r: Number(rgba[1]),
    g: Number(rgba[2]),
    b: Number(rgba[3]),
    a: rgba[4] === undefined ? 1 : Number(rgba[4]),
  };
}

function composite(foreground: Color, background: Color): Color {
  const alpha = foreground.a + background.a * (1 - foreground.a);
  const channel = (front: number, back: number) =>
    (front * foreground.a + back * background.a * (1 - foreground.a)) / alpha;
  return {
    r: channel(foreground.r, background.r),
    g: channel(foreground.g, background.g),
    b: channel(foreground.b, background.b),
    a: alpha,
  };
}

function luminance(color: Color): number {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b);
}

function contrast(first: Color, second: Color): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function assertContrast(foreground: Color, background: Color, minimum: number, label: string) {
  const ratio = contrast(foreground, background);
  assert.ok(ratio >= minimum, `${label}: ${ratio.toFixed(2)}:1, expected at least ${minimum}:1`);
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx|js|jsx)$/u.test(entry.name) ? [path] : [];
  });
}

function glassAtLimit(scheme: "light" | "dark"): Color {
  const block = objectBlock(objectBlock(themeSource, "export const material ="), `${scheme}:`);
  return composite(
    parseColor(stringProperty(block, "fill")),
    parseColor(stringProperty(block, "limit")),
  );
}

test("the light sheet's dimming leaves the page brighter than the glass limit", () => {
  const block = objectBlock(objectBlock(themeSource, "export const material ="), "light:");
  const light = objectBlock(themeSource, "const light: Palette =");
  const dimmed = composite(
    parseColor(stringProperty(block, "scrim")),
    parseColor(stringProperty(light, "background")),
  );
  assert.ok(dimmed.r > parseColor(stringProperty(block, "limit")).r);
});

test("text on a card inside a glass sheet stays readable over any content", () => {
  for (const scheme of ["light", "dark"] as const) {
    const block = objectBlock(themeSource, `const ${scheme}: Palette =`);
    const card = composite(
      parseColor(stringProperty(block, "overlaySubtle")),
      glassAtLimit(scheme),
    );
    for (const token of ["text", "textMuted", "accentText", "dangerText", "warningText"])
      assertContrast(
        parseColor(stringProperty(block, token)),
        card,
        4.5,
        `${scheme} ${token} on a glass card`,
      );
  }
});

test("light text stays readable on the glass over dark content", () => {
  const light = objectBlock(themeSource, "const light: Palette =");
  for (const token of [
    "text",
    "textStrong",
    "textMuted",
    "accentText",
    "dangerText",
    "warningText",
  ])
    assertContrast(
      parseColor(stringProperty(light, token)),
      glassAtLimit("light"),
      4.5,
      `light ${token} on glass`,
    );
});

test("dark text, semantic inks and code syntax meet contrast minimums", () => {
  const dark = objectBlock(themeSource, "const dark: Palette =");
  const paletteColor = (name: string) => parseColor(stringProperty(dark, name));
  const backgrounds: readonly [string, Color][] = [
    ["background", paletteColor("background")],
    ["surface", paletteColor("surface")],
    ["surfaceRaised", paletteColor("surfaceRaised")],
    ["surfaceElevated", paletteColor("surfaceElevated")],
    ["userBubble", paletteColor("userBubble")],
    ["codeBlock", paletteColor("codeBlock")],
    ["codeInline", composite(paletteColor("codeInline"), paletteColor("background"))],
    ["glass over bright content", glassAtLimit("dark")],
  ];

  for (const [name, background] of backgrounds) {
    for (const token of [
      "text",
      "textStrong",
      "textMuted",
      "accentText",
      "success",
      "danger",
      "warning",
    ]) {
      assertContrast(paletteColor(token), background, 4.5, `${token} on ${name}`);
    }
    assertContrast(paletteColor("textSoft"), background, 3, `textSoft on ${name}`);
    // lineStrong draws rules and borders on opaque surfaces only; on the glass the sheet's grab
    // handle uses textSoft, checked against the glass by the line above.
    if (!name.startsWith("glass"))
      assertContrast(paletteColor("lineStrong"), background, 3, `lineStrong on ${name}`);
  }

  assertContrast(
    paletteColor("onAccent"),
    paletteColor("accent"),
    4.5,
    "button ink on accent fill",
  );
  assertContrast(
    paletteColor("onPrimary"),
    paletteColor("primaryFill"),
    4.5,
    "button ink on primary fill",
  );
  assertContrast(
    paletteColor("onPrimaryDisabled"),
    paletteColor("primaryDisabledFill"),
    3,
    "disabled button ink on fill",
  );

  const tintedCases: readonly [string, string, string, Color][] = [
    ["accentText", "accentTint", "surface", paletteColor("accentText")],
    ["successText", "successTint", "codeBlock", paletteColor("successText")],
    ["dangerText", "dangerTint", "codeBlock", paletteColor("dangerText")],
    ["warningText", "warningTint", "surface", paletteColor("warningText")],
  ];
  for (const [inkName, tintName, baseName, ink] of tintedCases) {
    const fill = composite(paletteColor(tintName), paletteColor(baseName));
    assertContrast(ink, fill, 4.5, `${inkName} on ${tintName} over ${baseName}`);
  }

  const syntax = objectBlock(dark, "codeSyntax:");
  for (const [, token, value] of syntax.matchAll(/^\s*(\w+):\s*"([^"]+)"/gmu)) {
    assertContrast(parseColor(value!), paletteColor("codeBlock"), 4.5, `codeSyntax.${token}`);
  }

  const admonitions = objectBlock(dark, "admonitions:");
  const alerts = [
    ...admonitions.matchAll(
      /(\w+):\s*\{\s*color:\s*"([^"]+)",\s*backgroundColor:\s*"([^"]+)"\s*\}/gu,
    ),
  ];
  assert.equal(alerts.length, 5, "All GitHub alert colors should be included");
  for (const [, name, ink, tint] of alerts) {
    assertContrast(
      parseColor(ink!),
      composite(parseColor(tint!), paletteColor("surface")),
      4.5,
      `admonitions.${name}`,
    );
  }

  const material = objectBlock(themeSource, "export const material =");
  const darkMaterial = objectBlock(material, "dark:");
  const fill = parseColor(stringProperty(darkMaterial, "fill"));
  assert.ok(fill.a <= 0.3, `the glass tint should let the blur show, got ${fill.a.toFixed(2)}`);
  const floatFill = composite(fill, paletteColor("background"));
  assertContrast(
    composite(parseColor(stringProperty(darkMaterial, "border")), floatFill),
    floatFill,
    3,
    "dark glass border",
  );
});

const MIRRORS: Readonly<Record<string, `--${string}`>> = {
  background: "--main",
  surface: "--surface-muted",
  line: "--line",
  text: "--text",
  textMuted: "--muted",
  accent: "--accent",
  accentText: "--link",
  success: "--success",
  danger: "--error",
  warning: "--warning",
  userBubble: "--surface-muted",
  window: "--window",
  sidebar: "--sidebar",
  surfaceElevated: "--surface",
  lineStrong: "--line-strong",
  textStrong: "--text-strong",
  textMutedStrong: "--muted-strong",
  textSoft: "--muted-soft",
  primaryFill: "--button-primary-bg",
  onPrimary: "--button-primary-ink",
  primaryDisabledFill: "--button-primary-disabled-bg",
  onPrimaryDisabled: "--button-primary-disabled-ink",
  dangerText: "--error-ink",
  successText: "--success-ink",
  warningText: "--warning-ink",
  scrim: "--scrim",
  codeInline: "--code-inline-bg",
};

const LIFTED: Readonly<Record<string, ReadonlySet<string>>> = {
  light: new Set(),
  dark: new Set(["textMuted", "accentText", "danger", "warning", "lineStrong"]),
};

const canonical = (value: string) => {
  const color = parseColor(value);
  return `${color.r},${color.g},${color.b},${color.a}`;
};

test("palette mirrors the desktop's default theme in light and dark", () => {
  for (const scheme of ["light", "dark"] as const) {
    const block = objectBlock(themeSource, `const ${scheme}: Palette =`);
    const desktop = themeTokensFor("default", scheme);
    for (const [key, token] of Object.entries(MIRRORS)) {
      if (LIFTED[scheme]!.has(key)) continue;
      assert.equal(
        canonical(stringProperty(block, key)),
        canonical(desktop[token]!),
        `${scheme} ${key} should equal desktop ${token} ${desktop[token]}`,
      );
    }
  }
});

test("mobile source uses shared theme tokens for colors and dark native controls", () => {
  const files = sourceFiles(sourceRoot).filter(
    (path) =>
      !["theme.ts", "theme.test.ts"].includes(relative(sourceRoot, path).replaceAll("\\", "/")),
  );
  assert.ok(files.length > 0, "Expected mobile source files to scan");

  const inputs: string[] = [];
  const rawColor = /#[\da-f]{3,8}\b|\brgba?\s*\(|["'](?:white|black)["']/iu;
  for (const path of files) {
    const source = readFileSync(path, "utf8");
    const location = relative(sourceRoot, path).replaceAll("\\", "/");
    assert.doesNotMatch(source, rawColor, `${location} should use theme.ts for colors`);
    inputs.push(...[...source.matchAll(/<TextInput\b[^>]*\/>/gu)].map(([input]) => input));
  }

  assert.ok(inputs.length > 0, "Expected TextInput components to check");
  for (const input of inputs) {
    assert.match(input, /keyboardAppearance=\{scheme === "dark" \? "dark" : "light"\}/u);
  }

  const app = readFileSync(join(sourceRoot, "App.tsx"), "utf8");
  assert.match(app, /barStyle=\{scheme === "dark" \? "light-content" : "dark-content"\}/u);
});
