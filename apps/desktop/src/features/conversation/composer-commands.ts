import { resolveRuntimeCommands } from "../../../contracts/composer-commands";
import type {
  RuntimeCommandRecord,
  RuntimeProviderRecord,
  RuntimeSettingsSnapshot,
  RuntimeSnapshot,
} from "@pi-gui/session-driver/runtime-types";
import type { ExtensionCommandCompatibilityRecord } from "../../../contracts/desktop-state";
import { titleCase } from "../../lib/string-utils";

export type ComposerSlashCommandKind =
  | "runtime"
  | "model"
  | "thinking"
  | "tree"
  | "status"
  | "session"
  | "reload"
  | "compact"
  | "name"
  | "login"
  | "logout"
  | "settings"
  | "scoped-models";

export interface ComposerSlashCommand {
  readonly id: string;
  readonly kind: ComposerSlashCommandKind;
  readonly command: string;
  readonly template: string;
  readonly title: string;
  readonly description: string;
  readonly submitMode?: "immediate" | "prefill" | "pick-option";
  readonly section: "runtime" | "host";
  readonly runtimeCommand?: RuntimeCommandRecord;
  readonly sourceLabel?: string;
  readonly compatibility?: ExtensionCommandCompatibilityRecord;
}

export interface ComposerSlashCommandSection {
  readonly id: "runtime" | "host";
  readonly title?: string;
  readonly items: readonly ComposerSlashCommand[];
}

export interface ComposerSlashOption {
  readonly value: string;
  readonly label: string;
  readonly description: string;
}

export interface ComposerSlashOptionEmptyState {
  readonly title: string;
  readonly description: string;
}

export interface ComposerModelOption extends ComposerSlashOption {
  readonly providerId: string;
  readonly modelId: string;
}

export interface ComposerProviderOption extends ComposerSlashOption {
  readonly providerId: string;
}

export const MODEL_OPTIONS_EMPTY_TITLE = "No models available";
export const MODEL_OPTIONS_EMPTY_DESCRIPTION =
  "Open Settings to enable a model or log in to a provider.";

const HOST_ACTION_SLASH_COMMANDS: readonly ComposerSlashCommand[] = [
  {
    id: "host:model",
    kind: "model",
    command: "/model",
    template: "/model",
    title: "Model",
    description: "Choose the model for this session",
    submitMode: "pick-option",
    section: "host",
  },
  {
    id: "host:thinking",
    kind: "thinking",
    command: "/thinking",
    template: "/thinking",
    title: "Reasoning",
    description: "Set thinking level for this session",
    submitMode: "pick-option",
    section: "host",
  },
  {
    id: "host:tree",
    kind: "tree",
    command: "/tree",
    template: "/tree",
    title: "Tree",
    description: "Browse and jump between branches in this session",
    submitMode: "immediate",
    section: "host",
  },
  {
    id: "host:status",
    kind: "status",
    command: "/status",
    template: "/status",
    title: "Status",
    description: "Show current session overrides in the timeline",
    submitMode: "immediate",
    section: "host",
  },
  {
    id: "host:login",
    kind: "login",
    command: "/login",
    template: "/login",
    title: "Login",
    description: "Authenticate a provider for this workspace",
    submitMode: "pick-option",
    section: "host",
  },
  {
    id: "host:logout",
    kind: "logout",
    command: "/logout",
    template: "/logout",
    title: "Logout",
    description: "Remove a provider login from this workspace",
    submitMode: "pick-option",
    section: "host",
  },
  {
    id: "host:settings",
    kind: "settings",
    command: "/settings",
    template: "/settings",
    title: "Settings",
    description: "Open model, skill, and notification settings",
    submitMode: "immediate",
    section: "host",
  },
  {
    id: "host:scoped-models",
    kind: "scoped-models",
    command: "/scoped-models",
    template: "/scoped-models",
    title: "Enabled models",
    description: "Choose which models appear in pickers",
    submitMode: "immediate",
    section: "host",
  },
  {
    id: "host:session",
    kind: "session",
    command: "/session",
    template: "/session",
    title: "Session",
    description: "Show current session details in the timeline",
    submitMode: "immediate",
    section: "host",
  },
  {
    id: "host:name",
    kind: "name",
    command: "/name",
    template: "/name New thread title",
    title: "Rename",
    description: "Rename the current session",
    submitMode: "prefill",
    section: "host",
  },
  {
    id: "host:compact",
    kind: "compact",
    command: "/compact",
    template: "/compact",
    title: "Compact",
    description: "Compact session context now",
    submitMode: "immediate",
    section: "host",
  },
  {
    id: "host:reload",
    kind: "reload",
    command: "/reload",
    template: "/reload",
    title: "Reload",
    description: "Reload prompts, skills, and session resources",
    submitMode: "immediate",
    section: "host",
  },
] as const;

