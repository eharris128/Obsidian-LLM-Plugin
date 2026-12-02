import { Plugin, WorkspaceLeaf, Platform, addIcon, Notice, normalizePath, requestUrl, TFile } from "obsidian";
import { logger } from "./utils/logger";
import { getErrorMessage } from "utils/errorUtils";
import { AdapterWithBasePath, WorkspaceWithRightSplit } from "./Types/obsidian-internals";
import {
	AssistantSettings,
	FeatureSettings,
	HistoryItem,
	ImageQuality,
	ImageSize,
	McpServerSettings,
	MemorySettings,
	ObsidianAgentSettings,
	ProjectSettings,
	RAGSettings,
	ResponseFormat,
	SearxngSettings,
	SkillsSettings,
	ToolSettings,
	ViewSettings,
	WhisperSettings,
} from "./Types/types";
import { WhisperService } from "./Whisper/WhisperService";
import { SidecarManager } from "./Whisper/SidecarManager";
import { SearxngService } from "./WebSearch/SearxngService";
import { ObsidianAgent } from "Plugin/ObsidianAgent/ObsidianAgent";
import { AssistantManager } from "Assistants/AssistantManager";
import { ProjectManager } from "Projects/ProjectManager";
import { MemoryService } from "Memory/MemoryService";
import { SkillRegistry } from "Skills/SkillRegistry";
import { VaultIndexer } from "RAG/VaultIndexer";
import { VectorStore } from "RAG/VectorStore";
import { EmbeddingService, DEFAULT_EMBEDDING_MODELS } from "RAG/EmbeddingService";
// Type-only — erased at build time, so this does NOT pull in the MCP SDK's node:http
// dependency chain at plugin load. The real module is loaded lazily in initMcpServer().
import type { McpTransportServer } from "mcp/transport";
import { generateMcpToken } from "mcp/token";

import { History } from "History/HistoryHandler";
import { ChatHistory } from "services/ChatHistory";
import { FAB } from "Plugin/FAB/FAB";
import { StatusBarButton } from "Plugin/StatusBar/StatusBarButton";
import { RecentChatsButton } from "Plugin/StatusBar/RecentChatsButton";
import { ChatModal2 } from "Plugin/Modal/ChatModal2";
import { TAB_VIEW_TYPE, WidgetView } from "Plugin/Widget/Widget";
import { CHATS_VIEW_TYPE, ChatsView } from "Plugin/ChatsView/ChatsView";
import { CHAT_DETAILS_VIEW_TYPE, ChatDetailsView } from "Plugin/ChatDetailsView/ChatDetailsView";
import SettingsView from "Settings/SettingsView";
import { changedMeaning, normalizeMode } from "services/PermissionGate";
import { migratePlaintextSecrets, resolveSecrets, storeCredential, withoutSecretValues, type CredentialField, type LinearWorkspace } from "services/Secrets";
import { getApiKeyValidity } from "utils/utils";
import { DISCOVERABLE_PROVIDERS, fetchProviderModels, registerDiscovered, type DiscoverableProvider, type DiscoveredModel } from "services/ModelDiscovery";
import { models, modelNames, buildOllamaModels, buildLMStudioModels, isClaudeCodeModel } from "utils/models";
import {
	messages as messagesEndpoint,
	claudeSonnet55Model,
	openAI,
	claude,
	gemini,
} from "utils/constants";
import { ConversationRegistry } from "Plugin/Components/ConversationRegistry";
import {
	DesktopOperatingSystem,
	MobileOperatingSystem,
	OperatingSystem,
} from "services/OperatingSystem";
import {
	DesktopFileSystem,
	MobileFileSystem,
	FileSystem,
} from "services/FileSystem";

export interface LLMPluginSettings {
	currentIndex: number;
	currentView: string | null;
	modalSettings: ViewSettings;
	widgetSettings: ViewSettings;
	fabSettings: ViewSettings;
	promptHistory: HistoryItem[];
	chatHistoryEnabled: boolean;
	chatHistoryMigrated: boolean;
	chatHistoryFolder: string;
	claudeAPIKey: string;
	claudeCodeOAuthToken: string;
	/** Full path of the `claude` executable; empty means search for it automatically. */
	claudeCodePath: string;
	/**
	 * For each key above, the name of the secret (in Obsidian's secret storage) that holds it. The key
	 * values on this object are filled from there when settings load and are never written to data.json.
	 */
	secretNames: Partial<Record<CredentialField, string>>;
	linearWorkspaces: LinearWorkspace[];
	geminiAPIKey: string;
	mistralAPIKey: string;
	openAIAPIKey: string;
	showFAB: boolean;
	showRibbonIcon: boolean;
	showAssistantLogo: boolean;
	showAgentBrandIcon: boolean;
	enableFileContext: boolean;
	defaultModel: string;
	defaultAgentMode: boolean;
	ollamaHost: string;
	ollamaModels: string[];
	ollamaContextWindows: Record<string, number>;
	/** Models the cloud providers listed for the user's keys, beyond the built-in catalog. */
	discoveredModels: Partial<Record<DiscoverableProvider, DiscoveredModel[]>>;
	/** When `discoveredModels` was last refreshed (ms since the epoch), per provider. */
	discoveredModelsFetchedAt: Partial<Record<DiscoverableProvider, number>>;
	/** When a refresh was last tried (success or not), so a failing one isn't repeated on every start. */
	discoveredModelsTriedAt: Partial<Record<DiscoverableProvider, number>>;
	lmStudioHost: string;
	lmStudioModels: string[];
	emptyChatAvatar: string;
	fabViewHeight?: number;
	/** Last directory used by the /attach local file picker (desktop only). */
	lastLocalPickerDirectory?: string;
	showStatusBarButton: boolean;
	useSpecialAnimation: boolean;
	ragSettings: RAGSettings;
	skillsSettings: SkillsSettings;
	memorySettings: MemorySettings;
	projectSettings: ProjectSettings;
	assistantSettings: AssistantSettings;
	toolSettings: ToolSettings;
	obsidianAgentSettings: ObsidianAgentSettings;
	/** Whisper speech-to-text settings (voice input + file transcription). */
	whisperSettings: WhisperSettings;
	/** SearXNG web search settings. */
	searxngSettings: SearxngSettings;
	/** Built-in MCP (Model Context Protocol) server settings. */
	mcpServerSettings: McpServerSettings;
	/**
	 * Root vault folder for all AI feature data (default "AI").
	 * Skills live at <rootVaultFolder>/Skills/<skill-name>/SKILL.md.
	 * Future features (Assistants, Projects, Memories, Chats) will also
	 * live under this root.
	 */
	rootVaultFolder: string;
	/**
	 * Master feature gates — each controls whether the corresponding feature tab
	 * appears in the settings sidebar and (for features with an `enabled` flag)
	 * whether that feature is active. All off by default so new users start with
	 * a clean, uncluttered experience.
	 */
	featureSettings: FeatureSettings;
	/**
	 * Vault-relative path to the general instructions file injected into every
	 * conversation (all models, assistants, and the Obsidian Agent).
	 * Defaults to "AI/AGENTS.md". Empty string = disabled.
	 */
	agentsFilePath: string;
	/** Set to true after the first-run Notice has been shown — prevents repeat on subsequent loads. */
	hasOnboarded: boolean;
}

