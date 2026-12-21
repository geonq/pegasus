import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const dist = process.argv[2] ?? "D:/Pi/pi-gui/node_modules/@earendil-works/pi-ai/dist/";
const load = (p) => import(pathToFileURL(join(dist, p)).href);
const { stream: streamResponses } = await load("api/openai-responses.js");
const { stream: streamCompletions } = await load("api/openai-completions.js");
const { stream: streamCodex } = await load("api/openai-codex-responses.js");
const { normalizeContext } = await load("utils/transcript.js");
const STREAMS = {
  "openai-responses": streamResponses,
  "openai-completions": streamCompletions,
  "openai-codex-responses": streamCodex,
};

const API_KEY = "sk-FAKE-OPENAI-KEY";
const CHATGPT_TOKEN = "FAKE-CHATGPT-ACCESS-TOKEN";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const JWT = `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_fake_1" } })}.FAKESIG`;
const SECRETS = [
  [API_KEY, "<api-key>"],
  [JWT, "<jwt>"],
  [CHATGPT_TOKEN, "<chatgpt-token>"],
  ["FAKE-HEADER-TOKEN", "<header-token>"],
];
const redact = (v) =>
  typeof v === "string" ? SECRETS.reduce((t, [real, ph]) => t.replaceAll(real, ph), v) : v;

const base = {
  baseUrl: "https://mock.openai.test/v1",
  input: ["text", "image"],
  maxTokens: 4000,
  contextWindow: 200000,
  cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
};
const resp = { ...base, id: "gpt-5", provider: "openai", api: "openai-responses", reasoning: true };
const respPlain = { ...resp, id: "gpt-4.1", reasoning: false };
const comp = {
  ...base,
  id: "gpt-4.1-mini",
  provider: "openai",
  api: "openai-completions",
  reasoning: false,
};
const compReason = { ...comp, id: "o4-mini", reasoning: true };
const codex = {
  ...base,
  id: "gpt-5-codex",
  provider: "openai-codex",
  api: "openai-codex-responses",
  baseUrl: "https://mock.codex.test/backend-api",
  reasoning: true,
};

const sse = (body, extra = {}) => ({
  status: 200,
  headers: { "content-type": "text/event-stream" },
  body,
  ...extra,
});
const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const errBody = (status, message, code, headers = {}) => ({
  status,
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify({ error: { message, type: "invalid_request_error", code } }),
});
const usageR = {
  input_tokens: 120,
  output_tokens: 30,
  total_tokens: 150,
  input_tokens_details: { cached_tokens: 20 },
  output_tokens_details: { reasoning_tokens: 10 },
};
const completed = (extra = {}, output = []) =>
  ev("response.completed", {
    response: { id: "resp_1", status: "completed", usage: usageR, output, ...extra },
  });
const created = () => ev("response.created", { response: { id: "resp_1" } });
const msgItem = (id, text, phase) => ({
  type: "message",
  id,
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
  ...(phase ? { phase } : {}),
});
const textItem = (index, id, parts, phase) =>
  ev("response.output_item.added", {
    output_index: index,
    item: { type: "message", id, role: "assistant", content: [], ...(phase ? { phase } : {}) },
  }) +
  parts.map((d) => ev("response.output_text.delta", { output_index: index, delta: d })).join("") +
  ev("response.output_item.done", {
    output_index: index,
    item: msgItem(id, parts.join(""), phase),
  });
const callItem = (index, itemId, callId, name, args, chunks) =>
  ev("response.output_item.added", {
    output_index: index,
    item: { type: "function_call", id: itemId, call_id: callId, name, arguments: "" },
  }) +
  chunks
    .map((d) => ev("response.function_call_arguments.delta", { output_index: index, delta: d }))
    .join("") +
  ev("response.function_call_arguments.done", { output_index: index, arguments: args }) +
  ev("response.output_item.done", {
    output_index: index,
    item: { type: "function_call", id: itemId, call_id: callId, name, arguments: args },
  });
const respOk = (text = "hi there") => sse(created() + textItem(0, "msg_1", [text]) + completed());

