import { Notice, SettingDefinitionItem } from "obsidian";
import type { SettingsContext } from "Settings/bindings";

export function chatItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin, bindings } = ctx;
	const settings = plugin.settings;
	const historyOn = () => settings.chatHistoryEnabled;

	return [
		{
			type: "group",
			items: [
				{
					name: "Enable file context",
					desc: "Allow models to access vault files. When disabled, models will not have access to any files from your vault.",
					control: { type: "toggle", key: "enableFileContext" },
				},
			],
		},
		{
			type: "group",
			heading: "History",
			items: [
				{
					name: "Save chats as markdown files",
					desc: "Store each conversation as a .md file in your vault. Enables Obsidian search, tags, and backlinks on your chat history.",
					control: { type: "toggle", key: "chatHistoryEnabled" },
				},
				{
					name: "Reset legacy chat history",
					desc: "Clears the old in-settings chat history only. Your saved markdown chat files in your vault are not affected.",
					visible: () => !historyOn(),
					render: (setting) => {
						setting.addButton((button) => {
							button.setButtonText("Reset history").setDestructive();
							button.onClick(() => plugin.history.reset());
						});
					},
				},
				{
					name: "New chat file location",
					desc: "New chat files will be placed here.",
					visible: historyOn,
					// A text control, not a folder picker: the default ("LLM Chats") often doesn't exist yet,
					// and the vault creates the folder when the first chat is saved.
					control: {
						type: "text",
						key: bindings.bind<string>(
							"chat.historyFolder",
							() => settings.chatHistoryFolder,
							async (value) => {
								settings.chatHistoryFolder = value.trim() || "LLM Chats";
								await plugin.saveSettings();
							},
						),
						placeholder: "LLM Chats",
					},
				},
				{
					name: "Migrate existing history",
					desc: `You have ${settings.promptHistory.length} saved conversation(s) in the old format. Click to convert them to markdown files.`,
					visible: () => historyOn() && !settings.chatHistoryMigrated && settings.promptHistory.length > 0,
					render: (setting) => {
						setting.addButton((button) => {
							button.setButtonText("Migrate now").setCta();
							button.onClick(async () => {
								button.setButtonText("Migrating…").setDisabled(true);
								await plugin.chatHistory.migrate(settings.promptHistory);
								settings.chatHistoryMigrated = true;
								await plugin.saveSettings();
								new Notice("✓ Legacy history has been migrated.");
								ctx.refresh();
							});
						});
					},
				},
			],
		},
	];
}
