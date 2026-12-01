// Finds the Claude Code the Agent SDK should run. The plugin no longer downloads one: the user
// installs Claude Code themselves (claude.com/claude-code), like the Local Chat app expects, and
// the plugin finds it (see ClaudeCodeLocator.ts) or uses the location set in settings.
import { Platform } from "obsidian";
import {
	ClaudeCodeSetupError,
	CLAUDE_CODE_INSTALL_URL,
	locateClaudeCode,
	MIN_CLAUDE_CODE_VERSION,
	probeClaudeCode,
	withOwnFolderOnPath,
	withoutApiKeys,
	type LocateResult,
	type LocatorDeps,
} from "services/ClaudeCodeLocator";

export type ClaudeCodeStatus =
	| { kind: "installed"; path: string; version: string; custom: boolean }
	/**
	 * A copy an earlier version of the plugin downloaded; used only if there is nothing better.
	 * `tooOld` is the user's own Claude Code, when one was found but is older than the minimum,
	 * so the message can still tell them to update it.
	 */
	| { kind: "legacy"; path: string; tooOld?: { path: string; version: string } }
	| { kind: "too-old"; path: string; version: string }
	/** A location is set in settings but it doesn't run Claude Code. */
	| { kind: "bad-custom-path"; path: string }
	/** `npmShim` (Windows): an npm `claude.cmd` launcher was found, which this plugin can't run. */
	| { kind: "missing"; npmShim?: string }
	/** Mobile. */
	| { kind: "unavailable" };

/** How a reply launches Claude Code. */
export interface ClaudeCodeLaunch {
	path: string;
	/** "initialize" needs Claude Code 2.1.326+; "argv" works with any version. */
	mcpDelivery: "initialize" | "argv";
	env: Record<string, string | undefined>;
}

function realLocatorDeps(): LocatorDeps {
	if (!Platform.isDesktop) throw new Error("Claude Code is only available on desktop.");
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require behind the function-start Platform.isDesktop guard
	const fs = require("fs") as typeof import("fs");
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require behind the function-start Platform.isDesktop guard
	const os = require("os") as typeof import("os");
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require behind the function-start Platform.isDesktop guard
	const { execFile } = require("child_process") as typeof import("child_process");
	return {
		platform: process.platform,
		home: os.homedir(),
		env: process.env,
		isRunnable: (p) => {
			try {
				const s = fs.statSync(p);
				return s.isFile() && (process.platform === "win32" || (s.mode & 0o111) !== 0);
			} catch {
				return false;
			}
		},
		listDir: (p) => {
			try {
				return fs.readdirSync(p);
			} catch {
				return [];
			}
		},
		run: (file, args, env, timeoutMs) =>
			new Promise((resolve) => {
				try {
					execFile(file, args, { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20 }, (err, stdout) =>
						resolve(err ? null : String(stdout)),
					);
				} catch {
					resolve(null);
				}
			}),
	};
}

/**
 * Earlier plugin versions downloaded their own Claude Code into `<plugin folder>/node_modules`.
 * It is still used when nothing else is available, but never downloaded again.
 * TODO: remove in a later release.
 */
function legacyDownloadedBinary(pluginDir: string): string | null {
	if (!Platform.isDesktop) return null;
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require behind the function-start Platform.isDesktop guard
	const path = require("path") as typeof import("path");
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- Node builtin; desktop-only lazy require behind the function-start Platform.isDesktop guard
	const fs = require("fs") as typeof import("fs");
	const { platform, arch } = process;
	let suffix: string;
	if (platform === "darwin" && arch === "arm64") suffix = "darwin-arm64";
	else if (platform === "darwin") suffix = "darwin-x64";
	else if (platform === "linux" && arch === "arm64") suffix = "linux-arm64";
	else if (platform === "linux") suffix = "linux-x64";
	else if (platform === "win32" && arch === "arm64") suffix = "win32-arm64";
	else suffix = "win32-x64";
	const binary = path.join(
		pluginDir,
		"node_modules",
		"@anthropic-ai",
		`claude-agent-sdk-${suffix}`,
		platform === "win32" ? "claude.exe" : "claude",
	);
	return fs.existsSync(binary) ? binary : null;
}

/** Where Claude Code was last found automatically, so a reply doesn't search again. */
let located: LocateResult | null = null;
/**
 * When the user's login shell was last asked. That is the slow step (an interactive shell that may
 * load nvm), so it runs at most once a minute unless the user presses Check again. The quick
 * search of the usual places still runs every time, so a normal install is found at once.
 */
