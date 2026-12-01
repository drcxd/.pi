/** Keep the Pi transcript visible while editing a draft in Emacs from Ghostel. */
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATUS = "ghostel-emacs-editor";

// Ghostel sets INSIDE_EMACS=ghostel for its shells (TRAMP appends ",tramp:VER"
// to it) and EMACS_GHOSTEL_PATH for its local ones. Do not change any other
// terminal's editor.
function inGhostelShell() {
	const inside = process.env.INSIDE_EMACS ?? "";
	return inside.split(",")[0] === "ghostel" || Boolean(process.env.EMACS_GHOSTEL_PATH);
}

// Pi draws its own reverse-video caret and keeps the terminal cursor hidden, so
// Ghostel cannot hide that caret when Emacs focuses another window. Prefer the
// terminal cursor only inside Ghostel: Ghostel maps it to the Emacs cursor,
// which Emacs hides in non-selected windows. Pi reads this variable as the
// default for the `showHardwareCursor` setting, so an explicit value in
// settings.json still wins. Set at import time, before Pi reads its settings.
if (inGhostelShell() && process.env.PI_HARDWARE_CURSOR === undefined)
	process.env.PI_HARDWARE_CURSOR = "1";

// Windows needs `emacsclientw.exe`: the GUI client never attaches to the console,
// so Emacs cannot scribble over Pi's screen. The client on every other platform
// already behaves that way. The fallbacks only matter when PATH lacks the
// preferred name.
const EMACSCLIENTS = process.platform === "win32"
	? ["emacsclientw.exe", "emacsclient"]
	: ["emacsclient"];

type ExecResult = Awaited<ReturnType<ExtensionAPI["exec"]>>;

function commandMissing(stderr: string) {
	return /ENOENT|not recognized as an internal or external command/i.test(stderr);
}

// pi.exec uses pipes, not the Ghostel console, so the Emacs server opens a frame
// of its own (`-c`) and Pi never stops the TUI or leaves the alternate screen.
async function openInEmacs(pi: ExtensionAPI, ctx: ExtensionContext, file: string, signal: AbortSignal) {
	let result: ExecResult | undefined;
	for (const client of EMACSCLIENTS) {
		result = await pi.exec(client, ["-c", file], { cwd: ctx.cwd, signal });
		if (signal.aborted || !commandMissing(result.stderr)) return result;
	}
	return result!; // Every candidate was missing; report the last attempt.
}

export default function ghostelEmacsEditor(pi: ExtensionAPI) {
	if (!inGhostelShell()) return;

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

			const result = await openInEmacs(pi, ctx, file, signal);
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
