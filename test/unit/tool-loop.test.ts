import assert from "node:assert/strict";
import { test } from "node:test";
import { runToolLoop, toolLimitMessage, type ToolLoopCallbacks, type ToolOutcome } from "../../src/services/ToolLoop";
import { AnthropicProvider, ProviderError, type ChatRequest, type FetchLike, type Provider, type StreamEvent, type ToolDefinition } from "../../src/vendor/providers";
import { createOpenAICompatibleProvider, createProvider } from "../../src/services/ChatProviders";

// The module uses window timers (Obsidian popout windows); give it Node's in the tests.
(globalThis as unknown as { window: object }).window ??= { setTimeout, clearTimeout };

/** A provider that answers each request with the next scripted list of events and records the requests. */
function scripted(turns: StreamEvent[][], id = "openai") {
	const requests: ChatRequest[] = [];
	let n = 0;
	const provider: Provider = {
		id,
		capabilities: () => ({ streaming: true, toolCalls: true, images: false }),
		listModels: async () => [],
		async *stream(request) {
			requests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ChatRequest);
			for (const event of turns[n++] ?? [{ type: "done", stopReason: "end" } as StreamEvent]) yield event;
		},
	};
	return { provider, requests };
}

const text = (t: string): StreamEvent => ({ type: "text", text: t });
const done = (stopReason: "end" | "tool_calls" | "max_tokens" = "end"): StreamEvent => ({ type: "done", stopReason });
const call = (id: string, name: string, input: unknown, invalidInput?: string): StreamEvent => ({ type: "tool_call", id, name, input, ...(invalidInput === undefined ? {} : { invalidInput }) });
const usage = (i: number, o: number): StreamEvent => ({ type: "usage", usage: { inputTokens: i, outputTokens: o } });

const tools: ToolDefinition[] = [{ name: "read", description: "Read a note", inputSchema: { type: "object", properties: {} } }];
const baseRequest: ChatRequest = { model: "m", system: "sys", messages: [{ role: "user", content: [{ type: "text", text: "go" }] }] };

function harness(extra: Partial<Parameters<typeof runToolLoop>[0]> & { provider: Provider }) {
	const log: string[] = [];
	const chunks: string[] = [];
	const usageSeen: Array<[number, number]> = [];
	const callbacks: ToolLoopCallbacks = {
		onStart: () => log.push("start"),
		onChunk: (t) => chunks.push(t),
		onThinking: () => log.push("thinking"),
		onToolStart: (name) => log.push(`tool:${name}`),
		onUsage: (i, o) => usageSeen.push([i, o]),
	};
	const executed: Array<{ name: string; input: Record<string, unknown> }> = [];
	const execute = async (c: { name: string; input: Record<string, unknown> }): Promise<ToolOutcome> => (executed.push(c), { text: `result of ${c.name}`, isError: false });
	const run = () => runToolLoop({ request: baseRequest, tools, maxToolCalls: 5, callbacks, execute, streamOptions: { sleep: async () => {} }, ...extra });
	return { run, log, chunks, usageSeen, executed };
}

test("a reply with no tool call is returned as is", async () => {
	const { provider, requests } = scripted([[text("Hel"), text("lo"), usage(4, 2), done()]]);
	const h = harness({ provider });
	assert.equal(await h.run(), "Hello");
	assert.deepEqual(h.chunks, ["Hel", "lo"]);
	assert.deepEqual(h.log, ["start"]);
	assert.deepEqual(h.usageSeen, [[4, 2]]);
	assert.equal(requests.length, 1);
	assert.deepEqual(requests[0].tools, tools);
});

test("a tool call is run, its result sent back, and the next reply is the answer", async () => {
	const { provider, requests } = scripted([
		[text("Let me look. "), call("c1", "read", { path: "a.md" }), usage(10, 5), done("tool_calls")],
		[text("It says hi."), usage(20, 3), done()],
	]);
	const h = harness({ provider });
	assert.equal(await h.run(), "Let me look. It says hi.");
	assert.deepEqual(h.executed, [{ name: "read", input: { path: "a.md" } }]);
	assert.deepEqual(h.log, ["start", "tool:read", "thinking"]);
	assert.deepEqual(h.usageSeen, [[10, 5], [30, 8]], "token totals run across turns");
	const second = requests[1].messages;
	assert.deepEqual(second.map((m) => m.role), ["user", "assistant", "user"]);
	assert.deepEqual(second[1].content, [{ type: "text", text: "Let me look. " }, { type: "tool_call", id: "c1", name: "read", input: { path: "a.md" } }]);
	assert.deepEqual(second[2].content, [{ type: "tool_result", callId: "c1", content: "result of read" }]);
});

