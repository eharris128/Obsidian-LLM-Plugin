// Adapter for Google's Gemini API (generativelanguage.googleapis.com, v1beta), using its REST
// streaming endpoint with the injected HTTP function, like the OpenAI-compatible adapter
// (build plan task 1.6).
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
  ToolCallBlock,
} from "./types.js";

export const GOOGLE_PROVIDER_ID = "google";

export interface GoogleOptions {
  /** Omit when the transport adds the key itself (the desktop app's Rust side, D12). */
  apiKey?: string;
  fetch: FetchLike;
  /** Defaults to https://generativelanguage.googleapis.com/v1beta. */
  baseUrl?: string;
}

const DEFAULT_BASE = "https://generativelanguage.googleapis.com/v1beta";

type Part =
  | { text: string; thought?: boolean; thoughtSignature?: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { id?: string; name: string; args: unknown }; thoughtSignature?: string }
  | { functionResponse: { id?: string; name: string; response: Record<string, unknown> } };

interface Content {
  role: "user" | "model";
  parts: Part[];
}

/** Translate neutral messages into Gemini `contents`. Exported for tests. */
export function toGeminiContents(messages: ChatMessage[]): Content[] {
  // functionResponse needs the function name, which tool results don't carry.
  const names = new Map<string, string>();
  for (const m of messages)
    for (const b of m.content) if (b.type === "tool_call") names.set(b.id, b.name);

  const out: Content[] = [];
  for (const message of messages) {
    const parts: Part[] = [];
    for (const b of message.content) {
      if (b.type === "text") {
        if (b.text !== "") parts.push({ text: b.text });
      } else if (b.type === "image") {
        parts.push({ inlineData: { mimeType: b.mediaType, data: b.data } });
      } else if (b.type === "tool_call") {
        const part: Part = { functionCall: { id: b.id, name: b.name, args: b.input ?? {} } };
        if (b.signature) part.thoughtSignature = b.signature;
        parts.push(part);
      } else if (b.type === "tool_result") {
        parts.push({
          functionResponse: {
            id: b.callId,
            name: names.get(b.callId) ?? "unknown_tool",
            response: b.isError ? { error: b.content } : { output: b.content },
          },
        });
      }
      // Thinking blocks from other providers aren't sent to Gemini.
    }
    if (parts.length) out.push({ role: message.role === "assistant" ? "model" : "user", parts });
  }
  return out;
}

/** The JSON body for `:streamGenerateContent`. Exported for tests. */
export function buildGeminiBody(request: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { contents: toGeminiContents(request.messages) };
  if (request.system) body.systemInstruction = { parts: [{ text: request.system }] };
  if (request.tools?.length) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((t) => ({
          name: t.name,
          description: t.description,
          // Full JSON Schema (newer than the OpenAPI-subset `parameters` field).
          parametersJsonSchema: t.inputSchema,
        })),
      },
    ];
  }
  const generationConfig: Record<string, unknown> = {};
  if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
  return body;
}

const REFUSAL_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "IMAGE_SAFETY",
]);

interface Chunk {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
  modelVersion?: string;
  error?: { message?: string; status?: string };
}

/** Turn a Gemini SSE stream into neutral events. Exported for tests. */
export async function* parseGeminiStream(
  chunks: AsyncIterable<string>,
): AsyncGenerator<StreamEvent> {
  const provider = GOOGLE_PROVIDER_ID;
  let finish: string | undefined;
  let blocked = false;
  let toolCalls = 0;
  let sentModel = false;
  let usage: Chunk["usageMetadata"];

  for await (const event of parseSse(chunks)) {
    if (event.data.trim() === "") continue;
    let chunk: Chunk;
    try {
      chunk = JSON.parse(event.data) as Chunk;
    } catch {
      throw new ProviderError("bad_response", "Gemini sent a stream chunk that isn't JSON", {
        provider,
      });
    }
    if (chunk.error) {
      throw new ProviderError(
        "server",
        `Gemini reported an error mid-stream: ${chunk.error.message ?? chunk.error.status}`,
        { provider },
      );
    }
    if (chunk.modelVersion && !sentModel) {
      sentModel = true;
      yield { type: "model", model: chunk.modelVersion };
    }
    if (chunk.promptFeedback?.blockReason) blocked = true;
    if (chunk.usageMetadata) usage = chunk.usageMetadata;
    const candidate = chunk.candidates?.[0];
    if (!candidate) continue;
    for (const part of candidate.content?.parts ?? []) {
      if ("functionCall" in part) {
        const call: Omit<ToolCallBlock, "type"> = {
          id: part.functionCall.id || `call_${toolCalls}`,
          name: part.functionCall.name,
          input: part.functionCall.args ?? {},
        };
        if (part.thoughtSignature) call.signature = part.thoughtSignature;
        toolCalls++;
        yield { type: "tool_call", ...call };
      } else if ("text" in part && !part.thought && part.text) {
        yield { type: "text", text: part.text };
      }
    }
    if (candidate.finishReason) finish = candidate.finishReason;
  }

  if (usage) {
    const cached = usage.cachedContentTokenCount ?? 0;
    yield {
      type: "usage",
      usage: {
        inputTokens: usage.promptTokenCount ?? 0,
        outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
        ...(cached ? { cacheReadTokens: cached } : {}),
      },
    };
  }
  let stopReason: StopReason;
  if (blocked || (finish && REFUSAL_REASONS.has(finish))) stopReason = "refusal";
  else if (toolCalls) stopReason = "tool_calls";
  else if (finish === "MAX_TOKENS") stopReason = "max_tokens";
  else if (!finish || finish === "STOP") stopReason = "end";
  else stopReason = "other";
  yield { type: "done", stopReason };
}

