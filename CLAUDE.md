# CLAUDE.md

Guidance for Claude Code when working in this repository — an Obsidian plugin providing LLM chat interfaces for OpenAI, Anthropic Claude, Google Gemini, Mistral, and local Ollama / LM Studio / GPT4All.

## Build Commands

Requires **Node ≥ 24** (`package.json` `engines`; CI pins Node 24). An `.nvmrc` pins `24` — run `nvm use` (or `nvm install`) before building.

**Before committing changes under `src/`, run `npm run lint`.** CI (`.github/workflows/ci.yml`) gates `lint:css` + `typecheck`, and an eslint step — keep all three green locally so scorecard regressions never reach a release. `npm run build` also runs `check-manifest.mjs` first.

```bash
npm run dev       # watch mode (esbuild)
npm run build     # production build (tsc type-check + esbuild bundle)
npm run typecheck # tsc --noEmit type-check only (no bundle) — CI gate
npm run lint      # eslint src --max-warnings=0 — obsidianmd preset + type-checked rules; must stay clean (scorecard parity)
npm run lint:css  # fail on any !important in styles.css — CI gate (see docs/styling-important-policy.md)
npm run version   # bump manifest.json and versions.json
npm run test:e2e  # E2E suite — real sandboxed Obsidian via wdio-obsidian-service (see test/README.md)
```

Output bundles to `main.js` in the root. esbuild targets CommonJS/ES2018; `obsidian`, `electron`, `@codemirror/*`, and Node builtins are external; SVGs load inline. TypeScript is `strict: true`, baseUrl `src`. The esbuild banner defines an `import.meta.url` shim (`__import_meta_url`) — `@anthropic-ai/claude-agent-sdk` calls `createRequire(import.meta.url)` at module scope, which would otherwise throw on load in CJS output. Don't remove the `define`/banner pair.

### Node/Electron access pattern (mobile safety — scorecard-enforced)

The plugin ships `isDesktopOnly: false`; **nothing in the load graph may touch Node or Electron.** Every access is lazy and guarded by the literal `Platform.isDesktop` in a shape `obsidianmd/no-nodejs-modules` recognizes: an `if (!Platform.isDesktop) throw/return` as the *first statement of the enclosing function*, an `if (Platform.isDesktop) { … }` block, `&&`, or a ternary. Pattern by module kind:

- **Bundled dependency (`@anthropic-ai/claude-agent-sdk`)** — desktop-gated dynamic `import()` (esbuild wraps it in a lazy `__esm` closure). Never add a static value-import of the SDK anywhere — one surviving import silently re-inlines its module-scope Node requires into the load path with no build error (type-only imports are fine). After touching that area, verify the bundle: the only `init_sdk*()` call for the agent SDK must sit inside `Promise.resolve().then(...)`.
- **External modules (Node builtins, `electron`)** — guarded `require()` typed `as typeof import("x")`, each with a described `eslint-disable-next-line @typescript-eslint/no-require-imports -- …`. **Never convert these to dynamic `import()`** — esbuild leaves external dynamic imports as native `import()` in CJS output, which rejects at runtime.
- **`require("__ORT_ABS_PATH__")`** (`EmbeddingService`) — literal string is a build contract; `esbuild.config.mjs` `patchBundle()` rewrites it.

Desktop-only agent tools (`read_local_file`, `list_local_folder`, `run_shell_command`) are hidden from `getTools()` on mobile *and* guarded in their executors; `ObsidianToolRegistry.isToolAvailable()` must be checked before the permission gate so mobile users never see a permission card for a tool that cannot run.

E2E conventions live in `test/README.md` — notably: never point `wdio.conf.mts` `plugins:` at `"."` (the service copies `data.json` — real API keys — into test vaults; always stage via `scripts/stage-plugin.mjs`), and never hardcode the plugin id in specs (read `PLUGIN_ID` from `test/specs/helpers.ts`).

## Architecture Overview

### Entry point

`src/main.ts` — `LLMPlugin` class: initializes platform abstractions (Desktop/Mobile in `src/services/`), loads settings (`loadData`/`saveData`), registers commands/views, initializes MessageStore, History, and FAB.

### View architecture (four UIs, shared components)

- **Modal** — `src/Plugin/Modal/ChatModal2.ts`
- **Widget** (tab view) — `src/Plugin/Widget/Widget.ts`
- **FAB** — `src/Plugin/FAB/FAB.ts`
- **StatusBarButton** — `src/Plugin/StatusBar/StatusBarButton.ts` — "Ask AI" popover; uses `viewType: "floating-action-button"` and shares `fabSettings` with the FAB. The popover is built once on `generate()`, so call `chatContainer.syncModelDropdown()` whenever it is shown.