export const THINKING_OPTIONS: readonly ComposerSlashOption[] = [
  {
    value: "low",
    label: "Low",
    description: "Fast responses with lighter reasoning",
  },
  {
    value: "medium",
    label: "Medium",
    description: "Balances speed and reasoning depth for everyday tasks",
  },
  {
    value: "high",
    label: "High",
    description: "Greater reasoning depth for complex problems",
  },
  {
    value: "xhigh",
    label: "Extra High",
    description: "Extra high reasoning depth for complex problems",
  },
  {
    value: "max",
    label: "Max",
    description: "Maximum reasoning depth for supported models",
  },
] as const;

export function buildSlashCommandSections(
  query: string,
  runtime: RuntimeSnapshot | undefined,
  sessionCommands: readonly RuntimeCommandRecord[],
  compatibilityRecords: readonly ExtensionCommandCompatibilityRecord[] = [],
  options: {
    readonly allowTreeCommand?: boolean;
  } = {},
): readonly ComposerSlashCommandSection[] {
  const normalizedQuery = query.trim().toLowerCase();
  const availableRuntimeCommands = resolveRuntimeCommands(runtime, sessionCommands);
  const compatibilityByKey = new Map(
    compatibilityRecords.map(
      (record) => [`${record.extensionPath}::${record.commandName}`, record] as const,
    ),
  );
  const runtimeMatches = availableRuntimeCommands
    .map<ComposerSlashCommand>((command) => ({
      id: `runtime:${command.source}:${command.name}`,
      kind: "runtime",
      command: `/${command.name}`,
      template: `/${command.name} `,
      title: formatRuntimeCommandTitle(command),
      description: formatRuntimeCommandDescription(command),
      submitMode: "prefill",
      section: "runtime",
      runtimeCommand: command,
      sourceLabel: formatRuntimeSourceLabel(command),
      compatibility: compatibilityByKey.get(`${command.sourceInfo.path}::${command.name}`),
    }))
    .filter((command) => matchesCommand(command, normalizedQuery));
  const allowTreeCommand = options.allowTreeCommand ?? true;
  const hostMatches = HOST_ACTION_SLASH_COMMANDS.filter(
    (command) =>
      (allowTreeCommand || command.kind !== "tree") && matchesCommand(command, normalizedQuery),
  );

  // Prefer a host action when it is a prefix match and runtime skills only
  // match fuzzily. Otherwise an installed skill such as `observe-state` can
  // steal `/stat` from the built-in `/status` command on Tab.
  const hostHasPrefixMatch = hostMatches.some((command) =>
    command.command.toLowerCase().startsWith(normalizedQuery),
  );
  const runtimeHasPrefixMatch = runtimeMatches.some((command) =>
    command.command.toLowerCase().startsWith(normalizedQuery),
  );
  const runtimeSection: ComposerSlashCommandSection = {
    id: "runtime",
    title: runtimeMatches.length > 0 ? "Runtime Commands" : undefined,
    items: runtimeMatches,
  };
  const hostSection: ComposerSlashCommandSection = {
    id: "host",
    title: hostMatches.length > 0 ? "Host Actions" : undefined,
    items: hostMatches,
  };
  const sections: ComposerSlashCommandSection[] =
    hostHasPrefixMatch && !runtimeHasPrefixMatch
      ? [hostSection, runtimeSection]
      : [runtimeSection, hostSection];

  return sections.filter((section) => section.items.length > 0);
}

export function flattenSlashSections(
  sections: readonly ComposerSlashCommandSection[],
): readonly ComposerSlashCommand[] {
  return sections.flatMap((section) => section.items);
}

