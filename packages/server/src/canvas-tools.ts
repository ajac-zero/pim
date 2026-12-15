/**
 * The canvas as tools, ported from v1 (`src/extensions/canvas.ts`): the pane beside a chat where the person has files open in the code editor. An agent opens a file there, at a line,
 * and looks at what is open and what the person has selected, so "this function" or "fix this" can be answered. The canvas is in the person's browser: these reach the app that has the
 * chat open through the notices of `app.notices` (the app answers a question with `canvas_answer`), and without one they say so. The canvas shows the person's files, which are in Pim and, with a
 * computer paired, on it too (`./space-workspace.ts`): no tool here needs a computer. `canvas_open_app` opens a static app, with the folder of documents it edits, in the canvas too.
 */
import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { App } from "@pim/app/app";
import { PIMOS_OPEN } from "@pim/app/pimos-hooks";
import type { RelayBus } from "@pim/app/relay";
import type { Principal } from "@pim/contracts/identity";
import { parseComponentManifest } from "@pim/ui-lang";
import { FILES_ROOT, filesPath } from "./computer-tools.ts";
import { pimWorkspace } from "./space-workspace.ts";

type Result = { output: { type: "text"; text: string }[]; isError?: boolean };
type Call = { chat: string | null; p: Principal; api: any; agentId: string | null; context: any };
type Define = (name: string, description: string, parameters: any, run: (app: App, call: Call, args: any) => Promise<Result>) => ToolRegistration;

const text = (s: string, isError = false): Result => ({ output: [{ type: "text", text: s }], ...(isError ? { isError } : {}) });

const NO_APP = "No app has this chat open right now, so there is no canvas to look at. The person sees the chat when they open it.";
/** How long the app has to answer a question about its canvas. */
const ANSWER_MS = 5_000;

type Where = { line: number; column: number };
/** What the app answers a question about its canvas with (`CanvasAnswer` in the web app). */
type Answer = { tabs?: { path: string; dirty: boolean }[]; active?: string | null; selection?: { path: string; from: Where; to: Where; text: string } | null };

