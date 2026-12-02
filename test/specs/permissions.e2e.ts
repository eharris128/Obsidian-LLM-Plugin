import { browser, expect } from "@wdio/globals";
import "wdio-obsidian-service";
import { PLUGIN_ID, TAB_VIEW_TYPE } from "./helpers.js";

async function reloadPlugin() {
	await browser.executeObsidian(async ({ app }, id) => {
		const plugins = (app as any).plugins;
		await plugins.disablePlugin(id);
		await plugins.enablePlugin(id);
	}, PLUGIN_ID);
}

describe("agent permission modes", function () {
	it("converts the modes older versions saved", async function () {
		await browser.executeObsidian(async ({ app }, id) => {
			const plugin = (app as any).plugins.plugins[id];
			const settings = plugin.settings;
			await plugin.saveData({
				...settings,
				modalSettings: { ...settings.modalSettings, agentSettings: { permissionMode: "auto-approve" } },
				widgetSettings: { ...settings.widgetSettings, agentSettings: { permissionMode: "read-only" } },
				fabSettings: { ...settings.fabSettings, agentSettings: { permissionMode: "ask" } },
			});
		}, PLUGIN_ID);
		await reloadPlugin();
		await browser.waitUntil(async () => browser.executeObsidian(({ app }, id) => !!(app as any).plugins.plugins[id]?.settings, PLUGIN_ID), { timeout: 15000 });
		const modes = await browser.executeObsidian(({ app }, id) => {
			const s = (app as any).plugins.plugins[id].settings;
			return [s.modalSettings.agentSettings.permissionMode, s.widgetSettings.agentSettings.permissionMode, s.fabSettings.agentSettings.permissionMode];
		}, PLUGIN_ID);
		expect(modes).toEqual(["accept-edits", "plan", "manual"]);
	});

	it("shows a per-chat mode picker with the four modes, and each tab keeps its own", async function () {
		await browser.executeObsidian(({ app }, viewType) => app.workspace.detachLeavesOfType(viewType), TAB_VIEW_TYPE);
		// the starting mode comes from settings: Plan (set by the first test) is what a new tab opens in
		const starting = await browser.executeObsidian(({ app }, id) => {
			const s = (app as any).plugins.plugins[id].settings;
			s.widgetSettings.agentSettings = { permissionMode: "manual" };
			return s.widgetSettings.agentSettings.permissionMode;
		}, PLUGIN_ID);
		expect(starting).toBe("manual");
		await browser.executeObsidianCommand(`${PLUGIN_ID}:open-LLM-widget-tab`);
		await browser.executeObsidianCommand(`${PLUGIN_ID}:new-chat-widget`);

		const result = await browser.executeObsidian(async ({ app }, viewType) => {
			const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
			// macOS uses native menus, which aren't in the page; use the page's own menu so the test can read it.
			(app.vault as unknown as { setConfig(key: string, value: unknown): void }).setConfig("nativeMenus", false);
			await wait(500);
			const leaves = app.workspace.getLeavesOfType(viewType);
			const buttons = leaves.map((l) => (l.view.containerEl as HTMLElement).querySelector<HTMLElement>(".llm-permission-button"));
			const label = (b: HTMLElement | null) => b?.textContent?.trim() ?? null;
			const before = buttons.map(label);

			// open the menu on the first tab's picker and read its items
			buttons[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 10, clientY: 10 }));
			await wait(200);
			const items = Array.from(activeDocument.querySelectorAll(".menu .menu-item-title")).map((e) => e.textContent ?? "");
			// choose Plan
			const plan = Array.from(activeDocument.querySelectorAll<HTMLElement>(".menu .menu-item")).find((e) => /^Plan/.test(e.textContent ?? ""));
			plan?.click();
			await wait(300);
			const afterPlan = buttons.map(label);
			// Showing a different conversation in the tab puts it back in the starting mode.
			(leaves[0].view as unknown as { chatContainer: { resetMessages(): void } }).chatContainer.resetMessages();
			await wait(200);
			return { count: leaves.length, before, after: afterPlan, afterSwitch: buttons.map(label), items };
		}, TAB_VIEW_TYPE);

		expect(result.count).toBe(2);
		expect(result.before).toEqual(["Manual", "Manual"]);
		expect(result.items.map((t) => t.split(":")[0])).toEqual(["Manual", "Accept edits", "Plan", "Bypass"]);
		expect(result.after).toEqual(["Plan", "Manual"]);
		expect(result.afterSwitch).toEqual(["Manual", "Manual"]);
	});
});
