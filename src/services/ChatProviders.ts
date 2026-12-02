// Builds the shared provider adapters (src/vendor/providers) for the plugin's OpenAI-compatible
// providers, and turns the plugin's `{ role, content: string }` messages into the adapters' request.
//
// No Obsidian imports (the caller passes the `FetchLike`), so this can be unit tested.

import { GPT4All, lmStudio, mistral, ollama, openAI } from "utils/constants";
import {
	OpenAICompatibleProvider,
	collect,
	type ChatMessage,
	type ChatRequest,
	type ChatResponse,
	type FetchLike,
	type StreamEvent,
} from "vendor/providers";

/** The part of the plugin settings the providers need. */
export interface ProviderSettings {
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

/** The adapter for a model type. Throws for a type this module doesn't serve. */
export function createOpenAICompatibleProvider(
	modelType: string,
	settings: ProviderSettings,
	fetch: FetchLike,
): OpenAICompatibleProvider {
	switch (modelType) {
		case openAI:
			return new OpenAICompatibleProvider({ preset: "openai", apiKey: settings.openAIAPIKey, fetch });
		case mistral:
			return new OpenAICompatibleProvider({ preset: "mistral", apiKey: settings.mistralAPIKey, fetch });
		case ollama:
			return new OpenAICompatibleProvider({ preset: "ollama", baseUrl: v1(settings.ollamaHost), fetch });
		case lmStudio:
			return new OpenAICompatibleProvider({ preset: "lmstudio", baseUrl: v1(settings.lmStudioHost), fetch });
		case GPT4All:
			return new OpenAICompatibleProvider({ preset: "gpt4all", fetch });
		default:
			throw new Error(`No OpenAI-compatible provider for model type "${modelType}"`);
	}
}

interface PlainMessage {
	role: "user" | "assistant" | "system";
	content: string;
}

/**
 * A request for the adapters from the plugin's messages. System messages (the vault context the
 * plugin puts first for these providers) become the request's system prompt, joined in order.
 */
export function toChatRequest(
	params: { model: string; messages: PlainMessage[]; tokens?: number; temperature?: number },
	signal?: ChatRequest["signal"],
): ChatRequest {
	const system = params.messages
		.filter((m) => m.role === "system" && m.content)
		.map((m) => m.content)
		.join("\n\n");
	const messages: ChatMessage[] = params.messages
		.filter((m): m is PlainMessage & { role: "user" | "assistant" } => m.role !== "system")
		.map((m) => ({ role: m.role, content: [{ type: "text", text: m.content }] }));
	return {
		model: params.model,
		...(system ? { system } : {}),
		messages,
		...(params.tokens ? { maxTokens: params.tokens } : {}),
		...(params.temperature === undefined ? {} : { temperature: params.temperature }),
		...(signal ? { signal } : {}),
	};
}

/** Streams a reply to `params`, yielding the adapter's events. */
export function streamReply(
	provider: OpenAICompatibleProvider,
	params: Parameters<typeof toChatRequest>[0],
	signal?: ChatRequest["signal"],
): AsyncIterable<StreamEvent> {
	return provider.stream(toChatRequest(params, signal));
}

/** A whole reply as text, for the small calls (titles, memory extraction). */
export async function completeText(
	provider: OpenAICompatibleProvider,
	params: Parameters<typeof toChatRequest>[0],
): Promise<ChatResponse> {
	return collect(provider.stream(toChatRequest(params)));
}
