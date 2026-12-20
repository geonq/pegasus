import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = process.argv[2] ?? "D:/Pi/pi-gui/node_modules/@earendil-works/pi-ai/dist/";
const load = (p) => import(pathToFileURL(join(dist, p)).href);
const { stream } = await load("api/anthropic-messages.js");
const { normalizeContext } = await load("utils/transcript.js");
const { anthropicOAuth } = await load("auth/oauth/anthropic.js");

const API_KEY = "sk-ant-api03-FAKE-KEY";
const OAT = "sk-ant-oat01-FAKE-OLD";
const OAT_NEW = "sk-ant-oat01-FAKE-NEW";
const REFRESH_OLD = "FAKE-REFRESH-OLD";
const REFRESH_NEW = "FAKE-REFRESH-NEW";

const model = {
  id: "claude-sonnet-4-5",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://mock.anthropic.test",
  reasoning: false,
  input: ["text", "image"],
  maxTokens: 1000,
  contextWindow: 200000,
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
};
const thinker = { ...model, id: "claude-sonnet-4-5-think", reasoning: true, maxTokens: 8000 };
const adaptive = { ...thinker, id: "claude-opus-4-7", compat: { forceAdaptiveThinking: true } };

const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const start = (extra = {}, id = "msg_1", mdl = "claude-sonnet-4-5") =>
  ev("message_start", {
    type: "message_start",
    message: {
      id,
      model: mdl,
      usage: {
        input_tokens: 12,
        output_tokens: 1,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 2,
      },
      ...extra,
    },
  });
const blockStart = (index, content_block) =>
  ev("content_block_start", { type: "content_block_start", index, content_block });
const delta = (index, d) =>
  ev("content_block_delta", { type: "content_block_delta", index, delta: d });
const stop = (index) => ev("content_block_stop", { type: "content_block_stop", index });
const mdelta = (stop_reason, usage = { output_tokens: 20 }, extra = {}) =>
  ev("message_delta", { type: "message_delta", delta: { stop_reason, ...extra }, usage });
const mstop = () => ev("message_stop", { type: "message_stop" });
const textBlock = (index, parts) =>
  blockStart(index, { type: "text", text: "" }) +
  parts.map((t) => delta(index, { type: "text_delta", text: t })).join("") +
  stop(index);
const sse = (body, extra = {}) => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body,
  ...extra,
});
const simpleOk = (text = "hi there") =>
  sse(start() + textBlock(0, [text]) + mdelta("end_turn") + mstop());
const errBody = (status, type, message, headers = {}) => ({
  status,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify({ type: "error", error: { type, message } }),
});

const user = (content) => ({ role: "user", content, timestamp: 1 });
const usage0 = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant = (content, extra = {}) => ({
  role: "assistant",
  content,
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  usage: usage0,
  stopReason: "stop",
  timestamp: 2,
  ...extra,
});
const toolResult = (id, name, content, isError = false) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: name,
  content,
  isError,
  timestamp: 3,
});
const readTool = {
  name: "read",
  description: "Read a file",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
const bashTool = {
  name: "bash",
  description: "Run a command",
  parameters: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
    $defs: { x: { type: "string" } },
  },
};
const PNG = "iVBORw0KGgo=";

