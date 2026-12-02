// Asks each cloud provider which models the user's key can use, so new models show up in the
// dropdown without a plugin update. The built-in catalog (utils/models.ts) stays the source for
// models it already knows (display names, token limits); discovery only adds the ones it doesn't.
//
// No Obsidian imports: the HTTP call is passed in, so this can be unit tested.

import { chat, claude, gemini, messages, mistral, openAI } from "utils/constants";
import type { Model } from "Types/types";

export type DiscoverableProvider = typeof claude | typeof openAI | typeof gemini | typeof mistral;

export const DISCOVERABLE_PROVIDERS: DiscoverableProvider[] = [claude, openAI, gemini, mistral];

/** A model a provider listed, as kept in the plugin's settings. */
export interface DiscoveredModel {
	id: string;
	contextWindow?: number;
	maxOutputTokens?: number;
}

export interface HttpResponse {
	status: number;
	json: unknown;
}
export type HttpGet = (url: string, headers: Record<string, string>) => Promise<HttpResponse>;

/** Display-name prefix per provider. Entries with these prefixes are the discovered ones. */
export const DISCOVERED_PREFIX: Record<DiscoverableProvider, string> = {
	[claude]: "Claude: ",
	[openAI]: "OpenAI: ",
	[gemini]: "Gemini: ",
	[mistral]: "Mistral: ",
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null;
const num = (v: unknown): number | undefined => (typeof v === "number" && v > 0 ? v : undefined);

const OPENAI_CHAT = /^(gpt-|chatgpt-|o\d)/;
const OPENAI_SKIP = /(embed|tts|whisper|audio|realtime|transcribe|image|moderation|dall-e|instruct|search|computer-use|codex|deep-research|-pro)/; // "-pro" models (o3-pro, gpt-5-pro) are served by the Responses API only
/** Dated snapshots ("gpt-4o-2024-08-06", "gpt-4-0613") clutter the list; the undated alias stands for them. */
const SNAPSHOT = /-(\d{4}-\d{2}-\d{2}|\d{4})$/;
const GEMINI_SKIP = /(embed|aqa|imagen|veo|tts|image|live|native-audio|robotics|computer-use)/;
const MISTRAL_SKIP = /(embed|moderation|ocr|voxtral)/;

/** The chat models in a provider's list response. Anything unexpected in the response is ignored. */
export function parseModelList(provider: DiscoverableProvider, body: unknown): DiscoveredModel[] {
	if (!isObj(body)) return [];
	const found: DiscoveredModel[] = [];

	if (provider === gemini) {
		for (const m of Array.isArray(body.models) ? body.models : []) {
			if (!isObj(m) || typeof m.name !== "string") continue;
			const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
			const id = m.name.replace(/^models\//, "");
			if (!methods.includes("generateContent") || !id.startsWith("gemini") || GEMINI_SKIP.test(id)) continue;
			found.push({ id, contextWindow: num(m.inputTokenLimit), maxOutputTokens: num(m.outputTokenLimit) });
		}
		return unique(found);
	}

	for (const m of Array.isArray(body.data) ? body.data : []) {
		if (!isObj(m) || typeof m.id !== "string") continue;
		const id = m.id;
		if (provider === openAI) {
			if (!OPENAI_CHAT.test(id) || OPENAI_SKIP.test(id) || SNAPSHOT.test(id)) continue;
			found.push({ id });
		} else if (provider === claude) {
			if (!id.startsWith("claude-")) continue;
			found.push({ id, contextWindow: num(m.max_input_tokens), maxOutputTokens: num(m.max_tokens) });
		} else {
			const caps = isObj(m.capabilities) ? m.capabilities : {};
			if (caps.completion_chat === false || MISTRAL_SKIP.test(id)) continue;
			found.push({ id, contextWindow: num(m.max_context_length) });
		}
	}
	return unique(found);
}

function unique(list: DiscoveredModel[]): DiscoveredModel[] {
	const seen = new Set<string>();
	return list.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}

/** Where to ask, and how to authenticate. */
export function listRequest(
	provider: DiscoverableProvider,
	key: string,
	pageToken?: string,
): { url: string; headers: Record<string, string> } {
	switch (provider) {
		case claude:
			return { url: "https://api.anthropic.com/v1/models?limit=1000", headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } };
		case openAI:
			return { url: "https://api.openai.com/v1/models", headers: { Authorization: `Bearer ${key}` } };
		case mistral:
			return { url: "https://api.mistral.ai/v1/models", headers: { Authorization: `Bearer ${key}` } };
		default: {
			const url = new URL("https://generativelanguage.googleapis.com/v1beta/models");
			url.searchParams.set("pageSize", "1000");
			if (pageToken) url.searchParams.set("pageToken", pageToken);
			return { url: url.toString(), headers: { "x-goog-api-key": key } };
		}
	}
}

/** Lists the models `key` can use. Throws with the provider's message if the request is refused. */
export async function fetchProviderModels(
	provider: DiscoverableProvider,
	key: string,
	get: HttpGet,
): Promise<DiscoveredModel[]> {
	const all: DiscoveredModel[] = [];
	let pageToken: string | undefined;
	for (let page = 0; page < 5; page++) {
		const request = listRequest(provider, key, pageToken);
		const res = await get(request.url, request.headers);
		if (res.status >= 400) throw new Error(errorMessage(res));
		all.push(...parseModelList(provider, res.json));
		const next = provider === gemini && isObj(res.json) ? res.json.nextPageToken : undefined;
		if (typeof next !== "string" || !next) break;
		pageToken = next;
	}
	return unique(all);
}

function errorMessage(res: HttpResponse): string {
	const err = isObj(res.json) ? res.json.error : undefined;
	const message = isObj(err) && typeof err.message === "string" ? err.message : typeof err === "string" ? err : "";
	return `${res.status}${message ? `: ${message}` : ""}`;
}

/** Used when a provider's list doesn't give a limit: below what its current models allow, so nothing is cut off wrongly. */
const FALLBACK_LIMITS: Record<DiscoverableProvider, { contextWindow: number; maxOutputTokens?: number }> = {
	[claude]: { contextWindow: 200_000, maxOutputTokens: 64_000 },
	[openAI]: { contextWindow: 128_000 },
	[gemini]: { contextWindow: 1_000_000 },
	[mistral]: { contextWindow: 128_000 },
};

/** The catalog entry for a model the built-in catalog doesn't have. */
function entryFor(provider: DiscoverableProvider, found: DiscoveredModel): Model {
	// Some providers don't say what a model can take (OpenAI never does). Without a number the chat
	// falls back to 8K of context and 4K of output, which would cripple a large model.
	const fallback = FALLBACK_LIMITS[provider];
	const limits = {
		contextWindow: found.contextWindow ?? fallback.contextWindow,
		maxOutputTokens: found.maxOutputTokens ?? fallback.maxOutputTokens,
	};
	switch (provider) {
		case claude:
			return { model: found.id, type: claude, endpoint: messages, url: "/v1/messages", ...limits };
		case openAI:
			return { model: found.id, type: openAI, endpoint: chat, url: "/chat/completions", ...limits };
		case mistral:
			return { model: found.id, type: mistral, endpoint: chat, url: "/v1/chat/completions", ...limits };
		default:
			return { model: found.id, type: gemini, endpoint: "gemini", url: "gemini", ...limits };
	}
}

/**
 * Catalog entries for the discovered models, minus the ones the catalog already has (`knownIds`).
 * `models` is keyed by display name; `names` maps a model id back to its display name.
 */
export function buildDiscoveredModels(
	provider: DiscoverableProvider,
	discovered: DiscoveredModel[],
	knownIds: Set<string>,
): { models: Record<string, Model>; names: Record<string, string> } {
	const built: Record<string, Model> = {};
	const names: Record<string, string> = {};
	for (const found of discovered) {
		if (knownIds.has(found.id)) continue;
		const display = `${DISCOVERED_PREFIX[provider]}${found.id}`;
		built[display] = entryFor(provider, found);
		names[found.id] = display;
	}
	return { models: built, names };
}

/** Removes the discovered entries of `provider` (before registering a fresh list). */
export function removeDiscoveredModels(
	provider: DiscoverableProvider,
	catalog: Record<string, Model>,
	names: Record<string, string>,
): void {
	const prefix = DISCOVERED_PREFIX[provider];
	for (const display of Object.keys(catalog)) {
		if (display.startsWith(prefix) && catalog[display].type === provider) delete catalog[display];
	}
	for (const [id, display] of Object.entries(names)) {
		if (display.startsWith(prefix)) delete names[id];
	}
}

/**
 * Puts the discovered models of every provider into `catalog`/`names`: first clears what an earlier call
 * added, then adds the models the built-in catalog doesn't have. The built-in entry wins for an id it knows.
 */
export function registerDiscovered(
	discovered: Partial<Record<DiscoverableProvider, DiscoveredModel[]>> | undefined,
	catalog: Record<string, Model>,
	names: Record<string, string>,
): void {
	for (const provider of DISCOVERABLE_PROVIDERS) removeDiscoveredModels(provider, catalog, names);
	const known = new Set(Object.values(catalog).map((m) => m.model));
	for (const provider of DISCOVERABLE_PROVIDERS) {
		const list = discovered?.[provider];
		if (!list?.length) continue;
		const built = buildDiscoveredModels(provider, list, known);
		Object.assign(catalog, built.models);
		Object.assign(names, built.names);
	}
}
