// The HTTP function adapters use is passed in by the caller (docs/decisions.md D8): the app
// passes its own HTTP layer, and the plugin can wrap Obsidian's requestUrl where fetch is blocked
// by CORS. These structural types match the standard fetch API.
import { ProviderError } from "./errors.js";
import type { AbortSignalLike } from "./types.js";

export interface RequestInitLike {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignalLike;
}

export interface ResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  /**
   * The streaming body: a ReadableStream (has `getReader`) or any async iterable of chunks.
   * When absent (for example Obsidian's requestUrl), the whole body is read with `text()`.
   */
  body?: unknown;
}

export type FetchLike = (url: string, init: RequestInitLike) => Promise<ResponseLike>;

interface ReaderLike {
  read(): Promise<{ done: boolean; value?: unknown }>;
  cancel?(reason?: unknown): Promise<void>;
  releaseLock?(): void;
}

interface DecoderLike {
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

function newDecoder(): DecoderLike {
  const Decoder = (globalThis as unknown as { TextDecoder?: new (label?: string) => DecoderLike })
    .TextDecoder;
  if (!Decoder) throw new Error("TextDecoder is not available in this runtime");
  return new Decoder("utf-8");
}

/**
 * The response body as text chunks, in order. Bytes are decoded as UTF-8 across chunk
 * boundaries, so a character split between two chunks comes out whole.
 */
export async function* bodyText(response: ResponseLike): AsyncGenerator<string> {
  const body = response.body as
    | { getReader?: () => ReaderLike; [Symbol.asyncIterator]?: () => AsyncIterator<unknown> }
    | undefined
    | null;
  if (!body) {
    yield await response.text();
    return;
  }
  const decoder = newDecoder();
  const decode = (chunk: unknown): string =>
    typeof chunk === "string" ? chunk : decoder.decode(chunk as Uint8Array, { stream: true });

  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decode(value);
        if (text) yield text;
      }
    } finally {
      reader.cancel?.().catch(() => {});
      reader.releaseLock?.();
    }
  } else if (typeof body[Symbol.asyncIterator] === "function") {
    for await (const chunk of body as AsyncIterable<unknown>) {
      const text = decode(chunk);
      if (text) yield text;
    }
  } else {
    yield await response.text();
    return;
  }
  const rest = decoder.decode();
  if (rest) yield rest;
}

/** Call fetch, turning a failure to connect into a `network` ProviderError. */
export async function send(
  fetch: FetchLike,
  provider: string,
  url: string,
  init: RequestInitLike,
): Promise<ResponseLike> {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (init.signal?.aborted) throw e;
    throw new ProviderError(
      "network",
      `Couldn't reach ${provider}: ${(e as Error)?.message ?? String(e)}`,
      {
        provider,
        cause: e,
      },
    );
  }
}

/** Join a base URL and a path without doubling or dropping the slash. */
export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, "");
}