const defaultSettings = {
	model: claudeSonnet55Model,
	modelName: "Claude Sonnet 5.5",
	modelType: claude,
	modelEndpoint: messagesEndpoint,
	endpointURL: "/v1/messages",
	historyIndex: -1,
	historyFilePath: null as string | null,
	imageSettings: {
		numberOfImages: 1,
		response_format: "url" as ResponseFormat,
		size: "1024x1024" as ImageSize,
		quality: "medium" as ImageQuality,
	},
	chatSettings: {
		maxTokens: 0,
		temperature: 0.65,
		GPT4All: {},
		openAI: {
			frequencyPenalty: 0,
			logProbs: false,
			topLogProbs: null,
			presencePenalty: 0,
			responseFormat: "",
			topP: 1,
		},
	},
	contextSettings: {
		includeActiveFile: true,
		includeSelection: true,
		selectedFiles: [],
		maxContextTokensPercent: 70, // 70% for context, 30% for response
		showModelLabel: false, // Show model/assistant name below each response
	},
	agentSettings: {
		permissionMode: "manual" as import("./Types/types").PermissionMode,
	},
};

export const DEFAULT_SETTINGS: LLMPluginSettings = {
	currentIndex: -1,
	currentView: null,
	modalSettings: {
		...defaultSettings,
	},
	widgetSettings: {
		...defaultSettings,
	},
	fabSettings: {
		...defaultSettings,
	},
	promptHistory: [],
	chatHistoryEnabled: true,
	chatHistoryMigrated: false,
	chatHistoryFolder: "LLM Chats",
	openAIAPIKey: "",
	claudeAPIKey: "",
	mistralAPIKey: "",
	claudeCodeOAuthToken: "",
	claudeCodePath: "",
	secretNames: {},
	linearWorkspaces: [],
	geminiAPIKey: "",
	//this setting determines whether or not fab is shown by default
	showFAB: false,
	showRibbonIcon: false,
	showAssistantLogo: true,
	showAgentBrandIcon: true,
	enableFileContext: false,
	defaultModel: "",
	defaultAgentMode: false,
	ollamaHost: "http://localhost:11434",
	ollamaModels: [],
	ollamaContextWindows: {},
	discoveredModels: {},
	discoveredModelsFetchedAt: {},
	discoveredModelsTriedAt: {},
	lmStudioHost: "http://localhost:1234",
	lmStudioModels: [],
	emptyChatAvatar: "llm-gal",
	showStatusBarButton: false,
	useSpecialAnimation: false,
	ragSettings: {
		enabled: false,
		embeddingProvider: "onnx" as const,
		embeddingModel: DEFAULT_EMBEDDING_MODELS["onnx"],
		excludedFolders: [],
		topK: 5,
		lastIndexed: null,
		indexedFileCount: 0,
		modelCached: false,
	},
	skillsSettings: {
		enabledSkills: {},
	},
	memorySettings: {
		enabled: false,
		extractionTrigger: "manual" as const,
		recallTopK: 5,
		recallAlways: false,
	},
	projectSettings: {
		activeProjectId: null,
	},
	assistantSettings: {
		activeAssistantId: null,
	},
	toolSettings: {
		disabledTools: ["run_shell_command"],
		maxToolCalls: 10,
		shellCommandOptedIn: false,
	},
	obsidianAgentSettings: {
		enabled: false,
		enableWebSearch: false,
		availableSkills: {},
		availableAssistants: {},
		agentGuidanceFile: "",
	},
	whisperSettings: {
		enabled: false,
		backend: "openai" as const,
		sidecarHost: "http://localhost:8765",
		whisperModel: "medium.en",
		language: "",
		includeTimestamps: false,
		outputFolder: "Transcripts",
		autoOpenNote: true,
		autoSend: false,
		lastPickerDirectory: "",
	},
	searxngSettings: {
		enabled: false,
		host: "http://localhost:8080",
		maxResults: 5,
	},
	mcpServerSettings: {
		enabled: false,
		port: 27125,
		token: "",
	},
	rootVaultFolder: "",
	agentsFilePath: "AI/AGENTS.md",
	hasOnboarded: false,
	featureSettings: {
		obsidianAgent: false,
		transcription: false,
		projects: false,
		assistants: false,
		memory: false,
		vaultSearch: false,
		mcpServer: false,
	},
};

/**
 * Merges saved settings with defaults, ensuring every object-typed key at
 * up to two levels of nesting gets new default fields rather than being
 * silently dropped when a key is added to DEFAULT_SETTINGS in a future release.
 * Arrays and primitives are taken from saved data as-is (saved wins).
 */
function mergeSettingsWithDefaults(
	defaults: LLMPluginSettings,
	saved: Record<string, unknown>,
): LLMPluginSettings {
	const result = { ...defaults, ...saved };
	for (const key of Object.keys(defaults) as (keyof LLMPluginSettings)[]) {
		const def = defaults[key];
		const sav = saved[key];
		if (def === null || typeof def !== "object" || Array.isArray(def)) continue;
		// One level deep
		const merged = { ...def, ...(sav as object ?? {}) };
		// Two levels deep — handles nested records and sub-setting objects
		for (const nestedKey of Object.keys(def)) {
			const nestedDef = (def as Record<string, unknown>)[nestedKey];
			const nestedSav = (sav as Record<string, unknown> | undefined)?.[nestedKey];
			if (nestedDef === null || typeof nestedDef !== "object" || Array.isArray(nestedDef)) continue;
			(merged as Record<string, unknown>)[nestedKey] = {
				...nestedDef,
				...(nestedSav ?? {}),
			};
		}
		(result as unknown as Record<string, unknown>)[key] = merged;
	}
	return result;
}

/** The provider (`type`) of a model id in the catalog, or undefined if it isn't listed. */
function providerOfModel(id: string): string | undefined {
	return Object.values(models).find((m) => m.model === id)?.type;
}

export default class LLMPlugin extends Plugin {
	fileSystem!: FileSystem;
	os!: OperatingSystem;
	settings!: LLMPluginSettings;
	history!: History;
	chatHistory!: ChatHistory;
	fab!: FAB;
	conversationRegistry!: ConversationRegistry;
	ribbonIconEl: HTMLElement | null = null;
	statusBarButton!: StatusBarButton;
	recentChatsButton!: RecentChatsButton;
	/** Transient — set before opening the widget so it can auto-load the right conversation. */
	pendingWidgetHistoryIndex: number = -1;
	/** Transient — set before opening the widget to auto-load a chat file by vault path. */
	pendingWidgetFilePath: string | null = null;
	/** RAG vault indexer — initialized after settings load, null if RAG is disabled or misconfigured. */
	vaultIndexer: VaultIndexer | null = null;
	/** Memory service — initialized after settings load, null if memory is disabled. */
	memoryService: MemoryService | null = null;
	/** Debounce timers keyed by file path — prevents hammering the embedding API on rapid saves. */
	private ragDebounceTimers: Map<string, number> = new Map();
	/** Skills registry — always initialized; folder is configurable in settings. */
	skillRegistry!: SkillRegistry;
	/** Projects registry — always initialized; folder derived from rootVaultFolder. */
	projectManager!: ProjectManager;
	/** Assistants registry — always initialized; folder derived from rootVaultFolder. */
	assistantManager!: AssistantManager;
	/** Obsidian Agent — always initialized; active when obsidianAgentSettings.enabled is true. */
	obsidianAgent!: ObsidianAgent;
	/** Whisper transcription service — null if whisperSettings.enabled is false. */
	whisperService: WhisperService | null = null;
	/** Manages the local Python sidecar server lifecycle and dependency detection. */
	sidecarManager: SidecarManager = new SidecarManager(this);
	/** SearXNG web search service — null if searxngSettings.enabled is false. */
	searxngService: SearxngService | null = null;
	/** Built-in MCP server — null if mcpServerSettings.enabled is false or the platform isn't desktop. */
	mcpServer: McpTransportServer | null = null;
	/**
	 * The most recently focused widget leaf. Updated by the active-leaf-change event.
	 * Used to route "open chat file" and similar actions to the correct widget when
	 * multiple chat widget tabs are open simultaneously.
	 */
	lastFocusedWidgetLeaf: WorkspaceLeaf | null = null;

