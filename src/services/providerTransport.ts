import { Platform, requestUrl } from "obsidian";
import type { FetchLike } from "vendor/providers";
import { requestUrlFetch, windowFetchLike } from "services/ProviderFetch";

/**
 * The `fetch` to give a shared provider adapter: the page's own on desktop (replies stream), and
 * Obsidian's `requestUrl` on mobile (no CORS, but the reply arrives all at once).
 */
export function createProviderFetch(): FetchLike {
	if (Platform.isDesktop) return windowFetchLike((url, init) => window.fetch(url, init));
	return requestUrlFetch((request) => requestUrl(request));
}
