// Finds the user's own Claude Code (`claude`) so the plugin doesn't have to ship or download a
// copy. This mirrors how the Local Chat app does it (`claude_code.rs` there): look on PATH, then
// in the usual install folders, then ask the user's login shell, because Obsidian started from
// the Dock or a launcher doesn't see the shell's PATH.
//
// Nothing here touches Node or Electron. Everything that does (files, processes) is passed in as
// `LocatorDeps`, so this module is safe in the plugin's load graph and can be tested on its own.

/**
 * The oldest Claude Code the plugin supports; anything older is reported, not used. From this
 * version Claude Code takes MCP servers over stdin, which keeps their keys off the command line
 * (the Agent SDK's default `mcpServersDelivery`).
 */
export const MIN_CLAUDE_CODE_VERSION = "2.1.326";
export const CLAUDE_CODE_INSTALL_URL = "https://claude.com/claude-code";

/** Claude Code isn't ready to use; the message says what to do and is shown to the user as is. */
export class ClaudeCodeSetupError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ClaudeCodeSetupError";
	}
}

type Env = Record<string, string | undefined>;

export interface LocatorDeps {
	/** `process.platform`: "darwin", "linux", "win32", … */
	platform: string;
	home: string;
	env: Env;
	/** A regular file that can be run. */
	isRunnable(path: string): boolean;
	/** The names inside a folder, or an empty list if it can't be read. */
	listDir(path: string): string[];
	/** Runs a program and returns what it printed, or null if it failed or took too long. */
	run(file: string, args: string[], env: Env, timeoutMs: number): Promise<string | null>;
}

export type LocateResult =
	| { kind: "installed"; path: string; version: string }
	/** Found, but older than MIN_CLAUDE_CODE_VERSION. */
	| { kind: "too-old"; path: string; version: string }
	/** `npmShim` (Windows): an npm `claude.cmd` launcher exists, which can't be run directly. */
	| { kind: "missing"; npmShim?: string };

const PROBE_TIMEOUT_MS = 6000;

