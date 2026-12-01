// Unit tests for the Claude model catalog helpers. No Obsidian needed:
//   npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeDefaultMaxTokens, claudeModelIds, modelNames } from "utils/models";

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
