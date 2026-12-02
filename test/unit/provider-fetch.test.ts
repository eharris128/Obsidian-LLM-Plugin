import assert from "node:assert/strict";
import { test } from "node:test";
import { requestUrlFetch, type RequestFn } from "../../src/services/ProviderFetch";
import { AnthropicProvider, OpenAICompatibleProvider, collect, ProviderError } from "../../src/vendor/providers";

const OPENAI_SSE =
	'data: {"choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n' +
	'data: {"choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n' +
	'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n' +
	"data: [DONE]\n\n";

const ANTHROPIC_SSE = [
	["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 1 } } }],
	["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
	["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi there" } }],
	["content_block_stop", { type: "content_block_stop", index: 0 }],
	["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }],
	["message_stop", { type: "message_stop" }],
]
	.map(([event, data]) => `event: ${event as string}\ndata: ${JSON.stringify(data)}\n\n`)
	.join("");

/** A requestUrl stand-in that records requests and answers with a fixed body. */
function fakeRequest(status: number, text: string, headers: Record<string, string> = {}) {
	const seen: Array<Parameters<RequestFn>[0]> = [];
	const fn: RequestFn = async (req) => (seen.push(req), { status, headers, text });
	return { fn, seen };
}

const ask = { model: "gpt-4o", messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }] };

test("requestUrl fetch: passes the request through and never throws on an HTTP error", async () => {
	const { fn, seen } = fakeRequest(429, '{"error":"slow down"}', { "Retry-After": "7" });
	const res = await requestUrlFetch(fn)("https://x.test/v1", { method: "POST", headers: { A: "b" }, body: "{}" });
	assert.deepEqual(seen[0], { url: "https://x.test/v1", method: "POST", headers: { A: "b" }, body: "{}", throw: false });
	assert.equal(res.status, 429);
	assert.equal(res.headers.get("retry-after"), "7");
	assert.equal(res.headers.get("missing"), null);
	assert.equal(await res.text(), '{"error":"slow down"}');
	assert.equal(res.body, undefined);
});

test("requestUrl fetch: GET without a body sends none", async () => {
	const { fn, seen } = fakeRequest(200, "{}");
	await requestUrlFetch(fn)("https://x.test", { method: "GET", headers: {} });
	assert.equal("body" in seen[0], false);
});

test("requestUrl fetch: an abort ends the call even though the request can't be cancelled", async () => {
	const controller = new AbortController();
	const never: RequestFn = () => new Promise(() => {});
	const pending = requestUrlFetch(never)("https://x.test", { method: "GET", headers: {}, signal: controller.signal });
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	const already = new AbortController();
	already.abort();
	await assert.rejects(requestUrlFetch(never)("https://x.test", { method: "GET", headers: {}, signal: already.signal }), { name: "AbortError" });
});

test("OpenAI-compatible adapter: a whole-body reply (no streaming) parses like a stream", async () => {
	const { fn, seen } = fakeRequest(200, OPENAI_SSE, { "content-type": "text/event-stream" });
	const provider = new OpenAICompatibleProvider({ preset: "openai", apiKey: "sk-test", fetch: requestUrlFetch(fn) });
	const reply = await collect(provider.stream(ask));
	assert.equal(reply.text, "Hello");
	assert.equal(reply.stopReason, "end");
	assert.equal(seen[0].headers.Authorization, "Bearer sk-test");
	assert.ok(seen[0].url.endsWith("/chat/completions"));
});

test("OpenAI-compatible adapter: gpt-5 gets max_completion_tokens and no temperature", async () => {
	const { fn, seen } = fakeRequest(200, OPENAI_SSE);
	const provider = new OpenAICompatibleProvider({ preset: "openai", apiKey: "k", fetch: requestUrlFetch(fn) });
	await collect(provider.stream({ ...ask, model: "gpt-5.1", maxTokens: 100, temperature: 0.4 }));
	const body = JSON.parse(seen[0].body ?? "{}") as Record<string, unknown>;
	assert.equal(body.max_completion_tokens, 100);
	assert.equal("temperature" in body, false);
	assert.equal("max_tokens" in body, false);
});

test("OpenAI-compatible adapter: an auth failure is a ProviderError of kind auth", async () => {
	const { fn } = fakeRequest(401, '{"error":{"message":"bad key"}}');
	const provider = new OpenAICompatibleProvider({ preset: "openai", apiKey: "k", fetch: requestUrlFetch(fn) });
	await assert.rejects(collect(provider.stream(ask)), (e: unknown) => e instanceof ProviderError && e.kind === "auth");
});

test("Anthropic adapter on SDK 1.x: sends x-api-key (no bearer), never temperature, and parses a whole-body reply", async () => {
	const { fn, seen } = fakeRequest(200, ANTHROPIC_SSE, { "content-type": "text/event-stream" });
	const provider = new AnthropicProvider({ apiKey: "sk-ant-test", fetch: requestUrlFetch(fn) });
	const reply = await collect(provider.stream({ ...ask, model: "claude-sonnet-5-5", temperature: 0.5 }));
	assert.equal(reply.text, "Hi there");
	assert.equal(reply.stopReason, "end");
	const headers = Object.fromEntries(Object.entries(seen[0].headers).map(([k, v]) => [k.toLowerCase(), v]));
	assert.equal(headers["x-api-key"], "sk-ant-test");
	assert.equal(headers["authorization"], undefined);
	assert.equal("temperature" in (JSON.parse(seen[0].body ?? "{}") as object), false);
});

test("window fetch: passes method, headers, body and the abort signal through, and omits a missing body", async () => {
	const { windowFetchLike } = await import("../../src/services/ProviderFetch");
	const seen: Array<[string, Record<string, unknown>]> = [];
	const fake = async (url: string, init: Record<string, unknown>) => {
		seen.push([url, init]);
		return { status: 200, headers: { get: () => null }, text: async () => "ok" };
	};
	const controller = new AbortController();
	await windowFetchLike(fake)("https://x.test/a", { method: "POST", headers: { A: "b" }, body: "{}", signal: controller.signal });
	assert.deepEqual(seen[0][1], { method: "POST", headers: { A: "b" }, body: "{}", signal: controller.signal });
	await windowFetchLike(fake)("https://x.test/b", { method: "GET", headers: {} });
	assert.equal("body" in seen[1][1], false);
	assert.equal("signal" in seen[1][1], false);
});