/** Gemini answers a bad API key with 400 INVALID_ARGUMENT; report it as an auth error. */
function googleError(
  provider: string,
  status: number,
  body: string,
  retryAfter: string | null,
): ProviderError {
  const error = errorFromResponse(provider, status, body, retryAfter);
  if (status === 400 && /API key not valid|API_KEY_INVALID/.test(body)) {
    return new ProviderError("auth", error.message, { provider, status });
  }
  return error;
}

export class GoogleProvider implements Provider {
  readonly id = GOOGLE_PROVIDER_ID;
  private readonly baseUrl: string;

  constructor(private readonly options: GoogleOptions) {
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE;
  }

  capabilities(model: string): Capabilities {
    const gemini = /^gemini-/.test(model);
    return { streaming: true, toolCalls: gemini, images: gemini || /^gemma-3/.test(model) };
  }

  private headers(): Record<string, string> {
    // The key goes in a header, never in the URL, so it can't leak into logs of URLs.
    return {
      "Content-Type": "application/json",
      ...(this.options.apiKey ? { "x-goog-api-key": this.options.apiKey } : {}),
    };
  }

  async listModels(options: { signal?: ChatRequest["signal"] } = {}): Promise<ModelInfo[]> {
    const models: ModelInfo[] = [];
    let pageToken: string | undefined;
    do {
      const url = joinUrl(
        this.baseUrl,
        `models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`,
      );
      const response = await send(this.options.fetch, this.id, url, {
        method: "GET",
        headers: this.headers(),
        signal: options.signal,
      });
      const text = await response.text();
      if (response.status < 200 || response.status >= 300) {
        throw googleError(this.id, response.status, text, response.headers.get("retry-after"));
      }
      let json: {
        models?: {
          name?: string;
          displayName?: string;
          inputTokenLimit?: number;
          outputTokenLimit?: number;
          supportedGenerationMethods?: string[];
        }[];
        nextPageToken?: string;
      };
      try {
        json = JSON.parse(text) as typeof json;
      } catch {
        throw new ProviderError("bad_response", "Gemini returned a model list that isn't JSON", {
          provider: this.id,
        });
      }
      for (const m of json.models ?? []) {
        if (!m.name || !(m.supportedGenerationMethods ?? []).includes("generateContent")) continue;
        const info: ModelInfo = { id: m.name.replace(/^models\//, "") };
        if (m.displayName) info.name = m.displayName;
        if (typeof m.inputTokenLimit === "number") info.contextWindow = m.inputTokenLimit;
        if (typeof m.outputTokenLimit === "number") info.maxOutputTokens = m.outputTokenLimit;
        models.push(info);
      }
      pageToken = json.nextPageToken || undefined;
    } while (pageToken);
    return models;
  }

  stream(request: ChatRequest): AsyncIterable<StreamEvent> {
    assertSupported(this.id, request, this.capabilities(request.model));
    const url = joinUrl(
      this.baseUrl,
      `models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`,
    );
    const body = JSON.stringify(buildGeminiBody(request));
    const run = async function* (this: GoogleProvider): AsyncGenerator<StreamEvent> {
      const response = await send(this.options.fetch, this.id, url, {
        method: "POST",
        headers: { ...this.headers(), Accept: "text/event-stream" },
        body,
        signal: request.signal,
      });
      if (response.status < 200 || response.status >= 300) {
        throw googleError(
          this.id,
          response.status,
          await response.text(),
          response.headers.get("retry-after"),
        );
      }
      yield* parseGeminiStream(bodyText(response));
    }.call(this);
    return guardStream(run, request.signal);
  }
}
