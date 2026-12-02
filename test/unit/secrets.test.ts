// Unit tests for moving API keys into Obsidian's secret storage (src/services/Secrets.ts).
// No Obsidian needed:  npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	freeSecretId,
	migratePlaintextSecrets,
	resolveSecrets,
	setSecretName,
	setWorkspaceSecret,
	storeCredential,
	withoutSecretValues,
	type SecretBearingSettings,
	type SecretStore,
} from "services/Secrets";

/** An in-memory secret store. `failOn` makes writes to those names throw. */
function store(initial: Record<string, string> = {}, failOn: string[] = []): SecretStore & { data: Map<string, string> } {
	const data = new Map(Object.entries(initial));
	return {
		data,
		getSecret: (id) => data.get(id) ?? null,
		setSecret: (id, secret) => {
			if (failOn.includes(id)) throw new Error("write failed");
			data.set(id, secret);
		},
	};
}

function settings(over: Partial<SecretBearingSettings> = {}): SecretBearingSettings {
	return {
		claudeAPIKey: "", openAIAPIKey: "", geminiAPIKey: "", mistralAPIKey: "", claudeCodeOAuthToken: "",
		secretNames: {}, linearWorkspaces: [], ...over,
	};
}

test("plain-text keys are moved into secrets and recorded by name", () => {
	const s = settings({ claudeAPIKey: "sk-ant-1", claudeCodeOAuthToken: "oauth-1" });
	const st = store();
	assert.equal(migratePlaintextSecrets(s, st), 2);
	assert.deepEqual(s.secretNames, { claudeAPIKey: "llm-plugin-claude-api-key", claudeCodeOAuthToken: "llm-plugin-claude-code-oauth-token" });
	assert.equal(st.getSecret("llm-plugin-claude-api-key"), "sk-ant-1");
	assert.equal(st.getSecret("llm-plugin-claude-code-oauth-token"), "oauth-1");
	assert.equal(st.data.has("llm-plugin-openai-api-key"), false, "empty credentials are not stored");
});

test("migration is idempotent and leaves keys that already have a secret alone", () => {
	const s = settings({ openAIAPIKey: "sk-oa", secretNames: { claudeAPIKey: "my-claude-key" }, claudeAPIKey: "typed-later" });
	const st = store({ "my-claude-key": "from-secret" });
	assert.equal(migratePlaintextSecrets(s, st), 1, "only the OpenAI key had no secret");
	assert.equal(migratePlaintextSecrets(s, st), 0, "nothing left to move");
	assert.equal(st.getSecret("my-claude-key"), "from-secret", "an existing secret is never overwritten");
});

test("a different value in the default secret name gets a new name instead of overwriting", () => {
	const st = store({ "llm-plugin-openai-api-key": "someone-elses-key" });
	assert.equal(freeSecretId(st, "llm-plugin-openai-api-key", "mine"), "llm-plugin-openai-api-key-2");
	assert.equal(freeSecretId(st, "llm-plugin-openai-api-key", "someone-elses-key"), "llm-plugin-openai-api-key", "the same value is reused");
	const s = settings({ openAIAPIKey: "mine" });
	migratePlaintextSecrets(s, st);
	assert.equal(s.secretNames.openAIAPIKey, "llm-plugin-openai-api-key-2");
	assert.equal(st.getSecret("llm-plugin-openai-api-key"), "someone-elses-key");
	assert.equal(st.getSecret("llm-plugin-openai-api-key-2"), "mine");
});

test("a key whose secret could not be written stays as plain text and is still saved", () => {
	const s = settings({ claudeAPIKey: "sk-ant-1", openAIAPIKey: "sk-oa" });
	const st = store({}, ["llm-plugin-claude-api-key"]);
	assert.equal(migratePlaintextSecrets(s, st), 1);
	assert.equal(s.secretNames.claudeAPIKey, undefined);
	const saved = withoutSecretValues(s);
	assert.equal(saved.claudeAPIKey, "sk-ant-1", "not lost: it has no secret yet");
	assert.equal(saved.openAIAPIKey, "", "the migrated one is blanked");
});

test("the saved copy never contains a key that has a secret, and the original is untouched", () => {
	const s = settings({ claudeAPIKey: "sk-ant-1", mistralAPIKey: "sk-m", secretNames: { claudeAPIKey: "c", mistralAPIKey: "m" } });
	const saved = withoutSecretValues(s);
	assert.equal(saved.claudeAPIKey, "");
	assert.equal(saved.mistralAPIKey, "");
	assert.deepEqual(saved.secretNames, { claudeAPIKey: "c", mistralAPIKey: "m" }, "names are kept");
	assert.equal(s.claudeAPIKey, "sk-ant-1", "the in-memory value is not changed");
});

test("keys are filled from secrets, and a secret with no value on this device gives an empty key", () => {
	const s = settings({ secretNames: { claudeAPIKey: "claude", openAIAPIKey: "missing-here" } });
	resolveSecrets(s, store({ claude: "sk-ant-9" }));
	assert.equal(s.claudeAPIKey, "sk-ant-9");
	assert.equal(s.openAIAPIKey, "");
	assert.equal(s.geminiAPIKey, "", "no secret name: left as it was");
});

