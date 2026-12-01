import { ButtonComponent, SettingDefinitionItem, SettingGroupItem } from "obsidian";
import type { SettingsContext } from "Settings/bindings";

const WHISPER_MODELS = [
	"tiny", "tiny.en",
	"base", "base.en",
	"small", "small.en",
	"medium", "medium.en",
	"large-v2", "large-v3",
];

export function transcriptionItems(ctx: SettingsContext): SettingDefinitionItem[] {
	const { plugin, bindings } = ctx;
	const s = plugin.settings.whisperSettings;
	const enabled = () => plugin.settings.whisperSettings.enabled;
	const sidecar = () => enabled() && plugin.settings.whisperSettings.backend === "sidecar";
	const openai = () => enabled() && plugin.settings.whisperSettings.backend === "openai";

	const hasKey = !!plugin.settings.openAIAPIKey;

	return [
		{
			type: "group",
			items: [
				{
					name: "Enable Whisper transcription",
					desc:
						"Adds a microphone button to the chat input for voice messages, and a " +
						'"Transcribe audio file" command for converting audio files to notes.',
					control: {
						type: "toggle",
						key: bindings.bind<boolean>(
							"whisper.enabled",
							enabled,
							async (value) => {
								plugin.settings.whisperSettings.enabled = value;
								await plugin.saveSettings();
								plugin.initWhisperService();
								plugin.refreshAllMicButtons();
							},
						),
					},
				},
			],
		},
		{
			type: "group",
			heading: "Backend",
			visible: enabled,
			items: [
				{
					name: "Transcription backend",
					desc:
						"OpenAI uses your existing API key — zero setup, audio sent to OpenAI. " +
						"Local sidecar uses a Python server running on your machine — fully private.",
					control: {
						type: "dropdown",
						key: "whisperSettings.backend",
						options: {
							openai: "OpenAI Whisper API",
							sidecar: "Local sidecar (whisper-server.py)",
						},
					},
				},
				{
					name: "OpenAI API key",
					desc: hasKey
						? "✓ OpenAI API key is configured. Uses the whisper-1 model."
						: "⚠ No OpenAI API key found. Add one under Settings → OpenAI.",
					searchable: false,
					visible: openai,
				},
				{
					name: "Sidecar server URL",
					desc: "URL of your running whisper-server.py instance.",
					visible: sidecar,
					control: { type: "text", key: "whisperSettings.sidecarHost", placeholder: "http://localhost:8765" },
				},
				{
					name: "Model",
					desc: "Whisper model loaded by the sidecar. Larger models are more accurate but slower and require more RAM.",
					visible: sidecar,
					control: {
						type: "dropdown",
						key: "whisperSettings.whisperModel",
						defaultValue: "medium.en",
						options: Object.fromEntries(WHISPER_MODELS.map((m) => [m, m])),
					},
				},
			],
		},
		{
			type: "group",
			heading: "Sidecar Setup",
			visible: sidecar,
			items: [sidecarWizardRow(ctx)],
		},
		{
			type: "group",
			heading: "Connection",
			visible: enabled,
			items: [
				{
					name: "Test connection",
					desc: "Verify the backend is reachable and the API key / server URL is correct.",
					render: (setting) => {
						const statusEl = setting.descEl.createDiv({ cls: "llm-whisper-status" });
						setting.addButton((button) => {
							button.setButtonText("Test connection");
							button.onClick(async () => {
								button.setButtonText("Testing…").setDisabled(true);
								statusEl.setText("");
								statusEl.removeClass("llm-whisper-status-ok", "llm-whisper-status-err");

								if (!plugin.whisperService) plugin.initWhisperService();
								const result = await plugin.whisperService!.checkHealth();
								if (result.ok) {
									statusEl.setText(`✓ Connected — model: ${result.model}`);
									statusEl.addClass("llm-whisper-status-ok");
								} else {
									statusEl.setText(`✗ ${result.error ?? "Could not connect"}`);
									statusEl.addClass("llm-whisper-status-err");
								}
								button.setButtonText("Test connection").setDisabled(false);
							});
						});
					},
				},
			],
		},
		{
			type: "group",
			heading: "Transcription Options",
			visible: enabled,
			items: [
				{
					name: "Language",
					desc:
						'ISO language code for transcription (e.g. "en", "ja", "fr"). ' +
						"Leave blank for automatic language detection.",
					control: {
						type: "text",
						key: bindings.bind<string>(
							"whisper.language",
							() => s.language,
							async (value) => {
								plugin.settings.whisperSettings.language = value.trim();
								await plugin.saveSettings();
							},
						),
						placeholder: "auto-detect",
					},
				},
				{
					name: "Include timestamps",
					desc: "Prefix each segment with a [MM:SS] timestamp in transcription notes.",
					control: { type: "toggle", key: "whisperSettings.includeTimestamps" },
				},
			],
		},
		{
			type: "group",
			heading: "Voice Input",
			visible: enabled,
			items: [
				{
					name: "Auto-send voice transcript",
					desc:
						"When enabled, voice recordings are sent as chat messages immediately after " +
						"transcription. When disabled, the transcript is placed in the input field for review first.",
					control: { type: "toggle", key: "whisperSettings.autoSend" },
				},
			],
		},
		{
			type: "group",
			heading: "File Transcription",
			visible: enabled,
			items: [
				{
					name: "Output folder",
					desc: 'Vault folder where transcription notes are created (e.g. "Transcripts").',
					// A text control, not a folder picker: "Transcripts" often doesn't exist yet, and the first transcription creates it (or asks).
					control: {
						type: "text",
						key: bindings.bind<string>(
							"whisper.outputFolder",
							() => s.outputFolder,
							async (value) => {
								plugin.settings.whisperSettings.outputFolder = value.trim() || "Transcripts";
								await plugin.saveSettings();
							},
						),
						placeholder: "Transcripts",
					},
				},
				{
					name: "Auto-open note after transcription",
					desc: "Automatically open the created note when transcription completes.",
					control: { type: "toggle", key: "whisperSettings.autoOpenNote" },
				},
			],
		},
	];
}

