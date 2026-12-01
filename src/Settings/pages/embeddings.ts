import { Notice, SettingDefinitionItem } from "obsidian";
import type { SettingsContext } from "Settings/bindings";
import { DEFAULT_EMBEDDING_MODELS, EmbeddingProvider, EmbeddingService } from "RAG/EmbeddingService";
import { getErrorMessage } from "utils/errorUtils";

/** How long to wait after the last keystroke in the model field before wiping and rebuilding the index. */
const MODEL_REINDEX_DELAY_MS = 1500;
/** Module-level so a re-render of the settings (which rebuilds the closures below) can still cancel it. */
let modelReindexTimer: number | undefined;
function cancelPendingModelReindex() {
	if (modelReindexTimer !== undefined) {
		window.clearTimeout(modelReindexTimer);
		modelReindexTimer = undefined;
	}
}

export function embeddingsItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin, bindings } = ctx;
	const settings = plugin.settings;
	const provider = (): EmbeddingProvider => settings.ragSettings.embeddingProvider ?? "onnx";

	/** Clear and rebuild the index after the provider/model changed. */
	const reindex = async (reason: string) => {
		plugin.initVaultIndexer();
		const indexer = plugin.vaultIndexer;
		if (!indexer) return;
		await indexer.clearIndex();
		new Notice(`${reason} — re-indexing vault…`);
		indexer
			.indexVault(settings.ragSettings.excludedFolders)
			.then(async ({ indexed, skipped }) => {
				settings.ragSettings.lastIndexed = Date.now();
				settings.ragSettings.indexedFileCount = indexer.indexedFileCount;
				await plugin.saveSettings();
				new Notice(`✓ Vault indexed — ${indexed} updated, ${skipped} unchanged.`);
			})
			.catch((e: unknown) => new Notice(`Indexing failed: ${getErrorMessage(e)}`));
	};

	const providerNotes: Record<string, string> = {
		openai: "Uses your OpenAI API key from the API Keys settings.",
		gemini: "Uses your Gemini API key from the API Keys settings.",
		ollama: `Uses your Ollama server (${settings.ollamaHost ?? "http://localhost:11434"}). Ensure the model is pulled.`,
		lmStudio: `Uses your LM Studio server (${settings.lmStudioHost ?? "http://localhost:1234"}). Load an embedding model in LM Studio first.`,
	};

	const onnxStatusDesc = () =>
		EmbeddingService.isOnnxLoaded()
			? "Model ready — Xenova/all-mpnet-base-v2 (runs in-process)"
			: settings.ragSettings.modelCached
				? "Model cached — will load on next use"
				: "Model not downloaded (~90 MB on first use)";

	const lastIndexedText = () => {
		const rag = settings.ragSettings;
		return rag.lastIndexed
			? `Last indexed: ${new Date(rag.lastIndexed).toLocaleString()} · ${rag.indexedFileCount} file(s)`
			: "Not yet indexed.";
	};

	return [
		{
			type: "group",
			items: [
				{
					name: "Embedding provider",
					desc: "ONNX runs in-process (no server needed). External providers use your existing API keys / local servers.",
					control: {
						type: "dropdown",
						key: bindings.bind<string>(
							"embeddings.provider",
							provider,
							async (value) => {
								cancelPendingModelReindex(); // the provider change re-indexes right now
								settings.ragSettings.embeddingProvider = value as EmbeddingProvider;
								settings.ragSettings.embeddingModel = DEFAULT_EMBEDDING_MODELS[value as EmbeddingProvider];
								await plugin.saveSettings();
								await reindex("Embedding provider changed");
								// Provider-specific rows (and the model row's text) change.
								ctx.update();
							},
						),
						options: {
							onnx: "ONNX (local, no server)",
							ollama: "Ollama",
							openai: "OpenAI",
							gemini: "Gemini",
							lmStudio: "LM Studio",
						},
					},
				},
				{
					name: "Model status",
					desc: onnxStatusDesc(),
					visible: () => provider() === "onnx",
					render: (setting) => {
						const loaded = EmbeddingService.isOnnxLoaded();
						const cached = settings.ragSettings.modelCached;
						setting.addButton((button) => {
							button.setButtonText(loaded ? "Loaded" : cached ? "Load now" : "Download & load");
							if (loaded) button.setDisabled(true);
							button.onClick(async () => {
								button.setButtonText("Downloading…").setDisabled(true);
								setting.setDesc("Downloading model…");
								try {
									await EmbeddingService.loadOnnx((progress) => {
										setting.setDesc(`Downloading… ${Math.round(progress)}%`);
									});
									settings.ragSettings.modelCached = true;
									await plugin.saveSettings();
									plugin.initVaultIndexer();
									setting.setDesc("Model ready — Xenova/all-mpnet-base-v2 (runs in-process)");
									button.setButtonText("Loaded").setDisabled(true);
									new Notice("✓ Embedding model loaded successfully.");
								} catch (e) {
									new Notice(`Failed to load embedding model: ${getErrorMessage(e)}`);
									setting.setDesc("Download failed — check console for details.");
									button.setButtonText(cached ? "Retry" : "Download & load").setDisabled(false);
								}
							});
						});
					},
				},
				{
					name: "Embedding model",
					desc: providerNotes[provider()] ?? "",
					visible: () => provider() !== "onnx",
					control: {
						type: "text",
						key: bindings.bind<string>(
							"embeddings.model",
							() => settings.ragSettings.embeddingModel || DEFAULT_EMBEDDING_MODELS[provider()],
							async (value) => {
								settings.ragSettings.embeddingModel = value || DEFAULT_EMBEDDING_MODELS[provider()];
								await plugin.saveSettings();
								// This runs on every keystroke, and a re-index clears the whole index first, so wait
								// until typing has stopped.
								cancelPendingModelReindex();
								modelReindexTimer = window.setTimeout(() => {
									modelReindexTimer = undefined;
									void reindex("Embedding model changed");
								}, MODEL_REINDEX_DELAY_MS);
							},
						),
						placeholder: DEFAULT_EMBEDDING_MODELS[provider()],
					},
				},
				{
					name: "Results per query",
					desc: "How many note chunks to retrieve and inject as context (1–10).",
					control: { type: "slider", key: "ragSettings.topK", min: 1, max: 10, step: 1 },
				},
			],
		},
		{
			type: "group",
			heading: "Indexing",
			items: [
				{
					name: "Excluded folders",
					desc: "Comma-separated vault-root folder paths to skip (e.g. Templates, Archive).",
					control: {
						type: "text",
						key: bindings.bind<string>(
							"embeddings.excludedFolders",
							() => settings.ragSettings.excludedFolders.join(", "),
							async (value) => {
								settings.ragSettings.excludedFolders = value
									.split(",")
									.map((s) => s.trim())
									.filter(Boolean);
								await plugin.saveSettings();
							},
						),
						placeholder: "Templates, Archive",
					},
				},
				{
					name: "Index vault",
					desc: lastIndexedText(),
					render: (setting) => {
						setting.addButton((button) => {
							button.setButtonText("Index now").setCta();
							button.onClick(async () => {
								if (!plugin.vaultIndexer) {
									new Notice("Vault search is not configured. Check your embedding settings.");
									return;
								}
								button.setButtonText("Indexing…").setDisabled(true);
								setting.setDesc("Indexing your vault…");
								try {
									const { indexed, skipped } = await plugin.vaultIndexer.indexVault(
										settings.ragSettings.excludedFolders,
										({ indexed: done, total }) => {
											setting.setDesc(`Indexing… ${done}/${total} files`);
										},
									);
									settings.ragSettings.lastIndexed = Date.now();
									settings.ragSettings.indexedFileCount = plugin.vaultIndexer.indexedFileCount;
									await plugin.saveSettings();
									new Notice(`✓ Vault indexed — ${indexed} updated, ${skipped} unchanged.`);
								} catch (e) {
									new Notice(`Indexing failed: ${getErrorMessage(e)}`);
								} finally {
									setting.setDesc(lastIndexedText());
									button.setButtonText("Index now").setDisabled(false);
								}
							});
						});
					},
				},
			],
		},
	];
}
