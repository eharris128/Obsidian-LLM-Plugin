// Unit tests for moving API keys into Obsidian's secret storage (src/services/Secrets.ts).
// No Obsidian needed:  npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	freeSecretId,
	migratePlaintextSecrets,
	resolveSecrets,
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

test("storeCredential saves a value, reusing the name the user already chose", () => {
	const st = store({ "my-oauth": "old" });
	const s = settings({ secretNames: { claudeCodeOAuthToken: "my-oauth" } });
	storeCredential(s, st, "claudeCodeOAuthToken", "new-token");
	assert.equal(st.getSecret("my-oauth"), "new-token", "the chosen secret is updated");
	assert.equal(s.claudeCodeOAuthToken, "new-token");
	assert.equal(s.secretNames.claudeCodeOAuthToken, "my-oauth");

	const fresh = settings();
	storeCredential(fresh, st, "claudeAPIKey", "sk-1");
	assert.equal(fresh.secretNames.claudeAPIKey, "llm-plugin-claude-api-key");
	assert.equal(st.getSecret("llm-plugin-claude-api-key"), "sk-1");
	assert.equal(withoutSecretValues(fresh).claudeAPIKey, "", "and it is not written to data.json");
});
