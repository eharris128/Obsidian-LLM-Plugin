import { browser, expect } from "@wdio/globals";
import "wdio-obsidian-service";
import { PLUGIN_ID } from "./helpers.js";

// Fake keys, planted as plain text the way an older plugin version saved them.
const FAKE = { claude: "sk-ant-e2e-plain", oauth: "oauth-e2e-plain", linear: "lin-e2e-plain", openai: "sk-oa-e2e-plain" };

/** Writes a plain-text data.json (bypassing the plugin's own stripping), then reloads the plugin. */
async function plantAndReload(
	plain: Record<string, unknown>,
	options: { failSecretWrites?: boolean } = {},
) {
	await browser.executeObsidian(
		async ({ app }, id, plain, failSecretWrites) => {
			const plugins = (app as any).plugins;
			const plugin = plugins.plugins[id];
			await plugin.saveData({ ...plugin.settings, secretNames: {}, ...plain });
			const store = (app as any).secretStorage;
			if (failSecretWrites) {
				store.setSecret = () => {
					throw new Error("simulated secret storage failure");
				};
			} else {
				delete store.setSecret; // restore the real method if an earlier test replaced it
			}
			await plugins.disablePlugin(id);
			await plugins.enablePlugin(id);
		},
		PLUGIN_ID,
		plain,
		options.failSecretWrites ?? false,
	);
}

/** What is on disk, in memory and in the secret storage right now. No secret is returned except the fakes above. */
async function snapshot() {
	return browser.executeObsidian(
		async ({ app }, id, fake) => {
			const plugin = (app as any).plugins.plugins[id];
			const raw: string = await app.vault.adapter.read(`${plugin.manifest.dir}/data.json`);
			const data = JSON.parse(raw);
			const store = (app as any).secretStorage;
			const s = plugin.settings;
			return {
				enabled: (app as any).plugins.enabledPlugins.has(id),
				fileHasPlainKey: Object.values(fake).some((v) => raw.includes(v as string)),
				fileNames: data.secretNames ?? null,
				fileLinearSecret: data.linearWorkspaces?.[0]?.apiKeySecret ?? null,
				fileClaudeKey: data.claudeAPIKey ?? null,
				memory: {
					claude: s.claudeAPIKey,
					oauth: s.claudeCodeOAuthToken,
					openai: s.openAIAPIKey,
					linear: s.linearWorkspaces?.[0]?.apiKey ?? null,
				},
				storedByName: { oauth: store.getSecret(data.secretNames?.claudeCodeOAuthToken ?? "") },
				stored: {
					claude: store.getSecret("llm-plugin-claude-api-key"),
					oauth: store.getSecret("llm-plugin-claude-code-oauth-token"),
					linear: store.getSecret("llm-plugin-linear-1"),
					openai: store.getSecret("llm-plugin-openai-api-key"),
				},
			};
		},
		PLUGIN_ID,
		FAKE,
	);
}

async function waitForPlugin() {
	await browser.waitUntil(async () => (await snapshot()).enabled, { timeout: 20000, timeoutMsg: "plugin did not come back after reload" });
}