export function buildProviderOptions(
  providers: readonly RuntimeProviderRecord[],
  filter: (provider: RuntimeProviderRecord) => boolean = () => true,
): readonly ComposerProviderOption[] {
  return providers
    .filter(filter)
    .sort(compareProviders)
    .map((provider) => ({
      value: provider.id,
      label: provider.name,
      description: describeProvider(provider),
      providerId: provider.id,
    }));
}

export function isModelSelectable(
  runtime: RuntimeSnapshot | undefined,
  providerId: string | undefined,
  modelId: string | undefined,
): boolean {
  return runtime ? modelChoices(runtime).selectable.has(modelKey(providerId, modelId)) : false;
}

export function buildModelOptions(
  runtime: RuntimeSnapshot | undefined,
): readonly ComposerModelOption[] {
  return runtime ? modelChoices(runtime).options : [];
}

const modelKey = (providerId: string | undefined, modelId: string | undefined) =>
  `${providerId}\u0000${modelId}`;

interface ModelChoices {
  readonly providers: RuntimeSnapshot["providers"];
  readonly patterns: readonly string[];
  readonly options: readonly ComposerModelOption[];
  readonly selectable: ReadonlySet<string>;
}

/**
 * The picker list and the set of usable models depend only on models, providers and the enabled
 * patterns, yet every App render and every streamed delta asks for them several times. Cache the
 * last result per models array; app-global scope rebuilds the runtime object but not these three.
 */
const modelChoicesCache = new WeakMap<readonly unknown[], ModelChoices>();

function modelChoices(runtime: RuntimeSnapshot): ModelChoices {
  const patterns = runtime.settings.enabledModelPatterns;
  const cached = modelChoicesCache.get(runtime.models);
  if (
    cached &&
    cached.providers === runtime.providers &&
    (cached.patterns === patterns ||
      (cached.patterns.length === patterns.length &&
        cached.patterns.every((pattern, index) => pattern === patterns[index])))
  ) {
    return cached;
  }
  const options = computeModelOptions(runtime);
  // Usable = enabled and available. The picker lists only the newest of each family, but a chat or
  // default saved on an older version must keep working instead of showing "unavailable", and the
  // newer version the picker shows in its place is usable even if not enabled itself.
  const enabled = new Set(patterns);
  const selectable = new Set<string>();
  for (const model of runtime.models) {
    if (
      model.available &&
      (patterns.length === 0 || enabled.has(`${model.providerId}/${model.modelId}`))
    ) {
      selectable.add(modelKey(model.providerId, model.modelId));
    }
  }
  for (const option of options) selectable.add(modelKey(option.providerId, option.modelId));
  const choices = { providers: runtime.providers, patterns, options, selectable };
  modelChoicesCache.set(runtime.models, choices);
  return choices;
}

