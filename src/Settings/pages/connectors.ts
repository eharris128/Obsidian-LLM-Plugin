import { SecretComponent, type SettingDefinitionItem, type SettingGroupItem } from "obsidian";
import type { SettingsContext } from "Settings/bindings";

export function connectorsItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin } = ctx;
	const workspaces = plugin.settings.linearWorkspaces;

	const desc = createFragment((frag) => {
		frag.appendText("Add Linear workspaces with their ");
		frag.createEl("a", { text: "API keys", href: "https://linear.app/settings/account/security" });
		frag.appendText(". Each workspace gets its own MCP server.");
	});

	return [
		{
			type: "list",
			heading: "Linear",
			emptyState: desc,
			addItem: {
				name: "Add Linear workspace",
				action: () => {
					plugin.settings.linearWorkspaces.push({ name: "", apiKey: "" });
					void plugin.saveSettings();
					ctx.update();
				},
			},
			onDelete: (index) => {
				plugin.settings.linearWorkspaces.splice(index, 1);
				void plugin.saveSettings();
				ctx.update();
			},
			items: workspaces.map((ws, index): SettingGroupItem => ({
				name: ws.name || `Workspace ${index + 1}`,
				searchable: false,
				render: (setting) => {
					setting
						.addText((text) => {
							text.setPlaceholder("Workspace name").setValue(ws.name);
							text.onChange((value) => {
								plugin.settings.linearWorkspaces[index].name = value;
								void plugin.saveSettings();
							});
						})
						// The API key is a secret in Obsidian's secret storage; only its name is saved.
						.addComponent((el) =>
							new SecretComponent(plugin.app, el)
								.setValue(ws.apiKeySecret ?? "")
								.onChange((name) => {
									const workspace = plugin.settings.linearWorkspaces[index];
									workspace.apiKeySecret = name ?? undefined;
									workspace.apiKey = name ? plugin.app.secretStorage.getSecret(name) ?? "" : "";
									void plugin.saveSettings();
								}),
						);
				},
			})),
		},
	];
}
