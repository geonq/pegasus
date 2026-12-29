/** The brand marks in assets/providers (scripts/make-provider-icons.mjs). */
export type ProviderMark = "claude" | "openai" | "gemini" | "deepseek" | "zai" | "openscale";

/**
 * The desktop ProviderIcon's matching rules (apps/desktop/src/ui/icons.tsx), in the same order:
 * the model id decides first for DeepSeek and Z.ai (they also run through other providers), then
 * the provider id. Null means the generic model glyph.
 */
export function providerMark(providerId: string, modelId?: string): ProviderMark | null {
  const id = modelId ?? providerId;
  if (/^deepseek\//i.test(id)) return "deepseek";
  if (/^(z-ai\/|glm)/i.test(id)) return "zai";
  if (/^openscale\d*$/i.test(providerId)) return "openscale";
  if (/claude|anthropic/i.test(providerId)) return "claude";
  if (/openai|codex|gpt/i.test(providerId)) return "openai";
  if (/antigravity|gemini|google/i.test(providerId)) return "gemini";
  return null;
}
