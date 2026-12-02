/**
 * AgentLoop — the agent's tool-calling loop for Claude, OpenAI-compatible providers and Gemini.
 *
 * It owns the tool registry, which tools the model may see, and the permission gate. The turn-by-turn
 * loop itself is `runToolLoop` (services/ToolLoop.ts), which runs over a shared provider adapter:
 * text streams to the UI as it arrives, and when the model asks for a tool the loop pauses, shows the
 * permission card, runs the tool and sends the result back, seamlessly from the user's perspective.
 */

import { App } from "obsidian";
import { ChatParams, PermissionMode } from "Types/types";
import { toChatRequest } from "services/ChatProviders";
import { decide, vaultPathViolation, type Verdict } from "services/PermissionGate";
import { ObsidianToolRegistry } from "services/ObsidianToolRegistry";
import { runToolLoop, type ToolOutcome } from "services/ToolLoop";
import type { Provider } from "vendor/providers";
import { VaultIndexer } from "RAG/VaultIndexer";
import { ChatHistory } from "services/ChatHistory";
import { SearxngService } from "WebSearch/SearxngService";

/** Called by ChatContainer to render the approval card and await the user's choice. */
export type ShowPermissionUI = (
	toolName: string,
	toolDescription: string,
	input: Record<string, unknown>
) => Promise<boolean>;

export interface AgentCallbacks {
	/** Called once before the first API request — show thinking animation. */
	onStart: () => void;
	/** Called with each text chunk as it arrives from the model. */
	onChunk: (text: string) => void;
	/** Called between tool execution and the next API request — re-show thinking. */
	onThinking: () => void;
	/** Optional — called just before a tool executes so the UI can show which tool is running. */
	onToolStart?: (toolName: string, input: Record<string, unknown>) => void;
	/** Optional — called after each successful tool execution with the tool name, input, and result text. */
	onToolResult?: (toolName: string, input: Record<string, unknown>, result: string) => void;
	/** Optional — called with cumulative token counts after each model turn. */
	onUsage?: (inputTokens: number, outputTokens: number) => void;
}

export class AgentLoop {
	private registry: ObsidianToolRegistry;
	/**
	 * When set, only tools whose names appear in this list are exposed to the
	 * model. An empty array means "all tools allowed" (no restriction).
	 */
	private allowedTools: string[];
	/** Tools that are permanently disabled in Settings → Tools and never offered to the model. */
	private disabledTools: string[];
	/** Maximum tool-call/execute cycles per agent turn before the loop stops. */
	private maxToolCalls: number;

	constructor(
		private app: App,
		private permissionMode: PermissionMode,
		private showPermissionUI: ShowPermissionUI,
		vaultIndexer?: VaultIndexer | null,
		allowedTools?: string[],
		disabledTools?: string[],
		maxToolCalls?: number,
		/** Optional callback to configure the registry before the loop runs (e.g. register dynamic tools). */
		extraSetup?: (registry: ObsidianToolRegistry) => void,
		chatHistory?: ChatHistory,
		searxngService?: SearxngService | null,
	) {
		this.registry = new ObsidianToolRegistry(app, vaultIndexer ?? undefined, chatHistory, searxngService);
		extraSetup?.(this.registry);
		this.allowedTools = allowedTools ?? [];
		this.disabledTools = disabledTools ?? [];
		this.maxToolCalls = maxToolCalls ?? 10;
	}

	/** Return registry tools, filtered by allowedTools (skill restriction) and disabledTools (settings). */
	private getFilteredTools(): ReturnType<ObsidianToolRegistry["getTools"]> {
		const all = this.registry.getTools();
		return all.filter((t) => {
			if (this.disabledTools.includes(t.name)) return false;
			if (this.allowedTools.length > 0 && !this.allowedTools.includes(t.name)) return false;
			return true;
		});
	}

	// ---------------------------------------------------------------------------
	// Permission gate
	// ---------------------------------------------------------------------------

	/** What to do with a call: the hard limits first (no mode turns them off), then the chat's mode. */
	private verdictFor(toolName: string, input: Record<string, unknown>): Verdict {
		const configDir = this.app.vault.configDir;
		const violation = vaultPathViolation(input, configDir);
		if (violation) return { action: "block", reason: violation };
		return decide(this.permissionMode, {
			risk: this.registry.getRisk(toolName),
			outsideVault: this.registry.isOutsideVault(toolName, input),
		});
	}

	// ---------------------------------------------------------------------------
	// The loop
	// ---------------------------------------------------------------------------

	/**
	 * Runs the agent over a shared provider adapter (Claude, OpenAI-compatible or Gemini): streams the
	 * model's text to the UI, runs the tools it asks for (after the permission check) and sends the
	 * results back until it stops. `params` must already carry the system prompt the provider expects
	 * (see `requestParams`). `defaultMaxTokens` is used when `params.tokens` is unset (Claude requires one,
	 * and models that think by default need room for it).
	 */
	async run(
		params: ChatParams,
		provider: Provider,
		callbacks: AgentCallbacks,
		signal?: AbortSignal,
		defaultMaxTokens?: number,
	): Promise<string> {
		const request = toChatRequest(params);
		if (!request.maxTokens && defaultMaxTokens) request.maxTokens = defaultMaxTokens;

		return runToolLoop({
			provider,
			request,
			tools: this.getFilteredTools().map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })),
			maxToolCalls: this.maxToolCalls,
			callbacks,
			signal,
			execute: ({ name, input }) => this.executeCall(name, input, callbacks),
		});
	}

	/** Hard limits and the permission mode, then the tool; says what to tell the model. */
	private async executeCall(name: string, input: Record<string, unknown>, callbacks: AgentCallbacks): Promise<ToolOutcome> {
		if (!this.registry.isToolAvailable(name)) {
			// Platform-unavailable tool (e.g. Node-backed on mobile): skip the permission card and
			// surface the registry's error to the model.
			const result = await this.registry.executeTool(name, input);
			return { text: `Error: ${result.error}`, isError: true };
		}
		const verdict = this.verdictFor(name, input);
		if (verdict.action === "block") return { text: `Blocked: ${verdict.reason}`, isError: true };
		if (verdict.action === "refuse") return { text: verdict.reason, isError: false };
		if (verdict.action === "ask" && !(await this.showPermissionUI(name, this.registry.getDescription(name), input))) {
			// A refusal is the user's choice, not a failure: it goes back as a plain result so the model doesn't retry it as an error.
			return { text: "Action denied by user.", isError: false };
		}
		const result = await this.registry.executeTool(name, input);
		if (!result.success) return { text: `Error: ${result.error}`, isError: true };
		const text = result.result ?? "Done.";
		callbacks.onToolResult?.(name, input, text);
		return { text, isError: false };
	}
}
