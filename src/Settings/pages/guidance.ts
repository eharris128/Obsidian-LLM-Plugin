import type { SettingGroupItem, TextComponent } from "obsidian";
import type { SettingsContext } from "Settings/bindings";
import { GuidanceEditorModal } from "Settings/modals";

interface GuidanceFileOptions {
	name: string;
	desc: string;
	placeholder: string;
	template: string;
	get: () => string;
	set: (path: string) => Promise<void>;
	/** Receives the text component so other settings can push a new value into it. */
	onText?: (text: TextComponent) => void;
}

/** A path input plus an "Edit" button that opens (creating if needed) the guidance file. */
export function guidanceFileItem(ctx: SettingsContext, opts: GuidanceFileOptions): SettingGroupItem {
	return {
		name: opts.name,
		desc: opts.desc,
		render: (setting) => {
			let currentPath = opts.get();
			setting.addText((text) => {
				text.setPlaceholder(opts.placeholder)
					.setValue(currentPath)
					.onChange(async (value) => {
						currentPath = value.trim();
						await opts.set(currentPath);
					});
				text.inputEl.addClass("llm-guidance-file-input");
				opts.onText?.(text);
			});
			setting.addButton((b) => {
				b.setButtonText("Edit");
				b.onClick(async () => {
					const path = currentPath || opts.placeholder;
					if (!currentPath) {
						currentPath = path;
						await opts.set(path);
					}
					new GuidanceEditorModal(ctx.plugin, path, opts.template).open();
				});
			});
		},
	};
}