/**
 * Interactive Python/dependency/server status + install/start buttons.
 * No declarative equivalent, so it is a `render` row; the returned cleanup stops the status poll
 * when the row is torn down (page closed or definitions re-rendered).
 */
function sidecarWizardRow(ctx: SettingsContext): SettingGroupItem {
	const { plugin } = ctx;
	return {
		name: "Local sidecar",
		desc: "Set up the Python environment and start the local whisper server.",
		searchable: false,
		render: (setting) => {
			const root = setting.settingEl;
			root.addClass("llm-whisper-setup-setting");
			const wrap = root.createDiv({ cls: "llm-whisper-setup" });

			const pythonRow = wrap.createDiv({ cls: "llm-whisper-env-row" });
			const depsRow = wrap.createDiv({ cls: "llm-whisper-env-row" });
			const serverRow = wrap.createDiv({ cls: "llm-whisper-env-row" });

			const setRow = (row: HTMLElement, icon: string, label: string, mod: "ok" | "warn" | "err" | "checking") => {
				row.empty();
				row.createSpan({ cls: `llm-whisper-env-icon llm-whisper-env-${mod}`, text: icon });
				row.createSpan({ cls: "llm-whisper-env-label", text: label });
			};
			setRow(pythonRow, "⏳", "Checking Python…", "checking");
			setRow(depsRow, "⏳", "Checking dependencies…", "checking");
			setRow(serverRow, "⏳", "Checking server…", "checking");

			const logEl = wrap.createEl("pre", { cls: "llm-whisper-setup-log llm-hidden" });
			const btnRow = wrap.createDiv({ cls: "llm-whisper-btn-row" });
			let pollTimer: number | null = null;
			let disposed = false;

			const stopPolling = () => {
				if (pollTimer !== null) {
					window.clearInterval(pollTimer);
					pollTimer = null;
				}
			};

			const refreshStatus = async (): Promise<void> => {
				const mgr = plugin.sidecarManager;
				const status = await mgr.getEnvStatus();
				if (disposed) return;

				if (status.python.found) {
					setRow(pythonRow, "✓", `Python ${status.python.version}`, "ok");
				} else {
					setRow(pythonRow, "✗", "Python 3 not found", "err");
					const link = pythonRow.createEl("a", { text: " → Download Python", href: "#", cls: "llm-whisper-env-link" });
					link.addEventListener("click", (e) => {
						e.preventDefault();
						mgr.openPythonDownloadPage();
					});
				}

				if (!status.python.found) setRow(depsRow, "–", "Install Python first", "warn");
				else if (status.deps.installed) setRow(depsRow, "✓", "Dependencies installed", "ok");
				else setRow(depsRow, "✗", `Missing: ${status.deps.missing.join(", ")}`, "err");

				if (status.server.running) {
					setRow(serverRow, "✓", `Server running — model: ${status.server.model}`, "ok");
					stopPolling();
				} else if (mgr.isServerOwned) {
					setRow(serverRow, "⏳", "Server starting… (model may be downloading)", "checking");
					if (pollTimer === null) {
						pollTimer = window.setInterval(() => {
							void (async () => {
								const st = await plugin.sidecarManager.getServerStatus();
								if (st.running) {
									stopPolling();
									await refreshStatus();
								}
							})();
						}, 5000);
					}
				} else {
					setRow(serverRow, "○", "Server not running", "warn");
					stopPolling();
				}

				btnRow.empty();

				if (status.python.found && !status.deps.installed) {
					const installBtn = new ButtonComponent(btnRow).setButtonText("Install dependencies").setCta();
					installBtn.onClick(async () => {
						installBtn.setButtonText("Installing…").setDisabled(true);
						logEl.textContent = "";
						logEl.removeClass("llm-hidden");
						try {
							await plugin.sidecarManager.installDependencies((line) => {
								logEl.textContent += line + "\n";
								logEl.scrollTop = logEl.scrollHeight;
							});
							logEl.textContent += "\n✓ Done! Refreshing status…";
						} catch (err) {
							logEl.textContent += `\n✗ ${err instanceof Error ? err.message : String(err)}`;
						}
						await refreshStatus();
					});
				}

				if (status.python.found && status.deps.installed) {
					const serverBtn = new ButtonComponent(btnRow);
					if (status.server.running || mgr.isServerOwned) {
						serverBtn.setButtonText("Stop server");
						serverBtn.onClick(async () => {
							plugin.sidecarManager.stopServer();
							await new Promise((r) => window.setTimeout(r, 800));
							await refreshStatus();
						});
					} else {
						serverBtn.setButtonText("Start server").setCta();
						serverBtn.onClick(async () => {
							logEl.textContent = "";
							logEl.removeClass("llm-hidden");
							plugin.sidecarManager.startServer((line) => {
								logEl.textContent += line + "\n";
								logEl.scrollTop = logEl.scrollHeight;
							});
							serverBtn.setButtonText("Starting…").setDisabled(true);
							await new Promise((r) => window.setTimeout(r, 2500));
							await refreshStatus();
						});
					}
				}

				new ButtonComponent(btnRow).setButtonText("Refresh").onClick(() => refreshStatus());
			};

			// Rows hidden with `visible` are still rendered, so don't probe Python and the server until
			// the wizard is actually on screen (Whisper on, sidecar backend chosen, page scrolled to it).
			let started = false;
			const observer = new IntersectionObserver((entries) => {
				if (started || disposed || !entries.some((e) => e.isIntersecting)) return;
				started = true;
				observer.disconnect();
				void refreshStatus();
			});
			observer.observe(root);

			return () => {
				disposed = true;
				observer.disconnect();
				stopPolling();
			};
		},
	};
}
