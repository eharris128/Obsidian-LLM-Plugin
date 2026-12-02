import LLMPlugin from "main";
import { logger } from "./logger";
import { Editor, Platform, requestUrl } from "obsidian";
import OpenAI from "openai";
import {
	openAI,
	claude,
	chat,
	gemini,
	images,
} from "utils/constants";
// IMPORTANT (KTD8): the agent SDK must never be statically value-imported —
// a single surviving static import silently re-inlines its ~30 module-scope
// Node require()s into the plugin's load path, crashing mobile. Type-only
// imports are safe (erased at compile time); the runtime import is the
// desktop-gated dynamic import() inside claudeCodeMessage().
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import { ensureClaudeCodeExecutable } from "services/ClaudeAgentSDKInstaller";
import { models, modelNames, chatSamplingParams } from "utils/models";
import { createProvider } from "services/ChatProviders";
import { createProviderFetch } from "services/providerTransport";
import {
	ChatParams,
	ImageParams,
	ProviderKeyPair,
	ViewSettings,
	ViewType,
} from "Types/types";
import { SingletonNotice } from "Plugin/Components/SingletonNotice";
import { getErrorMessage, getErrorStatus } from "utils/errorUtils";

export function getGpt4AllPath(plugin: LLMPlugin) {
	const platform = plugin.os.platform();
	const homedir = plugin.os.homedir();
	if (platform === "win32") {
		return `${homedir}\\AppData\\Local\\nomic.ai\\GPT4All`;
	} else if (platform === "linux") {
		return `${homedir}/gpt4all`;
	} else {
		// Mac
		return `${homedir}/Library/Application Support/nomic.ai/GPT4All`;
	}
}

export function upperCaseFirst(input: string): string {
	if (input.length === 0) return input;
	return input.charAt(0).toUpperCase() + input.slice(1);
}

export async function fetchOllamaContextWindows(
	host: string,
	modelNames: string[]
): Promise<Record<string, number>> {
	const result: Record<string, number> = {};
	for (const name of modelNames) {
		try {
			const res = await requestUrl({
				url: `${host}/api/show`,
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name }),
				throw: false,
			});
			const response = res.json;
			const fromInfo = response?.model_info?.["llm.context_length"];
			const fromParams = response?.parameters
				? parseInt(
					(response.parameters as string)
						.split("\n")
						.find((l: string) => l.startsWith("num_ctx"))
						?.split(/\s+/)[1] ?? ""
				)
				: NaN;
			const ctx = fromInfo ?? (isNaN(fromParams) ? undefined : fromParams);
			if (ctx && ctx > 0) result[name] = ctx;
		} catch {
			// silently skip — 8_192 fallback applies in buildOllamaModels
		}
	}
	return result;
}

export async function fetchOllamaModels(host: string): Promise<string[]> {
	const res = await requestUrl({ url: `${host}/api/tags`, throw: false });
	const response = res.json;
	return (response.models || []).map((m: { name: string }) => m.name);
}

/** Fetches the list of models currently loaded in LM Studio via its OpenAI-compatible /v1/models endpoint. */
export async function fetchLMStudioModels(host: string): Promise<string[]> {
	const res = await requestUrl({ url: `${host}/v1/models`, throw: false });
	const response = res.json;
	return (response.data || []).map((m: { id: string }) => m.id);
}

export async function getApiKeyValidity(providerKeyPair: ProviderKeyPair) {
	try {
		const { key, provider } = providerKeyPair;
		if (provider !== openAI && provider !== claude && provider !== gemini) return false;
		// Listing models is free and needs no particular model, but it only proves the key is accepted, not
		// that the account has credit or can send messages (a billing problem shows on the first chat).
		// A refused key throws a ProviderError carrying the HTTP status, handled below.
		const adapter = createProvider(
			provider,
			{ openAIAPIKey: key, claudeAPIKey: key, geminiAPIKey: key, mistralAPIKey: "", ollamaHost: "", lmStudioHost: "" },
			createProviderFetch(),
		);
		try {
			await adapter.listModels();
		} catch (error) {
			// A Claude key that authenticated but may not list models (restricted workspace) is still a valid key.
			const status = getErrorStatus(error);
			if (provider !== claude || (status !== 403 && status !== 404)) throw error;
		}
		return { provider, valid: true };
	} catch (error) {
		// Gemini answers a bad key with a 400, not a 401.
		const refused =
			getErrorStatus(error) === 401 || (providerKeyPair.provider === gemini && /api key not valid/i.test(getErrorMessage(error)));
		if (refused) {
			logger.error(`Invalid API key for ${providerKeyPair.provider}.`);
			SingletonNotice.show(
				`Invalid API key for ${upperCaseFirst(
					providerKeyPair.provider
				)}.`
			);
		}
		return false;
	}
}

