// Unit tests for finding the user's own Claude Code (src/services/ClaudeCodeLocator.ts).
// The locator takes its file, process and environment access as parameters, so these run on
// fake machines. No Obsidian needed:  npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	candidatePaths,
	compareVersions,
	locateClaudeCode,
	MIN_CLAUDE_CODE_VERSION,
	parseVersion,
	pathFromShellOutput,
	probeClaudeCode,
	withOwnFolderOnPath,
	withoutApiKeys,
	type LocatorDeps,
} from "services/ClaudeCodeLocator";

/** A fake machine. `files` maps a path to what `--version` prints there (null = present but won't start). */
function fake(opts: {
	files: Record<string, string | null>;
	env?: Record<string, string>;
	dirs?: Record<string, string[]>;
	shell?: string;
	platform?: string;
}): LocatorDeps & { shellRuns: number } {
	const deps = {
		shellRuns: 0,
		platform: opts.platform ?? "darwin",
		home: "/Users/me",
		env: opts.env ?? {},
		isRunnable: (p: string) => p in opts.files,
		listDir: (p: string) => opts.dirs?.[p] ?? [],
		run: async (file: string, args: string[]) => {
			if (args[0] === "--version") return opts.files[file] ?? null;
			if (args[0] === "-ilc") {
				deps.shellRuns++;
				return opts.shell ?? null;
			}
			return null;
		},
	};
	return deps;
}

const CC = (v: string) => `${v} (Claude Code)`;
const nvm = "/Users/me/.nvm/versions/node";

test("versions are parsed and compared numerically", () => {
	assert.equal(parseVersion("2.1.333 (Claude Code)"), "2.1.333");
	assert.equal(parseVersion("command not found"), null);
	assert.ok(compareVersions("2.1.9", "2.1.10") < 0);
	assert.ok(compareVersions("v22.10.0", "v9.0.0") > 0);
	assert.equal(compareVersions("2.1.326", "2.1.326"), 0);
	assert.equal(MIN_CLAUDE_CODE_VERSION, "2.1.326");
});

test("a login shell's output is reduced to the last absolute path", () => {
	assert.equal(pathFromShellOutput("Welcome back\nnvm loaded\n/Users/me/.nvm/versions/node/v22/bin/claude\n"), "/Users/me/.nvm/versions/node/v22/bin/claude");
	assert.equal(pathFromShellOutput("/Applications/My App/x\n"), null);
});

test("candidates: PATH first, then the usual folders with nvm versions newest first", () => {
	const d = fake({ env: { PATH: "/usr/bin:/opt/x/bin" }, files: {}, dirs: { [nvm]: ["v9.0.0", "v22.1.0", "v18.0.0"] } });
	const c = candidatePaths(d);
	assert.deepEqual(c.slice(0, 2), ["/usr/bin/claude", "/opt/x/bin/claude"]);
	assert.deepEqual(c.filter((p) => p.includes(".nvm")).map((p) => p.split("/")[6]), ["v22.1.0", "v18.0.0", "v9.0.0"]);
});

test("probe: confirms the program is Claude Code and new enough", async () => {
	assert.deepEqual(await probeClaudeCode(fake({ files: { "/x/claude": CC("2.1.333") } }), "/x/claude"), { kind: "ok", path: "/x/claude", version: "2.1.333" });
	assert.equal((await probeClaudeCode(fake({ files: { "/x/claude": CC("2.1.100") } }), "/x/claude")).kind, "too-old");
	assert.deepEqual(await probeClaudeCode(fake({ files: {} }), "/nope/claude"), { kind: "not-claude-code", path: "/nope/claude" });
	// a program that merely prints a version is not Claude Code
	assert.equal((await probeClaudeCode(fake({ files: { "/usr/bin/claude": "3.0.1" } }), "/usr/bin/claude")).kind, "not-claude-code");
	assert.equal((await probeClaudeCode(fake({ files: { "/x/claude": "2.1.333 (claude code)" } }), "/x/claude")).kind, "ok");
});

