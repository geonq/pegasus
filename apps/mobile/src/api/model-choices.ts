export interface RuntimeModel {
  readonly providerId: string;
  readonly providerName: string;
  readonly modelId: string;
  readonly label: string;
  readonly available: boolean;
  readonly listed: boolean;
  readonly thinkingLevels: readonly string[];
  readonly supportsImages: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

const CLAUDE = /^claude-(?:opus|sonnet|haiku|fable)-/;

const withoutBrand = (text: string) =>
  text
    .replace(/\(Claude Code\)/i, "")
    .replace(/\b(Claude Code|Claude|OpenAI|Codex|GPT)\b[\s-]*/gi, "")
    .trim();

const KNOWN_MODEL_TOKENS: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  deepseek: "DeepSeek",
  gemini: "Gemini",
  glm: "GLM",
  gpt: "GPT",
  kimi: "Kimi",
  llama: "Llama",
  minimax: "MiniMax",
  mistral: "Mistral",
  qwen: "Qwen",
};

function formatModelToken(token: string): string {
  const known = KNOWN_MODEL_TOKENS[token.toLowerCase()];
  if (known) return known;
  if (/^[a-z]\d+(?:\.\d+)*$/i.test(token)) return token.toUpperCase();
  if (/^\d+(?:\.\d+)*$/.test(token)) return token;
  return `${token.charAt(0).toUpperCase()}${token.slice(1).toLowerCase()}`;
}

export function humanizeModelId(raw: string): string {
  const leaf = raw.slice(raw.lastIndexOf("/") + 1);
  return leaf
    .replace(/-(\d+)-(\d+)(?=-|$)/g, " $1.$2")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(formatModelToken)
    .join(" ")
    .replace(/^GPT (\d)/, "GPT-$1");
}

function isRawModelIdentifier(value: string, modelId: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed === modelId) return /[/_-]/.test(trimmed);
  return !/\s/.test(trimmed) && /[/_-]/.test(trimmed);
}