const chunk = (delta, extra = {}, finish = null) =>
  `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", model: "gpt-4.1-mini", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
const cusage = (extra = {}) =>
  `data: ${JSON.stringify({ id: "chatcmpl-1", model: "gpt-4.1-mini", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 5 }, ...extra } })}\n\n`;
const compOk = (text = "hi there") =>
  sse(
    chunk({ role: "assistant", content: "" }) +
      chunk({ content: text }) +
      chunk({}, {}, "stop") +
      cusage() +
      "data: [DONE]\n\n",
  );

const user = (content) => ({ role: "user", content, timestamp: 1 });
const usage0 = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant = (content, m, extra = {}) => ({
  role: "assistant",
  content,
  api: m.api,
  provider: m.provider,
  model: m.id,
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
  },
};
const PNG = "iVBORw0KGgo=";
const SIG = JSON.stringify({
  type: "reasoning",
  id: "rs_1",
  summary: [{ type: "summary_text", text: "earlier thought" }],
  encrypted_content: "ENC==",
});

const scenarios = [
  {
    name: "resp_text_basic",
    model: resp,
    context: { systemPrompt: "You are helpful.", messages: [user("hello")] },
    options: { apiKey: API_KEY, temperature: 0.2, maxTokens: 500, reasoningEffort: "medium" },
    responses: [respOk()],
  },
  {
    name: "resp_no_reasoning_model",
    model: respPlain,
    context: { messages: [user("hello")] },
    options: { apiKey: API_KEY, sessionId: "sess-1", maxTokens: 5 },
    responses: [respOk()],
  },
  {
    name: "resp_tool_use",
    model: resp,
    context: {
      systemPrompt: "sys",
      tools: [readTool, bashTool],
      messages: [
        user("read it"),
        assistant(
          [
            {
              type: "text",
              text: "ok",
              textSignature: JSON.stringify({ v: 1, id: "msg_prev", phase: "commentary" }),
            },
            { type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "a.txt" } },
          ],
          resp,
          { stopReason: "toolUse" },
        ),
        toolResult("call_1|fc_1", "read", [
          { type: "text", text: "line1" },
          { type: "text", text: "line2" },
        ]),
        user("now run ls"),
      ],
    },
    options: {
      apiKey: API_KEY,
      toolChoice: "auto",
      reasoningEffort: "high",
      reasoningSummary: "detailed",
    },
    responses: [
      sse(
        created() +
          ev("response.output_item.added", {
            output_index: 0,
            item: { type: "reasoning", id: "rs_2", summary: [] },
          }) +
          ev("response.reasoning_summary_text.delta", { output_index: 0, delta: "thinking " }) +
          ev("response.reasoning_summary_text.delta", { output_index: 0, delta: "hard" }) +
          ev("response.reasoning_summary_part.done", { output_index: 0 }) +
          ev("response.output_item.done", {
            output_index: 0,
            item: {
              type: "reasoning",
              id: "rs_2",
              summary: [{ type: "summary_text", text: "thinking hard" }],
              encrypted_content: "ENC2",
            },
          }) +
          textItem(1, "msg_2", ["running ", "ls"], "commentary") +
          callItem(2, "fc_2", "call_2", "bash", '{"command":"ls -la"}', [
            '{"comm',
            'and":"ls -la"}',
          ]) +
          completed({}, [{ type: "reasoning", id: "rs_2", encrypted_content: "ENC2" }]),
      ),
    ],
  },
  {
    name: "resp_reasoning_off",
    model: { ...resp, thinkingLevelMap: { off: "minimal" } },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [respOk()],
  },
  {
    name: "resp_reasoning_mapped",
    model: { ...resp, thinkingLevelMap: { high: "xhigh" } },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, reasoningEffort: "high" },
    responses: [respOk()],
  },
  {
    name: "resp_cache_long",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, cacheRetention: "long", sessionId: "s".repeat(80) },
    responses: [respOk()],
  },
  {
    name: "resp_cache_none",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, cacheRetention: "none", sessionId: "sess-2" },
    responses: [respOk()],
  },
  {
    name: "resp_chatgpt_signin",
    model: { ...resp, baseUrl: "https://api.openai.com/v1" },
    context: { messages: [user("x")] },
    options: { apiKey: CHATGPT_TOKEN, temperature: 0.5, maxTokens: 100, cacheRetention: "long" },
    responses: [respOk()],
  },
  {
    name: "resp_service_tier",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, serviceTier: "flex" },
    responses: [sse(created() + textItem(0, "msg_1", ["a"]) + completed({ service_tier: "flex" }))],
  },
  {
    name: "resp_sampling_params",
    model: {
      ...resp,
      samplingParams: { top_p: 0.9 },
      samplingParamsByThinkingLevel: { low: { top_p: 0.5, seed: 1 } },
    },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, reasoningEffort: "low", samplingParams: { seed: 7 } },
    responses: [respOk()],
  },
  {
    name: "resp_header_auth",
    model: resp,
    context: { messages: [user("x")] },
    options: { headers: { Authorization: "Bearer FAKE-HEADER-TOKEN", "x-extra": "1" } },
    responses: [respOk()],
  },
  {
    name: "resp_model_headers",
    model: { ...resp, headers: { "x-model": "m" } },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, sessionId: "abc", headers: { "x-model": "override" } },
    responses: [respOk()],
  },
  {
    name: "resp_history_transform",
    model: resp,
    context: {
      systemPrompt: "sys",
      tools: [readTool],
      messages: [
        user("start"),
        assistant(
          [
            { type: "thinking", thinking: "x", thinkingSignature: "foreign" },
            { type: "text", text: "from claude" },
            { type: "toolCall", id: "toolu_weird id/1", name: "read", arguments: { path: "p" } },
          ],
          { api: "anthropic-messages", provider: "anthropic", id: "claude-x" },
          { stopReason: "toolUse" },
        ),
        toolResult("toolu_weird id/1", "read", [{ type: "text", text: "res" }]),
        assistant(
          [
            { type: "thinking", thinking: "t", thinkingSignature: SIG },
            { type: "text", text: "same model", textSignature: "legacy-id" },
            { type: "toolCall", id: "call_9|fc_9", name: "read", arguments: { path: "q" } },
          ],
          resp,
          { stopReason: "toolUse" },
        ),
        toolResult("call_9|fc_9", "read", [
          { type: "text", text: "see" },
          { type: "image", data: PNG, mimeType: "image/png" },
        ]),
        assistant([{ type: "text", text: "partial" }], resp, {
          stopReason: "error",
          errorMessage: "boom",
        }),
        assistant(
          [{ type: "toolCall", id: "call_orphan|fc_o", name: "read", arguments: {} }],
          resp,
          { stopReason: "toolUse" },
        ),
        user([
          { type: "text", text: "see " },
          { type: "image", data: PNG, mimeType: "image/png" },
        ]),
        assistant(
          [
            { type: "text", text: "other model" },
            { type: "toolCall", id: "call_8|fc_8", name: "read", arguments: {} },
          ],
          { ...resp, id: "gpt-5-mini" },
          { stopReason: "toolUse" },
        ),
        toolResult("call_8|fc_8", "read", []),
      ],
    },
    options: { apiKey: API_KEY },
    responses: [respOk()],
  },
  {
    name: "resp_non_vision",
    model: { ...resp, input: ["text"] },
    context: {
      messages: [
        user([
          { type: "image", data: PNG, mimeType: "image/png" },
          { type: "text", text: "what" },
        ]),
        assistant([{ type: "toolCall", id: "c|fc_1", name: "read", arguments: {} }], resp, {
          stopReason: "toolUse",
        }),
        toolResult("c|fc_1", "read", [{ type: "image", data: PNG, mimeType: "image/png" }]),
      ],
    },
    options: { apiKey: API_KEY },
    responses: [respOk()],
  },
  {
    name: "resp_incomplete_length",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        created() +
          textItem(0, "msg_1", ["cut"]) +
          ev("response.incomplete", {
            response: {
              id: "resp_1",
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              usage: usageR,
            },
          }),
      ),
    ],
  },
  {
    name: "resp_incomplete_filter",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        created() +
          ev("response.incomplete", {
            response: {
              id: "resp_1",
              status: "incomplete",
              incomplete_details: { reason: "content_filter" },
            },
          }),
      ),
    ],
  },
  {
    name: "resp_failed",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        created() +
          ev("response.failed", {
            response: {
              id: "resp_1",
              status: "failed",
              error: { code: "server_error", message: "oops" },
            },
          }),
      ),
    ],
  },
  {
    name: "resp_error_event",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(created() + ev("error", { code: "rate", message: "slow" }))],
  },
  {
    name: "resp_truncated",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(created() + textItem(0, "msg_1", ["cut"]))],
  },
  {
    name: "resp_final_answer_phase",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(created() + textItem(0, "msg_1", ["done"], "final_answer") + completed())],
  },
  {
    name: "resp_refusal_and_text_end",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        created() +
          ev("response.output_item.added", {
            output_index: 0,
            item: { type: "message", id: "m", role: "assistant", content: [] },
          }) +
          ev("response.refusal.delta", { output_index: 0, delta: "no" }) +
          ev("response.output_item.done", {
            output_index: 0,
            item: {
              type: "message",
              id: "m",
              role: "assistant",
              content: [{ type: "refusal", refusal: "no way" }],
            },
          }) +
          completed(),
      ),
    ],
  },
  {
    name: "resp_backfill_reasoning",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, reasoningEffort: "low" },
    responses: [
      sse(
        created() +
          ev("response.output_item.added", {
            output_index: 0,
            item: { type: "reasoning", id: "rs_7", summary: [] },
          }) +
          ev("response.reasoning_text.delta", { output_index: 0, delta: "raw" }) +
          ev("response.output_item.done", {
            output_index: 0,
            item: {
              type: "reasoning",
              id: "rs_7",
              summary: [],
              content: [{ type: "reasoning_text", text: "raw" }],
            },
          }) +
          textItem(1, "msg_1", ["a"]) +
          completed({}, [{ type: "reasoning", id: "rs_7", encrypted_content: "LATE" }]),
      ),
    ],
  },
  {
    name: "resp_tool_args_done_replace",
    model: resp,
    context: { tools: [bashTool], messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        created() +
          callItem(0, "fc_1", "call_1", "bash", '{"command": "echo \\d"}', ['{"command"']) +
          callItem(1, "fc_2", "call_2", "bash", "", []) +
          completed(),
      ),
    ],
  },
  {
    name: "resp_error_429",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [errBody(429, "Rate limited", "rate_limit_exceeded", { "retry-after": "1" })],
  },
  {
    name: "resp_error_401",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [errBody(401, "Incorrect API key", "invalid_api_key")],
  },
  {
    name: "resp_error_400_plain",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [{ status: 400, headers: { "content-type": "text/plain" }, body: "bad things" }],
  },
  {
    name: "resp_error_no_error_key",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      { status: 502, headers: { "content-type": "application/json" }, body: '{"oops":1}' },
    ],
  },
  {
    name: "resp_chatgpt_usage_limit",
    model: { ...resp, baseUrl: "https://api.openai.com/v1" },
    context: { messages: [user("x")] },
    options: { apiKey: CHATGPT_TOKEN },
    responses: [errBody(429, "limit", "subscription_sharing_usage_limit_exceeded")],
  },
  {
    name: "resp_retry",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, maxRetries: 2, maxRetryDelayMs: 5000 },
    responses: [
      errBody(500, "boom", "server_error", { "retry-after-ms": "1" }),
      errBody(429, "slow", "rate", { "retry-after-ms": "1" }),
      respOk("recovered"),
    ],
  },
  {
    name: "resp_retry_delay_too_long",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, maxRetries: 2, maxRetryDelayMs: 100 },
    responses: [errBody(429, "slow down", "rate", { "retry-after": "30" })],
  },
  {
    name: "resp_should_not_retry",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, maxRetries: 2 },
    responses: [errBody(500, "nope", "x", { "x-should-retry": "false" })],
  },
  {
    name: "resp_split_chunks",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        (created() + textItem(0, "msg_1", ["héllo wörld 🙂"]) + completed()).replace(/\n/g, "\r\n"),
        { chunkSize: 7 },
      ),
    ],
  },
  {
    name: "resp_bad_json",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(created() + "event: x\ndata: {not json\n\n")],
  },
  {
    name: "resp_done_sentinel",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        created() +
          textItem(0, "msg_1", ["a"]) +
          completed() +
          "data: [DONE]\n\n" +
          completed({ id: "ignored" }),
      ),
    ],
  },
  {
    name: "resp_error_in_data",
    model: resp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        created() + `data: ${JSON.stringify({ error: { message: "mid-stream", code: "x" } })}\n\n`,
      ),
    ],
  },

  {
    name: "comp_text_basic",
    model: comp,
    context: { systemPrompt: "You are helpful.", messages: [user("hello")] },
    options: { apiKey: API_KEY, temperature: 0.2, maxTokens: 500 },
    responses: [compOk()],
  },
  {
    name: "comp_tool_use",
    model: comp,
    context: {
      systemPrompt: "sys",
      tools: [readTool, bashTool],
      messages: [
        user("read it"),
        assistant(
          [
            { type: "text", text: "ok" },
            { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
          ],
          comp,
          { stopReason: "toolUse" },
        ),
        toolResult("call_1", "read", [
          { type: "text", text: "line1" },
          { type: "image", data: PNG, mimeType: "image/png" },
        ]),
        user("now run ls"),
      ],
    },
    options: { apiKey: API_KEY, toolChoice: "auto" },
    responses: [
      sse(
        chunk({ role: "assistant", content: null }) +
          chunk({ content: "running " }) +
          chunk({ content: "ls" }) +
          chunk({
            tool_calls: [
              {
                index: 0,
                id: "call_2",
                type: "function",
                function: { name: "bash", arguments: "" },
              },
            ],
          }) +
          chunk({ tool_calls: [{ index: 0, function: { arguments: '{"comm' } }] }) +
          chunk({
            tool_calls: [
              {
                index: 1,
                id: "call_3",
                type: "function",
                function: { name: "read", arguments: '{"path":"b"}' },
              },
            ],
          }) +
          chunk({ tool_calls: [{ index: 0, function: { arguments: 'and":"ls"}' } }] }) +
          chunk({}, {}, "tool_calls") +
          cusage() +
          "data: [DONE]\n\n",
      ),
    ],
  },
  {
    name: "comp_reasoning_content",
    model: compReason,
    context: { systemPrompt: "sys", messages: [user("x")] },
    options: { apiKey: API_KEY, reasoningEffort: "high", maxTokens: 900 },
    responses: [
      sse(
        chunk({ role: "assistant", reasoning_content: "hmm " }) +
          chunk({ reasoning_content: "ok" }) +
          chunk({ content: "answer" }) +
          chunk({}, {}, "stop") +
          cusage() +
          "data: [DONE]\n\n",
      ),
    ],
  },
  {
    name: "comp_reasoning_off",
    model: { ...compReason, thinkingLevelMap: { off: "none" } },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [compOk()],
  },
  {
    name: "comp_reasoning_field_variants",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        chunk({ reasoning: "r1 ", reasoning_content: "" }) +
          chunk({ reasoning_text: "r2" }) +
          chunk({ content: "a" }) +
          chunk({}, {}, "stop") +
          "data: [DONE]\n\n",
      ),
    ],
  },
  {
    name: "comp_deepseek",
    model: {
      ...comp,
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com",
      id: "deepseek-reasoner",
      reasoning: true,
    },
    context: {
      messages: [
        user("x"),
        assistant(
          [
            { type: "thinking", thinking: "prior", thinkingSignature: "reasoning_content" },
            { type: "text", text: "a" },
          ],
          { api: "openai-completions", provider: "deepseek", id: "deepseek-reasoner" },
        ),
        user("again"),
      ],
    },
    options: { apiKey: API_KEY, reasoningEffort: "medium", maxTokens: 100 },
    responses: [compOk()],
  },
  {
    name: "comp_zai_off",
    model: {
      ...comp,
      provider: "zai",
      baseUrl: "https://api.z.ai/api/paas/v4",
      id: "glm",
      reasoning: true,
    },
    context: { tools: [readTool], messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [compOk()],
  },
  {
    name: "comp_qwen_together",
    model: {
      ...comp,
      reasoning: true,
      compat: { thinkingFormat: "qwen", supportsReasoningEffort: true },
    },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, reasoningEffort: "low" },
    responses: [compOk()],
  },
  {
    name: "comp_compat_flags",
    model: {
      ...comp,
      compat: {
        supportsStore: true,
        supportsUsageInStreaming: false,
        maxTokensField: "max_tokens",
        requiresToolResultName: true,
        requiresAssistantAfterToolResult: true,
        requiresNonNullAssistantContent: true,
        requiresToolsWithToolHistory: true,
        supportsStrictMode: true,
      },
    },
    context: {
      messages: [
        user("go"),
        assistant([{ type: "toolCall", id: "c1", name: "read", arguments: {} }], comp, {
          stopReason: "toolUse",
        }),
        toolResult("c1", "read", [{ type: "text", text: "r" }]),
        user("next"),
      ],
    },
    options: { apiKey: API_KEY, maxTokens: 50 },
    responses: [compOk()],
  },
  {
    name: "comp_thinking_as_text",
    model: { ...compReason, compat: { requiresThinkingAsText: true } },
    context: {
      messages: [
        user("x"),
        assistant(
          [
            { type: "thinking", thinking: "deep", thinkingSignature: "reasoning" },
            { type: "text", text: "a" },
          ],
          compReason,
        ),
        user("y"),
      ],
    },
    options: { apiKey: API_KEY },
    responses: [compOk()],
  },
  {
    name: "comp_reasoning_details",
    model: comp,
    context: {
      messages: [
        user("x"),
        assistant(
          [
            {
              type: "thinking",
              thinking: "d",
              thinkingSignature: JSON.stringify([
                { type: "reasoning.text", text: "rt", signature: "s" },
              ]),
            },
            { type: "text", text: "a" },
          ],
          comp,
        ),
        user("y"),
      ],
    },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        chunk({
          role: "assistant",
          reasoning_details: [
            { type: "reasoning.text", text: "a" },
            { type: "reasoning.text", text: "b" },
            { type: "bogus" },
          ],
        }) +
          chunk({ content: "x" }) +
          chunk({}, {}, "stop") +
          "data: [DONE]\n\n",
      ),
    ],
  },
  {
    name: "comp_history_transform",
    model: comp,
    context: {
      systemPrompt: "sys",
      tools: [readTool],
      messages: [
        user("start"),
        assistant(
          [
            { type: "text", text: "from resp" },
            {
              type: "toolCall",
              id: "call_abc|fc_" + "x".repeat(80),
              name: "read",
              arguments: { path: "p" },
            },
          ],
          resp,
          { stopReason: "toolUse" },
        ),
        toolResult("call_abc|fc_" + "x".repeat(80), "read", [{ type: "text", text: "res" }]),
        assistant([{ type: "text", text: "partial" }], comp, { stopReason: "aborted" }),
        assistant([{ type: "toolCall", id: "o".repeat(60), name: "read", arguments: {} }], comp, {
          stopReason: "toolUse",
        }),
        user([
          { type: "text", text: "" },
          { type: "text", text: "see" },
          { type: "image", data: PNG, mimeType: "image/png" },
        ]),
        assistant([{ type: "text", text: "   " }], comp),
      ],
    },
    options: { apiKey: API_KEY },
    responses: [compOk()],
  },
  {
    name: "comp_cache_long",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, cacheRetention: "long", sessionId: "sess-9" },
    responses: [compOk()],
  },
  {
    name: "comp_finish_length",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(chunk({ content: "cut" }) + chunk({}, {}, "length") + cusage() + "data: [DONE]\n\n"),
    ],
  },
  {
    name: "comp_finish_filter",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(chunk({ content: "a" }) + chunk({}, {}, "content_filter") + "data: [DONE]\n\n"),
    ],
  },
  {
    name: "comp_finish_unknown",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(chunk({ content: "a" }) + chunk({}, {}, "brand_new") + "data: [DONE]\n\n")],
  },
  {
    name: "comp_no_finish_reason",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(chunk({ content: "a" }) + "data: [DONE]\n\n")],
  },
  {
    name: "comp_no_finish_reason_ok",
    model: { ...comp, compat: { supportsFinishReason: false } },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(chunk({ content: "a" }) + "data: [DONE]\n\n")],
  },
  {
    name: "comp_usage_in_choice",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [
      sse(
        `data: ${JSON.stringify({ id: "c", model: "other-model", choices: [{ index: 0, delta: { content: "a" }, finish_reason: "stop", usage: { prompt_tokens: 10, completion_tokens: 2, cached_tokens: 3 } }] })}\n\n` +
          "data: [DONE]\n\n",
      ),
    ],
  },
  {
    name: "comp_error_429",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [errBody(429, "Rate limited", "rate_limit_exceeded", { "retry-after": "1" })],
  },
  {
    name: "comp_error_400_plain",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [{ status: 400, headers: { "content-type": "text/plain" }, body: "bad things" }],
  },
  {
    name: "comp_retry",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY, maxRetries: 1 },
    responses: [errBody(503, "unavailable", "x", { "retry-after-ms": "1" }), compOk("recovered")],
  },
  {
    name: "comp_split_chunks",
    model: comp,
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [sse(compOk("héllo 🙂").body, { chunkSize: 5 })],
  },
  {
    name: "comp_openrouter_unported",
    model: { ...comp, provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
    context: { messages: [user("x")] },
    options: { apiKey: API_KEY },
    responses: [compOk()],
    failClosed: true,
  },

  {
    name: "codex_text_basic",
    model: codex,
    context: { systemPrompt: "You are helpful.", messages: [user("hello")] },
    options: {
      apiKey: JWT,
      sessionId: "sess-c1",
      reasoningEffort: "medium",
      temperature: 0.1,
      textVerbosity: "high",
    },
    responses: [
      sse(
        created() +
          textItem(0, "msg_1", ["codex hi"]) +
          ev("response.done", {
            response: { id: "resp_1", status: "completed", usage: usageR, end_turn: true },
          }),
      ),
    ],
  },
  {
    name: "codex_no_session_no_system",
    model: codex,
    context: { messages: [user("hello")] },
    options: { apiKey: JWT, cacheRetention: "none", sessionId: "ignored" },
    responses: [sse(created() + textItem(0, "msg_1", ["x"]) + completed())],
  },
  {
    name: "codex_tool_use",
    model: codex,
    context: {
      systemPrompt: "sys",
      tools: [readTool],
      messages: [
        user("go"),
        assistant(
          [{ type: "toolCall", id: "call_1|fc_1", name: "read", arguments: { path: "a" } }],
          codex,
          { stopReason: "toolUse" },
        ),
        toolResult("call_1|fc_1", "read", [{ type: "text", text: "r" }]),
        user("again"),
      ],
    },
    options: { apiKey: JWT, toolChoice: "auto", serviceTier: "priority" },
    responses: [
      sse(
        created() +
          callItem(0, "fc_2", "call_2", "read", '{"path":"b"}', ['{"path":', '"b"}']) +
          ev("response.completed", {
            response: { id: "resp_1", status: "completed", service_tier: "default", usage: usageR },
          }),
      ),
    ],
  },
  {
    name: "codex_reasoning_off_map",
    model: { ...codex, thinkingLevelMap: { off: null } },
    context: { messages: [user("x")] },
    options: { apiKey: JWT },
    responses: [sse(created() + textItem(0, "msg_1", ["x"]) + completed())],
  },
  {
    name: "codex_reasoning_none",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: JWT, reasoningEffort: "none", reasoningSummary: "concise" },
    responses: [sse(created() + textItem(0, "msg_1", ["x"]) + completed())],
  },
  {
    name: "codex_base_url_variants",
    model: { ...codex, baseUrl: "https://mock.codex.test/backend-api/codex" },
    context: { messages: [user("x")] },
    options: { apiKey: JWT, headers: { "x-extra": "1" } },
    responses: [sse(created() + textItem(0, "msg_1", ["x"]) + completed())],
  },
  {
    name: "codex_error_event",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: JWT },
    responses: [sse(created() + ev("error", { code: "boom", message: "bad" }))],
  },
  {
    name: "codex_response_failed",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: JWT },
    responses: [
      sse(
        created() +
          ev("response.failed", { response: { error: { code: "c", message: "failed hard" } } }),
      ),
    ],
  },
  {
    name: "codex_unknown_status",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: JWT },
    responses: [
      sse(
        created() +
          textItem(0, "msg_1", ["x"]) +
          ev("response.completed", { response: { id: "r", status: "weird", usage: usageR } }),
      ),
    ],
  },
  {
    name: "codex_usage_limit_429",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: JWT },
    responses: [
      {
        status: 429,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          error: { code: "usage_limit_reached", message: "limit", plan_type: "PLUS", resets_at: 1 },
        }),
      },
    ],
  },
  {
    name: "codex_http_500_plain",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: JWT },
    responses: [
      { status: 500, headers: { "content-type": "text/plain" }, body: "upstream exploded" },
    ],
  },
  {
    name: "codex_retry",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: JWT, maxRetries: 1 },
    responses: [
      { status: 503, headers: { "retry-after-ms": "1" }, body: "service unavailable" },
      sse(created() + textItem(0, "msg_1", ["ok"]) + completed()),
    ],
  },
  {
    name: "codex_terminal_429_quirk_retries",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: JWT, maxRetries: 2 },
    responses: [1, 2, 3].map(() => ({ status: 429, headers: {}, body: "insufficient_quota" })),
  },
  {
    name: "codex_bad_token",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: "not-a-jwt" },
    responses: [],
  },
  {
    name: "codex_truncated",
    model: codex,
    context: { messages: [user("x")] },
    options: { apiKey: JWT },
    responses: [sse(created() + textItem(0, "msg_1", ["cut"]))],
  },
];

const KEEP = [
  "authorization",
  "accept",
  "content-type",
  "content-encoding",
  "openai-beta",
  "chatgpt-account-id",
  "session-id",
  "x-client-request-id",
  "x-session-id",
  "originator",
  "x-extra",
  "x-model",
];
const pickHeaders = (h) => {
  const out = {};
  for (const k of KEEP) {
    const v = h.get(k);
    if (v != null) out[k] = redact(v);
  }
  return out;
};
const bodyText = (body, headers) => {
  if (typeof body === "string") return redact(body);
  const bytes =
    headers.get("content-encoding") === "zstd" ? zlib.zstdDecompressSync(body) : Buffer.from(body);
  return redact(bytes.toString("utf8"));
};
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

async function runScenario(sc) {
  const requests = [];
  const queue = sc.responses.map((r) => ({ ...r }));
  const fetch = async (url, init) => {
    const u = new URL(typeof url === "string" ? url : url.url);
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers);
    requests.push({
      kind: "request",
      path: u.pathname + u.search,
      method: init.method,
      headers: pickHeaders(headers),
      bodyText: bodyText(init.body, headers),
    });
    const next = queue.shift();
    if (!next) throw new Error("scripted queue empty");
    return mkResponse(next);
  };
  const options = {
    ...sc.options,
    fetch,
    ...(sc.model.api === "openai-codex-responses" ? { transport: "sse" } : {}),
  };
  const events = [];
  try {
    for await (const e of STREAMS[sc.model.api](sc.model, normalizeContext(sc.context), options))
      events.push(jsonRound(normEvent(e)));
  } catch (error) {
    events.push({ type: "thrown", message: String(error.message) });
  }
  return { requests, events };
}

const input = (sc) =>
  jsonRound({
    ...sc,
    secrets: Object.fromEntries(SECRETS.map(([real, ph]) => [ph, real])),
    options: { ...sc.options, apiKey: undefined },
    apiKeyPlaceholder: sc.options?.apiKey ? redact(sc.options.apiKey) : undefined,
  });
for (const f of readdirSync(here)) if (f.endsWith(".json")) rmSync(join(here, f));
mkdirSync(here, { recursive: true });
let count = 0;
for (const sc of scenarios) {
  const expected = await runScenario(sc);
  writeFileSync(
    join(here, `${sc.name}.json`),
    JSON.stringify({ input: input(sc), expected }, null, 1) + "\n",
  );
  count++;
}
console.log(`wrote ${count} scenarios`);
