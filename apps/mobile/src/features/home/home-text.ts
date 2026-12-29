/** Text for the home rows, pure so node can test it. */

/** A chat title as one clean line: no markdown marks, backticks, links or line breaks. */
export function cleanTitle(raw: string): string {
  const text = raw
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/^\s{0,3}(#{1,6}|[-*>]|\d+\.)\s+/gmu, "")
    .replace(/[`*_~]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return text || "Untitled chat";
}

/** A preview as one clean line. */
export function cleanPreview(raw: string): string {
  const text = raw.replace(/\s+/gu, " ").trim();
  const clean = text === "" ? "" : cleanTitle(text);
  return clean === "Untitled chat" ? "" : clean;
}

/** "2 need you · 1 working", or null when calm. */
export function homeSummary(needs: number, working: number): string | null {
  const parts: string[] = [];
  if (needs > 0) parts.push(`${needs} ${needs === 1 ? "needs" : "need"} you`);
  if (working > 0) parts.push(`${working} working`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** How long a run has gone: "40s", "4m", "1h 12m"; empty for a bad or future start. */
export function elapsed(sinceIso: string | undefined, nowMs: number): string {
  const since = sinceIso ? Date.parse(sinceIso) : Number.NaN;
  if (Number.isNaN(since) || since > nowMs) return "";
  const seconds = Math.floor((nowMs - since) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

const KNOWN_MODEL_TOKENS: Readonly<Record<string, string>> = {
  deepseek: "DeepSeek",
  glm: "GLM",
  gpt: "GPT",
  kimi: "Kimi",
  llama: "Llama",
  minimax: "MiniMax",
  mistral: "Mistral",
  qwen: "Qwen",
};

/**
 * A model's short name for a row: the PC's label when the project's runtime is loaded, else the id
 * made readable ("claude-opus-5-5" -> "Opus 5.5"), with the provider's family dropped either way
 * because the row has no room for it.
 */
export function modelName(
  modelId: string | undefined,
  labels: ReadonlyMap<string, string> = new Map(),
): string {
  if (!modelId) return "";
  const label = labels.get(modelId);
  if (label) return label.replace(/^(Claude|Gemini)\s+/u, "");
  const leaf = modelId.slice(modelId.lastIndexOf("/") + 1);
  const words = leaf
    .replace(/^(claude|gemini)-/iu, "")
    .replace(/-(\d+)-(\d+)(?=-|$)/gu, " $1.$2")
    .split(/[-_\s]+/)
    .filter(Boolean);
  return words
    .map((word) => {
      const known = KNOWN_MODEL_TOKENS[word.toLowerCase()];
      if (known) return known;
      if (/^[a-z]\d+(?:\.\d+)*$/iu.test(word)) return word.toUpperCase();
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ")
    .replace(/^GPT (\d)/u, "GPT-$1");
}

/** "Offline · last update 9:38" style clock time for the header. */
export function clockTime(ms: number): string {
  const date = new Date(ms);
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** The address without its scheme, which tells the owner nothing. */
export function shortAddress(url: string): string {
  return url.replace(/^https?:\/\//u, "").replace(/\/$/u, "");
}
