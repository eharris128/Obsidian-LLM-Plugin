import assert from "node:assert/strict";
import { test } from "node:test";

// The module uses window timers (Obsidian popout windows); give it Node's in the tests.
(globalThis as unknown as { window: object }).window ??= { setTimeout, clearTimeout };
import {
	REASONING_MIN_TOKENS,
	completeText,
	consumeReply,
	retryDelayMs,
	createOpenAICompatibleProvider,
	isOpenAICompatibleType,
	streamReply,
	toChatRequest,
} from "../../src/services/ChatProviders";
import { chooseTransport } from "../../src/services/ProviderFetch";
import { ProviderError, type FetchLike } from "../../src/vendor/providers";

const settings = { openAIAPIKey: "sk-o", mistralAPIKey: "mk", ollamaHost: "http://localhost:11434/", lmStudioHost: "http://127.0.0.1:1234" };

const SSE = (text: string) =>
	`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n` +
	`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 2 } })}\n\n` +
	"data: [DONE]\n\n";

function recorder(body = SSE("ok")) {
	const seen: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
	const fetch: FetchLike = async (url, init) => {
		seen.push({ url, headers: init.headers, body: JSON.parse(init.body ?? "{}") as Record<string, unknown> });
		return { status: 200, headers: { get: () => null }, text: async () => body };
	};
	return { fetch, seen };
}

const hello = { model: "m", messages: [{ role: "user" as const, content: "hi" }] };

test("which model types the adapter serves", () => {
	for (const t of ["openAI", "mistral", "ollama", "lmStudio", "GPT4All"]) assert.equal(isOpenAICompatibleType(t), true, t);
	for (const t of ["claude", "gemini", "claudeCode"]) assert.equal(isOpenAICompatibleType(t), false, t);
	assert.throws(() => createOpenAICompatibleProvider("claude", settings, recorder().fetch), /No OpenAI-compatible provider/);
});

test("each provider calls its own server with its own key", async () => {
	const cases: Array<[string, string, string | undefined]> = [
		["openAI", "https://api.openai.com/v1/chat/completions", "Bearer sk-o"],
		["mistral", "https://api.mistral.ai/v1/chat/completions", "Bearer mk"],
		["ollama", "http://localhost:11434/v1/chat/completions", undefined],
		["lmStudio", "http://127.0.0.1:1234/v1/chat/completions", undefined],
		["GPT4All", "http://localhost:4891/v1/chat/completions", undefined],
	];
	for (const [type, url, auth] of cases) {
		// GPT4All's server doesn't stream: it answers with one JSON completion.
		const whole = JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
		const { fetch, seen } = recorder(type === "GPT4All" ? whole : SSE("ok"));
		await completeText(createOpenAICompatibleProvider(type, settings, fetch), hello);
		assert.equal(seen[0].url, url, type);
		assert.equal(seen[0].headers.Authorization, auth, type);
	}
});

test("system messages become the system prompt; the rest keep their order", () => {
	const request = toChatRequest({
		model: "m",
		messages: [
			{ role: "system", content: "vault context" },
			{ role: "user", content: "a" },
			{ role: "assistant", content: "b" },
			{ role: "user", content: "c" },
		],
		tokens: 50,
		temperature: 0.2,
	});
	assert.equal(request.system, "vault context");
	assert.deepEqual(request.messages.map((m) => m.role), ["user", "assistant", "user"]);
	assert.equal(request.maxTokens, 50);
	assert.equal(request.temperature, 0.2);
	assert.equal("system" in toChatRequest(hello), false);
	assert.equal("maxTokens" in toChatRequest(hello), false);
});

test("the request body carries the system message first, then the conversation", async () => {
	const { fetch, seen } = recorder();
	await completeText(createOpenAICompatibleProvider("openAI", settings, fetch), {
		model: "gpt-4o",
		messages: [{ role: "system", content: "ctx" }, { role: "user", content: "hi" }],
	});
	const messages = seen[0].body.messages as Array<{ role: string; content: string }>;
	assert.deepEqual(messages.map((m) => m.role), ["system", "user"]);
	assert.equal(seen[0].body.stream, true);
});

test("streaming gives text events then usage, and a title-style call returns trimmed text", async () => {
	const { fetch } = recorder(SSE("Hello"));
	const provider = createOpenAICompatibleProvider("openAI", settings, fetch);
	const events: string[] = [];
	for await (const e of streamReply(provider, hello)) events.push(e.type);
	assert.ok(events.includes("text") && events.includes("usage") && events[events.length - 1] === "done");
	const { fetch: f2 } = recorder(SSE("  A title \n"));
	const reply = await completeText(createOpenAICompatibleProvider("ollama", settings, f2), hello);
	assert.equal(reply.text.trim(), "A title");
	assert.deepEqual(reply.usage, { inputTokens: 4, outputTokens: 2 });
});

