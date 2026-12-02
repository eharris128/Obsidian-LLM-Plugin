import LLMPlugin from "main";
import {
	App,
	PluginSettingTab,
	SettingDefinitionItem,
	SettingDefinitionPage,
	SettingGroupItem,
} from "obsidian";
import logo from "assets/LLM-Squad.svg";
import { FAB } from "Plugin/FAB/FAB";
import { SettingBindings, SettingsContext } from "Settings/bindings";
import { agentItems } from "Settings/pages/agent";
import { chatItems } from "Settings/pages/chat";
import { connectorsItems } from "Settings/pages/connectors";
import { AssistantsPage, ProjectsPage, SkillsPage } from "Settings/pages/dynamicPages";
import { embeddingsItems } from "Settings/pages/embeddings";
import { generalItems } from "Settings/pages/general";
import { interfaceItems } from "Settings/pages/interface";
import { mcpItems } from "Settings/pages/mcp";
import { memoryItems } from "Settings/pages/memory";
import {
	anthropicItems,
	geminiItems,
	gpt4AllItems,
	lmStudioItems,
	mistralItems,
	ollamaItems,
	openAIItems,
} from "Settings/pages/providers";
import { toolsItems } from "Settings/pages/tools";
import { transcriptionItems } from "Settings/pages/transcription";
import { FeatureSettings } from "Types/types";

/**
 * The plugin's settings tab, built from `getSettingDefinitions()` (Obsidian 1.13+).
 *
 * Static rows are declarative `control`s. Rows with no declarative equivalent
 * (password fields, test buttons, status wizards) are `render` rows, and pages
 * backed by live registries (skills, projects, assistants) are `page` factories.
 */
export default class SettingsView extends PluginSettingTab {
	plugin: LLMPlugin;
	fab: FAB;
	private readonly bindings: SettingBindings;
	private readonly ctx: SettingsContext;
	private readonly keyListeners = new Set<() => void>();

	constructor(app: App, plugin: LLMPlugin, fab: FAB) {
		super(app, plugin);
		this.plugin = plugin;
		this.fab = fab;
		this.icon = "bot";
		this.bindings = new SettingBindings(plugin);
		this.ctx = {
			plugin,
			fab,
			bindings: this.bindings,
			refresh: () => this.refreshDomState(),
			update: () => this.update(),
			emitKeysChanged: () => this.keyListeners.forEach((cb) => cb()),
			onKeysChanged: (cb) => {
				this.keyListeners.add(cb);
				return () => {
					this.keyListeners.delete(cb);
				};
			},
			refs: {},
		};
	}

	hide(): void {
		// The user may have changed a secret in Obsidian's own secret settings while this tab was open.
		this.plugin.refreshSecrets();
		this.plugin.syncAllModelDropdowns();
		this.plugin.refreshAllEmptyStates();
		super.hide();
	}

	getControlValue(key: string): unknown {
		return this.bindings.get(key);
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		await this.bindings.set(key, value);
		// Feature toggles and enable switches drive other rows' / pages' `visible` predicates.
		this.refreshDomState();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const { ctx } = this;
		const gated = (key: keyof FeatureSettings) => () => !!this.plugin.settings.featureSettings?.[key];

		const page = (
			name: string,
			desc: string,
			rest: Pick<SettingDefinitionPage, "items" | "page">,
			visible?: () => boolean,
		): SettingDefinitionPage => ({ type: "page", name, desc, visible, ...rest });

		return [
			{
				type: "group",
				heading: "Core settings",
				items: [
					page("General", "Default model, root vault folder, features and guidance.", { items: generalItems(ctx) }),
					page("Model providers", "API keys and local servers for every provider.", { items: this.providerItems() }),
					page("Obsidian Agent", "The always-on vault agent.", { items: agentItems(ctx) }, gated("obsidianAgent")),
					page("Interface", "FAB, status bar button, ribbon icon and chat appearance.", { items: interfaceItems(ctx) }),
					page("Chat", "File context and chat history.", { items: chatItems(ctx) }),
					page("Tools", "Agent permissions and which tools the AI may use.", { items: toolsItems(ctx) }),
					page("Skills", "Enable or disable vault skills.", { page: () => new SkillsPage(ctx) }),
					page("Connectors", "Linear workspaces.", { items: connectorsItems(ctx) }),
					page("Memory", "Remember facts across conversations.", { items: memoryItems(ctx) }, gated("memory")),
					page("Embeddings", "Vault indexing for semantic search.", { items: embeddingsItems(ctx) }, gated("vaultSearch")),
					page("Projects", "Workspaces with their own instructions and pinned notes.", { page: () => new ProjectsPage(ctx) }, gated("projects")),
					page("Assistants", "Vault-native AI personas.", { page: () => new AssistantsPage(ctx) }, gated("assistants")),
					page("Transcription", "Voice input and audio-file transcription.", { items: transcriptionItems(ctx) }, gated("transcription")),
					page("MCP server", "Expose this vault to external MCP clients.", { items: mcpItems(ctx) }, gated("mcpServer")),
				],
			},
			{
				type: "group",
				items: [
					{
						name: "Support development",
						desc: "Consider donating to support ongoing development.",
						action: () => {
							window.open("https://www.buymeacoffee.com/johnny1093");
						},
					},
					this.aboutRow(),
				],
			},
		];
	}

	/** All providers on one page: each provider's groups, the first one headed with the provider name. */
	private providerItems(): SettingDefinitionItem[] {
		const { ctx } = this;
		const providers: [string, SettingDefinitionItem[]][] = [
			["Anthropic", anthropicItems(ctx)],
			["OpenAI", openAIItems(ctx)],
			["Gemini", geminiItems(ctx)],
			["Mistral", mistralItems(ctx)],
			["Ollama", ollamaItems(ctx)],
			["LM Studio", lmStudioItems(ctx)],
			["GPT4All", gpt4AllItems(ctx)],
		];
		return providers.flatMap(([name, groups]) =>
			groups.map((item, i) =>
				i === 0 && "type" in item && item.type === "group" && !item.heading ? { ...item, heading: name } : item,
			),
		);
	}

	/** No declarative equivalent, so the logo + credits are a `render` row that owns its element. */
	private aboutRow(): SettingGroupItem {
		return {
			name: "About",
			searchable: false,
			render: (setting): (() => void) => {
				const root = setting.settingEl;
				root.empty();
				root.addClass("llm-about-row");

				const wrapper = root.createDiv({ cls: "llm-icon-wrapper" });
				const svgDoc = new DOMParser().parseFromString(logo, "image/svg+xml");
				wrapper.appendChild(svgDoc.documentElement);

				const credits = wrapper.createDiv({ attr: { id: "llm-settings-credits" } });
				credits.createEl("p", { text: "LLM plugin", attr: { id: "llm-hero-credits" } });
				credits.createEl("p", {
					text: "By Johnny✨, Ryan Mahoney, and Evan Harris",
					attr: { class: "llm-hero-names llm-text-muted" },
				});
				credits.createSpan({
					text: `v${this.plugin.manifest.version}`,
					attr: { class: "llm-text-muted version" },
				});

				return (): void => root.empty();
			},
		};
	}
}
