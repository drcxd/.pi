import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const widget = "editor-file-links";

// EDITOR is an executable followed by arguments, not a shell script. Support
// POSIX escapes on Linux, but preserve backslashes in Windows paths.
export function editorCommand(value: string, windows = process.platform === "win32"): string[] {
	const words: string[] = [];
	let word = "";
	let started = false;
	let quote = "";
	for (let i = 0; i < value.length; i++) {
		const c = value[i];
		if (!windows && c === "\\" && quote !== "'") {
			const next = value[i + 1];
			if (next === undefined) throw new Error("Trailing escape in EDITOR");
			if (!quote || ['"', "\\", "$", "`", "\n"].includes(next)) {
				i++;
				if (next !== "\n") {
					word += next;
					started = true;
				}
				continue;
			}
		}
		if (quote) {
			if (c === quote) quote = "";
			else word += c;
		} else if (c === '"' || c === "'") {
			quote = c;
			started = true;
		} else if (/\s/.test(c)) {
			if (started) words.push(word);
			word = "";
			started = false;
		} else {
			word += c;
			started = true;
		}
	}
	if (quote) throw new Error("Unclosed quote in EDITOR");
	if (started) words.push(word);
	if (!words[0]) throw new Error("EDITOR does not name an executable");
	return words;
}

type FileTarget = { path: string; line?: string };
const control = /[\u0000-\u001f\u007f]/;
const windows = process.platform === "win32";
const networkPath = windows ? /^[\\/]{2}/ : /^\/\//;

export function localFile(target: string, cwd: string): FileTarget | undefined {
	try {
		if (control.test(target)) return;
		const fragment = /#L([1-9]\d{0,8})(?:-L[1-9]\d{0,8})?$/i.exec(target);
		const reference = fragment ? target.slice(0, fragment.index) : target;
		const fileUri = /^file:/i.test(reference);
		let path: string;
		if (fileUri) {
			const url = new URL(reference);
			if (url.hostname || url.search || url.hash || !/^file:\/\/\//i.test(reference)) return;
			path = fileURLToPath(url);
		} else {
			if (!reference || reference.startsWith("#") || networkPath.test(reference)) return;
			const drivePath = windows && /^[a-z]:[\\/]/i.test(reference);
			if (!drivePath && /^[a-z][a-z\d+.-]*:/i.test(reference)) return;
			path = decodeURIComponent(reference);
			if (networkPath.test(path) || (windows && !isAbsolute(path) && path.includes(":"))) return;
			path = resolve(cwd, path);
		}
		if (networkPath.test(path) || control.test(path)) return;
		if (windows && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(":"))) return;
		// A missing explicit file URI is still a file link. Treat relative links
		// as files only when they point to an existing regular file.
		if (!fileUri && !statSync(path, { throwIfNoEntry: false })?.isFile()) return;
		return { path, line: fragment?.[1] };
	} catch {
		return;
	}
}

function editorName(exe: string): string {
	return basename(exe).toLowerCase().replace(/\.exe$/, "");
}

function isGraphicalEmacs(exe: string, args: string[]): boolean {
	const name = editorName(exe);
	return name === "emacsclientw" || (
		!windows && name === "emacsclient" && Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) &&
		args.some((arg) => arg === "-c" || arg === "--create-frame") &&
		!args.some((arg) => ["-t", "-nw", "--tty"].includes(arg))
	);
}

export function fileArguments(editor: string, file: FileTarget): string[] {
	const name = editorName(editor);
	if (!file.line) return [file.path];
	if (/^(?:emacs(?:clientw?|w)?|n?vim|gvim|vi)$/.test(name)) return [`+${file.line}`, file.path];
	if (/^(?:code(?:-insiders)?|codium|cursor)$/.test(name)) return ["--goto", `${file.path}:${file.line}`];
	return [file.path];
}