function computeModelOptions(runtime: RuntimeSnapshot): readonly ComposerModelOption[] {
  const enabledPatterns = runtime.settings.enabledModelPatterns;
  const allAvailable = enabledPatterns.length === 0;
  // The runtime catalog has already pruned older Claude versions. Match saved enabled IDs by
  // provider + family too, or an enabled Sonnet 4 disappears when only Sonnet 5 remains in it.
  const enabledSet = allAvailable ? undefined : new Set(enabledPatterns);
  const enabledFamilies = allAvailable
    ? undefined
    : new Set(
        enabledPatterns.map((pattern) => {
          const separator = pattern.indexOf("/");
          return separator < 0
            ? pattern
            : `${pattern.slice(0, separator)}\u0000${modelFamily(pattern.slice(separator + 1)).family}`;
        }),
      );
  const available = runtime.models.filter((model) => model.available);
  // Newest version per provider + family, so an enabled gpt-6-sol shows as gpt-6.1-sol once that ships.
  const newest = new Map<string, RuntimeSnapshot["models"][number]>();
  for (const model of available) {
    const key = `${model.providerId}\u0000${modelFamily(model.modelId).family}`;
    const current = newest.get(key);
    if (
      !current ||
      compareVersions(modelFamily(model.modelId).version, modelFamily(current.modelId).version) > 0
    )
      newest.set(key, model);
  }
  const shown = new Set<RuntimeSnapshot["models"][number]>();
  for (const model of available) {
    if (
      enabledSet &&
      !enabledSet.has(`${model.providerId}/${model.modelId}`) &&
      !(
        /^claude-(?:opus|sonnet|haiku|fable)-/.test(model.modelId) &&
        enabledFamilies?.has(`${model.providerId}\u0000${modelFamily(model.modelId).family}`)
      )
    )
      continue;
    shown.add(newest.get(`${model.providerId}\u0000${modelFamily(model.modelId).family}`) ?? model);
  }

  return [...shown]
    .sort((left: RuntimeSnapshot["models"][number], right: RuntimeSnapshot["models"][number]) => {
      const providerCompare =
        providerRankForId(runtime.providers, left.providerId) -
        providerRankForId(runtime.providers, right.providerId);
      if (providerCompare !== 0) {
        return providerCompare;
      }
      return `${left.providerName} ${left.label}`.localeCompare(
        `${right.providerName} ${right.label}`,
      );
    })
    .map((model: RuntimeSnapshot["models"][number]) => ({
      value: model.modelId,
      label: `${model.providerName} · ${versionedModelLabel(model.modelId, model.label)}`,
      description: model.modelId,
      providerId: model.providerId,
      modelId: model.modelId,
    }));
}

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

/** CLI display names can be just "Fable" even when discovery resolves claude-fable-5-2.
 * Show that discovered ID's version, not a stale bundled display name or a hard-coded release. */
export function versionedModelLabel(modelId: string, fallback: string): string {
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
  if (isRawModelIdentifier(fallback, modelId)) {
    return humanizeModelId(fallback.trim() || modelId);
  }
  return fallback;
}

/**
 * `gpt-6.1-sol` → family `gpt-sol`, version [6, 1]; `claude-opus-5-5` → `claude-opus`, [5, 5].
 * Only 1–2 digit tokens count as versions, so dated snapshots (`-1017`) stay their own entry.
 */
