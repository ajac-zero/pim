/** Skills that come with Pim, which every agent can load with `read_skill` and that are listed in its prompt beside the person's own. A skill of the person's with the same name takes their place. */
export type BuiltinSkill = { name: string; description: string; instructions: string };

export const BUILTIN_SKILLS: readonly BuiltinSkill[] = [
	{
		name: "computer-apps",
		description: "Build and open static multi-file apps on the computer with the shell and Pim CLI, request scoped document access, and reuse durable app links.",
		instructions: `# Computer apps

Build an ordinary static React or JavaScript SPA into HTML, JS, CSS and assets in a folder on the person's computer, for example /workspace/apps/planner/dist. Use the ordinary shell to install dependencies and build. No app-specific server, deployment or backend is needed. Each transported asset or document is limited to 512 KiB; split larger bundles into relative modules. Existing deployed backend apps remain supported through their existing tools.

Use one Pim command per shell invocation:
- pim app open /workspace/apps/planner/dist
- pim app open /workspace/apps/planner/dist --data-root /workspace/documents
- pim app list --json
- pim app inspect /workspace/apps/planner/dist --json
- pim open /workspace/documents/plan.md --with /workspace/apps/planner/dist

The authenticated shell broker returns the command's structured result and reusable link to the agent after the shell exits. Exit 75 is a broker handoff, not a command failure; do not retry it as a failing shell process. Results cannot be piped into another command in that same shell invocation. An approval may be pending: surface that result and wait for the person's decision. Never supply credentials, agent ids or chat ids to impersonate another caller. An unavailable computer is an error; do not silently switch to an object-store copy.

A manifest is optional. Keep asset code and writable document folders separate. Request only the document folder needed; a writable app must receive an explicit grant. Permissions belong to the app's code identity, so rebuilding or changing app files requires authorization again. Never request unrestricted network, shell, connector or Pim API access from an app.

App code reads documents through window.pim.files, which the parent supplies, rather than privileged fetches. Read the document path from the URL query/hash and use the configured document root. files.list({path}) gives {entries:[{path,name,type}]}; files.read({path}) gives {text,revision}; files.write({path,text,expectedRevision}) gives {revision}; files.watch({path}, callback) returns an async unsubscribe function. The path stays inside the granted document folder. Use the revision from the read, or 'absent' to create a file. On conflict preserve the local draft and offer a merge or reread. Unsubscribe on disposal and resubscribe after reconnect. Missing capabilities must explain what access is needed.`,
	},
	{
		name: "shared-documents",
		description: "Work with ordinary shared Markdown files through shell and safe conditional writes, preserving the person's concurrent edits and local drafts.",
		instructions: `# Shared documents

Shared documents are ordinary Markdown files on the computer, such as /workspace/documents/plan.md. Use shell commands to find files and inspect folders. Reuse an existing document on the same topic. Use a computer app to open it when useful and return its durable link; do not invent a Notes-specific tool family.

For a document the person may be editing, use the safe shared-file primitive through one Pim command per shell invocation:
- pim files list /workspace/documents
- pim files read /workspace/documents/plan.md
- pim files write /workspace/documents/plan.md --expected REVISION --text 'updated Markdown'

Read returns structured text and revision. Write must supply exactly that revision; use --expected absent only when creating a new file. The broker returns the result after the shell exits 75, so consume the tool response in the next agent step. Do not chain or pipe a Pim command's output inside the shell. Pending approvals require a later approved retry; do not wait inside the same shell for a tool approval.

Read immediately before editing. Preserve the person's wording and unrelated changes. On a conflict keep your proposed draft, reread the current text, merge only the intended change, and conditionally write using the new revision. Never blindly retry the old whole text with a new revision. App editors must preserve unsaved local drafts on conflicts too.

Conditional writes serialize participating bridge, editor and CLI writers. Arbitrary shell programs do not participate in this compare-and-swap protocol and can race with it. Use the safe primitive for shared live documents; plain redirects, sed -i and uncoordinated rename operations cannot guarantee protection against another writer. Do not claim universal file-system compare-and-swap.

Write Markdown headings, lists, task lists, links, tables and fenced code. Use Mermaid blocks for diagrams where the chosen app supports them. Do not reformat or rewrite the person's text without their request.`,
	},
	{
		name: "notes",
		description: "How to write in the person's notes, which they edit with you live: when to start one, how to change one without losing their typing, and how to draw diagrams and pictures in one.",
		instructions: `# Notes

Notes are the person's documents in Pim: plans, lists, drafts, research, meeting notes. They're Markdown, and the person may have a note open and be typing in it while you work: they see your changes as you make them, and you see theirs the next time you read it.

## When to write a note
- Write a note for anything the person will come back to or keep working on: a plan, a list, a draft, a summary of what you found. Answer in the chat for what they only need to read once.
- Before starting one, look for a note on the same topic with note_list, and add to it rather than making another.
- note_create and note_edit show the note in the chat as a card the person opens beside the chat; that card is the only way they see a note, and you have no panel to open. To show a note again, such as one from another chat or one they ask you to open, use note_show. Say in a sentence what you wrote or changed; don't repeat the note's text in the chat.

## Changing a note
- Read it with note_read right before you change it: the person may have changed it since you last looked.
- Change it with edits: find-and-replace pairs, each find copied exactly from what you read and long enough to appear once. They land where the text is now, so what the person typed elsewhere stays; if one no longer matches, nothing is changed and you read the note again.
- Add to the end with append, and rename with title.
- Give content, the whole text, only when the person asked you to rewrite the note, with base_version the version you read. It's refused if the note changed since, so their typing is never lost unseen.
- Keep the person's words: don't reformat, reorder or tidy what they wrote unless they ask.

## Writing in one
- Use Markdown: headings, lists, task lists (\`- [ ]\`), tables, links, code. Images and raw HTML aren't shown. The note's title is its own; the text needn't repeat it.
- Draw a diagram with a \`\`\`mermaid block (flowchart, sequenceDiagram, gantt, timeline, mindmap and so on), without another fence around it.
- Draw a picture, a logo or a chart with an \`\`\`svg block: one <svg> element with a viewBox, inline and self-contained, since it loads nothing from elsewhere.
- The person sees blocks drawn when they preview the note, and as source while they write.
- Don't put passwords, codes or personal details in a note unless the person asks.`,
	},
];

export const builtinSkill = (name: string): BuiltinSkill | undefined => BUILTIN_SKILLS.find((s) => s.name === name);
