import { Notice, Platform, requestUrl, Setting, SettingDefinitionItem, SettingGroupItem } from "obsidian";
import type { SettingsContext } from "Settings/bindings";
import { AdapterWithBasePath } from "Types/obsidian-internals";
import { getClaudeCodeStatus, type ClaudeCodeStatus } from "services/ClaudeAgentSDKInstaller";
import { CLAUDE_CODE_INSTALL_URL, MIN_CLAUDE_CODE_VERSION } from "services/ClaudeCodeLocator";
import { setSecretName, storeCredential, type CredentialField } from "services/Secrets";
import { getErrorMessage } from "utils/errorUtils";
import { claude, gemini, GPT4All, mistral, openAI } from "utils/constants";
import { type DiscoverableProvider } from "services/ModelDiscovery";
import { buildLMStudioModels, buildOllamaModels, modelNames, models } from "utils/models";
import { fetchLMStudioModels, fetchOllamaContextWindows, fetchOllamaModels, getGpt4AllPath } from "utils/utils";

type APIKeyType = "claude" | "gemini" | "openai" | "mistral";

interface APIKeyConfig {
	name: string;
	desc: string;
	key: Exclude<CredentialField, "claudeCodeOAuthToken">;
	generateUrl: string;
}

const API_KEYS: Record<APIKeyType, APIKeyConfig> = {
	claude: {
		name: "Claude API key",
		desc: "Claude models require an API key for authentication.",
		key: "claudeAPIKey",
		generateUrl: "https://console.anthropic.com/settings/keys",
	},
	gemini: {
		name: "Gemini API key",
		desc: "Gemini models require an API key for authentication.",
		key: "geminiAPIKey",
		generateUrl: "https://aistudio.google.com/app/apikey",
	},
	openai: {
		name: "OpenAI API key",
		desc: "OpenAI models require an API key for authentication.",
		key: "openAIAPIKey",
		generateUrl: "https://platform.openai.com/api-keys",
	},
	mistral: {
		name: "Mistral API key",
		desc: "Mistral AI models require an API key for authentication.",
		key: "mistralAPIKey",
		generateUrl: "https://console.mistral.ai/api-keys",
	},
};

/**
 * Points a setting at a secret in Obsidian's secret storage. What the plugin saves is the secret's
 * name; the key itself is never written to data.json (see services/Secrets.ts).
 */
function bindSecretName(ctx: SettingsContext, field: CredentialField): string {
	const { plugin } = ctx;
	return ctx.bindings.bind<string>(
		`secret.${field}`,
		() => plugin.settings.secretNames[field] ?? "",
		async (name) => {
			setSecretName(plugin.settings, plugin.app.secretStorage, field, name);
			plugin.refreshSecrets(); // also restarts services that hold a copy of the key
			await plugin.saveSettings();
			// Refresh the empty-state setup hint, and rows that list usable models (the agent's default model).
			plugin.refreshAllEmptyStates();
			ctx.emitKeysChanged();
		},
	);
}

/** A key picked from Obsidian's secret storage, with a link to where the key is made. */
function apiKeyRow(ctx: SettingsContext, config: APIKeyConfig): SettingGroupItem {
	return {
		name: config.name,
		desc: createFragment((frag) => {
			frag.appendText(`${config.desc} `);
			frag.createEl("a", { text: "Get a key", href: config.generateUrl });
			frag.appendText(". Keys are kept in Obsidian's secret storage on this device, not in the plugin's data file.");
		}),
		control: { type: "secret", key: bindSecretName(ctx, config.key) },
	};
}

/** A "Test" button that reports ✓/✗ inline under the row description. */
function testRow(
	name: string,
	desc: string,
	run: () => Promise<{ ok: boolean; message: string }>,
): SettingGroupItem {
	return {
		name,
		desc,
		render: (setting) => {
			let statusEl: HTMLElement | null = null;
			setting.addButton((btn) => {
				btn.setButtonText("Test");
				btn.onClick(async () => {
					statusEl?.remove();
					statusEl = setting.descEl.createDiv({ cls: "llm-api-test-status llm-api-test-running", text: "Testing…" });
					btn.setDisabled(true);
					try {
						const result = await run();
						statusEl.className = `llm-api-test-status ${result.ok ? "llm-api-test-ok" : "llm-api-test-fail"}`;
						statusEl.setText(result.message);
					} catch (e) {
						statusEl.className = "llm-api-test-status llm-api-test-fail";
						statusEl.setText(`✗ ${getErrorMessage(e) || "Unknown error"}`);
					} finally {
						btn.setDisabled(false);
					}
				});
			});
		},
	};
}

