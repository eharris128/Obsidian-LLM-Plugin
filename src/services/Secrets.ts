// Keeps API keys and tokens out of data.json by storing them in Obsidian's secret storage
// (`app.secretStorage`, Obsidian 1.11.4+).
//
// The settings object still carries each key as a plain string, because many places read it. That
// value lives in memory only: it is filled from the secret storage when settings load, and it is
// left out when settings are saved. What data.json keeps is the *name* of the secret. The name is
// also what Obsidian's secret picker in the settings stores, so a key can be shared with other
// plugins.
//
// This module has no Obsidian imports, so it can be unit tested.

export interface SecretStore {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

/** The credentials that are held on the settings object, and the secret name each one is migrated to. */
export const CREDENTIALS = [
	{ field: "claudeAPIKey", defaultId: "llm-plugin-claude-api-key" },
	{ field: "openAIAPIKey", defaultId: "llm-plugin-openai-api-key" },
	{ field: "geminiAPIKey", defaultId: "llm-plugin-gemini-api-key" },
	{ field: "mistralAPIKey", defaultId: "llm-plugin-mistral-api-key" },
	{ field: "claudeCodeOAuthToken", defaultId: "llm-plugin-claude-code-oauth-token" },
] as const;

export type CredentialField = (typeof CREDENTIALS)[number]["field"];

export interface LinearWorkspace {
	name: string;
	/** In memory only once the key has a secret; see `apiKeySecret`. */
	apiKey: string;
	/** The name of the secret that holds this workspace's API key. */
	apiKeySecret?: string;
}

/** The part of the plugin settings this module reads and writes. */
export interface SecretBearingSettings {
	claudeAPIKey: string;
	openAIAPIKey: string;
	geminiAPIKey: string;
	mistralAPIKey: string;
	claudeCodeOAuthToken: string;
	/** For each credential, the name of the secret that holds it. */
	secretNames: Partial<Record<CredentialField, string>>;
	linearWorkspaces: LinearWorkspace[];
}

/** A secret name that is free to write `value` into: unused, or already holding the same value. */
export function freeSecretId(store: SecretStore, wanted: string, value: string): string {
	for (let n = 1; n <= 99; n++) {
		const id = n === 1 ? wanted : `${wanted}-${n}`;
		const existing = store.getSecret(id);
		if (existing === null || existing === value) return id;
	}
	throw new Error(`No free secret name starting with ${wanted}`);
}

/**
 * Moves keys that are still stored as plain text into the secret storage and records their names.
 * A key is only marked as moved after its secret was written, so a failure leaves it in place and
 * nothing is lost. Returns how many were moved.
 */
export function migratePlaintextSecrets(settings: SecretBearingSettings, store: SecretStore): number {
	let moved = 0;

	for (const { field, defaultId } of CREDENTIALS) {
		const value = settings[field];
		if (!value || settings.secretNames[field]) continue;
		try {
			const id = freeSecretId(store, defaultId, value);
			store.setSecret(id, value);
			settings.secretNames[field] = id;
			moved++;
		} catch {
			/* leave it as plain text; the next load tries again */
		}
	}

	settings.linearWorkspaces.forEach((workspace, index) => {
		if (!workspace.apiKey || workspace.apiKeySecret) return;
		try {
			const id = freeSecretId(store, `llm-plugin-linear-${index + 1}`, workspace.apiKey);
			store.setSecret(id, workspace.apiKey);
			workspace.apiKeySecret = id;
			moved++;
		} catch {
			/* leave it as plain text */
		}
	});

	return moved;
}

/**
 * Saves a credential the plugin obtained itself (for example from the macOS Keychain) into the
 * secret storage and points the setting at it. An existing secret name is reused (and updated),
 * so a name the user chose in the settings keeps working.
 */
export function storeCredential(
	settings: SecretBearingSettings,
	store: SecretStore,
	field: CredentialField,
	value: string,
): void {
	const defaultId = CREDENTIALS.find((c) => c.field === field)?.defaultId ?? `llm-plugin-${field.toLowerCase()}`;
	const id = settings.secretNames[field] ?? freeSecretId(store, defaultId, value);
	store.setSecret(id, value);
	settings.secretNames[field] = id;
	settings[field] = value;
}

/** Fills the in-memory keys from the secrets they point at (an empty string if the secret has no value here). */
export function resolveSecrets(settings: SecretBearingSettings, store: SecretStore): void {
	for (const { field } of CREDENTIALS) {
		const id = settings.secretNames[field];
		if (id) settings[field] = store.getSecret(id) ?? "";
	}
	for (const workspace of settings.linearWorkspaces) {
		if (workspace.apiKeySecret) workspace.apiKey = store.getSecret(workspace.apiKeySecret) ?? "";
	}
}

/**
 * A copy of the settings that is safe to write to data.json: every key that has a secret is
 * blanked. A key that has no secret yet (a migration that failed) is kept, so it isn't lost.
 */
export function withoutSecretValues<T extends SecretBearingSettings>(settings: T): T {
	const copy: T = { ...settings };
	for (const { field } of CREDENTIALS) {
		if (settings.secretNames[field]) copy[field] = "";
	}
	copy.linearWorkspaces = settings.linearWorkspaces.map((workspace) => ({
		...workspace,
		apiKey: workspace.apiKeySecret ? "" : workspace.apiKey,
	}));
	return copy;
}
