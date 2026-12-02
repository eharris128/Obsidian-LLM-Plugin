// The few provider calls that aren't chat: embeddings, speech-to-text and image generation. They were
// made with the `openai` and `@google/genai` SDKs; they are plain JSON (and one multipart) requests, so
// they go through Obsidian's `requestUrl` (no CORS, nothing to bundle).
//
// No Obsidian imports: the caller passes `requestUrl` in, so this can be unit tested. Chat goes through
// the shared provider adapters instead (see services/ChatProviders.ts).

import { encodeMultipartFormData } from "services/Multipart";

/** The part of Obsidian's `requestUrl` this module uses. */
export type ApiRequest = (request: {
	url: string;
	method: string;
	headers?: Record<string, string>;
	body?: string | ArrayBuffer;
	contentType?: string;
	throw: false;
}) => Promise<{ status: number; text: string }>;

/** A request the provider refused. `status` is the HTTP status, so the plugin's notices can react to it (401, 429, …). */
export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "ApiError";
	}
}

function parse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function errorMessage(status: number, text: string): string {
	const json = parse(text) as { error?: { message?: string } | string; message?: string } | undefined;
	const detail =
		typeof json?.error === "string" ? json.error : (json?.error?.message ?? json?.message ?? text.slice(0, 200));
	return `${status} ${detail || "request failed"}`.trim();
}

async function send(request: ApiRequest, args: Parameters<ApiRequest>[0]): Promise<unknown> {
	const response = await request(args);
	if (response.status < 200 || response.status >= 300) {
		throw new ApiError(errorMessage(response.status, response.text), response.status);
	}
	const json = parse(response.text);
	if (json === undefined) throw new ApiError(`${response.status} the server's reply wasn't JSON`, response.status);
	return json;
}

const jsonHeaders = (apiKey?: string): Record<string, string> => ({
	"Content-Type": "application/json",
	...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
});

const trimSlash = (url: string) => url.replace(/\/+$/, "");

// ── Embeddings ───────────────────────────────────────────────────────────

/**
 * Embeddings from an OpenAI-style server (OpenAI, Ollama, LM Studio): `POST {baseUrl}/embeddings`.
 * Returns one vector per input, in input order.
 */
export async function embedOpenAIStyle(
	request: ApiRequest,
	options: { baseUrl: string; apiKey?: string; model: string; input: string | string[]; float?: boolean },
): Promise<number[][]> {
	const json = (await send(request, {
		url: `${trimSlash(options.baseUrl)}/embeddings`,
		method: "POST",
		headers: jsonHeaders(options.apiKey),
		body: JSON.stringify({
			model: options.model,
			input: options.input,
			...(options.float ? { encoding_format: "float" } : {}),
		}),
		throw: false,
	})) as { data?: Array<{ index?: number; embedding?: number[] }> };
	const rows = json.data ?? [];
	const vectors = [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
	if (vectors.length === 0 || vectors.some((v) => !Array.isArray(v) || v.length === 0)) {
		throw new ApiError("200 the server returned no embedding", 200);
	}
	return vectors as number[][];
}

/** One embedding from Gemini: `POST models/{model}:embedContent`. */
export async function embedGemini(
	request: ApiRequest,
	options: { apiKey: string; model: string; text: string; baseUrl?: string },
): Promise<number[]> {
	const base = trimSlash(options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta");
	const model = options.model.replace(/^models\//, "");
	const json = (await send(request, {
		url: `${base}/models/${encodeURIComponent(model)}:embedContent`,
		method: "POST",
		// The key goes in a header, not the URL, so it can't end up in logs of URLs.
		headers: { "Content-Type": "application/json", "x-goog-api-key": options.apiKey },
		body: JSON.stringify({ content: { parts: [{ text: options.text }] } }),
		throw: false,
	})) as { embedding?: { values?: number[] } };
	const values = json.embedding?.values;
	if (!values || values.length === 0) throw new ApiError("200 Gemini returned no embedding", 200);
	return values;
}

// ── OpenAI: key check, speech-to-text, images ────────────────────────────

/** Lists OpenAI's models: free, and a refused key throws an ApiError with status 401. */
export async function openAIListModels(request: ApiRequest, apiKey: string): Promise<string[]> {
	const json = (await send(request, {
		url: "https://api.openai.com/v1/models",
		method: "GET",
		headers: jsonHeaders(apiKey),
		throw: false,
	})) as { data?: Array<{ id?: string }> };
	return (json.data ?? []).flatMap((m) => (m.id ? [m.id] : []));
}

export interface OpenAITranscript {
	text?: string;
	language?: string;
	duration?: number;
	segments?: Array<{ start?: number; end?: number; text?: string }>;
}

/** Whisper transcription with segments (`verbose_json`). */
export async function openAITranscribe(
	request: ApiRequest,
	options: { apiKey: string; blob: Blob; filename: string; language?: string },
): Promise<OpenAITranscript> {
	const { body, contentType } = await encodeMultipartFormData(
		{
			model: "whisper-1",
			response_format: "verbose_json",
			...(options.language ? { language: options.language } : {}),
		},
		{ fieldName: "file", filename: options.filename, mimeType: options.blob.type || "application/octet-stream", blob: options.blob },
	);
	return (await send(request, {
		url: "https://api.openai.com/v1/audio/transcriptions",
		method: "POST",
		headers: { Authorization: `Bearer ${options.apiKey}` },
		body,
		contentType,
		throw: false,
	})) as OpenAITranscript;
}

/** Image generation: the URLs (or base64 data URLs) of the images. */
export async function openAIGenerateImages(
	request: ApiRequest,
	options: {
		apiKey: string;
		model: string;
		prompt: string;
		size: string;
		quality: string;
		n: number;
		responseFormat?: string;
	},
): Promise<string[]> {
	const json = (await send(request, {
		url: "https://api.openai.com/v1/images/generations",
		method: "POST",
		headers: jsonHeaders(options.apiKey),
		body: JSON.stringify({
			model: options.model,
			prompt: options.prompt,
			size: options.size,
			quality: options.quality,
			n: options.n,
			response_format: options.responseFormat ?? "url",
		}),
		throw: false,
	})) as { data?: Array<{ url?: string; b64_json?: string }> };
	return (json.data ?? []).flatMap((image) =>
		image.b64_json ? [`data:image/png;base64,${image.b64_json}`] : image.url ? [image.url] : [],
	);
}
