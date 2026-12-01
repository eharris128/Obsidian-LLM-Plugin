---
paths:
  - "src/Settings/**"
---

# Feature Gates (`featureSettings`)

Advanced settings pages are hidden by default. `LLMPluginSettings.featureSettings` (`FeatureSettings` in `types.ts`) holds a boolean per feature (all default `false`); the "Features" group on the General page (`src/Settings/pages/general.ts`) is the entry point.

Settings are a declarative tab (`SettingsView.getSettingDefinitions()`, Obsidian ≥ 1.13): one `page` per old modal tab, built by a module in `src/Settings/pages/`. Gated pages → keys, via `gated(key)` passed as the page's `visible` predicate in `SettingsView.ts`: Obsidian Agent → `obsidianAgent` (syncs `obsidianAgentSettings.enabled`), Transcription → `transcription` (`whisperSettings.enabled`), Projects → `projects`, Assistants → `assistants`, Memory → `memory` (`memorySettings.enabled`), Embeddings → `vaultSearch` (`ragSettings.enabled`), MCP server → `mcpServer`.

Toggling goes through a `bindings.bind("feature.<key>", …)` accessor; `SettingsView.setControlValue()` then calls `refreshDomState()`, which re-evaluates every `visible` predicate, so the page appears/disappears with no rebuild. New gated page: add the key to `FeatureSettings`, add a `FeatureDef` in `generalItems()`, and pass `gated("keyName")` for its `page()` entry.

## Declarative-settings conventions

- `control.key` is a dotted path into `plugin.settings` (auto-saved), unless `bindings.bind(key, get, set)` registered an accessor — use that when a change has side effects. Accessors save for themselves.
- No declarative equivalent (password fields, test buttons, status wizards, logo/credits) → a `render` row. Pages driven by live registries (skills, projects, assistants) → `page: () => new XPage(ctx)` factories in `pages/dynamicPages.ts`, since `items` are fixed when the tab renders.
- Conditional rows use `visible: () => …` + `ctx.refresh()`; use `ctx.update()` only when row content (not just visibility) changed.
- Group `items` are `SettingGroupItem[]`, not `SettingDefinitionItem[]` — type row helpers accordingly.
