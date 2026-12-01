/** Keep the Pi transcript visible while editing a draft in Emacs from Ghostel. */
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATUS = "ghostel-emacs-editor";

export default function ghostelEmacsEditor(pi: ExtensionAPI) {
	// Ghostel sets this for its local shells. Do not change any other terminal's editor.
	if (process.platform !== "win32" || !process.env.EMACS_GHOSTEL_PATH) return;

	let active: { controller: AbortController; done: Promise<void> } | undefined;

	async function edit(ctx: ExtensionContext, signal: AbortSignal) {
		const original = ctx.ui.getEditorText();
		let directory: string | undefined;
		let keepFile = false;
		try {
			ctx.ui.setStatus(STATUS, "Editing in Emacs · C-x # to return");
			directory = await mkdtemp(join(tmpdir(), "pi-ghostel-editor-"));
			const file = join(directory, "prompt.md");
			await writeFile(file, original, "utf8");
			if (signal.aborted) return;

			// pi.exec uses pipes, not the Ghostel console. The Emacs server opens
			// the frame; Pi never stops the TUI or leaves the alternate screen.
			const result = await pi.exec("emacsclientw.exe", ["-c", file], { cwd: ctx.cwd, signal });
			if (signal.aborted) return;
			const saved = (await readFile(file, "utf8")).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
			if (signal.aborted) return;
			if (result.code !== 0) {
				keepFile = saved !== original;
				const detail = result.stderr.trim() || `exit code ${result.code}`;
				ctx.ui.notify(`Emacs editor failed: ${detail}.${keepFile ? ` Edited draft kept at ${file}` : " Pi draft unchanged."}`, "error");
				return;
			}
			// Like Pi's built-in editor, ignore the final newline added on save.
			if (saved === original) return;
			const updated = saved.replace(/\n$/, "");
			if (updated === original) return;
			if (ctx.ui.getEditorText() !== original) {
				keepFile = true;
				ctx.ui.notify(`The Pi draft changed while Emacs was open. Edited draft kept at ${file}`, "warning");
				return;
			}
			ctx.ui.setEditorText(updated);
		} catch (error) {
			if (!signal.aborted) ctx.ui.notify(`Could not edit the draft in Emacs: ${String(error)}`, "error");
		} finally {
			if (!signal.aborted) ctx.ui.setStatus(STATUS, undefined);
			if (directory && !keepFile) await rm(directory, { recursive: true, force: true }).catch(() => {});
		}
	}

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const previousFactory = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keys) => {
			const editor = previousFactory?.(tui, theme, keys) ??
				new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
			const handleInput = editor.handleInput.bind(editor);
			editor.handleInput = (data) => {
				if (!keys.matches(data, "app.editor.external")) return handleInput(data);
				if (active) {
					ctx.ui.notify("An Emacs draft is already open. Finish it with C-x #.", "info");
					return;
				}
				const controller = new AbortController();
				const done = edit(ctx, controller.signal).finally(() => { active = undefined; });
				active = { controller, done };
			};
			return editor;
		});
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		const current = active;
		if (!current) return;
		current.controller.abort();
		ctx.ui.setStatus(STATUS, undefined);
		await current.done;
	});
}
