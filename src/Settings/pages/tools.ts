import type { SettingDefinitionItem, SettingGroupItem } from "obsidian";
import type { SettingsContext } from "Settings/bindings";
import { ShellCommandWarningModal } from "Settings/modals";
import { normalizeMode, PERMISSION_MODE_DESCRIPTIONS, PERMISSION_MODE_LABELS } from "services/PermissionGate";
import { ALL_TOOL_DEFINITIONS } from "services/ObsidianToolRegistry";

export function toolsItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin, bindings } = ctx;
	const settings = plugin.settings;

	// Deep-merge guard for existing installs.
	if (!settings.toolSettings) {
		settings.toolSettings = { disabledTools: ["run_shell_command"], maxToolCalls: 10, shellCommandOptedIn: false };
	}
	const toolSettings = settings.toolSettings;

	const ragEnabled = settings.ragSettings?.enabled ?? false;
	const webSearchEnabled = settings.searxngSettings?.enabled ?? false;

	const toolRows: SettingGroupItem[] = ALL_TOOL_DEFINITIONS.map((tool) => {
		let desc = tool.description;
		if (tool.requiresRag && !ragEnabled) desc += " ⚠ Requires Embeddings to be enabled.";
		if (tool.requiresWebSearch && !webSearchEnabled) {
			desc += " ⚠ Requires Web Search (SearXNG) to be enabled in Obsidian Agent settings.";
		}
		return {
			name: tool.displayName,
			desc,
			// `render` rather than a plain toggle control: the row carries a risk badge
			// and the raw tool name, and enabling the shell tool needs a confirm modal.
			render: (setting) => {
				setting.nameEl.prepend(
					createSpan({ cls: `llm-tool-badge llm-tool-badge-${tool.risk}`, text: tool.risk }),
					" ",
				);
				setting.descEl.createDiv({ cls: "llm-tool-name-code", text: tool.name });

				setting.addToggle((toggle) => {
					toggle.setValue(!toolSettings.disabledTools.includes(tool.name));
					toggle.onChange(async (enabled) => {
						if (enabled && tool.requiresShellConfirm) {
							// Revert immediately; only commit after the user confirms.
							toggle.setValue(false);
							new ShellCommandWarningModal(plugin.app, async () => {
								toolSettings.shellCommandOptedIn = true;
								const i = toolSettings.disabledTools.indexOf(tool.name);
								if (i !== -1) toolSettings.disabledTools.splice(i, 1);
								await plugin.saveSettings();
								toggle.setValue(true);
							}).open();
							return;
						}
						if (!enabled && tool.requiresShellConfirm) toolSettings.shellCommandOptedIn = false;
						const idx = toolSettings.disabledTools.indexOf(tool.name);
						if (enabled && idx !== -1) toolSettings.disabledTools.splice(idx, 1);
						else if (!enabled && idx === -1) toolSettings.disabledTools.push(tool.name);
						await plugin.saveSettings();
					});
				});
			},
		};
	});

	return [
		{
			type: "group",
			heading: "Agent Behaviour",
			items: [
				{
					name: "Starting permission mode",
					desc: "The mode new chats start in. Each chat can switch mode from the picker above the message box. Bypass, which never asks, can only be turned on there, per chat, and lasts until you close the chat.",
					control: {
						type: "dropdown",
						key: bindings.bind<string>(
							"tools.permissionMode",
							() => settings.modalSettings.agentSettings?.permissionMode ?? "manual",
							async (value) => {
								const mode = normalizeMode(value);
								settings.modalSettings.agentSettings = { permissionMode: mode };
								settings.widgetSettings.agentSettings = { permissionMode: mode };
								settings.fabSettings.agentSettings = { permissionMode: mode };
								await plugin.saveSettings();
							},
						),
						options: {
							manual: `${PERMISSION_MODE_LABELS.manual}: ${PERMISSION_MODE_DESCRIPTIONS.manual}`,
							"accept-edits": `${PERMISSION_MODE_LABELS["accept-edits"]}: ${PERMISSION_MODE_DESCRIPTIONS["accept-edits"]}`,
							plan: `${PERMISSION_MODE_LABELS.plan}: ${PERMISSION_MODE_DESCRIPTIONS.plan}`,
						},
					},
				},
				{
					name: "Max tool calls per turn",
					desc: "Maximum number of tool-call/execute cycles the agent can run in a single response before stopping. Prevents runaway loops (1–25).",
					control: {
						type: "slider",
						key: "toolSettings.maxToolCalls",
						defaultValue: 10,
						min: 1,
						max: 25,
						step: 1,
					},
				},
			],
		},
		{
			type: "group",
			heading: "Available Tools",
			items: [
				{
					name: "Tool availability",
					desc: "Disable tools you don't want the AI to use. Disabled tools are never offered to the model, regardless of permission mode or active skill.",
					searchable: false,
				},
				...toolRows,
			],
		},
	];
}