export function modelFamily(modelId: string): { family: string; version: number[] } {
  // A dated Claude snapshot and its canonical alias are the same family, not separate models.
  // Keep dates on other providers (e.g. DeepSeek -1017) as distinct variants.
  if (/^claude-(?:opus|sonnet|haiku|fable)-/.test(modelId)) {
    modelId = modelId.replace(/\[1m\]$/, "").replace(/-\d{8}$/, "");
  }
  const version: number[] = [];
  const family: string[] = [];
  for (const token of modelId.split(/[-_]/)) {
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

export function slashOptionsForCommand(
  command: ComposerSlashCommand | undefined,
  runtime?: RuntimeSnapshot,
): readonly ComposerSlashOption[] {
  if (!command) {
    return [];
  }

  if (command.kind === "thinking") {
    return THINKING_OPTIONS;
  }
  if (command.kind === "model") {
    return buildModelOptions(runtime);
  }
  if (command.kind === "login") {
    return buildProviderOptions(runtime?.providers ?? [], (provider) => provider.oauthSupported);
  }
  if (command.kind === "logout") {
    return buildProviderOptions(
      runtime?.providers ?? [],
      (provider) => provider.authSource === "oauth" || provider.authSource === "auth_file",
    );
  }

  return [];
}

export function slashOptionEmptyState(
  command: ComposerSlashCommand | undefined,
  runtime?: RuntimeSnapshot,
): ComposerSlashOptionEmptyState | undefined {
  if (!command) {
    return undefined;
  }

  if (command.kind === "model" && buildModelOptions(runtime).length === 0) {
    return {
      title: MODEL_OPTIONS_EMPTY_TITLE,
      description: MODEL_OPTIONS_EMPTY_DESCRIPTION,
    };
  }

  return undefined;
}

function matchesCommand(command: ComposerSlashCommand, normalizedQuery: string): boolean {
  if (!normalizedQuery.startsWith("/")) {
    return false;
  }

  if (normalizedQuery === "/") {
    return true;
  }

  const queryWithoutSlash = normalizedQuery.replace(/^\/+/, "").trim();
  const rawSearchTerms = [command.command.toLowerCase()];
  const aliasSearchTerms = buildSlashSearchAliases(command);
  if (rawSearchTerms.some((value) => value.includes(normalizedQuery))) {
    return true;
  }

  if (!queryWithoutSlash) {
    return false;
  }

  return aliasSearchTerms.some((value) => value.includes(queryWithoutSlash));
}

function buildSlashSearchAliases(command: ComposerSlashCommand): readonly string[] {
  const aliases = new Set<string>([
    command.command.replace(/^\/+/, "").toLowerCase(),
    command.title.toLowerCase(),
    command.sourceLabel?.toLowerCase() ?? "",
    command.compatibility?.status === "terminal-only" ? "terminal-only" : "",
  ]);

  if (command.runtimeCommand) {
    aliases.add(command.runtimeCommand.name.toLowerCase());
    aliases.add(command.runtimeCommand.name.replace(/^skill:/, "").toLowerCase());
  }

  return [...aliases].filter(Boolean);
}

function describeProvider(provider: RuntimeProviderRecord): string {
  if (provider.authSource === "oauth") {
    return "OAuth connected";
  }
  if (provider.authSource === "auth_file") {
    return "Saved API key";
  }
  if (provider.authSource === "env") {
    return "Configured via environment";
  }
  if (provider.authSource === "external") {
    return "Configured externally";
  }
  if (provider.oauthSupported) {
    return "OAuth available";
  }
  if (provider.apiKeySetupSupported) {
    return "Needs API key";
  }
  return "Available";
}

function compareProviders(left: RuntimeProviderRecord, right: RuntimeProviderRecord): number {
  const leftRank = providerRank(left);
  const rightRank = providerRank(right);
  if (leftRank !== rightRank) {
    return leftRank - rightRank;
  }
  return left.name.localeCompare(right.name);
}

function providerRank(provider: RuntimeProviderRecord): number {
  if (provider.hasAuth) {
    return 0;
  }
  if (provider.id === "openai" || provider.id === "openai-codex" || provider.id === "anthropic") {
    return 1;
  }
  if (provider.oauthSupported) {
    return 2;
  }
  return 3;
}

function providerRankForId(
  providers: readonly RuntimeProviderRecord[],
  providerId: string,
): number {
  const provider = providers.find((entry) => entry.id === providerId);
  return provider ? providerRank(provider) : 99;
}

function summarizeSkillDescription(value: string): string {
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (!trimmed) {
    return "Reusable workflow";
  }

  const firstSentence = trimmed.match(/^[^.!?]+[.!?]?/)?.[0]?.trim() ?? trimmed;
  return firstSentence.length > 96 ? `${firstSentence.slice(0, 93).trimEnd()}...` : firstSentence;
}

function formatRuntimeCommandTitle(command: RuntimeCommandRecord): string {
  if (command.source === "skill" && command.name.startsWith("skill:")) {
    return titleCase(command.name.slice("skill:".length));
  }
  return titleCase(command.name.replace(/[:_-]+/g, " "));
}

function formatRuntimeCommandDescription(command: RuntimeCommandRecord): string {
  if (command.description?.trim()) {
    return command.description.trim();
  }
  if (command.source === "prompt") {
    return "Prompt template";
  }
  if (command.source === "skill") {
    return "Skill command";
  }
  return "Extension command";
}

function formatRuntimeSourceLabel(command: RuntimeCommandRecord): string {
  if (command.source === "skill") {
    return "Skill";
  }
  if (command.source === "prompt") {
    return "Prompt";
  }
  return command.sourceInfo.source.replace(/^extension:/, "");
}

export function isExactSlashCommand(query: string, command: ComposerSlashCommand): boolean {
  return query.trim().toLowerCase() === command.command.toLowerCase();
}

export function parseTreeComposerCommand(
  value: string,
): { readonly type: "tree" } | { readonly type: "error"; readonly message: string } | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) {
    return undefined;
  }

  const [command, ...rest] = trimmed.split(/\s+/);
  if (command !== "/tree") {
    return undefined;
  }

  if (rest.length > 0) {
    return {
      type: "error",
      message: "/tree does not take arguments.",
    };
  }

  return { type: "tree" };
}
