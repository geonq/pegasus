// Rasterises the desktop's provider marks (apps/desktop/src/ui/icons.tsx ProviderIcon) to white PNGs
// at 16 pt @1x/@2x/@3x for <Image tintColor>, so the phone needs no react-native-svg.
// Run from anywhere: node apps/mobile/scripts/make-provider-icons.mjs
// sharp comes from the desktop workspace's node_modules; it is a build-time tool, not an app dependency.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const mobile = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktopUi = join(mobile, "..", "desktop", "src", "ui");
const sources = [
  readFileSync(join(desktopUi, "icons.tsx"), "utf8"),
  readFileSync(join(desktopUi, "model-brand-paths.ts"), "utf8"),
].join("\n");

function path(name) {
  const match = new RegExp(`${name}\\s*=\\s*"([^"]+)"`, "u").exec(sources);
  if (!match) throw new Error(`${name} not found in the desktop sources`);
  return match[1];
}

const filled = (d) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#fff" fill-rule="evenodd" d="${d}"/></svg>`;
const icons = {
  claude: filled(path("CLAUDE_PATH")),
  openai: filled(path("OPENAI_PATH")),
  gemini: filled(path("GEMINI_PATH")),
  deepseek: filled(path("DEEPSEEK_PATH")),
  zai: filled(path("ZAI_PATH")),
  // The desktop draws openscale inline: three nested squares, stroke 2.6 on a 32 box.
  openscale:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none" stroke="#fff" stroke-width="2.6"><rect x="5.5" y="5.5" width="21" height="21"/><rect x="5.5" y="12.5" width="14" height="14"/><rect x="5.5" y="19.5" width="7" height="7"/></svg>',
};

const out = join(mobile, "assets", "providers");
mkdirSync(out, { recursive: true });
const POINTS = 16;
for (const [name, svg] of Object.entries(icons)) {
  for (const scale of [1, 2, 3]) {
    const px = POINTS * scale;
    const file = join(out, scale === 1 ? `${name}.png` : `${name}@${scale}x.png`);
    // Rendered at high density then downsampled, so small sizes keep smooth edges.
    await sharp(Buffer.from(svg), { density: 72 * 8 * scale })
      .resize(px, px)
      .png({ compressionLevel: 9 })
      .toFile(file);
    const { width, height, channels } = await sharp(file).metadata();
    if (width !== px || height !== px || channels !== 4) throw new Error(`${file}: bad output`);
  }
  console.log(`${name}: ${POINTS}/${POINTS * 2}/${POINTS * 3} px`);
}