describe("API keys in Obsidian's secret storage", function () {
	it("has Obsidian's secret storage available", async function () {
		const ok = await browser.executeObsidian(({ app }) => {
			const s = (app as any).secretStorage;
			return !!s && typeof s.getSecret === "function" && typeof s.setSecret === "function";
		});
		expect(ok).toBe(true);
	});

	it("moves plain-text keys out of data.json on load, and the plugin still has them", async function () {
		await plantAndReload({
			claudeAPIKey: FAKE.claude,
			claudeCodeOAuthToken: FAKE.oauth,
			linearWorkspaces: [{ name: "Work", apiKey: FAKE.linear }],
		});
		await waitForPlugin();
		await browser.waitUntil(async () => !!(await snapshot()).fileNames?.claudeAPIKey, {
			timeout: 15000,
			timeoutMsg: "keys were not migrated",
		});

		const s = await snapshot();
		// disk: names only
		expect(s.fileHasPlainKey).toBe(false);
		// (the OAuth token's name may carry a "-2" suffix when this machine's Keychain token was already
		// stored under the default name on startup: an existing different secret is never overwritten)
		expect(s.fileNames?.claudeAPIKey).toBe("llm-plugin-claude-api-key");
		expect(s.fileNames?.claudeCodeOAuthToken).toMatch(/^llm-plugin-claude-code-oauth-token(-\d+)?$/);
		expect(s.fileLinearSecret).toBe("llm-plugin-linear-1");
		// secret storage: the values
		expect(s.stored).toMatchObject({ claude: FAKE.claude, linear: FAKE.linear });
		expect(s.storedByName.oauth).toBe(FAKE.oauth);
		// memory: the plugin can still use them
		expect(s.memory).toMatchObject({ claude: FAKE.claude, oauth: FAKE.oauth, linear: FAKE.linear });
	});

	it("shows a notice saying the keys moved", async function () {
		// a fresh reload with plain keys again, then read the notices before they fade
		await plantAndReload({ claudeAPIKey: FAKE.claude, claudeCodeOAuthToken: FAKE.oauth });
		await waitForPlugin();
		await browser.waitUntil(
			async () => {
				const texts = await browser.$$(".notice").map((n) => n.getText());
				return texts.some((t) => t.includes("secret storage") && t.includes("data.json"));
			},
			{ timeout: 10000, timeoutMsg: "no 'moved into secret storage' notice appeared" },
		);
	});

	it("keeps working after another reload, with nothing in the file", async function () {
		await browser.executeObsidian(async ({ app }, id) => {
			const plugins = (app as any).plugins;
			await plugins.disablePlugin(id);
			await plugins.enablePlugin(id);
		}, PLUGIN_ID);
		await waitForPlugin();
		const s = await snapshot();
		expect(s.fileHasPlainKey).toBe(false);
		expect(s.memory.claude).toBe(FAKE.claude);
		expect(s.memory.oauth).toBe(FAKE.oauth);
	});

	it("shows the key rows as secret pickers (masked, no text box) and clearing one removes the key", async function () {
		// Done inside the page: the settings modal lives in the app's own document.
		const found = await browser.executeObsidian(async ({ app }, id) => {
			const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
			const setting = (app as any).setting;
			setting.open();
			setting.openTabById(id);
			const root = () => activeDocument.querySelector(".mod-settings") as HTMLElement;
			const byName = (name: string) =>
				Array.from(root().querySelectorAll(".setting-item")).find(
					(el) => el.querySelector(".setting-item-name")?.textContent?.trim() === name,
				) as HTMLElement | undefined;
			await wait(800);
			(byName("Model providers") as HTMLElement).click();
			await wait(800);
			const row = byName("Claude API key");
			if (!row) return { ok: false as const, why: "Claude API key row not found" };
			return {
				ok: true as const,
				masked: !!row.querySelector(".setting-secret-value .setting-password"),
				textInput: !!row.querySelector("input[type=password]"),
				button: !!row.querySelector("button"),
				classes: Array.from(row.querySelectorAll("[class]")).map((e) => (e as HTMLElement).className).filter((c) => typeof c === "string"),
			};
		}, PLUGIN_ID);

		if (!found.ok) throw new Error(found.why);
		// a secret picker: masked value + button, and no password text input
		expect(found.masked).toBe(true);
		expect(found.textInput).toBe(false);
		expect(found.button).toBe(true);

		// clear it with the × on the picker
		await browser.executeObsidian(({ app }) => {
			const row = Array.from(activeDocument.querySelectorAll(".mod-settings .setting-item")).find(
				(el) => el.querySelector(".setting-item-name")?.textContent?.trim() === "Claude API key",
			) as HTMLElement;
			(row.querySelector(".setting-secret-value .setting-hotkey-icon") as HTMLElement).click();
		});
		await browser.waitUntil(async () => (await snapshot()).memory.claude === "", {
			timeout: 10000,
			timeoutMsg: "clearing the secret did not empty the key in memory",
		});
		const after = await snapshot();
		expect(after.fileNames?.claudeAPIKey).toBeUndefined();
		expect(after.fileClaudeKey).toBe("");
		// the OAuth token is a separate setting and is untouched
		expect(after.memory.oauth).toBe(FAKE.oauth);

		await browser.executeObsidian(({ app }) => (app as any).setting.close());
	});

	it("loses nothing and still loads when the secret storage can't be written", async function () {
		await plantAndReload({ openAIAPIKey: FAKE.openai }, { failSecretWrites: true });
		await waitForPlugin();
		const s = await snapshot();
		expect(s.enabled).toBe(true);
		// the migration failed, so the key stays as plain text (not lost) and is usable
		expect(s.fileNames?.openAIAPIKey).toBeUndefined();
		expect(s.memory.openai).toBe(FAKE.openai);
		expect(s.fileHasPlainKey).toBe(true);
		// put the real secret storage back for anything that runs after this
		await plantAndReload({});
	});
});
