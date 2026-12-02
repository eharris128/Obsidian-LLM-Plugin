// The HTTP function the shared provider adapters (src/vendor/providers) call. Each adapter takes a
// `FetchLike`, so the plugin decides how requests leave Obsidian:
//
//   - desktop: the page's own `fetch`, which streams the reply as it arrives;
//   - mobile: Obsidian's `requestUrl`, which isn't blocked by CORS (the providers' servers refuse
//     browser requests from the app's origin) but can't stream, so the whole reply arrives at once.
//
// This module has no Obsidian imports (the caller passes `requestUrl` in), so it can be unit tested.
// The Obsidian-aware choice between the two lives in `providerTransport.ts`.

import type { FetchLike, RequestInitLike, ResponseLike } from "vendor/providers";

/** The part of Obsidian's `requestUrl` this module uses. */
export type RequestFn = (request: {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: string;
	throw: false;
}) => Promise<{ status: number; headers: Record<string, string>; text: string }>;

/** The part of `window.fetch` this module uses. */
export type WindowFetch = (
	url: string,
	init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<ResponseLike>;

function abortError(): Error {
	const error = new Error("The request was cancelled");
	error.name = "AbortError";
	return error;
}

/** Rejects when `signal` aborts. `requestUrl` can't be cancelled, so the request finishes in the background and is ignored. */
function untilAborted(signal: RequestInitLike["signal"]): { aborted: Promise<never>; stop: () => void } {
	if (!signal) return { aborted: new Promise<never>(() => {}), stop: () => {} };
	let onAbort: () => void = () => {};
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => reject(abortError());
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
	return { aborted, stop: () => signal.removeEventListener("abort", onAbort) };
}

/** A `FetchLike` on `requestUrl`: no CORS, no streaming (the whole body is read at once). */
export function requestUrlFetch(request: RequestFn): FetchLike {
	return async (url, init) => {
		const { aborted, stop } = untilAborted(init.signal);
		try {
			const response = await Promise.race([
				request({
					url,
					method: init.method,
					headers: init.headers,
					...(init.body === undefined ? {} : { body: init.body }),
					throw: false,
				}),
				aborted,
			]);
			const headers = new Map(Object.entries(response.headers).map(([k, v]) => [k.toLowerCase(), v]));
			const result: ResponseLike = {
				status: response.status,
				headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
				text: () => Promise.resolve(response.text),
				// no `body`: the adapters then read the whole text and parse it as a stream
			};
			return result;
		} finally {
			stop();
		}
	};
}

/** A `FetchLike` on the page's `fetch`, which streams. */
export function windowFetchLike(fetchFn: WindowFetch): FetchLike {
	return (url, init) =>
		fetchFn(url, {
			method: init.method,
			headers: init.headers,
			...(init.body === undefined ? {} : { body: init.body }),
			...(init.signal ? { signal: init.signal as AbortSignal } : {}),
		});
}

/** Which transport a provider call uses: the page's `fetch` (streams) or `requestUrl` (no CORS, whole reply at once). */
export function chooseTransport(options: { isDesktop: boolean; noCors?: boolean }): "window" | "requestUrl" {
	return options.isDesktop && !options.noCors ? "window" : "requestUrl";
}
