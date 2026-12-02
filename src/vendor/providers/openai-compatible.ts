// Adapter for the OpenAI Chat Completions API and services that copy it: OpenAI, Mistral,
// DeepInfra, OpenRouter, LM Studio, Ollama's /v1 endpoint, and any user-configured base URL
// (build plan task 1.4). Differences between services live in presets, not in branches.
import { ProviderError, errorFromResponse } from "./errors.js";
import { bodyText, joinUrl, send, type FetchLike } from "./http.js";
import { parseSse } from "./sse.js";
import { assertSupported, guardStream } from "./stream.js";
import type {
  Capabilities,
  ChatMessage,
  ChatRequest,
  ModelInfo,
  Provider,
  StopReason,
  StreamEvent,
  ToolDefinition,
} from "./types.js";

export interface OpenAICompatiblePreset {
  /** Provider id (chat-format.md §2.3). */
  id: string;
  baseUrl: string;
  /** Capabilities for a model; unknown models should get conservative answers. */
  capabilities(model: string): Capabilities;
  /** Send `max_completion_tokens` instead of `max_tokens` (newer OpenAI models require it). */
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  /** Models that reject a temperature other than the default. */
  omitTemperature?: (model: string) => boolean;
  /** Ask for token usage with `stream_options.include_usage` (some servers reject it). */
  requestUsage?: boolean;
  /** Rewrite tool call ids into a form the service accepts (Mistral wants 9 alphanumerics). */
  toolCallId?: (id: string) => string;
  /** The server can't stream (GPT4All): send `stream: false` and read one JSON response. */
  noStreaming?: boolean;
}

export interface OpenAICompatibleOptions {
  /** A preset name or a custom preset. */
  preset: OpenAICompatiblePresetName | OpenAICompatiblePreset;
  /** HTTP function (the platform's fetch, or a wrapper). */
  fetch: FetchLike;
  /** Bearer token. Optional for local servers. */
  apiKey?: string;
  /** Overrides the preset's base URL, for example a self-hosted server. */
  baseUrl?: string;
  /** Extra headers, for example OpenRouter's `HTTP-Referer` and `X-Title`. */
  headers?: Record<string, string>;
  /** Overrides the preset's capabilities, for a generic endpoint the user describes. */
  capabilities?: Partial<Capabilities> | ((model: string) => Partial<Capabilities>);
}

const caps = (toolCalls: boolean, images: boolean): Capabilities => ({
  streaming: true,
  toolCalls,
  images,
});

/** Deterministic 9-character [a-zA-Z0-9] id, as Mistral requires for tool calls. */
export function mistralToolCallId(id: string): string {
  if (/^[a-zA-Z0-9]{9}$/.test(id)) return id;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return (h1.toString(36) + h2.toString(36) + "000000000").slice(0, 9);
}

/**
 * Local models known to call tools reliably, from the plugin's
 * src/Plugin/ObsidianAgent/ToolSupportTier.ts (KNOWN_GOOD_LOCAL_MODELS). Others may emit the
 * tool-call format but unreliably, so tools are off for them unless the user enables them.
 */
const KNOWN_TOOL_MODELS = [
  "llama3.1",
  "llama3.2",
  "llama3.3",
  "qwen2.5",
  "qwen2.5-coder",
  "qwen3",
  "mistral",
  "mixtral",
  "hermes3",
  "command-r",
  "firefunction",
  "functionary",
  "nexusraven",
  "granite3",
];

export function isKnownToolModel(model: string): boolean {
  const lower = model.toLowerCase();
  return KNOWN_TOOL_MODELS.some((name) => lower.includes(name));
}

