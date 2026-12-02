// Builds the shared provider adapters (src/vendor/providers) for the plugin's OpenAI-compatible
// providers, and turns the plugin's `{ role, content: string }` messages into the adapters' request.
//
// No Obsidian imports (the caller passes the `FetchLike`), so this can be unit tested.

import { GPT4All, claude, gemini, lmStudio, mistral, ollama, openAI } from "utils/constants";
import { isOpenAIReasoningModel } from "utils/models";
import { chooseTransport } from "services/ProviderFetch";
import {
	AnthropicProvider,
	GoogleProvider,
	OpenAICompatibleProvider,
	ProviderError,
	type Provider,
	collect,
	type ChatMessage,
	type ChatRequest,
	type ChatResponse,
	type FetchLike,
	type StreamEvent,
} from "vendor/providers";

/** The part of the plugin settings the providers need. */
export interface ProviderSettings {
	claudeAPIKey?: string;
	geminiAPIKey?: string;
	openAIAPIKey: string;
	mistralAPIKey: string;
	ollamaHost: string;
	lmStudioHost: string;
}

/** A catalog model type served by an OpenAI-compatible adapter. */
export function isOpenAICompatibleType(modelType: string): boolean {
	return modelType === openAI || modelType === mistral || modelType === ollama || modelType === lmStudio || modelType === GPT4All;
}

/** `http://localhost:11434/` + `/v1`, without a doubled or missing slash. */
function v1(host: string): string {
	return `${host.trim().replace(/\/+$/, "")}/v1`;
}

export interface ProviderOptions {
	/**
	 * Send tools even to a model the adapter doesn't list as tool-capable. The adapter only knows a few
	 * local model names; the agent decides for itself which models may use tools (ToolSupportTier,
	 * `supportsAgentMode`), so it asks for this.
	 */
	allowTools?: boolean;
}

/** The adapter for a model type. Throws for a type this module doesn't serve. */
export function createOpenAICompatibleProvider(
	modelType: string,
	settings: ProviderSettings,
	fetch: FetchLike,
	options: ProviderOptions = {},
): OpenAICompatibleProvider {
	const capabilities = options.allowTools ? { toolCalls: true } : undefined;
	switch (modelType) {
		case openAI:
			return new OpenAICompatibleProvider({ preset: "openai", apiKey: settings.openAIAPIKey, fetch, capabilities });
		case mistral:
			return new OpenAICompatibleProvider({ preset: "mistral", apiKey: settings.mistralAPIKey, fetch, capabilities });
		case ollama:
			return new OpenAICompatibleProvider({ preset: "ollama", baseUrl: v1(settings.ollamaHost), fetch, capabilities });
		case lmStudio:
			return new OpenAICompatibleProvider({ preset: "lmstudio", baseUrl: v1(settings.lmStudioHost), fetch, capabilities });
		case GPT4All:
			return new OpenAICompatibleProvider({ preset: "gpt4all", fetch, capabilities });
		default:
			throw new Error(`No OpenAI-compatible provider for model type "${modelType}"`);
	}
}

/** A catalog model type served by the shared Claude or Gemini adapter. */
export function isClaudeOrGeminiType(modelType: string): boolean {
	return modelType === claude || modelType === gemini;
}

/**
 * The adapter for Claude or Gemini. Claude keeps the request exactly as the plugin sent it before: no
 * prompt caching and no server-side refusal fallbacks (both are on by default in the adapter, and both
 * change what is sent), and no SDK retries (`streamWithRetry` does that for every provider).
 */
export function createClaudeOrGeminiProvider(
	modelType: string,
	settings: ProviderSettings,
	fetch: FetchLike,
): Provider {
	if (modelType === claude) {
		return new AnthropicProvider({
			apiKey: settings.claudeAPIKey ?? "",
			fetch,
			maxRetries: 0,
			promptCaching: false,
			refusalFallbacks: false,
		});
	}
	if (modelType === gemini) return new GoogleProvider({ apiKey: settings.geminiAPIKey ?? "", fetch });
	throw new Error(`No Claude or Gemini provider for model type "${modelType}"`);
}

/** The adapter for any model type this module serves. */
export function createProvider(
	modelType: string,
	settings: ProviderSettings,
	fetch: FetchLike,
	options: ProviderOptions = {},
): Provider {
	return isClaudeOrGeminiType(modelType)
		? createClaudeOrGeminiProvider(modelType, settings, fetch)
		: createOpenAICompatibleProvider(modelType, settings, fetch, options);
}

