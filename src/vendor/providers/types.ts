// The provider-neutral interface every adapter implements (build plan task 1.3).
// No Node, DOM or Tauri types: this package also runs inside the Obsidian plugin, including on
// mobile (docs/decisions.md D8). Runtime objects such as AbortSignal and fetch are described by
// the small structural types below, so callers pass whatever their platform provides.

/** The subset of AbortSignal this package uses. */
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ImageBlock {
  type: "image";
  /** MIME type, for example `image/png`. */
  mediaType: string;
  /** Base64-encoded image bytes. */
  data: string;
}

/** A tool call made by the model (in an assistant message). */
export interface ToolCallBlock {
  type: "tool_call";
  id: string;
  name: string;
  input: unknown;
  /**
   * Set when the model's tool input wasn't valid JSON (for example cut off by `max_tokens`);
   * `input` is then `{}`. The tool loop should reply with an error result, not run the tool.
   */
  invalidInput?: string;
  /** Opaque provider signature that must be sent back with the call (Gemini's thoughtSignature). */
  signature?: string;
}

/**
 * Model reasoning, kept so it can be sent back unchanged on the next request (Anthropic
 * requires this during tool use). Other providers ignore these blocks.
 */
export interface ThinkingBlock {
  type: "thinking";
  /** Readable thinking or summary text; often empty, since providers may omit it. */
  text: string;
  /** Opaque signature that must be echoed with the block. */
  signature?: string;
  /** Opaque data of a redacted thinking block. */
  redactedData?: string;
  /** The provider that produced it; blocks are only sent back to the same provider. */
  provider?: string;
}

/** The result of a tool call, sent back to the model (in a user message). */
export interface ToolResultBlock {
  type: "tool_result";
  callId: string;
  content: string;
  isError?: boolean;
}

export type ContentBlock = TextBlock | ImageBlock | ToolCallBlock | ToolResultBlock | ThinkingBlock;

export interface ChatMessage {
  role: "user" | "assistant";
  content: ContentBlock[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the tool's input (an object schema). */
  inputSchema: Record<string, unknown>;
}

export interface ChatRequest {
  model: string;
  /** System prompt, sent the way each provider expects. */
  system?: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  /** Aborting ends the stream with a `done` event whose `stopReason` is `cancelled`. */
  signal?: AbortSignalLike;
}

/** `refusal`: the model or a safety classifier declined; partial text should not be treated as complete. */
export type StopReason = "end" | "tool_calls" | "max_tokens" | "refusal" | "cancelled" | "other";

export interface Usage {
  /** All input tokens, including any read from or written to the prompt cache. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Events from a streaming response, in order: an optional `model`, then `text`, `thinking`,
 * `tool_call` and `fallback` events as they happen, at most one `usage`, then exactly one
 * `done`. Errors are thrown from the iterator as `ProviderError`; cancelling is not an error.
 *
 * A `fallback` event means a safety refusal moved the request to another model mid-response.
 * Text before it stays, but `thinking` and `tool_call` events received before it must be
 * dropped (they belong to the declined attempt); {@link collect} does this.
 */
export type StreamEvent =
  | { type: "model"; model: string }
  | { type: "text"; text: string }
  | { type: "thinking"; block: ThinkingBlock }
  | ({ type: "tool_call" } & Omit<ToolCallBlock, "type">)
  | { type: "fallback"; from: string; to: string }
  | { type: "usage"; usage: Usage }
  /**
   * A tool the provider itself ran during this response (Claude Code, which runs its own tool
   * loop). Shown to the user, but never run by the app and never sent back to the model.
   */
  | { type: "tool_started"; id: string; name: string; input: unknown }
  | {
      type: "tool_finished";
      id: string;
      status: "ok" | "error" | "denied" | "blocked" | "cancelled";
      result?: string;
      reason?: string;
    }
  | { type: "done"; stopReason: StopReason };

export interface ModelInfo {
  id: string;
  /** Display name, when the provider has one. */
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface Capabilities {
  streaming: boolean;
  /** The model can call tools. */
  toolCalls: boolean;
  /** The model accepts image input. */
  images: boolean;
}

export interface Provider {
  /** Stable provider id, for example `openai` or `openai-compatible` (chat-format.md §2.3). */
  readonly id: string;
  /** What the given model supports. Unknown models get conservative answers. */
  capabilities(model: string): Capabilities;
  listModels(options?: { signal?: AbortSignalLike }): Promise<ModelInfo[]>;
  /** Stream a response. Throws `ProviderError` with kind `unsupported` for requests the model can't take. */
  stream(request: ChatRequest): AsyncIterable<StreamEvent>;
}

/** A whole response, as returned by {@link collect}. */
export interface ChatResponse {
  text: string;
  toolCalls: ToolCallBlock[];
  /** The assistant message content in order (text, thinking, tool calls), ready to send back. */
  content: ContentBlock[];
  stopReason: StopReason;
  usage?: Usage;
  /** The model that produced the response, when the provider reports it. */
  model?: string;
  /** Model switches caused by refusal fallbacks, in order. */
  fallbacks?: { from: string; to: string }[];
}
