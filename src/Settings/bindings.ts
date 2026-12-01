import type LLMPlugin from "main";
import type { FAB } from "Plugin/FAB/FAB";
import type { TextComponent } from "obsidian";

interface Accessor {
	get: () => unknown;
	set: (value: unknown) => void | Promise<void>;
}

function getPath(obj: unknown, path: string): unknown {
	return path.split(".").reduce<unknown>((cur, key) => {
		if (cur && typeof cur === "object") return (cur as Record<string, unknown>)[key];
		return undefined;
	}, obj);
}

function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
	const keys = path.split(".");
	const last = keys.pop() as string;
	let cur: Record<string, unknown> = obj;
	for (const key of keys) {
		const next = cur[key];
		if (!next || typeof next !== "object") cur[key] = {};
		cur = cur[key] as Record<string, unknown>;
	}
	cur[last] = value;
}

/**
 * Resolves declarative `control.key` values for the settings tab.
 *
 * A key with no registered accessor is treated as a dotted path into
 * `plugin.settings` and saved automatically. Keys that need side effects
 * (re-indexing, FAB regeneration, …) register an accessor with `bind()`;
 * accessors persist for themselves, in the same order the old modal did.
 */
export class SettingBindings {
	private readonly accessors = new Map<string, Accessor>();

	constructor(private readonly plugin: LLMPlugin) {}

	/** Register custom get/set for `key` and return the key for use in a control. */
	bind<T>(key: string, get: () => T, set: (value: T) => void | Promise<void>): string {
		this.accessors.set(key, { get, set: set as Accessor["set"] });
		return key;
	}

	get(key: string): unknown {
		const accessor = this.accessors.get(key);
		return accessor ? accessor.get() : getPath(this.plugin.settings, key);
	}

	async set(key: string, value: unknown): Promise<void> {
		const accessor = this.accessors.get(key);
		if (accessor) {
			await accessor.set(value);
			return;
		}
		setPath(this.plugin.settings as unknown as Record<string, unknown>, key, value);
		await this.plugin.saveSettings();
	}
}

/** Shared handle passed to every page/definition builder. */
export interface SettingsContext {
	plugin: LLMPlugin;
	fab: FAB;
	bindings: SettingBindings;
	/** Re-evaluate `visible` / `disabled` predicates in place (cheap). */
	refresh(): void;
	/** Re-run `getSettingDefinitions()` — use when row content/structure changed. */
	update(): void;
	/** Tell rows that depend on which providers are usable that an API key was added, changed or cleared. */
	emitKeysChanged(): void;
	/** Run `cb` whenever an API key changes. Returns the function that stops listening. */
	onKeysChanged(cb: () => void): () => void;
	/** Live component refs that other settings need to push values into. */
	refs: { agentsFile?: TextComponent };
}
