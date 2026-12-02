// Adapter for Anthropic's Messages API (build plan task 1.5), built on the official SDK, which
// runs in browsers and in the Obsidian plugin. The caller's HTTP function is plugged in through
// the SDK's `fetch` option, so the same transport rules apply as for the other adapters (D8).
import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlockParam,
  BetaMessageParam,
  BetaRawMessageStreamEvent,
  BetaTool,
  MessageCreateParamsStreaming,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { ProviderError, errorFromResponse, type ProviderErrorKind } from "./errors.js";
import type { FetchLike, ResponseLike } from "./http.js";
import { parseToolInput } from "./openai-compatible.js";
import { assertSupported, guardStream } from "./stream.js";
import type {
  Capabilities,
  ChatMessage,
  ChatRequest,
  ModelInfo,
  Provider,
  StopReason,
  StreamEvent,
  ThinkingBlock,
} from "./types.js";

export interface AnthropicOptions {
  /**
   * Omit when the transport adds the key itself (the desktop app's Rust side, D12); a stand-in
   * value is then sent, which that transport drops.
   */
  apiKey?: string;
  /** HTTP function; defaults to the global fetch. */
  fetch?: FetchLike;
  /** For a proxy or Claude Platform on AWS. Server-side refusal fallbacks are only sent to the default API. */
  baseUrl?: string;
  /**
   * Set when `baseUrl` is only a local hop that forwards to Anthropic's own API (the app's
   * `rust://` transport), so features reserved for the default API, such as refusal fallbacks,
   * still apply.
   */
  defaultApi?: boolean;
  /**
   * Opt into server-side refusal fallbacks (`fallbacks: "default"`) on the models that support
   * them. On by default: a safety decline is re-run on Anthropic's recommended model instead of
   * ending the reply; the switch is reported as a `fallback` stream event.
   */
  refusalFallbacks?: boolean;
  /** Automatic prompt caching of the conversation prefix. On by default. */
  promptCaching?: boolean;
  /** Retries the SDK makes for 408/409/429/5xx and connection errors. Default 2. */
  maxRetries?: number;
}

export const ANTHROPIC_PROVIDER_ID = "anthropic";

/** Models that accept the `"default"` server-side fallback form (claude-api skill, 2026-10). */
const FALLBACK_MODELS = new Set([
  "claude-fable-5-1",
  "claude-opus-5-5",
  "claude-opus-5",
  "claude-sonnet-5-5",
]);
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** Default `max_tokens` when the request doesn't set one (streaming, so large is fine). */
export function defaultMaxTokens(model: string): number {
  if (/^claude-3-(haiku|opus|sonnet)/.test(model)) return 4096;
  if (/^claude-3-5/.test(model)) return 8192;
  if (/^claude-(3-7|sonnet-4|opus-4-[01])/.test(model) && !/^claude-sonnet-4-[56]/.test(model))
    return 32000;
  return 64000;
}

type AnthropicBlock = BetaContentBlockParam;

/** Translate neutral messages into Messages API messages. Exported for tests. */
export function toAnthropicMessages(messages: ChatMessage[]): BetaMessageParam[] {
  return messages.flatMap((message) => {
    const blocks: AnthropicBlock[] = [];
    // Tool results must come first in a user message.
    const ordered =
      message.role === "user"
        ? [
            ...message.content.filter((b) => b.type === "tool_result"),
            ...message.content.filter((b) => b.type !== "tool_result"),
          ]
        : message.content;
    for (const b of ordered) {
      if (b.type === "text") {
        if (b.text !== "") blocks.push({ type: "text", text: b.text });
      } else if (b.type === "image") {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: b.mediaType as "image/png", data: b.data },
        });
      } else if (b.type === "tool_result") {
        blocks.push({
          type: "tool_result",
          tool_use_id: b.callId,
          content: b.content,
          ...(b.isError ? { is_error: true } : {}),
        });
      } else if (b.type === "tool_call") {
        const input =
          b.input !== null && typeof b.input === "object" && !Array.isArray(b.input) ? b.input : {};
        blocks.push({
          type: "tool_use",
          id: b.id,
          name: b.name,
          input: input as Record<string, unknown>,
        });
      } else if (b.type === "thinking") {
        // Only Anthropic's own signed blocks can be sent back, unchanged.
        if (b.provider !== undefined && b.provider !== ANTHROPIC_PROVIDER_ID) continue;
        if (b.redactedData !== undefined)
          blocks.push({ type: "redacted_thinking", data: b.redactedData });
        else if (b.signature !== undefined)
          blocks.push({ type: "thinking", thinking: b.text, signature: b.signature });
      }
    }
    return blocks.length ? [{ role: message.role, content: blocks }] : [];
  });
}

