import { Notice, Platform, SettingDefinitionItem, TextComponent } from "obsidian";
import type { SettingsContext } from "Settings/bindings";
import { generateMcpToken } from "mcp/token";

export function mcpItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin, bindings } = ctx;

	if (!Platform.isDesktop) {
		return [
			{
				type: "group",
				items: [
					{
						name: "Desktop only",
						desc: "The MCP server requires a local network listener and is not available on mobile.",
					},
				],
			},
		];
	}

	const mcp = () => plugin.settings.mcpServerSettings;
	const enabled = () => mcp().enabled;

	return [
		{
			type: "group",
			items: [
				{
					name: "Enable MCP server",
					desc:
						"Runs a local MCP (Model Context Protocol) server on 127.0.0.1 so Claude Desktop or another " +
						"MCP client can read and write this vault. Writes (create, edit, move, delete) still require " +
						"your confirmation in a popup, exactly like in-app agent actions.",
					control: {
						type: "toggle",
						key: bindings.bind<boolean>(
							"mcp.enabled",
							enabled,
							async (value) => {
								mcp().enabled = value;
								await plugin.saveSettings();
								await plugin.initMcpServer();
							},
						),
					},
				},
			],
		},
		{
			type: "group",
			heading: "Connection",
			visible: enabled,
			items: [
				{
					name: "Port",
					desc:
						"Port the server listens on (127.0.0.1 only). Restarts the server when changed. " +
						"If the port is already taken (e.g. by another vault's MCP server), the plugin automatically " +
						"tries the next ports up and updates this field to whichever one actually bound.",
					control: {
						type: "number",
						key: bindings.bind<number>(
							"mcp.port",
							() => mcp().port,
							async (port) => {
								mcp().port = port;
								await plugin.saveSettings();
								await plugin.initMcpServer();
								// initMcpServer() may have fallen back to another port; re-render so the field and
								// the config snippet reflect whichever one actually bound.
								if (mcp().port !== port) ctx.update();
							},
						),
						min: 1,
						max: 65535,
						step: 1,
						validate: (value) =>
							Number.isInteger(value) && value >= 1 && value <= 65535
								? undefined
								: "Enter a port between 1 and 65535.",
					},
				},
				{
					name: "Bearer token",
					desc: 'Required on every request as "Authorization: Bearer <token>".',
					render: (setting) => {
						let tokenText: TextComponent | null = null;
						setting
							.addText((text) => {
								tokenText = text;
								text.setValue(mcp().token).setDisabled(true);
								text.inputEl.addClass("llm-mcp-token-field");
							})
							.addButton((btn) => {
								btn.setButtonText("Copy").onClick(async () => {
									await navigator.clipboard.writeText(mcp().token);
									new Notice("Token copied to clipboard.");
								});
							})
							.addButton((btn) => {
								btn.setButtonText("Regenerate").onClick(async () => {
									mcp().token = generateMcpToken();
									await plugin.saveSettings();
									tokenText?.setValue(mcp().token);
									new Notice("Bearer token regenerated. Update any connected MCP clients.");
								});
							});
					},
				},
			],
		},
		{
			type: "group",
			heading: "Claude Desktop setup",
			visible: enabled,
			items: [
				{
					name: "claude_desktop_config.json",
					desc: 'Add this entry to your Claude Desktop config\'s "mcpServers" object, then restart Claude Desktop.',
					render: (setting) => {
						// Built at render time so it reflects the current port and token.
						const snippet = JSON.stringify(
							{
								mcpServers: {
									"obsidian-vault": {
										url: `http://127.0.0.1:${mcp().port}/mcp`,
										headers: { Authorization: `Bearer ${mcp().token}` },
									},
								},
							},
							null,
							2,
						);
						setting.settingEl.addClass("llm-mcp-snippet-setting");
						const pre = setting.settingEl.createEl("pre", { cls: "llm-mcp-config-snippet" });
						pre.createEl("code", { text: snippet });
						setting.addButton((btn) => {
							btn.setButtonText("Copy snippet").onClick(async () => {
								await navigator.clipboard.writeText(snippet);
								new Notice("Config snippet copied to clipboard.");
							});
						});
					},
				},
			],
		},
	];
}