	async onload() {
		// Register custom icons that aren't in the Obsidian-bundled version of Lucide.
		// addIcon uses a 0 0 100 100 viewBox; scale the 24x24 Lucide paths up by 100/24 ≈ 4.1667.
		// Wrapping in a <g transform="scale(4.1667)"> is the simplest approach — stroke-width
		// scales proportionally to ~8.3pt which matches other sidebar icons at this size.
		addIcon(
			"stone",
			`<g transform="scale(4.1667)" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
			  <path d="M11.264 2.205A4 4 0 0 0 6.42 4.211l-4 8a4 4 0 0 0 1.359 5.117l6 4a4 4 0 0 0 4.438 0l6-4a4 4 0 0 0 1.576-4.592l-2-6a4 4 0 0 0-2.53-2.53z"/>
			  <path d="M11.99 22 14 12l7.822 3.184"/>
			  <path d="M14 12 8.47 2.302"/>
			</g>`
		);
		addIcon(
			"blocks",
			`<g transform="scale(4.1667)" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
			  <rect width="7" height="7" x="14" y="3" rx="1"/>
			  <path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3"/>
			</g>`
		);

		this.fileSystem = Platform.isDesktop
			? new DesktopFileSystem()
			: new MobileFileSystem(this);
		this.os = Platform.isDesktop
			? new DesktopOperatingSystem()
			: new MobileOperatingSystem();
		await this.loadSettings();

		// Auto-populate the Claude Code OAuth token from the macOS Keychain if not set.
		if (!this.settings.claudeCodeOAuthToken) {
			const token = await this.readClaudeCodeTokenFromKeychain();
			if (token) {
				try {
					storeCredential(this.settings, this.app.secretStorage, "claudeCodeOAuthToken", token);
					await this.saveSettings();
				} catch (error) {
					// Never let this stop the plugin loading: keep the token in memory for this session.
					this.settings.claudeCodeOAuthToken = token;
					logger.warn("[LLM Plugin] Could not save the Claude Code token to the secret storage:", getErrorMessage(error));
				}
			}
		}

		// Show a one-time welcome Notice on first load (new installs and upgraders alike).
		if (!this.settings.hasOnboarded) {
			new Notice(
				"👋 Large Language Models: your chats are saved as markdown files in your vault. " +
				"Open Settings → Large Language Models to add an API key and get started.",
				10000
			);
			this.settings.hasOnboarded = true;
			await this.saveSettings();
		}

		// Configure ONNX env before any pipeline call — sets cache dir to the
		// plugin's OS path so transformers.js uses Node.js https (not browser
		// fetch), bypassing Obsidian's Content Security Policy. Desktop-only:
		// local ONNX embeddings need Node and the vault's OS base path, and a
		// desktop-synced data.json must not arm embedding attempts on mobile.
		if (Platform.isDesktop) {
			const vaultBasePath = (this.app.vault.adapter as unknown as AdapterWithBasePath).basePath ?? "";
			// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; lazily required inside the Platform.isDesktop block
			const pluginOsDir = require("path").join(vaultBasePath, this.manifest.dir);
			EmbeddingService.configure(pluginOsDir);
		}

		this.initVaultIndexer();
		if (Platform.isDesktop && this.settings.ragSettings?.enabled && this.settings.ragSettings?.modelCached
				&& (this.settings.ragSettings?.embeddingProvider ?? "onnx") === "onnx") {
			EmbeddingService.loadOnnx().catch(e => logger.error("[RAG] Failed to warm up ONNX model:", e));
		}
		this.initMemoryService();
		this.initWhisperService();
		this.initSearxngService();
		this.initMcpServer().catch((e) => logger.error("[MCP] Failed to initialise server:", e));
		if (Platform.isDesktop) {
			this.registerRagVaultEvents();
		}
		this.skillRegistry = new SkillRegistry(this.app);
		this.projectManager = new ProjectManager(this.app);
		this.assistantManager = new AssistantManager(this.app);
		this.obsidianAgent = new ObsidianAgent(this);
		// Skills, Projects, and Assistants are in the vault — wait for layout ready before scanning.
		// Only initialise if the user has configured a root vault folder; otherwise these are no-ops
		// and no folders are created (consistent with Obsidian's own core plugin behaviour).
		this.app.workspace.onLayoutReady(async () => {
			if (this.settings.rootVaultFolder) {
				await this.skillRegistry.seedBuiltinSkills();
				await this.skillRegistry.setFolder(this.skillsFolder);
				await this.projectManager.setFolder(this.projectsFolder);
				await this.assistantManager.setFolder(this.assistantsFolder);
			}
			this.registerSkillVaultEvents();
			this.registerProjectVaultEvents();
			this.registerAssistantVaultEvents();
		});
		this.registerOllamaModels();
		this.registerLMStudioModels();
		this.registerDiscoveredModels();
		this.refreshStaleDiscoveredModels();
		await this.checkForAPIKeyBasedModel();
		this.registerRibbonIcons();
		this.registerCommands();
		this.conversationRegistry = new ConversationRegistry();
		this.settings.currentIndex = -1;
		await this.saveSettings();

		this.registerView(TAB_VIEW_TYPE, (tab) => new WidgetView(tab, this));
		this.registerView(CHATS_VIEW_TYPE, (leaf) => new ChatsView(leaf, this));
		this.registerView(CHAT_DETAILS_VIEW_TYPE, (leaf) => new ChatDetailsView(leaf, this));

		// Track which widget leaf the user most recently focused so that file-open
		// actions (from ChatsView, ChatsSidebar, file view-action buttons, etc.) are
		// routed to the correct widget when multiple widget tabs are open.
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				if (leaf && leaf.view instanceof WidgetView) {
					this.lastFocusedWidgetLeaf = leaf;
				}
			})
		);

		// This adds a settings tab so the user can configure various aspects of the plugin
		this.fab = new FAB(this);
		this.statusBarButton = new StatusBarButton(this);
		this.recentChatsButton = new RecentChatsButton(this, this.statusBarButton);
		this.addSettingTab(new SettingsView(this.app, this, this.fab));
		if (this.settings.showFAB) {
			window.setTimeout(() => {
				this.fab.regenerateFAB();
			}, 500);
		}
		if (this.settings.showStatusBarButton) {
			window.setTimeout(() => {
				this.statusBarButton.generate();
				this.recentChatsButton.generate();
			}, 500);
		}
		this.history = new History(this);
		this.chatHistory = new ChatHistory(this);
		this.registerChatFileViewAction();
	}

	/**
	 * Register workspace events that add a persistent "Open in chat widget" action
	 * button to every open chat history file, regardless of which tab is active.
	 *
	 * Uses a per-leaf Map so buttons survive tab switches — the button is added
	 * once when the leaf shows a chat file and removed only when the leaf navigates
	 * away from it or is closed.
	 */
	private registerChatFileViewAction() {
		// leaf → { button element, file path it was created for }
		const leafButtons = new Map<WorkspaceLeaf, { el: HTMLElement; path: string }>();

		const isChatFilePath = (path: string): boolean => {
			const chatFolder = this.settings.chatHistoryFolder || "LLM Chats";
			return (
				path.startsWith(chatFolder + "/") ||
				(path.startsWith(this.projectsFolder + "/") && path.includes("/chats/"))
			);
		};

		const attachAll = () => {
			// 1. Iterate every open leaf; add/update buttons as needed.
			this.app.workspace.iterateAllLeaves((leaf) => {
				// Structural view: MarkdownView's file/containerEl/addAction
				// without importing the concrete view class.
				const view = leaf.view as {
					file?: TFile;
					containerEl?: HTMLElement;
					addAction?: (icon: string, title: string, callback: (evt: MouseEvent) => unknown) => HTMLElement;
				};
				const file = view?.file;
				const path = file?.extension === "md" ? file.path : null;

				const existing = leafButtons.get(leaf);

				// Nothing to do — same leaf, same file, button already present.
				if (existing && existing.path === path) return;

				// File changed or leaf no longer has a chat file — remove stale button.
				if (existing) {
					existing.el.remove();
					leafButtons.delete(leaf);
				}

				if (!path || !isChatFilePath(path)) return;
				if (typeof view.addAction !== "function") return;

				// Remove any stale button left in the DOM from a previous plugin load.
				// view.addAction() appends to a persistent view-header element that
				// survives hot-reloads; the leafButtons Map is fresh each load and
				// won't find the old element, so we must scrub it from the DOM first
				// or we'll end up with duplicate buttons.
				const stale = view.containerEl
					?.querySelector?.(".llm-open-in-widget-action");
				stale?.remove();

				const btn: HTMLElement = view.addAction(
					"bot-message-square",
					"Open in chat widget",
					async () => {
						// Transform THIS leaf in-place into a chat widget.
						// The user clicked the button in a specific tab — the natural expectation
						// is that THAT tab becomes the chat widget, not some other open tab.
						await leaf.setViewState({ type: TAB_VIEW_TYPE, active: true });
						void this.app.workspace.revealLeaf(leaf);
						// leaf.view is now a WidgetView; load the chat file directly.
						await (leaf.view as WidgetView).loadChatFile(path);
					}
				);
				btn.addClass("llm-open-in-widget-action");
				leafButtons.set(leaf, { el: btn, path });
			});

			// 2. Remove entries for leaves that are no longer open.
			for (const [leaf, { el }] of leafButtons) {
				let found = false;
				this.app.workspace.iterateAllLeaves((l) => { if (l === leaf) found = true; });
				if (!found) {
					el.remove();
					leafButtons.delete(leaf);
				}
			}
		};

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => attachAll())
		);

		this.registerEvent(
			this.app.workspace.on("layout-change", () => attachAll())
		);
	}

	/**
	 * Re-renders the empty state in every open chat view so display setting
	 * changes (e.g. avatar) are visible immediately without a plugin reload.
	 */
	refreshAllEmptyStates() {
		this.fab.refreshEmptyState();
		this.statusBarButton.refreshEmptyState();
		this.app.workspace.getLeavesOfType(TAB_VIEW_TYPE).forEach((leaf: WorkspaceLeaf) => {
			(leaf.view as WidgetView).refreshEmptyState();
		});
	}

	/** Re-render the chip strip in every live chat view (e.g. after the AGENTS.md path changes). */
	refreshAllChips() {
		this.fab?.syncChips();
		this.statusBarButton?.syncChips();
		for (const leaf of this.app.workspace.getLeavesOfType(TAB_VIEW_TYPE)) {
			(leaf.view as WidgetView).syncChips();
		}
	}

	/** Show or hide the mic button in every live chat view (called after toggling Transcription). */
	refreshAllMicButtons() {
		this.fab?.syncMicButton();
		this.statusBarButton?.syncMicButton();
		for (const leaf of this.app.workspace.getLeavesOfType(TAB_VIEW_TYPE)) {
			(leaf.view as WidgetView).syncMicButton();
		}
	}

	/** Open a chat markdown file in the widget tab, creating the widget if needed. */
	async openChatFileInWidget(filePath: string): Promise<void> {
		const { workspace } = this.app;
		const tabs = workspace.getLeavesOfType(TAB_VIEW_TYPE);

		if (tabs.length > 0) {
			// Route to the best available widget:
			// 1. Last focused widget leaf (preferred — user's most recent context)
			// 2. Currently active leaf if it's a widget
			// 3. First widget leaf (fallback)
			let leaf: WorkspaceLeaf;
			if (this.lastFocusedWidgetLeaf && tabs.includes(this.lastFocusedWidgetLeaf)) {
				leaf = this.lastFocusedWidgetLeaf;
			} else {
				const activeWidgetView = workspace.getActiveViewOfType(WidgetView);
				const activeLeaf = activeWidgetView?.leaf;
				leaf = (activeLeaf && tabs.includes(activeLeaf))
					? activeLeaf
					: tabs[0];
			}
			void workspace.revealLeaf(leaf);
			await (leaf.view as WidgetView).loadChatFile(filePath);
		} else {
			// No widget open — set pending path and open a new tab; onOpen() will load it
			this.pendingWidgetFilePath = filePath;
			const leaf = workspace.getLeaf("tab");
			await leaf.setViewState({ type: TAB_VIEW_TYPE, active: true });
			void workspace.revealLeaf(leaf);
		}
	}

	/** Open (or reveal) the widget in the right sidebar with a specific chat file pre-loaded. */
	async openChatFileInSidebar(filePath: string): Promise<void> {
		this.pendingWidgetFilePath = filePath;
		await this.activateSidebar();
	}

	/** Open a chat file in the FAB popover. */
	openChatFileInFAB(filePath: string): void {
		this.fab.openAtHistoryFile(filePath);
	}

	/** Open a chat file in the status-bar popover ("Ask AI" button). */
	openChatFileInPopover(filePath: string): void {
		this.statusBarButton.openAtHistoryFile(filePath);
	}

	/**
	 * Register vault file events to keep the RAG index incrementally up-to-date.
	 * Modify events are debounced (2 s) so rapid autosaves don't hammer the embedding API.
	 * Uses Obsidian's registerEvent so listeners are automatically cleaned up on unload.
	 */
	private registerRagVaultEvents(): void {
		const DEBOUNCE_MS = 2000;

		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (!this.vaultIndexer || !this.settings.ragSettings?.enabled) return;
				if (!(file instanceof TFile) || file.extension !== "md") return;

				const path = file.path;
				const existing = this.ragDebounceTimers.get(path);
				if (existing) window.clearTimeout(existing);

				const timer = window.setTimeout(() => {
					this.ragDebounceTimers.delete(path);
					void (async () => {
						try {
							await this.vaultIndexer!.indexFile(file);
							await this.vaultIndexer!.save();
							this.settings.ragSettings.lastIndexed = Date.now();
							this.settings.ragSettings.indexedFileCount = this.vaultIndexer!.indexedFileCount;
							await this.saveSettings();
							logger.log("[RAG] Auto-reindexed:", path);
						} catch (e) {
							logger.error("[RAG] Auto-reindex failed for", path, e);
						}
					})();
				}, DEBOUNCE_MS);

				this.ragDebounceTimers.set(path, timer);
			})
		);

		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (!this.vaultIndexer || !this.settings.ragSettings?.enabled) return;
				if (!(file instanceof TFile) || file.extension !== "md") return;

				// Cancel any pending reindex for this file
				const timer = this.ragDebounceTimers.get(file.path);
				if (timer) {
					window.clearTimeout(timer);
					this.ragDebounceTimers.delete(file.path);
				}

				this.vaultIndexer.removeFile(file.path)
					.then(async () => {
						this.settings.ragSettings.indexedFileCount = this.vaultIndexer!.indexedFileCount;
						await this.saveSettings();
					})
					.catch((e) => {
						logger.error("[RAG] Failed to remove deleted file from index:", file.path, e);
					});
			})
		);

		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				if (!this.vaultIndexer || !this.settings.ragSettings?.enabled) return;
				if (!(file instanceof TFile) || file.extension !== "md") return;

				// Remove old path, re-index under new path
				this.vaultIndexer.removeFile(oldPath).catch(() => {});
				this.vaultIndexer.indexFile(file)
					.then(async () => {
						await this.vaultIndexer!.save();
						this.settings.ragSettings.lastIndexed = Date.now();
						this.settings.ragSettings.indexedFileCount = this.vaultIndexer!.indexedFileCount;
						await this.saveSettings();
					})
					.catch((e) => logger.error("[RAG] Failed to reindex renamed file:", e));
			})
		);
	}

	/**
	 * Build (or rebuild) the VaultIndexer from current ragSettings.
	 * Safe to call after any settings change that affects RAG configuration.
	 */
	initVaultIndexer(): void {
		const rag = this.settings.ragSettings;
		if (!rag?.enabled) {
			this.vaultIndexer = null;
			return;
		}
		const embeddingService = new EmbeddingService({
			provider: rag.embeddingProvider ?? "onnx",
			model: rag.embeddingModel,
			openAIKey: this.settings.openAIAPIKey,
			geminiKey: this.settings.geminiAPIKey,
			ollamaHost: this.settings.ollamaHost,
			lmStudioHost: this.settings.lmStudioHost,
		});
		const indexPath = `${this.manifest.dir}/rag-index.json`;
		const store = new VectorStore(this.app, indexPath);
		this.vaultIndexer = new VaultIndexer(this.app, store, embeddingService);
	}

	/**
	 * Derived path to the Skills folder: "<rootVaultFolder>/Skills".
	 * All code that needs the skills folder path should use this getter.
	 */
	get skillsFolder(): string {
		return this.settings.rootVaultFolder
			? normalizePath(this.settings.rootVaultFolder + "/Skills")
			: "";
	}

	/**
	 * Derived path to the global Memories folder: "<rootVaultFolder>/Memories".
	 */
	get memoriesFolder(): string {
		return this.settings.rootVaultFolder
			? normalizePath(this.settings.rootVaultFolder + "/Memories")
			: "";
	}

	/**
	 * Derived path to the Projects folder: "<rootVaultFolder>/Projects".
	 */
	get projectsFolder(): string {
		return this.settings.rootVaultFolder
			? normalizePath(this.settings.rootVaultFolder + "/Projects")
			: "";
	}

	/**
	 * Derived path to the Assistants folder: "<rootVaultFolder>/Assistants".
	 */
	get assistantsFolder(): string {
		return this.settings.rootVaultFolder
			? normalizePath(this.settings.rootVaultFolder + "/Assistants")
			: "";
	}

	/**
	 * Re-initialise the ProjectManager from current settings.
	 * Call after the root vault folder setting changes.
	 */
	async reinitProjectManager(): Promise<void> {
		if (!this.settings.rootVaultFolder) return;
		await this.projectManager.setFolder(this.projectsFolder);
	}

	/**
	 * Re-initialise the AssistantManager from current settings.
	 * Call after the root vault folder setting changes.
	 */
	async reinitAssistantManager(): Promise<void> {
		if (!this.settings.rootVaultFolder) return;
		await this.assistantManager.setFolder(this.assistantsFolder);
	}

	/**
	 * Notify all live ChatContainer instances (FAB, status bar, and any open
	 * widget tabs) to rebuild their assistants optgroup. Call this after any
	 * change to the AssistantManager's loaded set.
	 */
	syncAllAssistantDropdowns(): void {
		this.fab?.syncAssistantDropdownOptions();
		this.statusBarButton?.syncAssistantDropdownOptions();
		for (const leaf of this.app.workspace.getLeavesOfType(TAB_VIEW_TYPE)) {
			(leaf.view as WidgetView).syncAssistantDropdownOptions();
		}
	}

	/**
	 * Re-sync the selected value in every live chat toolbar dropdown to reflect
	 * the current default model / active assistant. Call this after the General
	 * settings "Default model or assistant" picker changes.
	 */
	syncAllModelDropdowns(): void {
		this.fab?.syncModelDropdown();
		this.statusBarButton?.syncModelDropdown();
		for (const leaf of this.app.workspace.getLeavesOfType(TAB_VIEW_TYPE)) {
			(leaf.view as WidgetView).syncModelDropdown();
		}
	}

	/**
	 * Set agent mode on every live ChatContainer and sync their dropdowns.
	 * Call this after the General settings "Default model or assistant" picker
	 * changes to or from the Obsidian Agent option.
	 */
	syncAllContainersAgentMode(enabled: boolean): void {
		this.fab?.setAgentMode(enabled);
		this.statusBarButton?.setAgentMode(enabled);
		for (const leaf of this.app.workspace.getLeavesOfType(TAB_VIEW_TYPE)) {
			(leaf.view as WidgetView).setAgentMode(enabled);
		}
	}

	/**
	 * Register vault events to keep the ProjectManager hot-reloaded whenever
	 * PROJECT.md files inside the projects folder are created, modified, or deleted.
	 */
	private registerProjectVaultEvents(): void {
		this.registerEvent(
			this.app.vault.on("create", async (file) => {
				if (this.projectManager.isProjectFile(file.path)) {
					await this.projectManager.loadProjectByPath(file.path);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("modify", async (file) => {
				if (this.projectManager.isProjectFile(file.path)) {
					await this.projectManager.loadProjectByPath(file.path);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (this.projectManager.isProjectFile(file.path)) {
					this.projectManager.removeByPath(file.path);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("rename", async (file, oldPath) => {
				if (this.projectManager.isProjectFile(oldPath)) {
					this.projectManager.removeByPath(oldPath);
				}
				if (this.projectManager.isProjectFile(file.path)) {
					await this.projectManager.loadProjectByPath(file.path);
				}
			})
		);
	}

	/**
	 * Register vault events to keep the AssistantManager hot-reloaded whenever
	 * ASSISTANT.md files inside the assistants folder are created, modified, or deleted.
	 */
	private registerAssistantVaultEvents(): void {
		this.registerEvent(
			this.app.vault.on("create", async (file) => {
				if (this.assistantManager.isAssistantFile(file.path)) {
					await this.assistantManager.loadAssistantByPath(file.path);
					this.syncAllAssistantDropdowns();
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("modify", async (file) => {
				if (this.assistantManager.isAssistantFile(file.path)) {
					await this.assistantManager.loadAssistantByPath(file.path);
					this.syncAllAssistantDropdowns();
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (this.assistantManager.isAssistantFile(file.path)) {
					this.assistantManager.removeByPath(file.path);
					this.syncAllAssistantDropdowns();
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("rename", async (file, oldPath) => {
				if (this.assistantManager.isAssistantFile(oldPath)) {
					this.assistantManager.removeByPath(oldPath);
				}
				if (this.assistantManager.isAssistantFile(file.path)) {
					await this.assistantManager.loadAssistantByPath(file.path);
				}
				this.syncAllAssistantDropdowns();
			})
		);
	}

	/**
	 * Build (or rebuild) the MemoryService from current settings.
	 * Safe to call after any settings change that affects memory or RAG configuration.
	 */
	initMemoryService(): void {
		const mem = this.settings.memorySettings;
		const rag = this.settings.ragSettings;
		if (!mem?.enabled || !rag?.enabled) {
			this.memoryService = null;
			return;
		}
		const embeddingService = new EmbeddingService({
			provider: rag.embeddingProvider ?? "onnx",
			model: rag.embeddingModel,
			openAIKey: this.settings.openAIAPIKey,
			geminiKey: this.settings.geminiAPIKey,
			ollamaHost: this.settings.ollamaHost,
			lmStudioHost: this.settings.lmStudioHost,
		});
		this.memoryService = new MemoryService(
			this.app,
			embeddingService,
			this.settings.rootVaultFolder || "AI",
		);
	}

	/**
	 * Initialise (or tear down) the WhisperService based on current settings.
	 * Safe to call after any settings change that affects whisper configuration.
	 */
	initWhisperService(): void {
		if (!this.settings.whisperSettings?.enabled) {
			this.whisperService = null;
			return;
		}
		this.whisperService = new WhisperService(this);
	}

	/**
	 * Initialise (or tear down) the SearxngService based on current settings.
	 * Safe to call after any settings change that affects SearXNG configuration.
	 */
	initSearxngService(): void {
		const s = this.settings.searxngSettings;
		if (!s?.enabled || !s.host?.trim()) {
			this.searxngService = null;
			return;
		}
		this.searxngService = new SearxngService(s.host.trim(), s.maxResults ?? 5);
	}

	/**
	 * Start (or stop) the built-in MCP server based on current settings.
	 * Safe to call after any settings change that affects it. The MCP SDK
	 * module is imported dynamically — it pulls in a node:http dependency chain
	 * that must never execute at plugin load on mobile (manifest isDesktopOnly: false).
	 */
	async initMcpServer(): Promise<void> {
		if (this.mcpServer) {
			await this.mcpServer.stop().catch(() => {});
			this.mcpServer = null;
		}

		const s = this.settings.mcpServerSettings;
		if (!Platform.isDesktop || !s?.enabled) return;

		if (!s.token) {
			s.token = generateMcpToken();
			await this.saveSettings();
		}

		try {
			const { McpTransportServer } = await import("mcp/transport");
			const server = new McpTransportServer(this.app, () => this.settings.mcpServerSettings.token, this.manifest.version);
			const requestedPort = s.port;
			const boundPort = await server.start(requestedPort);
			this.mcpServer = server;
			if (boundPort !== requestedPort) {
				this.settings.mcpServerSettings.port = boundPort;
				await this.saveSettings();
				new Notice(
					`MCP server: port ${requestedPort} was already in use (likely another vault) — started on ${boundPort} instead.`,
					6000
				);
			}
		} catch (e) {
			logger.error("[MCP] Failed to start server:", e);
			new Notice(`Failed to start MCP server on port ${s.port}: ${e instanceof Error ? e.message : String(e)}`, 6000);
		}
	}

	/**
	 * Re-initialise the SkillRegistry from current settings.
	 * Call after the root vault folder setting changes.
	 */
	async reinitSkillRegistry(): Promise<void> {
		if (!this.settings.rootVaultFolder) return;
		await this.skillRegistry.seedBuiltinSkills();
		await this.skillRegistry.setFolder(this.skillsFolder);
	}

	/**
	 * Register vault events to keep the SkillRegistry hot-reloaded whenever
	 * SKILL.md files inside the skills folder are created, modified, or deleted.
	 */
	private registerSkillVaultEvents(): void {
		this.registerEvent(
			this.app.vault.on("create", async (file) => {
				if (this.skillRegistry.isSkillFile(file.path)) {
					await this.skillRegistry.loadSkillByPath(file.path);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("modify", async (file) => {
				if (this.skillRegistry.isSkillFile(file.path)) {
					await this.skillRegistry.loadSkillByPath(file.path);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				if (this.skillRegistry.isSkillFile(file.path)) {
					this.skillRegistry.removeByPath(file.path);
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("rename", async (file, oldPath) => {
				if (this.skillRegistry.isSkillFile(oldPath)) {
					this.skillRegistry.removeByPath(oldPath);
				}
				if (this.skillRegistry.isSkillFile(file.path)) {
					await this.skillRegistry.loadSkillByPath(file.path);
				}
			})
		);
	}

	onunload() {
		// Cancel any pending RAG debounce timers so they don't fire after the
		// plugin is torn down and try to write to a null vaultIndexer.
		for (const timer of this.ragDebounceTimers.values()) {
			window.clearTimeout(timer);
		}
		this.ragDebounceTimers.clear();

		// Kill the ONNX worker child process if running.
		EmbeddingService.unload();

		this.mcpServer?.stop().catch(() => {});

		this.fab.removeFab();
		this.statusBarButton.remove();
		this.recentChatsButton.remove();
	}

	private registerCommands() {
		this.addCommand({
			id: "open-llm-modal",
			name: "Open modal",
			callback: () => {
				new ChatModal2(this).open();
			},
		});

		this.addCommand({
			id: "open-LLM-widget-tab",
			name: "Open chat in tab",
			callback: () => {
				void this.activateTab();
			},
		});

		this.addCommand({
			id: "new-chat-widget",
			name: "New chat widget",
			callback: async () => {
				const leaf = this.app.workspace.getLeaf("tab");
				await leaf.setViewState({ type: TAB_VIEW_TYPE, active: true });
				void this.app.workspace.revealLeaf(leaf);
			},
		});

		this.addCommand({
			id: "toggle-LLM-fab",
			name: "Toggle FAB",
			callback: () => {
				const currentFABState = this.settings.showFAB;
				this.settings.showFAB = !currentFABState;
				void this.saveSettings();
				if (this.settings.showFAB) {
					this.fab.regenerateFAB();
				} else {
					this.fab.removeFab();
				}
			},
		});

		this.addCommand({
			id: "open-obsidian-agent",
			name: "Open Obsidian Agent",
			callback: () => {
				if (!this.settings.featureSettings?.obsidianAgent) {
					new Notice("Enable the Obsidian Agent feature in Settings → Large Language Models → General first.");
					return;
				}
				new ChatModal2(this, true).open();
			},
		});

		this.addCommand({
			id: "open-chats-panel",
			name: "Open Chats panel",
			callback: () => {
				void this.activateChatsPanel();
			},
		});

		this.addCommand({
			id: "open-chat-details-panel",
			name: "Open Chat Details panel",
			callback: () => {
				void this.activateChatDetailsPanel();
			},
		});

		// ── Whisper commands ──────────────────────────────────────────────────
		this.addCommand({
			id: "transcribe-audio-file",
			name: "Transcribe audio file",
			callback: async () => {
				if (!this.settings.whisperSettings?.enabled) {
					const { Notice } = await import("obsidian");
					new Notice("Enable Whisper in Settings → Transcription first.");
					return;
				}
				const { transcribeAudioFile } = await import("./Whisper/TranscribeCommand");
				await transcribeAudioFile(this);
			},
		});
	}

	private registerOllamaModels() {
		if (this.settings.ollamaModels.length > 0) {
			const built = buildOllamaModels(
				this.settings.ollamaModels,
				this.settings.ollamaContextWindows ?? {}
			);
			Object.assign(models, built.models);
			Object.assign(modelNames, built.names);
		}
	}

	/** Adds the models the providers listed earlier to the catalog (the ones it doesn't already have). */
	private registerDiscoveredModels() {
		registerDiscovered(this.settings.discoveredModels, models, modelNames);
	}

	/** The API key held for a provider, trimmed ("" if none). */
	private keyFor(provider: DiscoverableProvider): string {
		const s = this.settings;
		const key = { claude: s.claudeAPIKey, openAI: s.openAIAPIKey, gemini: s.geminiAPIKey, mistral: s.mistralAPIKey }[provider];
		return key?.trim() ?? "";
	}

	/**
	 * Asks a provider which models its key can use and adds the new ones to the dropdowns. Throws if the
	 * request fails, so a button can say so; callers that run in the background catch it.
	 */
	async refreshDiscoveredModels(provider: DiscoverableProvider): Promise<number> {
		const key = this.keyFor(provider);
		if (!key) throw new Error("No API key configured.");
		this.settings.discoveredModelsTriedAt = { ...this.settings.discoveredModelsTriedAt, [provider]: Date.now() };
		const found = await fetchProviderModels(provider, key, async (url, headers) => {
			const res = await requestUrl({ url, headers, throw: false });
			let json: unknown = null;
			try {
				json = res.json;
			} catch {
				/* not JSON: the status is enough */
			}
			return { status: res.status, json };
		});
		this.settings.discoveredModels = { ...this.settings.discoveredModels, [provider]: found };
		this.settings.discoveredModelsFetchedAt = { ...this.settings.discoveredModelsFetchedAt, [provider]: Date.now() };
		this.registerDiscoveredModels();
		await this.saveSettings();
		this.syncAllModelDropdowns();
		this.refreshAllEmptyStates();
		return found.length;
	}

	/** In the background after start-up: refresh each provider that has a key and wasn't refreshed in a day. */
	private refreshStaleDiscoveredModels() {
		const hourMs = 60 * 60 * 1000;
		const dayMs = 24 * hourMs;
		for (const provider of DISCOVERABLE_PROVIDERS) {
			if (!this.keyFor(provider)) continue;
			const fetched = this.settings.discoveredModelsFetchedAt?.[provider] ?? 0;
			const tried = this.settings.discoveredModelsTriedAt?.[provider] ?? 0;
			if (Date.now() - fetched < dayMs || Date.now() - tried < hourMs) continue;
			this.refreshDiscoveredModels(provider).catch((e) => logger.warn(`Couldn't list ${provider} models:`, getErrorMessage(e)));
		}
	}

	private registerLMStudioModels() {
		if (this.settings.lmStudioModels.length > 0) {
			const built = buildLMStudioModels(this.settings.lmStudioModels);
			Object.assign(models, built.models);
			Object.assign(modelNames, built.names);
		}
	}

	private registerRibbonIcons() {
		if (this.settings.showRibbonIcon) {
			this.ribbonIconEl = this.addRibbonIcon("bot", "Ask a question", (_evt: MouseEvent) => {
				new ChatModal2(this).open();
			});
		}
	}

	/**
	 * Open (or reveal) the Chat Details panel in the right sidebar.
	 * If already open, simply bring it into focus.
	 */
	async activateChatDetailsPanel() {
		const { workspace } = this.app;
		const leaves = workspace.getLeavesOfType(CHAT_DETAILS_VIEW_TYPE);

		if (leaves.length > 0) {
			void workspace.revealLeaf(leaves[0]);
			(leaves[0].view as ChatDetailsView).refreshFromPlugin();
			return;
		}

		const leaf = workspace.getRightLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: CHAT_DETAILS_VIEW_TYPE, active: true });
		void workspace.revealLeaf(leaf);
	}

	/**
	 * Toggle the right sidebar open/closed, ensuring the Chat Details panel is
	 * loaded into it when opening.
	 * - Collapsed → ensure Chat Details leaf exists, then expand the sidebar.
	 * - Expanded  → collapse the sidebar.
	 * Returns true when the sidebar was opened, false when collapsed.
	 */
	async toggleChatDetailsPanel(): Promise<boolean> {
		const { workspace } = this.app;
		const rightSplit = (workspace as unknown as WorkspaceWithRightSplit).rightSplit;

		const isCollapsed: boolean = rightSplit?.collapsed ?? false;

		if (isCollapsed) {
			// Ensure Chat Details leaf exists before expanding
			const leaves = workspace.getLeavesOfType(CHAT_DETAILS_VIEW_TYPE);
			if (leaves.length === 0) {
				const leaf = workspace.getRightLeaf(false);
				if (leaf) {
					await leaf.setViewState({ type: CHAT_DETAILS_VIEW_TYPE, active: true });
				}
			}
			rightSplit?.expand();
			// Bring the Chat Details tab to front in case other panels are also open
			const detailsLeaves = workspace.getLeavesOfType(CHAT_DETAILS_VIEW_TYPE);
			if (detailsLeaves.length > 0) {
				void workspace.revealLeaf(detailsLeaves[0]);
				(detailsLeaves[0].view as ChatDetailsView).refreshFromPlugin();
			}
			return true;
		} else {
			rightSplit?.collapse();
			return false;
		}
	}

	/**
	 * Return the open ChatDetailsView instance, or null if the panel is closed.
	 * Used by ChatContainer to push live state updates.
	 */
	getChatDetailsView(): ChatDetailsView | null {
		const leaves = this.app.workspace.getLeavesOfType(CHAT_DETAILS_VIEW_TYPE);
		return leaves.length > 0 ? (leaves[0].view as ChatDetailsView) : null;
	}

	/**
	 * Open (or reveal) the Chats panel in the right sidebar.
	 * If it's already open, simply bring it into focus.
	 */
	async activateChatsPanel() {
		const { workspace } = this.app;
		const leaves = workspace.getLeavesOfType(CHATS_VIEW_TYPE);

		if (leaves.length > 0) {
			void workspace.revealLeaf(leaves[0]);
			const view = leaves[0].view as ChatsView;
			await view.refresh();
			return;
		}

		const leaf = workspace.getLeftLeaf(false);
		if (!leaf) return;
		await leaf.setViewState({ type: CHATS_VIEW_TYPE, active: true });
		void workspace.revealLeaf(leaf);
	}

	async activateTab() {
		const { workspace } = this.app;
		const pendingIndex = this.pendingWidgetHistoryIndex;
		const pendingFilePath = this.pendingWidgetFilePath;

		let tab: WorkspaceLeaf;
		const tabs = workspace.getLeavesOfType(TAB_VIEW_TYPE);

		if (tabs.length > 0) {
			// Prefer the last focused widget leaf; fall back to the first available.
			tab = (this.lastFocusedWidgetLeaf && tabs.includes(this.lastFocusedWidgetLeaf))
				? this.lastFocusedWidgetLeaf
				: tabs[0];
			// View already exists — load conversation directly if one is pending.
			if (pendingFilePath) {
				this.pendingWidgetFilePath = null;
				await (tab.view as WidgetView).loadChatFile(pendingFilePath);
			} else if (pendingIndex >= 0) {
				this.pendingWidgetHistoryIndex = -1;
				(tab.view as WidgetView).loadConversation(pendingIndex);
			}
		} else {
			tab = workspace.getLeaf("tab");
			await tab.setViewState({ type: TAB_VIEW_TYPE, active: true });
			// onOpen will handle auto-loading via pendingWidgetHistoryIndex / pendingWidgetFilePath.
		}
		void workspace.revealLeaf(tab);
	}

	async activateSidebar() {
		const { workspace } = this.app;
		const pendingIndex = this.pendingWidgetHistoryIndex;
		const pendingFilePath = this.pendingWidgetFilePath;

		// Look for an existing widget leaf in the right sidebar.
		const leaves = workspace.getLeavesOfType(TAB_VIEW_TYPE);
		const sidebarLeaf = leaves.find(
			(l) => l.getRoot() === workspace.rightSplit
		);

		let leaf: WorkspaceLeaf;
		if (sidebarLeaf) {
			leaf = sidebarLeaf;
			// View already exists — load conversation directly if one is pending.
			if (pendingFilePath) {
				this.pendingWidgetFilePath = null;
				await (leaf.view as WidgetView).loadChatFile(pendingFilePath);
			} else if (pendingIndex >= 0) {
				this.pendingWidgetHistoryIndex = -1;
				(leaf.view as WidgetView).loadConversation(pendingIndex);
			}
		} else {
			leaf = workspace.getRightLeaf(false)!;
			await leaf.setViewState({ type: TAB_VIEW_TYPE, active: true });
			// onOpen will handle auto-loading via pendingWidgetHistoryIndex / pendingWidgetFilePath.
		}
		void workspace.revealLeaf(leaf);
	}

	async loadSettings() {
		const dataJSON = await this.loadData();
		if (dataJSON) {
			this.settings = mergeSettingsWithDefaults(DEFAULT_SETTINGS, dataJSON);

			// historyIndex is session-only — never restore from disk
			this.settings.fabSettings.historyIndex = -1;
			this.settings.widgetSettings.historyIndex = -1;

			// Permission modes were renamed (ask → Manual, read-only → Plan, auto-approve → Accept edits).
			let permissionMeaningChanged = false;
			for (const view of ["modalSettings", "widgetSettings", "fabSettings"] as const) {
				const saved = this.settings[view].agentSettings?.permissionMode as unknown;
				if (changedMeaning(saved)) permissionMeaningChanged = true;
				this.settings[view].agentSettings = { permissionMode: normalizeMode(saved) };
			}
			if (permissionMeaningChanged) {
				new Notice(
					"Agent permissions changed: \"Auto-approve\" is now \"Accept edits\" (note changes run, commands still ask) and \"Ask for everything\" is now \"Manual\". You can pick a mode for each chat above the message box.",
					15000,
				);
				await this.saveSettings();
			}

			// run_shell_command requires explicit opt-in
			if (!this.settings.toolSettings.shellCommandOptedIn) {
				if (!this.settings.toolSettings.disabledTools.includes("run_shell_command")) {
					this.settings.toolSettings.disabledTools.push("run_shell_command");
				}
			}

			// Ensure emptyChatAvatar is a valid known value
			const validAvatars = ["llm-gal", "llm-guy", "zen-kid", "ninja-cat"];
			if (!validAvatars.includes(this.settings.emptyChatAvatar)) {
				this.settings.emptyChatAvatar = DEFAULT_SETTINGS.emptyChatAvatar;
			}

			// Migrate skillsSettings.folder → rootVaultFolder
			const oldSkillsFolder: string | undefined = (dataJSON.skillsSettings)?.folder;
			if (oldSkillsFolder && !this.settings.rootVaultFolder) {
				if (oldSkillsFolder.endsWith("/Skills")) {
					this.settings.rootVaultFolder = oldSkillsFolder.slice(0, -"/Skills".length);
					await this.saveSettings();
				} else {
					new Notice(
						`⚠️ Skills location has changed. Your skills were in '${oldSkillsFolder}/'. ` +
						`Please move them into '[Root vault folder]/Skills/' and set 'Root vault folder' ` +
						`in Settings → Large Language Models → General.`,
						0
					);
				}
			}

			// Migrate linearApiKey → linearWorkspaces
			if (dataJSON.linearApiKey && !dataJSON.linearWorkspaces) {
				this.settings.linearWorkspaces = [
					{ name: "Linear", apiKey: dataJSON.linearApiKey },
				];
				delete (this.settings as { linearApiKey?: string }).linearApiKey;
				await this.saveSettings();
			}
		} else {
			this.settings = structuredClone(DEFAULT_SETTINGS);
		}
		await this.applySecrets();
	}

	/**
	 * Moves any API keys still stored as plain text in data.json into Obsidian's secret storage, then
	 * fills the in-memory keys from the secrets. A key is only removed from data.json after its secret
	 * was written.
	 */
	private async applySecrets(): Promise<void> {
		const store = this.app.secretStorage;
		const moved = migratePlaintextSecrets(this.settings, store);
		resolveSecrets(this.settings, store);
		if (moved > 0) {
			await this.saveSettings();
			new Notice(
				`Moved ${moved} API key${moved === 1 ? "" : "s"} from the plugin's data file into Obsidian's secret storage. ` +
				"They are no longer saved in data.json, and are kept on this device only: on another device, choose the key again in Settings. " +
				"An older version of the plugin would ask for them again.",
				12000,
			);
		}
	}

	/**
	 * Re-reads the keys from the secret storage (after the user changed a secret). The vault indexer and
	 * the transcription service are started with copies of the OpenAI and Gemini keys, so they are
	 * restarted when one of those changed.
	 */
	refreshSecrets(): void {
		const heldByServices = () => `${this.settings.openAIAPIKey}\u0000${this.settings.geminiAPIKey}`;
		const before = heldByServices();
		const keysBefore = DISCOVERABLE_PROVIDERS.map((p) => this.keyFor(p));
		resolveSecrets(this.settings, this.app.secretStorage);
		// A different key may see different models: list them again.
		DISCOVERABLE_PROVIDERS.forEach((provider, i) => {
			const key = this.keyFor(provider);
			if (key === keysBefore[i]) return;
			if (!key) {
				this.settings.discoveredModels = { ...this.settings.discoveredModels, [provider]: [] };
				this.registerDiscoveredModels();
				this.syncAllModelDropdowns();
				return;
			}
			this.refreshDiscoveredModels(provider).catch((e) => logger.warn(`Couldn't list ${provider} models:`, getErrorMessage(e)));
		});
		if (heldByServices() === before) return;
		if (this.settings.ragSettings?.enabled) this.initVaultIndexer();
		if (this.settings.whisperSettings?.enabled) this.initWhisperService();
	}

	async saveSettings() {
		// Keys that live in the secret storage are never written to data.json.
		await this.saveData(withoutSecretValues(this.settings));
	}

	/**
	 * Reads the Claude Code OAuth access token from the macOS Keychain.
	 * Returns the token string on success, or null if unavailable/unsupported.
	 * Also checks expiry — returns null (and logs a warning) if the token is expired.
	 */
	async readClaudeCodeTokenFromKeychain(): Promise<string | null> {
		if (!Platform.isDesktop) return null;
		if (process.platform !== "darwin") return null;
		try {
			// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require behind the function-start Platform.isDesktop guard
			const { execSync } = require("child_process") as typeof import("child_process");
			const raw = execSync(
				`security find-generic-password -s "Claude Code-credentials" -w`,
				{ timeout: 5000, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }
			).trim();
			const data = JSON.parse(raw);
			const oauth = data?.claudeAiOauth;
			if (!oauth?.accessToken) return null;
			if (oauth.expiresAt && Date.now() > oauth.expiresAt) {
				logger.warn("[LLM Plugin] Claude Code OAuth token is expired. Re-authenticate via `claude` in your terminal.");
				return null;
			}
			return oauth.accessToken as string;
		} catch {
			return null;
		}
	}

	async validateActiveModelsAPIKeys() {
		let activeClaudeModel, activeGeminiModel, activeOpenAIModel;

		const settingsObjects = [
			this.settings.modalSettings,
			this.settings.widgetSettings,
			this.settings.fabSettings,
		];

		settingsObjects.forEach((settings) => {
			const model = settings.model;
			if (isClaudeCodeModel(model)) {
				// Claude Code uses OAuth token, not an API key — skip API validation
			} else {
				const type = providerOfModel(model);
				if (type === claude) activeClaudeModel = true;
				else if (type === gemini) activeGeminiModel = true;
				else if (type === openAI) activeOpenAIModel = true;
			}
		});

		const providerKeyPairs = [
			{
				provider: openAI,
				key: this.settings.openAIAPIKey,
				isActive: activeOpenAIModel,
			},
			{
				provider: claude,
				key: this.settings.claudeAPIKey,
				isActive: activeClaudeModel,
			},
			{
				provider: gemini,
				key: this.settings.geminiAPIKey,
				isActive: activeGeminiModel,
			},
		];

		const filteredPairs = providerKeyPairs.filter(({ key, isActive }) => {
			// Skip providers with no keys -> this leaves us exposed to a user selecting a default model without adding a key.
			if (!key) return;
			// Only inspect pairs that are active in the application
			if (!isActive) return;
			return key;
		});

		const promises = filteredPairs.map(async (pair) => {
			const result = await getApiKeyValidity(pair);
			return result;
		});

		await Promise.all(promises);
	}

	async checkForAPIKeyBasedModel() {
		// By the catalog entry, so models the providers listed (not only the built-in ones) are covered.
		const requiresKey = (model: string) => {
			const type = providerOfModel(model);
			return isClaudeCodeModel(model) || type === openAI || type === claude || type === gemini;
		};

		const fabModelRequiresKey = requiresKey(this.settings.fabSettings.model);
		const widgetModelRequresKey = requiresKey(this.settings.widgetSettings.model);
		const modalModelRequresKey = requiresKey(this.settings.modalSettings.model);

		const activeModelRequiresKey =
			fabModelRequiresKey ||
			widgetModelRequresKey ||
			modalModelRequresKey;

		if (activeModelRequiresKey) await this.validateActiveModelsAPIKeys();
	}
	// end refactor into utils section
}