test("reasoning models: no temperature, max_completion_tokens; Mistral keeps max_tokens", async () => {
	const a = recorder();
	await completeText(createOpenAICompatibleProvider("openAI", settings, a.fetch), { ...hello, model: "gpt-5.1", tokens: 20, temperature: 0.3 });
	assert.equal("temperature" in a.seen[0].body, false);
	assert.equal(a.seen[0].body.max_completion_tokens, REASONING_MIN_TOKENS); // small calls get room to think
	const m = recorder();
	await completeText(createOpenAICompatibleProvider("mistral", settings, m.fetch), { ...hello, model: "mistral-large-latest", tokens: 20, temperature: 0.3 });
	assert.equal(m.seen[0].body.max_tokens, 20);
	assert.equal(m.seen[0].body.temperature, 0.3);
	assert.equal(Object.keys(m.seen[0].headers).some((h) => h.toLowerCase().startsWith("x-stainless")), false);
});

test("a provider refusal reaches the caller with its status", async () => {
	const fetch: FetchLike = async () => ({ status: 401, headers: { get: () => null }, text: async () => '{"error":{"message":"bad key"}}' });
	const provider = createOpenAICompatibleProvider("openAI", settings, fetch);
	await assert.rejects(provider.listModels(), (e: unknown) => (e as { status?: number }).status === 401);
});

test("over real HTTP, replies stream as they arrive and Stop cancels the request", async () => {
	const { createServer } = await import("node:http");
	let closedEarly = false;
	const server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		const chunk = (t: string) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`);
		chunk("one ");
		const timer = setTimeout(() => {
			chunk("two");
			res.end("data: [DONE]\n\n");
		}, 600);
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
		const provider = createOpenAICompatibleProvider(
			"ollama",
			{ ...settings, ollamaHost: `http://127.0.0.1:${port}` },
			(url, init) => fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: init.signal as AbortSignal }),
		);
		const controller = new AbortController();
		const started = Date.now();
		let firstAt = 0;
		let text = "";
		for await (const e of streamReply(provider, hello, { signal: controller.signal })) {
			if (e.type === "text") {
				text += e.text;
				firstAt ||= Date.now() - started;
				controller.abort(); // Stop pressed after the first words
			}
		}
		assert.equal(text, "one ");
		assert.ok(firstAt < 400, `first words took ${firstAt}ms; they should not wait for the whole reply`);
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(closedEarly, true, "aborting should close the connection");
	} finally {
		server.close();
	}
});

const noWait = async () => {};

/** A fetch that answers with the given statuses in turn, then with a normal reply. */
function flaky(statuses: number[], headers: Record<string, string> = {}) {
	let calls = 0;
	const fetch: FetchLike = async () => {
		const status = statuses[calls++] ?? 200;
		const body = status === 200 ? SSE("ok") : '{"error":{"message":"busy"}}';
		return { status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => body };
	};
	return { fetch, calls: () => calls };
}

test("retries a rate limit or server error before any reply, then succeeds", async () => {
	for (const status of [429, 503]) {
		const f = flaky([status, status]);
		const provider = createOpenAICompatibleProvider("openAI", settings, f.fetch);
		const reply = await completeText(provider, hello, { sleep: noWait });
		assert.equal(reply.text, "ok", String(status));
		assert.equal(f.calls(), 3, "two retries, then the reply");
	}
});

test("gives up after the retries and throws the last error", async () => {
	const f = flaky([503, 503, 503, 503]);
	const provider = createOpenAICompatibleProvider("openAI", settings, f.fetch);
	await assert.rejects(completeText(provider, hello, { sleep: noWait }), (e: unknown) => e instanceof ProviderError && e.status === 503);
	assert.equal(f.calls(), 3);
});

test("does not retry a refused key or a bad request", async () => {
	for (const status of [401, 400, 404]) {
		const f = flaky([status]);
		const provider = createOpenAICompatibleProvider("openAI", settings, f.fetch);
		await assert.rejects(completeText(provider, hello, { sleep: noWait }));
		assert.equal(f.calls(), 1, String(status));
	}
});

test("waits as long as Retry-After says, capped", () => {
	const wait = (retryAfterMs?: number) => new ProviderError("rate_limit", "x", { provider: "p", retryAfterMs });
	assert.equal(retryDelayMs(wait(2000), 0), 2000);
	assert.equal(retryDelayMs(wait(), 0), 500);
	assert.equal(retryDelayMs(wait(), 2), 2000);
	assert.equal(retryDelayMs(wait(60_000), 0), 10_000);
});