let eventsMaxListenersPatched = false;

/**
 * Patch events.setMaxListeners for Electron compatibility.
 * The Agent SDK calls setMaxListeners(n, abortSignal), but Electron's
 * renderer-process AbortSignal doesn't extend Node.js EventTarget,
 * causing a TypeError. This wrapper catches and ignores that case.
 * Runs lazily on the desktop-only agent-SDK path — never at plugin load.
 */
function patchEventsMaxListenersOnce() {
	if (!Platform.isDesktop) return;
	if (eventsMaxListenersPatched) return;
	eventsMaxListenersPatched = true;
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; lazily required behind the Platform.isDesktop guard above
	const events = require("events");
	const _origSetMaxListeners = events.setMaxListeners;
	if (_origSetMaxListeners) {
		events.setMaxListeners = function (n: number, ...eventTargets: unknown[]) {
			try {
				return _origSetMaxListeners(n, ...eventTargets);
			} catch {
				// Electron: browser AbortSignal is not a Node.js EventTarget
			}
		};
	}
}

export async function claudeCodeMessage(
	prompt: string,
	oauthToken: string,
	linearWorkspaces: Array<{ name: string; apiKey: string }>,
	cwd: string,
	pluginDir: string,
	/** Location of `claude` set in settings; empty means search for it. */
	claudeCodePath: string,
	/** The model to ask Claude Code for; undefined means Claude Code's own default. */
	claudeCodeModel: string | undefined,
	sessionId?: string,
	canUseTool?: CanUseTool
) {
	if (!Platform.isDesktop) throw new Error("Claude Code is only available on desktop.");
	// The user's own Claude Code; throws a ClaudeCodeSetupError saying what to fix if there isn't one.
	const claudeCode = await ensureClaudeCodeExecutable(pluginDir, claudeCodePath);
	patchEventsMaxListenersOnce();
	// Desktop-gated lazy import: esbuild emits the bundled SDK as an __esm
	// closure executed on first import(), keeping its module-scope Node
	// require()s out of the plugin's load graph (KTD8).
	const { query: claudeCodeQuery } = await import("@anthropic-ai/claude-agent-sdk");
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; lazily required behind the Platform.isDesktop guard at function start
	const { spawn } = require("child_process") as typeof import("child_process");

	// Build MCP servers and allowedTools from workspace list
	const mcpServers: Record<string, { type: "http"; url: string; headers: Record<string, string> }> = {};
	const allowedTools: string[] = [];

	for (const ws of linearWorkspaces) {
		if (!ws.apiKey) continue;
		// Sanitize name to create a valid MCP server key
		const key = ws.name
			? `linear-${ws.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`
			: "linear";
		mcpServers[key] = {
			type: "http",
			url: "https://mcp.linear.app/mcp",
			headers: { Authorization: `Bearer ${ws.apiKey}` },
		};
		allowedTools.push(`mcp__${key}__*`);
	}

	const result = claudeCodeQuery({
		prompt,
		options: {
			pathToClaudeCodeExecutable: claudeCode.path,
			...(claudeCodeModel ? { model: claudeCodeModel } : {}),
			// Only an old downloaded copy needs "argv"; the user's own Claude Code takes them over stdin.
			mcpServersDelivery: claudeCode.mcpDelivery,
			...(sessionId ? { resume: sessionId } : {}),
			spawnClaudeCodeProcess: (options: { command: string; args: string[]; cwd?: string; env?: Record<string, string | undefined> }) => {
				return spawn(options.command, options.args, {
					cwd: options.cwd,
					env: options.env,
					stdio: ["pipe", "pipe", "pipe"],
				});
			},
			...(Object.keys(mcpServers).length > 0
				? { mcpServers, allowedTools }
				: {}),
			permissionMode: "default",
			...(canUseTool ? { canUseTool } : {}),
			cwd,
			systemPrompt: {
				type: "preset",
				preset: "claude_code",
				append: `You are running inside the user's Obsidian plugin. The current working directory (${cwd}) is the root of the user's Obsidian vault. When the user mentions notes, canvases, files or folders (e.g. "Main canvas"), look for them inside this vault first (use Glob/Grep/Read within the working directory) rather than searching the home directory. Obsidian notes are Markdown files; .canvas files are JSON Canvas (a "nodes" and "edges" array; a text note is a node of type "text" with id, x, y, width, height and text).`,
			},
			env: {
				...claudeCode.env,
				// A Claude Code that is signed in on this computer doesn't need the plugin's own token.
				...(oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: oauthToken } : {}),
			},
		},
	});
	return result;
}