let lastLoginShellAt = 0;
const LOGIN_SHELL_COOLDOWN_MS = 60_000;
/** The last location from settings that checked out. */
let customOk: { path: string; version: string } | null = null;

/**
 * Whether the user's own Claude Code has already been found (no search, so it is safe to call while
 * building a menu). False until `getClaudeCodeStatus` has run and found one.
 */
export function isClaudeCodeKnownInstalled(): boolean {
	return located?.kind === "installed" || customOk !== null;
}

/**
 * Whether a usable Claude Code is available: the location set in settings if there is one,
 * otherwise whatever is found automatically. Pass `force` to look again (after the user installs
 * or updates it).
 */
export async function getClaudeCodeStatus(pluginDir: string, customPath: string, force = false): Promise<ClaudeCodeStatus> {
	if (!Platform.isDesktop) return { kind: "unavailable" };
	const deps = realLocatorDeps();
	const custom = customPath.trim();

	if (custom) {
		if (!force && customOk?.path === custom && deps.isRunnable(custom)) {
			return { kind: "installed", path: custom, version: customOk.version, custom: true };
		}
		const probe = await probeClaudeCode(deps, custom);
		if (probe.kind === "ok") {
			customOk = { path: custom, version: probe.version };
			return { kind: "installed", path: custom, version: probe.version, custom: true };
		}
		customOk = null;
		return probe.kind === "too-old"
			? { kind: "too-old", path: custom, version: probe.version }
			: { kind: "bad-custom-path", path: custom };
	}

	if (force || located?.kind !== "installed" || !deps.isRunnable(located.path)) {
		const loginShell = force || Date.now() - lastLoginShellAt > LOGIN_SHELL_COOLDOWN_MS;
		if (loginShell) lastLoginShellAt = Date.now();
		located = await locateClaudeCode(deps, { loginShell });
	}
	if (located.kind === "installed") {
		return { kind: "installed", path: located.path, version: located.version, custom: false };
	}
	const legacy = legacyDownloadedBinary(pluginDir);
	if (legacy) {
		return located.kind === "too-old"
			? { kind: "legacy", path: legacy, tooOld: { path: located.path, version: located.version } }
			: { kind: "legacy", path: legacy };
	}
	return located.kind === "too-old" ? located : { kind: "missing", npmShim: located.kind === "missing" ? located.npmShim : undefined };
}

/** The Claude Code to run a reply with, or a `ClaudeCodeSetupError` saying what to fix. */
export async function ensureClaudeCodeExecutable(pluginDir: string, customPath: string): Promise<ClaudeCodeLaunch> {
	if (!Platform.isDesktop) throw new Error("Claude Code is only available on desktop.");
	const status = await getClaudeCodeStatus(pluginDir, customPath);
	switch (status.kind) {
		case "installed":
			return {
				path: status.path,
				mcpDelivery: "initialize",
				env: withOwnFolderOnPath(withoutApiKeys(process.env), status.path, process.platform),
			};
		case "legacy":
			// An old download is older than the bundled SDK's default MCP delivery supports.
			return { path: status.path, mcpDelivery: "argv", env: withoutApiKeys(process.env) };
		case "too-old":
			throw new ClaudeCodeSetupError(
				`Claude Code ${status.version} (${status.path}) is too old: this plugin needs ${MIN_CLAUDE_CODE_VERSION} or newer. ` +
					`Update it by running "claude update", then try again.`,
			);
		case "bad-custom-path":
			throw new ClaudeCodeSetupError(
				`The Claude Code location in Settings → Anthropic (${status.path}) doesn't run Claude Code. ` +
					(/\.(cmd|bat)$/i.test(status.path)
						? "A .cmd launcher can't be used: point it at claude.exe instead. "
						: "") +
					`Fix it, or clear it to search automatically.`,
			);
		default:
			if (status.kind === "missing" && status.npmShim) {
				throw new ClaudeCodeSetupError(
					`Found ${status.npmShim}, an npm launcher this plugin can't run. ` +
						`Install Claude Code with the native installer from ${CLAUDE_CODE_INSTALL_URL}, ` +
						`or set the location of claude.exe in Settings → Anthropic → Claude Code.`,
				);
			}
			throw new ClaudeCodeSetupError(
				`Claude Code isn't installed, or couldn't be found. Install it from ${CLAUDE_CODE_INSTALL_URL}, then try again. ` +
					`If it's installed somewhere unusual, set its location in Settings → Anthropic → Claude Code.`,
			);
	}
}