export const OPENAI_COMPATIBLE_PRESETS = {
  openai: {
    id: "openai",
    baseUrl: "https://api.openai.com/v1",
    maxTokensField: "max_completion_tokens",
    omitTemperature: (m: string) => /^(o\d|gpt-5)/.test(m),
    requestUsage: true,
    capabilities: (m: string) =>
      /^(gpt-3\.5|davinci|babbage)/.test(m)
        ? caps(/^gpt-3\.5/.test(m), false)
        : caps(true, /^(gpt-4o|gpt-4\.1|gpt-5|o\d)/.test(m)),
  },
  mistral: {
    id: "mistral",
    baseUrl: "https://api.mistral.ai/v1",
    toolCallId: mistralToolCallId,
    capabilities: (m: string) =>
      caps(true, /pixtral|mistral-(medium|small)-(2|latest)|mistral-large-2411/.test(m)),
  },
  deepinfra: {
    id: "openai-compatible",
    baseUrl: "https://api.deepinfra.com/v1/openai",
    // Tool calling and image input vary by model on DeepInfra; users enable them per model.
    capabilities: () => caps(false, false),
  },
  openrouter: {
    id: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    requestUsage: true,
    capabilities: () => caps(false, false),
  },
  lmstudio: {
    id: "lmstudio",
    baseUrl: "http://localhost:1234/v1",
    capabilities: () => caps(false, false),
  },
  ollama: {
    id: "ollama",
    baseUrl: "http://localhost:11434/v1",
    capabilities: (m: string) =>
      caps(
        isKnownToolModel(m),
        /llava|vision|bakllava|moondream|minicpm-v|gemma3|qwen2\.5vl|qwen2\.5-vl|mistral-small3\.[12]/i.test(
          m,
        ),
      ),
  },
  gpt4all: {
    id: "gpt4all",
    baseUrl: "http://localhost:4891/v1",
    noStreaming: true,
    capabilities: () => ({ streaming: false, toolCalls: false, images: false }),
  },
  generic: {
    id: "openai-compatible",
    baseUrl: "",
    capabilities: () => caps(false, false),
  },
} satisfies Record<string, OpenAICompatiblePreset>;

export type OpenAICompatiblePresetName = keyof typeof OPENAI_COMPATIBLE_PRESETS;

type OpenAIContentPart =
  { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

type OpenAIMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | OpenAIContentPart[] }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

/** Translate neutral messages into Chat Completions messages. */
export function toOpenAIMessages(
  request: Pick<ChatRequest, "system" | "messages">,
  toolCallId: (id: string) => string = (id) => id,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  if (request.system) out.push({ role: "system", content: request.system });
  for (const message of request.messages) out.push(...translate(message, toolCallId));
  return out;
}

function translate(message: ChatMessage, toolCallId: (id: string) => string): OpenAIMessage[] {
  if (message.role === "assistant") {
    const text = message.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    const calls = message.content.flatMap((b) =>
      b.type === "tool_call"
        ? [
            {
              id: toolCallId(b.id),
              type: "function" as const,
              function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
            },
          ]
        : [],
    );
    return [
      {
        role: "assistant",
        content: text || (calls.length ? null : ""),
        ...(calls.length ? { tool_calls: calls } : {}),
      },
    ];
  }
  // Tool results become `tool` messages, which must come right after the assistant's calls.
  const out: OpenAIMessage[] = message.content.flatMap((b) =>
    b.type === "tool_result"
      ? [
          {
            role: "tool" as const,
            tool_call_id: toolCallId(b.callId),
            content: b.isError ? `[error] ${b.content}` : b.content,
          },
        ]
      : [],
  );
  const parts: OpenAIContentPart[] = message.content.flatMap((b): OpenAIContentPart[] => {
    if (b.type === "text") return [{ type: "text", text: b.text }];
    if (b.type === "image")
      return [{ type: "image_url", image_url: { url: `data:${b.mediaType};base64,${b.data}` } }];
    return [];
  });
  if (parts.length) {
    const textOnly = parts.every((p) => p.type === "text");
    out.push({
      role: "user",
      content: textOnly ? parts.map((p) => (p as { text: string }).text).join("\n\n") : parts,
    });
  }
  return out;
}

function toOpenAITools(tools: ToolDefinition[]) {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
}

/** The JSON body sent to `/chat/completions`. Exported for tests. */
export function buildRequestBody(
  preset: OpenAICompatiblePreset,
  request: ChatRequest,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: toOpenAIMessages(request, preset.toolCallId),
    stream: !preset.noStreaming,
  };
  if (request.tools?.length) body.tools = toOpenAITools(request.tools);
  if (request.maxTokens !== undefined)
    body[preset.maxTokensField ?? "max_tokens"] = request.maxTokens;
  if (request.temperature !== undefined && !preset.omitTemperature?.(request.model))
    body.temperature = request.temperature;
  if (preset.requestUsage && !preset.noStreaming) body.stream_options = { include_usage: true };
  return body;
}