test("a retry doesn't happen once the reply has started, and Stop during the wait ends it", async () => {
	let calls = 0;
	const partial: FetchLike = async () => {
		calls++;
		const body = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "par" } }] })}\n\ndata: {not json`;
		return { status: 200, headers: { get: () => null }, text: async () => body };
	};
	const provider = createOpenAICompatibleProvider("openAI", settings, partial);
	const seen: string[] = [];
	await assert.rejects(
		(async () => {
			for await (const e of streamReply(provider, hello, { sleep: noWait })) if (e.type === "text") seen.push(e.text);
		})(),
	);
	assert.deepEqual(seen, ["par"]);
	assert.equal(calls, 1);

	const f = flaky([503, 503, 503]);
	const controller = new AbortController();
	const sleeping = async () => controller.abort();
	const events: string[] = [];
	for await (const e of streamReply(createOpenAICompatibleProvider("openAI", settings, f.fetch), hello, { signal: controller.signal, sleep: sleeping })) events.push(e.type);
	assert.equal(f.calls(), 1, "no second request after Stop");
});

test("a local server that never answers times out with a clear error, without retrying", async () => {
	let calls = 0;
	const stuck: FetchLike = (_url, init) =>
		new Promise((_resolve, reject) => {
			calls++;
			init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
		});
	const provider = createOpenAICompatibleProvider("ollama", settings, stuck);
	await assert.rejects(
		(async () => {
			for await (const _e of streamReply(provider, hello, { firstReplyTimeoutMs: 50, sleep: noWait })) void _e;
		})(),
		(e: unknown) => e instanceof ProviderError && e.kind === "timeout" && /ollama didn't start answering/.test(e.message),
	);
	assert.equal(calls, 1);
});

test("reasoning models get room to think for small calls; others keep their limit", async () => {
	const a = recorder();
	await completeText(createOpenAICompatibleProvider("openAI", settings, a.fetch), { model: "gpt-5.1", messages: hello.messages, tokens: 20 });
	assert.equal(a.seen[0].body.max_completion_tokens, REASONING_MIN_TOKENS);
	const b = recorder();
	await completeText(createOpenAICompatibleProvider("openAI", settings, b.fetch), { model: "gpt-4o", messages: hello.messages, tokens: 20 });
	assert.equal(b.seen[0].body.max_completion_tokens, 20);
});

test("a newer reasoning model id gets no temperature, even if the adapter doesn't know it", async () => {
	const a = recorder();
	await completeText(createOpenAICompatibleProvider("openAI", settings, a.fetch), { model: "gpt-6", messages: hello.messages, temperature: 0.7 });
	assert.equal("temperature" in a.seen[0].body, false);
	assert.equal(toChatRequest({ model: "gpt-4o", messages: hello.messages, temperature: 0.7 }).temperature, 0.7);
});

test("only leading system messages become the system prompt; later ones stay in place", () => {
	const request = toChatRequest({
		model: "m",
		messages: [
			{ role: "system", content: "one" },
			{ role: "system", content: "two" },
			{ role: "user", content: "a" },
			{ role: "assistant", content: "b" },
			{ role: "system", content: "note" },
			{ role: "user", content: "c" },
		],
	});
	assert.equal(request.system, "one\n\ntwo");
	assert.deepEqual(request.messages.map((m) => m.role), ["user", "assistant", "user", "user"]);
	assert.deepEqual(request.messages[2].content, [{ type: "text", text: "note" }]);
});

test("consumeReply passes text and usage on, and stops when Stop is pressed", async () => {
	const f = recorder(SSE("Hello"));
	const provider = createOpenAICompatibleProvider("openAI", settings, f.fetch);
	let text = "";
	let usage: unknown;
	await consumeReply(streamReply(provider, hello), { text: (t) => (text += t), usage: (u) => (usage = u) });
	assert.equal(text, "Hello");
	assert.deepEqual(usage, { inputTokens: 4, outputTokens: 2 });

	const controller = new AbortController();
	let got = "";
	async function* events() {
		yield { type: "text" as const, text: "a" };
		controller.abort();
		yield { type: "text" as const, text: "b" };
	}
	await consumeReply(events(), { text: (t) => (got += t), usage: () => {} }, controller.signal);
	assert.equal(got, "a");
});

test("the transport: the page's fetch on desktop, requestUrl on mobile and for GPT4All", () => {
	assert.equal(chooseTransport({ isDesktop: true }), "window");
	assert.equal(chooseTransport({ isDesktop: false }), "requestUrl");
	assert.equal(chooseTransport({ isDesktop: true, noCors: true }), "requestUrl");
});
