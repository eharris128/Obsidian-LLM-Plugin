import assert from "node:assert/strict";
import { test } from "node:test";

// The module uses window timers (Obsidian popout windows); give it Node's in the tests.
(globalThis as unknown as { window: object }).window ??= { setTimeout, clearTimeout };
import { encodeMultipartFormData } from "../../src/services/Multipart";
import {
	ApiError,
	embedGemini,
	embedOpenAIStyle,
	imageOptions,
	isModelNotFound,
	retryDelayMs,
	withRetries,
	openAIGenerateImages,
	openAIListModels,
	openAITranscribe,
	type ApiRequest,
} from "../../src/services/ProviderApi";

function fake(status: number, body: unknown) {
	const seen: Array<Parameters<ApiRequest>[0]> = [];
	const request: ApiRequest = async (req) => (seen.push(req), { status, text: typeof body === "string" ? body : JSON.stringify(body) });
	return { request, seen };
}

test("OpenAI-style embeddings: URL, bearer key, batch input, vectors in input order", async () => {
	const f = fake(200, { data: [{ index: 1, embedding: [2, 2] }, { index: 0, embedding: [1, 1] }] });
	const v = await embedOpenAIStyle(f.request, { baseUrl: "https://api.openai.com/v1/", apiKey: "sk", model: "text-embedding-3-small", input: ["a", "b"] });
	assert.deepEqual(v, [[1, 1], [2, 2]]);
	assert.equal(f.seen[0].url, "https://api.openai.com/v1/embeddings");
	assert.equal(f.seen[0].headers?.Authorization, "Bearer sk");
	assert.deepEqual(JSON.parse(String(f.seen[0].body)), { model: "text-embedding-3-small", input: ["a", "b"] });
});

test("local embeddings need no key; LM Studio asks for floats", async () => {
	const f = fake(200, { data: [{ index: 0, embedding: [0.5] }] });
	await embedOpenAIStyle(f.request, { baseUrl: "http://localhost:1234/v1", model: "m", input: "x", float: true });
	assert.equal(f.seen[0].headers?.Authorization, undefined);
	assert.equal(JSON.parse(String(f.seen[0].body)).encoding_format, "float");
});