test("several calls in one reply all run, in order, with matching results", async () => {
	const { provider, requests } = scripted([[call("a", "read", { n: 1 }), call("b", "read", { n: 2 }), done("tool_calls")], [text("ok"), done()]]);
	const h = harness({ provider });
	await h.run();
	assert.deepEqual(h.executed.map((c) => c.input.n), [1, 2]);
	const results = requests[1].messages[2].content as Array<{ callId: string }>;
	assert.deepEqual(results.map((r) => r.callId), ["a", "b"]);
});

test("thinking blocks come back unchanged with the tool results (Claude rejects the turn otherwise)", async () => {
	const thinking: StreamEvent = { type: "thinking", block: { type: "thinking", text: "hmm", signature: "SIG", provider: "anthropic" } };
	const redacted: StreamEvent = { type: "thinking", block: { type: "thinking", text: "", redactedData: "XYZ", provider: "anthropic" } };
	const { provider, requests } = scripted([[thinking, redacted, text("checking"), call("c1", "read", {}), done("tool_calls")], [text("done"), done()]]);
	await harness({ provider }).run();
	const echoed = requests[1].messages[1].content;
	assert.deepEqual(echoed.map((b) => b.type), ["thinking", "thinking", "text", "tool_call"]);
	assert.equal((echoed[0] as { signature?: string }).signature, "SIG");
	assert.equal((echoed[1] as { redactedData?: string }).redactedData, "XYZ");
});