const scenarios = [
  {
    name: "text_basic",
    model,
    context: { systemPrompt: "You are helpful.", messages: [user("hello")] },
    options: { apiKey: API_KEY, temperature: 0.2 },
    responses: [simpleOk()],
  },
  {
    name: "tool_use",
    model,
    context: {
      systemPrompt: "sys",
      tools: [readTool, bashTool],
      messages: [
        user("read it"),
        assistant(
          [
            { type: "text", text: "ok" },
            { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.txt" } },
          ],
          { stopReason: "toolUse" },
        ),
        toolResult("toolu_1", "read", [
          { type: "text", text: "line1" },
          { type: "text", text: "line2" },
        ]),
        user("now run ls"),
      ],
    },
    options: { apiKey: API_KEY, toolChoice: "auto" },
    responses: [
      sse(
        start() +
          textBlock(0, ["running ", "ls"]) +
          blockStart(1, { type: "tool_use", id: "toolu_2", name: "bash", input: {} }) +
          delta(1, { type: "input_json_delta", partial_json: "" }) +
          delta(1, { type: "input_json_delta", partial_json: '{"comm' }) +
          delta(1, { type: "input_json_delta", partial_json: 'and": "ls -la"}' }) +
          stop(1) +
          mdelta("tool_use") +
          mstop(),
      ),
    ],
  },
  {
    name: "thinking_budget",
    model: thinker,
    context: {
      systemPrompt: "sys",
      tools: [readTool],
      messages: [
        user("think"),
        assistant(
          [
            { type: "thinking", thinking: "earlier", thinkingSignature: "sig0" },
            { type: "text", text: "a" },
          ],
          { model: "claude-sonnet-4-5-think" },
        ),
        user("again"),
      ],
    },
    options: {
      apiKey: API_KEY,
      thinkingEnabled: true,
      thinkingBudgetTokens: 2048,
      maxTokens: 5000,
      temperature: 0.5,
      thinkingDisplay: "omitted",
    },
    responses: [
      sse(
        start() +
          blockStart(0, { type: "thinking", thinking: "", signature: "" }) +
          delta(0, { type: "thinking_delta", thinking: "hmm " }) +
          delta(0, { type: "thinking_delta", thinking: "ok" }) +
          delta(0, { type: "signature_delta", signature: "SIG" }) +
          delta(0, { type: "signature_delta", signature: "NATURE" }) +
          stop(0) +
          blockStart(1, { type: "redacted_thinking", data: "REDACTEDDATA" }) +
          stop(1) +
          textBlock(2, ["answer"]) +
          mdelta("end_turn", {
            output_tokens: 30,
            output_tokens_details: { thinking_tokens: 11 },
          }) +
          mstop(),
      ),
    ],
  },
  {
    name: "thinking_disabled",
    model: thinker,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, thinkingEnabled: false },
    responses: [simpleOk()],
  },
  {
    name: "adaptive_effort",
    model: adaptive,
    context: { systemPrompt: "s", messages: [user("x")] },
    options: { apiKey: API_KEY, thinkingEnabled: true, effort: "xhigh" },
    responses: [simpleOk()],
  },
  {
    name: "oauth_claude_code_names",
    model,
    context: {
      systemPrompt: "agent prompt",
      tools: [
        readTool,
        bashTool,
        { name: "custom_tool", description: "c", parameters: { type: "object", properties: {} } },
      ],
      messages: [
        user("go"),
        assistant([{ type: "toolCall", id: "toolu_a", name: "read", arguments: { path: "x" } }], {
          stopReason: "toolUse",
        }),
        toolResult("toolu_a", "read", [{ type: "text", text: "data" }]),
        user("next"),
      ],
    },
    options: { apiKey: OAT },
    responses: [
      sse(
        start() +
          blockStart(0, { type: "tool_use", id: "toolu_b", name: "Bash", input: {} }) +
          delta(0, { type: "input_json_delta", partial_json: '{"command":"pwd"}' }) +
          stop(0) +
          mdelta("tool_use") +
          mstop(),
      ),
    ],
  },
  {
    name: "error_429",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [errBody(429, "rate_limit_error", "Rate limited", { "retry-after": "1" })],
  },
  {
    name: "error_401",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [errBody(401, "authentication_error", "invalid x-api-key")],
  },
  {
    name: "error_400_plain",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [{ status: 400, headers: { "content-type": "text/plain" }, body: "bad things" }],
  },
  {
    name: "overloaded_retry",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, maxRetries: 2, maxRetryDelayMs: 5000 },
    responses: [
      errBody(529, "overloaded_error", "Overloaded", { "retry-after-ms": "1" }),
      errBody(500, "api_error", "boom", { "retry-after-ms": "1" }),
      simpleOk("recovered"),
    ],
  },
  {
    name: "overloaded_no_retry",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [errBody(529, "overloaded_error", "Overloaded")],
  },
  {
    name: "should_not_retry",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, maxRetries: 2 },
    responses: [errBody(500, "api_error", "nope", { "x-should-retry": "false" })],
  },
  {
    name: "retry_delay_too_long",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, maxRetries: 2, maxRetryDelayMs: 100 },
    responses: [errBody(429, "rate_limit_error", "slow down", { "retry-after": "30" })],
  },
  {
    name: "stream_error_event",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        start() +
          textBlock(0, ["par"]) +
          ev("error", {
            type: "error",
            error: { type: "overloaded_error", message: "Overloaded" },
          }),
      ),
    ],
  },
  {
    name: "truncated_stream",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(start() + textBlock(0, ["cut"]))],
  },
  {
    name: "no_stop_reason",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(start() + textBlock(0, ["a"]) + mstop())],
  },
  {
    name: "refusal",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        start() +
          mdelta(
            "refusal",
            { output_tokens: 1 },
            { stop_details: { explanation: "Not allowed" } },
          ) +
          mstop(),
      ),
    ],
  },
  {
    name: "max_tokens_stop",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(start() + textBlock(0, ["long"]) + mdelta("max_tokens") + mstop())],
  },
  {
    name: "unknown_stop_reason",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(start() + textBlock(0, ["a"]) + mdelta("brand_new") + mstop())],
  },
  {
    name: "crlf_split_chunks",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        (start() + textBlock(0, ["chunky ", "text ü"]) + mdelta("end_turn") + mstop()).replace(
          /\n/g,
          "\r\n",
        ),
        { chunkSize: 5 },
      ),
    ],
  },
  {
    name: "lf_split_chunks",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(start() + textBlock(0, ["héllo wörld 🙂"]) + mdelta("end_turn") + mstop(), {
        chunkSize: 3,
      }),
    ],
  },
  {
    name: "tool_args_repair",
    model,
    context: { tools: [bashTool], messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        start() +
          blockStart(0, { type: "tool_use", id: "t1", name: "bash", input: {} }) +
          delta(0, { type: "input_json_delta", partial_json: '{"command": "echo \\d"}' }) +
          stop(0) +
          blockStart(1, { type: "tool_use", id: "t2", name: "bash", input: {} }) +
          delta(1, { type: "input_json_delta", partial_json: '{"command": "unterminated' }) +
          stop(1) +
          blockStart(2, { type: "tool_use", id: "t3", name: "bash", input: {} }) +
          stop(2) +
          blockStart(3, { type: "tool_use", id: "t4", name: "bash", input: {} }) +
          delta(3, { type: "input_json_delta", partial_json: "[1,2]" }) +
          stop(3) +
          mdelta("tool_use") +
          mstop(),
      ),
    ],
  },
  {
    name: "history_transform",
    model,
    context: {
      systemPrompt: "sys",
      tools: [readTool],
      messages: [
        user("start"),
        assistant(
          [
            { type: "thinking", thinking: "other model thoughts", thinkingSignature: "othersig" },
            { type: "text", text: "from gpt", textSignature: "x" },
            {
              type: "toolCall",
              id: "call|weird id/1",
              name: "read",
              arguments: { path: "p" },
              thoughtSignature: "ts",
            },
          ],
          { provider: "openai", api: "openai-responses", model: "gpt-x", stopReason: "toolUse" },
        ),
        toolResult("call|weird id/1", "read", [{ type: "text", text: "res" }]),
        assistant(
          [
            { type: "text", text: "partial" },
            { type: "toolCall", id: "toolu_err", name: "read", arguments: {} },
          ],
          { stopReason: "error", errorMessage: "boom" },
        ),
        assistant(
          [
            { type: "thinking", thinking: "", thinkingSignature: "" },
            { type: "thinking", thinking: "unsigned thought", thinkingSignature: "" },
            { type: "thinking", thinking: "  ", thinkingSignature: "" },
            { type: "text", text: "   " },
            { type: "toolCall", id: "toolu_orphan", name: "read", arguments: { path: "q" } },
          ],
          { stopReason: "toolUse" },
        ),
        user([
          { type: "text", text: "see " },
          { type: "image", data: PNG, mimeType: "image/png" },
          { type: "text", text: "  " },
        ]),
        assistant([{ type: "toolCall", id: "toolu_e", name: "read", arguments: { path: "z" } }], {
          stopReason: "toolUse",
        }),
        toolResult(
          "toolu_e",
          "read",
          [
            { type: "text", text: "failed" },
            { type: "image", data: PNG, mimeType: "image/png" },
          ],
          true,
        ),
        toolResult("toolu_unmatched", "read", [
          { type: "image", data: PNG, mimeType: "image/png" },
        ]),
      ],
    },
    options: { apiKey: API_KEY, cacheRetention: "long" },
    responses: [simpleOk()],
  },
  {
    name: "non_vision_downgrade",
    model: { ...model, input: ["text"] },
    context: {
      messages: [
        user([
          { type: "image", data: PNG, mimeType: "image/png" },
          { type: "image", data: PNG, mimeType: "image/png" },
          { type: "text", text: "what" },
        ]),
        assistant([{ type: "toolCall", id: "t", name: "read", arguments: {} }], {
          stopReason: "toolUse",
        }),
        toolResult("t", "read", [{ type: "image", data: PNG, mimeType: "image/png" }]),
      ],
    },
    options: { apiKey: API_KEY },
    responses: [simpleOk()],
  },
  {
    name: "cache_none",
    model,
    context: { systemPrompt: "s", tools: [readTool], messages: [user("x")] },
    options: { apiKey: API_KEY, cacheRetention: "none", metadata: { user_id: "u-1" } },
    responses: [simpleOk()],
  },
  {
    name: "cache_long_no_ttl_support",
    model: {
      ...model,
      compat: {
        supportsLongCacheRetention: false,
        supportsCacheControlOnTools: false,
        supportsEagerToolInputStreaming: false,
      },
    },
    context: { systemPrompt: "s", tools: [readTool], messages: [user("x")] },
    options: { apiKey: API_KEY, cacheRetention: "long", headers: { "x-extra": "1" } },
    responses: [simpleOk()],
  },
  {
    name: "beta_header_override",
    model: { ...model, headers: { "Anthropic-Beta": "a-beta, b-beta,a-beta" } },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [simpleOk()],
  },
  {
    name: "fallback_model",
    model: {
      ...model,
      compat: {
        allowedFallbackModels: [
          {
            provider: "anthropic",
            model: "claude-haiku-4-5",
            cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
          },
        ],
      },
    },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        start({}, "msg_fb", "claude-haiku-4-5") +
          blockStart(0, { type: "fallback" }) +
          textBlock(1, ["fb"]).replace(/"index":1/g, '"index":1') +
          mdelta("end_turn", {
            output_tokens: 9,
            cache_creation: { ephemeral_1h_input_tokens: 1 },
          }) +
          mstop(),
      ),
    ],
  },
  {
    name: "usage_1h_cache",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        ev("message_start", {
          type: "message_start",
          message: {
            id: "m",
            model: "claude-sonnet-4-5",
            usage: {
              input_tokens: 100,
              output_tokens: 1,
              cache_creation_input_tokens: 40,
              cache_creation: { ephemeral_1h_input_tokens: 10 },
            },
          },
        }) +
          textBlock(0, ["a"]) +
          mdelta("end_turn", { input_tokens: 101, output_tokens: 7, cache_read_input_tokens: 5 }) +
          mstop(),
      ),
    ],
  },
  {
    name: "unknown_events_ignored",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        ': comment\n\nevent: ping\ndata: {"type":"ping"}\n\n' +
          start() +
          ev("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "server_tool_use" },
          }) +
          textBlock(1, ["ok"]) +
          mdelta("pause_turn") +
          mstop(),
      ),
    ],
  },
  {
    name: "bad_sse_json",
    model,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(start() + "event: content_block_delta\ndata: {not json\n\n")],
  },
  {
    name: "env_bearer_auth",
    model,
    context: { messages: [user("x")] },
    options: { headers: { Authorization: "Bearer FAKE-HEADER-TOKEN" } },
    responses: [simpleOk()],
  },
  {
    name: "oauth_401_refresh",
    model,
    context: { systemPrompt: "s", messages: [user("x")] },
    auth: { type: "oauth", access: OAT, refresh: REFRESH_OLD, expires: "future" },
    refresh: { access_token: OAT_NEW, refresh_token: REFRESH_NEW, expires_in: 28800 },
    responses: [
      errBody(401, "authentication_error", "OAuth token has expired"),
      simpleOk("after refresh"),
    ],
  },
  {
    name: "oauth_expiring_refresh_first",
    model,
    context: { messages: [user("x")] },
    auth: { type: "oauth", access: OAT, refresh: REFRESH_OLD, expires: "soon" },
    refresh: { access_token: OAT_NEW, refresh_token: REFRESH_NEW, expires_in: 28800 },
    responses: [simpleOk("fresh token")],
  },
  {
    name: "oauth_valid_no_refresh",
    model,
    context: { messages: [user("x")] },
    auth: { type: "oauth", access: OAT, refresh: REFRESH_OLD, expires: "future" },
    refresh: null,
    responses: [simpleOk("still valid")],
  },
  {
    name: "api_key_401_no_refresh",
    model,
    context: { messages: [user("x")] },
    auth: { type: "api_key", key: API_KEY },
    refresh: null,
    responses: [errBody(401, "authentication_error", "invalid x-api-key")],
  },
  {
    name: "oauth_refresh_fails",
    model,
    context: { messages: [user("x")] },
    auth: { type: "oauth", access: OAT, refresh: REFRESH_OLD, expires: "future" },
    refresh: { status: 400, body: { error: "invalid_grant" } },
    responses: [errBody(401, "authentication_error", "OAuth token has expired")],
  },
];

