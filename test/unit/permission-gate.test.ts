import assert from "node:assert/strict";
import { test } from "node:test";
import { effectivePermissionMode, getToolTier } from "../../src/Plugin/ObsidianAgent/ToolSupportTier";
import {
	PERMISSION_MODES,
	changedMeaning,
	decide,
	isInsideFolder,
	normalizeMode,
	vaultPathViolation,
	verdictForCall,
} from "../../src/services/PermissionGate";

test("each mode decides each kind of call as the app's table says", () => {
	const table: Record<string, [string, string, string]> = {
		//               read   write    danger
		manual: ["run", "ask", "ask"],
		"accept-edits": ["run", "run", "ask"],
		plan: ["run", "refuse", "refuse"],
		bypass: ["run", "run", "run"],
	};
	for (const mode of PERMISSION_MODES) {
		const [read, write, danger] = table[mode];
		assert.equal(decide(mode, { risk: "safe" }).action, read, `${mode} read`);
		assert.equal(decide(mode, { risk: "write" }).action, write, `${mode} write`);
		assert.equal(decide(mode, { risk: "danger" }).action, danger, `${mode} danger`);
	}
});

test("a refusal in Plan says why", () => {
	const verdict = decide("plan", { risk: "write" });
	assert.equal(verdict.action, "refuse");
	assert.match(verdict.action === "refuse" ? verdict.reason : "", /Plan mode/);
});

test("reading outside the vault asks in every mode but Bypass", () => {
	for (const mode of ["manual", "accept-edits", "plan"] as const) assert.equal(decide(mode, { risk: "safe", outsideVault: true }).action, "ask", mode);
	assert.equal(decide("bypass", { risk: "safe", outsideVault: true }).action, "run");
	assert.equal(decide("manual", { risk: "safe", outsideVault: false }).action, "run");
});

test("saved modes from older versions map to current ones", () => {
	assert.equal(normalizeMode("ask"), "manual");
	assert.equal(normalizeMode("ask-everything"), "manual");
	assert.equal(normalizeMode("read-only"), "plan");
	assert.equal(normalizeMode("auto-approve"), "accept-edits");
	assert.equal(normalizeMode("accept-edits"), "accept-edits");
	assert.equal(normalizeMode("plan"), "plan");
	assert.equal(normalizeMode("bypass"), "manual", "bypass is never a saved or starting mode");
	assert.equal(normalizeMode(undefined), "manual");
	assert.equal(normalizeMode(42), "manual");
	assert.equal(changedMeaning("auto-approve"), true);
	assert.equal(changedMeaning("ask-everything"), true);
	assert.equal(changedMeaning("ask"), false);
	assert.equal(changedMeaning("read-only"), false);
});

test("hard limit: no paths outside the vault", () => {
	for (const path of ["/etc/passwd", "C:\\Users\\me\\x.md", "C:/x", "\\\\server\\share", "../secret.md", "Notes/../../x.md", "a/..", "..\\x"]) {
		assert.ok(vaultPathViolation({ path }, ".obsidian"), path);
	}
	for (const path of ["Notes/meeting.md", "a..b/c.md", "./Notes/x.md", "Projects/.hidden-not-config/x.md", ""]) {
		assert.equal(vaultPathViolation({ path }, ".obsidian"), null, path);
	}
});

test("hard limit: never the settings folder, however it is written", () => {
	for (const path of [".obsidian/plugins/x/data.json", ".OBSIDIAN/app.json", "./.obsidian/x", ".obsidian\\x", "//.obsidian/x".slice(1), ".obsidian"]) {
		// a leading slash makes it absolute, which is refused anyway
		assert.ok(vaultPathViolation({ path }, ".obsidian"), path);
	}
	// the vault's own name for it, when it isn't .obsidian
	assert.ok(vaultPathViolation({ path: ".config/x" }, ".config"));
	assert.equal(vaultPathViolation({ path: ".obsidian/x" }, ".config") !== null, false, "only the configured folder is special");
	// a similarly named folder further down is fine
	assert.equal(vaultPathViolation({ path: "Notes/.obsidian-notes/x.md" }, ".obsidian"), null);
	assert.equal(vaultPathViolation({ path: "Notes/.obsidian/x.md" }, ".obsidian"), null);
});

