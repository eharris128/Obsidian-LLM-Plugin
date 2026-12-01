import { Notice, SettingDefinitionItem } from "obsidian";
import type { SettingsContext } from "Settings/bindings";
import { AgentAssistantsPage, AgentSkillsPage } from "Settings/pages/dynamicPages";
import { guidanceFileItem } from "Settings/pages/guidance";
import { getErrorMessage } from "utils/errorUtils";
import { GPT4All, ollama, lmStudio } from "utils/constants";
import { models } from "utils/models";

const AGENT_TEMPLATE = `# Obsidian Agent Guidance\n\nThis note guides the Obsidian Agent when working in this vault.\n\n## Vault Structure\n\n<!-- Describe your folder layout and what lives where. -->\n\n## Conventions\n\n<!-- Note naming conventions, file templates, frontmatter patterns, etc. -->\n\n## Routing Rules\n\n<!-- Describe when to delegate to specific assistants. -->\n\n## Off-Limits\n\n<!-- List folders or files the agent should never modify. -->\n`;

export function agentItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin, bindings } = ctx;
	const settings = plugin.settings;
	const enabled = () => settings.obsidianAgentSettings?.enabled ?? false;
	const searxngOn = () => enabled() && !!settings.searxngSettings?.enabled;

	/** Same availability filtering as the chat toolbar's model dropdown, read from the live keys. */
	const buildModelOptions = (): Record<string, string> => {
		const { openAIAPIKey, claudeAPIKey, geminiAPIKey, mistralAPIKey } = plugin.settings;
		const options: Record<string, string> = { "": "Use current model" };
		for (const displayName of Object.keys(models)) {
			const m = models[displayName];
			if (m.type === GPT4All) continue; // path check not available here
			if (m.type !== ollama && m.type !== lmStudio) {
				if (m.type === "openAI" && !openAIAPIKey) continue;
				if ((m.type === "claude" || m.type === "claudeCode") && !claudeAPIKey) continue;
				if (m.type === "gemini" && !geminiAPIKey) continue;
				if (m.type === "mistral" && !mistralAPIKey) continue;
			}
			options[m.model] = displayName;
		}
		return options;
	};

	return [
		{
			type: "group",
			items: [
				{
					name: "Enable Obsidian Agent",
					desc:
						'When enabled, the FAB, status bar button, and the "Open Obsidian Agent" ' +
						"command all open the agent — a vault-aware AI that can read/write notes, " +
						"run skills, and delegate to specialised assistants.",
					control: {
						type: "toggle",
						key: bindings.bind<boolean>(
							"agent.enabled",
							enabled,
							async (value) => {
								settings.obsidianAgentSettings.enabled = value;
								await plugin.saveSettings();
								// Regenerate FAB/StatusBar so the agent flag is picked up.
								if (settings.showFAB) plugin.fab.regenerateFAB();
								plugin.syncAllContainersAgentMode(value);
							},
						),
					},
				},
			],
		},
		{
			type: "group",
			heading: "Model",
			visible: enabled,
			items: [
				{
					name: "Default model",
					desc:
						"The model used when Obsidian Agent is active. " +
						"Leave on 'Use current model' to keep whatever model is selected in the chat toolbar.",
					// A render row rather than a dropdown control: its options depend on which API keys are set,
					// and they must refresh while the user types a key on another page.
					render: (setting) => {
						let stopListening: (() => void) | undefined;
						setting.addDropdown((dropdown) => {
							const fill = () => {
								dropdown.selectEl.empty();
								for (const [value, label] of Object.entries(buildModelOptions())) dropdown.addOption(value, label);
								dropdown.setValue(plugin.settings.obsidianAgentSettings.defaultModel ?? "");
							};
							fill();
							dropdown.onChange(async (value) => {
								plugin.settings.obsidianAgentSettings.defaultModel = value || undefined;
								await plugin.saveSettings();
							});
							stopListening = ctx.onKeysChanged(fill);
						});
						return () => stopListening?.();
					},
				},
			],
		},
		{
			type: "group",
			heading: "Capabilities",
			visible: enabled,
			items: [
				{
					type: "page",
					name: "Available skills",
					desc: "Choose which skills the agent can invoke.",
					page: () => new AgentSkillsPage(ctx),
				},
				{
					type: "page",
					name: "Available assistants",
					desc: "Choose which assistants the agent can route sub-tasks to.",
					page: () => new AgentAssistantsPage(ctx),
				},
			],
		},
		{
			type: "group",
			heading: "Web Search",
			visible: enabled,
			items: [
				{
					name: "Enable web search",
					desc:
						"Allow the agent to search the web via a self-hosted SearXNG instance. " +
						"The web_search tool will be available to any tool-capable model.",
					control: {
						type: "toggle",
						key: bindings.bind<boolean>(
							"agent.searxng.enabled",
							() => !!settings.searxngSettings.enabled,
							async (value) => {
								settings.searxngSettings.enabled = value;
								await plugin.saveSettings();
								plugin.initSearxngService();
							},
						),
					},
				},
				{
					name: "SearXNG host",
					desc: "Base URL of your SearXNG instance (e.g. http://localhost:8080). No trailing slash.",
					visible: searxngOn,
					render: (setting) => {
						setting
							.addText((text) => {
								text.setPlaceholder("http://localhost:8080")
									.setValue(settings.searxngSettings.host ?? "")
									.onChange(async (value) => {
										settings.searxngSettings.host = value.trim();
										await plugin.saveSettings();
										plugin.initSearxngService();
									});
								text.inputEl.addClass("llm-settings-wide-input");
							})
							.addButton((btn) => {
								btn.setButtonText("Test connection").onClick(async () => {
									btn.setButtonText("Testing…").setDisabled(true);
									try {
										const svc = plugin.searxngService;
										if (!svc) {
											new Notice("⚠ SearXNG is not initialised — check host and save settings.", 4000);
											return;
										}
										const ok = await svc.checkHealth();
										new Notice(ok ? "✓ SearXNG is reachable." : "✗ Could not reach SearXNG. Check the host URL.", 4000);
									} catch (e) {
										new Notice(`✗ Connection failed: ${getErrorMessage(e)}`, 5000);
									} finally {
										btn.setButtonText("Test connection").setDisabled(false);
									}
								});
							});
					},
				},
				{
					name: "Max results per query",
					desc: "Maximum number of search results returned to the model (1–10).",
					visible: searxngOn,
					control: {
						type: "slider",
						key: bindings.bind<number>(
							"agent.searxng.maxResults",
							() => settings.searxngSettings.maxResults ?? 5,
							async (value) => {
								settings.searxngSettings.maxResults = value;
								await plugin.saveSettings();
								plugin.initSearxngService();
							},
						),
						min: 1,
						max: 10,
						step: 1,
					},
				},
			],
		},
		{
			type: "group",
			heading: "Agent Guidance",
			visible: enabled,
			items: [
				guidanceFileItem(ctx, {
					name: "Guidance file",
					desc: "Vault-relative path to your agent guidance note (e.g. AI/OBSIDIAN-AGENT.md). Tells the Obsidian Agent how to navigate this vault — its structure, naming conventions, routing rules, and off-limits folders. Only injected when the Obsidian Agent is active.",
					placeholder: "AI/OBSIDIAN-AGENT.md",
					template: AGENT_TEMPLATE,
					get: () => settings.obsidianAgentSettings.agentGuidanceFile ?? "",
					set: async (value) => {
						settings.obsidianAgentSettings.agentGuidanceFile = value;
						await plugin.saveSettings();
					},
				}),
			],
		},
	];
}