test("embeddings: an empty or missing vector is an error, and so is an HTTP failure with its status", async () => {
	await assert.rejects(embedOpenAIStyle(fake(200, { data: [{ index: 0, embedding: [] }] }).request, { baseUrl: "http://h/v1", model: "m", input: "x" }), /no embedding/);
	await assert.rejects(embedOpenAIStyle(fake(200, { data: [] }).request, { baseUrl: "http://h/v1", model: "m", input: "x" }), /no embedding/);
	await assert.rejects(
		embedOpenAIStyle(fake(404, { error: { message: "model 'x' not found" } }).request, { baseUrl: "http://h/v1", model: "x", input: "x" }),
		(e: unknown) => e instanceof ApiError && e.status === 404 && /404/.test(e.message) && /not found/.test(e.message),
	);
	await assert.rejects(embedOpenAIStyle(fake(200, "<html>").request, { baseUrl: "http://h/v1", model: "m", input: "x" }), /wasn't JSON/);
});

test("Gemini embedding: key in a header not the URL, models/ prefix handled, vector returned", async () => {
	const f = fake(200, { embedding: { values: [0.1, 0.2] } });
	assert.deepEqual(await embedGemini(f.request, { apiKey: "g-key", model: "models/gemini-embedding-001", text: "hi" }), [0.1, 0.2]);
	assert.equal(f.seen[0].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent");
	assert.equal(f.seen[0].headers?.["x-goog-api-key"], "g-key");
	assert.equal(f.seen[0].url.includes("g-key"), false);
	assert.deepEqual(JSON.parse(String(f.seen[0].body)), { content: { parts: [{ text: "hi" }] } });
	await assert.rejects(embedGemini(fake(200, {}).request, { apiKey: "k", model: "m", text: "x" }), /no embedding/);
});

test("key check: lists models, and a refused key throws with status 401", async () => {
	assert.deepEqual(await openAIListModels(fake(200, { data: [{ id: "gpt-4o" }, {}] }).request, "sk"), ["gpt-4o"]);
	await assert.rejects(openAIListModels(fake(401, { error: { message: "Incorrect API key" } }).request, "bad"), (e: unknown) => (e as ApiError).status === 401);
});

test("transcription: multipart body with the file, model and language, and the verbose reply parsed", async () => {
	const f = fake(200, { text: " hello ", language: "en", duration: 3.2, segments: [{ start: 0, end: 1, text: " hello " }] });
	const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });
	const result = await openAITranscribe(f.request, { apiKey: "sk", blob, filename: 'rec"1.webm', language: "en" });
	assert.equal(result.text, " hello ");
	const req = f.seen[0];
	assert.equal(req.url, "https://api.openai.com/v1/audio/transcriptions");
	assert.equal(req.headers?.Authorization, "Bearer sk");
	assert.match(req.contentType ?? "", /^multipart\/form-data; boundary=/);
	const body = Buffer.from(req.body as ArrayBuffer).toString("latin1");
	assert.match(body, /name="model"\r\n\r\nwhisper-1/);
	assert.match(body, /name="response_format"\r\n\r\nverbose_json/);
	assert.match(body, /name="language"\r\n\r\nen/);
	assert.match(body, /name="file"; filename="rec'1.webm"\r\nContent-Type: audio\/webm/);
	assert.ok(Buffer.from(req.body as ArrayBuffer).includes(Buffer.from([1, 2, 3, 4])));
	// no language chosen: none is sent
	const g = fake(200, {});
	await openAITranscribe(g.request, { apiKey: "sk", blob, filename: "a.webm" });
	assert.equal(Buffer.from(g.seen[0].body as ArrayBuffer).toString("latin1").includes('name="language"'), false);
});

test("multipart: the closing boundary is present and the boundary matches the content type", async () => {
	const { body, contentType } = await encodeMultipartFormData({ a: "1" }, { fieldName: "file", filename: "x.bin", mimeType: "application/octet-stream", blob: new Blob([new Uint8Array([9])]) });
	const boundary = /boundary=(.+)$/.exec(contentType)?.[1];
	assert.ok(boundary);
	assert.ok(Buffer.from(body).toString("latin1").endsWith(`\r\n--${boundary}--\r\n`));
});

test("images: request body, URLs and base64 images both come back", async () => {
	const f = fake(200, { data: [{ url: "https://img/1.png" }, { b64_json: "QUJD" }, {}] });
	const urls = await openAIGenerateImages(f.request, { apiKey: "sk", model: "dall-e-3", prompt: "a cat", size: "1024x1024", quality: "auto", n: 2 });
	assert.deepEqual(urls, ["https://img/1.png", "data:image/png;base64,QUJD"]);
	assert.equal(f.seen[0].url, "https://api.openai.com/v1/images/generations");
	assert.deepEqual(JSON.parse(String(f.seen[0].body)), { model: "dall-e-3", prompt: "a cat", size: "1024x1024", n: 2, response_format: "url", quality: "standard" });
});

const instant = async () => {};

/** A request that answers with the given statuses in turn (then 200), recording how often it was called. */
function sequence(statuses: Array<number | Error>, headers: Record<string, string> = {}) {
	let calls = 0;
	const request: ApiRequest = async () => {
		const next = statuses[calls++] ?? 200;
		if (next instanceof Error) throw next;
		return { status: next, text: next === 200 ? '{"ok":true}' : '{"error":{"message":"busy"}}', headers };
	};
	return { request, calls: () => calls };
}

