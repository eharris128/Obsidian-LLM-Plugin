import LLMPlugin from "main";
import { App, ButtonComponent, Modal, normalizePath, Notice, TFile } from "obsidian";
import { getErrorMessage } from "utils/errorUtils";

/** Edits a guidance markdown file (AGENTS.md, PROJECT.md, …), creating it from `template` if missing. */
export class GuidanceEditorModal extends Modal {
	private readonly filePath: string;

	constructor(
		private readonly plugin: LLMPlugin,
		filePath: string,
		private readonly template: string,
	) {
		super(plugin.app);
		// The path comes from a settings field the user types into ("AI//AGENTS.md", a leading slash, …).
		this.filePath = normalizePath(filePath);
	}

	async onOpen() {
		const { contentEl } = this;
		const app = this.plugin.app;

		let tfile: TFile;
		const existing = app.vault.getAbstractFileByPath(this.filePath);
		if (existing instanceof TFile) {
			tfile = existing;
		} else {
			const dir = this.filePath.includes("/")
				? this.filePath.substring(0, this.filePath.lastIndexOf("/"))
				: "";
			if (dir) {
				try { await app.vault.adapter.mkdir(dir); } catch { /* already exists */ }
			}
			try {
				tfile = await app.vault.create(this.filePath, this.template);
			} catch (e) {
				new Notice(`Could not create ${this.filePath}: ${getErrorMessage(e)}`);
				this.close();
				return;
			}
		}

		const content = await app.vault.read(tfile);
		const fileName = this.filePath.includes("/")
			? this.filePath.substring(this.filePath.lastIndexOf("/") + 1)
			: this.filePath;

		contentEl.addClass("llm-guidance-editor-panel");
		contentEl.createEl("h2", { text: fileName, cls: "llm-guidance-editor-title" });
		contentEl.createEl("p", { text: this.filePath, cls: "llm-guidance-editor-path" });

		const textarea = contentEl.createEl("textarea", { cls: "llm-guidance-editor-textarea" });
		textarea.value = content;
		window.requestAnimationFrame(() => {
			textarea.focus();
			textarea.setSelectionRange(0, 0);
			textarea.scrollTop = 0;
		});

		const buttonRow = contentEl.createDiv({ cls: "modal-button-container" });
		new ButtonComponent(buttonRow).setButtonText("Cancel").onClick(() => this.close());
		new ButtonComponent(buttonRow)
			.setButtonText("Save")
			.setCta()
			.onClick(async () => {
				const file = app.vault.getAbstractFileByPath(this.filePath);
				if (file instanceof TFile) {
					await app.vault.modify(file, textarea.value);
					new Notice(`Saved ${fileName}`);
					this.plugin.refreshAllChips?.();
				}
				this.close();
			});
	}

	onClose() {
		this.contentEl.empty();
	}
}

export class ShellCommandWarningModal extends Modal {
	constructor(app: App, private readonly onConfirm: () => void | Promise<void>) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.createEl("h2", { text: "⚠ Enable Shell Command Tool?" });
		contentEl.createEl("p", {
			text: "The run_shell_command tool lets the AI execute arbitrary shell commands on your computer — it can read, write, or delete any file and run any program.",
		});
		contentEl.createEl("p", {
			text: "Only enable this if you understand the risks and trust the prompts you send to the agent. A rogue or poorly-worded prompt could cause irreversible damage.",
		});
		contentEl.createEl("p", {
			cls: "llm-shell-warning-note",
			text: "Tip: use it for read-only tasks like 'git log' or 'grep' — avoid prompts that ask the agent to write or delete files via the shell.",
		});

		const btnRow = contentEl.createDiv({ cls: "llm-shell-warning-buttons" });
		new ButtonComponent(btnRow).setButtonText("Cancel").onClick(() => this.close());
		new ButtonComponent(btnRow)
			.setButtonText("Yes, enable shell commands")
			.setDestructive()
			.onClick(() => {
				this.close();
				void this.onConfirm();
			});
	}

	onClose() {
		this.contentEl.empty();
	}
}

/** Asks before a chat goes into Bypass mode, where the agent changes the vault and runs commands without asking. */
export class BypassWarningModal extends Modal {
	constructor(app: App, private readonly onConfirm: () => void | Promise<void>) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.createEl("h2", { text: "⚠ Turn on Bypass for this chat?" });
		contentEl.createEl("p", {
			text: "In Bypass mode nothing asks first: the agent can create, change and delete notes, and run commands if you enabled the shell tool, without showing you a card.",
		});
		contentEl.createEl("p", {
			cls: "llm-shell-warning-note",
			text: "The hard limits still apply (the vault's settings folder and anything outside the vault stay off limits). Bypass lasts for this chat until you switch mode or close it.",
		});
		const btnRow = contentEl.createDiv({ cls: "llm-shell-warning-buttons" });
		new ButtonComponent(btnRow).setButtonText("Cancel").onClick(() => this.close());
		new ButtonComponent(btnRow)
			.setButtonText("Turn on Bypass")
			.setDestructive()
			.onClick(() => {
				this.close();
				void this.onConfirm();
			});
	}

	onClose() {
		this.contentEl.empty();
	}
}
