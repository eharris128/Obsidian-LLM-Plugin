import { Notice, Setting, SettingGroup, SettingPage } from "obsidian";
import type { SettingsContext } from "Settings/bindings";
import { GuidanceEditorModal } from "Settings/modals";

/**
 * Pages whose rows come from live registries (skills, projects, assistants).
 * Declarative `items` are fixed when the tab renders, but a page `factory` is
 * called each time the page opens, so these re-read their data on every visit.
 */
abstract class LiveListPage extends SettingPage {
	private open = false;

	constructor(protected readonly ctx: SettingsContext, title: string) {
		super();
		this.title = title;
	}

	protected abstract render(): void;

	display(): void {
		this.open = true;
		this.rerender();
	}

	hide(): void {
		this.open = false;
		super.hide();
	}

	protected get isOpen(): boolean {
		return this.open;
	}

	protected rerender(): void {
		this.containerEl.empty();
		this.render();
	}
}

const slugify = (name: string, fallback: string) =>
	name
		.toLowerCase()
		.replace(/[^\w\s-]/g, "")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 60) || fallback;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ── Skills ──────────────────────────────────────────────────────────────────

export class SkillsPage extends LiveListPage {
	constructor(ctx: SettingsContext) {
		super(ctx, "Skills");
	}

	protected render(): void {
		const { plugin } = this.ctx;
		const skillsFolder = plugin.skillsFolder;
		const el = this.containerEl;

		if (!skillsFolder) {
			el.createEl("p", { cls: "pane-empty", text: "Set a Root Vault Folder in General settings to enable skills." });
			return;
		}

		const skills = plugin.skillRegistry?.getSkills() ?? [];
		if (skills.length === 0) {
			el.createEl("p", {
				cls: "pane-empty",
				text: `No skills found in ${skillsFolder}. Add subfolders containing a SKILL.md file.`,
			});
			// The registry may not have loaded yet (onLayoutReady race). Reload once and re-render
			// only if skills were actually found, to avoid a flash loop.
			void plugin.skillRegistry?.reloadAll().then(() => {
				if (this.isOpen && (plugin.skillRegistry?.getSkills().length ?? 0) > 0) this.rerender();
			});
			return;
		}

		const group = new SettingGroup(el).setHeading("Skills");
		new Setting(el).setDesc(
			`Enable or disable skills globally. Skills are invoked with / in the chat input or via the + menu. ` +
			`Skill files live in ${skillsFolder}.`,
		);
		for (const skill of skills) {
			group.addSetting((setting) => {
				setting
					.setName(skill.name)
					.setDesc(
						[
							skill.description,
							`Invoke with /${skill.id}`,
							skill.allowedTools.length > 0 ? `Tools: ${skill.allowedTools.join(", ")}` : "All tools allowed",
						]
							.filter(Boolean)
							.join(" · "),
					)
					.addToggle((toggle) => {
						toggle.setValue(!!plugin.settings.skillsSettings?.enabledSkills?.[skill.id]);
						toggle.onChange(async (value) => {
							if (!plugin.settings.skillsSettings) return;
							plugin.settings.skillsSettings.enabledSkills[skill.id] = value;
							await plugin.saveSettings();
						});
					});
			});
		}
	}
}

// ── Projects ────────────────────────────────────────────────────────────────

export class ProjectsPage extends LiveListPage {
	constructor(ctx: SettingsContext) {
		super(ctx, "Projects");
	}

	protected render(): void {
		const { plugin } = this.ctx;
		let newName = "";
		let newDescription = "";

		new SettingGroup(this.containerEl)
			.setHeading("New Project")
			.addSetting((s) =>
				void s.setName("Project name")
					.setDesc("Used as the display name and folder slug (spaces become hyphens).")
					.addText((t) => t.setPlaceholder("e.g. My Research Project").onChange((v) => { newName = v; })),
			)
			.addSetting((s) =>
				void s.setName("Description")
					.setDesc("One-line summary shown in the project switcher.")
					.addText((t) => t.setPlaceholder("e.g. Notes and analysis for my research").onChange((v) => { newDescription = v; })),
			)
			.addSetting((s) =>
				void s.addButton((btn) =>
					btn.setButtonText("Create project").setCta().onClick(async () => {
						const name = newName.trim();
						if (!name) {
							new Notice("Please enter a project name.");
							return;
						}
						const filePath = await plugin.projectManager.createProject(
							slugify(name, "project"),
							name,
							newDescription.trim(),
						);
						if (!filePath) {
							new Notice("Failed to create project.");
							return;
						}
						new Notice(`✓ Project "${name}" created.`);
						this.rerender();
						new GuidanceEditorModal(plugin, filePath, "").open();
					}),
				),
			);

		const projects = plugin.projectManager?.getProjects() ?? [];
		if (projects.length === 0) return;

		const list = new SettingGroup(this.containerEl).setHeading(plural(projects.length, "Project"));
		for (const project of projects) {
			const descParts: string[] = [];
			if (project.description) descParts.push(project.description);
			if (project.pinnedNotes.length > 0) descParts.push(`${plural(project.pinnedNotes.length, "pinned note")}`);

			list.addSetting((s) =>
				void s.setName(project.name)
					.setDesc(descParts.join(" · ") || project.id)
					.addButton((btn) =>
						btn.setIcon("pencil").setTooltip("Edit PROJECT.md").onClick(() => {
							new GuidanceEditorModal(plugin, project.filePath, "").open();
						}),
					)
					.addButton((btn) =>
						btn.setIcon("trash").setTooltip("Delete project").setDestructive().onClick(async () => {
							await plugin.projectManager.deleteProject(project.id);
							new Notice(`Project "${project.name}" deleted.`);
							this.rerender();
						}),
					),
			);
		}
	}
}

