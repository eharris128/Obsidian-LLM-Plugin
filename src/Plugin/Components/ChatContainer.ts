import LLMPlugin from "main";
import { logger } from "../../utils/logger";
import {
	ButtonComponent,
	Component,
	DropdownComponent,
	MarkdownRenderer,
	MarkdownView,
	Menu,
	Notice,
	Platform,
	setIcon,
	TextAreaComponent,
	TFile,
} from "obsidian";
import { ChatCompletionChunk } from "openai/resources";
import { Stream } from "openai/streaming";
import { errorMessages } from "Plugin/Errors/errors";
import {
	ChatHistoryItem,
	ChatParams,
	HistoryItem,
	ImageHistoryItem,
	ImageParams,
	Message,
	ToolCallRecord,
	VaultContext,
	ViewType,
} from "Types/types";
import { classNames } from "utils/classNames";
import {
	assistant,
	chat,
	claude,
	claudeCode,
	claudeCodeEndpoint,
	gemini,
	gemini2FlashStableModel,
	gemini2FlashLiteModel,
	gemini25ProModel,
	gemini25FlashModel,
	gemini25FlashLiteModel,
	gemini3ProPreviewModel,
	geminiFlashLatestModel,
	geminiFlashLiteLatestModel,
	GPT4All,
	images,
	messages,
	ollama,
	lmStudio,
	mistral,
	openAI,
} from "utils/constants";

import assistantLogo from "Plugin/Components/AssistantLogo";
import { ConversationRegistry } from "./ConversationRegistry";
import {
	claudeCodeMessage,
	getGpt4AllPath,
	getSettingType,
	getViewInfo,
	messageGPT4AllServer,
	ollamaMessage,
	mistralMessage,
	claudeMessage,
	geminiMessage,
	openAIMessage,
	setHistoryIndex,
	setHistoryFilePath,
} from "utils/utils";
import { getErrorMessage, getErrorName } from "utils/errorUtils";
import {
	AdapterWithBasePath,
	AppWithSetting,
	MenuItemWithSubmenu,
} from "Types/obsidian-internals";
import { AgentLoop, AgentCallbacks } from "services/AgentLoop";
import { getToolTier, effectivePermissionMode } from "Plugin/ObsidianAgent/ToolSupportTier";
import OpenAI from "openai";
import { createAnthropicClient } from "services/AnthropicClientFactory";
import { getClaudeCodeStatus, isClaudeCodeKnownInstalled } from "services/ClaudeAgentSDKInstaller";
import { GoogleGenAI } from "@google/genai";
import { models, modelNames, claudeCodeModelArg } from "utils/models";
import { Header } from "./Header";
import { MessageStore } from "./MessageStore";
import { FileSelector } from "./FileSelector";
import defaultLogo from "assets/LLMgal.svg";
import zenKidLogo from "assets/zen-kid.svg";
import ninjaCatLogo from "assets/ninja-cat.svg";
import llmGuyLogo from "assets/llm-guy.svg";
import llmGalLogo from "assets/llm-gal.svg";
import { ContextBuilder } from "services/ContextBuilder";
import { ParsedSkill } from "Skills/SkillRegistry";
import { MemoryContext } from "Memory/MemoryService";
import { renderChatDetailsInto } from "Plugin/ChatDetailsView/ChatDetailsRenderer";

const avatarSvgs: Record<string, string> = {
	"llm-gal": llmGalLogo,
	"llm-guy": llmGuyLogo,
	"zen-kid": zenKidLogo,
	"ninja-cat": ninjaCatLogo,
};

export class ChatContainer extends Component {
	historyMessages!: HTMLElement;
	prompt = "";
	messages!: Message[];
	replaceChatHistory = false;
	loadingDivContainer!: HTMLElement;
	streamingDiv!: HTMLElement;
	viewType: ViewType;
	previewText = "";
	messageStore: MessageStore;
	private registry: ConversationRegistry;
	// Stable bound reference so we can cleanly unsubscribe when switching stores.
	private boundUpdateMessages: (messages: Message[]) => void;
	contextBuilder: ContextBuilder;
	currentVaultContext: VaultContext | null = null; // Store context for current generation
	pendingContextString: string | null = null; // Context string to inject into API call (not shown in UI)
	claudeCodeSessionId: string | null = null;
	useActiveFileContext: boolean = false;
	/** When true (and RAG is enabled), embed the query and prepend top-k vault chunks before sending. */
	useVaultSearch: boolean = false;
	/** File paths retrieved by vault search for the current generation — cleared after appending sources panel. */
	private pendingRagSources: string[] = [];
	/** Web results retrieved by web_search tool calls this turn — cleared after appending web sources panel. */
	private pendingWebSources: { title: string; url: string }[] = [];
	/** Tool calls accumulated during the current agent turn — committed to allToolCallsByTurn at turn end. */
	private pendingToolCalls: ToolCallRecord[] = [];
	/**
	 * Tool calls indexed by assistant-message turn (0-based).
	 * Entry i holds all tool calls made before the i-th assistant response.
	 * Cleared on newChat(). Populated by runAgentMode (live) or setToolCallsByTurn (from file load).
	 */
	allToolCallsByTurn: Map<number, ToolCallRecord[]> = new Map();
	/**
	 * Skill id active per assistant-message turn (0-based).
	 * Entry i holds the skill id used when the i-th assistant response was generated.
	 * Cleared on newChat(). Populated by handleGenerateClick / runAgentMode.
	 */
	allSkillsByTurn: Map<number, string> = new Map();
	/**
	 * Model or assistant display name per assistant-message turn (0-based).
	 * Stored as the assistant name when an assistant is active, otherwise the model display name.
	 * Written to the chat file as a `> [!note]-` callout and shown as a small badge in the UI.
	 * Cleared on newChat(). Populated by handleGenerateClick / runAgentMode.
	 */
	allModelsByTurn: Map<number, string> = new Map();

	/** Restore tool-call data when loading a conversation from a file. */
	setToolCallsByTurn(map: Map<number, ToolCallRecord[]>): void {
		this.allToolCallsByTurn = map;
	}

	/** Restore skill-usage data when loading a conversation from a file. */
	setSkillsByTurn(map: Map<number, string>): void {
		this.allSkillsByTurn = map;
	}

	/** Restore model/assistant attribution data when loading a conversation from a file. */
	setModelsByTurn(map: Map<number, string>): void {
		this.allModelsByTurn = map;
	}
	/** Resolves when the most recent generateIMLikeMessages render is complete. */
	private renderingPromise: Promise<void> = Promise.resolve();
	/** Incremented each time a new render starts; stale renders compare against this and abort. */
	private renderGeneration = 0;
	/** Tracks the file path for the currently active chat file (file-based history only). Cleared on new chat. */
	currentHistoryFilePath: string | null = null;
	/** Optional callback set by the FAB header to sync the title display. */
	headerTitleCallback: ((title: string) => void) | null = null;
	chipContainer: HTMLElement | null = null;
	addFilesButton: ButtonComponent | null = null;
	scanButton: ButtonComponent | null = null;
	activeFileForChip: { name: string; path: string } | null = null;
	/** Mic button for voice input — null when Whisper is disabled. */
	private micButton: ButtonComponent | null = null;
	/** Current recording state for the mic button. */
	private micState: "idle" | "recording" | "transcribing" = "idle";
	/** Active MediaRecorder instance during a voice recording. */
	private mediaRecorder: MediaRecorder | null = null;
	/** Accumulated audio chunks while recording. */
	private audioChunks: Blob[] = [];
	/**
	 * Closure wired up by generateChatContainer so voice auto-send can trigger
	 * the send action without needing direct access to header/sendButton.
	 */
	private _triggerSend: (() => void) | null = null;
	/** Stored so StatusBarButton (and FAB) can re-sync the displayed model after settings change. */
	private modelDropdown: DropdownComponent | null = null;
	/** The <optgroup> for assistants inside the model dropdown — refreshed on hot-reload. */
	private assistantsOptGroup: HTMLOptGroupElement | null = null;
	/**
	 * Skill id that is active for the current generation — set by /slash invocation
	 * or by globally-enabled skills. Cleared after each generation.
	 */
	private activeSkillId: string | null = null;
	/**
	 * The floating slash-command menu element mounted on activeDocument.body.
	 * Stored here so each ChatContainer instance manages only its own menu —
	 * prevents other views' generateChatContainer calls from removing it.
	 */
	private slashMenuEl: HTMLElement | null = null;
	/**
	 * Local filesystem paths (files or folders) attached via the /attach slash
	 * command. Injected as context at send time. Cleared on newChat().
	 */
	localContextPaths: { label: string; absPath: string; isDir: boolean }[] = [];

	/**
	 * When true, memories are recalled before each send and (if extraction
	 * trigger is "end-of-chat") extracted when a new chat starts.
	 */
	useMemory: boolean = false;
	/** Whether memories were injected for the current generation (drives UI indicator). */
	private memoriesInjectedThisTurn: boolean = false;
	/** Individual memories recalled during the last generation — shown as clickable rows in Chat Details panel. */
	lastRecalledMemories: { content: string; filePath: string }[] = [];
	/** Inline sidebar element within the widget for the Chat Details panel. Set by Widget.ts. */
	detailsSidebarEl: HTMLElement | null = null;
	/** Stored reference so we can update the memory button's active state. */
	/** Display name of the assistant active for the current generation — cleared after the indicator is shown. */
	private activeAssistantNameThisTurn: string | null = null;
	/**
	 * When true this ChatContainer runs in Obsidian Agent mode:
	 * - Agent system prompt is prepended automatically.
	 * - invoke_assistant tool is registered on the AgentLoop.
	 * - Routing indicator is shown when an assistant is invoked.
	 * - History files are tagged with agent: true in frontmatter.
	 * Set by FAB, StatusBarButton, or ChatModal2 when obsidianAgentSettings.enabled.
	 */
	isObsidianAgent: boolean = false;
	/** Assistant name invoked via invoke_assistant during the current turn — drives routing indicator. */
	private agentRoutedAssistantThisTurn: string | null = null;
	/** Token usage reported by the provider for the last generation — null when unavailable. */
	private lastTokenUsage: { inputTokens: number; outputTokens: number } | null = null;
	/** AbortController for the current generation — non-null while a response is in-flight. */
	private _abortController: AbortController | null = null;

	constructor(
		private plugin: LLMPlugin,
		viewType: ViewType,
		registry: ConversationRegistry
	) {
		super();
		this.load();
		this.viewType = viewType;
		this.registry = registry;
		// Each view starts with its own fresh ephemeral store.
		// It gets promoted into the registry (under a UUID) the first time the
		// conversation is saved, and swapped for a registry store when the user
		// loads an existing conversation from history.
		this.messageStore = new MessageStore();
		this.boundUpdateMessages = this.updateMessages.bind(this);
		this.messageStore.subscribe(this.boundUpdateMessages);
		this.contextBuilder = new ContextBuilder(this.plugin.app);
		// Memory recall is always active when the feature is enabled — no toggle required.
		this.useMemory = !!this.plugin.settings.memorySettings?.enabled;
	}

	/**
	 * Swap the active MessageStore for a different one, re-wiring the subscriber.
	 * Safe to call even if the new store is the same instance (no-op).
	 */
	private switchToStore(store: MessageStore): void {
		if (store === this.messageStore) return;
		this.messageStore.unsubscribe(this.boundUpdateMessages);
		this.messageStore = store;
		this.messageStore.subscribe(this.boundUpdateMessages);
	}