test("locate: PATH, nvm, and the version boundary", async () => {
	assert.deepEqual(await locateClaudeCode(fake({ env: { PATH: "/opt/x/bin" }, files: { "/opt/x/bin/claude": CC("2.1.333") } })), { kind: "installed", path: "/opt/x/bin/claude", version: "2.1.333" });
	assert.equal((await locateClaudeCode(fake({ dirs: { [nvm]: ["v22.1.0"] }, files: { [`${nvm}/v22.1.0/bin/claude`]: CC("2.1.330") } }))).kind, "installed");
	assert.equal((await locateClaudeCode(fake({ files: { "/usr/local/bin/claude": CC("2.1.326") } }))).kind, "installed");
	assert.equal((await locateClaudeCode(fake({ files: { "/usr/local/bin/claude": CC("2.1.325") } }))).kind, "too-old");
});

test("locate: an old copy is reported, but a newer one further along wins", async () => {
	assert.deepEqual(await locateClaudeCode(fake({ files: { "/Users/me/.local/bin/claude": CC("2.1.200") } })), { kind: "too-old", path: "/Users/me/.local/bin/claude", version: "2.1.200" });
	assert.deepEqual(await locateClaudeCode(fake({ files: { "/Users/me/.local/bin/claude": CC("2.1.200"), "/opt/homebrew/bin/claude": CC("2.1.333") } })), { kind: "installed", path: "/opt/homebrew/bin/claude", version: "2.1.333" });
});

test("locate: a program that won't start, or isn't Claude Code, is skipped", async () => {
	assert.equal((await locateClaudeCode(fake({ files: { "/usr/local/bin/claude": null } }))).kind, "missing");
	assert.equal((await locateClaudeCode(fake({ files: { "/usr/local/bin/claude": "claude-helper 9.9.9" } }))).kind, "missing");
	assert.deepEqual(await locateClaudeCode(fake({ files: {} })), { kind: "missing" });
});

test("locate: the login shell is a fallback that can be skipped", async () => {
	const d = fake({ files: { "/weird/place/claude": CC("2.1.333") }, shell: "noise\n/weird/place/claude\n" });
	assert.equal((await locateClaudeCode(d, { loginShell: false })).kind, "missing");
	assert.equal(d.shellRuns, 0, "the slow shell was not started");
	assert.deepEqual(await locateClaudeCode(d), { kind: "installed", path: "/weird/place/claude", version: "2.1.333" });
	assert.equal(d.shellRuns, 1);
	// Windows has no login shell to ask
	assert.equal((await locateClaudeCode(fake({ platform: "win32", files: { "/weird/place/claude": CC("2.1.333") }, shell: "/weird/place/claude" }))).kind, "missing");
});

test("locate on Windows: an npm claude.cmd is reported, the npm package's binary is found", async () => {
	const npm = "C:\\Users\\me\\AppData\\Roaming\\npm";
	const win = (files: Record<string, string | null>) => fake({ platform: "win32", env: { Path: npm, APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, files });
	assert.deepEqual(await locateClaudeCode(win({ [`${npm}\\claude.cmd`]: "" })), { kind: "missing", npmShim: `${npm}\\claude.cmd` });
	assert.deepEqual(await locateClaudeCode(win({})), { kind: "missing" });
	const pkg = `${npm}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
	assert.equal((await locateClaudeCode(win({ [pkg]: CC("2.1.333") }))).kind, "installed");
	// a .cmd is not reported off Windows
	assert.deepEqual(await locateClaudeCode(fake({ env: { PATH: "/x" }, files: { "/x/claude.cmd": "" } })), { kind: "missing" });
});

test("the environment Claude Code runs with: its own folder first on PATH, no API keys", () => {
	assert.equal(withOwnFolderOnPath({ PATH: "/usr/bin" }, "/a/b/claude", "darwin").PATH, "/a/b:/usr/bin");
	assert.equal(withOwnFolderOnPath({}, "/a/b/claude", "linux").PATH, "/a/b");
	assert.equal(withOwnFolderOnPath({ Path: "C:\\x" }, "C:\\Users\\me\\.local\\bin\\claude.exe", "win32").Path, "C:\\Users\\me\\.local\\bin;C:\\x");
	const clean = withoutApiKeys({ PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-1", ANTHROPIC_AUTH_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "keep", HOME: "/Users/me" });
	assert.deepEqual(clean, { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "keep", HOME: "/Users/me" });
});