test("Linear workspace keys follow the same rules", () => {
	const s = settings({ linearWorkspaces: [{ name: "Work", apiKey: "lin_1" }, { name: "Home", apiKey: "" }, { name: "Side", apiKey: "lin_3" }] });
	const st = store();
	assert.equal(migratePlaintextSecrets(s, st), 2);
	assert.deepEqual(s.linearWorkspaces.map((w) => w.apiKeySecret), ["llm-plugin-linear-1", undefined, "llm-plugin-linear-3"]);
	const saved = withoutSecretValues(s);
	assert.deepEqual(saved.linearWorkspaces.map((w) => w.apiKey), ["", "", ""]);
	assert.equal(s.linearWorkspaces[0].apiKey, "lin_1", "in-memory value kept");
	// a fresh load: names only, values come from the store
	const loaded = settings({ linearWorkspaces: saved.linearWorkspaces });
	resolveSecrets(loaded, st);
	assert.deepEqual(loaded.linearWorkspaces.map((w) => w.apiKey), ["lin_1", "", "lin_3"]);
});

test("a full round trip: migrate, save, reload", () => {
	const st = store();
	const live = settings({ claudeAPIKey: "sk-ant-1", geminiAPIKey: "g-1", linearWorkspaces: [{ name: "W", apiKey: "lin" }] });
	migratePlaintextSecrets(live, st);
	const onDisk = JSON.parse(JSON.stringify(withoutSecretValues(live)));
	assert.ok(!JSON.stringify(onDisk).includes("sk-ant-1") && !JSON.stringify(onDisk).includes("g-1") && !JSON.stringify(onDisk).includes("lin\""), "no key text in data.json");
	resolveSecrets(onDisk, st);
	assert.equal(onDisk.claudeAPIKey, "sk-ant-1");
	assert.equal(onDisk.geminiAPIKey, "g-1");
	assert.equal(onDisk.linearWorkspaces[0].apiKey, "lin");
});

test("storeCredential fills an empty chosen secret, or one that already holds the value", () => {
	const st = store({ "my-empty": "" });
	const s = settings({ secretNames: { claudeCodeOAuthToken: "my-empty" } });
	assert.equal(storeCredential(s, st, "claudeCodeOAuthToken", "tok"), "my-empty");
	assert.equal(st.getSecret("my-empty"), "tok");
	assert.equal(s.claudeCodeOAuthToken, "tok");
	assert.equal(storeCredential(s, st, "claudeCodeOAuthToken", "tok"), "my-empty", "same value: nothing to change");

	const named = settings({ secretNames: { claudeCodeOAuthToken: "not-yet-created" } });
	assert.equal(storeCredential(named, store(), "claudeCodeOAuthToken", "tok"), "not-yet-created", "a chosen name with no secret yet is created");
});

test("storeCredential never overwrites a secret the user chose that holds something else", () => {
	const st = store({ "work-claude-token": "shared-with-another-plugin" });
	const s = settings({ secretNames: { claudeCodeOAuthToken: "work-claude-token" } });
	const id = storeCredential(s, st, "claudeCodeOAuthToken", "keychain-token");
	assert.equal(st.getSecret("work-claude-token"), "shared-with-another-plugin", "left alone");
	assert.equal(id, "llm-plugin-claude-code-oauth-token", "the plugin's own secret is used instead");
	assert.equal(st.getSecret(id), "keychain-token");
	assert.equal(s.secretNames.claudeCodeOAuthToken, id, "and the setting points at it");
	assert.equal(withoutSecretValues(s).claudeCodeOAuthToken, "", "never written to data.json");
});

test("storeCredential propagates a storage failure so the caller can handle it", () => {
	const s = settings();
	assert.throws(() => storeCredential(s, store({}, ["llm-plugin-claude-api-key"]), "claudeAPIKey", "sk"), /write failed/);
	assert.equal(s.secretNames.claudeAPIKey, undefined, "nothing was recorded");
	assert.equal(s.claudeAPIKey, "", "and the in-memory key was not set");
});

test("setSecretName points at a secret, and clearing it also empties the in-memory key", () => {
	const st = store({ mine: "sk-mine" });
	const s = settings({ claudeAPIKey: "old-in-memory" });
	setSecretName(s, st, "claudeAPIKey", "mine");
	assert.equal(s.secretNames.claudeAPIKey, "mine");
	assert.equal(s.claudeAPIKey, "sk-mine");
	setSecretName(s, st, "claudeAPIKey", "no-value-here");
	assert.equal(s.claudeAPIKey, "", "a secret with no value on this device gives an empty key");
	setSecretName(s, st, "claudeAPIKey", null);
	assert.equal(s.secretNames.claudeAPIKey, undefined, "the name is removed");
	assert.equal(s.claudeAPIKey, "", "so a removed key stops being used at once");
	setSecretName(s, st, "claudeAPIKey", "");
	assert.equal(s.secretNames.claudeAPIKey, undefined, "an empty name clears too");
});

test("a Linear workspace's secret can be set and cleared", () => {
	const st = store({ lin: "lin_key" });
	const w = { name: "W", apiKey: "" };
	setWorkspaceSecret(w, st, "lin");
	assert.deepEqual(w, { name: "W", apiKey: "lin_key", apiKeySecret: "lin" });
	setWorkspaceSecret(w, st, null);
	assert.deepEqual(w, { name: "W", apiKey: "", apiKeySecret: undefined });
});
