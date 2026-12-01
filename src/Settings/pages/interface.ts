import type { SettingDefinitionItem, SettingGroupItem, ToggleComponent } from "obsidian";
import type { SettingsContext } from "Settings/bindings";
import { ChatModal2 } from "Plugin/Modal/ChatModal2";

export function interfaceItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin, fab, bindings } = ctx;
	const settings = plugin.settings;

	return [
		{
			type: "group",
			items: [
				{
					name: "Floating Action Button (FAB)",
					desc: "Show the floating action button for quick access to the chat.",
					control: {
						type: "toggle",
						key: bindings.bind<boolean>(
							"interface.showFAB",
							() => settings.showFAB,
							async (value) => {
								fab.removeFab();
								settings.showFAB = value;
								await plugin.saveSettings();
								if (value) fab.regenerateFAB();
							},
						),
					},
				},
				{
					name: "Ask AI in status bar",
					desc: "Shows an 'Ask AI' button in the status bar that opens the chat popover.",
					control: {
						type: "toggle",
						key: bindings.bind<boolean>(
							"interface.showStatusBarButton",
							() => settings.showStatusBarButton,
							async (value) => {
								settings.showStatusBarButton = value;
								await plugin.saveSettings();
								if (value) {
									plugin.statusBarButton.generate();
									plugin.recentChatsButton.generate();
								} else {
									plugin.statusBarButton.remove();
									plugin.recentChatsButton.remove();
								}
							},
						),
					},
				},
				{
					name: "Ribbon icon",
					desc: "Show the 'Ask a question' icon in the ribbon bar.",
					control: {
						type: "toggle",
						key: bindings.bind<boolean>(
							"interface.showRibbonIcon",
							() => settings.showRibbonIcon,
							async (value) => {
								settings.showRibbonIcon = value;
								await plugin.saveSettings();
								if (value && !plugin.ribbonIconEl) {
									plugin.ribbonIconEl = plugin.addRibbonIcon("bot", "Ask a question", () => {
										new ChatModal2(plugin).open();
									});
								} else if (!value && plugin.ribbonIconEl) {
									plugin.ribbonIconEl.remove();
									plugin.ribbonIconEl = null;
								}
							},
						),
					},
				},
				{
					name: "Assistant logo",
					desc: "Show the assistant logo icon next to each AI response.",
					control: { type: "toggle", key: "showAssistantLogo" },
				},
				{
					name: "Obsidian Agent icon",
					desc: "Show the Obsidian Agent icon at the bottom of the last message. When enabled, the assistant logo is hidden for agent responses.",
					control: { type: "toggle", key: "showAgentBrandIcon" },
				},
				eggRow(ctx),
			],
		},
	];
}

/** Easter egg — passphrase field is always visible; the toggle only works once it's correct. */
function eggRow(ctx: SettingsContext): SettingGroupItem {
	const { plugin } = ctx;
	return {
		name: "Custom loading animation",
		desc: "Replace the default thinking animation with a special one.",
		render: (setting) => {
			const alreadyUnlocked = plugin.settings.useSpecialAnimation;
			let toggleComponent!: ToggleComponent;
			setting
				.addText((text) => {
					text.setPlaceholder("Passphrase").inputEl.addClass("llm-egg-passphrase");
					text.inputEl.type = "password";
					if (alreadyUnlocked) text.setValue("frontier");
					text.onChange((value) => {
						const correct = value.trim() === "frontier";
						toggleComponent.setDisabled(!correct);
						if (!correct && plugin.settings.useSpecialAnimation) {
							plugin.settings.useSpecialAnimation = false;
							toggleComponent.setValue(false);
							void plugin.saveSettings();
						}
					});
				})
				.addToggle((toggle) => {
					toggleComponent = toggle;
					toggle
						.setValue(plugin.settings.useSpecialAnimation)
						.setDisabled(!alreadyUnlocked)
						.onChange(async (value) => {
							plugin.settings.useSpecialAnimation = value;
							await plugin.saveSettings();
						});
				});
		},
	};
}
