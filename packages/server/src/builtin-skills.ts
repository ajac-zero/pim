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

App code reads documents through window.pim.files, which the parent supplies, rather than privileged fetches. The host supplies the document root in the root query parameter and the selected document in path. Read query configuration at startup and use the configured document root. files.list({path}) gives {entries:[{path,name,type}]}; files.read({path}) gives {text,revision}; files.write({path,text,expectedRevision}) gives {revision}; files.watch({path}, callback) returns an async unsubscribe function. The path stays inside the granted document folder. Use the revision from the read, or 'absent' to create a file. On conflict preserve the local draft and offer a merge or reread. Unsubscribe on disposal and resubscribe after reconnect. Missing capabilities must explain what access is needed.`,
	},
	{
		name: "shared-documents",
		description: "Work with ordinary shared Markdown files through shell and safe conditional writes, preserving the person's concurrent edits and local drafts.",
		instructions: `# Shared documents

Notes and other shared documents are ordinary Markdown files on the computer, such as /workspace/documents/notes/plan.md. The standalone Notes app is a static computer app; read computer-apps before opening or building one. Use shell commands to find files and inspect folders. Create document folders with ordinary shell mkdir before writing a new file. Reuse an existing document on the same topic. Use a computer app to open it when useful and return its durable link; do not invent a Notes-specific tool family.

For a document the person may be editing, use the safe shared-file primitive through one Pim command per shell invocation:
- pim files list /workspace/documents
- pim files read /workspace/documents/plan.md
- pim files write /workspace/documents/plan.md --expected REVISION --text 'updated Markdown'

Read returns structured text and revision. Write must supply exactly that revision; use --expected absent only when creating a new file. The broker returns the result after the shell exits 75, so consume the tool response in the next agent step. Do not chain or pipe a Pim command's output inside the shell. Pending approvals require a later approved retry; do not wait inside the same shell for a tool approval.

Read immediately before editing. Preserve the person's wording and unrelated changes. On a conflict keep your proposed draft, reread the current text, merge only the intended change, and conditionally write using the new revision. Never blindly retry the old whole text with a new revision. App editors must preserve unsaved local drafts on conflicts too.

Conditional writes serialize participating bridge, editor and CLI writers. Arbitrary shell programs do not participate in this compare-and-swap protocol and can race with it. Use the safe primitive for shared live documents; plain redirects, sed -i and uncoordinated rename operations cannot guarantee protection against another writer. Do not claim universal file-system compare-and-swap.

Write Markdown headings, lists, task lists, links, tables and fenced code. Use Mermaid blocks for diagrams where the chosen app supports them. Do not reformat or rewrite the person's text without their request. Legacy Notes cards can open a read-only migration view until the person explicitly imports them. Do not try to revive legacy Notes tools or its live service; return the migration-needed link and explain the action required. After migration, retained history and recovery metadata are ordinary files beside the document.`,
	},
];

export const builtinSkill = (name: string): BuiltinSkill | undefined => BUILTIN_SKILLS.find((s) => s.name === name);
