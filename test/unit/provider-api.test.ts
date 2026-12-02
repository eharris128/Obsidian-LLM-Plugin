import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeMultipartFormData } from "../../src/services/Multipart";
import {
	ApiError,
	embedGemini,
	embedOpenAIStyle,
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
	assert.deepEqual(JSON.parse(String(f.seen[0].body)), { model: "dall-e-3", prompt: "a cat", size: "1024x1024", quality: "auto", n: 2, response_format: "url" });
});
