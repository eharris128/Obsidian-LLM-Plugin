import Anthropic from "@anthropic-ai/sdk";

/**
 * Every Anthropic API client in the plugin comes from here.
 *
 * SDK 1.x sends the key as `Authorization: Bearer` by default. These clients run in Obsidian's
 * renderer (`dangerouslyAllowBrowser`), where the auth header decides what the browser's CORS
 * preflight has to allow, so we keep sending the long-standing `X-Api-Key` header instead.
 * `Authorization: null` stops the SDK from also sending the key as a bearer token.
 */
export function createAnthropicClient(apiKey: string): Anthropic {
	return new Anthropic({
		apiKey,
		dangerouslyAllowBrowser: true,
		defaultHeaders: { "X-Api-Key": apiKey, Authorization: null },
	});
}