export interface AnthropicRequestBody extends MessageCreateParamsStreaming {
  betas?: string[];
}

/** The request sent to `POST /v1/messages`. Exported for tests. */
export function buildAnthropicBody(
  request: ChatRequest,
  options: Pick<
    AnthropicOptions,
    "refusalFallbacks" | "promptCaching" | "baseUrl" | "defaultApi"
  > = {},
): AnthropicRequestBody {
  const body: AnthropicRequestBody = {
    model: request.model,
    max_tokens: request.maxTokens ?? defaultMaxTokens(request.model),
    messages: toAnthropicMessages(request.messages),
    stream: true,
  };
  if (request.system) body.system = request.system;
  if (request.tools?.length) {
    body.tools = request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as BetaTool.InputSchema,
      // Stream large tool inputs as they're generated; parse failures surface as invalidInput.
      eager_input_streaming: true,
    }));
  }
  // `temperature` is never sent: the API version SDK 1.x uses (2026-10-21) rejects it, and the
  // top_p and top_k sampling parameters, on every Claude model.
  if (options.promptCaching !== false) body.cache_control = { type: "ephemeral" };
  if (
    options.refusalFallbacks !== false &&
    (!options.baseUrl || options.defaultApi === true) &&
    FALLBACK_MODELS.has(request.model)
  ) {
    body.fallbacks = "default";
    body.betas = [FALLBACK_BETA];
  }
  return body;
}

const STOP_REASONS: Record<string, StopReason> = {
  end_turn: "end",
  stop_sequence: "end",
  tool_use: "tool_calls",
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  refusal: "refusal",
};

type OpenBlock =
  | { kind: "text" }
  | { kind: "thinking"; text: string; signature?: string }
  | { kind: "redacted"; data: string }
  | { kind: "tool"; id: string; name: string; json: string }
  | { kind: "other" };

