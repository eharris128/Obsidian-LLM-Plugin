// Unit tests for the Claude model catalog helpers. No Obsidian needed:
//   npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeCode } from "utils/constants";
import { claudeCodeModelArg, claudeDefaultMaxTokens, claudeModelIds, isClaudeCodeModel, models, modelNames } from "utils/models";

test("the catalog knows the current Claude models and names every one", () => {
	for (const id of ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]) {
		assert.ok(claudeModelIds.has(id), `${id} is in the catalog`);
	}
	for (const id of claudeModelIds) assert.ok(modelNames[id], `${id} has a display name`);
	assert.ok(!claudeModelIds.has("claude-code"), "Claude Code is a separate provider, not an API model");
});

test("the default max_tokens is the model's output ceiling, capped at 64K", () => {
	assert.equal(claudeDefaultMaxTokens("claude-opus-5-5"), 64_000); // ceiling is 128K
	assert.equal(claudeDefaultMaxTokens("claude-haiku-4-5-20251001"), 16_000); // below the cap
	assert.equal(claudeDefaultMaxTokens("claude-not-in-the-catalog"), 4096);
});

test("Claude Code model ids: the plain entry and the per-model ones", () => {
	assert.equal(isClaudeCodeModel("claude-code"), true);
	assert.equal(isClaudeCodeModel("claude-code:claude-opus-5-5"), true);
	assert.equal(isClaudeCodeModel("claude-opus-5-5"), false);
	assert.equal(isClaudeCodeModel("claude-codex"), false);
	assert.equal(claudeCodeModelArg("claude-code"), undefined); // Claude Code's own default
	assert.equal(claudeCodeModelArg("claude-code:claude-opus-5-5"), "claude-opus-5-5");
	assert.equal(claudeCodeModelArg("claude-code:"), undefined);
	assert.equal(claudeCodeModelArg("claude-opus-5-5"), undefined);
});

test("every Claude Code catalog entry is named and asks for a model the API catalog knows", () => {
	const entries = Object.entries(models).filter(([, m]) => m.type === claudeCode);
	assert.ok(entries.length >= 5, "the plain entry plus one per current model");
	for (const [display, m] of entries) {
		assert.ok(isClaudeCodeModel(m.model), `${m.model} is a Claude Code id`);
		assert.equal(modelNames[m.model], display, `${m.model} has the matching display name`);
		assert.ok(!claudeModelIds.has(m.model), `${m.model} is not an API model`);
		const arg = claudeCodeModelArg(m.model);
		if (arg) assert.ok(claudeModelIds.has(arg), `${arg} is a known Claude model`);
	}
});