/** "2.1.333 (Claude Code)" → "2.1.333", or null if there is no version in the text. */
export function parseVersion(output: string): string | null {
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
	return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

/** Negative if a < b, 0 if equal, positive if a > b. Compares numerically ("2.1.9" < "2.1.10"). */
export function compareVersions(a: string, b: string): number {
	const pa = a.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
	const pb = b.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

function separator(platform: string): string {
	return platform === "win32" ? "\\" : "/";
}

/** `claude` paths to try, in order: PATH, then the usual folders (nvm newest first). */
export function candidatePaths(d: LocatorDeps): string[] {
	const win = d.platform === "win32";
	const sep = separator(d.platform);
	const exe = win ? "claude.exe" : "claude";
	const join = (...parts: string[]) => parts.join(sep);

	const dirs: string[] = [];
	const pathVar = d.env.PATH ?? d.env.Path ?? "";
	for (const dir of pathVar.split(win ? ";" : ":")) if (dir) dirs.push(dir);

	dirs.push(
		join(d.home, ".local", "bin"),
		join(d.home, ".claude", "local"),
		join(d.home, ".npm-global", "bin"),
		join(d.home, ".bun", "bin"),
		join(d.home, ".volta", "bin"),
	);
	if (win && d.env.APPDATA) {
		// The native binary inside an npm global install (the `claude.cmd` launcher next to it can't be run).
		dirs.push(join(d.env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin"));
	}
	if (!win) {
		dirs.push("/opt/homebrew/bin", "/usr/local/bin");
		// nvm keeps one bin folder per Node version.
		const nvm = join(d.home, ".nvm", "versions", "node");
		const versions = d.listDir(nvm).sort((a, b) => compareVersions(b, a));
		for (const v of versions) dirs.push(join(nvm, v, "bin"));
	}

	return [...new Set(dirs.map((dir) => join(dir, exe)))];
}

/**
 * The environment to run `claude` with: its own folder first on PATH. It is often a Node script
 * (`#!/usr/bin/env node`) and Node usually sits beside it, but an app started from the Dock has
 * no PATH that includes it.
 */
export function withOwnFolderOnPath(env: Env, claudePath: string, platform: string): Env {
	const sep = separator(platform);
	const cut = claudePath.lastIndexOf(sep);
	if (cut <= 0) return { ...env };
	const key = "PATH" in env || !("Path" in env) ? "PATH" : "Path";
	const delimiter = platform === "win32" ? ";" : ":";
	const existing = env[key];
	return { ...env, [key]: claudePath.slice(0, cut) + (existing ? delimiter + existing : "") };
}

/**
 * `env` without the Anthropic API credentials. If Obsidian was started from a shell that exports
 * `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`, Claude Code would use that key (billing the API
 * account) instead of the user's Claude plan, so they are never passed on. The Local Chat app does
 * the same.
 */
export function withoutApiKeys(env: Env): Env {
	const rest = { ...env };
	delete rest.ANTHROPIC_API_KEY;
	delete rest.ANTHROPIC_AUTH_TOKEN;
	return rest;
}

/** The last absolute path a login shell printed (start-up files may print other text first). */
export function pathFromShellOutput(output: string): string | null {
	const lines = output.split("\n").map((l) => l.trim()).reverse();
	return lines.find((l) => l.startsWith("/") && !l.includes(" ")) ?? null;
}

async function findWithLoginShell(d: LocatorDeps): Promise<string | null> {
	if (d.platform === "win32") return null;
	const shell = d.env.SHELL || "/bin/zsh";
	const out = await d.run(shell, ["-ilc", "command -v claude"], d.env, PROBE_TIMEOUT_MS);
	if (!out) return null;
	const path = pathFromShellOutput(out);
	return path && d.isRunnable(path) ? path : null;
}

export type ProbeResult =
	| { kind: "ok"; path: string; version: string }
	| { kind: "too-old"; path: string; version: string }
	/** Not runnable, wouldn't start, or didn't print a version. */
	| { kind: "not-claude-code"; path: string };

/** Runs `path --version` and says whether it is a Claude Code this plugin can use. */
export async function probeClaudeCode(d: LocatorDeps, path: string): Promise<ProbeResult> {
	if (!d.isRunnable(path)) return { kind: "not-claude-code", path };
	const out = await d.run(path, ["--version"], withOwnFolderOnPath(d.env, path, d.platform), PROBE_TIMEOUT_MS);
	// Claude Code prints "2.1.333 (Claude Code)". Requiring the name keeps an unrelated program that
	// happens to be called `claude` and prints a version from being launched as the agent.
	const version = out && /claude code/i.test(out) ? parseVersion(out) : null;
	if (!version) return { kind: "not-claude-code", path };
	return { kind: compareVersions(version, MIN_CLAUDE_CODE_VERSION) >= 0 ? "ok" : "too-old", path, version };
}

/** Windows: an npm global install leaves a `claude.cmd` launcher, which can't be spawned directly. */
function findNpmShim(d: LocatorDeps): string | undefined {
	if (d.platform !== "win32") return undefined;
	const dirs = (d.env.PATH ?? d.env.Path ?? "").split(";").filter(Boolean);
	if (d.env.APPDATA) dirs.push(`${d.env.APPDATA}\\npm`);
	return dirs.map((dir) => `${dir}\\claude.cmd`).find((p) => d.isRunnable(p));
}

export interface LocateOptions {
	/**
	 * Ask the user's login shell where `claude` is when the usual places turn up nothing. It can take
	 * several seconds, so callers skip it when they tried recently.
	 */
	loginShell?: boolean;
}

/** Looks for the user's Claude Code and checks that it runs and is new enough. */
export async function locateClaudeCode(d: LocatorDeps, options: LocateOptions = {}): Promise<LocateResult> {
	let tooOld = null as { path: string; version: string } | null; // assigned inside `check`, so TS can't narrow it

	const check = async (path: string): Promise<{ path: string; version: string } | null> => {
		const probe = await probeClaudeCode(d, path);
		if (probe.kind === "too-old") tooOld ??= { path, version: probe.version };
		return probe.kind === "ok" ? { path, version: probe.version } : null;
	};

	for (const path of candidatePaths(d)) {
		const found = await check(path);
		if (found) return { kind: "installed", ...found };
	}
	if (options.loginShell ?? true) {
		const shellPath = await findWithLoginShell(d);
		if (shellPath) {
			const found = await check(shellPath);
			if (found) return { kind: "installed", ...found };
		}
	}
	if (tooOld) return { kind: "too-old", ...tooOld };
	const npmShim = findNpmShim(d);
	return npmShim ? { kind: "missing", npmShim } : { kind: "missing" };
}