const redact = (v) =>
  typeof v === "string"
    ? v
        .replaceAll(API_KEY, "<api-key>")
        .replaceAll(OAT_NEW, "<oauth-new>")
        .replaceAll(OAT, "<oauth-old>")
        .replaceAll(REFRESH_NEW, "<refresh-new>")
        .replaceAll(REFRESH_OLD, "<refresh-old>")
        .replaceAll("FAKE-HEADER-TOKEN", "<header-token>")
    : v;
const KEEP = [
  "x-api-key",
  "authorization",
  "anthropic-beta",
  "anthropic-version",
  "accept",
  "anthropic-dangerous-direct-browser-access",
  "content-type",
  "x-app",
  "x-extra",
];

function pickHeaders(h) {
  const out = {};
  const get = (k) => h.get(k);
  for (const k of KEEP) {
    const v = get(k);
    if (v != null) out[k] = redact(v);
  }
  const ua = get("user-agent");
  if (ua?.startsWith("claude-cli/")) out["user-agent"] = ua;
  return out;
}

function mkResponse(r) {
  const bytes = new TextEncoder().encode(r.body ?? "");
  const size = r.chunkSize ?? (bytes.length || 1);
  const chunks = [];
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.slice(i, i + size));
  const body = new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  return new Response(body, { status: r.status, headers: r.headers });
}