async function probeAnthropic(headers: Record<string, string>, okMessage: string) {
	const resp = await requestUrl({
		url: "https://api.anthropic.com/v1/models",
		headers: { ...headers, "anthropic-version": "2023-06-01" },
		throw: false,
	});
	if (resp.status < 400) return { ok: true, message: okMessage };
	const msg = resp.json?.error?.message ?? resp.text ?? String(resp.status);
	return { ok: false, message: `✗ ${resp.status}: ${msg}` };
}

/** What the Claude Code row says about the Claude Code the plugin found (or didn't). */
function claudeCodeStatusText(status: ClaudeCodeStatus): string {
	switch (status.kind) {
		case "installed":
			return status.custom
				? `Using Claude Code ${status.version} from the location below.`
				: `Using your installed Claude Code ${status.version} (${status.path}).`;
		case "legacy":
			return (
				"Using a copy of Claude Code that an earlier version of this plugin downloaded. " +
				(status.tooOld
					? `Your own Claude Code ${status.tooOld.version} (${status.tooOld.path}) is older than ${MIN_CLAUDE_CODE_VERSION}: run "claude update", then press Check again, to use it instead.`
					: `Install Claude Code from ${CLAUDE_CODE_INSTALL_URL} to use your own; the old copy can then be deleted.`)
			);
		case "too-old":
			return `Found Claude Code ${status.version} (${status.path}), but this plugin needs ${MIN_CLAUDE_CODE_VERSION} or newer. Run "claude update", then press Check again.`;
		case "bad-custom-path":
			return `The location below (${status.path}) doesn't run Claude Code. Fix or clear it, then press Check again.`;
		case "unavailable":
			return "Claude Code is only available in Obsidian Desktop.";
		default:
			if (status.kind === "missing" && status.npmShim) {
				return (
					`Found ${status.npmShim}, an npm launcher this plugin can't run. Install Claude Code with the native ` +
					`installer from ${CLAUDE_CODE_INSTALL_URL}, or set the location of claude.exe below, then press Check again.`
				);
			}
			return (
				`Claude Code wasn't found. Install it from ${CLAUDE_CODE_INSTALL_URL}, then press Check again. ` +
				"If it's installed somewhere unusual, set its location below."
			);
	}
}

