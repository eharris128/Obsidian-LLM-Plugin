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
}) => Promise<{ status: number; text: string; headers?: Record<string, string> }>;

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

/**
 * Only the provider's own JSON error message is shown. A reply that isn't JSON (a proxy's or a Wi-Fi
 * login page's HTML) is not copied into the notice.
 */
function errorMessage(status: number, text: string): string {
	const json = parse(text) as { error?: { message?: string } | string; message?: string } | undefined;
	const detail = typeof json?.error === "string" ? json.error : (json?.error?.message ?? json?.message);
	return `${status} ${detail || "request failed"}`.trim();
}

/** Whether a failed call says the model isn't there (a 404, or the provider's "model … not found"). */
export function isModelNotFound(error: unknown): boolean {
	if (error instanceof ApiError && error.status === 404) return true;
	const message = error instanceof Error ? error.message.toLowerCase() : "";
	return message.includes("model") && message.includes("not found");
}

// ── Retries and timeouts ──────────────────────────────────────────────────

/** Statuses worth trying again: rate limit, a server error, overload (529). */
const RETRYABLE_STATUS = (status: number) => status === 408 || status === 409 || status === 429 || status >= 500;

export interface RetryOptions {
	/** How many times to try again after the first attempt. Default 2. */
	retries?: number;
	/** Give up on one attempt after this long (a timeout isn't retried). Default 2 minutes. */
	timeoutMs?: number;
	/** Waits between attempts; replaced in tests. */
	sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** How long to wait before retry number `attempt` (0 for the first): Retry-After if given, else 0.5s, 1s, 2s…, at most 10s. */
export function retryDelayMs(attempt: number, retryAfterHeader?: string): number {
	const seconds = Number(retryAfterHeader);
	if (retryAfterHeader && Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 10_000);
	return Math.min(500 * 2 ** attempt, 10_000);
}

/**
 * `request` with what the provider SDKs used to do for these calls: two retries (with backoff) on a rate
 * limit, a server error or a dropped connection, and a timeout so a server that never answers doesn't hang
 * indexing or voice input for good. A reply the server gave (even an error) is returned as is, once the
 * retries are used up, for `send` to turn into an ApiError.
 */
export function withRetries(request: ApiRequest, options: RetryOptions = {}): ApiRequest {
	const retries = options.retries ?? 2;
	const timeoutMs = options.timeoutMs ?? 120_000;
	const sleep = options.sleep ?? wait;
	return async (args) => {
		for (let attempt = 0; ; attempt++) {
			let timer: number | undefined;
			const timedOut = new Promise<never>((_, reject) => {
				timer = window.setTimeout(
					() => reject(new ApiError(`0 the server didn't answer within ${Math.round(timeoutMs / 1000)} seconds`, 0)),
					timeoutMs,
				);
			});
			try {
				const response = await Promise.race([request(args), timedOut]);
				if (!RETRYABLE_STATUS(response.status) || attempt >= retries) return response;
				await sleep(retryDelayMs(attempt, response.headers?.["retry-after"] ?? response.headers?.["Retry-After"]));
			} catch (e) {
				// A timeout, or a connection that failed outright (requestUrl throws for those).
				if ((e instanceof ApiError && e.status === 0) || attempt >= retries) throw e;
				await sleep(retryDelayMs(attempt));
			} finally {
				if (timer !== undefined) window.clearTimeout(timer);
			}
		}
	};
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
			n: options.n,
			...imageOptions(options.model, options.quality, options.responseFormat),
		}),
		throw: false,
	})) as { data?: Array<{ url?: string; b64_json?: string }> };
	return (json.data ?? []).flatMap((image) =>
		image.b64_json ? [`data:image/png;base64,${image.b64_json}`] : image.url ? [image.url] : [],
	);
}

/**
 * The image options a model accepts. gpt-image models always return base64 and refuse `response_format`;
 * they take low/medium/high/auto. dall-e-3 takes standard/hd and dall-e-2 no quality at all.
 */
export function imageOptions(model: string, quality: string, responseFormat?: string): Record<string, string> {
	if (model.startsWith("gpt-image")) return { quality: ["low", "medium", "high", "auto"].includes(quality) ? quality : "auto" };
	const base = { response_format: responseFormat ?? "url" };
	if (model === "dall-e-3") return { ...base, quality: quality === "high" ? "hd" : "standard" };
	return base;
}