test("every vault path input is checked, not just `path`", () => {
	assert.ok(vaultPathViolation({ folder: "../x" }, ".obsidian"));
	assert.ok(vaultPathViolation({ exclude_folder: ".obsidian" }, ".obsidian"));
	assert.equal(vaultPathViolation({ query: "../x", content: "/etc/passwd" }, ".obsidian"), null, "text that merely looks like a path is not a path input");
});

test("inside-the-vault check: same folder or below, not a sibling with the same prefix", () => {
	assert.equal(isInsideFolder("/Users/me/Vault", "/Users/me/Vault"), true);
	assert.equal(isInsideFolder("/Users/me/Vault", "/Users/me/Vault/Notes/a.md"), true);
	assert.equal(isInsideFolder("/Users/me/Vault/", "/Users/me/Vault/x"), true);
	assert.equal(isInsideFolder("/Users/me/Vault", "/Users/me/Vault2/a.md"), false);
	assert.equal(isInsideFolder("/Users/me/Vault", "/Users/me/.ssh/id_rsa"), false);
	assert.equal(isInsideFolder("C:\\Vault", "c:\\vault\\Notes\\a.md"), true);
});

test("tier 2 models never run edits unasked; OpenAI is tier 1", () => {
	assert.equal(effectivePermissionMode("accept-edits", "tier2"), "manual");
	assert.equal(effectivePermissionMode("bypass", "tier2"), "manual");
	assert.equal(effectivePermissionMode("plan", "tier2"), "plan");
	assert.equal(effectivePermissionMode("manual", "tier2"), "manual");
	assert.equal(effectivePermissionMode("accept-edits", "tier1"), "accept-edits");
	for (const provider of ["claude", "openAI", "mistral", "gemini"]) assert.equal(getToolTier(provider, "any-model"), "tier1", provider);
	assert.equal(getToolTier("ollama", "unknown-model"), "tier2");
	assert.equal(getToolTier("ollama", "qwen2.5:14b"), "tier1");
});

test("hard limits come first in every mode, Bypass included; otherwise the mode decides", () => {
	const base = { risk: "write" as const, outsideVault: false, configDir: ".obsidian" };
	for (const mode of PERMISSION_MODES) {
		for (const path of [".obsidian/app.json", "../x.md", "/etc/hosts"]) {
			assert.equal(verdictForCall(mode, { ...base, input: { path } }).action, "block", `${mode} ${path}`);
		}
	}
	assert.equal(verdictForCall("bypass", { ...base, input: { path: "Notes/a.md" } }).action, "run");
	assert.equal(verdictForCall("manual", { ...base, input: { path: "Notes/a.md" } }).action, "ask");
	assert.equal(verdictForCall("plan", { ...base, input: { path: "Notes/a.md" } }).action, "refuse");
	// a blocked path is blocked even for a read
	assert.equal(verdictForCall("manual", { ...base, risk: "safe", input: { path: ".obsidian/app.json" } }).action, "block");
});

test("Windows spellings of the settings folder are blocked: trailing dots and spaces, 8.3 short name", () => {
	for (const path of [".obsidian./app.json", ".obsidian /app.json", ".obsidian../x", "OBSIDI~1/app.json", "obsidi~2\\x", ".OBSIDIAN. /x"]) {
		assert.ok(vaultPathViolation({ path }, ".obsidian"), path);
	}
	for (const path of ["Notes/obsidian.md", "OBSIDIAN-notes/x.md", "obsidi~/x", "...", "Notes/.../x.md".replace("/.../", "/a/")]) {
		assert.equal(vaultPathViolation({ path }, ".obsidian"), null, path);
	}
});

test("folder comparison ignores case where the file system does, and not on Linux", () => {
	assert.equal(isInsideFolder("/home/me/Vault", "/home/me/vault/x", true), true);
	assert.equal(isInsideFolder("/home/me/Vault", "/home/me/vault/x", false), false);
	assert.equal(isInsideFolder("/home/me/Vault", "/home/me/Vault/x", false), true);
});
