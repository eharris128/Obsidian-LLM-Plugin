// What the agent may do with a tool call: the chat's permission mode, and the hard limits that no mode
// can turn off. The modes and limits follow the Local Chat app (docs/permissions.md there).
//
// No Obsidian imports, so the rules can be unit tested.

import type { PermissionMode, RiskTier } from "Types/types";

/** What the agent does with one tool call. */
export type Verdict =
	/** Run it without asking. */
	| { action: "run" }
	/** Show the permission card first. */
	| { action: "ask" }
	/** The mode doesn't allow it (Plan): it isn't run, the model is told why, nothing is asked. */
	| { action: "refuse"; reason: string }
	/** Breaks a hard limit: never run, never asked, in any mode. */
	| { action: "block"; reason: string };

export const PERMISSION_MODES: readonly PermissionMode[] = ["manual", "accept-edits", "plan", "bypass"];

export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
	manual: "Manual",
	"accept-edits": "Accept edits",
	plan: "Plan",
	bypass: "Bypass",
};

export const PERMISSION_MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
	manual: "Reads run. Changes and commands ask first.",
	"accept-edits": "Note changes run without asking. Commands still ask.",
	plan: "Read and plan only. Nothing is changed.",
	bypass: "Nothing asks first. Hard limits still apply.",
};

/**
 * Turns a saved mode into a current one. Older versions saved "ask", "auto-approve", "ask-everything" and
 * "read-only". Bypass is never a saved or starting mode (it is chosen per chat, behind a warning).
 */
export function normalizeMode(saved: unknown): PermissionMode {
	switch (saved) {
		case "manual":
		case "accept-edits":
		case "plan":
			return saved;
		case "auto-approve": // never asking about notes, but commands still ask
			return "accept-edits";
		case "read-only":
			return "plan";
		default: // "ask", "ask-everything", "bypass", anything unknown
			return "manual";
	}
}

/** True when `saved` was a value only older versions wrote and its meaning changed (auto-approve, ask-everything). */
export function changedMeaning(saved: unknown): boolean {
	return saved === "auto-approve" || saved === "ask-everything";
}

// ── Hard limits ──────────────────────────────────────────────────────────

/** Tool inputs that name a place in the vault. */
const VAULT_PATH_KEYS = ["path", "folder", "exclude_folder"] as const;

const ABSOLUTE = /^([/\\]|[A-Za-z]:[\\/])/;

/**
 * A reason the call breaks a vault hard limit, or null if it is fine: no path outside the vault
 * (absolute, or with `..`), and never the vault's settings folder (`configDir`, from `Vault#configDir`),
 * however the path is written.
 */
export function vaultPathViolation(input: Record<string, unknown>, configDir: string): string | null {
	const config = configDir.replace(/^[/\\]+|[/\\]+$/g, "").toLowerCase();
	// Windows also reaches a folder as `name.` or `name ` (trailing dots and spaces are dropped) and by its
	// 8.3 short name (`OBSIDI~1`): the first six letters of the name, then ~ and a number.
	const shortName = new RegExp(`^${config.replace(/^\./, "").slice(0, 6).replace(/[^a-z0-9]/g, "")}~\\d+$`);
	for (const key of VAULT_PATH_KEYS) {
		const value = input[key];
		if (typeof value !== "string" || value === "") continue;
		if (ABSOLUTE.test(value)) return `"${value}" is outside the vault. Use a path relative to the vault root.`;
		const segments = value
			.split(/[/\\]+/)
			.filter((s) => s !== "" && s !== ".")
			.map((s) => (/^\.+$/.test(s) ? s : s.replace(/[. ]+$/, "")));
		if (segments.includes("..")) return `"${value}" leaves the vault ("..").`;
		const first = segments[0]?.toLowerCase() ?? "";
		if (first === config || (config !== "" && shortName.test(first))) return `"${value}" is in the vault's settings folder, which the agent never reads or changes.`;
	}
	return null;
}

/**
 * Whether `target` is `root` or inside it. Both must already be absolute and resolved. Names are compared
 * ignoring case on Windows and macOS (their file systems do), exactly on Linux.
 */
export function isInsideFolder(root: string, target: string, ignoreCase = true): boolean {
	const normalize = (p: string) => {
		const slashed = p.replace(/\\/g, "/").replace(/\/+$/, "");
		return ignoreCase ? slashed.toLowerCase() : slashed;
	};
	const r = normalize(root);
	const t = normalize(target);
	return t === r || t.startsWith(`${r}/`);
}

// ── The mode ─────────────────────────────────────────────────────────────

export interface CallFacts {
	risk: RiskTier;
	/** A local-file tool aimed at a place outside the vault. Reading there is not free: it asks unless Bypass. */
	outsideVault?: boolean;
}

/**
 * What to do with a call, given the mode (hard limits are checked before this, by the caller).
 *
 * |               | reads | changing notes | commands |
 * | Manual        | run   | ask            | ask      |
 * | Accept edits  | run   | run            | ask      |
 * | Plan          | run   | refused        | refused  |
 * | Bypass        | run   | run            | run      |
 *
 * Reading a file outside the vault always asks, except in Bypass.
 */
export function decide(mode: PermissionMode, call: CallFacts): Verdict {
	if (mode === "bypass") return { action: "run" };
	if (call.risk === "safe") return call.outsideVault ? { action: "ask" } : { action: "run" };
	if (mode === "plan") {
		return { action: "refuse", reason: "Plan mode doesn't change anything or run commands. Describe the step in your plan instead, and the user can approve it." };
	}
	if (call.risk === "write" && mode === "accept-edits") return { action: "run" };
	return { action: "ask" };
}

/**
 * The whole decision for one tool call: the hard limits first (they hold in every mode, Bypass included),
 * then the mode. `input` is what the model sent; `risk` and `outsideVault` come from the tool registry.
 */
export function verdictForCall(
	mode: PermissionMode,
	call: { risk: RiskTier; outsideVault: boolean; input: Record<string, unknown>; configDir: string },
): Verdict {
	const violation = vaultPathViolation(call.input, call.configDir);
	if (violation) return { action: "block", reason: violation };
	return decide(mode, { risk: call.risk, outsideVault: call.outsideVault });
}