/* FOR NOW USING GPT4ALL PARAMS, BUT SHOULD PROBABLY MAKE NEW OPENAI PARAMS TYPE */
export async function openAIMessage(
	params: ChatParams | ImageParams,
	OpenAI_API_Key: string,
	endpoint: string,
	endpointType: string
) {
	const openai = new OpenAI({
		apiKey: OpenAI_API_Key,
		dangerouslyAllowBrowser: true,
	});

	if (endpointType === chat) {
		const { model, messages, tokens, temperature } = params as ChatParams;
		const stream = await openai.chat.completions.create(
			{
				model,
				messages,
				...chatSamplingParams(model, tokens, temperature),
				stream: true,
				stream_options: { include_usage: true },
			},
			{ path: endpoint }
		);

		return stream;
	}

	if (endpointType === images) {
		const {
			prompt,
			model,
			quality,
			size,
			numberOfImages,
			response_format,
		} = params as ImageParams;
		const validQualities: string[] = ["low", "medium", "high", "auto"];
		const normalizedQuality = validQualities.includes(quality ?? "")
			? quality : "auto";
		const image = await openai.images.generate({
			model,
			prompt,
			size: size,
			quality: normalizedQuality,
			n: numberOfImages,
			response_format: response_format ?? "url",
		});
		const imageURLs: string[] = [];
		image.data?.map((image) => {
			if (image.b64_json) {
				imageURLs.push(`data:image/png;base64,${image.b64_json}`);
			} else {
				imageURLs.push(image.url!);
			}
		});
		return imageURLs;
	}
}

export function getViewInfo(
	plugin: LLMPlugin,
	viewType: ViewType
): ViewSettings {
	if (viewType === "modal") {
		return {
			imageSettings: plugin.settings.modalSettings.imageSettings,
			chatSettings: plugin.settings.modalSettings.chatSettings,
			model: plugin.settings.modalSettings.model,
			modelName: plugin.settings.modalSettings.modelName,
			modelType: plugin.settings.modalSettings.modelType,
			historyIndex: plugin.settings.modalSettings.historyIndex,
			historyFilePath: plugin.settings.modalSettings.historyFilePath ?? null,
			modelEndpoint: plugin.settings.modalSettings.modelEndpoint,
			endpointURL: plugin.settings.modalSettings.endpointURL,
			contextSettings: plugin.settings.modalSettings.contextSettings,
			agentSettings: plugin.settings.modalSettings.agentSettings,
		};
	}

	if (viewType === "widget") {
		return {
			imageSettings: plugin.settings.widgetSettings.imageSettings,
			chatSettings: plugin.settings.widgetSettings.chatSettings,
			model: plugin.settings.widgetSettings.model,
			modelName: plugin.settings.widgetSettings.modelName,
			modelType: plugin.settings.widgetSettings.modelType,
			historyIndex: plugin.settings.widgetSettings.historyIndex,
			historyFilePath: plugin.settings.widgetSettings.historyFilePath ?? null,
			modelEndpoint: plugin.settings.widgetSettings.modelEndpoint,
			endpointURL: plugin.settings.widgetSettings.endpointURL,
			contextSettings: plugin.settings.widgetSettings.contextSettings,
			agentSettings: plugin.settings.widgetSettings.agentSettings,
		};
	}

	if (viewType === "floating-action-button") {
		return {
			imageSettings: plugin.settings.fabSettings.imageSettings,
			chatSettings: plugin.settings.fabSettings.chatSettings,
			model: plugin.settings.fabSettings.model,
			modelName: plugin.settings.fabSettings.modelName,
			modelType: plugin.settings.fabSettings.modelType,
			historyIndex: plugin.settings.fabSettings.historyIndex,
			historyFilePath: plugin.settings.fabSettings.historyFilePath ?? null,
			modelEndpoint: plugin.settings.fabSettings.modelEndpoint,
			endpointURL: plugin.settings.fabSettings.endpointURL,
			contextSettings: plugin.settings.fabSettings.contextSettings,
			agentSettings: plugin.settings.fabSettings.agentSettings,
		};
	}

	return {
		imageSettings: {
			numberOfImages: 0,
			response_format: "url",
			size: "1024x1024",
			quality: "medium",
		},
		chatSettings: { maxTokens: 0, temperature: 0 },
		model: "",
		modelName: "",
		modelType: "",
		historyIndex: -1,
		historyFilePath: null,
		modelEndpoint: "",
		endpointURL: "",
		contextSettings: {
			includeActiveFile: false,
			includeSelection: false,
			selectedFiles: [],
			maxContextTokensPercent: 0,
			showModelLabel: true,
		},
		agentSettings: { permissionMode: "ask" },
	};
}