test("a rate limit, server error or dropped connection is retried, then succeeds", async () => {
	for (const first of [429, 503, new Error("net::ERR_CONNECTION_RESET")]) {
		const s = sequence([first, first]);
		const response = await withRetries(s.request, { sleep: instant })({ url: "u", method: "GET", throw: false });
		assert.equal(response.status, 200);
		assert.equal(s.calls(), 3);
	}
});

test("after the retries the last reply is returned, and a client error is not retried", async () => {
	const busy = sequence([503, 503, 503, 503]);
	assert.equal((await withRetries(busy.request, { sleep: instant })({ url: "u", method: "GET", throw: false })).status, 503);
	assert.equal(busy.calls(), 3);
	const refused = sequence([401]);
	assert.equal((await withRetries(refused.request, { sleep: instant })({ url: "u", method: "GET", throw: false })).status, 401);
	assert.equal(refused.calls(), 1);
	const down = sequence([new Error("offline"), new Error("offline"), new Error("offline")]);
	await assert.rejects(withRetries(down.request, { sleep: instant })({ url: "u", method: "GET", throw: false }), /offline/);
	assert.equal(down.calls(), 3);
});

test("the wait honours Retry-After and is capped", async () => {
	assert.equal(retryDelayMs(0, "2"), 2000);
	assert.equal(retryDelayMs(0, "999"), 10_000);
	assert.equal(retryDelayMs(0), 500);
	assert.equal(retryDelayMs(3), 4000);
	assert.equal(retryDelayMs(1, "soon"), 1000);
	const waits: number[] = [];
	const s = sequence([429], { "retry-after": "3" });
	await withRetries(s.request, { sleep: async (ms) => void waits.push(ms) })({ url: "u", method: "GET", throw: false });
	assert.deepEqual(waits, [3000]);
});

test("a server that never answers times out, with a clear message and no retry", async () => {
	let calls = 0;
	const stuck: ApiRequest = () => (calls++, new Promise(() => {}));
	await assert.rejects(
		withRetries(stuck, { timeoutMs: 40, sleep: instant })({ url: "u", method: "GET", throw: false }),
		(e: unknown) => e instanceof ApiError && /didn't answer within/.test(e.message),
	);
	assert.equal(calls, 1);
});

test("an Ollama missing model is recognised by status or by message", () => {
	assert.equal(isModelNotFound(new ApiError("404 anything", 404)), true);
	assert.equal(isModelNotFound(new ApiError("400 model 'x' not found, try pulling it", 400)), true);
	assert.equal(isModelNotFound(new ApiError("500 boom", 500)), false);
	assert.equal(isModelNotFound(new Error("Failed to fetch")), false);
});

test("an error reply that isn't JSON is not copied into the message", async () => {
	await assert.rejects(embedOpenAIStyle(fake(502, "<html><body>Hotel Wi-Fi login</body></html>").request, { baseUrl: "http://h/v1", model: "m", input: "x" }), (e: unknown) => (e as ApiError).message === "502 request failed");
});

test("image options per model: gpt-image gets no response_format, dall-e-3 gets standard/hd", async () => {
	assert.deepEqual(imageOptions("gpt-image-1", "high", "url"), { quality: "high" });
	assert.deepEqual(imageOptions("gpt-image-1", "weird"), { quality: "auto" });
	assert.deepEqual(imageOptions("dall-e-3", "high"), { response_format: "url", quality: "hd" });
	assert.deepEqual(imageOptions("dall-e-3", "auto", "b64_json"), { response_format: "b64_json", quality: "standard" });
	assert.deepEqual(imageOptions("dall-e-2", "high"), { response_format: "url" });
	const f = fake(200, { data: [{ b64_json: "QUJD" }] });
	await openAIGenerateImages(f.request, { apiKey: "sk", model: "gpt-image-1", prompt: "p", size: "1024x1024", quality: "auto", n: 1, responseFormat: "url" });
	const body = JSON.parse(String(f.seen[0].body)) as Record<string, unknown>;
	assert.equal("response_format" in body, false);
	assert.equal(body.quality, "auto");
});
