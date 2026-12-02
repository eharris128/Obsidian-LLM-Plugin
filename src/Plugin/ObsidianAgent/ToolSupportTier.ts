/**
 * ToolSupportTier — classifies LLM models by their native tool-calling reliability.
 *
 * Tier 1 — reliable native tool calling:
 *   All Anthropic, OpenAI, and Mistral (API) models; Ollama/lmStudio models on
 *   the known-good list below.
 *
 * Tier 2 — unreliable / unknown:
 *   Ollama or lmStudio models NOT on the known-good list.  These may support
 *   the tool-call wire format but produce inconsistent or over-eager results.
 *   The agent should never auto-approve write tools for these models.
 *
 * (Tier 3 — no tool support — is handled upstream by supportsAgentMode().)
 */

import type { PermissionMode } from "Types/types";
import { claude, gemini, mistral, openAI } from "utils/constants";

/** Provider constants (the same values ChatContainer uses; "openAI" is spelled with a capital A). */
const TIER1_PROVIDERS = new Set([claude, openAI, mistral, gemini]);

/**
 * Ollama / lmStudio model name substrings that are known to support
 * structured tool calling reliably.  Matching is case-insensitive against
 * the full model string (e.g. "qwen2.5:14b", "llama3.2:latest").
 */
const KNOWN_GOOD_LOCAL_MODELS: string[] = [
	"llama3.1",
	"llama3.2",
	"llama3.3",
	"qwen2.5",
	"qwen2.5-coder",
	"qwen3",
	"mistral",
	"mixtral",
	"hermes3",
	"command-r",
	"firefunction",
	"functionary",
	"nexusraven",
	"granite3",
];

export type ToolTier = "tier1" | "tier2";

/**
 * Return the tool-support tier for a given provider + model combination.
 *
 * @param modelType  The provider string (e.g. "claude", "ollama", "openai").
 * @param model      The raw model identifier (e.g. "qwen2.5:14b", "gpt-4o").
 */
export function getToolTier(modelType: string, model: string): ToolTier {
	// Cloud providers with reliable structured tool calling.
	if (TIER1_PROVIDERS.has(modelType)) return "tier1";

	// Local providers — check against known-good list.
	if (modelType === "ollama" || modelType === "lmStudio") {
		const lower = model.toLowerCase();
		if (KNOWN_GOOD_LOCAL_MODELS.some((name) => lower.includes(name))) {
			return "tier1";
		}
		return "tier2";
	}

	// Unknown provider — treat conservatively.
	return "tier2";
}

/**
 * Given the chat's permission mode, return the effective mode to use for a model at the given tier.
 *
 * Tier 2 models must never run vault writes without asking, so Accept edits and Bypass both become
 * Manual: the user always sees a confirmation dialog.
 */
export function effectivePermissionMode(mode: PermissionMode, tier: ToolTier): PermissionMode {
	if (tier === "tier2" && (mode === "accept-edits" || mode === "bypass")) return "manual";
	return mode;
}