/** Turn the SDK's raw stream events into neutral events. Exported for tests. */
export async function* translateAnthropicStream(
  events: AsyncIterable<BetaRawMessageStreamEvent>,
): AsyncGenerator<StreamEvent> {
  const open = new Map<number, OpenBlock>();
  let stop: string | null = null;
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let sawUsage = false;

  for await (const event of events) {
    switch (event.type) {
      case "message_start": {
        yield { type: "model", model: event.message.model };
        const u = event.message.usage;
        usage.cacheReadTokens = u.cache_read_input_tokens ?? 0;
        usage.cacheWriteTokens = u.cache_creation_input_tokens ?? 0;
        usage.inputTokens = (u.input_tokens ?? 0) + usage.cacheReadTokens + usage.cacheWriteTokens;
        usage.outputTokens = u.output_tokens ?? 0;
        sawUsage = true;
        break;
      }
      case "content_block_start": {
        const b = event.content_block;
        if (b.type === "text") {
          open.set(event.index, { kind: "text" });
          if (b.text) yield { type: "text", text: b.text };
        } else if (b.type === "thinking") {
          open.set(event.index, {
            kind: "thinking",
            text: b.thinking ?? "",
            signature: b.signature || undefined,
          });
        } else if (b.type === "redacted_thinking") {
          open.set(event.index, { kind: "redacted", data: b.data });
        } else if (b.type === "tool_use") {
          open.set(event.index, { kind: "tool", id: b.id, name: b.name, json: "" });
        } else if (b.type === "fallback") {
          open.set(event.index, { kind: "other" });
          yield { type: "fallback", from: b.from.model, to: b.to.model };
        } else {
          open.set(event.index, { kind: "other" });
        }
        break;
      }
      case "content_block_delta": {
        const block = open.get(event.index);
        const d = event.delta;
        if (d.type === "text_delta") {
          if (d.text) yield { type: "text", text: d.text };
        } else if (d.type === "input_json_delta" && block?.kind === "tool") {
          block.json += d.partial_json;
        } else if (d.type === "thinking_delta" && block?.kind === "thinking") {
          block.text += d.thinking;
        } else if (d.type === "signature_delta" && block?.kind === "thinking") {
          block.signature = d.signature;
        }
        break;
      }
      case "content_block_stop": {
        const block = open.get(event.index);
        open.delete(event.index);
        if (block?.kind === "tool") {
          yield {
            type: "tool_call",
            id: block.id,
            name: block.name,
            ...parseToolInput(block.json),
          };
        } else if (block?.kind === "thinking") {
          const thinking: ThinkingBlock = {
            type: "thinking",
            text: block.text,
            provider: ANTHROPIC_PROVIDER_ID,
          };
          if (block.signature) thinking.signature = block.signature;
          yield { type: "thinking", block: thinking };
        } else if (block?.kind === "redacted") {
          yield {
            type: "thinking",
            block: {
              type: "thinking",
              text: "",
              redactedData: block.data,
              provider: ANTHROPIC_PROVIDER_ID,
            },
          };
        }
        break;
      }
      case "message_delta": {
        if (event.delta.stop_reason) stop = event.delta.stop_reason;
        const u = event.usage;
        if (u) {
          if (typeof u.output_tokens === "number") usage.outputTokens = u.output_tokens;
          if (typeof u.input_tokens === "number") {
            usage.cacheReadTokens = u.cache_read_input_tokens ?? usage.cacheReadTokens;
            usage.cacheWriteTokens = u.cache_creation_input_tokens ?? usage.cacheWriteTokens;
            usage.inputTokens = u.input_tokens + usage.cacheReadTokens + usage.cacheWriteTokens;
          }
          sawUsage = true;
        }
        break;
      }
      case "message_stop":
        break;
    }
  }
  if (sawUsage) {
    yield {
      type: "usage",
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        ...(usage.cacheReadTokens ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(usage.cacheWriteTokens ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
      },
    };
  }
  yield { type: "done", stopReason: stop ? (STOP_REASONS[stop] ?? "other") : "end" };
}

const ERROR_TYPES: Record<string, ProviderErrorKind> = {
  authentication_error: "auth",
  permission_error: "auth",
  not_found_error: "not_found",
  rate_limit_error: "rate_limit",
  overloaded_error: "server",
  api_error: "server",
  request_too_large: "context_length",
  invalid_request_error: "invalid_request",
  timeout_error: "timeout",
};

/** Map an SDK error to a ProviderError. Abort errors are passed through for guardStream. */
export function toProviderError(e: unknown): unknown {
  const provider = ANTHROPIC_PROVIDER_ID;
  if (e instanceof Anthropic.APIUserAbortError) return e;
  if (e instanceof Anthropic.APIConnectionTimeoutError) {
    return new ProviderError("timeout", "The request to Anthropic timed out", {
      provider,
      cause: e,
    });
  }
  if (e instanceof Anthropic.APIConnectionError) {
    return new ProviderError("network", `Couldn't reach Anthropic: ${e.message}`, {
      provider,
      cause: e,
    });
  }
  if (e instanceof Anthropic.APIError) {
    const body = (e.error ?? {}) as { error?: { type?: string; message?: string } };
    const text = JSON.stringify(body);
    if (typeof e.status === "number") {
      return errorFromResponse(provider, e.status, text, e.headers?.get("retry-after"));
    }
    // An error event inside an open stream (for example overloaded_error) has no status.
    const kind = ERROR_TYPES[body.error?.type ?? ""] ?? "unknown";
    return new ProviderError(
      kind,
      `Anthropic reported an error mid-stream: ${body.error?.message ?? e.message}`,
      { provider, cause: e },
    );
  }
  return e;
}

type Globals = {
  Response: new (
    body: unknown,
    init: { status: number; headers: Record<string, string> },
  ) => unknown;
  ReadableStream: new (source: {
    pull(controller: { enqueue(c: Uint8Array): void; close(): void }): Promise<void>;
    cancel?(): void;
  }) => unknown;
};

/** Headers the SDK reads from responses (errors, retries, request ids). */
const RESPONSE_HEADERS = [
  "content-type",
  "retry-after",
  "retry-after-ms",
  "request-id",
  "x-should-retry",
];

/**
 * Adapt an injected FetchLike to the `fetch` the SDK expects. Real Response objects pass
 * through; anything else (for example a wrapper around Obsidian's requestUrl) is rebuilt.
 */
export function sdkFetch(fetch: FetchLike) {
  const g = globalThis as unknown as Partial<Globals>;
  return async (
    input: unknown,
    init?: { method?: string; headers?: unknown; body?: unknown; signal?: unknown },
  ) => {
    const url =
      typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
    const headers: Record<string, string> = {};
    const h = init?.headers as
      | { forEach?: (cb: (v: string, k: string) => void) => void }
      | [string, string][]
      | Record<string, string>
      | undefined;
    if (h && typeof (h as { forEach?: unknown }).forEach === "function" && !Array.isArray(h)) {
      (h as { forEach: (cb: (v: string, k: string) => void) => void }).forEach(
        (v, k) => (headers[k] = v),
      );
    } else if (Array.isArray(h)) {
      for (const [k, v] of h) headers[k] = v;
    } else if (h) {
      Object.assign(headers, h);
    }
    const res = await fetch(url, {
      method: init?.method ?? "GET",
      headers,
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
      ...(init?.signal ? { signal: init.signal as never } : {}),
    });
    if (g.Response && res instanceof (g.Response as unknown as new () => object)) return res;
    if (!g.Response) throw new Error("Response is not available in this runtime");
    const outHeaders: Record<string, string> = {};
    for (const name of RESPONSE_HEADERS) {
      const v = res.headers.get(name);
      if (v !== null) outHeaders[name] = v;
    }
    return new g.Response(await toBody(res, g), { status: res.status, headers: outHeaders });
  };
}

async function toBody(res: ResponseLike, g: Partial<Globals>): Promise<unknown> {
  const body = res.body as
    | {
        getReader?: () => {
          read(): Promise<{ done: boolean; value?: unknown }>;
          cancel?(): Promise<void>;
        };
      }
    | undefined;
  const ReadableStreamCtor = g.ReadableStream;
  if (!body || !ReadableStreamCtor) return res.text();
  const reader = typeof body.getReader === "function" ? body.getReader() : null;
  const iterator = reader ? null : (body as AsyncIterable<unknown>)[Symbol.asyncIterator]?.();
  if (!reader && !iterator) return res.text();
  const encoder = new (
    globalThis as unknown as { TextEncoder: new () => { encode(s: string): Uint8Array } }
  ).TextEncoder();
  return new ReadableStreamCtor({
    async pull(controller) {
      const next = reader ? await reader.read() : await iterator!.next();
      if (next.done) controller.close();
      else
        controller.enqueue(
          typeof next.value === "string" ? encoder.encode(next.value) : (next.value as Uint8Array),
        );
    },
    cancel() {
      void reader?.cancel?.();
      void iterator?.return?.();
    },
  });
}

export class AnthropicProvider implements Provider {
  readonly id = ANTHROPIC_PROVIDER_ID;
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicOptions) {
    const apiKey = options.apiKey ?? "added-by-transport";
    this.client = new Anthropic({
      apiKey,
      // SDK 1.x sends the key as `Authorization: Bearer` by default. Keep the long-standing
      // `X-Api-Key` header instead (what browsers' CORS preflight and Anthropic's docs expect for
      // `dangerouslyAllowBrowser` clients); `Authorization: null` stops the bearer copy.
      defaultHeaders: { "X-Api-Key": apiKey, Authorization: null },
      ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
      ...(options.fetch ? { fetch: sdkFetch(options.fetch) as never } : {}),
      maxRetries: options.maxRetries ?? 2,
      // This package runs in the app's webview and in Obsidian; keys stay on the user's machine.
      dangerouslyAllowBrowser: true,
    });
  }

  capabilities(model: string): Capabilities {
    const claude = model.startsWith("claude-");
    return { streaming: true, toolCalls: claude, images: claude };
  }

  async listModels(options: { signal?: ChatRequest["signal"] } = {}): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    try {
      for await (const m of this.client.models.list(
        { limit: 1000 },
        { signal: options.signal as never },
      )) {
        const info: ModelInfo = { id: m.id, name: m.display_name };
        const extra = m as unknown as { max_input_tokens?: number; max_tokens?: number };
        if (typeof extra.max_input_tokens === "number") info.contextWindow = extra.max_input_tokens;
        if (typeof extra.max_tokens === "number") info.maxOutputTokens = extra.max_tokens;
        models.push(info);
      }
    } catch (e) {
      throw toProviderError(e);
    }
    return models;
  }

  stream(request: ChatRequest): AsyncIterable<StreamEvent> {
    assertSupported(this.id, request, this.capabilities(request.model));
    const body = buildAnthropicBody(request, this.options);
    const client = this.client;
    async function* run(): AsyncGenerator<StreamEvent> {
      try {
        const events = await client.beta.messages.create(body as never, {
          signal: request.signal as never,
        });
        yield* translateAnthropicStream(
          events as unknown as AsyncIterable<BetaRawMessageStreamEvent>,
        );
      } catch (e) {
        throw toProviderError(e);
      }
    }
    return guardStream(run(), request.signal);
  }
}
