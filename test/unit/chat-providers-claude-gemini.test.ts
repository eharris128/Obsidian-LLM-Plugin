import assert from "node:assert/strict";
import { test } from "node:test";
import {
	completeText,
	consumeReply,
	createProvider,
	historyModelName,
	isClaudeOrGeminiType,
	refusalNotice,
	requestParams,
	streamReply,
	waitingLabel,
	withSystemContext,
} from "../../src/services/ChatProviders";
import { ProviderError, type FetchLike } from "../../src/vendor/providers";

// The module uses window timers (Obsidian popout windows); give it Node's in the tests.
(globalThis as unknown as { window: object }).window ??= { setTimeout, clearTimeout };

const settings = { claudeAPIKey: "sk-ant-k", geminiAPIKey: "g-key", openAIAPIKey: "", mistralAPIKey: "", ollamaHost: "", lmStudioHost: "" };

const CLAUDE_SSE = (text: string) =>
	[
		["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 7, output_tokens: 1 } } }],
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
		["message_stop", { type: "message_stop" }],
	]
		.map(([event, data]) => `event: ${event as string}\ndata: ${JSON.stringify(data)}\n\n`)
		.join("");

const GEMINI_SSE = (text: string, finish = "STOP") =>
	`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: finish }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } })}\n\n`;

function recorder(body: string, status = 200) {
	const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
	const fetch: FetchLike = async (url, init) => {
		seen.push({ url, headers: init.headers, body: init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
		// The SDK only parses a JSON body when the response says it is JSON, as real servers do.
		const type = body.trimStart().startsWith("event:") || body.startsWith("data:") ? "text/event-stream" : "application/json";
		return { status, headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? type : null) }, text: async () => body };
	};
	return { fetch, seen };
}

const lower = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
const ask = { messages: [{ role: "user" as const, content: "hi" }] };

test("which types are Claude or Gemini", () => {
	assert.equal(isClaudeOrGeminiType("claude"), true);
	assert.equal(isClaudeOrGeminiType("gemini"), true);
	for (const t of ["openAI", "mistral", "claudeCode"]) assert.equal(isClaudeOrGeminiType(t), false);
});

test("Claude: streams text and usage, key in x-api-key only, request as the plugin always sent it", async () => {
	const { fetch, seen } = recorder(CLAUDE_SSE("Hello"));
	const provider = createProvider("claude", settings, fetch);
	let text = "";
	let usage: unknown;
	await consumeReply(streamReply(provider, { model: "claude-sonnet-5-5", ...ask, tokens: 500, temperature: 0.8 }), { text: (t) => (text += t), usage: (u) => (usage = u) });
	assert.equal(text, "Hello");
	assert.deepEqual(usage, { inputTokens: 7, outputTokens: 3 });
	const headers = lower(seen[0].headers);
	assert.equal(headers["x-api-key"], "sk-ant-k");
	assert.equal(headers["authorization"], undefined);
	const body = seen[0].body;
	assert.equal(body.max_tokens, 500);
	for (const key of ["temperature", "cache_control", "fallbacks", "betas"]) assert.equal(key in body, false, key);
	assert.equal(new URL(seen[0].url).pathname, "/v1/messages");
});

test("Claude: the vault context goes in the system prompt, not the messages", async () => {
	const { fetch, seen } = recorder(CLAUDE_SSE("ok"));
	const provider = createProvider("claude", settings, fetch);
	const params = withSystemContext({ model: "claude-sonnet-5-5", ...ask, systemContext: "my vault notes" });
	await completeText(provider, params);
	const system = seen[0].body.system;
	assert.ok(JSON.stringify(system).includes("my vault notes"));
	const roles = (seen[0].body.messages as Array<{ role: string }>).map((m) => m.role);
	assert.deepEqual(roles, ["user"]);
	assert.equal(withSystemContext({ ...ask, model: "m" }).messages.length, 1);
});

test("Claude: a rate limit is retried by the wrapper, not the SDK, and a refused key is not", async () => {
	let calls = 0;
	const fetch: FetchLike = async () => {
		calls++;
		return calls < 3
			? { status: 429, headers: { get: () => null }, text: async () => '{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}' }
			: { status: 200, headers: { get: () => null }, text: async () => CLAUDE_SSE("done") };
	};
	const reply = await completeText(createProvider("claude", settings, fetch), { model: "claude-sonnet-5-5", ...ask }, { sleep: async () => {} });
	assert.equal(reply.text, "done");
	assert.equal(calls, 3, "two failures then success: no hidden SDK retries on top");

	calls = 0;
	const refused: FetchLike = async () => (calls++, { status: 401, headers: { get: () => null }, text: async () => '{"type":"error","error":{"type":"authentication_error","message":"bad"}}' });
	await assert.rejects(completeText(createProvider("claude", settings, refused), { model: "claude-sonnet-5-5", ...ask }, { sleep: async () => {} }), (e: unknown) => e instanceof ProviderError && e.status === 401);
	assert.equal(calls, 1);
});

test("Claude 5 and Gemini get room to think for small calls; Claude 4.x keeps its limit", async () => {
	const five = recorder(CLAUDE_SSE("t"));
	await completeText(createProvider("claude", settings, five.fetch), { model: "claude-sonnet-5-5", ...ask, tokens: 20 });
	assert.equal(five.seen[0].body.max_tokens, 4096);
	const four = recorder(CLAUDE_SSE("t"));
	await completeText(createProvider("claude", settings, four.fetch), { model: "claude-sonnet-4-6", ...ask, tokens: 20 });
	assert.equal(four.seen[0].body.max_tokens, 20);
	const g = recorder(GEMINI_SSE("t"));
	await completeText(createProvider("gemini", settings, g.fetch), { model: "gemini-2.5-flash", ...ask, tokens: 20 });
	assert.equal((g.seen[0].body.generationConfig as { maxOutputTokens: number }).maxOutputTokens, 4096);
});

test("Gemini: streams text and usage, key in a header (not the URL), system prompt as systemInstruction", async () => {
	const { fetch, seen } = recorder(GEMINI_SSE("Hi there"));
	const provider = createProvider("gemini", settings, fetch);
	let text = "";
	let usage: unknown;
	const params = withSystemContext({ model: "gemini-2.5-flash", messages: [{ role: "user" as const, content: "hi" }, { role: "assistant" as const, content: "yo" }, { role: "user" as const, content: "again" }], systemContext: "ctx", tokens: 100, temperature: 0.4 });
	await consumeReply(streamReply(provider, params), { text: (t) => (text += t), usage: (u) => (usage = u) });
	assert.equal(text, "Hi there");
	assert.deepEqual(usage, { inputTokens: 5, outputTokens: 2 });
	assert.equal(lower(seen[0].headers)["x-goog-api-key"], "g-key");
	assert.equal(seen[0].url.includes("g-key"), false);
	assert.ok(seen[0].url.includes("models/gemini-2.5-flash:streamGenerateContent"));
	assert.deepEqual((seen[0].body.systemInstruction as { parts: Array<{ text: string }> }).parts[0].text, "ctx");
	const roles = (seen[0].body.contents as Array<{ role: string }>).map((c) => c.role);
	assert.deepEqual(roles, ["user", "model", "user"]);
	assert.equal((seen[0].body.generationConfig as { temperature: number }).temperature, 0.4);
});

test("Gemini: a blocked reply ends with a refusal the chat can announce", async () => {
	const { fetch } = recorder(GEMINI_SSE("", "SAFETY"));
	let stop = "";
	await consumeReply(streamReply(createProvider("gemini", settings, fetch), { model: "gemini-2.5-flash", ...ask }), { text: () => {}, usage: () => {}, done: (r) => (stop = r) });
	assert.equal(stop, "refusal");
});

test("key checks list models: free, and a refused key carries its status", async () => {
	const ok = recorder(JSON.stringify({ data: [{ type: "model", id: "claude-x", display_name: "X", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "claude-x", last_id: "claude-x" }));
	const models = await createProvider("claude", settings, ok.fetch).listModels();
	assert.equal(models[0].id, "claude-x");
	assert.equal(lower(ok.seen[0].headers)["x-api-key"], "sk-ant-k");
	const gemini = recorder(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }] }));
	assert.equal((await createProvider("gemini", settings, gemini.fetch).listModels())[0].id, "gemini-2.5-flash");
	const bad = recorder('{"error":{"code":400,"message":"API key not valid. Please pass a valid API key."}}', 400);
	await assert.rejects(createProvider("gemini", settings, bad.fetch).listModels(), /API key not valid/);
});