const normalizeMessage = (m) => {
  const { durationMs, ...rest } = m;
  return { ...rest, timestamp: 0 };
};
function normEvent(e) {
  const { partial, ...rest } = e;
  if (rest.type === "done") return { ...rest, message: normalizeMessage(rest.message) };
  if (rest.type === "error") return { ...rest, error: normalizeMessage(rest.error) };
  return rest;
}
const jsonRound = (v) => JSON.parse(JSON.stringify(v));

async function runStream(sc, apiKey, optionsHeaders, requests, queue) {
  const fetch = async (url, init) => {
    const u = new URL(url);
    requests.push({
      kind: "messages",
      path: u.pathname + u.search,
      method: init.method,
      headers: pickHeaders(init.headers),
      bodyText: redact(init.body),
    });
    return mkResponse(queue.shift());
  };
  const options = { ...sc.options, fetch, ...(apiKey ? { apiKey } : {}) };
  if (optionsHeaders) options.headers = optionsHeaders;
  const events = [];
  for await (const e of stream(sc.model, normalizeContext(sc.context), options))
    events.push(jsonRound(normEvent(e)));
  return events;
}

async function runScenario(sc) {
  const requests = [];
  const queue = sc.responses.map((r) => ({ ...r }));
  let events;
  let authAfter;
  if (!sc.auth) {
    events = await runStream(sc, sc.options.apiKey, undefined, requests, queue);
  } else {
    const now = Date.now();
    const expires = sc.auth.expires === "soon" ? now + 60_000 : now + 3_600_000;
    const stored =
      sc.auth.type === "oauth"
        ? { type: "oauth", access: sc.auth.access, refresh: sc.auth.refresh, expires }
        : { type: "api_key", key: sc.auth.key };
    let access = stored.access ?? stored.key;
    const realFetch = globalThis.fetch;
    const doRefresh = async () => {
      const refreshReq = [];
      globalThis.fetch = async (url, init) => {
        const u = new URL(url);
        refreshReq.push({
          kind: "refresh",
          path: u.pathname,
          method: init.method,
          bodyText: redact(init.body),
        });
        const r = sc.refresh.status
          ? { status: sc.refresh.status, body: JSON.stringify(sc.refresh.body) }
          : { status: 200, body: JSON.stringify(sc.refresh) };
        return new Response(r.body, {
          status: r.status,
          headers: { "content-type": "application/json" },
        });
      };
      try {
        const next = await anthropicOAuth.refresh(stored, AbortSignal.timeout(5000));
        requests.push(...refreshReq);
        return { ...next, expiresIn: sc.refresh.expires_in };
      } catch (e) {
        requests.push(...refreshReq);
        return { error: String(e.message).split(";")[0] };
      } finally {
        globalThis.fetch = realFetch;
      }
    };
    let refreshed;
    if (stored.type === "oauth" && sc.auth.expires === "soon") {
      refreshed = await doRefresh();
      access = refreshed.access;
      authAfter = {
        type: "oauth",
        access: redact(refreshed.access),
        refresh: redact(refreshed.refresh),
        expiresIn: refreshed.expiresIn,
      };
    }
    events = await runStream(sc, access, undefined, requests, queue);
    if (
      stored.type === "oauth" &&
      !refreshed &&
      events.at(-1)?.error?.errorMessage?.startsWith("401")
    ) {
      refreshed = await doRefresh();
      if (refreshed.error) {
        events = events;
        authAfter = {
          type: "oauth",
          access: redact(stored.access),
          refresh: redact(stored.refresh),
          unchanged: true,
          refreshError: refreshed.error,
        };
      } else {
        authAfter = {
          type: "oauth",
          access: redact(refreshed.access),
          refresh: redact(refreshed.refresh),
          expiresIn: refreshed.expiresIn,
        };
        events = await runStream(sc, refreshed.access, undefined, requests, queue);
      }
    }
    if (!authAfter)
      authAfter =
        stored.type === "oauth"
          ? {
              type: "oauth",
              access: redact(stored.access),
              refresh: redact(stored.refresh),
              unchanged: true,
            }
          : { type: "api_key", key: redact(stored.key), unchanged: true };
  }
  return { requests, events, authAfter };
}

mkdirSync(here, { recursive: true });
let count = 0;
for (const sc of scenarios) {
  const expected = await runScenario(sc);
  const input = jsonRound({
    ...sc,
    options: { ...sc.options, apiKey: undefined },
    apiKeyPlaceholder: sc.options?.apiKey ? redact(sc.options.apiKey) : undefined,
  });
  writeFileSync(join(here, `${sc.name}.json`), JSON.stringify({ input, expected }, null, 1) + "\n");
  count++;
}
console.log(`wrote ${count} scenarios`);