	/**
	 * Unsubscribe from the current store. Called when the view is closed so
	 * the store doesn't hold a stale reference to a torn-down DOM tree.
	 */
	destroy(): void {
		this.messageStore.unsubscribe(this.boundUpdateMessages);
		this.slashMenuEl?.remove();
		this.slashMenuEl = null;
		this.detailsSidebarEl = null;
		// Stop any in-flight recording so the microphone is released
		if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
			this.mediaRecorder.stop();
		}
		this.mediaRecorder = null;
		// Cancel any in-flight generation
		this._abortController?.abort();
		this._abortController = null;
		this.unload();
	}

	/**
	 * Switch the send button to "stop" mode while a generation is in flight.
	 * Creates a fresh AbortController and updates the button appearance.
	 */
	private enterStopMode(sendButton: ButtonComponent): void {
		this._abortController = new AbortController();
		sendButton.setIcon("square");
		sendButton.setTooltip("Stop generation");
		sendButton.buttonEl.addClass("llm-stop-mode");
		sendButton.setDisabled(false);
		// Always show the stop button regardless of input contents
		sendButton.buttonEl.removeClass("llm-hidden");
		if (this.micButton) {
			this.micButton.buttonEl.addClass("llm-hidden");
		}
	}

	/**
	 * Restore the send button to its normal "send" state after generation ends.
	 */
	private exitStopMode(sendButton: ButtonComponent): void {
		this._abortController = null;
		sendButton.setIcon("up-arrow-with-tail");
		sendButton.setTooltip("Send prompt");
		sendButton.buttonEl.removeClass("llm-stop-mode");
		const isEmpty = this.prompt.trim().length === 0;
		sendButton.setDisabled(isEmpty);
		sendButton.buttonEl.toggleClass("llm-send-button-disabled", isEmpty);
		if (this.micButton && this.micState === "idle") {
			this.micButton.buttonEl.toggleClass("llm-hidden", !isEmpty);
			sendButton.buttonEl.toggleClass("llm-hidden", isEmpty);
		}
	}

	private updateMessages(messages: Message[]) {
		// Each view has its own store, so the messages passed here are always
		// the right ones for this view — no cross-view filtering needed.
		this.resetChat();
		// Stamp a new generation so any in-flight render from a previous call
		// can detect it has been superseded and abort. Without this, stale async
		// renders continue appending DOM nodes after resetChat() has cleared the
		// container, causing duplicated or out-of-order messages.
		const gen = ++this.renderGeneration;
		// Store the promise so handleGenerateClick can await it before appending
		// the streaming/thinking div. Without this, setDiv() races with the async
		// message render and the thinking animation lands above the user message.
		this.renderingPromise = this.generateIMLikeMessages(messages, gen);
	}

	getMessages() {
		return this.messageStore.getMessages();
	}

	/**
	 * Compute the effective max_tokens to send to the provider.
	 *
	 * - Local models (Ollama, GPT4All): use remaining context window space,
	 *   floored at 1024. User override is respected only when it's lower.
	 * - Cloud models: default to 0 (omit from payload, let model decide).
	 *   User override is capped by model.maxOutputTokens when set.
	 */
	private resolveEffectiveMaxTokens(contextTokenBudget: number): number {
		const settingType = getSettingType(this.viewType);
		const userMax = this.plugin.settings[settingType].chatSettings.maxTokens;
		const selectedModelKey = this.plugin.settings[settingType].modelName;
		const selectedModel = models[selectedModelKey];
		const modelType = this.plugin.settings[settingType].modelType;
		const isLocal = modelType === ollama || modelType === GPT4All;

		if (isLocal) {
			const contextWindow = selectedModel?.contextWindow ?? 8_192;
			const remaining = contextWindow - contextTokenBudget;
			const dynamicMax = Math.max(remaining, 1024);
			return userMax > 0 ? Math.min(userMax, dynamicMax) : dynamicMax;
		}

		// Cloud models: no cap by default; respect user override clamped to model ceiling
		const modelCeiling = selectedModel?.maxOutputTokens;
		if (userMax > 0) {
			return modelCeiling ? Math.min(userMax, modelCeiling) : userMax;
		}
		// 0 means "let the model decide" — caller must omit the field
		return 0;
	}

	getParams(endpoint: string, model: string, modelType: string) {
		const settingType = getSettingType(this.viewType);
		const rawMessages = this.getMessages();

		// Strip any tool-call structured messages (role: "tool", tool_calls
		// arrays, Anthropic content-block arrays) before sending to models that
		// don't support the agent/tool-call message format.  Models that do
		// support agent mode receive messages as-is because their own AgentLoop
		// manages the tool-call turns locally anyway.
		const storedMessages = this.supportsAgentMode(modelType)
			? rawMessages
			: this.sanitizeMessagesForNonAgentModel(rawMessages);

		// For OpenAI-compatible providers, inject context as a system message so it
		// stays separate from the user's message. Claude and Gemini handle system
		// context via their own dedicated parameters (set on the params object below).
		const isOpenAICompatible =
			modelType === ollama ||
			modelType === lmStudio ||
			modelType === mistral ||
			modelType === GPT4All ||
			endpoint === chat;

		const messagesForParams =
			this.pendingContextString && isOpenAICompatible
				? [{ role: "system" as const, content: this.pendingContextString }, ...storedMessages]
				: storedMessages;

		if (modelType === gemini) {
			const params: ChatParams = {
				// QUESTION -> Do we really want to send prompt when we are sending messages?
				prompt: this.prompt,
				// QUESTION -> how many messages do we really want to send?
				messages: messagesForParams,
				model,
				temperature:
					this.plugin.settings[settingType].chatSettings.temperature,
				tokens: this.plugin.settings[settingType].chatSettings
					.maxTokens,
				...(this.pendingContextString ? { systemContext: this.pendingContextString } : {}),
				...this.plugin.settings[settingType].chatSettings.gemini,
			};
			return params;
		}
		if (endpoint === images) {
			const params: ImageParams = {
				prompt: this.prompt,
				messages: messagesForParams,
				model,
				...this.plugin.settings[settingType].imageSettings,
			};
			return params;
		}

		if (endpoint === chat) {
			if (modelType === ollama || modelType === lmStudio || modelType === mistral || modelType === GPT4All) {
				const params: ChatParams = {
					prompt: this.prompt,
					messages: messagesForParams,
					model,
					temperature:
						this.plugin.settings[settingType].chatSettings
							.temperature,
					tokens: this.plugin.settings[settingType].chatSettings
						.maxTokens,
					...this.plugin.settings[settingType].chatSettings.GPT4All,
				};

				return params;
			}

			const params: ChatParams = {
				prompt: this.prompt,
				messages: messagesForParams,
				model,
				temperature:
					this.plugin.settings[settingType].chatSettings.temperature,
				tokens: this.plugin.settings[settingType].chatSettings
					.maxTokens,
				...this.plugin.settings[settingType].chatSettings.openAI,
			};
			return params;
		}
		// Handle claude
		if (endpoint === messages) {
			const params: ChatParams = {
				prompt: this.prompt,
				messages: messagesForParams,
				model,
				temperature:
					this.plugin.settings[settingType].chatSettings.temperature,
				tokens: this.plugin.settings[settingType].chatSettings
					.maxTokens,
				...(this.pendingContextString ? { systemContext: this.pendingContextString } : {}),
			};
			return params;
		}
	}

	async regenerateOutput() {
		const currentIndex = this.plugin.settings.currentIndex;
		if (currentIndex >= 0 && this.plugin.settings.promptHistory[currentIndex]) {
			const messages =
				this.plugin.settings.promptHistory[currentIndex].messages;
			this.messageStore.setMessages(messages);
		}
		this.removeLastMessageAndHistoryMessage();
		await this.handleGenerate();
	}

	async handleGenerate(): Promise<boolean> {
		this.previewText = "";
		const {
			model,
			endpointURL,
			modelEndpoint,
			modelType,
			modelName,
		} = getViewInfo(this.plugin, this.viewType);
		const shouldHaveAPIKey = modelType !== GPT4All && modelType !== ollama && modelType !== lmStudio && modelType !== mistral && modelEndpoint !== claudeCodeEndpoint;
		if (shouldHaveAPIKey) {
			let API_KEY: string | undefined;
			if (modelType === openAI) API_KEY = this.plugin.settings.openAIAPIKey;
			else if (modelType === claude) API_KEY = this.plugin.settings.claudeAPIKey;
			else if (modelType === gemini) API_KEY = this.plugin.settings.geminiAPIKey;
			if (!API_KEY) {
				const providerLabel = modelType === openAI ? "OpenAI" : modelType === claude ? "Claude" : modelType === gemini ? "Gemini" : "provider";
				throw new Error(`No ${providerLabel} API key configured. Add one in Settings.`);
			}
		}
		if (modelEndpoint === claudeCodeEndpoint && !this.plugin.settings.claudeCodeOAuthToken?.trim()) {
			// A Claude Code that is installed and signed in on this computer needs no token from the plugin.
			const status = Platform.isDesktop
				? await getClaudeCodeStatus(this.claudeCodePluginDir(), this.plugin.settings.claudeCodePath ?? "")
				: null;
			if (status?.kind !== "installed") {
				throw new Error(
					"No Claude Code OAuth token. Install Claude Code and sign in, or add a token in Settings → Anthropic → Claude Code."
				);
			}
		}
		const params = this.getParams(modelEndpoint, model, modelType);
		if (params && "tokens" in params) {
			params.tokens = this.resolveEffectiveMaxTokens(0) || undefined;
		}
		// Start Claude Code handling
		if (modelEndpoint === claudeCodeEndpoint) {
			this.setDiv(true);
			this.showThinkingAnimation();

			if (!Platform.isDesktop) throw new Error("Claude Code is only available on desktop.");
			const vaultPath = (this.plugin.app.vault.adapter as unknown as AdapterWithBasePath).basePath ?? "";
			const pluginDir = Platform.isDesktop
				// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require inside the Platform.isDesktop ternary
				? (require("path") as typeof import("path")).join(vaultPath, this.plugin.manifest.dir ?? "")
				: "";
			const requestedClaudeModel = claudeCodeModelArg(model);
			const stream = await claudeCodeMessage(
				this.prompt,
				this.plugin.settings.claudeCodeOAuthToken,
				this.plugin.settings.linearWorkspaces,
				vaultPath,
				pluginDir,
				this.plugin.settings.claudeCodePath ?? "",
				requestedClaudeModel,
				this.claudeCodeSessionId ?? undefined,
				this.claudeCodeCanUseTool.bind(this)
			);

			// Structural view of the agent-SDK stream union — the shapes this
			// loop reads are stable across SDK versions while the SDK's own
			// types are not; normalize locally instead of importing them.
			type ClaudeCodeStreamMessage = {
				type?: string;
				subtype?: string;
				session_id?: string;
				/** Set on the "init" system message: the model Claude Code is actually running. */
				model?: string;
				tool_name?: string;
				usage?: { input_tokens?: number; output_tokens?: number };
				message?: { content?: Array<{ type?: string; text?: string; name?: string }> };
			};
			let firstText = true;
			for await (const message of stream) {
				if (this._abortController?.signal.aborted) break;
				const msg = message as ClaudeCodeStreamMessage;
				// Capture session ID from first message
				if (!this.claudeCodeSessionId && msg.session_id) {
					this.claudeCodeSessionId = msg.session_id ?? null;
				}
				// Switching the model partway through a chat resumes the same Claude Code session with a
				// new --model. If Claude Code reports a different model than the one chosen, say so.
				if (requestedClaudeModel && msg.type === "system" && msg.subtype === "init" && msg.model
					&& !msg.model.startsWith(requestedClaudeModel)) {
					new Notice(`Claude Code is running ${msg.model}, not the ${requestedClaudeModel} you chose.`, 8000);
				}
				if (msg.type === "assistant") {
					for (const block of msg.message?.content ?? []) {
						if (block.type === "text" && block.text) {
							if (firstText) {
								this.streamingDiv.empty();
								firstText = false;
							}
							this.previewText += block.text;
							this.streamingDiv.textContent = this.previewText;
							this.historyMessages.scroll(0, 9999);
						} else if (block.type === "tool_use") {
							// Show which tool Claude Code is running
							const toolLabel = (block.name ?? "").replace(/_/g, " ");
							this.showThinkingAnimation(`Running: ${toolLabel}`);
							firstText = true; // next text chunk clears the animation
						}
					}
				} else if (msg.type === "tool_use_summary") {
					// After tool batch completes, resume "Thinking…"
					this.showThinkingAnimation();
					firstText = true;
				} else if (msg.type === "system" && msg.subtype === "permission_denied") {
					// Auto-denied tool (e.g. classifier block, dontAsk mode) — surface inline
					const toolLabel = (msg.tool_name ?? "").replace(/_/g, " ");
					const notice = this.historyMessages.createDiv({ cls: "llm-permission-denied-notice" });
					notice.createSpan({ cls: "llm-permission-denied-icon" });
					setIcon(notice.querySelector(".llm-permission-denied-icon") as HTMLElement, "shield-x");
					notice.createSpan({ text: `Action blocked: ${toolLabel}`, cls: "llm-permission-denied-text" });
					this.historyMessages.scroll(0, 9999);
					firstText = true;
				} else if (msg.type === "result" && msg.usage) {
					// Final result message — capture token usage
					this.lastTokenUsage = {
						inputTokens: msg.usage.input_tokens ?? 0,
						outputTokens: msg.usage.output_tokens ?? 0,
					};
				}
			}

			this.streamingDiv.empty();
			await this.renderMarkdown(this.previewText, this.streamingDiv);
			// Append token usage before addMessage triggers a DOM re-render
			if (this.lastTokenUsage) {
				this.appendTokenUsage(
					this.loadingDivContainer,
					this.lastTokenUsage.inputTokens,
					this.lastTokenUsage.outputTokens
				);
				this.lastTokenUsage = null;
			}
			this.messageStore.addMessage({
				role: assistant,
				content: this.previewText,
			});
			const message_context = {
				prompt: this.prompt,
				messages: this.getMessages(),
				model,
				temperature: 0,
				tokens: 0,
				modelName,
			} as ChatHistoryItem;
			this.historyPush(message_context, this.currentVaultContext);
			return true;
		}
		// End Claude Code handling

		// Check if the model is any Gemini model
		const isGeminiModel = [
			gemini2FlashStableModel,
			gemini2FlashLiteModel,
			gemini25ProModel,
			gemini25FlashModel,
			gemini25FlashLiteModel,
			gemini3ProPreviewModel,
			geminiFlashLatestModel,
			geminiFlashLiteLatestModel
		].includes(model);

		if (isGeminiModel) {
			this.setDiv(true);
			this.showThinkingAnimation();
			
			const stream = await geminiMessage(
				params as ChatParams,
				this.plugin.settings.geminiAPIKey
			);

			try {
				let firstChunk = true;
				let geminiUsageMeta: { promptTokenCount?: number; candidatesTokenCount?: number } | null = null;
				for await (const chunk of stream) {
					if (this._abortController?.signal.aborted) break;
					const chunkText = chunk.text || "";
					if (firstChunk && chunkText) {
						this.streamingDiv.empty();
						firstChunk = false;
					}
					this.previewText += chunkText;
					if (!firstChunk) {
						this.streamingDiv.textContent = this.previewText;
						this.historyMessages.scroll(0, 9999);
					}
					if ((chunk as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } }).usageMetadata) geminiUsageMeta = (chunk as { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } }).usageMetadata ?? null;
				}
				if (geminiUsageMeta) {
					this.lastTokenUsage = {
						inputTokens: geminiUsageMeta.promptTokenCount ?? 0,
						outputTokens: geminiUsageMeta.candidatesTokenCount ?? 0,
					};
				}
			} catch (err) {
				logger.error(err);
				return false;
			}

			this.streamingDiv.empty();
			await this.renderMarkdown(this.previewText, this.streamingDiv);
			this.messageStore.addMessage({
				role: assistant,
				content: this.previewText,
			});
			const message_context = {
				...(params as ChatParams),
				messages: this.getMessages(),
			} as ChatHistoryItem;
			this.historyPush(message_context, this.currentVaultContext);
			return true;
		}

		if (modelEndpoint === messages) {
			this.setDiv(true);
			this.showThinkingAnimation();
			
			const stream = await claudeMessage(
				params as ChatParams,
				this.plugin.settings.claudeAPIKey
			);

			// Wire up abort: calling stream.abort() causes finalMessage() to
			// reject, which is caught below and treated as a graceful stop.
			const abortHandler = () => stream.abort();
			this._abortController?.signal.addEventListener("abort", abortHandler, { once: true });

			let firstText = true;
			stream.on("text", (text) => {
				if (firstText && text) {
					this.streamingDiv.empty();
					firstText = false;
				}
				this.previewText += text || "";
				if (!firstText) {
					this.streamingDiv.textContent = this.previewText;
					this.historyMessages.scroll(0, 9999);
				}
			});

			// Wait for the stream to finish before post-processing.
			// Without this await, execution falls through immediately while text
			// events are still firing, so previewText is "" when
			// MarkdownRenderer.render and messageStore.addMessage are called.
			let finalClaudeMsg: Awaited<ReturnType<typeof stream.finalMessage>> | null = null;
			try {
				finalClaudeMsg = await stream.finalMessage();
			} catch (err) {
				// Abort requested — fall through with whatever previewText we have
				if (!this._abortController?.signal.aborted) throw err;
			} finally {
				this._abortController?.signal.removeEventListener("abort", abortHandler);
			}
			if (finalClaudeMsg?.usage) {
				this.lastTokenUsage = {
					inputTokens: finalClaudeMsg.usage.input_tokens,
					outputTokens: finalClaudeMsg.usage.output_tokens,
				};
			}

			this.streamingDiv.empty();
			await this.renderMarkdown(this.previewText, this.streamingDiv);
			this.messageStore.addMessage({
				role: assistant,
				content: this.previewText,
			});
			const message_context = {
				...(params as ChatParams),
				messages: this.getMessages(),
			} as ChatHistoryItem;
			this.historyPush(message_context, this.currentVaultContext);
			return true;
		}
		// Ollama handling (local, OpenAI-compatible with streaming)
		if (modelType === ollama) {
			this.setDiv(true);
			this.showThinkingAnimation();

			const stream = await ollamaMessage(
				params as ChatParams,
				this.plugin.settings.ollamaHost
			);

			let firstChunk = true;
			for await (const chunk of stream as Stream<ChatCompletionChunk>) {
				if (this._abortController?.signal.aborted) break;
				const content = chunk.choices[0]?.delta?.content || "";
				if (firstChunk && content) {
					this.streamingDiv.empty();
					firstChunk = false;
				}
				this.previewText += content;
				if (!firstChunk) {
					this.streamingDiv.textContent = this.previewText;
					this.historyMessages.scroll(0, 9999);
				}
			}
			this.streamingDiv.empty();
			await this.renderMarkdown(this.previewText, this.streamingDiv);
			this.messageStore.addMessage({
				role: assistant,
				content: this.previewText,
			});
			const message_context = {
				...(params as ChatParams),
				messages: this.getMessages(),
				modelName,
			} as ChatHistoryItem;
			this.historyPush(message_context, this.currentVaultContext);
			return true;
		}

		// LM Studio handling (local, OpenAI-compatible with streaming)
		if (modelType === lmStudio) {
			this.setDiv(true);
			this.showThinkingAnimation();

			const lmStudioClient = new OpenAI({
				apiKey: "lm-studio",
				baseURL: `${this.plugin.settings.lmStudioHost}/v1`,
				dangerouslyAllowBrowser: true,
				timeout: 30000,
			});
			const { model, messages: msgList, tokens, temperature } = params as ChatParams;
			const stream = await lmStudioClient.chat.completions.create({
				model,
				messages: msgList,
				...(tokens ? { max_tokens: tokens } : {}),
				temperature,
				stream: true,
			});

			let firstChunk = true;
			for await (const chunk of stream as Stream<ChatCompletionChunk>) {
				if (this._abortController?.signal.aborted) break;
				const content = chunk.choices[0]?.delta?.content || "";
				if (firstChunk && content) {
					this.streamingDiv.empty();
					firstChunk = false;
				}
				this.previewText += content;
				if (!firstChunk) {
					this.streamingDiv.textContent = this.previewText;
					this.historyMessages.scroll(0, 9999);
				}
			}
			this.streamingDiv.empty();
			await this.renderMarkdown(this.previewText, this.streamingDiv);
			this.messageStore.addMessage({
				role: assistant,
				content: this.previewText,
			});
			const lmStudioContext = {
				...(params as ChatParams),
				messages: this.getMessages(),
				modelName,
			} as ChatHistoryItem;
			this.historyPush(lmStudioContext, this.currentVaultContext);
			return true;
		}

		// Mistral AI handling (OpenAI-compatible with streaming)
		if (modelType === mistral) {
			if (!this.plugin.settings.mistralAPIKey) {
				throw new Error("No Mistral API key");
			}
			this.setDiv(true);
			this.showThinkingAnimation();

			const stream = await mistralMessage(
				params as ChatParams,
				this.plugin.settings.mistralAPIKey
			);

			let firstChunk = true;
			for await (const chunk of stream as Stream<ChatCompletionChunk>) {
				if (this._abortController?.signal.aborted) break;
				const content = chunk.choices[0]?.delta?.content || "";
				if (firstChunk && content) {
					this.streamingDiv.empty();
					firstChunk = false;
				}
				this.previewText += content;
				if (!firstChunk) {
					this.streamingDiv.textContent = this.previewText;
					this.historyMessages.scroll(0, 9999);
				}
			}
			this.streamingDiv.empty();
			await this.renderMarkdown(this.previewText, this.streamingDiv);
			this.messageStore.addMessage({
				role: assistant,
				content: this.previewText,
			});
			const message_context = {
				...(params as ChatParams),
				messages: this.getMessages(),
				modelName,
			} as ChatHistoryItem;
			this.historyPush(message_context, this.currentVaultContext);
			return true;
		}

		// NOTE -> modelEndpoint === chat while modelType === GPT4All, so the ordering
		// of these two if statements is important.
		if (modelType === GPT4All) {
			this.plugin.settings.GPT4AllStreaming = true;
			this.setDiv(false);
			void messageGPT4AllServer(params as ChatParams, endpointURL).then(
				(response: Message) => {
					this.streamingDiv.textContent = response.content;
					this.messageStore.addMessage(response);
					this.previewText = response.content;
					this.historyPush(params as ChatHistoryItem, this.currentVaultContext);
				}
			);
		} else if (modelEndpoint === chat) {
			const stream = await openAIMessage(
				params as ChatParams,
				this.plugin.settings.openAIAPIKey,
				endpointURL,
				modelEndpoint
			);
			this.setDiv(true);
			let openAIUsage: { prompt_tokens: number; completion_tokens: number } | null = null;
			for await (const chunk of stream as Stream<ChatCompletionChunk>) {
				if (this._abortController?.signal.aborted) break;
				this.previewText += chunk.choices[0]?.delta?.content || "";
				this.streamingDiv.textContent = this.previewText;
				this.historyMessages.scroll(0, 9999);
				if ((chunk as { usage?: { prompt_tokens: number; completion_tokens: number } }).usage) openAIUsage = (chunk as { usage?: { prompt_tokens: number; completion_tokens: number } }).usage ?? null;
			}
			if (openAIUsage) {
				this.lastTokenUsage = {
					inputTokens: openAIUsage.prompt_tokens,
					outputTokens: openAIUsage.completion_tokens,
				};
			}
			this.streamingDiv.empty();
			await this.renderMarkdown(this.previewText, this.streamingDiv);
			this.messageStore.addMessage({
				role: assistant,
				content: this.previewText,
			});
			const message_context = {
				...(params as ChatParams),
				messages: this.messageStore.getMessages(),
			} as ChatHistoryItem;
			this.historyPush(message_context, this.currentVaultContext);
			return true;
		}
		return true;
	}

	async handleGenerateClick(header: Header, sendButton: ButtonComponent) {
		header.disableButtons();
		this.enterStopMode(sendButton);
		const {
			model,
			modelName,
			modelType,
			endpointURL,
			modelEndpoint,
			historyIndex,
		} = getViewInfo(this.plugin, this.viewType);

		if (historyIndex > -1) {
			const messages =
				this.plugin.settings.promptHistory[historyIndex].messages;
			this.messageStore.setMessages(messages);
		}

		// The refresh button should only be displayed on the most recent
		// assistant message.
		const refreshButton = this.historyMessages.querySelector(
			".llm-refresh-output"
		);
		refreshButton?.remove();

		if (this.historyMessages.children.length < 1) {
			header.setHeader(modelName);
		}

		// Build and inject vault context (only if the feature is enabled)
		const settingType = getSettingType(this.viewType);
		const contextSettings = this.plugin.settings[settingType].contextSettings;
		const selectedModelKey = this.plugin.settings[settingType].modelName;
		const selectedModel = models[selectedModelKey];
		const contextWindowSize = selectedModel?.contextWindow ?? 8_192;
		const contextTokenBudget = this.contextBuilder.calculateContextTokenBudget(
			contextWindowSize,
			contextSettings.maxContextTokensPercent
		);
		const effectiveMaxTokens = this.resolveEffectiveMaxTokens(contextTokenBudget);

		// Build context when the global feature flag is on OR when the user has
		// explicitly added files via the + chip button (explicit intent always wins).
		const hasExplicitFileContext = (contextSettings.selectedFiles?.length ?? 0) > 0;
		if (modelEndpoint !== images && (this.plugin.settings.enableFileContext || hasExplicitFileContext)) {
			try {
				// useActiveFileContext is the single source of truth for whether the
				// active file is included. The saved setting controls the initial state
				// of useActiveFileContext, but the scan button can override it — so we
				// pass that flag here rather than the raw setting value.
				const effectiveContextSettings = {
					...contextSettings,
					includeActiveFile: this.useActiveFileContext,
				};
				const contextString = await this.contextBuilder.buildFormattedContext(
					effectiveContextSettings,
					contextTokenBudget
				);
				if (contextString) {
					const vaultContext = await this.contextBuilder.buildContext(effectiveContextSettings);
					// Store for use in historyPush
					this.currentVaultContext = vaultContext;
					// Store context string to be injected into API params (not rendered in UI)
					this.pendingContextString = contextString;
				}
			} catch (error) {
				logger.error("Error building vault context:", error);
			}
		}

		// Vault search (RAG) fallback — for all models when the user has toggled "Search vault".
		// Agent-capable models also have the search_vault_semantic tool, so they can call it
		// autonomously; this block pre-fills context for models that may not call the tool,
		// or when the user explicitly wants vault context injected.
		if (
			this.useVaultSearch &&
			modelEndpoint !== images &&
			this.plugin.vaultIndexer &&
			this.plugin.settings.ragSettings.enabled
		) {
			try {
				const ragResults = await this.plugin.vaultIndexer.search(
					this.prompt,
					this.plugin.settings.ragSettings.topK
				);
				if (ragResults.length > 0) {
					// Deduplicate source paths while preserving rank order
					this.pendingRagSources = [...new Set(ragResults.map(r => r.filePath))];
					const ragContext = formatRagResultsAsContext(ragResults);
					this.pendingContextString = ragContext +
						(this.pendingContextString ? "\n\n---\n\n" + this.pendingContextString : "");
				}
			} catch (error) {
				logger.error("[RAG] Vault search failed:", error);
				new Notice("Vault search failed — sending without vault context.");
			}
		}

		// Active file context toggle (explicit user action via scan button)
		if (this.useActiveFileContext && modelEndpoint !== images) {
			try {
				// Use the path locked when the user activated context, NOT the current
				// active file. This prevents switching documents mid-task from silently
				// swapping the context out from under the conversation.
				const lockedPath = this.activeFileForChip?.path;
				const contextFile = lockedPath
					? (this.plugin.app.vault.getAbstractFileByPath(lockedPath) as import("obsidian").TFile | null)
					: this.plugin.app.workspace.getActiveFile();
				if (contextFile) {
					const content = await this.plugin.app.vault.read(contextFile);
					const activeFileContextString =
						`# User's Active Note (the note they are asking about)\nFile: ${contextFile.name}\nPath: \`${contextFile.path}\`\n\nThis note is already loaded below — do not use file-reading tools to re-read it.\n\n\`\`\`\n${content}\n\`\`\`\n`;
					// Override any previously built context string — explicit toggle wins
					this.pendingContextString = activeFileContextString;
					this.currentVaultContext = {
						activeFile: { path: contextFile.path, name: contextFile.name, content },
						additionalFiles: [],
					};
				}
			} catch (error) {
				logger.error("Error reading active file for context:", error);
			}
		}

		// Local filesystem context from /attach slash command (desktop-only:
		// paths come from the Electron picker and are read via Node fs)
		if (Platform.isDesktop && this.localContextPaths.length > 0 && modelEndpoint !== images) {
			try {
				// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require inside the Platform.isDesktop block
				const nodeFs = require("fs") as typeof import("fs");
				// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require inside the Platform.isDesktop block
				const nodePath = require("path") as typeof import("path");
				const MAX_FILE_BYTES = 200_000;
				const MAX_DIR_ENTRIES = 200;
				const blocks: string[] = [];

				for (const entry of this.localContextPaths) {
					if (entry.isDir) {
						// Directory: inject a recursive listing of source/text files
						const walk = (dir: string, depth: number): string[] => {
							if (depth > 6) return [];
							let items: string[];
							try { items = nodeFs.readdirSync(dir); } catch { return []; }
							const result: string[] = [];
							for (const item of items) {
								if (item.startsWith(".") || item === "node_modules") continue;
								const full = nodePath.join(dir, item);
								let st: import("fs").Stats;
								try { st = nodeFs.statSync(full); } catch { continue; }
								if (st.isDirectory()) {
									result.push(...walk(full, depth + 1));
								} else {
									result.push(full);
								}
							}
							return result;
						};
						const allFiles = walk(entry.absPath, 0).slice(0, MAX_DIR_ENTRIES);
						const listing = allFiles.map((f) => "  " + nodePath.relative(entry.absPath, f)).join("\n");
						const TEXT_EXTS = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "md", "css", "html", "yaml", "yml", "toml", "txt", "py", "sh", "swift", "kt", "java", "go", "rs", "c", "cpp", "h"]);
						const fileBlocks: string[] = [];
						for (const f of allFiles) {
							const ext = nodePath.extname(f).replace(/^\./, "").toLowerCase();
							if (!TEXT_EXTS.has(ext)) continue;
							try {
								const fd = nodeFs.openSync(f, "r");
								const buf = Buffer.alloc(MAX_FILE_BYTES);
								const read = nodeFs.readSync(fd, buf, 0, MAX_FILE_BYTES, 0);
								nodeFs.closeSync(fd);
								const rel = nodePath.relative(entry.absPath, f);
								fileBlocks.push(`### ${rel}\n\`\`\`${ext}\n${buf.subarray(0, read).toString("utf8")}\n\`\`\``);
							} catch { continue; }
						}
						blocks.push(
							`# Attached folder: ${entry.label}\nPath: ${entry.absPath}\n\nThis folder's contents are pre-loaded below. Do NOT use file-reading or directory-listing tools to re-read these files — use the content already provided here to answer the user's question.\n\n## File listing\n\`\`\`\n${listing}\n\`\`\`\n\n## File contents\n\n` +
							(fileBlocks.length > 0 ? fileBlocks.join("\n\n") : "(no readable text files found)")
						);
					} else {
						// Single file
						try {
							const fd = nodeFs.openSync(entry.absPath, "r");
							const buf = Buffer.alloc(MAX_FILE_BYTES);
							const st = nodeFs.statSync(entry.absPath);
							const read = nodeFs.readSync(fd, buf, 0, MAX_FILE_BYTES, 0);
							nodeFs.closeSync(fd);
							const ext = nodePath.extname(entry.absPath).replace(/^\./, "").toLowerCase();
							const truncNote = read === MAX_FILE_BYTES && st.size > MAX_FILE_BYTES ? ` (truncated to first ${MAX_FILE_BYTES} bytes)` : "";
							blocks.push(`# Attached file: ${entry.label}\nPath: ${entry.absPath}${truncNote}\n\nThis file is pre-loaded below. Do NOT use file-reading tools to re-read it.\n\n\`\`\`${ext}\n${buf.subarray(0, read).toString("utf8")}\n\`\`\``);
						} catch (e) {
							blocks.push(`# Attached file: ${entry.label}\n\n(Error reading file: ${getErrorMessage(e)})`);
						}
					}
				}

				if (blocks.length > 0) {
					const localContext = blocks.join("\n\n---\n\n");
					this.pendingContextString = localContext +
						(this.pendingContextString ? "\n\n---\n\n" + this.pendingContextString : "");
				}
			} catch (err) {
				logger.error("[LLM] Error reading local context paths:", err);
			}
		}

		// For agent mode: prepend a hint that identifies the active/context file(s)
		// so the model knows which file to act on when the user says "this page", etc.
		// Only inject when the user has active-file context enabled — otherwise agent
		// models will autonomously read the file even though the user turned it off.
		if (this.supportsAgentMode(modelType) && modelEndpoint !== images) {
			const activeFile = this.useActiveFileContext ? this.plugin.app.workspace.getActiveFile() : null;
			const hasLocalPaths = this.localContextPaths.length > 0;
			if (activeFile || hasLocalPaths || this.pendingContextString) {
				const parts: string[] = [];
				if (activeFile && this.useActiveFileContext) {
					parts.push(`The user's currently active note is "${activeFile.name}" (vault path: "${activeFile.path}"). When the user refers to "this page", "this note", "this file", or similar, they mean this note. Its content is pre-loaded in the context below — do not use file-reading tools to re-read it.`);
				}
				if (hasLocalPaths) {
					const labels = this.localContextPaths.map((p) => `"${p.label}" (${p.isDir ? "folder" : "file"}: ${p.absPath})`).join(", ");
					parts.push(`The user has attached the following local ${this.localContextPaths.length === 1 ? "path" : "paths"} as context: ${labels}. Their contents are pre-loaded below — do NOT use file-reading or directory tools to re-read them. Use the pre-loaded content to answer the question directly.`);
				}
				if (parts.length > 0) {
					const hint = parts.join("\n\n") + "\n\n";
					this.pendingContextString = hint + (this.pendingContextString ?? "");
				}
			}
		}

		// ── Resolve active project and assistant (needed by multiple blocks below) ──
		const activeProjectId = this.plugin.settings.projectSettings?.activeProjectId;
		const activeProject = activeProjectId
			? this.plugin.projectManager?.getProject(activeProjectId)
			: null;

		// ── /remember built-in command ───────────────────────────────────────────
		// Intercept "/remember [content]" before skill resolution.
		// Saves the content directly as a memory without a model call.
		const rememberMatch = this.prompt.match(/^\/remember\s+([\s\S]+)/);
		if (rememberMatch) {
			const content = rememberMatch[1].trim();
			header.enableButtons();
			this.exitStopMode(sendButton);

			if (!this.plugin.memoryService) {
				new Notice("Memory is not enabled. Enable it in Settings → Memory.");
				return;
			}
			if (!content) {
				new Notice("Usage: /remember [what to remember]");
				return;
			}

			// Determine scope from active project/assistant (mirrors extractMemories() logic)
			const rememberActiveAssistantId = this.plugin.settings.assistantSettings?.activeAssistantId;
			const rememberActiveAssistant = rememberActiveAssistantId
				? (this.plugin.assistantManager?.getAssistant(rememberActiveAssistantId) ?? null)
				: null;
			let rememberScope: "global" | "project" | "assistant" = "global";
			let rememberScopeName: string | undefined;
			if (activeProject) {
				rememberScope = "project";
				rememberScopeName = activeProject.id; // id is the folder slug, not the display name
			} else if (rememberActiveAssistant) {
				rememberScope = "assistant";
				rememberScopeName = rememberActiveAssistant.id;
			}

			// Show the user's message in the chat
			this.messageStore.addMessage({ role: "user" as const, content: this.prompt });
			await this.renderingPromise;
			this.setDiv(true);

			try {
				const filePath = await this.plugin.memoryService.saveDirectly(content, "fact", rememberScope, rememberScopeName);
				const scopeLabel = rememberScope === "global" ? "global memory" : `${rememberScope} memory (${rememberScopeName})`;
				const response = filePath
					? `✓ Saved to ${scopeLabel}: "${content}"`
					: `This is already in my memory: "${content}"`;

				await MarkdownRenderer.render(
					this.plugin.app,
					response,
					this.streamingDiv,
					"",
					this
				);
				this.messageStore.addMessage({ role: assistant, content: response });
			} catch (e) {
				logger.error("[Memory] /remember save failed:", e);
				new Notice("Failed to save memory — see console for details.");
			}

			this.prompt = "";
			this.pendingContextString = null;
			this.loadingDivContainer.querySelector(".llm-assistant-buttons")?.removeClass("llm-hide");
			return;
		}
		// ── End /remember ────────────────────────────────────────────────────────

		// Resolve active assistant: explicit setting first, then project default-assistant
		const activeAssistantId = this.plugin.settings.assistantSettings?.activeAssistantId;
		let activeAssistant = activeAssistantId
			? (this.plugin.assistantManager?.getAssistant(activeAssistantId) ?? null)
			: null;
		// Auto-activate project's default-assistant if no explicit assistant is set
		if (!activeAssistant && activeProject?.defaultAssistant) {
			activeAssistant = this.plugin.assistantManager?.getAssistantByName(activeProject.defaultAssistant) ?? null;
		}
		// Track for the post-generation UI indicator
		this.activeAssistantNameThisTurn = activeAssistant?.name ?? null;
		// ── End resolve active project / assistant ───────────────────────────────

		// ── Skill resolution ────────────────────────────────────────────────────
		// 1. Check for /skill-name prefix in the prompt (slash invocation).
		// 2. If no slash invocation, apply globally-enabled skills + assistant-enabled skills.
		this.activeSkillId = null;
		let skillInstructions: string | null = null;
		let skillAllowedTools: string[] = [];
		let activeSkillDisableModelInvocation = false;

		const slashMatch = this.prompt.match(/^\/([a-zA-Z0-9_-]+)\s*/);
		if (slashMatch) {
			const slashId = slashMatch[1];
			const skill = this.plugin.skillRegistry?.getSkill(slashId);
			if (skill) {
				this.activeSkillId = skill.id;
				// Capture args — everything after "/skill-id " — before stripping prefix.
				const args = this.prompt.slice(slashMatch[0].length).trim();
				// Strip the /skill-name prefix from the prompt so the model
				// doesn't see it as part of the user's message.
				this.prompt = args;
				// Substitute {{args}} in the skill instructions with the captured argument text.
				let instructions = skill.instructions || null;
				if (instructions && args) {
					instructions = instructions.replace(/\{\{args\}\}/g, args);
				}
				skillInstructions = instructions;
				skillAllowedTools = skill.allowedTools;
				activeSkillDisableModelInvocation = skill.disableModelInvocation;
			}
		}

		// If no slash invocation, collect all globally-enabled + assistant-enabled skill instructions
		if (!this.activeSkillId) {
			const enabledSkills = this.plugin.settings.skillsSettings?.enabledSkills ?? {};
			// Build the union of global enabled skill ids and assistant-enabled skill ids
			const assistantSkillIds = new Set<string>(activeAssistant?.enabledSkills ?? []);
			const activeSkills = (this.plugin.skillRegistry?.getSkills() ?? []).filter(
				(s) => enabledSkills[s.id] || assistantSkillIds.has(s.id)
			);
			if (activeSkills.length > 0) {
				const instructionBlocks = activeSkills
					.filter((s) => s.instructions)
					.map((s) => `## Skill: ${s.name}\n\n${s.instructions}`)
					.join("\n\n---\n\n");
				if (instructionBlocks) skillInstructions = instructionBlocks;
				// Union of all enabled skills' allowed tools (empty list = no restriction)
				const toolSets = activeSkills.map((s) => s.allowedTools);
				if (toolSets.every((t) => t.length > 0)) {
					// All skills have restrictions — intersect is too limiting; take union
					const union = new Set<string>();
					toolSets.forEach((t) => t.forEach((name) => union.add(name)));
					skillAllowedTools = Array.from(union);
				}
				// If any skill has empty allowedTools it means "all tools" — keep skillAllowedTools empty (unrestricted)
			}
		}

		// Apply assistant's allowed-tools as an additional restriction.
		// If the assistant specifies allowed-tools, intersect with any skill restriction (most restrictive wins).
		const assistantAllowedTools = activeAssistant?.allowedTools ?? [];
		if (assistantAllowedTools.length > 0) {
			if (skillAllowedTools.length > 0) {
				// Both have restrictions — take the intersection
				const assistantSet = new Set(assistantAllowedTools);
				skillAllowedTools = skillAllowedTools.filter((t) => assistantSet.has(t));
			} else {
				// Only assistant has a restriction — use it
				skillAllowedTools = assistantAllowedTools;
			}
		}

		// Inject skill instructions into the pending context
		if (skillInstructions) {
			const block = `# Skill Instructions\n\n${skillInstructions}`;
			this.pendingContextString = this.pendingContextString
				? block + "\n\n---\n\n" + this.pendingContextString
				: block;
		}
		// ── End skill resolution ─────────────────────────────────────────────────

		// ── Assistant system prompt injection ─────────────────────────────────────
		// Inject BEFORE project so that project context (outer) wraps assistant (inner).
		// Effective order from model's top-of-context perspective: memories → project → assistant → skills → context
		if (activeAssistant?.systemPrompt && modelEndpoint !== images) {
			const block = `# Assistant: ${activeAssistant.name}\n\n${activeAssistant.systemPrompt}`;
			this.pendingContextString = block +
				(this.pendingContextString ? "\n\n---\n\n" + this.pendingContextString : "");
		}
		// ── End assistant system prompt injection ─────────────────────────────────

		// ── Project context injection ─────────────────────────────────────────────
		if (activeProject && modelEndpoint !== images) {
			// Inject pinned notes as context
			if (activeProject.pinnedNotes?.length > 0) {
				try {
					const pinnedContext = await this.buildPinnedNotesContext(activeProject.pinnedNotes);
					if (pinnedContext) {
						this.pendingContextString = pinnedContext +
							(this.pendingContextString ? "\n\n---\n\n" + this.pendingContextString : "");
					}
				} catch (e) {
					logger.error("[Projects] Failed to build pinned notes context:", e);
				}
			}

			// Inject project system instructions (at the front of context, after pinned notes)
			if (activeProject.instructions) {
				const block = `# Project Instructions: ${activeProject.name}\n\n${activeProject.instructions}`;
				this.pendingContextString = block +
					(this.pendingContextString ? "\n\n---\n\n" + this.pendingContextString : "");
			}
		}
		// ── End project context injection ─────────────────────────────────────────

		// ── General instructions (AGENTS.md) ─────────────────────────────────────
		// Injected for every conversation regardless of model or assistant.
		// Prepended here so that memory recall (below) will prepend on top of it,
		// giving memories priority while AGENTS.md remains a visible base layer.
		const agentsFilePath = this.plugin.settings.agentsFilePath?.trim();
		if (agentsFilePath && modelEndpoint !== images) {
			try {
				const agentsAbstract = this.plugin.app.vault.getAbstractFileByPath(agentsFilePath);
				if (agentsAbstract instanceof TFile) {
					const agentsContent = await this.plugin.app.vault.read(agentsAbstract);
					if (agentsContent.trim()) {
						const block = `# General Instructions\n\n${agentsContent.trim()}`;
						this.pendingContextString = block +
							(this.pendingContextString ? "\n\n---\n\n" + this.pendingContextString : "");
					}
				}
			} catch (e) {
				logger.warn("[ChatContainer] Could not read AGENTS.md:", e);
			}
		}
		// ── End general instructions ──────────────────────────────────────────────

		// ── Memory recall ─────────────────────────────────────────────────────────
		this.memoriesInjectedThisTurn = false;
		if (
			this.useMemory &&
			this.plugin.settings.memorySettings?.enabled &&
			this.plugin.memoryService &&
			this.plugin.vaultIndexer &&
			modelEndpoint !== images
		) {
			try {
				const memCtx: MemoryContext = {
					// MemoryService uses the id as the folder name (slug), not the display name
					activeAssistant: activeAssistant?.id,
					activeProject: activeProject?.name,
				};
				const recalled = await this.plugin.memoryService.recall(
					this.prompt,
					memCtx,
					this.plugin.settings.memorySettings.recallTopK ?? 5,
					this.plugin.vaultIndexer,
				);
				if (recalled) {
					// Prepend memories before everything else so the model sees them first
					this.pendingContextString = recalled.context +
						(this.pendingContextString ? "\n\n---\n\n" + this.pendingContextString : "");
					this.memoriesInjectedThisTurn = true;
					// Store structured records for the Chat Details panel (content + file path).
					this.lastRecalledMemories = recalled.memories;
					this.pushChatDetailsState();
				}
			} catch (e) {
				logger.error("[Memory] Recall failed:", e);
			}
		}
		// ── End memory recall ─────────────────────────────────────────────────────

		// ── Obsidian Agent base prompt ────────────────────────────────────────────
		// Injected after memories (memories remain first) but before everything else.
		// Only active when isObsidianAgent is true and the feature is enabled.
		this.agentRoutedAssistantThisTurn = null;
		if (
			this.isObsidianAgent &&
			this.plugin.settings.obsidianAgentSettings?.enabled &&
			this.plugin.obsidianAgent &&
			modelEndpoint !== images
		) {
			const agentSystemPrompt = await this.plugin.obsidianAgent.buildSystemPrompt();
			if (agentSystemPrompt) {
				// Append AFTER memories (which were prepended last → appear first).
				// This places the agent prompt after memories but before all other context.
				this.pendingContextString = this.pendingContextString
					? this.pendingContextString + "\n\n---\n\n" + agentSystemPrompt
					: agentSystemPrompt;
			}
		}
		// ── End Obsidian Agent base prompt ────────────────────────────────────────

		const userMessage = { role: "user" as const, content: this.prompt };
		this.messageStore.addMessage(userMessage);
		// Wait for the async DOM render triggered by addMessage to complete before
		// calling setDiv/showThinkingAnimation — otherwise the thinking animation
		// is appended before the user message and appears at the top of the chat.
		await this.renderingPromise;
		const params = this.getParams(modelEndpoint, model, modelType);
		if (params && "tokens" in params) {
			params.tokens = effectiveMaxTokens || undefined;
		}
		// Snapshot the assistant-message count before generation so we can key
		// skill usage (and tool calls on the non-agent path) to the right turn.
		const preTurnAssistantCount = this.getMessages().filter(
			(m) => m.role === assistant
		).length;
		// Record which model/assistant answered this turn for the chat log.
		// Prefer the assistant name when active (it's the meaningful "who"), else the model display name.
		const turnModelLabel = this.activeAssistantNameThisTurn ?? modelName;
		this.allModelsByTurn.set(preTurnAssistantCount, turnModelLabel);
		try {
			this.previewText = "";

			// Pure-prompt skill: render the skill instructions directly as the
			// assistant reply — no API call is made.
			if (activeSkillDisableModelInvocation && modelEndpoint !== images) {
				const response =
					skillInstructions ??
					`*(Skill **${this.activeSkillId}** applied — no instruction body defined)*`;
				this.previewText = response;
				this.setDiv(true);
				await MarkdownRenderer.render(
					this.plugin.app,
					response,
					this.streamingDiv,
					"",
					this
				);
				this.messageStore.addMessage({ role: assistant, content: response });
				if (this.activeSkillId) {
					this.allSkillsByTurn.set(preTurnAssistantCount, this.activeSkillId);
				}
				this.pendingContextString = null;
				this.activeSkillId = null;
				header.enableButtons();
				this.exitStopMode(sendButton);
				this.loadingDivContainer
					.querySelector(".llm-assistant-buttons")
					?.removeClass("llm-hide");
				return;
			}

			if (modelEndpoint !== images) {
				// Agent mode bypasses handleGenerate(), so the API key guard there
				// is never reached. Check here so the error surfaces before any SDK call.
				if (this.supportsAgentMode(modelType)) {
					if (modelType === claude && !this.plugin.settings.claudeAPIKey) {
						throw new Error("No Claude API key configured. Add one in Settings → Anthropic.");
					}
					if (modelType === openAI && !this.plugin.settings.openAIAPIKey) {
						throw new Error("No OpenAI API key configured. Add one in Settings → OpenAI.");
					}
					if (modelType === mistral && !this.plugin.settings.mistralAPIKey) {
						throw new Error("No Mistral API key configured. Add one in Settings → Mistral.");
					}
					await this.runAgentMode(
						params as ChatParams,
						model,
						modelType,
						modelName,
						skillAllowedTools
					);
				} else {
					await this.handleGenerate();
					// For non-agent mode, runAgentMode hasn't run, so record the
					// active skill here (agent mode records it inside runAgentMode).
					if (this.activeSkillId) {
						this.allSkillsByTurn.set(preTurnAssistantCount, this.activeSkillId);
					}
				}
				// Append cited sources panel if vault search was used
				if (this.pendingRagSources.length > 0) {
					this.appendSourcesPanel(this.loadingDivContainer, this.pendingRagSources);
					this.pendingRagSources = [];
				}
				// Append web sources panel if web_search was used
				if (this.pendingWebSources.length > 0) {
					this.appendWebSourcesPanel(this.loadingDivContainer, this.pendingWebSources);
					this.pendingWebSources = [];
				}
				// Show memory indicator if memories were recalled this turn
				if (this.memoriesInjectedThisTurn) {
					this.appendMemoryIndicator(this.loadingDivContainer);
					this.memoriesInjectedThisTurn = false;
				}
				// Show assistant indicator if an assistant was active this turn
				if (this.activeAssistantNameThisTurn) {
					this.appendAssistantIndicator(this.loadingDivContainer, this.activeAssistantNameThisTurn);
					this.activeAssistantNameThisTurn = null;
				}
				// Show model/assistant attribution badge below the response
				{
					const settingType = getSettingType(this.viewType);
					const showModelLabel = this.plugin.settings[settingType].contextSettings.showModelLabel ?? true;
					if (showModelLabel) {
						const liveLabel = this.allModelsByTurn.get(preTurnAssistantCount);
						if (liveLabel) {
							const contentWrap = this.loadingDivContainer.querySelector<HTMLElement>(".llm-flex-column");
							if (contentWrap) this.appendModelPanel(contentWrap, liveLabel);
						}
					}
				}
				// Show agent routing indicator when invoke_assistant was called this turn
				if (this.agentRoutedAssistantThisTurn) {
					this.appendAgentRoutingIndicator(this.loadingDivContainer, this.agentRoutedAssistantThisTurn);
					this.agentRoutedAssistantThisTurn = null;
				}
				// Show token usage when the provider reported it
				if (this.lastTokenUsage) {
					this.appendTokenUsage(
						this.loadingDivContainer,
						this.lastTokenUsage.inputTokens,
						this.lastTokenUsage.outputTokens
					);
					this.lastTokenUsage = null;
				}
				// Clear context and active skill after generation
				this.currentVaultContext = null;
				this.pendingContextString = null;
				this.activeSkillId = null;
			}
			if (modelEndpoint === images) {
				this.setDiv(false);
				await openAIMessage(
					params as ImageParams,
					this.plugin.settings.openAIAPIKey,
					endpointURL,
					modelEndpoint
				).then((response) => {
					// The images endpoint resolves to a string[] of URLs; the
					// union also covers the chat-stream return this call never takes.
					if (!Array.isArray(response)) return;
					this.streamingDiv.empty();
					let content = "";
					response.map((url) => {
						if (!url.startsWith("data:")) {
							content += `![created with prompt ${this.prompt}](${url})`;
						}
					});
					if (!content) {
						content = `[Image generated with prompt: ${this.prompt}]`;
					}
					this.messageStore.addMessage({
						role: assistant,
						content,
					});
					this.appendImage(response);
					this.historyPush(
						{
							...params,
							messages: this.getMessages(),
						} as ImageHistoryItem,
						this.currentVaultContext
					);
				});
			}
			header.enableButtons();
			this.exitStopMode(sendButton);
			const buttonsContainer = this.loadingDivContainer.querySelector(
				".llm-assistant-buttons"
			);
			buttonsContainer?.removeClass("llm-hide");
		} catch (error) {
			header.enableButtons();
			// If the user deliberately stopped, render whatever partial text exists
			// and treat the generation as complete rather than showing an error.
			if (getErrorName(error) === "AbortError" || this._abortController?.signal.aborted) {
				this.exitStopMode(sendButton);
				if (this.previewText) {
					this.streamingDiv.empty();
					void this.renderMarkdown(this.previewText, this.streamingDiv);
					this.messageStore.addMessage({ role: "assistant" as const, content: this.previewText });
					const buttonsEl = this.loadingDivContainer.querySelector(".llm-assistant-buttons");
					buttonsEl?.removeClass("llm-hide");
				}
				this.pendingRagSources = [];
				this.pendingWebSources = [];
				this.pendingContextString = null;
				this.activeSkillId = null;
				this.activeAssistantNameThisTurn = null;
				return;
			}
			this.exitStopMode(sendButton);
			this.plugin.settings.GPT4AllStreaming = false;
			this.prompt = "";
			this.pendingRagSources = [];
			this.pendingWebSources = [];
			this.activeSkillId = null;
			this.activeAssistantNameThisTurn = null;
			errorMessages(error, params);
			if (this.getMessages().length > 0) {
				window.setTimeout(() => {
					this.removeMessage(header, modelName);
				}, 1000);
			}
		}
	}

	// ---------------------------------------------------------------------------
	// Agent mode helpers
	// ---------------------------------------------------------------------------

	/** Returns true for providers that support native tool calling. */
	private supportsAgentMode(modelType: string): boolean {
		return (
			modelType === claude ||
			modelType === ollama ||
			modelType === lmStudio ||
			modelType === mistral ||
			modelType === openAI
		);
	}

	/**
	 * Strip or flatten any tool-call structured messages from a message list so
	 * that models which don't understand the tool-call message format receive
	 * clean plain-text history.
	 *
	 * The MessageStore only ever stores { role, content: string } messages, so
	 * this is currently a defensive guard. It becomes load-bearing if a future
	 * code path ever writes OpenAI-format tool-call objects (role: "tool",
	 * tool_calls arrays) or Anthropic structured content blocks into the store.
	 *
	 * Transformation rules:
	 *  - role: "tool" messages → dropped entirely (their content is implicit in
	 *    the following assistant turn's text response)
	 *  - role: "assistant" with tool_calls → keep only the text portion
	 *  - role: "user" with array content (Anthropic tool_result blocks) →
	 *    flatten text blocks; summarise tool_result blocks as "[Tool result: …]"
	 *  - Everything else → passed through unchanged
	 */
	private sanitizeMessagesForNonAgentModel(messages: Message[]): Message[] {
		// Structural view of fields the narrower Message type doesn't declare
		// but that appear in practice (OpenAI tool messages, Anthropic blocks).
		type BlockLike = {
			type?: string;
			text?: string;
			content?: string | BlockLike[];
		};
		type RawMessageLike = {
			role?: string;
			content?: string | BlockLike[];
			tool_calls?: unknown;
		};
		const out: Message[] = [];
		for (const msg of messages) {
			const raw = msg as RawMessageLike;

			// Pure tool-result messages — drop them; their semantic content is
			// already captured in the assistant's final text reply.
			if (raw.role === "tool") continue;

			// Assistant messages that contain tool_calls alongside (possibly
			// empty) text — keep only the text portion.
			if (raw.role === "assistant" && raw.tool_calls) {
				const text =
					typeof raw.content === "string"
						? raw.content
						: Array.isArray(raw.content)
						? raw.content
								.filter((b) => b.type === "text")
								.map((b) => b.text ?? "")
								.join("\n")
								.trim()
						: "";
				if (text) out.push({ role: "assistant", content: text });
				continue;
			}

			// User messages whose content is an array (Anthropic tool_result
			// blocks mixed with optional text blocks).
			if (raw.role === "user" && Array.isArray(raw.content)) {
				const parts: string[] = raw.content
					.map((b) => {
						if (b.type === "text") return (b.text ?? "").trim();
						if (b.type === "tool_result") {
							const inner =
								typeof b.content === "string"
									? b.content
									: Array.isArray(b.content)
									? b.content
											.filter((x) => x.type === "text")
											.map((x) => x.text ?? "")
											.join(" ")
									: "";
							return inner ? `[Tool result: ${inner.trim()}]` : "";
						}
						return "";
					})
					.filter(Boolean);
				if (parts.length > 0) {
					out.push({ role: "user", content: parts.join("\n") });
				}
				continue;
			}

			// Standard { role, content: string } message — pass through.
			out.push(msg);
		}
		return out;
	}

	/** Build the right OpenAI-compatible client for a given provider. */
	private createOpenAIClient(modelType: string): OpenAI {
		if (modelType === ollama) {
			return new OpenAI({
				apiKey: "ollama",
				baseURL: `${this.plugin.settings.ollamaHost}/v1`,
				dangerouslyAllowBrowser: true,
				timeout: 30000,
			});
		}
		if (modelType === lmStudio) {
			return new OpenAI({
				apiKey: "lm-studio",
				baseURL: `${this.plugin.settings.lmStudioHost}/v1`,
				dangerouslyAllowBrowser: true,
				timeout: 30000,
			});
		}
		if (modelType === mistral) {
			return new OpenAI({
				apiKey: this.plugin.settings.mistralAPIKey,
				baseURL: "https://api.mistral.ai/v1",
				dangerouslyAllowBrowser: true,
			});
		}
		// openAI
		return new OpenAI({
			apiKey: this.plugin.settings.openAIAPIKey,
			dangerouslyAllowBrowser: true,
		});
	}

	private async claudeCodeCanUseTool(
		toolName: string,
		input: Record<string, unknown>,
		options: { title?: string; displayName?: string; description?: string; toolUseID: string }
	): Promise<import("@anthropic-ai/claude-agent-sdk").PermissionResult> {
		const label = options.title ?? `Claude wants to use: ${toolName.replace(/_/g, " ")}`;
		const desc = options.description ?? options.displayName ?? "";
		const allowed = await this.showPermissionUI(toolName, label + (desc ? `\n${desc}` : ""), input);
		if (allowed) {
			return { behavior: "allow", updatedInput: input };
		}
		return { behavior: "deny", message: "Action denied by user." };
	}

	private showPermissionUI(
		toolName: string,
		toolDescription: string,
		input: Record<string, unknown>
	): Promise<boolean> {
		return new Promise((resolve) => {
			const card = this.historyMessages.createDiv({ cls: "llm-permission-card" });

			// Header row
			const cardHeader = card.createDiv({ cls: "llm-permission-header" });
			const iconEl = cardHeader.createSpan({ cls: "llm-permission-icon" });
			setIcon(iconEl, "wand-sparkles");
			cardHeader.createSpan({
				text: "Agent wants to perform an action",
				cls: "llm-permission-title",
			});

			// Body
			const body = card.createDiv({ cls: "llm-permission-body" });
			body.createDiv({
				text: toolDescription,
				cls: "llm-permission-description",
			});
			const inputEl = body.createEl("pre", { cls: "llm-permission-input" });
			inputEl.textContent = JSON.stringify(input, null, 2);

			// Buttons
			const btnRow = card.createDiv({ cls: "llm-permission-buttons" });

			const denyBtn = new ButtonComponent(btnRow);
			denyBtn.setButtonText("Deny");
			denyBtn.buttonEl.addClass("llm-permission-deny");

			const allowBtn = new ButtonComponent(btnRow);
			allowBtn.setButtonText("Allow");
			allowBtn.buttonEl.addClass("llm-permission-allow", "mod-cta");

			const cleanup = (e: MouseEvent, result: boolean) => {
				// Stop propagation BEFORE removing the card. If we remove the card
				// first, the button element is detached from the DOM mid-bubble.
				// Obsidian's global click handler then sees event.target is no
				// longer in the document and interprets it as a click-outside,
				// closing the FAB/popover. Stopping here prevents that entirely.
				e.stopPropagation();
				card.remove();
				resolve(result);
			};

			denyBtn.onClick((e) => cleanup(e, false));
			allowBtn.onClick((e) => cleanup(e, true));

			this.historyMessages.scroll(0, 9999);
		});
	}

	/**
	 * Render an inline scope-picker card and return the selected scopes,
	 * or null if the user cancelled. Only shown when there are 2+ scope options.
	 */
	private showMemoryScopeUI(
		content: string,
		scopes: Array<{ scope: "global" | "project" | "assistant"; label: string; tag: string }>
	): Promise<Array<{ scope: "global" | "project" | "assistant"; label: string }> | null> {
		return new Promise((resolve) => {
			const card = this.historyMessages.createDiv({ cls: "llm-permission-card" });

			// Header
			const cardHeader = card.createDiv({ cls: "llm-permission-header" });
			const iconEl = cardHeader.createSpan({ cls: "llm-permission-icon" });
			setIcon(iconEl, "brain");
			cardHeader.createSpan({
				text: "Where should I save this memory?",
				cls: "llm-permission-title",
			});

			// Body
			const body = card.createDiv({ cls: "llm-permission-body" });
			body.createDiv({ text: `"${content}"`, cls: "llm-memory-content-preview" });
			body.createDiv({ text: "Select one or more destinations:", cls: "llm-memory-scope-label" });

			const optionsEl = body.createDiv({ cls: "llm-memory-scope-options" });
			const checkboxes: Array<{ cb: HTMLInputElement; scope: "global" | "project" | "assistant"; label: string }> = [];

			for (const { scope, label, tag } of scopes) {
				const row = optionsEl.createDiv({ cls: "llm-memory-scope-row" });
				const cb = row.createEl("input", { attr: { type: "checkbox" } });
				cb.checked = true;
				const lbl = row.createEl("label");
				lbl.appendText(label);
				lbl.createSpan({ text: tag, cls: "llm-memory-scope-tag" });
				// Clicking the label toggles the checkbox
				lbl.addEventListener("click", () => { cb.checked = !cb.checked; });
				checkboxes.push({ cb, scope, label });
			}

			// Buttons
			const btnRow = card.createDiv({ cls: "llm-permission-buttons" });

			const cancelBtn = new ButtonComponent(btnRow);
			cancelBtn.setButtonText("Cancel");
			cancelBtn.buttonEl.addClass("llm-permission-deny");

			const saveBtn = new ButtonComponent(btnRow);
			saveBtn.setButtonText("Save");
			saveBtn.buttonEl.addClass("llm-permission-allow", "mod-cta");

			const cleanup = (
				e: MouseEvent,
				result: Array<{ scope: "global" | "project" | "assistant"; label: string }> | null
			) => {
				e.stopPropagation();
				card.remove();
				resolve(result);
			};

			cancelBtn.onClick((e) => cleanup(e, null));
			saveBtn.onClick((e) => {
				const selected = checkboxes
					.filter((c) => c.cb.checked)
					.map((c) => ({ scope: c.scope, label: c.label }));
				cleanup(e, selected.length > 0 ? selected : null);
			});

			this.historyMessages.scroll(0, 9999);
		});
	}

	/**
	 * Run the agentic loop for the current prompt, handling tool calls and
	 * permission prompts, then commit the final response to the message store.
	 */
	private async runAgentMode(
		params: ChatParams,
		model: string,
		modelType: string,
		modelName: string,
		allowedTools: string[] = []
	): Promise<void> {
		const settingType = getSettingType(this.viewType);
		const configuredPermissionMode =
			this.plugin.settings[settingType].agentSettings?.permissionMode ?? "ask";

		// Tier 2 models (unknown/unreliable local models) must never auto-approve
		// write tools — downgrade "auto-approve" to "ask" so vault writes always
		// surface a confirmation dialog.
		const modelTier = getToolTier(modelType, model);
		const permissionMode = effectivePermissionMode(configuredPermissionMode, modelTier) as import("Types/types").PermissionMode;

		// Capture the current assistant-message count to use as the turn index.
		// Tool calls accumulated this turn will be associated with this index.
		const turnIndex = this.getMessages().filter((m) => m.role === assistant).length;
		this.pendingToolCalls = [];

		const disabledTools = this.plugin.settings.toolSettings?.disabledTools ?? [];
		const maxToolCalls = this.plugin.settings.toolSettings?.maxToolCalls ?? 10;

		// Configure the agent registry: register dynamic tools before the loop runs.
		const agentSetup = (registry: import("services/ObsidianToolRegistry").ObsidianToolRegistry) => {
			// Obsidian Agent mode: register invoke_assistant
			if (this.isObsidianAgent && this.plugin.settings.obsidianAgentSettings?.enabled && this.plugin.obsidianAgent) {
				this.plugin.obsidianAgent.registerTools(registry);
			}

			// Memory: register save_memory whenever MemoryService is available
			if (this.plugin.memoryService) {
				const memSvc = this.plugin.memoryService;
				registry.registerDynamicTool(
					{
						name: "save_memory",
						displayName: "Save memory",
						description:
							"Persist a piece of information to the user's long-term memory store. " +
							"Call this whenever the user says 'remember X', 'save this to memory', " +
							"'keep a note of Y', or otherwise explicitly asks you to retain something " +
							"across conversations. The memory is scoped automatically to the active " +
							"project or assistant — you do not need to specify a path.",
						parameters: {
							type: "object",
							properties: {
								content: {
									type: "string",
									description: "The information to save as a single clear, self-contained sentence.",
								},
								type: {
									type: "string",
									description: "Memory type: 'fact' (default), 'preference', or 'context'.",
									enum: ["fact", "preference", "context"],
								},
							},
							required: ["content"],
						},
						risk: "write",
					},
					async (input) => {
						const { content, type = "fact" } = input as { content: string; type?: string };
						// Build the list of available scopes at call time
						const projId = this.plugin.settings.projectSettings?.activeProjectId;
						const proj = projId ? this.plugin.projectManager?.getProject(projId) : null;
						const asstId = this.plugin.settings.assistantSettings?.activeAssistantId;
						const asst = asstId ? this.plugin.assistantManager?.getAssistant(asstId) : null;

						type ScopeOption = { scope: "global" | "project" | "assistant"; label: string; tag: string; name?: string };
						const availableScopes: ScopeOption[] = [];
						// Use proj.id (folder slug) as the scope name — NOT proj.name (display name)
						if (proj) availableScopes.push({ scope: "project", label: proj.name, tag: "project", name: proj.id });
						// Vault assistants: asst.id is the folder slug
						if (asst) availableScopes.push({ scope: "assistant", label: asst.name ?? asst.id, tag: "assistant", name: asst.id });
						// Obsidian Agent mode counts as an implicit assistant scope
						else if (this.isObsidianAgent) availableScopes.push({ scope: "assistant", label: "Obsidian Agent", tag: "agent", name: "Obsidian Agent" });
						availableScopes.push({ scope: "global", label: "Global memory", tag: "global" });

						// Show scope picker only when there is more than one option
						let selectedScopes: Array<{ scope: "global" | "project" | "assistant"; label: string; name?: string }>;
						if (availableScopes.length > 1) {
							const picked = await this.showMemoryScopeUI(content, availableScopes);
							if (!picked || picked.length === 0) {
								return { success: true, result: "Memory save cancelled." };
							}
							// Map labels back to scope+name
							selectedScopes = picked.map((p) => {
								const opt = availableScopes.find((s) => s.scope === p.scope);
								return { scope: p.scope, label: p.label, name: opt?.name };
							});
						} else {
							// Only global — save directly, no UI
							selectedScopes = [{ scope: "global", label: "global memory" }];
						}

						// Save to each selected scope
						const results: string[] = [];
						for (const { scope, label, name } of selectedScopes) {
							try {
								const filePath = await memSvc.saveDirectly(
									content,
									type as "fact" | "preference" | "context",
									scope,
									name
								);
								results.push(filePath ? `✓ ${label}` : `Already in memory (${label})`);
							} catch (e) {
								results.push(`✗ ${label}: ${getErrorMessage(e)}`);
							}
						}
						return { success: true, result: results.join("\n") };
					}
				);
			}
		};

		const agentLoop = new AgentLoop(
			this.plugin.app,
			permissionMode,
			this.showPermissionUI.bind(this),
			this.plugin.vaultIndexer,
			allowedTools.length > 0 ? allowedTools : undefined,
			disabledTools,
			maxToolCalls,
			agentSetup,
			this.plugin.settings.chatHistoryEnabled ? this.plugin.chatHistory : undefined,
			this.plugin.searxngService,
		);

		const callbacks: AgentCallbacks = {
			onStart: () => {
				this.setDiv(true);
				this.showThinkingAnimation();
			},
			onChunk: (text) => {
				// First chunk: clear the thinking animation
				if (this.previewText === "" && text) {
					this.streamingDiv.empty();
				}
				this.previewText += text;
				this.streamingDiv.textContent = this.previewText;
				this.historyMessages.scroll(0, 9999);
			},
			onThinking: () => {
				// Between tool turns: show thinking animation again; the next
				// onChunk will replace streamingDiv content with accumulated text.
				this.showThinkingAnimation();
			},
			onToolStart: (toolName) => {
				// Show which tool is currently running
				const displayName = toolName.replace(/_/g, " ");
				this.showThinkingAnimation(`Running: ${displayName}`);
			},
			onUsage: (inputTokens, outputTokens) => {
				this.lastTokenUsage = { inputTokens, outputTokens };
			},
			onToolResult: (toolName, input, result) => {
				// Track for RAG sources panel
				if (toolName === "search_vault_semantic") {
					// Extract ### file/path.md headers from the formatted result block
					const paths = extractRagSourcePaths(result);
					for (const p of paths) {
						if (!this.pendingRagSources.includes(p)) this.pendingRagSources.push(p);
					}
				} else if (toolName === "grep_vault") {
					// Extract [[WikiLink]] paths from grep results — format: [[path/without/ext]] (line N):
					const wikiRegex = /\[\[([^\]]+)\]\]/g;
					let m: RegExpExecArray | null;
					while ((m = wikiRegex.exec(result)) !== null) {
						const p = m[1] + ".md";
						if (!this.pendingRagSources.includes(p)) this.pendingRagSources.push(p);
					}
				} else if (toolName === "web_search") {
					// Parse **N. [Title](URL)** links from the formatted result block
					const linkRegex = /\*\*\d+\.\s+\[([^\]]+)\]\((https?:\/\/[^)]+)\)\*\*/g;
					let m: RegExpExecArray | null;
					while ((m = linkRegex.exec(result)) !== null) {
						const [, title, url] = m;
						if (!this.pendingWebSources.find((s) => s.url === url)) {
							this.pendingWebSources.push({ title, url });
						}
					}
				} else if (toolName === "obsidian_read_note" && typeof input.path === "string") {
					// The model explicitly read a note — that note is a source
					if (!this.pendingRagSources.includes(input.path)) {
						this.pendingRagSources.push(input.path);
					}
				} else if (toolName === "invoke_assistant" && typeof input.assistant_id === "string") {
					// Track which assistant was routed to for the routing indicator
					const assistant = this.plugin.assistantManager?.getAssistant(input.assistant_id);
					this.agentRoutedAssistantThisTurn = assistant?.name ?? input.assistant_id;
				}
				// Record the tool call for chat file history
				this.pendingToolCalls.push({ name: toolName, input, result });
			},
		};

		if (modelType === claude) {
			await agentLoop.runAnthropic(
				params,
				this.plugin.settings.claudeAPIKey,
				callbacks,
				this._abortController?.signal
			);
		} else {
			const client = this.createOpenAIClient(modelType);
			await agentLoop.runOpenAICompatible(params, client, callbacks, this._abortController?.signal);
		}

		// Render final markdown
		this.streamingDiv.empty();
		await this.renderMarkdown(this.previewText, this.streamingDiv);

		this.messageStore.addMessage({ role: assistant, content: this.previewText });

		// Commit tool calls for this turn before saving to history
		if (this.pendingToolCalls.length > 0) {
			this.allToolCallsByTurn.set(turnIndex, [...this.pendingToolCalls]);
			this.pendingToolCalls = [];
		}

		// Record which skill was active for this turn (if any)
		if (this.activeSkillId) {
			this.allSkillsByTurn.set(turnIndex, this.activeSkillId);
		}

		const messageContext = {
			...params,
			messages: this.getMessages(),
			modelName,
		} as ChatHistoryItem;
		this.historyPush(messageContext, this.currentVaultContext);
	}

	historyPush(params: HistoryItem, vaultContext?: VaultContext | null) {
		const { modelName, historyIndex, historyFilePath, modelEndpoint } =
			getViewInfo(this.plugin, this.viewType);

		// ── File-based path (chatHistoryEnabled, chat only) ───────────────────
		if (
			this.plugin.settings.chatHistoryEnabled &&
			modelEndpoint !== images
		) {
			this.historyPushToFile(
				params as ChatHistoryItem,
				vaultContext ?? undefined,
				historyFilePath
			).catch((e) =>
				logger.error("[ChatContainer] Failed to save chat file:", e)
			);
			return;
		}

		// ── Legacy array-based path ───────────────────────────────────────────
		if (historyIndex > -1) {
			this.plugin.history.overwriteHistory(
				this.getMessages(),
				historyIndex
			);
			return;
		}

		// This is a brand-new conversation. Assign a stable UUID so other views
		// can look up the same MessageStore in the registry later.
		const conversationId = crypto.randomUUID();
		this.registry.set(conversationId, this.messageStore);

		// Update the FAB header title with the first user message.
		if (this.headerTitleCallback) {
			const firstUserMessage = this.getMessages().find((m) => m.role === "user");
			if (firstUserMessage) {
				this.headerTitleCallback(firstUserMessage.content);
			}
		}

		if (
			modelEndpoint === chat ||
			modelEndpoint === gemini ||
			modelEndpoint === messages ||
			modelEndpoint === claudeCodeEndpoint
		) {
			const chatParams = params as ChatHistoryItem;
			// Add vault context to history if it exists
			if (vaultContext) {
				chatParams.vaultContext = vaultContext;
			}
			this.plugin.history.push({
				...chatParams,
				modelName,
				id: conversationId,
			});
		}
		if (modelEndpoint === images) {
			this.plugin.history.push({
				...(params as ImageHistoryItem),
				modelName,
				id: conversationId,
			});
		}
		const length = this.plugin.settings.promptHistory.length;
		setHistoryIndex(this.plugin, this.viewType, length);
		void this.plugin.saveSettings();
		this.prompt = "";
	}

	/**
	 * Restore the active project from a loaded chat file path + frontmatter.
	 *
	 * Called after loading a conversation from history. Detection order:
	 *   1. File path inside Projects/<id>/chats/ → use that project id
	 *   2. meta.project name → match by name against known projects
	 *   3. Neither → clear active project
	 *
	 * Always calls syncChips() so the chip strip reflects the result.
	 */
	restoreProjectFromChat(filePath: string, metaProjectName?: string): void {
		const projectsFolder = this.plugin.projectsFolder;
		let resolvedId: string | null = null;

		// 1. Try path-based detection (most reliable — survives project renames)
		if (filePath.startsWith(projectsFolder + "/")) {
			const relative = filePath.slice(projectsFolder.length + 1);
			const segments = relative.split("/");
			// Expected: <projectId>/chats/<filename>.md
			if (segments.length >= 3 && segments[1] === "chats") {
				const candidateId = segments[0];
				if (this.plugin.projectManager?.getProject(candidateId)) {
					resolvedId = candidateId;
				}
			}
		}

		// 2. Fall back to name matching from frontmatter
		if (!resolvedId && metaProjectName) {
			const match = this.plugin.projectManager
				?.getProjects()
				.find((p) => p.name === metaProjectName);
			if (match) resolvedId = match.id;
		}

		// Apply — only write settings if the value is actually changing
		const currentId = this.plugin.settings.projectSettings?.activeProjectId ?? null;
		if (currentId !== resolvedId) {
			this.plugin.settings.projectSettings = {
				...this.plugin.settings.projectSettings,
				activeProjectId: resolvedId,
			};
			void this.plugin.saveSettings();
		}

		this.syncChips();
	}

	/**
	 * Set (or clear) the active project, moving the current chat file to the
	 * appropriate folder and patching its frontmatter at the same time.
	 *
	 * - projectId = string  → move file into Projects/<id>/chats/
	 * - projectId = null    → move file back to the default chat history folder
	 *
	 * If no chat file exists yet (new chat not yet saved), only the settings
	 * are updated; the first save will land in the right folder automatically.
	 */
	async setActiveProject(projectId: string | null): Promise<void> {
		// Determine target folder and project display name
		let targetFolder: string;
		let projectName: string | undefined;

		if (projectId) {
			const project = this.plugin.projectManager?.getProject(projectId);
			if (!project) {
				logger.warn(`[ChatContainer] setActiveProject: project not found: ${projectId}`);
				return;
			}
			targetFolder = this.plugin.chatHistory.folderForProject(projectId);
			projectName = project.name;
		} else {
			targetFolder = this.plugin.chatHistory.folder;
			projectName = undefined;
		}

		// Move the existing file if there is one and the target differs
		if (this.currentHistoryFilePath) {
			const currentFile = this.plugin.app.vault.getFileByPath(this.currentHistoryFilePath);
			if (currentFile) {
				// Only move if the file isn't already in the target folder
				const currentFolder = this.currentHistoryFilePath.substring(
					0,
					this.currentHistoryFilePath.lastIndexOf("/")
				);
				if (currentFolder !== targetFolder) {
					try {
						const newPath = await this.plugin.chatHistory.moveToFolder(
							this.currentHistoryFilePath,
							targetFolder,
							projectName
						);
						this.currentHistoryFilePath = newPath;
						setHistoryFilePath(this.plugin, this.viewType, newPath);
					} catch (e) {
						logger.error("[ChatContainer] Failed to move chat file:", e);
					}
				} else {
					// File is already in the right folder — just patch the frontmatter field
					await this.plugin.chatHistory.updateProjectField(
						this.currentHistoryFilePath,
						projectName
					);
				}
			}
		}

		// Persist setting and refresh chip strip
		this.plugin.settings.projectSettings = {
			...this.plugin.settings.projectSettings,
			activeProjectId: projectId,
		};
		await this.plugin.saveSettings();
		this.syncChips();
	}

	/** File-based save path — called when chatHistoryEnabled is true. */
	private async historyPushToFile(
		params: ChatHistoryItem,
		vaultContext: VaultContext | null | undefined,
		_historyFilePath: string | null  // kept for signature compatibility; instance var used instead
	): Promise<void> {
		const messages = this.getMessages();

		if (this.currentHistoryFilePath) {
			// ── Update existing file ──────────────────────────────────────
			await this.plugin.chatHistory.save(
				this.currentHistoryFilePath,
				"", // title unused on update
				messages,
				params,
				vaultContext ?? undefined,
				this.allToolCallsByTurn.size > 0 ? this.allToolCallsByTurn : undefined,
				this.allSkillsByTurn.size > 0 ? this.allSkillsByTurn : undefined,
				undefined, // projectName — unchanged on update
				undefined, // isAgent — unchanged on update
				this.allModelsByTurn.size > 0 ? this.allModelsByTurn : undefined,
				undefined, // saveFolder — unchanged on update
				this.localContextPaths.length > 0 ? this.localContextPaths : undefined
			);
			return;
		}

		// ── New conversation ──────────────────────────────────────────────
		const conversationId = crypto.randomUUID();
		this.registry.set(conversationId, this.messageStore);

		// Show the first user message in the header immediately while the
		// title is being generated in the background.
		if (this.headerTitleCallback) {
			const firstUser = messages.find((m) => m.role === "user");
			if (firstUser) this.headerTitleCallback(firstUser.content);
		}

		// Generate a short title, falling back to word-truncation on failure.
		const title = await this.plugin.chatHistory.generateTitle(
			messages,
			() => this.generateConversationTitle(messages, params)
		);

		// Update header with the real generated title.
		if (this.headerTitleCallback) {
			this.headerTitleCallback(title);
		}

		const activeProjectId = this.plugin.settings.projectSettings?.activeProjectId;
		const activeProject = activeProjectId
			? this.plugin.projectManager?.getProject(activeProjectId)
			: null;

		// New chats for an active project are saved directly into the project's
		// chats sub-folder so they are co-located with the project definition.
		const saveFolder = activeProject
			? this.plugin.chatHistory.folderForProject(activeProjectId!)
			: undefined;

		const filePath = await this.plugin.chatHistory.save(
			null,
			title,
			messages,
			params,
			vaultContext ?? undefined,
			this.allToolCallsByTurn.size > 0 ? this.allToolCallsByTurn : undefined,
			this.allSkillsByTurn.size > 0 ? this.allSkillsByTurn : undefined,
			activeProject?.name,
			this.isObsidianAgent && this.plugin.settings.obsidianAgentSettings?.enabled,
			this.allModelsByTurn.size > 0 ? this.allModelsByTurn : undefined,
			saveFolder,
			this.localContextPaths.length > 0 ? this.localContextPaths : undefined
		);

		this.currentHistoryFilePath = filePath;
		setHistoryFilePath(this.plugin, this.viewType, filePath);
		this.prompt = "";
	}

	/**
	 * Ask the active provider to produce a short conversation title.
	 * Throws on failure so ChatHistory.generateTitle can fall back.
	 */
	private async generateConversationTitle(
		messages: Message[],
		params: ChatHistoryItem
	): Promise<string> {
		const { model, modelType } = getViewInfo(this.plugin, this.viewType);

		const titleRequest: Array<{ role: "user" | "assistant"; content: string }> =
			[
				...messages
					.filter((m) => m.role !== "system")
					.slice(0, 4)
					.map((m) => ({
						role: m.role as "user" | "assistant",
						content: m.content,
					})),
				{
					role: "user" as const,
					content:
						"Generate a very short title for this conversation in 5 words or fewer. Output only the title — no punctuation, no quotes, no explanation.",
				},
			];

		// ── OpenAI / Mistral / Ollama / LM Studio (all OpenAI-compatible) ───
		if (
			modelType === openAI ||
			modelType === mistral ||
			modelType === ollama ||
			modelType === lmStudio
		) {
			const apiKey =
				modelType === openAI
					? this.plugin.settings.openAIAPIKey
					: modelType === mistral
					? this.plugin.settings.mistralAPIKey
					: modelType === lmStudio
					? "lm-studio"
					: "ollama";
			const baseURL =
				modelType === mistral
					? "https://api.mistral.ai/v1"
					: modelType === ollama
					? `${this.plugin.settings.ollamaHost}/v1`
					: modelType === lmStudio
					? `${this.plugin.settings.lmStudioHost}/v1`
					: undefined;

			const client = new OpenAI({
				apiKey,
				baseURL,
				dangerouslyAllowBrowser: true,
			});
			const resp = await client.chat.completions.create({
				model,
				messages: titleRequest,
				max_tokens: 20,
				temperature: 0.3,
			});
			return resp.choices[0]?.message?.content?.trim() ?? "";
		}

		// ── Claude ────────────────────────────────────────────────────────
		if (modelType === claude) {
			const client = createAnthropicClient(this.plugin.settings.claudeAPIKey);
			const resp = await client.messages.create({
				model,
				max_tokens: 20,
				messages: titleRequest,
			});
			const block = resp.content[0];
			return block.type === "text" ? block.text.trim() : "";
		}

		// ── Gemini ────────────────────────────────────────────────────────
		if (modelType === gemini) {
			const client = new GoogleGenAI({
				apiKey: this.plugin.settings.geminiAPIKey,
			});
			const contents = titleRequest.map((m) => ({
				role: m.role === "user" ? "user" : "model",
				parts: [{ text: m.content }],
			}));
			const resp = await client.models.generateContent({ model, contents });
			return resp.text?.trim() ?? "";
		}

		// GPT4All — not worth a separate HTTP call; let the fallback handle it.
		throw new Error(`Title generation not supported for provider: ${modelType}`);
	}

	auto_height(elem: TextAreaComponent, parentElement: Element) {
		const MAX_HEIGHT = 140; // ~5 lines before scrolling
		const ta = elem.inputEl;
		// Collapse height to 0 so scrollHeight accurately reflects content.
		// overflow:hidden must be set before reading scrollHeight so the
		// browser doesn't add a scrollbar gutter that inflates the measurement.
		// Runtime-computed sizing — setCssStyles is the sanctioned API for
		// dynamic values (styles.css owns everything static).
		ta.setCssStyles({ overflowY: "hidden", height: "0px" });
		const contentHeight = ta.scrollHeight;
		if (contentHeight <= MAX_HEIGHT) {
			ta.setCssStyles({ height: `${contentHeight}px`, overflowY: "hidden" });
		} else {
			ta.setCssStyles({ height: `${MAX_HEIGHT}px`, overflowY: "auto" });
		}
		parentElement.scrollTo(0, 9999);
	}

	/** `<vault>/<plugin folder>`, where an old plugin version may have downloaded a Claude Code copy. */
	private claudeCodePluginDir(): string {
		if (!Platform.isDesktop) return "";
		const vaultPath = (this.plugin.app.vault.adapter as unknown as AdapterWithBasePath).basePath ?? "";
		// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require behind the Platform.isDesktop guard
		return (require("path") as typeof import("path")).join(vaultPath, this.plugin.manifest.dir ?? "");
	}

	private claudeCodeSearchStarted = false;

	/**
	 * Whether the user's own Claude Code is known to be installed. The menu can't wait for a search,
	 * so the first call starts one in the background and refreshes the model menu when it finds one.
	 */
	private claudeCodeAvailable(): boolean {
		if (isClaudeCodeKnownInstalled()) return true;
		if (!Platform.isDesktop || this.claudeCodeSearchStarted) return false;
		this.claudeCodeSearchStarted = true;
		void getClaudeCodeStatus(this.claudeCodePluginDir(), this.plugin.settings.claudeCodePath ?? "").then((status) => {
			if (status.kind === "installed") this.syncModelDropdown();
		});
		return false;
	}

	/** Returns true if the user has configured at least one model provider. */
	private hasAnyModelConfigured(): boolean {
		const s = this.plugin.settings;
		return !!(
			s.openAIAPIKey?.trim() ||
			s.claudeAPIKey?.trim() ||
			s.claudeCodeOAuthToken?.trim() ||
			isClaudeCodeKnownInstalled() ||
			s.geminiAPIKey?.trim() ||
			s.mistralAPIKey?.trim() ||
			(s.ollamaModels?.length ?? 0) > 0 ||
			(s.lmStudioModels?.length ?? 0) > 0
		);
	}

	displayNoChatView(parentElement: Element) {
		parentElement.addClass("llm-justify-content-center");
		parentElement.addClass("center-llmgal");

		const llmGal = parentElement.createDiv();
		llmGal.addClass("llm-icon-wrapper");
		llmGal.addClass("llm-icon-new-chat");

		const selectedAvatar = this.plugin.settings.emptyChatAvatar || "llm-gal";
		const svgString = avatarSvgs[selectedAvatar] || defaultLogo;
		const parser = new DOMParser();
		const svgDoc = parser.parseFromString(svgString, "image/svg+xml");
		const svgElement = svgDoc.documentElement;

		llmGal.appendChild(svgElement);

		// If no model is configured yet, show a setup nudge below the avatar.
		if (!this.hasAnyModelConfigured()) {
			const hint = (parentElement as HTMLElement).createDiv({ cls: "llm-setup-hint" });
			hint.createEl("p", {
				cls: "llm-setup-hint-text",
				text: "Add a model to get started.",
			});
			const btn = hint.createEl("button", {
				cls: "mod-cta llm-setup-hint-button",
				text: "Open Settings",
			});
			btn.addEventListener("click", () => {
				const { setting } = this.plugin.app as unknown as AppWithSetting;
				setting.open();
				setting.openTabById(this.plugin.manifest.id);
			});
		}
	}

	// ── Chat Details panel integration ───────────────────────────────────────

	/**
	 * Push the current live state (model/assistant, memories, context files) to
	 * the ChatDetailsView if it is open. Called from syncChips(), syncModelDropdown(),
	 * and after memory recall. Safe to call when the panel is closed (no-op).
	 * Public so Widget.loadChatFile() can push after updating model settings.
	 */
	pushChatDetailsState() {
		const settingType = getSettingType(this.viewType);
		const contextSettings = this.plugin.settings[settingType].contextSettings;

		// ── Model / assistant ──────────────────────────────────────────────
		const activeAssistantId = this.plugin.settings.assistantSettings?.activeAssistantId ?? null;
		const assistant = activeAssistantId
			? (this.plugin.assistantManager?.getAssistant(activeAssistantId) ?? null)
			: null;
		const viewInfo = getViewInfo(this.plugin, this.viewType);
		let modelLabel: string;
		if (this.isObsidianAgent && this.plugin.settings.obsidianAgentSettings?.enabled) {
			modelLabel = "Obsidian Agent";
		} else {
			modelLabel = assistant?.name ?? viewInfo.modelName ?? "";
		}

		// ── Project ────────────────────────────────────────────────────────
		const activeProjectId = this.plugin.settings.projectSettings?.activeProjectId ?? null;
		const project = activeProjectId
			? (this.plugin.projectManager?.getProject(activeProjectId) ?? null)
			: null;

		// ── Context files ─────────────────────────────────────────────────
		const contextFiles: { name: string; path: string }[] = [];
		if (this.plugin.settings.enableFileContext) {
			if (this.useActiveFileContext && this.activeFileForChip) {
				contextFiles.push(this.activeFileForChip);
			}
			for (const filePath of contextSettings.selectedFiles) {
				contextFiles.push({
					name: filePath.split("/").pop() || filePath,
					path: filePath,
				});
			}
		}
		// Pinned project notes are also context
		if (project?.pinnedNotes) {
			for (const notePath of project.pinnedNotes) {
				const { displayName, file } = this.resolvePinnedNote(notePath);
				const resolvedPath = file?.path ?? notePath;
				if (!contextFiles.some((f) => f.path === resolvedPath)) {
					contextFiles.push({ name: displayName, path: resolvedPath });
				}
			}
		}

		// ── Guidance files ────────────────────────────────────────────────
		const guidanceFiles: { name: string; path: string; icon: string }[] = [];

		// AGENTS.md — global instructions, always injected when configured
		const agentsFilePath = this.plugin.settings.agentsFilePath?.trim();
		if (agentsFilePath) {
			const agentsAbstract = this.plugin.app.vault.getAbstractFileByPath(agentsFilePath);
			if (agentsAbstract instanceof TFile) {
				guidanceFiles.push({
					name: agentsAbstract.basename,
					path: agentsAbstract.path,
					icon: "book-open",
				});
			}
		}

		// OBSIDIAN-AGENT.md — agent-specific guidance, injected only when agent is active
		if (this.isObsidianAgent && this.plugin.settings.obsidianAgentSettings?.enabled) {
			const agentGuidancePath = this.plugin.settings.obsidianAgentSettings.agentGuidanceFile?.trim();
			if (agentGuidancePath) {
				const agentGuidanceAbstract = this.plugin.app.vault.getAbstractFileByPath(agentGuidancePath);
				if (agentGuidanceAbstract instanceof TFile) {
					guidanceFiles.push({
						name: agentGuidanceAbstract.basename,
						path: agentGuidanceAbstract.path,
						icon: "scroll-text",
					});
				}
			}
		}

		const projectsFolder = this.plugin.projectsFolder ?? "";
		const state = {
			modelLabel,
			isAssistant: !!assistant,
			assistantId: assistant?.id ?? null,
			projectName: project?.name ?? null,
			activeProject: project
				? {
						id: project.id,
						name: project.name,
						filePath: project.filePath,
						folderPath: `${projectsFolder}/${project.id}`,
				  }
				: null,
			recalledMemories: [...this.lastRecalledMemories],
			contextFiles,
			guidanceFiles,
		};

		// Update the detached right-sidebar panel if one is open
		const detailsView = this.plugin.getChatDetailsView?.();
		detailsView?.updateState(state);

		// Render into the inline widget sidebar (always, regardless of visibility —
		// content stays current so it's ready the moment the user opens the panel)
		if (this.detailsSidebarEl) {
			renderChatDetailsInto(
				this.detailsSidebarEl,
				state,
				this.plugin.app,
				this.plugin.settings.memorySettings?.enabled ?? false
			);
		}
	}

	/** Rebuild the chip strip from current state (active file + additional files + pinned project notes). */
	syncChips() {
		// Always push details state first — this reads from settings/memory, not the DOM,
		// so it works regardless of whether chipContainer is built yet (FAB, modal, etc.)
		this.pushChatDetailsState();

		if (!this.chipContainer) return;
		const settingType = getSettingType(this.viewType);
		const contextSettings = this.plugin.settings[settingType].contextSettings;

		this.chipContainer.empty();

		// Resolve active project pinned notes (always shown, regardless of file context toggle)
		const activeProjectId = this.plugin.settings.projectSettings?.activeProjectId;
		const activeProject = activeProjectId
			? this.plugin.projectManager?.getProject(activeProjectId)
			: null;
		const pinnedNotes = activeProject?.pinnedNotes ?? [];

		// File context chips require file context to be enabled
		const hasActiveFile = this.plugin.settings.enableFileContext && this.useActiveFileContext && this.activeFileForChip;
		const hasAdditional = this.plugin.settings.enableFileContext && contextSettings.selectedFiles.length > 0;
		const hasPinned = pinnedNotes.length > 0;
		const hasProject = !!activeProject;
		const hasLocalPaths = this.localContextPaths.length > 0;

		if (!hasActiveFile && !hasAdditional && !hasPinned && !hasProject && !hasLocalPaths) {
			this.chipContainer.addClass("llm-hidden");
			return;
		}

		this.chipContainer.removeClass("llm-hidden");

		// Project chip — icon-only at rest, name revealed on hover
		if (hasProject && activeProject) {
			void this.buildProjectChip(this.chipContainer, activeProject.name, () => {
				void this.setActiveProject(null);
			});
		}

		// Pinned project notes
		for (const notePath of pinnedNotes) {
			const { displayName, file } = this.resolvePinnedNote(notePath);
			this.buildPinnedChip(this.chipContainer, displayName, file);
		}

		// File context chips (only when enabled)
		if (this.plugin.settings.enableFileContext) {
			if (hasActiveFile) {
				this.buildChip(this.chipContainer, this.activeFileForChip!.name, () => {
					this.useActiveFileContext = false;
					this.activeFileForChip = null;
					this.scanButton?.buttonEl.removeClass("is-active");
					this.syncChips();
				});
			}

			for (const filePath of [...contextSettings.selectedFiles]) {
				const fileName = filePath.split("/").pop() || filePath;
				this.buildChip(this.chipContainer, fileName, () => {
					contextSettings.selectedFiles = contextSettings.selectedFiles.filter(
						(f) => f !== filePath
					);
					void this.plugin.saveSettings();
					this.syncChips();
				});
			}
		}

		// Local filesystem path chips (from /attach slash command)
		for (const entry of [...this.localContextPaths]) {
			const chip = this.buildChip(this.chipContainer, entry.label, () => {
				this.localContextPaths = this.localContextPaths.filter((p) => p.absPath !== entry.absPath);
				this.syncChips();
			});
			// Swap the file icon for a folder icon when the entry is a directory
			if (entry.isDir) {
				const iconEl = chip.querySelector<HTMLElement>(".llm-context-chip-icon");
				if (iconEl) setIcon(iconEl, "folder");
			}
		}
	}

	/**
	 * Returns the active markdown file, but only when the active Obsidian leaf
	 * is a real markdown/file view — not the LLM widget itself.
	 *
	 * `app.workspace.getActiveFile()` returns the last markdown file Obsidian
	 * tracked even when a plugin view (our widget) is the current leaf, producing
	 * a stale result. Checking the active leaf's view type prevents that.
	 */
	private getActiveMarkdownFile(): import("obsidian").TFile | null {
		// Use getActiveViewOfType so we only return a file when a markdown editor
		// is genuinely the active view. Checking activeLeaf?.getViewType() against
		// TAB_VIEW_TYPE was insufficient: when the FAB popover has focus,
		// workspace.activeLeaf is null, causing the TAB_VIEW_TYPE guard to miss
		// and getActiveFile() to return the last-tracked markdown file even though
		// no markdown view is active.
		const markdownView = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
		return markdownView?.file ?? null;
	}

	private buildChip(
		container: HTMLElement,
		name: string,
		onRemove: () => void
	): HTMLElement {
		const chip = container.createDiv({ cls: "llm-context-chip" });
		const fileIcon = chip.createSpan({ cls: "llm-context-chip-icon" });
		setIcon(fileIcon, "file-text");
		chip.createSpan({ text: name, cls: "llm-context-chip-name" });
		const removeBtn = chip.createSpan({
			text: "×",
			cls: "llm-context-chip-remove",
		});
		removeBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			onRemove();
		});
		return chip;
	}

	/**
	 * Build the project chip. Shows only the box icon at rest; the project name
	 * (and remove button) are revealed on hover via a CSS max-width transition.
	 */
	private buildProjectChip(container: HTMLElement, name: string, onRemove: () => void): HTMLElement {
		const chip = container.createDiv({ cls: "llm-context-chip llm-project-chip" });
		const iconEl = chip.createSpan({ cls: "llm-context-chip-icon" });
		setIcon(iconEl, "box");
		chip.createSpan({ text: name, cls: "llm-context-chip-name llm-project-chip-name" });
		const removeBtn = chip.createSpan({ text: "×", cls: "llm-context-chip-remove" });
		removeBtn.addEventListener("click", (e) => {
			e.stopPropagation();
			onRemove();
		});
		return chip;
	}

	/** Build a non-removable pinned-note chip (for project pinned notes). */
	private buildPinnedChip(container: HTMLElement, name: string, file: TFile | null): HTMLElement {
		const chip = container.createDiv({ cls: "llm-context-chip llm-context-chip--pinned" });
		const pinIcon = chip.createSpan({ cls: "llm-context-chip-icon" });
		setIcon(pinIcon, "pin");
		chip.createSpan({ text: name, cls: "llm-context-chip-name" });
		if (file) {
			chip.addClass("llm-context-chip--clickable");
			chip.addEventListener("click", () => {
				void this.plugin.app.workspace.getLeaf(false).openFile(file);
			});
		}
		return chip;
	}

	/**
	 * Resolve a pinned note path (plain path or wikilink like [[Note Name]]) to
	 * a display name (no brackets, no .md extension) and the TFile if found.
	 */
	private resolvePinnedNote(notePath: string): { displayName: string; file: TFile | null } {
		// Strip surrounding quotes that YAML parsers may leave (e.g. "[[Note]]" → [[Note]])
		notePath = notePath.replace(/^["']|["']$/g, "").trim();
		const isWikilink = notePath.startsWith("[[") && notePath.endsWith("]]");
		if (isWikilink) {
			const linkText = notePath.slice(2, -2).split("|")[0].trim(); // handle [[Note|Alias]]
			const file = this.plugin.app.metadataCache.getFirstLinkpathDest(linkText, "") ?? null;
			return { displayName: linkText, file };
		}
		const file = this.plugin.app.vault.getAbstractFileByPath(notePath);
		const displayName = notePath.split("/").pop()?.replace(/\.md$/i, "") || notePath;
		return { displayName, file: file instanceof TFile ? file : null };
	}

	/**
	 * Read each pinned note from the vault and return a formatted context block,
	 * or null if there are no pinned notes or they are all unreadable.
	 */
	private async buildPinnedNotesContext(paths: string[]): Promise<string | null> {
		if (!paths || paths.length === 0) return null;

		const blocks: string[] = [];
		for (const notePath of paths) {
			try {
				const { displayName, file } = this.resolvePinnedNote(notePath);
				if (!file) {
					logger.warn(`[Projects] Pinned note not found: ${notePath}`);
					continue;
				}
				const content = await this.plugin.app.vault.read(file);
				blocks.push(`### ${displayName}\nPath: \`${file.path}\`\n\n${content}`);
			} catch (e) {
				logger.warn(`[Projects] Failed to read pinned note ${notePath}:`, e);
			}
		}

		if (blocks.length === 0) return null;
		return `# Pinned Project Notes\n\n${blocks.join("\n\n---\n\n")}`;
	}

	async generateChatContainer(parentElement: Element, header: Header) {
		// If we are working with assistants, then we need a valid openAi API key.
		// If we are working with claude, then we need a valid claude key.
		// If we are working with a local model, then we only need to be able to perform a health check against
		// that model.
		this.messageStore.setMessages([]);
		this.historyMessages = parentElement.createDiv();
		this.historyMessages.className =
			classNames[this.viewType]["messages-div"];
		if (this.getMessages().length === 0) {
			this.displayNoChatView(this.historyMessages);
		}

		// Outer prompt container — a flex-column card with border
		const promptContainer = parentElement.createDiv();
		promptContainer.addClass(classNames[this.viewType]["prompt-container"]);

		// Chip strip — shown for all view types; scan button only for FAB/Modal
		this.chipContainer = promptContainer.createDiv();
		this.chipContainer.addClass("llm-context-chip-container");
		this.chipContainer.addClass("llm-hidden");

		// Input area (textarea only — skill prefix is inserted as inline text)
		const inputSection = promptContainer.createDiv();
		inputSection.addClass("llm-input-section");

		// Wrapper for the textarea + mirror overlay (accent-colored skill prefix).
		const promptWrapper = inputSection.createDiv();
		promptWrapper.addClass("llm-prompt-wrapper");

		// Mirror div — overlays the textarea with styled text. pointer-events:none
		// keeps it invisible to mouse/keyboard so the real textarea handles all input.
		const mirrorDiv = promptWrapper.createDiv();
		mirrorDiv.addClass("llm-input-mirror");
		mirrorDiv.addClass("llm-hidden");

		const promptField = new TextAreaComponent(promptWrapper);
		promptField.inputEl.className = classNames[this.viewType]["text-area"];
		promptField.inputEl.id = "chat-prompt-text-area";
		promptField.inputEl.tabIndex = 0;
		promptContainer.addEventListener("input", () => {
			this.auto_height(promptField, parentElement);
		});

		// Slash command picker menu — mounted on activeDocument.body with position:fixed
		// so it is never clipped by overflow:hidden/auto on any ancestor container.
		// Each ChatContainer instance manages only its own menu via this.slashMenuEl,
		// so other views' menus are not accidentally removed.
		this.slashMenuEl?.remove();
		this.slashMenuEl = activeDocument.body.createDiv({ cls: "llm-slash-menu" });
		const slashMenu = this.slashMenuEl;
		slashMenu.addClass("llm-hidden");
		let slashMenuIndex = 0;
		let slashMenuSkills: ParsedSkill[] = [];

		// Position the menu just above the prompt container using fixed coords.
		// Use requestAnimationFrame so the browser has laid out the menu content
		// and offsetHeight is accurate before we compute the top position.
		const positionSlashMenu = () => {
			window.requestAnimationFrame(() => {
				const rect = (promptContainer as HTMLElement).getBoundingClientRect();
				const menuH = slashMenu.offsetHeight;
				const gap = 6;
				const topAbove = rect.top - menuH - gap;
				if (topAbove >= 0) {
					slashMenu.setCssStyles({ left: `${rect.left}px`, top: `${topAbove}px`, bottom: "" });
				} else {
					// Not enough room above — position below the prompt container instead
					slashMenu.setCssStyles({ left: `${rect.left}px`, top: `${rect.bottom + gap}px`, bottom: "" });
				}
			});
		};

		const repositionHandler = () => {
			if (!slashMenu.hasClass("llm-hidden")) positionSlashMenu();
		};
		window.addEventListener("resize", repositionHandler);

		// Clean up the body-mounted menu if the prompt container leaves the DOM.
		const cleanupObserver = new MutationObserver(() => {
			if (!activeDocument.contains(promptContainer)) {
				slashMenu.remove();
				window.removeEventListener("resize", repositionHandler);
				cleanupObserver.disconnect();
			}
		});
		cleanupObserver.observe(activeDocument.body, { childList: true, subtree: false });

		// "Attach local path" is a built-in slash command that opens the OS file picker.
		// It matches /attach (and any prefix like /att, /a, /).
		const LOCAL_PATH_COMMAND = { id: "attach", name: "Attach local file or folder", description: "Open your file system to pick a file or folder to add as context" };
		const localPathMatchesQuery = (query: string) => LOCAL_PATH_COMMAND.id.startsWith(query) || LOCAL_PATH_COMMAND.name.toLowerCase().startsWith(query);

		const renderSlashMenu = (skills: ParsedSkill[], query: string) => {
			slashMenu.empty();
			slashMenuSkills = skills;
			// Total items = local-path entry (if visible) + skills
			const showLocalPath = localPathMatchesQuery(query);
			// Index mapping: 0 = local path item (if shown), then skills
			slashMenuIndex = 0;
			const totalItems = (showLocalPath ? 1 : 0) + skills.length;
			if (totalItems === 0) { slashMenu.addClass("llm-hidden"); return; }

			if (showLocalPath) {
				if (skills.length > 0) {
					slashMenu.createDiv({ cls: "llm-slash-menu-header", text: "Actions" });
				}
				const item = slashMenu.createDiv({ cls: "llm-slash-menu-item llm-slash-menu-item-selected" });
				const iconEl = item.createSpan({ cls: "llm-slash-menu-item-icon" });
				setIcon(iconEl, "folder-open");
				const textEl = item.createDiv({ cls: "llm-slash-menu-item-text" });
				const nameRow = textEl.createDiv({ cls: "llm-slash-menu-item-name-row" });
				nameRow.createSpan({ cls: "llm-slash-menu-item-name", text: LOCAL_PATH_COMMAND.name });
				textEl.createDiv({ cls: "llm-slash-menu-item-desc", text: LOCAL_PATH_COMMAND.description });
				item.addEventListener("mousedown", (e: MouseEvent) => {
					e.preventDefault();
					selectLocalPathFromMenu();
				});
			}

			if (skills.length > 0) {
				slashMenu.createDiv({ cls: "llm-slash-menu-header", text: "Skills" });
			}

			for (let i = 0; i < skills.length; i++) {
				const skill = skills[i];
				const globalIdx = (showLocalPath ? 1 : 0) + i;
				const item = slashMenu.createDiv({ cls: "llm-slash-menu-item" });
				if (!showLocalPath && i === 0) item.addClass("llm-slash-menu-item-selected");

				const iconEl = item.createSpan({ cls: "llm-slash-menu-item-icon" });
				setIcon(iconEl, "scroll-text");

				const textEl = item.createDiv({ cls: "llm-slash-menu-item-text" });

				// Name + optional argument hint on the same line
				const nameRow = textEl.createDiv({ cls: "llm-slash-menu-item-name-row" });
				nameRow.createSpan({ cls: "llm-slash-menu-item-name", text: skill.name });
				if (skill.argumentHint) {
					nameRow.createSpan({
						cls: "llm-slash-menu-item-hint",
						text: " " + skill.argumentHint,
					});
				}

				if (skill.description) {
					textEl.createDiv({ cls: "llm-slash-menu-item-desc", text: skill.description });
				}

				// Edit button — opens the SKILL.md file in Obsidian
				const editBtn = item.createSpan({ cls: "llm-slash-menu-item-edit" });
				setIcon(editBtn, "pencil");
				editBtn.setAttr("aria-label", "Edit skill");
				editBtn.addEventListener("mousedown", (e: MouseEvent) => {
					e.preventDefault();
					e.stopPropagation();
					hideSlashMenu();
					const file = this.plugin.app.vault.getAbstractFileByPath(skill.filePath);
					if (file instanceof TFile) {
						void this.plugin.app.workspace.getLeaf(false).openFile(file);
					}
				});

				item.addEventListener("mousedown", (e: MouseEvent) => {
					e.preventDefault(); // keep textarea focused
					selectSkillFromMenu(skill);
				});

				// Store globalIdx on the element so updateSlashMenuHighlight can compare
				item.dataset.menuIndex = String(globalIdx);
			}

			slashMenu.removeClass("llm-hidden");
			positionSlashMenu();
		};

		const selectLocalPathFromMenu = () => {
			if (!Platform.isDesktop) {
				return void new Notice("/attach is only available in Obsidian Desktop.");
			}
			hideSlashMenu();
			// Clear the typed /attach prefix from the input so the user can keep typing
			const raw = promptField.getValue();
			const cleaned = raw.replace(/^\/[a-zA-Z0-9_-]*\s*/, "");
			promptField.setValue(cleaned);
			this.prompt = cleaned;
			syncMirror(cleaned);
			updateSendButton(cleaned);
			promptField.inputEl.focus();

			// Open native OS file/folder picker via Electron
			try {
				// eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron module; desktop-only lazy require behind the function-start Platform.isDesktop guard (no @types/electron by design)
				const { remote } = require("electron");
				// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require behind the function-start Platform.isDesktop guard
				const nodePath = require("path") as typeof import("path");
				const lastDir = this.plugin.settings.lastLocalPickerDirectory || undefined;
				remote.dialog.showOpenDialog({
					title: "Attach file or folder",
					defaultPath: lastDir,
					buttonLabel: "Attach",
					properties: ["openFile", "openDirectory", "showHiddenFiles"],
				}).then((result: { canceled: boolean; filePaths: string[] }) => {
					if (result.canceled || result.filePaths.length === 0) return;
					const absPath = result.filePaths[0];

					// Persist last-used directory
					// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require behind the function-start Platform.isDesktop guard
					const nodeFs = require("fs") as typeof import("fs");
					const isDir = nodeFs.statSync(absPath).isDirectory();
					this.plugin.settings.lastLocalPickerDirectory = isDir ? absPath : nodePath.dirname(absPath);
					void this.plugin.saveSettings();

					const label = nodePath.basename(absPath);
					// Avoid duplicates
					if (this.localContextPaths.some((p) => p.absPath === absPath)) return;
					this.localContextPaths.push({ label, absPath, isDir });
					this.syncChips();
				}).catch((err: Error) => {
					logger.error("[LLM] File picker error:", err);
				});
			} catch (err) {
				logger.error("[LLM] Electron dialog unavailable:", err);
			}
		};

		const hideSlashMenu = () => {
			slashMenu.addClass("llm-hidden");
			slashMenuSkills = [];
			slashMenuIndex = 0;
		};

		const updateSlashMenuHighlight = () => {
			const items = slashMenu.querySelectorAll<HTMLElement>(".llm-slash-menu-item");
			items.forEach((el, i) => {
				el.toggleClass("llm-slash-menu-item-selected", i === slashMenuIndex);
				if (i === slashMenuIndex) el.scrollIntoView({ block: "nearest" });
			});
		};

		// Returns total items currently rendered in the slash menu
		const slashMenuTotalItems = () => slashMenu.querySelectorAll<HTMLElement>(".llm-slash-menu-item").length;

		const selectCurrentSlashMenuItem = () => {
			const items = slashMenu.querySelectorAll<HTMLElement>(".llm-slash-menu-item");
			const selectedEl = items[slashMenuIndex];
			if (!selectedEl) return;
			// Local path item has no data-menu-index; skill items do
			if (selectedEl.dataset.menuIndex === undefined) {
				selectLocalPathFromMenu();
			} else {
				const skillIdx = parseInt(selectedEl.dataset.menuIndex, 10) - (items[0]?.dataset.menuIndex === undefined ? 1 : 0);
				if (slashMenuSkills[skillIdx]) selectSkillFromMenu(slashMenuSkills[skillIdx]);
			}
		};

		const selectSkillFromMenu = (skill: ParsedSkill) => {
			// Replace any typed slash prefix with "/skill-id " as inline text,
			// preserving any content typed after the slash query.
			const raw = promptField.getValue();
			const after = raw.replace(/^\/[a-zA-Z0-9_-]*\s*/, "");
			const newVal = `/${skill.id} ${after}`;
			promptField.setValue(newVal);
			this.prompt = newVal;
			syncMirror(newVal);
			// updateSendButton is defined later in this closure — safe to call at runtime
			updateSendButton(newVal);
			hideSlashMenu();
			promptField.inputEl.focus();
			// Place cursor right after the inserted "/skill-id " prefix
			const cursorPos = skill.id.length + 2;
			promptField.inputEl.setSelectionRange(cursorPos, cursorPos);
		};

		// Mirror overlay — renders the skill prefix in accent color.
		// When active: mirror is shown, textarea text is made transparent so only
		// the mirror is visible, but the real textarea still handles all input/focus.
		const syncMirror = (value: string) => {
			// Match a leading "/skill-id " (slash + alphanumeric/dash/underscore + space)
			const match = value.match(/^(\/[a-zA-Z0-9_-]+ )([\s\S]*)$/);
			if (match) {
				const prefix = match[1];
				const rest = match[2];
				mirrorDiv.empty();
				const prefixSpan = mirrorDiv.createSpan({ cls: "llm-skill-prefix" });
				prefixSpan.textContent = prefix;
				const restSpan = mirrorDiv.createSpan({ cls: "llm-mirror-rest" });
				restSpan.textContent = rest;
				// Trailing sentinel keeps last-line height correct when rest ends in \n
				mirrorDiv.createSpan().textContent = "​";
				mirrorDiv.removeClass("llm-hidden");
				promptField.inputEl.addClass("llm-input-with-mirror");
				// Keep mirror scroll in sync
				mirrorDiv.scrollTop = promptField.inputEl.scrollTop;
			} else {
				mirrorDiv.addClass("llm-hidden");
				promptField.inputEl.removeClass("llm-input-with-mirror");
			}
		};

		// Sync mirror scroll whenever the textarea scrolls
		promptField.inputEl.addEventListener("scroll", () => {
			if (!mirrorDiv.hasClass("llm-hidden")) {
				mirrorDiv.scrollTop = promptField.inputEl.scrollTop;
			}
		});

		// Bottom toolbar: model selector (left) + send button (right)
		const toolbarSection = promptContainer.createDiv();
		toolbarSection.addClass("llm-input-toolbar");

		// Combined model + assistant dropdown
		const settingType = getSettingType(this.viewType);
		const viewSettings = this.plugin.settings[settingType];
		this.modelDropdown = new DropdownComponent(toolbarSection);
		const modelDropdown = this.modelDropdown;
		modelDropdown.selectEl.addClass("llm-model-select");

		// ── Models optgroup ───────────────────────────────────────────────────
		const modelsGroup = activeDocument.createElement("optgroup");
		modelsGroup.label = "Models";
		const { openAIAPIKey, claudeAPIKey, geminiAPIKey, mistralAPIKey } = this.plugin.settings;
		for (const modelDisplayName of Object.keys(models)) {
			const type = models[modelDisplayName].type;
			// Local providers: always show
			if (type === ollama || type === lmStudio) {
				const opt = activeDocument.createElement("option");
				opt.value = models[modelDisplayName].model;
				opt.text = modelDisplayName;
				modelsGroup.appendChild(opt);
				continue;
			}
			// GPT4All: only show if the model file exists locally
			if (type === GPT4All) {
				const gpt4AllPath = getGpt4AllPath(this.plugin);
				const fullPath = `${gpt4AllPath}/${models[modelDisplayName].model}`;
				if (this.plugin.fileSystem.existsSync(fullPath)) {
					const opt = activeDocument.createElement("option");
					opt.value = models[modelDisplayName].model;
					opt.text = modelDisplayName;
					modelsGroup.appendChild(opt);
				}
				continue;
			}
			// Cloud providers: only show if an API key has been entered
			if (type === openAI && !openAIAPIKey) continue;
			// Claude Code needs the desktop-only runtime SDK — a desktop-selected
			// model can still sync in via data.json, but never offer it on mobile.
			if (type === claudeCode && !Platform.isDesktop) continue;
			if (type === claude && !claudeAPIKey) continue;
			// Claude Code needs either the plugin's OAuth token or a Claude Code that is installed (and so
			// signed in on this computer). Not the Anthropic API key.
			if (type === claudeCode && !this.plugin.settings.claudeCodeOAuthToken?.trim() && !this.claudeCodeAvailable()) continue;
			if (type === gemini && !geminiAPIKey) continue;
			if (type === mistral && !mistralAPIKey) continue;
			const opt = activeDocument.createElement("option");
			opt.value = models[modelDisplayName].model;
			opt.text = modelDisplayName;
			modelsGroup.appendChild(opt);
		}
		modelDropdown.selectEl.appendChild(modelsGroup);

		// ── Assistants optgroup ──────────────────────────────────────────────
		// Includes the built-in "Obsidian Agent" entry (pinned at top) when enabled.
		const buildAssistantsGroup = (): HTMLOptGroupElement => {
			const group = activeDocument.createElement("optgroup");
			group.label = "Assistants";
			// Built-in agent entry — pinned first
			if (this.plugin.settings.obsidianAgentSettings?.enabled) {
				const agentOpt = activeDocument.createElement("option");
				agentOpt.value = "agent:obsidian";
				agentOpt.text = "Obsidian Agent";
				group.appendChild(agentOpt);
			}
			const assistants = this.plugin.assistantManager?.getAssistants() ?? [];
			for (const assistant of assistants) {
				const opt = activeDocument.createElement("option");
				opt.value = `assistant:${assistant.id}`;
				opt.text = assistant.name;
				group.appendChild(opt);
			}
			return group;
		};
		const agentEnabled = this.plugin.settings.obsidianAgentSettings?.enabled;
		const userAssistants = this.plugin.assistantManager?.getAssistants() ?? [];
		this.assistantsOptGroup = buildAssistantsGroup();
		if (agentEnabled || userAssistants.length > 0) {
			modelDropdown.selectEl.appendChild(this.assistantsOptGroup);
		}

		// Set initial value — agent mode takes highest priority, then active assistant, then model
		const initAssistantId = this.plugin.settings.assistantSettings?.activeAssistantId;
		if (this.isObsidianAgent && this.plugin.settings.obsidianAgentSettings?.enabled) {
			modelDropdown.selectEl.value = "agent:obsidian";
			// Apply the agent's default model on init if one is configured and not
			// already active. This covers FAB/StatusBar popover creation where
			// isObsidianAgent is set before generateChatContainer runs, so the
			// onChange("agent:obsidian") branch never fires.
			const agentDefaultModel = this.plugin.settings.obsidianAgentSettings?.defaultModel;
			if (agentDefaultModel && modelNames[agentDefaultModel] && viewSettings.model !== agentDefaultModel) {
				const name = modelNames[agentDefaultModel];
				viewSettings.model = agentDefaultModel;
				viewSettings.modelName = name;
				viewSettings.modelType = models[name].type;
				viewSettings.endpointURL = models[name].url;
				viewSettings.modelEndpoint = models[name].endpoint;
				void this.plugin.saveSettings();
			}
		} else if (initAssistantId) {
			modelDropdown.selectEl.value = `assistant:${initAssistantId}`;
		} else {
			modelDropdown.selectEl.value = viewSettings.model;
		}
		// Resize after layout so computed font styles are available.
		window.requestAnimationFrame(() => this.resizeModelDropdown());

		// Single unified onChange — handles assistant selection, plain model
		// selection, AND vault-search visibility in one place so there is never
		// a second .onChange() call that could silently replace this one.
		let syncVaultSearchVisibility: ((modelType: string) => void) | null = null;

		modelDropdown.onChange((change) => {
			if (change === "agent:obsidian") {
				// ── Obsidian Agent selected ───────────────────────────────────
				this.isObsidianAgent = true;
				// Clear any active assistant
				if (this.plugin.settings.assistantSettings?.activeAssistantId) {
					this.plugin.settings.assistantSettings = {
						...this.plugin.settings.assistantSettings,
						activeAssistantId: null,
					};
				}
				// Apply the agent's default model if one is configured
				const agentDefaultModel = this.plugin.settings.obsidianAgentSettings?.defaultModel;
				if (agentDefaultModel && modelNames[agentDefaultModel]) {
					const name = modelNames[agentDefaultModel];
					viewSettings.model = agentDefaultModel;
					viewSettings.modelName = name;
					viewSettings.modelType = models[name].type;
					viewSettings.endpointURL = models[name].url;
					viewSettings.modelEndpoint = models[name].endpoint;
					syncVaultSearchVisibility?.(models[name].type);
				}
				void this.plugin.saveSettings();
				// Start a fresh conversation in agent mode
				header.setTitle("");
				header.showTitle();
				this.newChat();
				this.resetMessages();
				setHistoryIndex(this.plugin, this.viewType);
				this.plugin.settings.currentIndex = -1;
				void this.plugin.saveSettings();
			} else if (change.startsWith("assistant:")) {
				// ── Assistant selected ────────────────────────────────────────
				this.isObsidianAgent = false;
				const assistantId = change.slice("assistant:".length);
				const assistant = this.plugin.assistantManager?.getAssistant(assistantId);
				if (!assistant) return;

				this.plugin.settings.assistantSettings = {
					...this.plugin.settings.assistantSettings,
					activeAssistantId: assistantId,
				};

				// Auto-switch to the assistant's preferred model if one is configured
				if (assistant.preferredModel && modelNames[assistant.preferredModel]) {
					const preferredName = modelNames[assistant.preferredModel];
					viewSettings.model = assistant.preferredModel;
					viewSettings.modelName = preferredName;
					viewSettings.modelType = models[preferredName].type;
					viewSettings.endpointURL = models[preferredName].url;
					viewSettings.modelEndpoint = models[preferredName].endpoint;
					syncVaultSearchVisibility?.(models[preferredName].type);
				}

				void this.plugin.saveSettings();
				// Start a fresh conversation under the new assistant
				header.setTitle("");
				header.showTitle();
				this.newChat();
				this.resetMessages();
				setHistoryIndex(this.plugin, this.viewType);
				this.plugin.settings.currentIndex = -1;
				void this.plugin.saveSettings();
			} else {
				// ── Plain model selected — clear active assistant + agent mode ─
				this.isObsidianAgent = false;
				if (this.plugin.settings.assistantSettings?.activeAssistantId) {
					this.plugin.settings.assistantSettings = {
						...this.plugin.settings.assistantSettings,
						activeAssistantId: null,
					};
				}
				const modelName = modelNames[change];
				if (!modelName || !models[modelName]) return;
				viewSettings.model = change;
				viewSettings.modelName = modelName;
				viewSettings.modelType = models[modelName].type;
				viewSettings.endpointURL = models[modelName].url;
				viewSettings.modelEndpoint = models[modelName].endpoint;
				syncVaultSearchVisibility?.(models[modelName].type);
				void this.plugin.saveSettings();
				header.setHeader(modelName);
			}
			this.resizeModelDropdown();
		});

		// Right-side group: scan button (FAB/Modal only) + send button
		const toolbarRight = toolbarSection.createDiv();
		toolbarRight.addClass("llm-input-toolbar-right");

		// Add files / file-picker button
		this.addFilesButton = new ButtonComponent(toolbarRight);
		const addFilesButton = this.addFilesButton;
		addFilesButton.setIcon("plus");
		addFilesButton.setTooltip("Add context");
		addFilesButton.buttonEl.addClass("llm-scan-button");

		addFilesButton.onClick((evt: MouseEvent) => {
			const settingType = getSettingType(this.viewType);
			const contextSettings = this.plugin.settings[settingType].contextSettings;
			// Only show skills that the user has explicitly enabled in Settings → Skills
			const enabledSkillsMap = this.plugin.settings.skillsSettings?.enabledSkills ?? {};
			const skills = (this.plugin.skillRegistry?.getSkills() ?? []).filter(
				(s) => !!enabledSkillsMap[s.id]
			);

			const menu = new Menu();

			menu.addItem((item) => {
				item.setTitle("Add file as context")
					.setIcon("file-plus-2")
					.onClick(() => {
						new FileSelector(
							this.plugin.app,
							this.plugin,
							this.viewType,
							contextSettings.selectedFiles,
							(files: string[]) => {
								contextSettings.selectedFiles = files;
								void this.plugin.saveSettings();
								this.syncChips();
							}
						).open();
					});
			});

			// Memory save shortcut — only when memory is enabled
			if (this.plugin.settings.memorySettings?.enabled && this.plugin.memoryService) {
				menu.addItem((item) => {
					item.setTitle("Save a memory")
						.setIcon("brain-circuit")
						.onClick(() => {
							const newVal = "/remember ";
							promptField.setValue(newVal);
							this.prompt = newVal;
							syncMirror(newVal);
							updateSendButton(newVal);
							promptField.inputEl.focus();
							promptField.inputEl.setSelectionRange(newVal.length, newVal.length);
						});
				});
			}

			// "Add to project" — only available for new chats (no messages yet).
			// For started chats this option lives in the header more-options menu.
			if (this.getMessages().length === 0) {
				const projects = this.plugin.projectManager?.getProjects() ?? [];
				if (projects.length > 0) {
					menu.addItem((item) => {
						item.setTitle("Add to project").setIcon("box");
						const submenu = (item as unknown as MenuItemWithSubmenu).setSubmenu();
						const activeId = this.plugin.settings.projectSettings?.activeProjectId;

						submenu.addItem((si) => {
							si.setTitle("No project")
								.setIcon("x-circle")
								.setChecked(!activeId)
								.onClick(() => this.setActiveProject(null));
						});

						submenu.addSeparator();

						for (const project of projects) {
							submenu.addItem((si) => {
								si.setTitle(project.name)
									.setIcon("box")
									.setChecked(project.id === activeId)
									.onClick(() => this.setActiveProject(project.id));
							});
						}
					});
				}
			}

			if (skills.length > 0) {
				menu.addItem((item) => {
					item.setTitle("Add a skill")
						.setIcon("scroll-text");
					// setSubmenu() is available at runtime in Obsidian 1.4+ but not
					// reflected in the TypeScript types (see Types/obsidian-internals).
					const submenu = (item as unknown as MenuItemWithSubmenu).setSubmenu();
					for (const skill of skills) {
						submenu.addItem((si) => {
							si.setTitle(skill.name)
								.setIcon("scroll-text")
								.onClick(() => {
									const raw = promptField.getValue();
									const after = raw.replace(/^\/[a-zA-Z0-9_-]*\s*/, "");
									const newVal = `/${skill.id} ${after}`;
									promptField.setValue(newVal);
									this.prompt = newVal;
									syncMirror(newVal);
									updateSendButton(newVal);
									promptField.inputEl.focus();
									const cursorPos = skill.id.length + 2;
									promptField.inputEl.setSelectionRange(cursorPos, cursorPos);
								});
						});
					}
				});
			}

			menu.showAtMouseEvent(evt);
		});

		// Scan / use-file-as-context button (FAB and Modal only — not widget)
		if (this.viewType !== "widget") {
			this.scanButton = new ButtonComponent(toolbarRight);
			this.scanButton.setIcon("scan");
			this.scanButton.setTooltip("Use file as context");
			this.scanButton.buttonEl.addClass("llm-scan-button");

			this.scanButton.onClick(() => {
				this.useActiveFileContext = !this.useActiveFileContext;

				if (this.useActiveFileContext) {
					const activeFile = this.plugin.app.workspace.getActiveFile();
					if (activeFile) {
						this.activeFileForChip = { name: activeFile.name, path: activeFile.path };
						this.scanButton!.buttonEl.addClass("is-active");
						this.syncChips();
					} else {
						this.useActiveFileContext = false;
						new Notice("No active file to use as context");
					}
				} else {
					this.activeFileForChip = null;
					this.scanButton!.buttonEl.removeClass("is-active");
					this.syncChips();
				}
			});
		}

		// Vault search toggle button — only shown when RAG is enabled AND the current
		// model doesn't support agent tool-calling (agent models get the tool automatically).
		if (this.plugin.settings.ragSettings?.enabled && this.plugin.vaultIndexer) {
			const vaultSearchButton = new ButtonComponent(toolbarRight);
			vaultSearchButton.setIcon("search");
			vaultSearchButton.setTooltip("Search vault");
			vaultSearchButton.buttonEl.addClass("llm-scan-button");

			// Wire the shared visibility function — the main onChange above will call it.
			syncVaultSearchVisibility = (modelType: string) => {
				const hidden = this.supportsAgentMode(modelType);
				vaultSearchButton.buttonEl.toggleClass("llm-hidden", hidden);
				// If we just hid it, also deactivate the toggle so it doesn't
				// silently inject context on the next send
				if (hidden) {
					this.useVaultSearch = false;
					vaultSearchButton.buttonEl.removeClass("is-active");
				}
			};

			// Set initial visibility from the currently selected model
			syncVaultSearchVisibility(viewSettings.modelType);

			vaultSearchButton.onClick(() => {
				this.useVaultSearch = !this.useVaultSearch;
				vaultSearchButton.buttonEl.toggleClass("is-active", this.useVaultSearch);
			});
		}

		// Sync file-context button visibility based on the current setting
		this.syncFileContextButtons();

		// ── Mic button (voice input — Feature 1) ────────────────────────────
		// Shown only when Whisper is enabled. Visibility is refreshed whenever
		// settings change via syncMicButton() called from the settings tab.
		if (this.plugin.settings.whisperSettings?.enabled) {
			this.micButton = new ButtonComponent(toolbarRight);
			this.micButton.setIcon("mic");
			this.micButton.setTooltip("Record voice message");
			this.micButton.buttonEl.addClass("llm-scan-button", "llm-mic-button");

			this.micButton.onClick(async () => {
				try {
					if (this.micState === "idle") {
						await this.startRecording(promptField);
					} else if (this.micState === "recording") {
						this.stopRecording();
					}
					// "transcribing" state: button is disabled — click is a no-op
				} catch (err) {
					new Notice(
						`Mic error: ${err instanceof Error ? err.message : String(err)}`,
						7000,
					);
					logger.error("[LLM Plugin] Mic button error:", err);
				}
			});
		}

		// Send button
		const sendButton = new ButtonComponent(toolbarRight);
		sendButton.buttonEl.addClass(
			classNames[this.viewType].button,
			"llm-send-button"
		);
		sendButton.setIcon("up-arrow-with-tail");
		sendButton.setTooltip("Send prompt");

		promptField.setPlaceholder("Send a message...");

		const updateSendButton = (value: string) => {
			// Skip while a generation is in flight — the button is in stop mode
			// and must not be disabled or hidden by an empty-input check.
			if (this._abortController) return;
			const isEmpty = value.trim().length === 0;
			sendButton.setDisabled(isEmpty);
			sendButton.buttonEl.toggleClass("llm-send-button-disabled", isEmpty);
			// When Whisper is enabled and mic is idle, swap visibility with send button
			if (this.micButton && this.micState === "idle") {
				this.micButton.buttonEl.toggleClass("llm-hidden", !isEmpty);
				sendButton.buttonEl.toggleClass("llm-hidden", isEmpty);
			}
		};

		// Set initial state (empty input on load)
		updateSendButton("");

		promptField.onChange((change: string) => {
			this.prompt = change;
			updateSendButton(change);
		});

		// Slash command menu — use a direct input listener so it fires on every
		// keystroke without going through Obsidian's onChange abstraction layer.
		promptField.inputEl.addEventListener("input", () => {
			const value = promptField.inputEl.value;
			// Only show the picker while the user is actively typing a /command
			// (no trailing space or extra text — those mean a skill was already selected).
			const slashMatch = value.match(/^\/([a-zA-Z0-9_-]*)$/);
			if (slashMatch) {
				const query = slashMatch[1].toLowerCase();
				const allSkills = this.plugin.skillRegistry?.getSkills() ?? [];
				const filtered = query
					? allSkills.filter(
						(s) =>
							s.id.toLowerCase().startsWith(query) ||
							s.name.toLowerCase().startsWith(query)
					  )
					: allSkills;
				renderSlashMenu(filtered, query);
			} else {
				hideSlashMenu();
			}
			syncMirror(value);
		});

		const clearPromptField = () => {
			// Only clear the visible textarea; this.prompt intentionally stays
			// set so that handleGenerateClick (which is not awaited) can still
			// read it after clearPromptField fires. historyPush (success) and
			// the catch block (error) both clear this.prompt when the call ends.
			promptField.setValue("");
			syncMirror("");
			updateSendButton("");
		};

		promptField.inputEl.addEventListener("keydown", (event) => {
			// Handle slash menu keyboard navigation first
			if (!slashMenu.hasClass("llm-hidden")) {
				if (event.key === "ArrowDown") {
					event.preventDefault();
					slashMenuIndex = Math.min(slashMenuIndex + 1, slashMenuTotalItems() - 1);
					updateSlashMenuHighlight();
					return;
				}
				if (event.key === "ArrowUp") {
					event.preventDefault();
					slashMenuIndex = Math.max(slashMenuIndex - 1, 0);
					updateSlashMenuHighlight();
					return;
				}
				if (event.key === "Tab" || event.key === "Enter") {
					event.preventDefault();
					selectCurrentSlashMenuItem();
					return; // Tab/Enter selects item; Enter does NOT send
				}
				if (event.key === "Escape") {
					event.preventDefault();
					hideSlashMenu();
					return;
				}
			}

			if (sendButton.disabled === true) return;

			if (event.code === "Enter") {
				event.preventDefault();
				if (this._abortController) {
					this._abortController.abort();
					return;
				}
				void this.handleGenerateClick(header, sendButton);
				clearPromptField();
			}
		});
		sendButton.onClick(() => {
			if (this._abortController) {
				this._abortController.abort();
				return;
			}
			void this.handleGenerateClick(header, sendButton);
			clearPromptField();
		});

		// Expose a send trigger so voice auto-send can fire without holding references
		// to header/sendButton (which are local to this closure).
		this._triggerSend = () => {
			void this.handleGenerateClick(header, sendButton);
			clearPromptField();
		};

		// Auto-populate the active file chip when "Include active file" is enabled in settings.
		// useActiveFileContext is otherwise only set when the scan button is clicked manually,
		// so without this block the chip never appears on load even when the setting is on.
		// Skip for the widget view type (sidebar and tab) — those are standalone chat interfaces,
		// not popups anchored to a note, so auto-including a neighboring file is misleading.
		if (
			this.viewType !== "widget" &&
			this.plugin.settings[settingType].contextSettings.includeActiveFile
		) {
			const activeFile = this.getActiveMarkdownFile();
			if (activeFile) {
				this.useActiveFileContext = true;
				this.activeFileForChip = { name: activeFile.name, path: activeFile.path };
				this.scanButton?.buttonEl.addClass("is-active");
			}
		}

		// Copy textarea metrics to the mirror once the browser has laid out the element,
		// so the mirror text renders pixel-for-pixel on top of the textarea text.
		window.requestAnimationFrame(() => {
			const cs = getComputedStyle(promptField.inputEl);
			mirrorDiv.setCssStyles({
				paddingTop: cs.paddingTop,
				paddingRight: cs.paddingRight,
				paddingBottom: cs.paddingBottom,
				paddingLeft: cs.paddingLeft,
				fontSize: cs.fontSize,
				fontFamily: cs.fontFamily,
				lineHeight: cs.lineHeight,
				letterSpacing: cs.letterSpacing,
				wordSpacing: cs.wordSpacing,
			});
		});

		// Clear any stale project association from a previous session when opening with no active chat.
		// restoreProjectFromChat() will re-set the correct project when a file is subsequently loaded.
		if (!this.currentHistoryFilePath && this.getMessages().length === 0) {
			if (this.plugin.settings.projectSettings?.activeProjectId) {
				this.plugin.settings.projectSettings = {
					...this.plugin.settings.projectSettings,
					activeProjectId: null,
				};
				void this.plugin.saveSettings();
			}
		}

		// Restore any chips that were persisted in settings before this session
		this.syncChips();
	}

	setMessages(replaceChatHistory: boolean = false) {
		const { historyIndex } = getViewInfo(this.plugin, this.viewType);
		if (replaceChatHistory) {
			const history = this.plugin.settings.promptHistory;
			const historyItem = history[historyIndex];
			// Backfill: legacy history items (saved before this change) have no id.
			// Assign one now so every subsequent load — including from other views —
			// will find the same registry store and stay in sync.
			if (!historyItem.id) {
				historyItem.id = crypto.randomUUID();
				void this.plugin.saveSettings();
			}

			// Get or create the store for this conversation in the registry.
			// If another view already has it open they share the same instance
			// and will stay in sync automatically.
			const store = this.registry.getOrCreate(historyItem.id);
			if (store.getMessages().length === 0) {
				// First view to open this conversation — populate from disk.
				store.setMessages(historyItem.messages);
			}
			this.switchToStore(store);
		}
		if (!replaceChatHistory) {
			this.messageStore.addMessage({
				role: "user",
				content: this.prompt,
			});
		}
	}

	resetMessages() {
		// Switch to a fresh ephemeral store so the old conversation's store
		// (which may still be open in another view) is left untouched.
		const freshStore = new MessageStore();
		this.switchToStore(freshStore);
		this.claudeCodeSessionId = null;
		// Clear the active chat file so the next conversation creates a new file.
		this.currentHistoryFilePath = null;
		if (this.plugin.settings.chatHistoryEnabled) {
			setHistoryFilePath(this.plugin, this.viewType, null);
		}
	}

	setDiv(streaming: boolean) {
		const parent = this.historyMessages.createDiv();
		parent.addClass("llm-flex");
		if (this.plugin.settings.showAssistantLogo && !(this.isObsidianAgent && this.plugin.settings.showAgentBrandIcon)) {
			const assistant = parent.createDiv({ cls: "llm-assistant-logo" });
			assistant.appendChild(assistantLogo());
		}

		this.loadingDivContainer = parent.createDiv();
		this.streamingDiv = this.loadingDivContainer.createDiv();

		const buttonsContainer = this.loadingDivContainer.createDiv({
			cls: "llm-assistant-buttons llm-hide",
		});
		const copyToClipboardButton = new ButtonComponent(buttonsContainer);
		copyToClipboardButton.setIcon("files");

		const refreshButton = new ButtonComponent(buttonsContainer);
		refreshButton.setIcon("refresh-cw");

		copyToClipboardButton.buttonEl.addClass("llm-add-text");
		refreshButton.buttonEl.addClass("llm-refresh-output");

		// GPT4All & Image enter the non-streaming block
		// Claude, Gemini enter the streaming block
		if (streaming) {
			this.streamingDiv.empty();
		} else {
			const dots = this.streamingDiv.createSpan();
			for (let i = 0; i < 3; i++) {
				const dot = dots.createSpan({ cls: "streaming-dot" });
				dot.textContent = ".";
			}
		}

		this.streamingDiv.addClass("im-like-message");
		this.loadingDivContainer.addClass(
			"llm-flex-end",
			"im-like-message-container",
			"llm-flex"
		);

		copyToClipboardButton.onClick(async () => {
			await navigator.clipboard.writeText(this.previewText);
			new Notice("Text copied to clipboard");
		});

		refreshButton.onClick(async () => {
			new Notice("Regenerating response...");
			await this.regenerateOutput();
		});
	}

	showThinkingAnimation(label?: string) {
		this.streamingDiv.empty();
		const thinkingContainer = this.streamingDiv.createDiv({
			cls: "llm-thinking-animation"
		});
		thinkingContainer.createSpan({
			cls: "llm-thinking-text",
			text: label ?? "Thinking"
		});
		const dots = thinkingContainer.createSpan({ cls: "llm-thinking-dots" });
		for (let i = 0; i < 3; i++) {
			const dot = dots.createSpan({ cls: "streaming-dot" });
			dot.textContent = ".";
		}
		if (this.plugin.settings.useSpecialAnimation) {
			const svgWrap = this.streamingDiv.createDiv({ cls: "llm-special-animation" });
			const svgMarkup1 = `<svg width="45" height="30" viewBox="0 0 30 20" fill="none" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges">
  <g id="f1">
    <path d="M18 19H17V18H18V19ZM24 7H25V8H22V10H21V11H20V13H19V14H18V16H17V18H16V16H13V15H17V14H16V13H13V12H12V13H10V15H9V13H8V12H10V11H9V10H8V11H6V10H7V9H11V8H13V9H18V8H20V7H21V5H22V6H24V7ZM7 16H6V15H7V16ZM11 16H10V15H11V16ZM8 15H7V13H8V15ZM6 12H5V11H6V12ZM5 11H4V10H5V11Z" fill="var(--interactive-accent)"/>
    <animate attributeName="display" values="inline;none;none;none" keyTimes="0;0.25;0.5;0.75" calcMode="discrete" dur="0.5s" repeatCount="indefinite"/>
  </g>
  <g id="f2" display="none">
    <path d="M15 16H16V17H13V16H14V15H15V16ZM24 7H25V8H22V10H21V11H20V15H19V14H18V15H19V16H16V15H17V14H16V13H15V12H13V14H14V15H13V16H12V15H11V14H12V13H11V12H10V11H9V10H8V9H11V8H19V7H20V6H21V5H22V6H24V7ZM11 14H10V13H11V14ZM5 11H6V12H4V10H5V11ZM8 11H6V10H8V11Z" fill="var(--interactive-accent)"/>
    <animate attributeName="display" values="none;inline;none;none" keyTimes="0;0.25;0.5;0.75" calcMode="discrete" dur="0.5s" repeatCount="indefinite"/>
  </g>
  <g id="f3" display="none">
    <path d="M25 7H26V8H23V10H22V13H23V15H22V14H21V13H20V14H19V16H16V15H18V13H16V12H15V14H16V15H12V13H13V14H14V13H13V12H11V10H10V11H7V10H9V9H12V8H20V7H21V6H22V5H23V6H25V7ZM22 16H20V15H22V16ZM7 12H5V11H7V12Z" fill="var(--interactive-accent)"/>
    <animate attributeName="display" values="none;none;inline;none" keyTimes="0;0.25;0.5;0.75" calcMode="discrete" dur="0.5s" repeatCount="indefinite"/>
  </g>
  <g id="f4" display="none">
    <path d="M16 18H15V17H16V18ZM24 7H25V8H22V9H21V12H23V16H22V13H20V14H19V15H20V16H18V14H17V13H15V12H14V14H16V15H14V16H15V17H13V16H12V13H11V12H10V10H9V11H6V12H4V11H5V10H8V9H11V8H19V7H20V6H21V5H22V6H24V7ZM17 16H16V15H17V16ZM21 15H20V14H21V15Z" fill="var(--interactive-accent)"/>
    <animate attributeName="display" values="none;none;none;inline" keyTimes="0;0.25;0.5;0.75" calcMode="discrete" dur="0.5s" repeatCount="indefinite"/>
  </g>
</svg>`;
			// DOM construction via DOMParser (no innerHTML writes) — same pattern as the inline-SVG asset pipeline.
			const svgDoc1 = new DOMParser().parseFromString(svgMarkup1, "image/svg+xml");
			svgWrap.appendChild(svgWrap.ownerDocument.importNode(svgDoc1.documentElement, true));
		}
		this.historyMessages.scroll(0, 9999);
	}

	appendImage(imageURLs: string[]) {
		imageURLs.map((url) => {
			const img = this.streamingDiv.createEl("img");
			img.src = url;
			img.alt = `image generated with ${this.prompt}`;
		});
	}

	/**
	 * Convert bare "filename.md" references in LLM responses to Obsidian
	 * wikilinks so MarkdownRenderer produces clickable .internal-link elements.
	 *
	 * Skips patterns already inside [[wikilinks]], markdown links (url), or
	 * URLs (containing ://).
	 *
	 * NOTE: spaces are intentionally excluded from the filename character class.
	 * Allowing spaces causes the regex to greedily capture preceding words —
	 * e.g. "in LLM Plugin.md" → [[in LLM Plugin.md]] instead of [[LLM Plugin.md]].
	 * Models should output spaced filenames as [[wikilinks]] directly; tool
	 * results already do this via the wikilink format.
	 */
	private linkifyMdRefs(text: string): string {
		// LLMs (especially smaller models) often wrap wiki-links in backticks:
		// `[[filename.md]]` → [[filename.md]]
		// Strip backtick wrapping so MarkdownRenderer treats them as real links.
		text = text.replace(/`(\[\[.*?\]\])`/g, "$1");

		// Negative lookbehind: don't match if preceded by [, (, or /
		// (catches [[already]], (url), and http://path/file.md).
		// Negative lookahead:  don't match if followed by ] or )
		// (catches the closing half of existing syntax).
		// No spaces in the character class — prevents "in Foo Bar.md" from being
		// captured as a single match starting at "in".
		return text.replace(
			/(?<![[(/])(\b[\w][\w./-]*?\.md\b)(?![)\]])/g,
			"[[$1]]"
		);
	}

	/**
	 * Render markdown into a container and wire up internal Obsidian links so
	 * they open the target file when clicked, regardless of which view type
	 * (Modal, Widget, FAB) is hosting the chat.
	 */
	private async renderMarkdown(content: string, container: HTMLElement): Promise<void> {
		const sourcePath =
			this.plugin.app.workspace.getActiveFile()?.path ?? "";
		await MarkdownRenderer.render(
			this.plugin.app,
			this.linkifyMdRefs(content),
			container,
			sourcePath,
			this
		);
		// Hide inline copy-code buttons (we have our own copy action).
		container
			.querySelectorAll<HTMLElement>(".copy-code-button")
			.forEach((btn) => btn.hide());
		// Wire up internal links (wikilinks rendered as .internal-link) so
		// clicking them opens the note in Obsidian.
		container
			.querySelectorAll<HTMLAnchorElement>("a.internal-link")
			.forEach((link) => {
				link.addEventListener("click", (e: MouseEvent) => {
					e.preventDefault();
					const href =
						link.getAttribute("data-href") ??
						link.getAttribute("href") ??
						"";
					void this.plugin.app.workspace.openLinkText(
						href,
						sourcePath,
						e.ctrlKey || e.metaKey
					);
				});
			});
		// Some LLMs (especially smaller models) wrap wiki-links in backticks,
		// which survive as <code>[[file.md]]</code> even after linkifyMdRefs
		// strips the backticks — because MarkdownRenderer re-parses the markdown
		// and may re-wrap them as code spans in certain list contexts.
		// This post-processor converts any remaining [[...]] text in the rendered
		// DOM into real clickable internal links, regardless of their wrapper.
		this.linkifyRenderedWikilinks(container, sourcePath);
	}

	/**
	 * Walk the rendered DOM and replace any literal [[target]] text that
	 * MarkdownRenderer left un-linked with a real <a class="internal-link">.
	 *
	 * Handles two cases:
	 *  1. <code>[[file.md]]</code>  — replaces the whole <code> element.
	 *  2. Text nodes containing [[...]] — splits and inserts link elements.
	 *
	 * Skips <pre> blocks (fenced code) so genuine code examples are untouched.
	 */
	private linkifyRenderedWikilinks(container: HTMLElement, sourcePath: string): void {
		const WIKI_RE = /\[\[([^\]]+)\]\]/g;

		const makeLink = (target: string): HTMLAnchorElement => {
			const a = activeDocument.createElement("a");
			a.className = "internal-link";
			a.setAttribute("data-href", target);
			a.setAttribute("href", target);
			a.textContent = target;
			a.addEventListener("click", (e: MouseEvent) => {
				e.preventDefault();
				void this.plugin.app.workspace.openLinkText(
					target,
					sourcePath,
					e.ctrlKey || e.metaKey
				);
			});
			return a;
		};

		// Case 1: <code> elements whose entire text is a [[...]] link.
		// Replace the <code> element with the link so we also remove the
		// code styling that makes the reference look like a code snippet.
		container.querySelectorAll<HTMLElement>("code").forEach((codeEl) => {
			if (codeEl.closest("pre")) return; // skip fenced code blocks
			const text = codeEl.textContent ?? "";
			const match = text.match(/^\[\[([^\]]+)\]\]$/);
			if (match) {
				codeEl.replaceWith(makeLink(match[1]));
			}
		});

		// Case 2: plain text nodes that still contain [[...]] patterns.
		// (These can appear when the model outputs [[file]] without backticks
		// but MarkdownRenderer left them as literal text for any reason.)
		const walker = activeDocument.createTreeWalker(
			container,
			NodeFilter.SHOW_TEXT,
			{
				acceptNode(node) {
					// Skip text inside <pre> (fenced code blocks)
					if ((node.parentElement as HTMLElement)?.closest("pre")) {
						return NodeFilter.FILTER_REJECT;
					}
					// Skip text already inside an <a> (already a link)
					if ((node.parentElement as HTMLElement)?.closest("a")) {
						return NodeFilter.FILTER_REJECT;
					}
					return NodeFilter.FILTER_ACCEPT;
				},
			}
		);

		const textNodes: Text[] = [];
		let n: Node | null;
		while ((n = walker.nextNode())) {
			if (WIKI_RE.test(n.textContent ?? "")) {
				textNodes.push(n as Text);
			}
			WIKI_RE.lastIndex = 0; // reset stateful regex after test()
		}

		for (const textNode of textNodes) {
			const parent = textNode.parentNode;
			if (!parent) continue;

			const text = textNode.textContent ?? "";
			const fragment = activeDocument.createDocumentFragment();
			let lastIndex = 0;
			let m: RegExpExecArray | null;
			WIKI_RE.lastIndex = 0;

			while ((m = WIKI_RE.exec(text)) !== null) {
				if (m.index > lastIndex) {
					fragment.appendChild(activeDocument.createTextNode(text.slice(lastIndex, m.index)));
				}
				fragment.appendChild(makeLink(m[1]));
				lastIndex = m.index + m[0].length;
			}

			if (lastIndex < text.length) {
				fragment.appendChild(activeDocument.createTextNode(text.slice(lastIndex)));
			}

			parent.replaceChild(fragment, textNode);
		}
	}

	private async createMessage(
		content: string,
		index: number,
		finalMessage: boolean,
		assistant: boolean = false,
		toolCalls?: ToolCallRecord[],
		skillId?: string,
		modelLabel?: string
	): Promise<void> {
		// Outer wrapper carries the alignment class so CSS selectors like
		// .llm-message-wrapper.llm-flex-start (bubble background) fire correctly.
		const messageWrapper = this.historyMessages.createDiv();
		messageWrapper.addClass("llm-message-wrapper");
		// llm-flex-start = user messages (right-aligned bubble)
		// llm-flex-end   = assistant messages (full-width transparent)
		messageWrapper.addClass(assistant ? "llm-flex-end" : "llm-flex-start");

		const imLikeMessageContainer = messageWrapper.createDiv();
		imLikeMessageContainer.addClass("im-like-message-container");

		if (assistant) {
			// Logo sits to the left of the content as a sibling inside the container
			imLikeMessageContainer.addClass("llm-flex");
			if (this.plugin.settings.showAssistantLogo && !(this.isObsidianAgent && this.plugin.settings.showAgentBrandIcon)) {
				const logoEl = imLikeMessageContainer.createDiv({ cls: "llm-assistant-logo" });
				logoEl.appendChild(assistantLogo());
			}

			const contentWrap = imLikeMessageContainer.createDiv();
			contentWrap.addClass("llm-flex-column");

			// Skill indicator panel — shown when a skill was active for this turn
			if (skillId) {
				const skillName =
					this.plugin.skillRegistry?.getSkill(skillId)?.name ?? skillId;
				this.appendSkillPanel(contentWrap, skillName);
			}

			// Collapsible tool call panel — shown when the agent used tools this turn
			if (toolCalls?.length) {
				this.appendToolCallsPanel(contentWrap, toolCalls);
			}

			const imLikeMessage = contentWrap.createDiv();
			imLikeMessage.addClass("im-like-message", classNames[this.viewType]["chat-message"]);
			await this.renderMarkdown(content, imLikeMessage);

			// Model/assistant attribution badge — shown below message content
			const _settingType = getSettingType(this.viewType);
			const _showModelLabel = this.plugin.settings[_settingType].contextSettings.showModelLabel ?? true;
			if (modelLabel && _showModelLabel) {
				this.appendModelPanel(contentWrap, modelLabel);
			}
		} else {
			const imLikeMessage = imLikeMessageContainer.createDiv();
			imLikeMessage.addClass("im-like-message", classNames[this.viewType]["chat-message"]);
			await this.renderMarkdown(content, imLikeMessage);
		}

		// Actions bar — revealed on hover of messageWrapper via CSS.
		// Always visible (no hover required) for the last assistant message.
		const actionsBar = messageWrapper.createDiv({ cls: "llm-message-actions" });
		if (finalMessage && assistant) actionsBar.addClass("llm-actions-visible");

		const copyBtn = new ButtonComponent(actionsBar);
		copyBtn.setIcon("files");
		copyBtn.setTooltip("Copy to clipboard");
		copyBtn.buttonEl.addClass("clickable-icon");
		copyBtn.onClick(async () => {
			await navigator.clipboard.writeText(content);
			new Notice("Text copied to clipboard");
		});

		if (finalMessage) {
			const refreshBtn = new ButtonComponent(actionsBar);
			refreshBtn.setIcon("refresh-cw");
			refreshBtn.setTooltip("Regenerate response");
			refreshBtn.buttonEl.addClass("clickable-icon", "llm-refresh-output");
			refreshBtn.onClick(async () => {
				new Notice("Regenerating response...");
				await this.regenerateOutput();
			});
		}

		// Obsidian Agent brand icon — shown at the end of the last assistant
		// message when running in agent mode, mirroring how Claude shows its logo.
		if (finalMessage && assistant && this.isObsidianAgent && this.plugin.settings.showAgentBrandIcon) {
			const brandEl = messageWrapper.createDiv({ cls: "llm-obsidian-agent-brand" });
			if (this.plugin.settings.useSpecialAnimation) {
				const svgEl = brandEl.createDiv({ cls: "llm-special-standing" });
				const svgMarkup2 = `<svg width="45" height="30" viewBox="0 0 30 20" fill="none" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges">
<rect x="22" y="5" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="23" y="6" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="24" y="6" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="23" y="5" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="22" y="6" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="21" y="4" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="20" y="5" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="21" y="6" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="20" y="7" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="20" y="6" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="6" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="18" y="6" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="7" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="18" y="7" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="16" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="15" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="12" y="7" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="7" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="21" y="7" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="20" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="12" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="14" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="13" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="14" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="15" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="16" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="20" y="17" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="9" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="9" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="12" y="17" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="10" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="12" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="13" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="14" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="9" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="10" y="12" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="10" y="13" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="13" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="14" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="9" y="14" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="9" y="12" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="10" y="17" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="9" y="16" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="9" y="15" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="15" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="16" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="8" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="7" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="7" y="12" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="6" y="13" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="12" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="10" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="10" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="13" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="14" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="15" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="16" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="18" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="20" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="20" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="18" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="10" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="12" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="11" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="12" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="13" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="13" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="14" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="15" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="16" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="12" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="18" y="12" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="18" y="11" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="16" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="15" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="14" y="10" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="7" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="18" y="8" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="9" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="8" y="9" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="19" y="13" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="16" y="12" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="21" y="5" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="15" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="17" y="16" width="1" height="1" fill="var(--interactive-accent)"/>
<rect x="18" y="17" width="1" height="1" fill="var(--interactive-accent)"/>
</svg>`;
				// DOM construction via DOMParser (no innerHTML writes) — same pattern as the inline-SVG asset pipeline.
				const svgDoc2 = new DOMParser().parseFromString(svgMarkup2, "image/svg+xml");
				svgEl.appendChild(svgEl.ownerDocument.importNode(svgDoc2.documentElement, true));
			} else {
				const iconEl = brandEl.createSpan({ cls: "llm-obsidian-agent-brand-icon" });
				setIcon(iconEl, "stone");
			}
		}
	}

	async generateIMLikeMessages(messages: Message[], gen?: number) {
		let finalMessage = false;
		let assistantIdx = 0;
		for (let index = 0; index < messages.length; index++) {
			// Abort if a newer render has been kicked off since this one started.
			// Each await inside createMessage (e.g. renderMarkdown) is a yield
			// point where updateMessages may have already called resetChat() and
			// started a fresh render. Continuing would write stale nodes into
			// the newly-cleared container, causing duplicated / out-of-order UI.
			if (gen !== undefined && gen !== this.renderGeneration) return;
			const { role, content } = messages[index];
			if (index === messages.length - 1) finalMessage = true;
			if (role === "assistant") {
				const toolCalls = this.allToolCallsByTurn.get(assistantIdx);
				const skillId = this.allSkillsByTurn.get(assistantIdx);
				const modelLabel = this.allModelsByTurn.get(assistantIdx);
				await this.createMessage(content, index, finalMessage, true, toolCalls, skillId, modelLabel);
				assistantIdx++;
			} else {
				await this.createMessage(content, index, finalMessage);
			}
		}
		if (gen !== undefined && gen !== this.renderGeneration) return;
		this.historyMessages.scroll(0, 9999);
	}

	async appendNewMessage(message: Message) {
		const length = this.historyMessages.childNodes.length;
		const { content } = message;

		await this.createMessage(content, length, false);
	}
	removeLastMessageAndHistoryMessage() {
		const messages = this.messageStore.getMessages();
		messages.pop();
		this.messageStore.setMessages(messages);
		this.historyMessages.lastElementChild?.remove();
		if (this.plugin.settings.currentIndex >= 0) {
			this.plugin.history.update(this.plugin.settings.currentIndex, messages);
		}
	}

	removeMessage(header: Header, modelName: string) {
		this.removeLastMessageAndHistoryMessage();
		if (this.historyMessages.children.length < 1) {
			header.setHeader(modelName);
		}
	}

	resetChat() {
		this.historyMessages.empty();
		this.historyMessages.removeClass("center-llmgal");
		this.historyMessages.removeClass("llm-justify-content-center");
	}
	/**
	 * Refresh the active-file chip to the currently open file without
	 * disturbing conversation history or user-toggled scan state.
	 *
	 * - If the user has context ON (useActiveFileContext=true): swap the file
	 *   name to whatever is active now, or clear the chip if nothing is open.
	 * - If context is OFF because the user explicitly disabled it via the scan
	 *   button: leave it alone.
	 * - If context is OFF only because no file was active when the popover was
	 *   first built, but includeActiveFile is on and a file is now open: enable
	 *   it so the chip appears for the first time.
	 */
	refreshActiveFileChip() {
		const settingType = getSettingType(this.viewType);
		const includeActiveFile =
			this.plugin.settings[settingType].contextSettings.includeActiveFile;

		const hasConversation = this.getMessages().length > 0;

		if (this.useActiveFileContext) {
			// Mid-conversation: the user pointed at a file deliberately — keep it.
			// Only swap if no messages exist yet (chat hasn't started).
			if (hasConversation) return;

			// Context is on — update to the currently active file.
			const activeFile = this.getActiveMarkdownFile();
			if (activeFile) {
				this.activeFileForChip = { name: activeFile.name, path: activeFile.path };
			} else {
				// No file open any more — turn the chip off cleanly.
				this.activeFileForChip = null;
				this.useActiveFileContext = false;
				this.scanButton?.buttonEl.removeClass("is-active");
			}
			this.syncChips();
		} else if (includeActiveFile && !this.activeFileForChip && !hasConversation && this.viewType !== "widget") {
			// Context was never activated because no file was open at build
			// time. Try again now that the popover is being shown — but only
			// if the conversation hasn't started yet.
			// Skip for widget view (sidebar/tab) — auto-include doesn't apply there.
			const activeFile = this.getActiveMarkdownFile();
			if (activeFile) {
				this.useActiveFileContext = true;
				this.activeFileForChip = { name: activeFile.name, path: activeFile.path };
				this.scanButton?.buttonEl.addClass("is-active");
				this.syncChips();
			}
		}
	}

	/**
	 * If the view is currently showing the empty state (no messages), re-renders
	 * it so changes to display settings (e.g. avatar) are reflected immediately.
	 */
	refreshEmptyState() {
		if (this.getMessages().length === 0) {
			this.historyMessages.empty();
			this.displayNoChatView(this.historyMessages);
		}
	}

	/**
	 * Re-reads the current default model from settings and updates the model
	 * dropdown to match. Call this whenever a popover is shown after settings
	 * may have changed (e.g. StatusBarButton.togglePopover, FAB toggle).
	 */
	syncModelDropdown() {
		if (!this.modelDropdown) return;
		const activeAssistantId = this.plugin.settings.assistantSettings?.activeAssistantId;
		if (this.isObsidianAgent && this.plugin.settings.obsidianAgentSettings?.enabled) {
			this.modelDropdown.selectEl.value = "agent:obsidian";
		} else if (activeAssistantId) {
			this.modelDropdown.selectEl.value = `assistant:${activeAssistantId}`;
		} else {
			const settingType = getSettingType(this.viewType);
			this.modelDropdown.setValue(this.plugin.settings[settingType].model);
		}
		this.resizeModelDropdown();
		this.syncFileContextButtons();
		// Push updated model/assistant name to Chat Details panel
		this.pushChatDetailsState();
	}

	/**
	 * Shrinks the model/assistant <select> to exactly fit the selected option's
	 * text plus the custom chevron, so there is no dead space between label and arrow.
	 */
	private resizeModelDropdown(): void {
		if (!this.modelDropdown) return;
		const select = this.modelDropdown.selectEl;
		const selected = select.options[select.selectedIndex];
		if (!selected) return;

		// Measure the rendered text width using a temporary off-screen span.
		const ruler = activeDocument.createElement("span");
		ruler.addClass("llm-measure-ruler");
		// The font must match the select's computed font — dynamic value.
		ruler.setCssStyles({ font: window.getComputedStyle(select).font });
		ruler.textContent = selected.text;
		activeDocument.body.appendChild(ruler);
		const textWidth = ruler.getBoundingClientRect().width;
		activeDocument.body.removeChild(ruler);

		// Left pad (~4px) + text + right pad + chevron room (~22px) = ~26px total.
		// Add a small buffer so the text never clips.
		const PADDING = 30;
		select.setCssStyles({ width: `${Math.ceil(textWidth + PADDING)}px` });
	}

	/**
	 * Rebuild the assistants optgroup inside the model dropdown to reflect
	 * the current list of assistants (called after hot-reload of ASSISTANT.md files).
	 */
	syncAssistantDropdownOptions() {
		if (!this.modelDropdown || !this.assistantsOptGroup) return;
		const select = this.modelDropdown.selectEl;

		// Remove old group
		if (this.assistantsOptGroup.parentNode === select) {
			select.removeChild(this.assistantsOptGroup);
		}

		// Rebuild — includes Obsidian Agent entry at top when enabled
		const group = activeDocument.createElement("optgroup");
		group.label = "Assistants";
		const agentEnabled = this.plugin.settings.obsidianAgentSettings?.enabled;
		if (agentEnabled) {
			const agentOpt = activeDocument.createElement("option");
			agentOpt.value = "agent:obsidian";
			agentOpt.text = "Obsidian Agent";
			group.appendChild(agentOpt);
		}
		const assistants = this.plugin.assistantManager?.getAssistants() ?? [];
		for (const assistant of assistants) {
			const opt = activeDocument.createElement("option");
			opt.value = `assistant:${assistant.id}`;
			opt.text = assistant.name;
			group.appendChild(opt);
		}
		this.assistantsOptGroup = group;

		if (agentEnabled || assistants.length > 0) {
			select.appendChild(this.assistantsOptGroup);
		}

		// Re-sync selected value in case the active assistant/agent changed
		this.syncModelDropdown();
	}

	/** Show or hide the file-context buttons based on the enableFileContext setting. */
	syncFileContextButtons() {
		const enabled = this.plugin.settings.enableFileContext;
		this.addFilesButton?.buttonEl.toggleClass("llm-hidden", !enabled);
		this.scanButton?.buttonEl.toggleClass("llm-hidden", !enabled);
	}

	// ── Voice recording (Feature 1) ────────────────────────────────────────

	/** Transition the mic button to a new visual state. */
	private setMicState(state: "idle" | "recording" | "transcribing") {
		this.micState = state;
		if (!this.micButton) return;
		const el = this.micButton.buttonEl;
		el.removeClass("llm-mic-recording", "llm-mic-transcribing");
		this.micButton.setDisabled(false);
		if (state === "idle") {
			this.micButton.setIcon("mic");
			this.micButton.setTooltip("Record voice message");
			// Mic returns to idle — re-evaluate visibility based on current input content
			// (the updateSendButton closure is not in scope here, so we drive it directly)
			this.syncMicSendVisibility();
		} else if (state === "recording") {
			this.micButton.setIcon("square");
			this.micButton.setTooltip("Stop recording");
			el.addClass("llm-mic-recording");
			// While recording or transcribing, always show the mic button (it acts as stop/status)
			// and keep the send button hidden so the layout doesn't jump
		} else {
			this.micButton.setIcon("loader");
			this.micButton.setTooltip("Transcribing…");
			el.addClass("llm-mic-transcribing");
			this.micButton.setDisabled(true);
		}
	}

	/**
	 * Sync mic button visibility when returning to idle state.
	 * The send button's display is handled by updateSendButton (in scope during build);
	 * here we only need to show/hide the mic button based on whether the prompt is empty.
	 */
	syncMicSendVisibility(): void {
		if (!this.micButton || !this.plugin.settings.whisperSettings?.enabled) return;
		const isEmpty = (this.prompt ?? "").trim().length === 0;
		this.micButton.buttonEl.toggleClass("llm-hidden", !isEmpty);
		// Send button: opposite of mic — reach it as the next DOM sibling
		const sendEl = this.micButton.buttonEl.nextElementSibling as HTMLElement | null;
		if (sendEl) sendEl.toggleClass("llm-hidden", isEmpty);
	}

	/**
	 * Show or hide the mic button based on the current whisperSettings.enabled value.
	 * Called by the plugin after toggling the Transcription feature on or off, so that
	 * open chat containers reflect the new state without needing a reload.
	 *
	 * - Disabled: hide mic button, ensure send button is always visible.
	 * - Enabled:  restore the normal empty-input mic / non-empty send swap.
	 */
	syncMicButton(): void {
		if (!this.micButton) return;
		const enabled = this.plugin.settings.whisperSettings?.enabled ?? false;
		const sendEl = this.micButton.buttonEl.nextElementSibling as HTMLElement | null;
		if (!enabled) {
			// Hide the mic; make the send button unconditionally visible
			this.micButton.buttonEl.addClass("llm-hidden");
			if (sendEl) sendEl.removeClass("llm-hidden");
		} else {
			// Restore normal visibility logic based on prompt content
			const isEmpty = (this.prompt ?? "").trim().length === 0;
			this.micButton.buttonEl.toggleClass("llm-hidden", !isEmpty);
			if (sendEl) sendEl.toggleClass("llm-hidden", isEmpty);
		}
	}

	/**
	 * Request microphone access and start recording.
	 * `promptField` is passed so the transcript can be inserted on completion.
	 */
	private async startRecording(promptField: import("obsidian").TextAreaComponent): Promise<void> {
		let stream: MediaStream;
		// Check API availability first (not all Electron contexts expose this)
		if (!navigator.mediaDevices?.getUserMedia) {
			new Notice(
				"Microphone API not available. Try restarting Obsidian or checking system permissions.",
				6000,
			);
			return;
		}

		// On macOS, Electron requires an explicit permission request via systemPreferences
		// before getUserMedia will trigger the system dialog. Without this the call
		// silently fails or never shows the OS permission prompt.
		try {
			// eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron module; lazy require in a try/catch that no-ops where unavailable (no @types/electron by design)
			const electron = require("electron");
			const sp = electron?.remote?.systemPreferences ?? electron?.systemPreferences;
			if (sp?.askForMediaAccess) {
				const granted = await sp.askForMediaAccess("microphone");
				if (!granted) {
					new Notice(
						"Microphone access denied. Open System Settings → Privacy & Security → Microphone and enable Obsidian.",
						8000,
					);
					return;
				}
			}
		} catch {
			// systemPreferences not available (Linux/Windows) — continue to getUserMedia
		}

		try {
			stream = await navigator.mediaDevices.getUserMedia({ audio: true });
		} catch (err) {
			const errName = getErrorName(err);
			const msg =
				errName === "NotAllowedError"
					? "Microphone access denied. Open System Settings → Privacy & Security → Microphone and enable Obsidian."
					: errName === "NotFoundError"
					? "No microphone found. Please connect one and try again."
					: `Microphone error: ${errName} — ${getErrorMessage(err)}`;
			new Notice(msg, 7000);
			logger.error("[LLM Plugin] getUserMedia failed:", err);
			return;
		}

		// Confirm recording has started
		const recordingNotice = new Notice("🎙 Recording… click the button again to stop.", 0);

		this.audioChunks = [];

		// Pick the best available MIME type for this browser/Electron version
		const preferredMime =
			["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]
				.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";

		this.mediaRecorder = new MediaRecorder(stream, preferredMime ? { mimeType: preferredMime } : {});

		this.mediaRecorder.ondataavailable = (e: BlobEvent) => {
			if (e.data.size > 0) this.audioChunks.push(e.data);
		};

		this.mediaRecorder.onstop = async () => {
			// Stop all microphone tracks so the OS recording indicator goes away
			stream.getTracks().forEach((t) => t.stop());
			recordingNotice.hide();

			this.setMicState("transcribing");
			try {
				await this.handleTranscription(promptField);
			} catch (err) {
				// Unexpected error — show a notice so it's not silent
				new Notice(
					`Transcription error: ${err instanceof Error ? err.message : String(err)}`,
					5000,
				);
			} finally {
				// Always return the button to idle — no matter what happened
				this.setMicState("idle");
			}
		};

		this.mediaRecorder.start();
		this.setMicState("recording");
	}

	/** Stop an active recording — triggers `onstop` which runs the transcription. */
	private stopRecording(): void {
		if (this.mediaRecorder && this.mediaRecorder.state === "recording") {
			this.mediaRecorder.stop();
		}
	}

	/** Send accumulated audio chunks to WhisperService and insert/send the transcript. */
	private async handleTranscription(promptField: import("obsidian").TextAreaComponent): Promise<void> {
		if (!this.plugin.whisperService) {
			this.plugin.initWhisperService();
		}
		if (!this.plugin.whisperService) {
			new Notice("Whisper is not configured. Enable it in Settings → Transcription.");
			return;
		}

		const mimeType = this.mediaRecorder?.mimeType ?? "audio/webm";
		const audioBlob = new Blob(this.audioChunks, { type: mimeType });
		this.audioChunks = [];

		let transcript: string;
		try {
			const result = await this.plugin.whisperService.transcribeBlob(audioBlob, mimeType);
			transcript = result.transcript.trim();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Transcription failed: ${msg}`, 5000);
			return;
		}

		if (!transcript) {
			new Notice("No speech detected.");
			return;
		}

		const ws = this.plugin.settings.whisperSettings;

		/**
		 * Fire a synthetic `input` event after programmatically setting the textarea
		 * value. Obsidian's TextAreaComponent.onChange listens to this event, so
		 * without it the send button stays disabled and this.prompt isn't updated.
		 */
		const fireInputEvent = () => {
			promptField.inputEl.dispatchEvent(new Event("input", { bubbles: true }));
		};

		if (ws.autoSend && this._triggerSend) {
			// Inject transcript directly as a user message and send
			this.prompt = transcript;
			promptField.setValue(transcript);
			fireInputEvent();
			this._triggerSend();
		} else {
			// Append to whatever the user already typed (don't overwrite)
			const existing = promptField.getValue();
			const newVal   = existing ? `${existing} ${transcript}` : transcript;
			promptField.setValue(newVal);
			fireInputEvent(); // updates send-button state + this.prompt via onChange
			promptField.inputEl.focus();
			// Scroll textarea to end
			promptField.inputEl.setSelectionRange(newVal.length, newVal.length);
		}

		new Notice("✓ Transcript ready", 2000);
	}

	/**
	 * Append a skill indicator row above the response, showing which skill
	 * was active when this assistant message was generated.
	 */
	private appendSkillPanel(container: HTMLElement, skillName: string): void {
		const panel = container.createDiv({ cls: "llm-skill-panel" });
		const iconEl = panel.createSpan({ cls: "llm-skill-panel-icon" });
		setIcon(iconEl, "scroll-text");
		panel.createSpan({ cls: "llm-skill-panel-label", text: skillName });
	}

	/** Append a small attribution badge below the message showing which model/assistant answered. */
	private appendModelPanel(container: HTMLElement, label: string): void {
		const panel = container.createDiv({ cls: "llm-model-panel" });
		const iconEl = panel.createSpan({ cls: "llm-model-panel-icon" });
		setIcon(iconEl, "cpu");
		panel.createSpan({ cls: "llm-model-panel-label", text: label });
	}

	/**
	 * Append a collapsible tool-call disclosure panel above the response,
	 * showing which tools the agent invoked during this turn.
	 */
	private appendToolCallsPanel(container: HTMLElement, toolCalls: ToolCallRecord[]): void {
		const count = toolCalls.length;
		const details = container.createEl("details", { cls: "llm-tool-calls" });

		const summary = details.createEl("summary", { cls: "llm-tool-calls-summary" });
		const iconEl = summary.createSpan({ cls: "llm-tool-calls-icon" });
		setIcon(iconEl, "wrench");
		summary.createSpan({
			cls: "llm-tool-calls-label",
			text: count === 1 ? "1 tool call" : `${count} tool calls`,
		});
		const chevronEl = summary.createSpan({ cls: "llm-tool-calls-chevron" });
		setIcon(chevronEl, "chevron-down");

		const body = details.createDiv({ cls: "llm-tool-calls-body" });
		for (const tc of toolCalls) {
			const item = body.createDiv({ cls: "llm-tool-call-item" });
			item.createSpan({ cls: "llm-tool-call-name", text: tc.name });
			const inputStr = JSON.stringify(tc.input);
			const truncated = inputStr.length > 300 ? inputStr.slice(0, 297) + "…" : inputStr;
			item.createEl("code", { cls: "llm-tool-call-input", text: truncated });
		}
	}

	/**
	 * Append a collapsible "Sources" disclosure panel to the response container
	 * listing the vault files that contributed context to this response.
	 */
	private appendSourcesPanel(container: HTMLElement, sourcePaths: string[]): void {
		const details = container.createEl("details", { cls: "llm-rag-sources" });
		const summary = details.createEl("summary", { cls: "llm-rag-sources-summary" });
		summary.setText(`${sourcePaths.length} source${sourcePaths.length !== 1 ? "s" : ""}`);

		const list = details.createEl("ul", { cls: "llm-rag-sources-list" });
		for (const path of sourcePaths) {
			const item = list.createEl("li");
			const link = item.createEl("a", { cls: "llm-rag-source-link", text: path });
			link.addEventListener("click", (e) => {
				e.preventDefault();
				const file = this.plugin.app.vault.getAbstractFileByPath(path);
				if (file) {
					void this.plugin.app.workspace.getLeaf(false).openFile(file as import("obsidian").TFile);
				}
			});
		}
	}

	/**
	 * Append a collapsible "Web Sources" panel listing the URLs returned by
	 * the web_search tool during this response.
	 */
	private appendWebSourcesPanel(container: HTMLElement, sources: { title: string; url: string }[]): void {
		const details = container.createEl("details", { cls: "llm-web-sources" });
		const summary = details.createEl("summary", { cls: "llm-web-sources-summary" });
		setIcon(summary.createSpan({ cls: "llm-web-sources-icon" }), "globe");
		summary.createSpan({ text: `${sources.length} web source${sources.length !== 1 ? "s" : ""}` });

		const list = details.createEl("ul", { cls: "llm-web-sources-list" });
		for (const { title, url } of sources) {
			const item = list.createEl("li");
			const link = item.createEl("a", {
				cls: "llm-web-source-link",
				text: title || url,
				href: url,
			});
			link.setAttribute("target", "_blank");
			link.setAttribute("rel", "noopener noreferrer");
		}
	}

	// ── Memory helpers ────────────────────────────────────────────────────────

	/**
	 * Append a small indicator to the assistant message container showing that
	 * recalled memories were injected for this generation.
	 */
	private appendMemoryIndicator(container: HTMLElement): void {
		const panel = container.createDiv({ cls: "llm-memory-panel" });
		const iconEl = panel.createSpan({ cls: "llm-memory-panel-icon" });
		setIcon(iconEl, "brain");
		panel.createSpan({ cls: "llm-memory-panel-label", text: "Memory recalled" });
	}

	/**
	 * Append a small indicator showing which assistant was active for this generation.
	 */
	private appendAssistantIndicator(container: HTMLElement, assistantName: string): void {
		const panel = container.createDiv({ cls: "llm-assistant-panel" });
		const iconEl = panel.createSpan({ cls: "llm-assistant-panel-icon" });
		setIcon(iconEl, "bot");
		panel.createSpan({ cls: "llm-assistant-panel-label", text: assistantName });
	}

	/**
	 * Append a small routing indicator showing which assistant the Obsidian Agent
	 * delegated to via the invoke_assistant tool.
	 */
	private appendAgentRoutingIndicator(container: HTMLElement, assistantName: string): void {
		const panel = container.createDiv({ cls: "llm-agent-routing-panel" });
		const iconEl = panel.createSpan({ cls: "llm-agent-routing-panel-icon" });
		setIcon(iconEl, "waypoints");
		panel.createSpan({ cls: "llm-agent-routing-panel-label", text: `Routed to ${assistantName}` });
	}

	private appendTokenUsage(container: HTMLElement, inputTokens: number, outputTokens: number): void {
		const panel = container.createDiv({ cls: "llm-token-usage" });
		const iconEl = panel.createSpan({ cls: "llm-token-usage-icon" });
		setIcon(iconEl, "zap");
		const fmt = (n: number) => n.toLocaleString();
		panel.createSpan({ text: `↑ ${fmt(inputTokens)}  ↓ ${fmt(outputTokens)} tokens` });
	}

	/**
	 * Build a callModel wrapper for the active provider, used by MemoryService
	 * to run the extraction prompt.
	 */
	private buildMemoryCallModel(): ((system: string, user: string) => Promise<string>) | null {
		const { model, modelType } = getViewInfo(this.plugin, this.viewType);

		if (modelType === claude) {
			return async (system: string, user: string) => {
				const client = createAnthropicClient(this.plugin.settings.claudeAPIKey);
				const resp = await client.messages.create({
					model,
					max_tokens: 1024,
					system,
					messages: [{ role: "user", content: user }],
				});
				const block = resp.content[0];
				return block.type === "text" ? block.text : "";
			};
		}

		if (modelType === gemini) {
			return async (system: string, user: string) => {
				const client = new GoogleGenAI({ apiKey: this.plugin.settings.geminiAPIKey });
				const resp = await client.models.generateContent({
					model,
					contents: [{ role: "user", parts: [{ text: user }] }],
					config: { systemInstruction: system },
				});
				return resp.text?.trim() ?? "";
			};
		}

		// OpenAI-compatible (openAI, mistral, ollama, lmStudio)
		if (
			modelType === openAI ||
			modelType === mistral ||
			modelType === ollama ||
			modelType === lmStudio
		) {
			return async (system: string, user: string) => {
				const client = this.createOpenAIClient(modelType);
				const resp = await client.chat.completions.create({
					model,
					max_tokens: 1024,
					temperature: 0.3,
					messages: [
						{ role: "system", content: system },
						{ role: "user", content: user },
					],
				});
				return resp.choices[0]?.message?.content?.trim() ?? "";
			};
		}

		return null;
	}

	/**
	 * Run memory extraction from the current conversation and write to vault.
	 * Called manually (extract button) or automatically at end-of-chat.
	 */
	async extractMemories(): Promise<void> {
		const messages = this.getMessages();
		if (messages.length === 0) {
			new Notice("No conversation to extract memories from.");
			return;
		}
		if (!this.plugin.memoryService) {
			new Notice("Memory is not enabled. Enable it in Settings → Memory.");
			return;
		}
		const callModel = this.buildMemoryCallModel();
		if (!callModel) {
			new Notice("Memory extraction is not supported for the current provider.");
			return;
		}
		new Notice("Extracting memories…");

		// Determine the extraction scope:
		// - If a project is active: write to the project's memories folder
		// - Else if an assistant is active: write to the assistant's memories folder
		// - Otherwise: write to global memories folder
		const activeProjectId = this.plugin.settings.projectSettings?.activeProjectId;
		const activeProject = activeProjectId
			? this.plugin.projectManager?.getProject(activeProjectId)
			: null;
		const activeAssistantId = this.plugin.settings.assistantSettings?.activeAssistantId;
		const activeAssistant = activeAssistantId
			? this.plugin.assistantManager?.getAssistant(activeAssistantId)
			: null;

		const scope = activeProject ? "project"
			: activeAssistant ? "assistant"
			: "global";
		// MemoryService uses the id (slug) as the folder name for assistants, display name for projects
		const scopeName = activeProject?.name ?? activeAssistant?.id;

		try {
			await this.plugin.memoryService.extractAndSave(
				messages,
				scope,
				scopeName,
				callModel,
			);
		} catch (e) {
			logger.error("[Memory] Extraction failed:", e);
			new Notice("Memory extraction failed — see console for details.");
		}
	}

	newChat() {
		// Auto-extract memories at end-of-chat if the feature and trigger are configured
		const memSettings = this.plugin.settings.memorySettings;
		if (
			this.useMemory &&
			memSettings?.enabled &&
			memSettings.extractionTrigger === "end-of-chat" &&
			this.plugin.memoryService &&
			this.getMessages().length > 0
		) {
			// Fire-and-forget — don't block the UI
			this.extractMemories().catch((e) =>
				logger.error("[Memory] End-of-chat extraction failed:", e)
			);
		}

		this.historyMessages.empty();
		this.claudeCodeSessionId = null;
		this.pendingToolCalls = [];
		this.pendingWebSources = [];
		this.allToolCallsByTurn = new Map();
		this.allSkillsByTurn = new Map();
		this.allModelsByTurn = new Map();
		this.lastTokenUsage = null;
		this.displayNoChatView(this.historyMessages);

		// Reset active file chip state, then re-evaluate from the current setting.
		// Without this, toggling the setting or switching chats left stale chip state.
		this.useActiveFileContext = false;
		this.activeFileForChip = null;
		this.localContextPaths = [];
		this.scanButton?.buttonEl.removeClass("is-active");

		const settingType = getSettingType(this.viewType);
		if (
			this.viewType !== "widget" &&
			this.plugin.settings.enableFileContext &&
			this.plugin.settings[settingType].contextSettings.includeActiveFile
		) {
			const activeFile = this.getActiveMarkdownFile();
			if (activeFile) {
				this.useActiveFileContext = true;
				this.activeFileForChip = { name: activeFile.name, path: activeFile.path };
				this.scanButton?.buttonEl.addClass("is-active");
			}
		}

		// A new chat has no project association — clear so the chip strip
		// doesn't carry over a project from the previously loaded conversation.
		if (this.plugin.settings.projectSettings?.activeProjectId) {
			this.plugin.settings.projectSettings = {
				...this.plugin.settings.projectSettings,
				activeProjectId: null,
			};
			void this.plugin.saveSettings();
		}

		// Clear per-chat state for Chat Details panel
		this.lastRecalledMemories = [];

		this.syncChips(); // also calls pushChatDetailsState()

		// Memory recall is always active when the feature is enabled.
		this.useMemory = !!this.plugin.settings.memorySettings?.enabled;
	}
}

// ── RAG helpers ───────────────────────────────────────────────────────────────

/** Format raw search results into an injectable markdown context block. */
function formatRagResultsAsContext(results: import("RAG/VaultIndexer").SearchResult[]): string {
	const lines: string[] = [
		"## Relevant notes from your vault",
		"",
		"The following excerpts were retrieved based on semantic similarity to your query.",
		"Use them to inform your response where relevant.",
		"",
	];
	for (const result of results) {
		lines.push(`### ${result.filePath}`);
		lines.push(result.text);
		lines.push("");
	}
	return lines.join("\n");
}

/**
 * Extract vault-relative file paths from a formatted RAG context block.
 * Looks for `### path/to/note.md` lines produced by formatRagResultsAsContext.
 */
function extractRagSourcePaths(contextText: string): string[] {
	const paths: string[] = [];
	for (const line of contextText.split("\n")) {
		const match = line.match(/^### (.+\.md)$/);
		if (match) paths.push(match[1]);
	}
	return paths;
}