All compose shared components from `src/Plugin/Components/`: `Header.ts` (tab nav), `ChatContainer.ts` (messages, input, API calls), `HistoryContainer.ts`, `SettingsContainer.ts`.

### Multiple chat widget tabs

Multiple `WidgetView` instances can be open at once, each owning its own `ChatContainer` + `MessageStore` + chat file path (fully isolated conversations).

- `new-chat-widget` command always creates a fresh tab; `open-LLM-widget-tab` and the ribbon icon use focus-or-open-one-tab.
- `LLMPlugin.lastFocusedWidgetLeaf` is updated on `active-leaf-change`; `openChatFileInWidget()` / `activateTab()` prefer it so "open chat file" lands in the last-used widget.
- `ChatsSidebar.onOpenFile` callback: `WidgetView.onOpen()` sets it to `this.loadChatFile` so sidebar rows load into *that* widget. The standalone `ChatsView` still routes via `plugin.openChatFileInWidget()`.
- **Known limitation:** all widget tabs share `plugin.settings.widgetSettings`; model changes don't push reactively to other tabs' dropdowns. v2: per-view `ViewSettings` clone.

### State management

- **MessageStore** (`src/Plugin/Components/MessageStore.ts`) — pub/sub message state; synchronizes views. `setMessages` stores a shallow copy (`[...messages]`) so later `addMessage` pushes can't mutate the caller's array (notably legacy `promptHistory[n].messages`).
- **HistoryHandler** (`src/History/HistoryHandler.ts`) — legacy in-settings history; superseded by file-based `ChatHistory` when `chatHistoryEnabled: true` (the default).

### Message flow

Input → `handleGenerateClick()` → message added to MessageStore (notifies subscribers) → provider API call → streaming UI updates → saved to History.

**Context injection order** (top → bottom): recalled memories → project instructions → assistant system prompt → skill instructions → vault/file context.

#### Render generation guard (`renderGeneration`) — do not remove

`updateMessages` re-renders the full list via `resetChat()` + async `generateIMLikeMessages()`. A stale async render can append into a container already cleared by a newer render (duplicated/out-of-order messages). `ChatContainer.renderGeneration` counter prevents this: `updateMessages` increments it and passes it down; the render function bails whenever `gen !== this.renderGeneration`. The race only shows up on rapid successive sends — easy to miss in manual testing. Never remove this guard or make `generateIMLikeMessages` synchronous without understanding it.

### Stop button / generation abort

`ChatContainer._abortController: AbortController | null` is non-null while a generation is in-flight.