test("Claude over real HTTP: words stream as they arrive and Stop closes the connection", async () => {
	const { createServer } = await import("node:http");
	let closedEarly = false;
	const send = (res: import("node:http").ServerResponse, event: string, data: object) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	const server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		send(res, "message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
		send(res, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
		send(res, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first " } });
		const timer = setTimeout(() => {
			send(res, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "second" } });
			res.end();
		}, 700);
		req.on("close", () => {
			if (!res.writableEnded) {
				closedEarly = true;
				clearTimeout(timer);
			}
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	try {
		const { AnthropicProvider } = await import("../../src/vendor/providers");
		const provider = new AnthropicProvider({
			apiKey: "k",
			baseUrl: `http://127.0.0.1:${port}`,
			maxRetries: 0,
			promptCaching: false,
			refusalFallbacks: false,
			fetch: (url, init) => fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: init.signal as AbortSignal }),
		});
		const controller = new AbortController();
		const started = Date.now();
		let firstAt = 0;
		let text = "";
		await consumeReply(
			streamReply(provider, { model: "claude-sonnet-5-5", ...ask }, { signal: controller.signal }),
			{
				text: (t) => {
					text += t;
					firstAt ||= Date.now() - started;
					controller.abort();
				},
				usage: () => {},
			},
			controller.signal,
		);
		assert.equal(text, "first ");
		assert.ok(firstAt < 500, `first words took ${firstAt}ms`);
		await new Promise((r) => setTimeout(r, 150));
		assert.equal(closedEarly, true);
	} finally {
		server.close();
	}
});

test("the vault context is moved into a system prompt for Claude and Gemini only", () => {
	const params = { model: "m", ...ask, systemContext: "ctx" };
	for (const type of ["claude", "gemini"]) assert.equal(requestParams(type, params).messages[0].role, "system", type);
	for (const type of ["openAI", "mistral", "ollama", "lmStudio", "GPT4All"]) assert.equal(requestParams(type, params), params, type);
});

test("history keeps the model name only for the local providers and Mistral", () => {
	for (const type of ["openAI", "claude", "gemini"]) assert.deepEqual(historyModelName(type, "X"), {}, type);
	for (const type of ["mistral", "ollama", "lmStudio", "GPT4All"]) assert.deepEqual(historyModelName(type, "X"), { modelName: "X" }, type);
});

test("only a refusal gets a notice", () => {
	assert.match(refusalNotice("refusal") ?? "", /declined/);
	for (const reason of ["end", "max_tokens", "cancelled", "other", "tool_calls"]) assert.equal(refusalNotice(reason), null, reason);
});

test("the thinking label says so when a reply can't stream", () => {
	assert.equal(waitingLabel({ isDesktop: true, modelType: "claude" }), undefined);
	assert.equal(waitingLabel({ isDesktop: true, modelType: "ollama" }), undefined);
	assert.match(waitingLabel({ isDesktop: false, modelType: "claude" }) ?? "", /full reply/);
	assert.match(waitingLabel({ isDesktop: true, modelType: "GPT4All" }) ?? "", /full reply/);
});