export function canvasTools(deps: { ownerId: string; read: Define; relay?: (() => Promise<RelayBus>) | undefined }): ToolRegistration[] {
	const { ownerId, read } = deps;
	const S = Type.String;
	const ask = async (app: App, call: Call, what: "tabs" | "selection"): Promise<Answer | null> => {
		if (!call.chat) return null;
		const answer = await app.notices.ask(ownerId, "canvas_query", { session: call.chat, what }, ANSWER_MS);
		return answer === null ? null : (answer as Answer);
	};
	return [
		read("canvas_open_file", `Open one of the person's files in the canvas beside the chat, in the code editor, optionally scrolled to a line, so they can read or edit it with you. The path is absolute, under ${FILES_ROOT}. The person's edits and yours share the file: write with an expectedHash so neither overwrites the other. A .openui file opens as a live OpenUI canvas (Preview, with its source one toggle away): its Query("workspace_read", {path}) and Mutation("workspace_write", {path, content}) read and write workspace files, and it redraws when any of them changes.`, Type.Object({ path: S({ description: `The file, under ${FILES_ROOT}.` }), line: Type.Optional(Type.Integer({ minimum: 1, description: "The line to show, counting from 1." })) }), async (app, call, a) => {
			const resolved = filesPath(a.path);
			if (resolved === null) return text(`${a.path} is not one of the person's files. Use an absolute path under ${FILES_ROOT}.`, true);
			try {
				const stat = await pimWorkspace({ app }, call.p).stat(resolved);
				if (stat.isDirectory) return text(`${resolved} is not a file.`, true);
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error), true);
			}
			if (!call.chat) return text(`${NO_APP} Link the file in your message instead: [${resolved}](${resolved}).`);
			// A notice is a hint, said to every app of the person's that is open; the one showing this chat opens the file.
			app.notices.publish(ownerId, "canvas_open", { session: call.chat, path: resolved, ...(a.line ? { line: a.line } : {}) });
			return text(`Asked the app showing this chat to open ${resolved}${a.line ? ` at line ${a.line}` : ""} in the person's canvas. If no app has the chat open, link the file in your message instead: [${resolved}](${resolved}).`);
		}),
		read("canvas_list_open", "List the files open in the person's canvas, which one is shown, and which have changes the person hasn't saved yet.", Type.Object({}), async (app, call) => {
			const answer = await ask(app, call, "tabs");
			if (!answer) return text(NO_APP);
			const tabs = answer.tabs ?? [];
			if (tabs.length === 0) return text("Nothing is open in the canvas.");
			return text(tabs.map((tab) => `${tab.path}${tab.path === answer.active ? " (shown)" : ""}${tab.dirty ? " (unsaved changes)" : ""}`).join("\n"));
		}),
		read("canvas_get_selection", "Read where the person's cursor is, or what they have selected, in the file shown in the canvas. Use it when they refer to something in the editor, such as \"this function\" or \"here\". It reads the editor now; the selection isn't sent with their messages.", Type.Object({}), async (app, call) => {
			const answer = await ask(app, call, "selection");
			if (!answer) return text(NO_APP);
			const picked = answer.selection;
			if (!picked) return text(answer.active ? `Nothing is selected in ${answer.active}.` : "No file is shown in the canvas.");
			const { from, to } = picked;
			const where = from.line === to.line && from.column === to.column ? `cursor at line ${from.line}, column ${from.column}` : `selected from line ${from.line}, column ${from.column} to line ${to.line}, column ${to.column}`;
			return text(`${picked.path}: ${where}${picked.text === "" ? "" : `\n${picked.text}`}`);
		}),
		read("openui_components", `List the agent-registered custom components available to .openui files, from ${FILES_ROOT}/components/<name>/component.json, with each one's props and events. Call this only when a .openui file should use a custom component: the list is not in your prompt, and a component's props are in its manifest, which this reads for you. A component is a folder with component.json ({name, description, props as a JSON Schema object, events?, defaultHeight?}) and an index.html that hears {type: "pim:openui:props", props} and answers {type: "pim:openui:event", event, payload}; it runs sandboxed, with no file access of its own.`, Type.Object({}), async (app, call) => {
			const space = pimWorkspace({ app }, call.p);
			let folders: { name: string; isDirectory: boolean }[];
			try {
				folders = await space.readdir(`${FILES_ROOT}/components`, 200);
			} catch {
				return text(`No custom components are registered under ${FILES_ROOT}/components yet.`);
			}
			const lines: string[] = [];
			for (const folder of folders.filter((entry) => entry.isDirectory)) {
				try {
					const read = await space.read(`${FILES_ROOT}/components/${folder.name}/component.json`, 0, 64_000);
					const parsed = parseComponentManifest(new TextDecoder().decode(read.bytes));
					if (!parsed.ok) {
						lines.push(`${folder.name}: invalid component.json (${parsed.errors.join("; ")})`);
						continue;
					}
					const m = parsed.manifest;
					const propsSchema = m.props as { properties?: Record<string, unknown>; required?: string[] };
					const propNames = propsSchema.properties ? Object.keys(propsSchema.properties) : Object.keys(m.props).filter((key) => key !== "type" && key !== "required");
					lines.push(`${m.name}: ${m.description} Props: ${propNames.join(", ") || "(none)"}.${m.events.length ? ` Events: ${m.events.map((e) => e.name).join(", ")}.` : ""}${m.defaultHeight ? ` Default height ${m.defaultHeight}px.` : ""} Read ${FILES_ROOT}/components/${folder.name}/component.json for the full prop schemas.`);
				} catch {
					// A folder without a manifest is not a component.
				}
			}
			return text(lines.length ? lines.join("\n") : `No custom components are registered under ${FILES_ROOT}/components yet.`);
		}),
		read("canvas_open_app", `Open a static app in the canvas beside the chat, and make its link reusable. The app is a folder under ${FILES_ROOT} with an index.html (and an optional pim-app.json) that you wrote with the file tools, such as ${FILES_ROOT}/apps/planner. Give documentRoot, a separate folder, for the documents the app reads and writes (it gets that folder and no other); give document, a file in it, to open that one. The app can add to the person's message box with window.pim.chat.compose. Read ${FILES_ROOT}/skills/computer-apps/SKILL.md first.`, Type.Object({ root: S({ description: `The app's folder, under ${FILES_ROOT}.` }), documentRoot: Type.Optional(S({ description: `The folder of documents the app edits, apart from the app's own folder; kept from before when left out.` })), document: Type.Optional(S({ description: "A file in the document folder to open." })) }), async (app, call, a) => {
			const existing = a.document ? (await app.computerApps.list(call.p)).find((open) => open.root === a.root) : undefined;
			if (a.document && !a.documentRoot && !existing?.documentRoot) return text("Give documentRoot, the folder of documents the app reads and writes, to open a document in it.", true);
			const opened = await app.computerApps.open(call.p, { root: a.root, ...(a.documentRoot ? { documentRoot: a.documentRoot } : existing?.documentRoot ? { documentRoot: existing.documentRoot } : {}), ...(a.document ? { document: a.document } : {}) });
			// Opening is also showing it: the person's open apps put it in the canvas of this chat.
			app.notices.publish(ownerId, PIMOS_OPEN, { ...(call.chat ? { chatId: call.chat } : {}), target: { kind: "computer-app", appId: opened.id, ...(a.document ? { document: a.document } : {}) } });
			return text(JSON.stringify({ title: opened.title, root: opened.root, documentRoot: opened.documentRoot, link: opened.link }) + `\nOpened ${opened.title} in the person's canvas, if an app has this chat open. Link it in your message so they can open it again: [${opened.title}](${opened.link}).`);
		}),
	];
}