export function anthropicItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin } = ctx;

	const claudeCodeRows: SettingGroupItem[] = [];
	if (Platform.isDesktop) {
		const vaultBasePath = (plugin.app.vault.adapter as unknown as AdapterWithBasePath).getBasePath?.() ?? "";
		// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; lazily required inside the Platform.isDesktop block
		const pluginDir = (require("path") as typeof import("path")).join(vaultBasePath, plugin.manifest.dir ?? "");
		claudeCodeRows.push(
			{
				name: "Claude Code",
				desc: "Looking for Claude Code…",
				render: (setting) => {
					const check = async (force: boolean) => {
						setting.setDesc("Looking for Claude Code…");
						const status = await getClaudeCodeStatus(pluginDir, plugin.settings.claudeCodePath ?? "", force);
						setting.setDesc(claudeCodeStatusText(status));
						// A Claude Code that was just installed should appear in the chat model menus at once.
						if (status.kind === "installed") plugin.syncAllModelDropdowns();
					};
					setting.addButton((btn) => {
						btn.setButtonText("Install instructions").onClick(() => window.open(CLAUDE_CODE_INSTALL_URL));
					});
					setting.addButton((btn) => {
						btn.setButtonText("Check again").onClick(() => {
							void check(true);
						});
					});
					void check(false);
				},
			},
			{
				name: "Claude Code location",
				desc: "Optional. The full path to the claude executable, if it isn't found automatically. Press Check again after changing it.",
				control: { type: "text", key: "claudeCodePath", placeholder: "Detected automatically" },
			},
		);
	} else {
		claudeCodeRows.push({ name: "Claude Code", desc: "Claude Code is only available in Obsidian Desktop." });
	}

	return [
		{
			type: "group",
			items: [
				apiKeyRow(ctx, API_KEYS.claude),
				testRow("Test Claude API key", "Verify your API key is valid and can reach the Anthropic API.", async () => {
					const key = plugin.settings.claudeAPIKey?.trim();
					if (!key) throw new Error("No API key configured.");
					return probeAnthropic({ "x-api-key": key }, "✓ API key accepted. This doesn't check that your account has credit.");
				}),
				cloudModelsRow(ctx, claude, "Anthropic"),
			],
		},
		{
			type: "group",
			heading: "Claude Code",
			items: [
				{
					name: "Claude Code OAuth token",
					desc: "OAuth token for authenticating with Claude Code (CLAUDE_CODE_OAUTH_TOKEN). Optional when Claude Code is installed and signed in on this computer. Kept in Obsidian's secret storage.",
					control: { type: "secret", key: bindSecretName(ctx, "claudeCodeOAuthToken") },
				},
				{
					name: "Sync token from macOS Keychain",
					desc: "Read the token Claude Code saved in the macOS Keychain (requires Claude Code to be installed and signed in), and keep it in the secret storage.",
					visible: () => Platform.isMacOS,
					render: (setting) => {
						setting.addButton((btn) => {
							btn.setButtonText("Sync from Keychain");
							btn.onClick(async () => {
								btn.setDisabled(true).setButtonText("Syncing…");
								const token = await plugin.readClaudeCodeTokenFromKeychain();
								btn.setDisabled(false).setButtonText("Sync from Keychain");
								if (token) {
									try {
										const id = storeCredential(plugin.settings, plugin.app.secretStorage, "claudeCodeOAuthToken", token);
										await plugin.saveSettings();
										new Notice(`✓ Claude Code token synced from Keychain and saved as the secret "${id}".`);
										ctx.update(); // show the secret the token now points at
									} catch (error) {
										new Notice(`Could not save the token to Obsidian's secret storage: ${getErrorMessage(error)}`, 8000);
									}
								} else {
									new Notice(
										"Could not read token from Keychain. Make sure Claude Code is installed and you've run `claude` to authenticate.",
										8000,
									);
								}
							});
						});
					},
				},
				testRow("Test OAuth token", "Verify your Claude Code OAuth token is valid.", async () => {
					const token = plugin.settings.claudeCodeOAuthToken?.trim();
					if (!token) throw new Error("No OAuth token configured.");
					return probeAnthropic({ Authorization: `Bearer ${token}` }, "✓ OAuth token is valid.");
				}),
				...claudeCodeRows,
			],
		},
	];
}

/** "Refresh models" for a cloud provider: lists what the key can use and adds the new models to the dropdowns. */
function cloudModelsRow(ctx: SettingsContext, provider: DiscoverableProvider, label: string): SettingGroupItem {
	const { plugin } = ctx;
	return refreshModelsRow({
		baseDesc: `Ask ${label} which models your key can use. New models are added to the model dropdowns; this also happens in the background once a day.`,
		discovered: () => (plugin.settings.discoveredModels[provider] ?? []).map((m) => m.id),
		fetchFailed: `Couldn't list ${label} models. Check the API key and your connection.`,
		refresh: async () => {
			await plugin.refreshDiscoveredModels(provider);
		},
	});
}

export const openAIItems = (ctx: SettingsContext): SettingDefinitionItem[] => [
	{ type: "group", items: [apiKeyRow(ctx, API_KEYS.openai), cloudModelsRow(ctx, openAI, "OpenAI")] },
];
export const geminiItems = (ctx: SettingsContext): SettingDefinitionItem[] => [
	{ type: "group", items: [apiKeyRow(ctx, API_KEYS.gemini), cloudModelsRow(ctx, gemini, "Gemini")] },
];
export const mistralItems = (ctx: SettingsContext): SettingDefinitionItem[] => [
	{ type: "group", items: [apiKeyRow(ctx, API_KEYS.mistral), cloudModelsRow(ctx, mistral, "Mistral")] },
];

const MODEL_LIST_DESC_CLS = "llm-settings-ollama-models";

/** A refresh row whose description shows the discovered models and updates in place after a fetch. */
function refreshModelsRow(opts: {
	baseDesc: string;
	discovered: () => string[];
	fetchFailed: string;
	refresh: () => Promise<void>;
}): SettingGroupItem {
	const describe = (setting: Setting, extra?: string) => {
		setting.setDesc(opts.baseDesc);
		const models = opts.discovered();
		const line = extra ?? (models.length > 0 ? `Discovered models: ${models.join(", ")}` : "");
		if (line) setting.descEl.createDiv({ cls: MODEL_LIST_DESC_CLS, text: line });
	};
	return {
		name: "Refresh models",
		desc: opts.baseDesc,
		render: (setting) => {
			describe(setting);
			setting.addButton((button) => {
				button.setButtonText("Refresh");
				button.onClick(async () => {
					try {
						button.setButtonText("Fetching...").setDisabled(true);
						await opts.refresh();
						describe(setting);
					} catch {
						describe(setting, opts.fetchFailed);
					} finally {
						button.setButtonText("Refresh").setDisabled(false);
					}
				});
			});
		},
	};
}

