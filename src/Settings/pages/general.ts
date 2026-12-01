import { Notice, SettingDefinitionItem, SettingGroupItem } from "obsidian";
import type { SettingsContext } from "Settings/bindings";
import { guidanceFileItem } from "Settings/pages/guidance";
import { FeatureSettings } from "Types/types";
import { changeDefaultModel, getGpt4AllPath } from "utils/utils";
import { buildOllamaModels, buildLMStudioModels, modelNames, models } from "utils/models";
import { GPT4All, ollama, lmStudio } from "utils/constants";

const AGENTS_TEMPLATE = `# General Instructions\n\nThis note is injected into every conversation in this vault.\n\n## About This Vault\n\n<!-- Describe how your vault is organised, what it's for, naming conventions, etc. -->\n\n## Preferred Behaviors\n\n<!-- Describe your preferred response style, tone, format, or workflow. -->\n\n## Conventions\n\n<!-- Note any file templates, frontmatter patterns, or folder rules the AI should follow. -->\n`;

interface FeatureDef {
	key: keyof FeatureSettings;
	name: string;
	desc: string;
	onEnable?: () => Promise<void> | void;
	onDisable?: () => Promise<void> | void;
}

export function generalItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin, bindings } = ctx;
	const settings = plugin.settings;

	// ── Default model / assistant ────────────────────────────────────────────
	const ollamaBuilt = buildOllamaModels(settings.ollamaModels);
	const lmStudioBuilt = buildLMStudioModels(settings.lmStudioModels);
	const allModels = { ...models, ...ollamaBuilt.models, ...lmStudioBuilt.models };
	const allModelNames = { ...modelNames, ...ollamaBuilt.names, ...lmStudioBuilt.names };

	const modelOptions: Record<string, string> = {};
	for (const model of Object.keys(allModels)) {
		const def = allModels[model];
		if (def.type === GPT4All) {
			const fullPath = `${getGpt4AllPath(plugin)}/${def.model}`;
			if (!plugin.fileSystem.existsSync(fullPath)) continue;
		}
		modelOptions[def.model] = model;
	}
	const assistants = plugin.assistantManager?.getAssistants() ?? [];
	const agentEnabled = settings.obsidianAgentSettings?.enabled;
	if (agentEnabled) modelOptions["agent:obsidian"] = "Assistant: Obsidian Agent";
	for (const assistant of assistants) {
		modelOptions[`assistant:${assistant.id}`] = `Assistant: ${assistant.name}`;
	}

	const defaultModelKey = bindings.bind<string>(
		"general.defaultModel",
		() => {
			const activeAssistantId = settings.assistantSettings?.activeAssistantId;
			if (settings.defaultAgentMode) return "agent:obsidian";
			if (activeAssistantId) return `assistant:${activeAssistantId}`;
			return settings.modalSettings.model;
		},
		async (change) => {
			if (change === "agent:obsidian") {
				settings.defaultAgentMode = true;
				if (settings.assistantSettings?.activeAssistantId) {
					settings.assistantSettings = { ...settings.assistantSettings, activeAssistantId: null };
				}
				await plugin.saveSettings();
				plugin.syncAllContainersAgentMode(true);
				return;
			}
			if (change.startsWith("assistant:")) {
				settings.defaultAgentMode = false;
				const assistantId = change.slice("assistant:".length);
				const assistant = plugin.assistantManager?.getAssistant(assistantId);
				if (!assistant) return;
				settings.assistantSettings = { ...settings.assistantSettings, activeAssistantId: assistantId };
				if (assistant.preferredModel && allModelNames[assistant.preferredModel]) {
					const name = allModelNames[assistant.preferredModel];
					if (allModels[name]?.type === ollama || allModels[name]?.type === lmStudio) {
						models[name] = allModels[name];
						modelNames[assistant.preferredModel] = name;
					}
					changeDefaultModel(assistant.preferredModel, plugin);
				}
				plugin.syncAllContainersAgentMode(false);
			} else {
				settings.defaultAgentMode = false;
				const name = allModelNames[change];
				if (name && (allModels[name]?.type === ollama || allModels[name]?.type === lmStudio)) {
					models[name] = allModels[name];
					modelNames[change] = name;
				}
				if (settings.assistantSettings?.activeAssistantId) {
					settings.assistantSettings = { ...settings.assistantSettings, activeAssistantId: null };
				}
				changeDefaultModel(change, plugin);
				plugin.syncAllContainersAgentMode(false);
			}
			await plugin.saveSettings();
			plugin.syncAllModelDropdowns();
		},
	);

	// ── Root vault folder (also re-derives the default AGENTS.md path) ───────
	const rootKey = bindings.bind<string>(
		"rootVaultFolder",
		() => settings.rootVaultFolder ?? "",
		async (value) => {
			const prevRoot = (settings.rootVaultFolder ?? "").trim();
			const newRoot = value.trim();
			settings.rootVaultFolder = newRoot;

			// Follow the root only while the instructions path is still the derived default.
			const oldDefault = prevRoot ? `${prevRoot}/AGENTS.md` : "AI/AGENTS.md";
			if (settings.agentsFilePath === oldDefault) {
				settings.agentsFilePath = newRoot ? `${newRoot}/AGENTS.md` : "AI/AGENTS.md";
				ctx.refs.agentsFile?.setValue(settings.agentsFilePath);
				plugin.refreshAllChips?.();
			}

			await plugin.saveSettings();
			await plugin.reinitSkillRegistry();
			await plugin.reinitProjectManager();
			await plugin.reinitAssistantManager();
		},
	);

	// ── Feature gates ────────────────────────────────────────────────────────
	const featureDefs: FeatureDef[] = [
		{
			key: "obsidianAgent",
			name: "Obsidian Agent",
			desc: "An always-on vault agent that can read and write notes, invoke skills, and route to custom assistants. Accessible from the FAB and status bar.",
			onEnable: () => {
				settings.obsidianAgentSettings.enabled = true;
				plugin.fab.regenerateFAB();
			},
			onDisable: () => {
				settings.obsidianAgentSettings.enabled = false;
				plugin.fab.regenerateFAB();
			},
		},
		{
			key: "transcription",
			name: "Transcription",
			desc: "Voice input via microphone and audio-file transcription using OpenAI Whisper or a local Python sidecar.",
			onEnable: () => {
				settings.whisperSettings.enabled = true;
				plugin.initWhisperService();
				plugin.refreshAllMicButtons();
			},
			onDisable: () => {
				settings.whisperSettings.enabled = false;
				plugin.initWhisperService();
				plugin.refreshAllMicButtons();
			},
		},
		{
			key: "projects",
			name: "Projects",
			desc: "Named workspaces that scope every conversation with custom system instructions, pinned notes, and project-level memory.",
		},
		{
			key: "assistants",
			name: "Assistants",
			desc: "Vault-native AI personas defined as ASSISTANT.md files — each with its own system prompt, preferred model, and allowed tools.",
		},
		{
			key: "memory",
			name: "Memory",
			desc: "Automatically extract and recall facts, preferences, and context across conversations. Requires Embeddings to be enabled.",
			onEnable: () => {
				settings.memorySettings.enabled = true;
				plugin.initMemoryService();
				if (!settings.ragSettings?.enabled) {
					new Notice("Memory requires Embeddings to work. Enable Embeddings in the Features section below.", 8000);
				}
			},
			onDisable: () => {
				settings.memorySettings.enabled = false;
				plugin.initMemoryService();
			},
		},
		{
			key: "vaultSearch",
			name: "Embeddings",
			desc: "Index your vault with embeddings so tool-capable models can semantically search your notes, and for use by the Memory feature.",
			onEnable: () => {
				settings.ragSettings.enabled = true;
				plugin.initVaultIndexer();
			},
			onDisable: () => {
				settings.ragSettings.enabled = false;
				plugin.initVaultIndexer();
			},
		},
		{
			key: "mcpServer",
			name: "MCP Server",
			desc: "Runs a local MCP (Model Context Protocol) server so Claude Desktop or other MCP clients can read and write this vault directly, subject to the same permission confirmation as in-app agent actions.",
			onEnable: async () => {
				settings.mcpServerSettings.enabled = true;
				await plugin.initMcpServer();
			},
			onDisable: async () => {
				settings.mcpServerSettings.enabled = false;
				await plugin.initMcpServer();
			},
		},
	];

	const featureRows: SettingGroupItem[] = featureDefs.map((def) => ({
		name: def.name,
		desc: def.desc,
		control: {
			type: "toggle",
			key: bindings.bind<boolean>(
				`feature.${def.key}`,
				() => !!settings.featureSettings?.[def.key],
				async (value) => {
					if (!settings.featureSettings) {
						settings.featureSettings = {
							obsidianAgent: false,
							transcription: false,
							projects: false,
							assistants: false,
							memory: false,
							vaultSearch: false,
							mcpServer: false,
						};
					}
					settings.featureSettings[def.key] = value;
					if (value) await def.onEnable?.();
					else await def.onDisable?.();
					await plugin.saveSettings();
					// Gated pages key their `visible` predicate off featureSettings.
				},
			),
		},
	}));

	return [
		{
			type: "group",
			items: [
				{
					name: "Default model or assistant",
					desc: "Sets the default LLM or assistant used across the plugin.",
					control: { type: "dropdown", key: defaultModelKey, options: modelOptions },
				},
				{
					name: "Empty chat avatar",
					desc: "Choose which avatar to display on empty/new chats.",
					control: {
						type: "dropdown",
						key: bindings.bind<string>(
							"general.emptyChatAvatar",
							() => settings.emptyChatAvatar || "llm-gal",
							async (value) => {
								settings.emptyChatAvatar = value;
								await plugin.saveSettings();
								plugin.refreshAllEmptyStates();
							},
						),
						options: {
							"llm-gal": "LLM Gal",
							"llm-guy": "LLM Guy",
							"zen-kid": "Zen Kid",
							"ninja-cat": "Ninja Cat",
						},
					},
				},
				{
					name: "Root vault folder",
					desc:
						"Vault folder used as the root for all AI feature data. " +
						"For example, entering \"AI\" will store Skills at AI/Skills, Projects at AI/Projects, " +
						"Memories at AI/Memories, and so on. Leave blank to keep your vault unchanged.",
					control: { type: "text", key: rootKey, placeholder: "e.g. AI" },
				},
			],
		},
		{ type: "group", heading: "Features", items: featureRows },
		{
			type: "group",
			heading: "Guidance",
			items: [
				guidanceFileItem(ctx, {
					name: "Instructions file",
					desc: "Vault-relative path to your general instructions note (e.g. AI/AGENTS.md). Its contents are injected into every conversation — all models, assistants, and the Obsidian Agent. Use it to describe how you work, your preferred response style, or vault conventions that should always apply.",
					placeholder: "AI/AGENTS.md",
					template: AGENTS_TEMPLATE,
					get: () => settings.agentsFilePath ?? "",
					set: async (value) => {
						settings.agentsFilePath = value;
						await plugin.saveSettings();
						plugin.refreshAllChips?.();
					},
					onText: (text) => { ctx.refs.agentsFile = text; },
				}),
			],
		},
	];
}