test("a tool call with invalid JSON is not run; the model is told", async () => {
	const { provider, requests } = scripted([[call("c1", "read", {}, '{"path": "a.m'), done("tool_calls")], [text("sorry"), done()]]);
	const h = harness({ provider });
	await h.run();
	assert.deepEqual(h.executed, []);
	const result = requests[1].messages[2].content[0] as { content: string; isError?: boolean };
	assert.match(result.content, /wasn't valid JSON/);
	assert.equal(result.isError, true);
});

test("a refused or failed tool is reported to the model as an error", async () => {
	const { provider, requests } = scripted([[call("c1", "read", {}), done("tool_calls")], [text("ok"), done()]]);
	const h = harness({ provider, execute: async () => ({ text: "Action denied by user.", isError: true }) });
	await h.run();
	const result = requests[1].messages[2].content[0] as { content: string; isError?: boolean };
	assert.deepEqual([result.content, result.isError], ["Action denied by user.", true]);
});

test("the loop stops at the tool limit and says why when the model said nothing", async () => {
	const turn = () => [call("c", "read", {}), done("tool_calls")];
	const { provider, requests } = scripted([turn(), turn(), turn(), turn()]);
	const h = harness({ provider, maxToolCalls: 2 });
	const result = await h.run();
	assert.equal(requests.length, 3, "two rounds of tools, then the request that hits the limit");
	assert.equal(h.executed.length, 2);
	assert.equal(result, toolLimitMessage(2));
});

test("a model that only calls tools gets a confirmation instead of an empty reply", async () => {
	const { provider } = scripted([[call("c1", "read", {}), done("tool_calls")], [done()]]);
	const h = harness({ provider });
	assert.equal(await h.run(), "Done — result of read.");
	assert.deepEqual(h.chunks, ["Done — result of read."]);
});

test("Stop ends the loop before the next request or tool", async () => {
	const controller = new AbortController();
	const { provider, requests } = scripted([[text("a"), call("c1", "read", {}), done("tool_calls")], [text("never"), done()]]);
	const h = harness({
		provider,
		signal: controller.signal,
		execute: async () => {
			controller.abort();
			return { text: "r", isError: false };
		},
	});
	const result = await h.run();
	assert.equal(requests.length, 1, "no request after Stop");
	assert.equal(h.executed.length, 0, "execute was replaced by the aborting stub");
	assert.equal(result, "a");
});

test("Stop while the reply is streaming runs no tools and sends no further request", async () => {
	const controller = new AbortController();
	let requests = 0;
	const provider: Provider = {
		id: "openai",
		capabilities: () => ({ streaming: true, toolCalls: true, images: false }),
		listModels: async () => [],
		async *stream() {
			requests++;
			yield text("partial");
			controller.abort();
			yield call("c1", "read", {});
			yield done("tool_calls");
		},
	};
	const h = harness({ provider, signal: controller.signal });
	assert.equal(await h.run(), "partial");
	assert.deepEqual(h.executed, []);
	assert.equal(requests, 1);
});

test("a tool that throws is reported to the model and the loop carries on", async () => {
	const { provider, requests } = scripted([[call("c1", "read", {}), done("tool_calls")], [text("recovered"), done()]]);
	const h = harness({
		provider,
		execute: async () => {
			throw new Error("file is locked");
		},
	});
	assert.equal(await h.run(), "recovered");
	const result = requests[1].messages[2].content[0] as { content: string; isError?: boolean };
	assert.deepEqual([result.content, result.isError], ["Error: file is locked", true]);
});

test("an empty tool result is replaced, since some providers reject an empty one", async () => {
	const { provider, requests } = scripted([[call("c1", "read", {}), done("tool_calls")], [text("ok"), done()]]);
	const h = harness({ provider, execute: async () => ({ text: "", isError: false }) });
	await h.run();
	assert.equal((requests[1].messages[2].content[0] as { content: string }).content, "(no output)");
});

test("a rate limit before the reply is retried; one after text started is not", async () => {
	let calls = 0;
	const flaky: Provider = {
		id: "openai",
		capabilities: () => ({ streaming: true, toolCalls: true, images: false }),
		listModels: async () => [],
		async *stream() {
			calls++;
			if (calls === 1) throw new ProviderError("rate_limit", "slow", { provider: "openai", status: 429 });
			yield text("ok");
			yield done();
		},
	};
	assert.equal(await harness({ provider: flaky }).run(), "ok");
	assert.equal(calls, 2);

	const broken: Provider = { ...flaky, async *stream() { yield text("par"); throw new ProviderError("server", "boom", { provider: "openai", status: 500 }); } };
	await assert.rejects(harness({ provider: broken }).run(), /boom/);
});

test("with the real Claude adapter: tools go out as input_schema, thinking is echoed, and the key is sent as x-api-key", async () => {
	const sse = (events: Array<[string, object]>) => events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
	const start = { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } };
	const turn1 = sse([
		["message_start", start],
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG1" } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} } }],
		["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"a.md"}' } }],
		["content_block_stop", { type: "content_block_stop", index: 1 }],
		["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } }],
		["message_stop", { type: "message_stop" }],
	]);
	const turn2 = sse([
		["message_start", start],
		["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "All done." } }],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
		["message_stop", { type: "message_stop" }],
	]);
	const bodies: Array<Record<string, unknown>> = [];
	const headers: Array<Record<string, string>> = [];
	let n = 0;
	const fetch: FetchLike = async (_url, init) => {
		bodies.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
		headers.push(Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k.toLowerCase(), v])));
		const body = [turn1, turn2][n++];
		return { status: 200, headers: { get: (h: string) => (h.toLowerCase() === "content-type" ? "text/event-stream" : null) }, text: async () => body };
	};
	const provider = new AnthropicProvider({ apiKey: "sk-ant-k", fetch, maxRetries: 0, promptCaching: false, refusalFallbacks: false });
	const h = harness({ provider, request: { ...baseRequest, model: "claude-sonnet-5-5", maxTokens: 1000 } });
	assert.equal(await h.run(), "All done.");
	assert.equal(headers[0]["x-api-key"], "sk-ant-k");
	assert.equal(headers[0]["authorization"], undefined);
	assert.deepEqual((bodies[0].tools as Array<{ name: string; input_schema: unknown }>).map((t) => t.name), ["read"]);
	assert.ok((bodies[0].tools as Array<{ input_schema: unknown }>)[0].input_schema);
	const assistant = (bodies[1].messages as Array<{ role: string; content: Array<{ type: string; signature?: string; id?: string }> }>)[1];
	assert.equal(assistant.role, "assistant");
	assert.deepEqual(assistant.content.map((b) => b.type), ["thinking", "tool_use"]);
	assert.equal(assistant.content[0].signature, "SIG1");
	const result = (bodies[1].messages as Array<{ content: Array<{ type: string; tool_use_id?: string }> }>)[2].content[0];
	assert.deepEqual([result.type, result.tool_use_id], ["tool_result", "toolu_1"]);
});

test("with the real OpenAI-compatible adapter: a streamed tool call runs and its result goes back as a tool message", async () => {
	const sse = (chunks: object[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
	const turn1 = sse([
		{ choices: [{ index: 0, delta: { content: "Checking. ", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "" } }] } }] },
		{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] },
		{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.md"}' } }] } }] },
		{ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 9, completion_tokens: 4 } },
	]);
	const turn2 = sse([
		{ choices: [{ index: 0, delta: { content: "It says hi." } }] },
		{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 15, completion_tokens: 3 } },
	]);
	const bodies: Array<Record<string, unknown>> = [];
	let n = 0;
	const fetch: FetchLike = async (_url, init) => {
		bodies.push(JSON.parse(init.body ?? "{}") as Record<string, unknown>);
		const body = [turn1, turn2][n++];
		return { status: 200, headers: { get: () => null }, text: async () => body };
	};
	const provider = createOpenAICompatibleProvider("openAI", { openAIAPIKey: "sk", mistralAPIKey: "", ollamaHost: "", lmStudioHost: "" }, fetch);
	const h = harness({ provider, request: { ...baseRequest, model: "gpt-4o" } });
	assert.equal(await h.run(), "Checking. It says hi.");
	assert.deepEqual(h.executed, [{ name: "read", input: { path: "a.md" } }]);
	const sent = bodies[1].messages as Array<{ role: string; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>; tool_call_id?: string; content: unknown }>;
	assert.deepEqual(sent.map((m) => m.role), ["system", "user", "assistant", "tool"]);
	assert.equal(sent[2].tool_calls?.[0].id, "call_1");
	assert.equal(sent[2].tool_calls?.[0].function.arguments, '{"path":"a.md"}');
	assert.equal(sent[3].tool_call_id, "call_1");
	assert.equal(sent[3].content, "result of read");
	assert.equal((bodies[0].tools as unknown[]).length, 1);
	assert.deepEqual(h.usageSeen, [[9, 4], [24, 7]]);
});