/**
 * Claude and Gemini take the vault context as `systemContext`, not as a system message in the list
 * (the OpenAI-compatible providers get it as a leading system message). Puts it in front.
 */
export function withSystemContext<T extends { messages: PlainMessage[]; systemContext?: string }>(params: T): T {
	if (!params.systemContext) return params;
	return { ...params, messages: [{ role: "system", content: params.systemContext }, ...params.messages] };
}

/** The params to send for a model type: Claude and Gemini get the vault context as a system prompt, the others already carry it as a message. */
export function requestParams<T extends { messages: PlainMessage[]; systemContext?: string }>(modelType: string, params: T): T {
	return isClaudeOrGeminiType(modelType) ? withSystemContext(params) : params;
}

/**
 * Extra fields for the saved history entry. The hosted providers' entries get their display name
 * elsewhere; the local ones carry it with the message.
 */
export function historyModelName(modelType: string, modelName: string): { modelName?: string } {
	return modelType === openAI || isClaudeOrGeminiType(modelType) ? {} : { modelName };
}

/** What to tell the user when a reply ends in a refusal, or null for any other ending. */
export function refusalNotice(stopReason: string): string | null {
	return stopReason === "refusal" ? "The model declined to answer this request." : null;
}

/**
 * The text for the thinking animation when the reply can't stream (mobile, or GPT4All), so a long
 * wait isn't mistaken for a freeze. Undefined when the reply streams.
 */
export function waitingLabel(options: { isDesktop: boolean; modelType: string }): string | undefined {
	const transport = chooseTransport({ isDesktop: options.isDesktop, noCors: options.modelType === GPT4All });
	return transport === "requestUrl" ? "Waiting for the full reply" : undefined;
}

interface PlainMessage {
	role: "user" | "assistant" | "system";
	content: string;
}

type PlainParams = { model: string; messages: PlainMessage[]; tokens?: number; temperature?: number };

/**
 * A request for the adapters from the plugin's messages. The system messages at the start (the vault
 * context the plugin puts first for these providers) become the request's system prompt. A system
 * message later in the conversation can't be sent as one, so it stays in place as a user message.
 */
export function toChatRequest(params: PlainParams, signal?: ChatRequest["signal"]): ChatRequest {
	let lead = 0;
	while (lead < params.messages.length && params.messages[lead].role === "system") lead++;
	const system = params.messages
		.slice(0, lead)
		.map((m) => m.content)
		.filter(Boolean)
		.join("\n\n");
	const messages: ChatMessage[] = params.messages.slice(lead).map((m) => ({
		role: m.role === "assistant" ? "assistant" : "user",
		content: [{ type: "text", text: m.content }],
	}));
	// Reasoning models only take the default temperature; the adapter leaves it out for the ones it
	// knows, this covers newer ones.
	const sendTemperature = params.temperature !== undefined && !isOpenAIReasoningModel(params.model);
	return {
		model: params.model,
		...(system ? { system } : {}),
		messages,
		...(params.tokens ? { maxTokens: params.tokens } : {}),
		...(sendTemperature ? { temperature: params.temperature } : {}),
		...(signal ? { signal } : {}),
	};
}

/** Retries before giving up on a request that failed before any reply arrived (rate limit, overload, connection). */
export const MAX_RETRIES = 2;
/** How long a local server may take to start answering. Loading a large model can be slow, so this is generous. */
export const LOCAL_FIRST_REPLY_TIMEOUT_MS = 60_000;
const LOCAL_PROVIDER_IDS = new Set(["ollama", "lmstudio"]);

export interface StreamOptions {
	signal?: ChatRequest["signal"];
	maxRetries?: number;
	/** Give up if no reply has started after this long. Defaults to a minute for local servers, none for others. */
	firstReplyTimeoutMs?: number;
	/** Waits between retries; replaced in tests. */
	sleep?: (ms: number) => Promise<void>;
}

type TimerId = number;
const setTimer = (fn: () => void, ms: number): TimerId => window.setTimeout(fn, ms);
const clearTimer = (id: TimerId): void => window.clearTimeout(id);

const wait = (ms: number) => new Promise<void>((resolve) => setTimer(resolve, ms));

/** How long to wait before retry number `attempt` (0 for the first): the server's Retry-After, else 0.5s, 1s, 2s…, at most 10s. */
export function retryDelayMs(error: ProviderError, attempt: number): number {
	return Math.min(error.retryAfterMs ?? 500 * 2 ** attempt, 10_000);
}

