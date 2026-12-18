import { createHash } from "node:crypto";

/**
 * The skills that come with Pim, and the one source of them. Each computer writes them into `/workspace/skills/<name>/SKILL.md` when it connects (`GET /api/skills/builtins` gives them,
 * services/computer/pim-computer.ts keeps them there), where agents read them with `file_read` like any other skill. With no computer connected they are read from here, as the files of
 * /workspace/skills that nobody has written over (`ObjectWorkspace` of `@pim/app/workspace`), so an agent reads them and overrides them with `file_write` the same way.
 */
export type BuiltinSkill = { name: string; description: string; instructions: string };

export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [
	{
		name: "computer-apps",
		description: "Build and open static multi-file apps on the computer with the shell and Pim CLI, request scoped document or chat access, send content from an app to the chat beside it, and reuse durable app links.",
		instructions: `# Computer apps

Build an ordinary static React or JavaScript SPA into HTML, JS, CSS and assets in a folder on a paired Outpost (using \`withOutpostContext(name, async (outpost) => { await outpost.shell(...); })\`), for example /workspace/apps/planner/dist. Use the Outpost shell to install dependencies and build. An app opened from that Outpost's shell stays bound to that Outpost: its assets and documents are served from there and refused while it is offline, never from Pim's files at the same path. No app-specific server, deployment or backend is needed. Each transported asset or document is limited to 512 KiB; split larger bundles into relative modules. Existing deployed backend apps remain supported through \`tools.app_backends\` and \`outpost.appDeploy\` / \`outpost.appLogs\` / \`outpost.appStop\`.

Use one Pim command per shell invocation:
- pim app open /workspace/apps/planner/dist
- pim app open /workspace/apps/planner/dist --data-root /workspace/documents
- pim app list --json
- pim app inspect /workspace/apps/planner/dist --json
- pim open /workspace/documents/plan.md --with /workspace/apps/planner/dist

The authenticated shell broker returns the command's structured result and reusable link to the agent after the shell exits. Exit 75 is a broker handoff, not a command failure; do not retry it as a failing shell process. Results cannot be piped into another command in that same shell invocation. An approval may be pending: surface that result and wait for the person's decision. Never supply credentials, agent ids or chat ids to impersonate another caller.

## Pim-managed workspace (without an Outpost)

Pim's own \`/workspace\` is always kept in Pim storage: write the app's files with \`tools.file_write\` (an index.html and its scripts, with relative paths; there is no build step, so write the built files themselves), open it with \`tools.canvas_open_app\`, giving documentRoot for the document folder it edits and document for a file to open, and open any file beside the chat with \`tools.canvas_open_file\`. The app and its documents work the same way in the canvas.

A manifest is optional, and supplies id, title and entry; a capabilities list left in an older one is ignored. There is no permission step: the person opening an app is their consent to it reading and writing its document folder and adding to or sending to the chat beside it. Keep asset code and writable document folders separate. Give the app only the document folder it needs (--data-root): that folder is the one scope on its file access, so never point it at a parent folder for convenience. Never request unrestricted network, shell, connector or Pim API access from an app.

App code reads documents through window.pim.files, which the parent supplies, rather than privileged fetches. The host supplies the document root in the root query parameter and the selected document in path. Read query configuration at startup and use the configured document root. files.list({path}) gives {entries:[{path,name,type}]}; files.read({path}) gives {text,revision}; files.write({path,text,expectedRevision}) gives {revision}; files.watch({path}, callback) returns an async unsubscribe function. The path stays inside the document folder. An app opened with no document folder gets no_document_root from every files call; say in the app that it needs one. Use the revision from the read, or 'absent' to create a file. On conflict preserve the local draft and offer a merge or reread. Unsubscribe on disposal and resubscribe after reconnect.

## Sending content to the chat

An app opened in the canvas beside a chat can hand content to that chat: a drawing the person selected, coordinates picked in a 3D model, rows chosen in a table. Do not make the person copy and paste, and do not have the app write a file for the person to mention. Nothing needs to be requested or declared, and no document folder is needed. Prefer a draft (send omitted), which adds to the person's message box for them to review and send, and enough for most apps; use send: true only for an app whose whole point is to message the agent, such as an "Ask the agent" button, because it sends a message that the person did not see first, so use it sparingly.

window.pim.chat.compose({ text?, attachments?: [{ name, mime, data }], send? }) returns a promise of { delivered: 'draft' | 'sent' }. Without send, or with send false, the text is added to the end of the message box and the attachments to its attachments, marked as from the app, and the box is focused; the person adds their own words and sends. With send: true it is placed in the chat at once as the person's own message, labeled in the transcript as sent via the app, and you answer it as any message; The effect is always on the chat the app is open beside, at most 5 sends a minute.

An attachment's mime is an image (image/png, image/jpeg, image/webp or image/gif, with data as base64), or text or JSON (text/plain, text/markdown, text/csv, application/json and other text/* types, with data as the text itself). At most 4 attachments of 512 KiB each, 1 MiB with the text. The promise rejects with an error whose code is no_chat (the app is on a page of its own, not beside a chat; do not try to start one), too_large, rate_limited, invalid (a field or type is not allowed), unavailable or refused (the chat cannot hold the attachment now). Explain no_chat to the person in the app. Keep the text a short summary and put the substance in an attachment: a canvas.toDataURL('image/png').split(',')[1] picture, or JSON.stringify of the selection.

  await window.pim.chat.compose({
    text: 'Here is the region I selected. Make the sky darker.',
    attachments: [{ name: 'selection.png', mime: 'image/png', data: canvas.toDataURL('image/png').split(',')[1] }],
  });

When a message of the person's starts with [Via app: Name], the app Name sent it for them: read what follows as what they asked, attachments included, as text in a fenced block or as images.`,
	},
	{
		name: "shared-documents",
		description: "Work with ordinary shared Markdown files through shell and safe conditional writes, preserving the person's concurrent edits and local drafts.",
		instructions: `# Shared documents

Notes and other shared documents are ordinary Markdown files in Pim's \`/workspace\` (using \`tools.file_*\`) or on a paired Outpost (using \`withOutpostContext(name, async (outpost) => ...)\`), such as /workspace/documents/notes/plan.md. The standalone Notes app is a static app; read /workspace/skills/computer-apps/SKILL.md before opening or building one. Reuse an existing document on the same topic. Use a canvas app to open it when useful and return its durable link; do not invent a Notes-specific tool family.

For a document on a paired Outpost that the person may be editing, use the safe shared-file primitive through one Pim command per Outpost shell invocation:
- pim files list /workspace/documents
- pim files read /workspace/documents/plan.md
- pim files write /workspace/documents/plan.md --expected REVISION --text 'updated Markdown'

In Pim's own \`/workspace\`, use the Pim file tools for the same safe writes: \`tools.file_read\` gives the text and a sha256, and \`tools.file_write\` or \`tools.file_edit\` with expectedHash set to it (or "absent" for a new file) is refused with a conflict if the document changed since, exactly as the revision does here.

Read returns structured text and revision. Write must supply exactly that revision; use --expected absent only when creating a new file. The broker returns the result after the shell exits 75, so consume the tool response in the next agent step. Do not chain or pipe a Pim command's output inside the shell. Pending approvals require a later approved retry; do not wait inside the same shell for a tool approval.

Read immediately before editing. Preserve the person's wording and unrelated changes. On a conflict keep your proposed draft, reread the current text, merge only the intended change, and conditionally write using the new revision. Never blindly retry the old whole text with a new revision. App editors must preserve unsaved local drafts on conflicts too.

Conditional writes serialize participating bridge, editor and CLI writers. Arbitrary shell programs do not participate in this compare-and-swap protocol and can race with it. Use the safe primitive for shared live documents; plain redirects, sed -i and uncoordinated rename operations cannot guarantee protection against another writer. Do not claim universal file-system compare-and-swap.

Write Markdown headings, lists, task lists, links, tables and fenced code. Use Mermaid blocks for diagrams where the chosen app supports them. Do not reformat or rewrite the person's text without their request. Legacy Notes cards can open a read-only migration view until the person explicitly imports them. Do not try to revive legacy Notes tools or its live service; return the migration-needed link and explain the action required. After migration, retained history and recovery metadata are ordinary files beside the document.`,
	},
];

/** A built-in skill as the SKILL.md of its folder: the frontmatter the Agent Skills format asks for (the description as a quoted scalar, so any text is safe in it), then the instructions. */
export const skillMarkdown = (skill: BuiltinSkill): string => `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.instructions}\n`;

/** What `GET /api/skills/builtins` gives: each skill's SKILL.md and its SHA-256, which a computer compares with the file it wrote earlier. */
export const shippedSkills = (): { name: string; description: string; content: string; sha256: string }[] =>
	BUILTIN_SKILLS.map((skill) => {
		const content = skillMarkdown(skill);
		return { name: skill.name, description: skill.description, content, sha256: createHash("sha256").update(content).digest("hex") };
	});