const providerSettings = { openAIAPIKey: "k", mistralAPIKey: "k", claudeAPIKey: "k", geminiAPIKey: "k", ollamaHost: "http://localhost:11434", lmStudioHost: "http://localhost:1234" };
const nothing: FetchLike = async () => ({ status: 200, headers: { get: () => null }, text: async () => "" });

test("the agent can send tools to local models the adapter doesn't know; chat can't", () => {
	// The adapter's own list is short; ToolSupportTier decides for the agent, so it asks for tools explicitly.
	assert.equal(createProvider("lmStudio", providerSettings, nothing).capabilities("qwen2.5-7b").toolCalls, false);
	assert.equal(createProvider("lmStudio", providerSettings, nothing, { allowTools: true }).capabilities("qwen2.5-7b").toolCalls, true);
	assert.equal(createProvider("ollama", providerSettings, nothing).capabilities("some-new-model").toolCalls, false);
	assert.equal(createProvider("ollama", providerSettings, nothing, { allowTools: true }).capabilities("some-new-model").toolCalls, true);
	for (const type of ["openAI", "mistral", "claude", "gemini"]) {
		const model = type === "claude" ? "claude-sonnet-5-5" : type === "gemini" ? "gemini-2.5-flash" : "gpt-4o";
		assert.equal(createProvider(type, providerSettings, nothing, { allowTools: true }).capabilities(model).toolCalls, true, type);
	}
});

test("a local model the adapter doesn't list can run a tool turn when the agent allows tools", async () => {
	const sse = (chunks: object[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
	const turns = [
		sse([{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "read", arguments: "{}" } }] } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }]),
		sse([{ choices: [{ index: 0, delta: { content: "done" } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]),
	];
	let n = 0;
	const fetch: FetchLike = async () => ({ status: 200, headers: { get: () => null }, text: async () => turns[n++] });
	const h = harness({ provider: createProvider("lmStudio", providerSettings, fetch, { allowTools: true }), request: { ...baseRequest, model: "qwen2.5-7b" } });
	assert.equal(await h.run(), "done");
	assert.equal(h.executed.length, 1);
	await assert.rejects(
		harness({ provider: createProvider("lmStudio", providerSettings, fetch), request: { ...baseRequest, model: "qwen2.5-7b" } }).run(),
		/doesn't support tool calls/,
	);
});

test("with the real Gemini adapter: a function call runs and its response goes back under the function's name, with the signature", async () => {
	const sse = (parts: object[], finish = "STOP") => `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts }, finishReason: finish }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 } })}\n\n`;
	const turns = [
		sse([{ text: "Looking. " }, { functionCall: { id: "g1", name: "read", args: { path: "a.md" } }, thoughtSignature: "TS1" }]),
		sse([{ text: "It says hi." }]),
	];
	const bodies: Array<{ contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>; tools?: Array<{ functionDeclarations: Array<{ name: string }> }> }> = [];
	let n = 0;
	const fetch: FetchLike = async (_u, init) => {
		bodies.push(JSON.parse(init.body ?? "{}"));
		return { status: 200, headers: { get: () => null }, text: async () => turns[n++] };
	};
	const h = harness({ provider: createProvider("gemini", providerSettings, fetch), request: { ...baseRequest, model: "gemini-2.5-flash" } });
	assert.equal(await h.run(), "Looking. It says hi.");
	assert.deepEqual(h.executed, [{ name: "read", input: { path: "a.md" } }]);
	assert.equal(bodies[0].tools?.[0].functionDeclarations[0].name, "read");
	const model = bodies[1].contents[1];
	assert.equal(model.role, "model");
	assert.equal(model.parts.find((p) => "functionCall" in p)?.thoughtSignature, "TS1");
	const response = bodies[1].contents[2].parts[0] as { functionResponse: { name: string; response: { output: string } } };
	assert.deepEqual([response.functionResponse.name, response.functionResponse.response.output], ["read", "result of read"]);
});
