import type { SettingDefinitionItem } from "obsidian";
import type { SettingsContext } from "Settings/bindings";

export function memoryItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin, bindings } = ctx;
	const settings = plugin.settings;
	const enabled = () => settings.memorySettings?.enabled ?? false;

	return [
		{
			type: "group",
			items: [
				{
					name: "Enable memory",
					desc: "Remember facts, preferences, and context across conversations. Requires Embeddings to be enabled for recall.",
					control: {
						type: "toggle",
						key: bindings.bind<boolean>(
							"memory.enabled",
							enabled,
							async (value) => {
								if (!settings.memorySettings) {
									settings.memorySettings = {
										enabled: false,
										extractionTrigger: "manual",
										recallTopK: 5,
										recallAlways: false,
									};
								}
								settings.memorySettings.enabled = value;
								await plugin.saveSettings();
								plugin.initMemoryService();
							},
						),
					},
				},
				{
					name: "Embeddings required",
					desc: "⚠️ Memory recall requires Embeddings to be enabled. Enable it in the Embeddings tab.",
					searchable: false,
					visible: () => enabled() && !settings.ragSettings?.enabled,
				},
			],
		},
		{
			type: "group",
			heading: "Extraction",
			visible: enabled,
			items: [
				{
					name: "Auto-extract at end of chat",
					desc:
						"When enabled, memories are automatically extracted from the conversation " +
						"when you start a new chat. When disabled, use the download button in the " +
						"chat toolbar to extract manually.",
					control: {
						type: "toggle",
						key: bindings.bind<boolean>(
							"memory.autoExtract",
							() => (settings.memorySettings?.extractionTrigger ?? "manual") === "end-of-chat",
							async (value) => {
								settings.memorySettings.extractionTrigger = value ? "end-of-chat" : "manual";
								await plugin.saveSettings();
							},
						),
					},
				},
			],
		},
		{
			type: "group",
			heading: "Recall",
			visible: enabled,
			items: [
				{
					name: "Recalled memories per query",
					desc: "How many memories to retrieve and inject as context before each message (1–10).",
					control: {
						type: "slider",
						key: "memorySettings.recallTopK",
						defaultValue: 5,
						min: 1,
						max: 10,
						step: 1,
					},
				},
			],
		},
	];
}
