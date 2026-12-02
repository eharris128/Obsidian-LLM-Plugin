import { Platform, requestUrl } from "obsidian";
import type { FetchLike } from "vendor/providers";
import { chooseTransport, requestUrlFetch, windowFetchLike } from "services/ProviderFetch";

/**
 * The `fetch` to give a shared provider adapter: the page's own on desktop (replies stream), and
 * Obsidian's `requestUrl` on mobile (no CORS, but the reply arrives all at once).
 *
 * `noCors` forces `requestUrl` on desktop too, for a local server that doesn't answer the browser's
 * CORS preflight (GPT4All's, which the plugin has always reached through `requestUrl`).
 */
export function createProviderFetch(options: { noCors?: boolean } = {}): FetchLike {
	if (chooseTransport({ isDesktop: Platform.isDesktop, noCors: options.noCors }) === "window") {
		return windowFetchLike((url, init) => window.fetch(url, init));
	}
	return requestUrlFetch((request) => requestUrl(request));
}