const STOP_REASONS: Record<string, StopReason> = {
  stop: "end",
  tool_calls: "tool_calls",
  function_call: "tool_calls",
  length: "max_tokens",
  content_filter: "other",
};

interface PendingCall {
  id: string;
  name: string;
  args: string;
}

interface Chunk {
  error?: { message?: string; code?: unknown } | string;
  choices?: {
    delta?: {
      content?: string | null;
      tool_calls?: {
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

/** Turn a Chat Completions SSE stream (as text chunks) into neutral events. Exported for tests. */
export async function* parseChatCompletionStream(
  provider: string,
  chunks: AsyncIterable<string>,
): AsyncGenerator<StreamEvent> {
  const calls: PendingCall[] = [];
  const byIndex = new Map<number, PendingCall>();
  let finish: string | null = null;
  let usage: { inputTokens: number; outputTokens: number } | undefined;

  for await (const event of parseSse(chunks)) {
    const data = event.data.trim();
    if (data === "[DONE]") break;
    if (data === "") continue;
    let chunk: Chunk;
    try {
      chunk = JSON.parse(data) as Chunk;
    } catch {
      throw new ProviderError("bad_response", `${provider} sent a stream chunk that isn't JSON`, {
        provider,
      });
    }
    if (chunk.error) {
      const message =
        typeof chunk.error === "string" ? chunk.error : (chunk.error.message ?? "unknown error");
      const kind = /context|too long|maximum.*tokens/i.test(message) ? "context_length" : "server";
      throw new ProviderError(kind, `${provider} reported an error mid-stream: ${message}`, {
        provider,
      });
    }
    if (chunk.usage && typeof chunk.usage.prompt_tokens === "number") {
      usage = {
        inputTokens: chunk.usage.prompt_tokens,
        outputTokens: chunk.usage.completion_tokens ?? 0,
      };
    }
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    const content = choice.delta?.content;
    if (typeof content === "string" && content !== "") yield { type: "text", text: content };
    for (const delta of choice.delta?.tool_calls ?? []) {
      let call: PendingCall | undefined;
      if (typeof delta.index === "number") {
        call = byIndex.get(delta.index);
      } else if (delta.id) {
        // DeepInfra and some local servers omit `index`; match by id instead.
        call = calls.find((c) => c.id === delta.id);
      } else {
        call = calls[calls.length - 1];
      }
      if (!call) {
        call = { id: delta.id ?? "", name: "", args: "" };
        calls.push(call);
        if (typeof delta.index === "number") byIndex.set(delta.index, call);
      }
      if (delta.id && !call.id) call.id = delta.id;
      if (delta.function?.name)
        call.name += call.name && call.name === delta.function.name ? "" : delta.function.name;
      if (delta.function?.arguments) call.args += delta.function.arguments;
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }

  for (const [i, call] of calls.entries()) {
    yield {
      type: "tool_call",
      id: call.id || `call_${i}`,
      name: call.name,
      ...parseToolInput(call.args),
    };
  }
  if (usage) yield { type: "usage", usage };
  // Some servers say "stop" even when the reply is tool calls.
  const stopReason = calls.length
    ? "tool_calls"
    : finish
      ? (STOP_REASONS[finish] ?? "other")
      : "end";
  yield { type: "done", stopReason };
}

/** Turn a non-streaming Chat Completions response into the same events a stream gives. */
export async function* parseChatCompletion(
  provider: string,
  text: string,
): AsyncGenerator<StreamEvent> {
  let json: {
    model?: string;
    choices?: {
      message?: {
        content?: string | null;
        tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
      };
      finish_reason?: string | null;
    }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new ProviderError("bad_response", `${provider} returned a response that isn't JSON`, {
      provider,
    });
  }
  const choice = json.choices?.[0];
  if (!choice)
    throw new ProviderError("bad_response", `${provider} returned no choices`, { provider });
  if (json.model) yield { type: "model", model: json.model };
  const content = choice.message?.content;
  if (content) yield { type: "text", text: content };
  const calls = choice.message?.tool_calls ?? [];
  for (const [i, call] of calls.entries()) {
    yield {
      type: "tool_call",
      id: call.id || `call_${i}`,
      name: call.function?.name ?? "",
      ...parseToolInput(call.function?.arguments ?? ""),
    };
  }
  if (json.usage && typeof json.usage.prompt_tokens === "number") {
    yield {
      type: "usage",
      usage: {
        inputTokens: json.usage.prompt_tokens,
        outputTokens: json.usage.completion_tokens ?? 0,
      },
    };
  }
  const finish = choice.finish_reason;
  yield {
    type: "done",
    stopReason: calls.length ? "tool_calls" : finish ? (STOP_REASONS[finish] ?? "other") : "end",
  };
}

/** Parse streamed tool-call JSON; invalid input is reported, not thrown (see ToolCallBlock). */
export function parseToolInput(raw: string): { input: unknown; invalidInput?: string } {
  if (raw.trim() === "") return { input: {} };
  try {
    return { input: JSON.parse(raw) };
  } catch {
    return { input: {}, invalidInput: raw };
  }
}

export class OpenAICompatibleProvider implements Provider {
  readonly id: string;
  private readonly preset: OpenAICompatiblePreset;
  private readonly baseUrl: string;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.preset =
      typeof options.preset === "string"
        ? OPENAI_COMPATIBLE_PRESETS[options.preset]
        : options.preset;
    this.id = this.preset.id;
    this.baseUrl = options.baseUrl ?? this.preset.baseUrl;
    if (!this.baseUrl) throw new Error("An OpenAI-compatible provider needs a base URL");
  }

  capabilities(model: string): Capabilities {
    const o = this.options.capabilities;
    const overrides = typeof o === "function" ? o(model) : o;
    return { ...this.preset.capabilities(model), ...overrides };
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: this.preset.noStreaming ? "application/json" : "text/event-stream",
      ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {}),
      ...this.options.headers,
    };
  }

  async listModels(options: { signal?: ChatRequest["signal"] } = {}): Promise<ModelInfo[]> {
    const response = await send(this.options.fetch, this.id, joinUrl(this.baseUrl, "models"), {
      method: "GET",
      headers: { ...this.headers(), Accept: "application/json" },
      signal: options.signal,
    });
    const text = await response.text();
    if (response.status < 200 || response.status >= 300) {
      throw errorFromResponse(this.id, response.status, text, response.headers.get("retry-after"));
    }
    let json: { data?: unknown };
    try {
      json = JSON.parse(text) as { data?: unknown };
    } catch {
      throw new ProviderError("bad_response", `${this.id} returned a model list that isn't JSON`, {
        provider: this.id,
      });
    }
    if (!Array.isArray(json.data)) {
      throw new ProviderError("bad_response", `${this.id} returned a model list without "data"`, {
        provider: this.id,
      });
    }
    return json.data.flatMap((m: Record<string, unknown>) => {
      if (typeof m?.id !== "string") return [];
      const info: ModelInfo = { id: m.id };
      if (typeof m.name === "string") info.name = m.name;
      const ctx = m.context_length ?? m.context_window ?? m.max_context_length;
      if (typeof ctx === "number") info.contextWindow = ctx;
      return [info];
    });
  }

  stream(request: ChatRequest): AsyncIterable<StreamEvent> {
    assertSupported(this.id, request, this.capabilities(request.model));
    const body = JSON.stringify(buildRequestBody(this.preset, request));
    const run = async function* (this: OpenAICompatibleProvider): AsyncGenerator<StreamEvent> {
      const response = await send(
        this.options.fetch,
        this.id,
        joinUrl(this.baseUrl, "chat/completions"),
        {
          method: "POST",
          headers: this.headers(),
          body,
          signal: request.signal,
        },
      );
      if (response.status < 200 || response.status >= 300) {
        throw errorFromResponse(
          this.id,
          response.status,
          await response.text(),
          response.headers.get("retry-after"),
        );
      }
      if (this.preset.noStreaming) yield* parseChatCompletion(this.id, await response.text());
      else yield* parseChatCompletionStream(this.id, bodyText(response));
    }.call(this);
    return guardStream(run, request.signal);
  }
}
