import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = join(__dirname, "..", "..", "scripts", "sync-providers.mjs");
const vendor = join(__dirname, "..", "..", "src", "vendor", "providers");

function run(appDir: string): { ok: boolean; output: string } {
	try {
		const out = execFileSync("node", [script, appDir], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		return { ok: true, output: out };
	} catch (e) {
		const err = e as { stderr?: string; stdout?: string };
		return { ok: false, output: `${err.stdout ?? ""}${err.stderr ?? ""}` };
	}
}

function fakeApp(files: string[]): string {
	const dir = mkdtempSync(join(tmpdir(), "fake-app-"));
	const src = join(dir, "packages", "providers", "src");
	mkdirSync(src, { recursive: true });
	for (const f of files) writeFileSync(join(src, f), "export {};\n");
	return dir;
}

test("sync: a missing source file changes nothing", () => {
	const before = readFileSync(join(vendor, "SOURCE"), "utf8");
	const result = run(fakeApp(["types.ts"]));
	assert.equal(result.ok, false);
	assert.match(result.output, /is missing from/);
	assert.equal(readFileSync(join(vendor, "SOURCE"), "utf8"), before);
	assert.ok(existsSync(join(vendor, "index.ts")));
	assert.equal(existsSync(`${vendor}.new`), false);
});

test("sync: a folder that isn't a git checkout changes nothing", () => {
	const all = ["types.ts", "errors.ts", "stream.ts", "http.ts", "sse.ts", "openai-compatible.ts", "anthropic.ts", "google.ts"];
	const before = readFileSync(join(vendor, "SOURCE"), "utf8");
	const result = run(fakeApp(all));
	assert.equal(result.ok, false);
	assert.match(result.output, /isn't a git checkout/);
	assert.equal(readFileSync(join(vendor, "SOURCE"), "utf8"), before);
});