- `enterStopMode(sendButton)` creates the controller and swaps send → red `square` stop icon (`.llm-stop-mode`); `exitStopMode(sendButton)` clears and restores. Called by `handleGenerateClick` at every entry/exit point (including `/remember` early return and pure-prompt skill path).
- Send button onClick and Enter keydown both check `_abortController` first — if set, they `.abort()` instead of starting a new generation.
- Replies are consumed by `consumeReply` (`services/ChatProviders.ts`), which stops at `signal.aborted`; the signal is also passed to the adapter, so the HTTP request itself is aborted (desktop; `requestUrl` on mobile can't be cancelled).
- `AgentLoop.run` (one loop for Claude, OpenAI-compatible providers and Gemini, over a shared adapter; the turn logic is `runToolLoop` in `services/ToolLoop.ts`) takes the controller's signal as its 4th param; `runAgentMode` passes it.
- `handleGenerateClick`'s catch treats `error.name === "AbortError"` as a graceful stop: partial `previewText` is rendered and saved to history.

### Scan-button context locking (`activeFileForChip`)

`ChatContainer.activeFileForChip: { name, path } | null` stores the file path when the scan button is activated and holds it for the conversation. Two invariants:

1. **Send time reads the stored path, not `getActiveFile()`** — the `useActiveFileContext` block resolves via `activeFileForChip.path` (falls back to `getActiveFile()` only when no chip). Don't revert to a bare `getActiveFile()` call or tab-switching mid-task silently swaps context.
2. **`refreshActiveFileChip()` is a no-op mid-conversation** — guards on `getMessages().length > 0`. The chip only auto-updates when the chat is empty or after `newChat()`.

### API integration

Chat, conversation titles, memory extraction and API-key checks for **every provider except Claude Code** go through the shared adapters in `src/vendor/providers` (see "Shared provider adapters" below): `services/ChatProviders.ts` builds the adapter per model type (`createProvider`), `streamReply` / `completeText` add retries and a local-server timeout, and `ChatContainer.streamProviderReply` is the one place a reply is streamed into the view.

- OpenAI, Mistral (`https://api.mistral.ai/v1`), Ollama (`http://localhost:11434/v1`, models via `/api/tags`), LM Studio (`http://localhost:1234/v1`, models via `/v1/models`) and GPT4All (port 4891, non-streaming, always through `requestUrl`) use `OpenAICompatibleProvider` presets.
- Claude uses `AnthropicProvider` (prompt caching and refusal fallbacks are deliberately off, see `createClaudeOrGeminiProvider`); Gemini uses `GoogleProvider`. Claude Code is separate (`claudeCodeMessage`, the Agent SDK).
- The agent (`AgentLoop.run`) uses the same adapters through `runToolLoop`: one loop, with Claude's signed thinking blocks echoed back by the adapter.
- The non-chat calls (embeddings, Whisper, image generation, the OpenAI key check for Whisper) are plain requests in `services/ProviderApi.ts` through `requestUrl`. The plugin no longer depends on the `openai` or `@google/genai` SDKs; `@anthropic-ai/sdk` stays because the shared Anthropic adapter uses it. Don't add either SDK back: a new provider call goes through an adapter or `ProviderApi`.
- Add provider behavior (a new model family's parameters, retries, error mapping) in the app's `packages/providers` and re-sync, not in the plugin's copy.

## Feature Systems — details in `.claude/rules/`

Each feature has a path-scoped rules file under `.claude/rules/` that loads automatically when its source files are read. **Working on a feature's integration points elsewhere (e.g. its hooks in `ChatContainer.ts` or `main.ts`)? Read the rule file directly first.**

| Feature | Core code | Rule file |
|---------|-----------|-----------|
| RAG / Vault Search — embeddings, hybrid search, agent tools | `src/RAG/` | `rag-vault-search.md` |
| Chat file format — tool-call & skill callouts in saved chats | `src/services/ChatHistory.ts` | `chat-file-format.md` |
| Skills — vault-native `SKILL.md`, slash commands | `src/Skills/` | `skills.md` |
| Memory — cross-session memories, `/remember`, recall | `src/Memory/` | `memory.md` |
| Projects — workspaces, pinned notes, chat co-location | `src/Projects/` | `projects.md` |
| Assistants — vault-native `ASSISTANT.md` personas | `src/Assistants/` | `assistants.md` |
| Obsidian Agent — primary agent, guidance files, `invoke_assistant` | `src/Plugin/ObsidianAgent/` | `obsidian-agent.md` |
| Web Search — SearXNG `web_search` tool, sources panel | `src/WebSearch/` | `web-search.md` |
| Whisper — voice input + file transcription, Python sidecar | `src/Whisper/` | `whisper.md` |
| Chats Panel — `ChatsView` + `ChatsSidebar`, row menu | `src/Plugin/ChatsView/` | `chats-panel.md` |
| Chat Details Panel — live context sidebar | `src/Plugin/ChatDetailsView/` | `chat-details.md` |
| Feature gates — `featureSettings` toggles in the settings tab | `src/Settings/` | `feature-gates.md` |
| DOM visibility & inline styles — `.llm-hidden`, native hide/show, dynamic-only `style.*` | `src/Plugin/`, `src/Settings/`, `styles.css` | `obsidian-styling.md` |
| MCP Server — built-in Streamable HTTP server for external clients | `src/mcp/` | `mcp-server.md` |

Shared conventions across features: Skills/Projects/Assistants/Memories folders all derive from `rootVaultFolder` (default `"AI"`); managers (`SkillRegistry`, `ProjectManager`, `AssistantManager`) follow the same discovery/parsing/hot-reload pattern and have `reinit*()` methods called on `rootVaultFolder` change; all settings sub-objects are deep-merged in `loadSettings()`.

## Shared provider adapters (`src/vendor/providers`)

The Local Chat app's `packages/providers` (OpenAI-compatible, Anthropic, Gemini adapters) is copied into `src/vendor/providers` by `node scripts/sync-providers.mjs [path-to-app]` so a fix is made once for both projects. The app's repo is private, so this is a copy, not a submodule (CI and release builds can't check it out). **Never edit the copy**: change it in the app, run the script, commit the result. `SOURCE` records the app commit. The script validates first and swaps the copy in last, and writes the plugin's own `index.ts`, which exports only what the plugin uses. The folder is linted like the rest of `src/`, except `no-global-this`, `no-undef` and one redundant-cast check (see `eslint.config.mjs`).

Adapters take an injected `FetchLike`: `createProviderFetch()` (`services/providerTransport.ts`) gives the page's `fetch` on desktop (streams) and `requestUrl` on mobile (no CORS, but the reply arrives at once; the chat shows "Waiting for the full reply" meanwhile). `{ noCors: true }` forces `requestUrl` on desktop too (GPT4All). The Obsidian-free logic is in `services/ProviderFetch.ts` and `services/ChatProviders.ts` and is unit tested. On mobile an aborted request can't be cancelled (`requestUrl` has no abort), so Stop hides the reply but the provider still finishes and bills it.

## Agent permissions

The rules mirror the Local Chat app's `docs/permissions.md` and live in `services/PermissionGate.ts` (pure, unit tested): **hard limits first**, then the chat's **mode**.

- **Hard limits** (`vaultPathViolation`, checked in `AgentLoop.verdictFor` before the mode, so no mode turns them off): vault tool paths (`path`, `folder`, `exclude_folder`) may not be absolute, contain `..`, or be in the vault's config folder (`app.vault.configDir`, never a hard-coded `.obsidian`). A blocked call is not run, not asked about, and the model is told why. `read_local_file` / `list_local_folder` ask for anything outside the vault (`ObsidianToolRegistry.isOutsideVault`, symlinks followed) in every mode but Bypass.
- **Modes** (`PermissionMode`): `manual` (reads run; changes and commands ask), `accept-edits` (note changes run; commands ask), `plan` (reads only; changes and commands are refused, then "Approve plan" switches back), `bypass` (nothing asks). The mode is **per chat tab** (`ChatContainer.permissionMode`, picker in the input toolbar) and goes back to the starting mode whenever a different conversation is shown (`switchToStore`, `Widget.loadChatFile`), so Bypass never carries over; settings only hold the *starting* mode (`agentSettings.permissionMode` on the modal/widget/FAB, never `bypass`, which needs a warning each time and is not saved). Older saved values are converted by `normalizeMode` in `loadSettings()`. Risk tiers come from the tool registry: `safe` = read, `write` = change notes, `danger` = commands (`obsidian_execute_command`, `run_shell_command`).
- Unknown local models (tier 2, `ToolSupportTier`) never run edits unasked: Accept edits and Bypass fall back to Manual for them.
- Not covered: the Claude Code path has its own prompts (`canUseTool`), and there is no Auto-reviewer mode.

## Known Pitfalls

### `view.addAction()` survives hot-reloads — always scrub before adding

`addAction()` appends to a persistent DOM element that survives plugin hot-reloads, while any "already added?" tracking variable resets on every load — so naive re-adding duplicates the button. Before calling `addAction()` for any button with a custom class, query the view's container for that class and `.remove()` any existing element, then `addAction()` and `btn.addClass(...)`. The custom class is load-bearing — never skip it.

### FAB settings indexing

Always use `getSettingType("floating-action-button") as "fabSettings"` for a typed `LLMPluginSettings` key — never the raw string as an index (TS7053).

### `MarkdownRenderer.render` — use `this`, not `this.plugin`

`ChatContainer extends Component`. Pass `this` as the 5th `Component` argument to `MarkdownRenderer.render()`, never `this.plugin` — the plugin's lifecycle is the whole session, so rendered children never get cleaned up and Obsidian's automated review flags it. `ChatContainer` calls `this.load()` in its constructor and `this.unload()` in `destroy()`.

### Slash menu scoping

`ChatContainer.slashMenuEl` (floating menu on `document.body`, `position: fixed`) is an instance variable so each container removes only its own menu. Do NOT `document.querySelectorAll(".llm-slash-menu").forEach(el => el.remove())` — that destroys other views' menus. Cleaned up in `destroy()`.

## Obsidian Compliance Conventions

Keep the plugin aligned with Obsidian's community-plugin review. `npm run lint` guards what it can; the rest is convention.

- **API keys and tokens live in Obsidian's secret storage, never in `data.json`.** The key fields on `plugin.settings` (`claudeAPIKey`, `openAIAPIKey`, `geminiAPIKey`, `mistralAPIKey`, `claudeCodeOAuthToken`, and each Linear workspace's `apiKey`) are in-memory values filled from `app.secretStorage` on load by `src/services/Secrets.ts`; `saveSettings()` strips them. The persisted setting is the secret's *name* (`settings.secretNames`, `apiKeySecret`), edited with the `secret` setting control or `SecretComponent`. Never assign a credential and expect it to persist: use `storeCredential()` to save one. Logic lives in `Secrets.ts` (no Obsidian imports, unit-tested in `test/unit/secrets.test.ts`).
- **Logging** — never call `console.*` directly. Use the singleton `logger` from `src/utils/logger.ts`: `logger.debug/log/info` are stripped from production builds (gated on the esbuild-injected `__DEV__`), `logger.warn/error` always emit with an `[LLM]` prefix. ESLint's `no-console: warn` flags raw console; `logger.ts` is the only exemption.
- **DOM visibility & inline styles** — toggle visibility with the `.llm-hidden` class, never `el.style.display`; reserve inline `el.style.*` for genuinely dynamic values. Full rules in `.claude/rules/obsidian-styling.md` (auto-loads for `src/Plugin/**`, `src/Settings/**`, `styles.css`).
- **Vault paths** — wrap user-supplied / derived vault paths in `normalizePath()` (the `rootVaultFolder` folder getters in `main.ts` do this).
- **No `as any` — use `src/Types/obsidian-internals.ts`** — undocumented Obsidian internals (`app.setting`, `app.commands`, `app.internalPlugins`, `workspace.rightSplit`, desktop `vault.adapter` base paths, `MenuItem.setSubmenu()`) are accessed via `as unknown as <Interface>` against the typed shapes in `src/Types/obsidian-internals.ts` (the review preset bans `no-explicit-any` disables). Add missing members there rather than reaching for `any`; prefer `instanceof TFile` over casting for vault files. Electron picker/dialog results get minimal local structural interfaces (`@types/electron` is deliberately not installed).

## Obsidian Core Styling — Use Native Before Custom

Always prefer Obsidian's built-in components and CSS classes; native gets theming, accessibility, and hover/focus states for free.

| Need | Use |
|------|-----|
| Search box | `SearchComponent` (`search-input-container`) |
| Icon-only button | `ExtraButtonComponent` (`clickable-icon`) |
| Standard button | `ButtonComponent` |
| Sidebar toolbar | `nav-header`, `nav-buttons-container`, `nav-action-button` |
| Scrollable sidebar list | `nav-files-container` |
| List rows | `tree-item` > `tree-item-self` > `tree-item-icon` + `tree-item-inner` + `tree-item-flair-outer` |
| Right-side flair | `tree-item-flair-outer` > `tree-item-flair` |
| Pill / badge | `.tag` |
| Empty state | `pane-empty` |

When custom CSS is unavoidable:
- Always use Obsidian CSS variables (`--text-muted`, `--interactive-accent`, `--font-ui-small`, `--icon-s`, `--size-4-2`, …) — never hardcoded colours/px/font sizes. Use `--icon-xs`/`--icon-s` for icons.
- Custom classes go in `styles.css` with the `llm-` prefix. Never inline `element.style.*` in TypeScript — use `.addClass()` with a named class; toggle visibility via the `.llm-hidden` utility (not `style.display`). Inline `el.style.*` is for genuinely dynamic values only (computed sizes/positions). See `.claude/rules/obsidian-styling.md`.
- **Never `!important`** — the review scanner flags it and it blocks theme/snippet overrides. When a rule must win, raise specificity by repeating the class selector (`.x.x` / `.x.x.x`) instead. `npm run lint:css` enforces this and CI gates it; the reasoning and trade-offs are in `docs/styling-important-policy.md`.
- Writing hover/focus/active states for a list row? Stop — use `tree-item-self`, which already has them.

## Key Files

- `src/Plugin/ObsidianAgent/ObsidianAgent.ts` — system prompt builder, `registerTools()`, `invoke_assistant`
- `src/WebSearch/SearxngService.ts` — SearXNG wrapper, `SearxngHttpError`, `formatResults()`
- `src/Assistants/AssistantManager.ts` / `src/Projects/ProjectManager.ts` — discovery, parsing, hot-reload, create/delete
- `src/Memory/MemoryService.ts` — memory extraction, dedup, recall, persistence
- `src/services/AgentLoop.ts` / `src/services/ObsidianToolRegistry.ts` — agent tool loop and tool definitions
- `src/Types/types.ts` — TypeScript interfaces (ChatParams, ImageParams, RAGSettings, MemorySettings, ProjectSettings, AssistantSettings, ObsidianAgentSettings, …)
- `src/utils/constants.ts` — provider/model/endpoint constants
- `src/utils/models.ts` — model configuration definitions
- `src/utils/utils.ts` — API validation and helpers

## Constants Convention

All endpoint type strings live in `src/utils/constants.ts` and must be imported as constants — never compared against raw string literals. Endpoint constants: `chat`, `messages`, `images`, `claudeCodeEndpoint`. Provider constants: `openAI`, `claude`, `claudeCode`, `gemini`, `mistral`, `ollama`, `lmStudio`, `GPT4All`.