export function ollamaItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin } = ctx;
	return [
		{
			type: "group",
			items: [
				{
					name: "Ollama host",
					desc: "URL of your Ollama server (default: http://localhost:11434).",
					control: { type: "text", key: "ollamaHost", placeholder: "http://localhost:11434" },
				},
				refreshModelsRow({
					baseDesc: "Fetch available models from your Ollama server.",
					discovered: () => plugin.settings.ollamaModels,
					fetchFailed: "Failed to connect to Ollama. Is it running?",
					refresh: async () => {
						const found = await fetchOllamaModels(plugin.settings.ollamaHost);
						const ctxWindows = await fetchOllamaContextWindows(plugin.settings.ollamaHost, found);
						plugin.settings.ollamaModels = found;
						plugin.settings.ollamaContextWindows = ctxWindows;
						const built = buildOllamaModels(found, ctxWindows);
						Object.assign(models, built.models);
						Object.assign(modelNames, built.names);
						await plugin.saveSettings();
						plugin.refreshAllEmptyStates();
					},
				}),
			],
		},
	];
}

export function lmStudioItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin } = ctx;
	return [
		{
			type: "group",
			items: [
				{
					name: "LM Studio host",
					desc: "URL of your LM Studio server (default: http://localhost:1234).",
					control: { type: "text", key: "lmStudioHost", placeholder: "http://localhost:1234" },
				},
				refreshModelsRow({
					baseDesc: "Fetch available models from your LM Studio server.",
					discovered: () => plugin.settings.lmStudioModels,
					fetchFailed: "Failed to connect to LM Studio. Is the local server running?",
					refresh: async () => {
						const found = await fetchLMStudioModels(plugin.settings.lmStudioHost);
						plugin.settings.lmStudioModels = found;
						const built = buildLMStudioModels(found);
						Object.assign(models, built.models);
						Object.assign(modelNames, built.names);
						await plugin.saveSettings();
						plugin.refreshAllEmptyStates();
					},
				}),
			],
		},
	];
}

export function gpt4AllItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin } = ctx;
	const gpt4AllPath = getGpt4AllPath(plugin);

	const detected = (): string[] => {
		const found: string[] = [];
		for (const [name, def] of Object.entries(models)) {
			if (def.type !== GPT4All) continue;
			if (plugin.fileSystem.existsSync(`${gpt4AllPath}/${def.model}`)) found.push(name);
		}
		return found;
	};

	const readonlyRow = (name: string, desc: string, value: string): SettingGroupItem => ({
		name,
		desc,
		render: (setting) => {
			setting.addText((text) => {
				text.setValue(value);
				text.inputEl.setAttr("readonly", true);
				text.inputEl.addClass("llm-settings-readonly-path");
			});
		},
	});

	return [
		{
			type: "group",
			items: [
				readonlyRow(
					"Local model path",
					"GPT4All models are loaded from your local installation. Download models in the GPT4All desktop app, then select them here.",
					gpt4AllPath,
				),
				{
					name: "Refresh models",
					desc: "Re-scan for GPT4All models installed on this computer.",
					render: (setting) => {
						const describe = () => {
							const found = detected();
							setting.setDesc("Re-scan for GPT4All models installed on this computer.");
							setting.descEl.createDiv({
								cls: MODEL_LIST_DESC_CLS,
								text: found.length > 0
									? `Installed models: ${found.join(", ")}`
									: "No GPT4All models found. Open the GPT4All app and download at least one model, then click Refresh.",
							});
						};
						describe();
						setting.addButton((button) => {
							button.setButtonText("Refresh");
							button.onClick(describe);
						});
					},
				},
				readonlyRow(
					"API port",
					"GPT4All exposes a local API server on port 4891. Enable it in GPT4All → Settings → Enable local API server before using this provider.",
					"http://localhost:4891",
				),
			],
		},
	];
}
