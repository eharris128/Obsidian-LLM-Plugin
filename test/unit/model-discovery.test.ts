import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildDiscoveredModels,
	fetchProviderModels,
	parseModelList,
	registerDiscovered,
	removeDiscoveredModels,
	type HttpGet,
} from "../../src/services/ModelDiscovery";
import type { Model } from "../../src/Types/types";

test("OpenAI: keeps chat models, drops embeddings/audio/image/snapshots", () => {
	const body = {
		data: ["gpt-5.1", "gpt-4o", "gpt-4o-2024-08-06", "text-embedding-3-small", "whisper-1", "gpt-image-1", "o4-mini", "gpt-4o-realtime-preview", "tts-1", "davinci-002", "gpt-3.5-turbo-instruct"].map((id) => ({ id })),
	};
	assert.deepEqual(parseModelList("openAI", body).map((m) => m.id), ["gpt-5.1", "gpt-4o", "o4-mini"]);
});

test("Gemini: needs generateContent, strips models/, reads limits", () => {
	const body = {
		models: [
			{ name: "models/gemini-3-flash", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 1_000_000, outputTokenLimit: 65_536 },
			{ name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
			{ name: "models/gemini-2.5-flash-image", supportedGenerationMethods: ["generateContent"] },
			{ name: "models/imagen-4", supportedGenerationMethods: ["predict"] },
		],
	};
	assert.deepEqual(parseModelList("gemini", body), [{ id: "gemini-3-flash", contextWindow: 1_000_000, maxOutputTokens: 65_536 }]);
});

test("Mistral: skips embed/moderation/ocr and non-chat models, reads context", () => {
	const body = {
		data: [
			{ id: "mistral-large-3", capabilities: { completion_chat: true }, max_context_length: 262_144 },
			{ id: "mistral-embed", capabilities: { completion_chat: false } },
			{ id: "mistral-moderation-latest", capabilities: { completion_chat: true } },
			{ id: "mistral-ocr-latest" },
		],
	};
	assert.deepEqual(parseModelList("mistral", body), [{ id: "mistral-large-3", contextWindow: 262_144 }]);
});

test("Claude: only claude- ids, reads limits", () => {
	const body = { data: [{ id: "claude-opus-6", max_input_tokens: 1_000_000, max_tokens: 128_000 }, { id: "other" }] };
	assert.deepEqual(parseModelList("claude", body), [{ id: "claude-opus-6", contextWindow: 1_000_000, maxOutputTokens: 128_000 }]);
});

test("junk responses give an empty list instead of throwing", () => {
	for (const body of [null, "x", 5, {}, { data: "x" }, { data: [null, 3, {}] }, { models: [null] }]) {
		for (const p of ["claude", "openAI", "gemini", "mistral"] as const) assert.deepEqual(parseModelList(p, body), []);
	}
});

test("fetch: sends the right auth per provider and reports a refused key", async () => {
	const seen: Array<{ url: string; headers: Record<string, string> }> = [];
	const ok: HttpGet = async (url, headers) => (seen.push({ url, headers }), { status: 200, json: { data: [{ id: "gpt-9" }], models: [] } });
	await fetchProviderModels("openAI", "K", ok);
	assert.equal(seen[0].headers.Authorization, "Bearer K");
	await fetchProviderModels("claude", "K", ok);
	assert.equal(seen[1].headers["x-api-key"], "K");
	assert.equal(seen[1].headers["anthropic-version"], "2023-06-01");
	await fetchProviderModels("gemini", "K", ok);
	assert.equal(seen[2].headers["x-goog-api-key"], "K");
	assert.ok(!seen[2].url.includes("K"), "the key must not be in the URL");

	const refused: HttpGet = async () => ({ status: 401, json: { error: { message: "bad key" } } });
	await assert.rejects(fetchProviderModels("mistral", "K", refused), /401: bad key/);
});

test("fetch: follows Gemini pages", async () => {
	const pages = [
		{ models: [{ name: "models/gemini-a", supportedGenerationMethods: ["generateContent"] }], nextPageToken: "T2" },
		{ models: [{ name: "models/gemini-b", supportedGenerationMethods: ["generateContent"] }] },
	];
	let n = 0;
	const urls: string[] = [];
	const get: HttpGet = async (url) => (urls.push(url), { status: 200, json: pages[n++] });
	assert.deepEqual((await fetchProviderModels("gemini", "K", get)).map((m) => m.id), ["gemini-a", "gemini-b"]);
	assert.ok(urls[1].includes("pageToken=T2"));
});

test("build: skips ids the catalog has, prefixes names, uses the provider's endpoint", () => {
	const built = buildDiscoveredModels("openAI", [{ id: "gpt-4o" }, { id: "gpt-9" }], new Set(["gpt-4o"]));
	assert.deepEqual(Object.keys(built.models), ["OpenAI: gpt-9"]);
	assert.equal(built.models["OpenAI: gpt-9"].type, "openAI");
	assert.equal(built.models["OpenAI: gpt-9"].url, "/chat/completions");
	assert.deepEqual(built.names, { "gpt-9": "OpenAI: gpt-9" });
});

test("remove: only the provider's discovered entries go", () => {
	const catalog: Record<string, Model> = {
		"GPT-4o": { model: "gpt-4o", type: "openAI", endpoint: "chat", url: "/chat/completions" },
		"OpenAI: gpt-9": { model: "gpt-9", type: "openAI", endpoint: "chat", url: "/chat/completions" },
		"Gemini: g": { model: "g", type: "gemini", endpoint: "gemini", url: "gemini" },
	};
	const names = { "gpt-4o": "GPT-4o", "gpt-9": "OpenAI: gpt-9", g: "Gemini: g" };
	removeDiscoveredModels("openAI", catalog, names);
	assert.deepEqual(Object.keys(catalog).sort(), ["GPT-4o", "Gemini: g"]);
	assert.deepEqual(Object.keys(names).sort(), ["g", "gpt-4o"]);
});

test("OpenAI reasoning models are told apart from the rest", async () => {
	const { isOpenAIReasoningModel } = await import("../../src/utils/models");
	for (const id of ["o3", "o4-mini", "gpt-5", "gpt-5.1", "gpt-5-mini", "gpt-10"]) assert.equal(isOpenAIReasoningModel(id), true, id);
	for (const id of ["gpt-4o", "gpt-4.1", "gpt-4o-mini", "gpt-3.5-turbo", "gpt-5-chat-latest", "chatgpt-4o-latest"]) assert.equal(isOpenAIReasoningModel(id), false, id);
});

test("OpenAI: Responses-only -pro models are not listed", () => {
	const body = { data: ["gpt-5", "gpt-5-pro", "o3-pro", "o1-pro", "o3"].map((id) => ({ id })) };
	assert.deepEqual(parseModelList("openAI", body).map((m) => m.id), ["gpt-5", "o3"]);
});

test("build: a missing limit gets the provider's fallback; a given one is kept", () => {
	const gpt = buildDiscoveredModels("openAI", [{ id: "gpt-9" }], new Set()).models["OpenAI: gpt-9"];
	assert.equal(gpt.contextWindow, 128_000);
	const cl = buildDiscoveredModels("claude", [{ id: "claude-x" }, { id: "claude-y", contextWindow: 5, maxOutputTokens: 6 }], new Set()).models;
	assert.deepEqual([cl["Claude: claude-x"].contextWindow, cl["Claude: claude-x"].maxOutputTokens], [200_000, 64_000]);
	assert.deepEqual([cl["Claude: claude-y"].contextWindow, cl["Claude: claude-y"].maxOutputTokens], [5, 6]);
});

test("register: replaces earlier discovered entries, built-in ids win, other providers untouched", () => {
	const catalog: Record<string, Model> = {
		"GPT-4o": { model: "gpt-4o", type: "openAI", endpoint: "chat", url: "/chat/completions" },
		"Ollama: llama": { model: "llama", type: "ollama", endpoint: "chat", url: "/v1/chat/completions" },
	};
	const names: Record<string, string> = { "gpt-4o": "GPT-4o", llama: "Ollama: llama" };
	registerDiscovered({ openAI: [{ id: "gpt-4o" }, { id: "gpt-8" }, { id: "gpt-9" }] }, catalog, names);
	assert.deepEqual(Object.keys(catalog).sort(), ["GPT-4o", "OpenAI: gpt-8", "OpenAI: gpt-9", "Ollama: llama"].sort());
	// a later refresh drops gpt-8, and doesn't duplicate gpt-9
	registerDiscovered({ openAI: [{ id: "gpt-9" }] }, catalog, names);
	assert.deepEqual(Object.keys(catalog).sort(), ["GPT-4o", "OpenAI: gpt-9", "Ollama: llama"].sort());
	assert.equal(names["gpt-8"], undefined);
	// nothing discovered: only the built-ins remain
	registerDiscovered(undefined, catalog, names);
	assert.deepEqual(Object.keys(catalog).sort(), ["GPT-4o", "Ollama: llama"]);
});

test("chat request fields: reasoning models get max_completion_tokens and no temperature", async () => {
	const { chatSamplingParams } = await import("../../src/utils/models");
	assert.deepEqual(chatSamplingParams("gpt-5.1", 1000, 0.7), { max_completion_tokens: 1000 });
	assert.deepEqual(chatSamplingParams("o3", undefined, 0.7), {});
	assert.deepEqual(chatSamplingParams("gpt-4o", 1000, 0.7), { max_tokens: 1000, temperature: 0.7 });
	assert.deepEqual(chatSamplingParams("gpt-4o", undefined, undefined), {});
	// a local model that happens to have an o-series-looking id is not OpenAI's
	assert.deepEqual(chatSamplingParams("mistral-large-latest", 10, 0.1), { max_tokens: 10, temperature: 0.1 });
});