/**
 * The adapter's stream with the two things the OpenAI SDK used to do for the plugin: retry a request that
 * failed before any reply arrived (429, 5xx, a dropped connection) and give up on a local server that
 * never answers. A failure after the reply started is not retried (the text already shown would repeat).
 */
export async function* streamWithRetry(
	provider: Provider,
	request: ChatRequest,
	options: StreamOptions = {},
) {
	const { signal } = options;
	const maxRetries = options.maxRetries ?? MAX_RETRIES;
	const sleep = options.sleep ?? wait;
	const timeoutMs = options.firstReplyTimeoutMs ?? (LOCAL_PROVIDER_IDS.has(provider.id) ? LOCAL_FIRST_REPLY_TIMEOUT_MS : 0);

	for (let attempt = 0; ; attempt++) {
		const inner = new AbortController();
		const forward = () => inner.abort();
		if (signal?.aborted) inner.abort();
		else signal?.addEventListener("abort", forward, { once: true });
		let timedOut = false;
		let started = false;
		const timer = timeoutMs
			? setTimer(() => {
					timedOut = true;
					inner.abort();
				}, timeoutMs)
			: undefined;
		const timeoutError = () =>
			new ProviderError("timeout", `${provider.id} didn't start answering within ${Math.round(timeoutMs / 1000)} seconds`, {
				provider: provider.id,
			});
		try {
			for await (const event of provider.stream({ ...request, signal: inner.signal })) {
				// A timeout abort ends the stream quietly with a "cancelled" event; that is the failure, not a Stop.
				if (timedOut && !started) throw timeoutError();
				if (!started) {
					started = true;
					if (timer !== undefined) clearTimer(timer);
				}
				yield event;
			}
			return;
		} catch (e) {
			const error = timedOut && !started ? timeoutError() : e;
			if (started || timedOut || signal?.aborted || !(error instanceof ProviderError) || !error.retryable || attempt >= maxRetries) {
				throw error;
			}
			await sleep(retryDelayMs(error, attempt));
			if (signal?.aborted) return;
		} finally {
			if (timer !== undefined) clearTimer(timer);
			signal?.removeEventListener("abort", forward);
		}
	}
}

/** Streams a reply to `params`, yielding the adapter's events. */
export function streamReply(
	provider: Provider,
	params: PlainParams,
	options: StreamOptions = {},
): AsyncIterable<StreamEvent> {
	return streamWithRetry(provider, toChatRequest(params), options);
}

/**
 * What a reasoning model gets for the small calls (titles, memory). Its hidden reasoning counts against
 * the completion-token limit, so a limit sized for the visible answer can leave nothing to say.
 */
export const REASONING_MIN_TOKENS = 4096;

/** A whole reply as text, for the small calls (titles, memory extraction). */
export async function completeText(
	provider: Provider,
	params: PlainParams,
	options: StreamOptions = {},
): Promise<ChatResponse> {
	// Models that think before answering spend the limit on thinking first: OpenAI reasoning models,
	// Claude 5 and Gemini 2.5+ (Gemini counts thinking tokens against maxOutputTokens too).
	const thinks =
		isOpenAIReasoningModel(params.model) || /^claude-(fable|opus|sonnet|haiku)-5/.test(params.model) || params.model.startsWith("gemini");
	const tokens = thinks ? Math.max(params.tokens ?? 0, REASONING_MIN_TOKENS) : params.tokens;
	return collect(streamReply(provider, { ...params, tokens }, options));
}

/**
 * Feeds a reply's events to the chat view: text as it arrives, then usage. Stops as soon as `signal`
 * aborts (the text so far is kept by the caller).
 */
export async function consumeReply(
	events: AsyncIterable<StreamEvent>,
	handlers: {
		text: (text: string) => void;
		usage: (usage: { inputTokens: number; outputTokens: number }) => void;
		/** The reply ended; `stopReason` says why ("end", "refusal", "max_tokens", …). */
		done?: (stopReason: string) => void;
	},
	signal?: ChatRequest["signal"],
): Promise<void> {
	for await (const event of events) {
		if (signal?.aborted) break;
		if (event.type === "text") handlers.text(event.text);
		else if (event.type === "usage") handlers.usage({ inputTokens: event.usage.inputTokens, outputTokens: event.usage.outputTokens });
		else if (event.type === "done") handlers.done?.(event.stopReason);
	}
}