export function setHistoryFilePath(
	plugin: LLMPlugin,
	viewType: ViewType,
	filePath: string | null
) {
	const settings: Record<string, string> = {
		modal: "modalSettings",
		widget: "widgetSettings",
		"floating-action-button": "fabSettings",
	};
	const settingType = settings[viewType] as
		| "modalSettings"
		| "widgetSettings"
		| "fabSettings";
	plugin.settings[settingType].historyFilePath = filePath;
	void plugin.saveSettings();
}

export function changeDefaultModel(model: string, plugin: LLMPlugin) {
	plugin.settings.defaultModel = model;
	const modelName = modelNames[model];

	// Modal settings
	plugin.settings.modalSettings.model = model;
	plugin.settings.modalSettings.modelName = modelName;
	plugin.settings.modalSettings.modelType = models[modelName].type;
	plugin.settings.modalSettings.endpointURL = models[modelName].url;
	plugin.settings.modalSettings.modelEndpoint = models[modelName].endpoint;

	// Widget settings
	plugin.settings.widgetSettings.model = model;
	plugin.settings.widgetSettings.modelName = modelName;
	plugin.settings.widgetSettings.modelType = models[modelName].type;
	plugin.settings.widgetSettings.endpointURL = models[modelName].url;
	plugin.settings.widgetSettings.modelEndpoint = models[modelName].endpoint;

	// FAB settings
	plugin.settings.fabSettings.model = model;
	plugin.settings.fabSettings.modelName = modelName;
	plugin.settings.fabSettings.modelType = models[modelName].type;
	plugin.settings.fabSettings.endpointURL = models[modelName].url;
	plugin.settings.fabSettings.modelEndpoint = models[modelName].endpoint;

	void plugin.saveSettings();
}

export function setHistoryIndex(
	plugin: LLMPlugin,
	viewType: ViewType,
	length?: number
) {
	const settings: Record<string, string> = {
		modal: "modalSettings",
		widget: "widgetSettings",
		"floating-action-button": "fabSettings",
	};
	const settingType = settings[viewType] as
		| "modalSettings"
		| "widgetSettings"
		| "fabSettings";
	if (!length) {
		plugin.settings[settingType].historyIndex = -1;
		void plugin.saveSettings();
		return;
	}
	plugin.settings[settingType].historyIndex = length - 1;
	void plugin.saveSettings();
}

export function setView(plugin: LLMPlugin, viewType: ViewType) {
	plugin.settings.currentView = viewType
	void plugin.saveSettings();
}

function moveCursorToEndOfFile(editor: Editor) {
	try {
		const length = editor.lastLine();

		const newCursor = {
			line: length + 1,
			ch: 0,
		};
		editor.setCursor(newCursor);

		return newCursor;
	} catch (err) {
		throw new Error("Error moving cursor to end of file", { cause: err });
	}
}

export function appendMessage(editor: Editor, message: string) {
	moveCursorToEndOfFile(editor);
	const newLine = `${message}\n`;
	editor.replaceRange(newLine, editor.getCursor());

	moveCursorToEndOfFile(editor);
}

export function getSettingType(viewType: ViewType) {
	const settings: Record<string, string> = {
		modal: "modalSettings",
		widget: "widgetSettings",
		"floating-action-button": "fabSettings",
	};
	const settingType = settings[viewType] as
		| "modalSettings"
		| "widgetSettings"
		| "fabSettings";

	return settingType;
}