export function modelLabel(modelId: string, fallback = modelId): string {
  const match =
    /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[-.](\d{1,3}))?(?:-\d{8})?(?:\[1m\])?$/.exec(
      modelId,
    );
  if (match) {
    const family = match[1]!;
    const version = [match[2], match[3]].filter(Boolean).join(".");
    const context = /\b1M context\b|\[1m\]/i.test(`${modelId} ${fallback}`) ? " (1M context)" : "";
    return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${version}${context}`;
  }
  const readable = isRawModelIdentifier(fallback, modelId)
    ? humanizeModelId(fallback.trim() || modelId)
    : fallback;
  return withoutBrand(readable) || readable;
}

export function providerTitle(providerId: string, name: string): string {
  if (providerId === "antigravity") return "Antigravity";
  const openscale = /^openscale(\d*)$/i.exec(providerId);
  if (openscale) return openscale[1] ? `OpenScale ${openscale[1]}` : "OpenScale";
  const title = withoutBrand(name).replace(/^[\s·:-]+/, "") || name;
  return title.charAt(0).toLocaleUpperCase() + title.slice(1);
}

function modelFamily(modelId: string): { family: string; version: number[] } {
  const id = CLAUDE.test(modelId) ? modelId.replace(/\[1m\]$/, "").replace(/-\d{8}$/, "") : modelId;
  const version: number[] = [];
  const family: string[] = [];
  for (const token of id.split(/[-_]/)) {
    const match = /^v?(\d{1,2}(?:\.\d{1,2})*)$/.exec(token);
    if (match) version.push(...match[1]!.split(".").map(Number));
    else family.push(token);
  }
  return { family: family.join("-"), version };
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

const familyKey = (providerId: string, modelId: string) =>
  `${providerId}\u0000${modelFamily(modelId).family}`;

function providerRanks(value: unknown): Map<string, number> {
  const ranks = new Map<string, number>();
  for (const raw of Array.isArray(value) ? value : []) {
    if (!isRecord(raw)) continue;
    const id = str(raw.id);
    if (!id) continue;
    const major = id === "openai" || id === "openai-codex" || id === "anthropic";
    ranks.set(id, raw.hasAuth === true ? 0 : major ? 1 : raw.oauthSupported === true ? 2 : 3);
  }
  return ranks;
}

export function runtimeModels(runtime: unknown): RuntimeModel[] {
  if (!isRecord(runtime) || !Array.isArray(runtime.models)) return [];
  const models: RuntimeModel[] = [];
  const fullNames = new Map<RuntimeModel, string>();
  for (const raw of runtime.models) {
    if (!isRecord(raw) || raw.available !== true) continue;
    const providerId = str(raw.providerId);
    const modelId = str(raw.modelId);
    if (!providerId || !modelId) continue;
    const providerName = str(raw.providerName) ?? providerId;
    const label = str(raw.label) ?? modelId;
    const model: RuntimeModel = {
      providerId,
      providerName: providerTitle(providerId, providerName),
      modelId,
      label: modelLabel(modelId, label),
      available: true,
      listed: false,
      thinkingLevels: strings(raw.thinkingLevels),
      supportsImages: raw.supportsImages === true,
    };
    models.push(model);
    fullNames.set(model, `${providerName} ${label}`);
  }

  const newest = new Map<string, RuntimeModel>();
  for (const model of models) {
    const key = familyKey(model.providerId, model.modelId);
    const current = newest.get(key);
    if (
      !current ||
      compareVersions(modelFamily(model.modelId).version, modelFamily(current.modelId).version) > 0
    )
      newest.set(key, model);
  }

  const patterns = strings(isRecord(runtime.settings) && runtime.settings.enabledModelPatterns);
  const enabled = new Set(patterns);
  const enabledFamilies = new Set(
    patterns.map((pattern) => {
      const separator = pattern.indexOf("/");
      return separator < 0
        ? pattern
        : familyKey(pattern.slice(0, separator), pattern.slice(separator + 1));
    }),
  );
  const listed = new Set<RuntimeModel>();
  for (const model of models) {
    const key = familyKey(model.providerId, model.modelId);
    if (
      patterns.length === 0 ||
      enabled.has(`${model.providerId}/${model.modelId}`) ||
      (CLAUDE.test(model.modelId) && enabledFamilies.has(key))
    )
      listed.add(newest.get(key) ?? model);
  }

  const ranks = providerRanks(runtime.providers);
  const rank = (model: RuntimeModel) => ranks.get(model.providerId) ?? 99;
  return models
    .sort(
      (left, right) =>
        rank(left) - rank(right) || fullNames.get(left)!.localeCompare(fullNames.get(right)!),
    )
    .map((model) => ({ ...model, listed: listed.has(model) }));
}

export interface ModelMenuItem {
  readonly id: string;
  readonly label: string;
  readonly provider: { readonly providerId: string; readonly modelId: string };
  readonly selected: boolean;
  readonly onPress: () => void;
}

export function modelMenu(
  models: readonly RuntimeModel[],
  selected: { readonly providerId?: string | undefined; readonly modelId?: string | undefined },
  onPick: (model: RuntimeModel) => void,
): { title: string; items: ModelMenuItem[] }[] {
  const sections = new Map<string, { title: string; items: ModelMenuItem[] }>();
  for (const model of models) {
    if (!model.listed) continue;
    const section = sections.get(model.providerId) ?? { title: model.providerName, items: [] };
    sections.set(model.providerId, section);
    const isSelected =
      model.providerId === selected.providerId && model.modelId === selected.modelId;
    section.items.push({
      id: `model:${model.providerId}/${model.modelId}`,
      label: model.label,
      provider: { providerId: model.providerId, modelId: model.modelId },
      selected: isSelected,
      onPress: () => {
        if (!isSelected) onPick(model);
      },
    });
  }
  return [...sections.values()];
}