// Ghostel can handle OSC 8 clicks itself. Give it absolute file URIs for
// GitHub-style citations, which it can open with line navigation natively.
// Keep this display-only and skip code examples and already-absolute URIs.
export function normalizeGhostelCitations(markdown: string, cwd: string): string {
	if (!markdown.includes("](") || !/#L\d/i.test(markdown)) return markdown;
	let fence: string | undefined;
	const inline = /(?<![!\\])(\[[^\[\]\r\n]+\]\()([^\s()<>]+)(#L[1-9]\d{0,8}(?:-L[1-9]\d{0,8})?)\)|(?<!`)(`+)(?!`)[^\r\n]*?(?<!`)\4(?!`)/gi;
	return markdown.split("\n").map((line) => {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
			return line;
		}
		if (marker) {
			fence = marker[1];
			return line;
		}
		if (/^(?: {4}|\t)/.test(line)) return line;
		return line.replace(inline, (match, label?: string, target?: string, location?: string) => {
			if (!label || !target || !location || /^file:/i.test(target)) return match;
			const file = localFile(`${target}${location}`, cwd);
			return file ? `${label}${pathToFileURL(file.path).href}${location})` : match;
		});
	}).join("\n");
}

export default function editorFileLinks(pi: ExtensionAPI) {
	let cwd = process.cwd();
	const ghostel = process.env.INSIDE_EMACS?.split(",")[0] === "ghostel" || Boolean(process.env.EMACS_GHOSTEL_PATH);
	if (ghostel) {
		pi.registerMarkdownTransformer((markdown, { isStreaming }) =>
			isStreaming ? markdown : normalizeGhostelCitations(markdown, cwd), { messageTypes: ["assistant"] });
	}
	pi.on("session_start", (_event, ctx) => {
		cwd = ctx.cwd;
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget(widget, (tui) => {
			const empty = { render: () => [], invalidate() {} };
			// Pi 1.8.0 exposes no link-opening extension hook. Fullscreen's own
			// callback is a regular TS-private property; leave other TUIs alone.
			const slot = Object.getOwnPropertyDescriptor(tui, "openUrl");
			if (!slot?.writable || typeof slot.value !== "function") return empty;
			const previous = slot.value as (target: string) => void;
			let busy = false;
			let disposed = false;
			const open = (target: string) => {
				const editor = process.env.EDITOR?.trim();
				const file = editor ? localFile(target, ctx.cwd) : undefined;
				if (!editor || !file) return previous.call(tui, target);
				if (busy) return;
				busy = true;
				// Leave the TUI input callback before releasing the terminal.
				setImmediate(async () => {
					let suspended = false;
					let failure: string | undefined;
					try {
						if (disposed) return;
						const [exe, ...args] = editorCommand(editor);
						if (windows && /\.(?:bat|cmd)$/i.test(exe)) throw new Error("set EDITOR to the editor's .exe, not a .bat or .cmd wrapper");
						const gui = isGraphicalEmacs(exe, args);
						if (!gui) {
							tui.stop();
							suspended = true;
						}
						await new Promise<void>((done, fail) => {
							const child = spawn(exe, [...args, ...fileArguments(exe, file)], {
								cwd: ctx.cwd,
								stdio: gui ? "ignore" : "inherit",
								detached: gui,
								shell: false,
							});
							child.once("error", (error) => {
								const hint = windows && (error as NodeJS.ErrnoException).code === "ENOENT" ? "; use the full path to the editor's .exe if it isn't on PATH" : "";
								fail(new Error(error.message + hint));
							});
							if (gui) {
								child.once("spawn", () => {
									child.unref();
									child.once("close", (code) => {
										if (code && !disposed) ctx.ui.notify(`EDITOR exited with code ${code}`, "error");
									});
									done();
								});
							} else {
								child.once("close", (code, signal) => code === 0 ? done() : fail(new Error(`editor exited with ${signal ?? code}`)));
							}
						});
					} catch (error) {
						failure = error instanceof Error ? error.message : String(error);
					} finally {
						busy = false;
						if (suspended && !disposed) {
							tui.start();
							tui.requestRender(true);
						}
						if (failure && !disposed) ctx.ui.notify(`Could not open file with EDITOR: ${failure}`, "error");
					}
				});
			};
			Reflect.set(tui, "openUrl", open);
			return {
				...empty,
				dispose() {
					disposed = true;
					if (Reflect.get(tui, "openUrl") === open) Reflect.set(tui, "openUrl", previous);
				},
			};
		});
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.mode === "tui") ctx.ui.setWidget(widget, undefined);
	});
}