// ── Assistants ──────────────────────────────────────────────────────────────

export class AssistantsPage extends LiveListPage {
	constructor(ctx: SettingsContext) {
		super(ctx, "Assistants");
	}

	protected render(): void {
		const { plugin } = this.ctx;
		let newName = "";
		let newDescription = "";

		new SettingGroup(this.containerEl)
			.setHeading("New Assistant")
			.addSetting((s) =>
				void s.setName("Name")
					.setDesc("Display name and folder slug (spaces become hyphens).")
					.addText((t) => t.setPlaceholder("e.g. Research Helper").onChange((v) => { newName = v; })),
			)
			.addSetting((s) =>
				void s.setName("Description")
					.setDesc("One-line summary of this assistant's purpose.")
					.addText((t) => t.setPlaceholder("e.g. Helps me synthesize research notes").onChange((v) => { newDescription = v; })),
			)
			.addSetting((s) =>
				void s.addButton((btn) =>
					btn.setButtonText("Create assistant").setCta().onClick(async () => {
						const name = newName.trim();
						if (!name) {
							new Notice("Please enter an assistant name.");
							return;
						}
						const filePath = await plugin.assistantManager.createAssistant(
							slugify(name, "assistant"),
							name,
							newDescription.trim(),
						);
						if (!filePath) {
							new Notice("Failed to create assistant.");
							return;
						}
						new Notice(`✓ Assistant "${name}" created.`);
						const file = plugin.app.vault.getFileByPath(filePath);
						if (file) await plugin.app.workspace.getLeaf(false).openFile(file);
						this.rerender();
					}),
				),
			);

		const assistants = plugin.assistantManager?.getAssistants() ?? [];
		if (assistants.length === 0) return;

		const list = new SettingGroup(this.containerEl).setHeading(plural(assistants.length, "Assistant"));
		for (const assistant of assistants) {
			const descParts: string[] = [];
			if (assistant.description) descParts.push(assistant.description);
			if (assistant.enabledSkills.length > 0) descParts.push(plural(assistant.enabledSkills.length, "skill"));
			if (assistant.allowedTools.length > 0) descParts.push(plural(assistant.allowedTools.length, "tool"));

			list.addSetting((s) =>
				void s.setName(assistant.name)
					.setDesc(descParts.join(" · ") || assistant.id)
					.addButton((btn) =>
						btn.setIcon("pencil").setTooltip("Edit ASSISTANT.md").onClick(() => {
							new GuidanceEditorModal(plugin, assistant.filePath, "").open();
						}),
					)
					.addButton((btn) =>
						btn.setIcon("trash").setTooltip("Delete assistant").setDestructive().onClick(async () => {
							await plugin.assistantManager.deleteAssistant(assistant.id);
							new Notice(`Assistant "${assistant.name}" deleted.`);
							this.rerender();
						}),
					),
			);
		}
	}
}

// ── Obsidian Agent: which skills / assistants it may use ────────────────────

export class AgentSkillsPage extends LiveListPage {
	constructor(ctx: SettingsContext) {
		super(ctx, "Available skills");
	}

	protected render(): void {
		const { plugin } = this.ctx;
		const s = plugin.settings.obsidianAgentSettings;
		const skills = plugin.skillRegistry?.getSkills() ?? [];

		this.containerEl.createEl("p", {
			cls: "setting-item-description",
			text:
				skills.length > 0
					? "Choose which skills the Obsidian Agent can invoke. Deselecting a skill hides it from the agent's context entirely."
					: "No skills found. Create skill folders in your AI/Skills/ directory.",
		});
		const group = new SettingGroup(this.containerEl);
		for (const skill of skills) {
			group.addSetting((setting) =>
				void setting
					.setName(skill.name)
					.setDesc(skill.description || `/${skill.id}`)
					.addToggle((toggle) =>
						toggle.setValue(s.availableSkills[skill.id] !== false).onChange(async (value) => {
							plugin.settings.obsidianAgentSettings.availableSkills[skill.id] = value;
							await plugin.saveSettings();
						}),
					),
			);
		}
	}
}

export class AgentAssistantsPage extends LiveListPage {
	constructor(ctx: SettingsContext) {
		super(ctx, "Available assistants");
	}

	protected render(): void {
		const { plugin } = this.ctx;
		const s = plugin.settings.obsidianAgentSettings;
		const assistants = plugin.assistantManager?.getAssistants() ?? [];

		this.containerEl.createEl("p", {
			cls: "setting-item-description",
			text:
				assistants.length > 0
					? "Choose which assistants the agent can route sub-tasks to via the invoke_assistant tool."
					: "No assistants found. Create assistant folders in your AI/Assistants/ directory.",
		});
		const group = new SettingGroup(this.containerEl);
		for (const assistant of assistants) {
			group.addSetting((setting) =>
				void setting
					.setName(assistant.name)
					.setDesc(assistant.description || assistant.id)
					.addToggle((toggle) =>
						toggle.setValue(s.availableAssistants[assistant.id] !== false).onChange(async (value) => {
							plugin.settings.obsidianAgentSettings.availableAssistants[assistant.id] = value;
							await plugin.saveSettings();
						}),
					),
			);
		}
	}
}
