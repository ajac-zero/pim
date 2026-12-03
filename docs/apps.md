# Apps

## Static computer apps

A static computer app is an ordinary folder of HTML, JavaScript, CSS and assets on the paired computer. It needs no server or deployment. In an agent's authorized shell, use `pim app open /workspace/apps/example/dist --data-root /workspace/documents` to register it and receive a reusable `/computer-apps/<id>` link. Use `pim app list --json`, `pim app inspect PATH --json`, and `pim open /workspace/documents/example.md --with /workspace/apps/example/dist` to find and reopen apps and documents. Run one Pim request per shell call: its structured result arrives in the tool response after the shell exits, so pipelines cannot consume it. Existing shell approvals and agent attribution apply.

Opening is also showing. When `pim app open` or `pim open --with` succeeds in an agent's shell, the web app opens the app in the canvas beside that agent's chat (over it on phones), on the document when one was named, with the same `pimos_open` notice `pim open` uses in a PimOS terminal (`{ kind: "computer-app", appId, document? }`, see [PimOS hooks](pimos-hooks.md)). `pim app list` and `pim app inspect` show nothing. A link in an agent's message to `/computer-apps/<id>` (or `/computer-apps/<id>?document=<path>`, the link `pim` returns) opens the same canvas tab, like a link to an app (`/artifacts/<id>`). Each app and document pair is a tab of its own beside the chat's other files and apps, so unsaved state in one stays when another is opened, and the canvas's address names it (`/chat/<id>?app=/computer-apps/<id>?document=<path>`, URL-encoded) and can be linked. Outside a chat, and from the sidebar's installed-app links, the link goes to the page of its own, `/computer-apps/<id>`, as before. The person's review of the access an app asks for (Allow …) is shown in the canvas under the tabs and works as on the page.

The default entry is `index.html`. An optional `pim-app.json` supplies `id`, `title`, `entry`, and `capabilities` (`files:read`, `files:write`, `chat:compose`, `chat:send`). Assets and documents must live in separate, non-overlapping folders. The person reviews what the app asks for in the app window, where each capability is listed in plain words with one Allow button, and the row stays until the code the app has now is allowed; a change to any app file invalidates the grant and requires review again. The chat capabilities need no document folder (the file ones mean nothing without one, and are not offered). The sandbox has no direct network or privileged fetch access. Assets come only from the paired computer, with relative module and asset URLs; individual transported files are limited to 512 KiB. Scoped file access requires Linux with accessible `/proc/self/fd`; other runtimes return an explicit unsupported error. Directory descriptors and no-follow traversal keep ancestor symlink replacement from redirecting an operation.

Apps use `window.pim.files.list`, `read`, `write`, and `watch`. Reads return a revision; writes require that revision or `absent`, and reject stale writes with `conflict`. The computer serializes participating writes. Arbitrary shell programs bypass this coordination; agents should use `pim files read PATH` and `pim files write PATH --expected REVISION --text TEXT` when editing shared documents. Watches poll and resume after a connection returns.

The standalone Notes app lives in `apps/notes-v2`. Run `pnpm install --frozen-lockfile` and `pnpm build` there, copy its `dist` folder to the computer, and open that folder with a separate document root. Its files are ordinary Markdown. Unconverted built-in notes remain readable through a migration-only view, with recovery export and an explicit person migration action.

Notes reads `root` and `path` from the entry page's query at startup; `path` may be a relative Markdown path or an absolute path within `root`. The host injects `window.pim.files` before its module starts. The sandbox permits scripts while retaining an opaque origin and blocking network access. Notes uses an in-app dialog for unsaved-draft navigation warnings because native dialogs are blocked in an opaque frame. Unsaved drafts remain in memory only and are lost if the tab is closed or reloaded; a native unload warning is not guaranteed in this sandbox.

With the repository and standalone app dependencies installed and Notes built, run `pnpm exec vitest run --config apps/notes-v2/vitest.platform.config.ts` from the repository root for the cross-component functional test. It connects the real Notes store, injected bridge and computer filesystem handler through an in-process parent adapter, and verifies save, external edits, conflict protection, reconnect and cleanup. Browser sandbox enforcement is covered separately by host boundary tests; this test does not substitute for visual browser verification. CI runs the standalone tests, lint, build and this integration test in its Node job.

### Sending to the chat

An app open in the canvas beside a chat (`/chat/<id>?app=…`) can hand content to that chat, such as a drawing the person selected or coordinates picked in a model, with `window.pim.chat.compose({ text?, attachments?, send? })`. It returns `{ delivered: "draft" | "sent" }`, or rejects with an error whose `code` is one of:

| Code | Meaning |
| --- | --- |
| `no_chat` | The app is on a page of its own (`/computer-apps/<id>`), not beside a chat. Pim does not start a chat for it. |
| `not_granted` | The person has not allowed `chat:compose` (or `chat:send` for `send: true`) for this code, or the app's files changed since they did. |
| `too_large` | More than 4 attachments, one over 512 KiB, or text and attachments over 1 MiB together (the text itself is at most 100,000 characters). |
| `rate_limited` | More than 30 drafts, or 5 sends, a minute from this app. |
| `invalid` | A field is missing or malformed, a file name has a path or control characters, the type is not allowed, or the bytes of an image are not that image. |
| `unavailable`, `refused` | The chat's message box isn't open yet, or cannot hold the attachment as the person's own would be (below). |

- **A draft** (the default) adds the text after what is in the chat's message box and the attachments to its attachments, which the person can remove like any they attached, and focuses the box. The chat's own limits and types apply (with a paired computer, any file up to 10; without one, only images, to a model that sees them), and a refusal adds nothing. The added text is named above the box ("Added from Sketchpad"), and each attachment's hover text says where it came from. The person reviews and sends it as their own message; nothing about it is marked afterwards. It needs `chat:compose`.
- **A send** (`send: true`) needs `chat:send`, which is separate: `chat:compose` does not allow it, nor does `chat:send` allow a draft. The server places it in the chat as the person's own message, which the agent answers as any other, and so it works in any number of chats at once. No trigger or watcher is involved. The message starts with `[Via app: <title>]`, which the transcript shows as a "via <title>" label above the message in place of that line, so the person can tell it from what they typed. A text or JSON attachment follows as a fenced block naming the file; an image goes as a picture, as the person's own would to a model that sees them. The chat takes it as it takes any message (queued while the agent is at work).
- **An attachment** is `{ name, mime, data }`: an image (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) with `data` as base64, or text or JSON (`text/*`, `application/json`) with `data` as the text itself.
- **The chat is the canvas's.** The web app, not the frame, says which chat: the one the app is open beside. The permission is the app's, but it is used only there. Pim checks that the chat is the person's own, and cannot tell that the app is shown beside it; the web app is what limits it. Both calls are the web app's requests as the signed-in person: a token or an agent cannot use the route.
- **Limits are checked again by Pim.** The web app limits the frame's calls (30 drafts and 5 sends a minute, 2 at once), and Pim checks the grant, the code the frame runs, the rate (per app, per Pim process), the sizes, the types and each image's bytes itself, whatever the frame sent.

```js
// An app that lets the person select a region and ask about it.
await window.pim.chat.compose({
  text: "Make the sky in this region darker.",
  attachments: [{ name: "selection.png", mime: "image/png", data: canvas.toDataURL("image/png").split(",")[1] }],
});
```

The app's `pim-app.json` asks for it with `"capabilities": ["chat:compose"]`. The built-in `computer-apps` skill tells agents how to build this.

### Moving an existing note

Migration is an explicit signed-in person action, never an automatic production task. Back up the deployment first. Install the standalone Notes build, open it with `--data-root /workspace/notes`, and grant its requested read and write access. For each legacy note, send an authenticated `POST /api/notes/<id>/file-cutover` with `{ "confirm": true, "appId": "<installed app id>" }`.

The operation merges the latest Yjs updates and preflights the actual generated document, history and backup sizes under the source row lock before freezing legacy writers or creating directories. It retains history, titles, timestamps and restore provenance, and writes `document.md`, `history.json`, individual `history/version-<n>.md` files and `backup.json` under `/workspace/notes/<id>/`. It verifies every file by reading it back before activating the old-card redirect. Source rows and snapshots remain recoverable. Missing source data, transport limits, changed app code or verification failures stop activation. Cutover omits attachments entirely: it does not collect, copy or inline them. Attachment URLs stay unchanged and may not work in the isolated Notes app. The response and backup metadata explicitly report this omission. Original database/object-store attachments are preserved, and the downloadable recovery export still includes retained owner attachments. Unrelated large attachments do not block cutover. An oversized output returns `migration_transport_limit` with its path, byte size and recovery export endpoint, without creating a new frozen state or staging files. Chunked cutover is not supported; preserve the source and download `GET /api/notes/<id>/export` for recovery until a transport supporting that output size is available. An interrupted import can be retried if its existing files match exactly. Before activation only, `POST /api/notes/<id>/file-cutover/abort` removes the unactivated import fence and retains staged files; inspect and remove those files before retrying changed content. Activated notes cannot be aborted into a second writable system.

The dedicated Notes model tools, writable Yjs service, live WebSocket and editor have been retired. No data migration is required at startup. Source tables and snapshots remain for read-only recovery and verified import; this release never drops them automatically. Aborting an unactivated import removes its migration fence but does not restore the retired editor.

Apps are the static computer folders and existing interactive pages and backend apps people use. [Notes](#notes) is a standalone computer app. Existing persisted apps can be calculators, charts or games. They are private to the owner until the owner [shares](#sharing) one with their circles or [publishes](#publishing) it, and can keep data and use the owner's model and tools through [the bridge](#the-bridge).

In the API, in storage and in code, apps still go by their older name, artifacts: the paths (`/artifacts`, `/shared-artifacts`, `/published-artifacts`), the `{ artifact }` and `{ artifacts }` keys, the `PIM_LIMIT_ARTIFACT*` variables, `/artifact-runtime/` and the web app's `/artifacts/<id>` addresses keep their names. This page writes them as the code has them.

## What they are

- **Kinds.** `html` is a page, `index.html`, with its CSS and JavaScript inline or in files of its own. `markdown` is a retained legacy note opened through the read-only migration view (see [Notes](#notes)). `svg` is one `<svg>` element, a drawing, and `mermaid` is [Mermaid](https://mermaid.js.org) source for a diagram: agents made these as apps before notes took them, as blocks in a note, and those made then are still shown and can still be changed, but agents make no new ones. `jsx` is a React app (JSX or TSX), `App.jsx`: it may import `react`, `recharts` (charts), `lucide-react` (icons) and its own files, and is styled with Tailwind classes. `hosted` is an app with a backend on the person's computer, whose main file is its manifest, `pim.app.json` (see [Apps with a backend](#apps-with-a-backend)). A version keeps its source; it's compiled ([Sucrase](https://github.com/alangpierce/sucrase), in [`packages/app/src/jsx.ts`](../packages/app/src/jsx.ts)) when it's written, so a compile error or another import goes back to whoever wrote it, and again each time it's shown. Content a kind can't show (an `svg` that isn't an `<svg>` element) is refused before it's kept, with what to fix.
- **Files.** HTML and JSX apps can have up to 100 files besides their main one, by relative path (`app.js`, `components/Chart.tsx`, `data.json`, `images/logo.png`): text the agent writes, or copies of the person's own files (an image, a dataset). The other kinds are their main file alone. See [Several files](#several-files).
- **Where they live.** PostgreSQL keeps them and their versions, each version's files in the version itself (see [Storage](#storage)), apart from every other owner's by row-level security. Every request for one goes through the Gate, like the rest of the API. Nothing is cached outside the agent, and there is no index across owners.
- **Versions are append-only.** Each change adds a version, and nothing rewrites one, so a version number and its `sha256` always name the same bytes. Restoring an older version adds a new one with the old content (`source: "restore"`, `restoredFrom`).
- **Every write names its base version.** The agent (`base_version`) and the person (`baseVersion`) both say which version they changed. If it's no longer the latest, the write is refused with `409`, so neither overwrites the other unseen. A write hashes its content first, then rechecks the latest version and every limit and stores it with nothing awaited in between, so two writes that race can't both pass a check meant for one, and the caps can't be overshot. A refused write changes nothing, not even the title.
- **Beside the chat.** In the chat, each version the agent makes is a block naming the app and version. Opening it shows that version in a canvas beside the chat (over it on phones), with its history, its source, the person's edits, sharing, and download, print and delete in a menu; the chat stays usable next to it. A version the agent makes while the person watches opens there by itself, and the canvas's address (`/chat/<id>?artifact=<id>&v=<n>`) can be linked. An agent's message can link an app as `/artifacts/<id>` (or an `artifact://<id>` it made up); the link opens the app in the canvas beside the chat the message is in. From the Apps list, an app always opens on a page of its own (`/artifacts/<id>`), without loading its chat.
- **People edit them too.** On the latest version, the owner can edit the source and save it as a new version (`source: "person"`), checked like the agent's. The compatibility version API records whether a version is the person's. Beside the chat, they ask the agent for a change in the chat. On an app's own page, Chat in the top toolbar opens the new-chat screen with `/artifacts/<id>` prefilled at the start of the message, shown in the input as a removable chip with the app's icon and title. They add their request and send it when ready; opening the screen sends nothing and doesn't reuse the app's original chat. The message still sends the app's reference, not just its title.
- **Printing.** The viewer prints a version, or saves it as a PDF through the browser's print dialog: the page prints only a full-height copy of it, in dark ink on white whatever the theme. The copy is the same sandboxed frame (or the same Markdown rendering), so printing runs nothing new.
- **Owner-wide.** An app records the chat it was made in, but deleting that chat doesn't delete the app.

## The agent's workflow

Agents discover and load the built-in `computer-apps` and `shared-documents` skills through `read_skill`. They create and edit ordinary files in an authorized computer shell, build static apps there, and use `pim app open/list/inspect` and `pim open` for reusable links. Conditional `pim files read/write` preserves participating shared-file revisions. There are no Notes-specific model tools or static persisted-artifact creation/read/list/show tools.

Backend apps retain separate lifecycle tools: `app_deploy` builds from a computer folder, `app_backends` lists only backend apps, and `app_logs`/`app_stop` inspect and stop them. Their durable artifact URLs remain usable. Static persisted artifact APIs below are compatibility for existing apps and links, not a specialized model tool family.

## Notes

Notes is the static React app in `apps/notes-v2`. It reads and edits ordinary Markdown files through the scoped parent bridge, with conditional autosave, external-file watching and explicit conflict resolution. A draft stays in tab memory while a conflict or disconnection is resolved. See [Static computer apps](#static-computer-apps) for building, opening and granting document access.

Old note cards and explicit version links open a read-only migration view. It reconstructs the latest snapshot plus uncompacted Yjs updates without compacting, appending versions or starting a writable service. Retained history remains immutable; if typing is newer than the last retained version, a virtual read-only head exposes that text separately. The view offers source/download, a complete recovery archive available without a computer, and a person-confirmed import into the installed Notes app. [Moving an existing note](#moving-an-existing-note) explains verification and recovery. After activation, the latest old card opens the computer document, while explicit old-version links still show their retained text.

No live Notes editor, Yjs WebSocket or legacy note mutation route remains active. Old mutation and live endpoint calls return `410 migration_needed`. The legacy Notes admin setting remains compatibility metadata and does not restore retired tools or writes. Memory notes, goal progress notes and the generic file editor are separate features and remain supported.

## The API

The API still uses the older word, artifacts, for apps, in its paths and its keys. Under `/api`, with the owner's passkey session or an API token in the `Authorization` header. A `?token=` in the address is refused with `400` on every app path: an address with a token in it can be passed on, logged or kept in history. WebSockets, which can't send the header, still take `?token=`.

| Method | Path | Returns |
| --- | --- | --- |
| GET | `/artifacts` | `{ artifacts, bytes }`: each app as its latest version, and the bytes all versions take |
| GET | `/artifacts/:id` | The app and its `history`, newest first, without content |
| PUT | `/artifacts/:id` | `{ title }`: renames it, making no version |
| POST | `/notes` | Retired: `410 migration_needed`; create Markdown through the computer shell |
| GET | `/builtin-apps` | `{ apps: [{ id, name, description }] }`: Pim's built-in apps that the admin left on |
| GET | `/notes/live` | Retired HTTP/WS endpoint: `410 migration_needed` |
| GET | `/artifacts/:id/versions/:v` | One version with its `files` and the `content` of its main file, or of the file at `?path=`, as JSON; `content` is null for a file that isn't text |
| GET | `/artifacts/:id/backend` | An [app with a backend](#apps-with-a-backend): `{ version, status, computer }`, the version run last (null if never), what the computer says of it (`{ state, restarts, since }`; null while it can't say) and whether the computer is `none`, `offline` or `online`. `404` for any other app |
| GET | `/artifacts/:id/backend/logs` | `{ text }`: the end of what the backend printed (empty if it never ran) |
| POST | `/artifacts/:id/backend/stop` | Stops the backend |
| POST | `/artifacts/:id/backend/run` | `{ version }`: runs that version's backend in place of the one running, which can take minutes while it installs; `403` unless the person is signed in in their browser, since it starts a program on their computer |
| GET | `/artifacts/:id/versions/:v/frame` | An HTML version as a page, for the sandboxed frame |
| GET | `/artifacts/:id/versions/:v/download` | Its main file's exact bytes, or the file at `?path=`, as an attachment named after the title and version, served as `text/plain` (or `application/octet-stream` for a file that isn't text) |
| POST | `/artifacts/:id/versions` | `{ baseVersion, content, path?, title? }`: the person's edit of one file (the main one unless `path` names another), as a new version: `201` with `saved`, its number, or `200` with `changed: false` when the content is the latest's; `409` if `baseVersion` isn't the latest; `400` for content its kind can't show |
| POST | `/artifacts/:id/restore` | `{ version, baseVersion }`: `201` with the new latest version; `409` if `baseVersion` isn't the latest |
| DELETE | `/artifacts/:id` | Deletes it and every version |
| PUT | `/artifacts/:id/circles` | `{ circles }`: the ids of the circles to share it with (see [Sharing](#sharing)); `[]` stops sharing it |
| GET | `/shared-artifacts` | `{ artifacts }`: what others share with you, each as its latest version with its owner's username as `host` |
| GET | `/shared-artifacts/:host/:id`, `…/versions/:v`, `…/versions/:v/frame` | One of them, its content, and its page, from its owner's space; `404` once they stop sharing it or it isn't the latest version |
| POST | `/shared-artifacts/:host/:id/versions/:v/bridge`, `…/grants` | Its bridge calls and permissions, as for your own |
| GET, POST, DELETE | `/artifacts/:id/publish` | What you published of it, with `linkable` and its public `link` (`404` if nothing); `{ public? }`: publishes its latest version, replacing what was published, and with `public`, lets anyone with the link see it or stops them; or takes it down (see [Publishing](#publishing)) |
| GET | `/published-artifacts` | `{ artifacts }`: published apps (`?q=` searches titles and authors), without content |
| GET | `/published-artifacts/:id`, `…/versions/:v`, `…/versions/:v/frame` | One of them, its content, and its page; `404` for any version but the published one |
| POST | `/published-artifacts/:id/versions/:v/bridge`, `…/grants` | Its bridge calls and permissions, as for your own |
| POST | `/published-artifacts/:id/use` | `201` with a new app of yours, a copy of the published version |

Every app response has `Cache-Control: no-store, private`, so every look is a fresh request, checked again: after signing out or losing the passkey a session was made with it gets `401`, while the account is suspended `403`, after the account is deleted `410`, and after the app is deleted `404`. When the web app finds itself signed out, the sign-in screen takes its place, which unmounts every app frame, and it drops what it read of apps. That revokes nothing already delivered: a frame still on another screen, a page in the browser's back-forward cache, or a saved download stays as it was.

## Several files

A sandboxed page can load nothing, its own files included, so the frame page carries them inline. Nothing about the sandbox changes, and the files need no address of their own:

- **A page** (`html`): when it's served, an `HTMLRewriter` puts inline what it names of its own files by relative path: `<script src>` becomes an inline script, with the same escaping as a JSX app's; `<link rel="stylesheet">` becomes `<style>`, its `url()`s of its own files `data:` URLs; `<img>`, `<source>`, `<audio>` and `<video>` sources, video posters and icons become `data:` URLs. A `<script type="application/json" src="data.json">` keeps its type, so a page reads data from it. What names no file of its own is left alone, and blocked. `fetch` stays blocked, so a page can't read its files any other way.
- **A React app** (`jsx`) imports its files by relative path (`./components/Chart`, which may leave out `.jsx`, `.tsx`, `.js` or `.ts`, or name a folder's `index`). They're compiled with the main file into one script of modules, each run once, when first imported. A JSON file is its value, a CSS file adds a style to the page, and anything else (an image, a font) is its `data:` URL. An import of a file it doesn't have is refused when it's written.
- The person's edits and the agent's change one file at a time; the viewer's Source view picks the file, and Download saves the one it shows.

## How an HTML app runs

The app is served from the Pim's own origin, which everyone on it shares, so the sandbox is what keeps it apart from the owner's account and everyone else's:

- **Its own response makes it opaque.** The frame and download responses carry `Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors <the Pim's origin>`, plus `nosniff`, `no-referrer` and a `Permissions-Policy` that turns off the camera, microphone, location and passkeys. The page gets an opaque origin, even when it's opened directly in a tab. It can't read the owner's cookies or storage, call the API, or reach `/auth`.
- **The frame is sandboxed too.** The web app shows it in `<iframe sandbox="allow-scripts">` loaded from that URL, with no `allow-same-origin`, top navigation, popups, forms, modals or downloads. The web app never makes app HTML into a document itself: a `blob:` URL would run with the web app's own origin, and `srcdoc` would too unless sandboxed (a `data:` document gets an opaque origin, but isn't needed either). It never opens one with `window.open`, and downloads come from the server.
- **Two messages, through the web app.** After the app's own markup, the frame page adds a script that reports its height; before it (after the doctype), the bridge (below). The web app takes messages only from that frame's window (`event.source`, since the origin is always `"null"`). It accepts `{ type: "pim:artifact-height", height }`, clamps the height, and takes at most 20 a second; and `{ type: "pim:call", id, op, args }`, at most 20 a second, which it relays to Pim and answers with `{ type: "pim:reply", id, value | error }`, only while the page that asked is still the one shown. The frame never gets a token or the API: every call is the web app's request, made as this app's version.
- **Leaving is noticed.** The frame's second `load` is the page navigating itself away. The web app then takes the frame down and says so.
- **Back leaves the app.** A frame shares the browser's history with the web app, so a page's moves within itself would each take a press of Back. In a frame, the bridge script makes `history.pushState` replace the current entry, and follows a click on a link to a place in the same page (`#section`) with `location.replace`, unless the page handled the click itself.

- **SVG, diagrams and JSX run in the same frame.** An SVG version is shown in a page that fits it to the frame, under the same headers. A Mermaid version is put in the page as text, escaped, and drawn there by Mermaid with its `strict` security level. A JSX version is compiled to one inline script, escaped so nothing in it can close the element, which mounts the component on Pim's React runtime with only the modules it imports, and Tailwind's browser build. Diagram and JSX pages, and only they, may also load Pim's own scripts from `/artifact-runtime/` (`script-src 'unsafe-inline' <the Pim's origin>/artifact-runtime/`): static files the web app's build makes (`web/scripts/build-artifact-runtimes.mjs`), the same for everyone, which load nothing else. The page still has an opaque origin, so it requests them without cookies.
- **Diagrams in agents' messages run there too.** A ` ```mermaid ` block in an agent's message is drawn in a frame of `/api/diagram`: a page under the same headers, the same for everyone, with Pim's Mermaid runtime and nothing of anyone's in it. The web app posts it the block's source and its light or dark mode, which the page takes only from its parent, and the page answers with its height, or says it couldn't draw the diagram, and the web app shows the source instead.

**What the sandbox doesn't stop.** An app can still send out what it contains, or what someone types into it. It can navigate itself to another site with that data in the address (noticed only afterwards), use WebRTC, or make DNS lookups. Personal data the agent writes into an app is therefore as exposed as the app. The tools tell the model not to include passwords, codes or personal details unless asked. The web app shows no warning beside apps. An app can also draw something that looks like the web app, but only inside its frame.

## The bridge

Every framed app can use `window.pim`, whose calls return promises:

| Call | What it does | Permission |
| --- | --- | --- |
| `pim.storage.get(key)`, `.set(key, text)`, `.delete(key)`, `.list(prefix?)` | Text the app keeps under keys (1 to 200 characters), across visits and versions, until it's deleted | None: it's the app's own, and nothing else can read it |
| `pim.shared.get(key)`, `.set(key, text)`, `.delete(key)`, `.list(prefix?)` | The same, kept once for everyone the app is shared with, its owner included, in the owner's space: a tally, a sign-up sheet, a shared list. Separate from `pim.storage`, which stays each person's own. A published app opened from Discover keeps nothing for everyone, and these calls fail there | None, as for `pim.storage` |
| `pim.ask(prompt)` | An answer from the utility model (the utility model, [`compat/utility.ts`](../packages/server/src/compat/utility.ts)), which has no tools and sees only the prompt (at most 20,000 characters). It counts toward the daily model limits | The person's, for this version |
| `pim.tools.call(name, input)` | Runs a connector tool, by its tool name, and answers with its result as text | The person's, for this version and this tool: the allowance is the app's own permission, apart from the Off, Ask and On an agent has for the tool |

The web app relays a call to `POST /api/artifacts/:id/versions/:v/bridge` as `{ op, args }`. Pim answers `{ value }`, or `{ needs: { capability, label } }` when the person hasn't allowed it. The web app then asks them, over the frame: "“Water tracker” wants to ask Pim's model…", or "…wants to use Calendar: find_events for you". A yes is kept (`POST …/grants { capability }`, in `pim_artifact_grants`) for that version's `sha256`, so a new version, which is new code, asks again. A no is remembered by the frame until it's shown again, and the call fails with "The person didn't allow it."

What an app gets back, it could send elsewhere, like anything else it shows (see above), and the prompts say so. What it keeps is in `pim_artifact_data` (with `pim.shared` data apart, by its `scope`), at most 1,000,000 bytes per app and 10,000,000 for all of them, within the space's storage quota; it's in the export, deleted with the app, and counted by the erasure check.

## Apps with a backend

Most apps are a page that runs in the browser. An app can also have a **backend**: a program that runs on the person's [computer](reference.md#your-computer), with the files it needs, and the page it serves is the app. A dashboard for a machine, a tracker with a database, a small server for a family: anything that needs more than `window.pim`. Its kind is `hosted`. It needs a computer. Its owner opens it at their own address, framed beside the chat; where the deployment has an [address of its own for apps](#at-its-own-address), others can open it too.

- **The folder and its manifest.** The agent builds the app in a folder under `/workspace`, with a `pim.app.json` at its root: `{ "backend": { "command": "node server.js", "install": "npm ci" } }`. `command` starts the backend and must listen on `127.0.0.1` at the port in `$PORT`, which Pim chooses (18000 to 18999, one for each app, kept for as long as the app exists). `install` runs first, in the same folder. `"access"` says who may open the app at its own address (see below): `"owner"` (the default), `"circles"` or `"public"`. No other field is accepted yet: a field that does nothing is refused rather than ignored, so `"env"` fails with what is missing.
- **Deploying.** `app_deploy { path, id?, title?, access? }` is a gated action, so the person approves each deploy ("Deploy /workspace/notes as the app Notes, and run its backend on your computer"). `access` must agree with the manifest's, and the approval says it when it isn't `owner` ("The people in the circles you share it with will be able to open it", "Anyone with its address will be able to open it"): the person reads who will be able to open the app before it runs. It saves the folder as a version, up to 100 files besides the manifest and without `node_modules` or `.git`, in the same way as any app, with every version kept. Then it copies the version to `/workspace/.pim/apps/<id>/v<version>/`, the **release**, and has `pim-computer` run the backend from there. A release is never changed, so what runs is exactly the version, and running an earlier one is a rollback. With `id`, it makes a new version of that app. The tool returns the output of the backend if it didn't start.
- **Data.** The backend keeps what it needs in `$PIM_APP_DATA`, `/workspace/.pim/apps/<id>/data` on the computer, which no release replaces. `$PIM_APP_ID` is the app's id.
- **Looking after it.** `app_logs { id }` says whether it runs, how often it restarted and what it printed last; `app_stop { id }` stops it, and `app_deploy` runs it again. `pim-computer` restarts a backend that crashes, after 1, 2, 4 … up to 60 seconds, and gives up after eight starts in a row that each lasted less than 30 seconds. Backends keep running when the server disconnects, and stop when `pim-computer` does.
- **How a page reaches it.** The page is framed in the app like any other, in a sandbox with no origin of its own, but loads from `/hosted/<owner>/<id>/<token>/`. The Gate hands the request to the owner's space, which checks the token and relays the request over the computer's connection to its backend (`app_http`), so the computer needs no open port and no tunnel. The token is made when the app is opened, lasts twelve hours, is signed with a key the space keeps, and opens that app and nothing else. The page carries no cookies, so the token is in its address, and every address it uses must be relative (`fetch("api/items")`, not `fetch("/api/items")`): it isn't at the root of its own origin. Redirects to a path on its own origin are kept inside the address.
- **What the backend can't do.** Its responses can't set cookies (they would land on Pim's own address), a content security policy, or framing rules: Pim's rules replace them. The page may load and call only its own address (`default-src 'self'`; scripts and styles inline are fine), so it can use its backend and nothing else of Pim's: not the API, not other apps. The backend gets only what a page's request needs (`accept`, `accept-language`, `content-type`, `if-none-match`, `if-modified-since`, `range`, `user-agent`, `x-requested-with`, and `x-forwarded-prefix`, the address up to the token), never Pim's cookies or credentials. It runs as the user who started `pim-computer`, with all they can do there, which is why each deploy asks.
- **Limits.** A request is at most 1 MiB, a response at most 4 MiB, and the backend has 60 seconds to answer. Responses are relayed whole, so WebSockets and streaming (server-sent events) don't work yet. An app with a backend can't be published, and has no public link on Pim's pages: it runs its owner's program, so it is opened only at its own address.

### At its own address

Where the deployment sets `PIM_APPS_ORIGIN` (say `https://apps.example.net`), each app with a backend also has an origin of its own, `https://<label>.apps.example.net/`, where `<label>` is its owner's id and its own, 58 characters (`appLabel` in [`apps.ts`](../packages/app/src/apps.ts)). It is a site of its own: its page is at the root, so absolute addresses work, and its cookies and storage are its own. The Gate must see every request to it before the static files do, and the wildcard hostname must be routed to the stack (the Compose Caddy file does it for `PIM_APPS_DOMAIN`). The apps origin should be under another registrable domain than Pim's: a page can set a cookie for any parent domain of its own address, which would reach Pim's if they share one.

- **Who may open it** is the manifest's `access`, as of the version run last. `owner`: only its owner. `circles`: also the people in the circles it is shared with (Share on its page, which is offered once it has an address), who are signed in to Pim. `public`: anyone with the address, signed in or not.
- **Signing in.** A visitor without the app's cookie is sent to Pim's own address, `/hosted/enter`, which asks the owner's space whether the person signed in there may open the app, and sends them back with a token that lives for a minute. The app's address trades it for an `HttpOnly`, `SameSite=Lax` cookie of its own, good for twelve hours, which the owner's space signs and checks on every request, together with that the person may still open the app: take them out of the circle, stop sharing the app, pause the circle, or change its access, and their next request is sent to sign in again. Pim's session cookie is `SameSite=Strict`, so the first answer of `/hosted/enter` only sends the browser on to itself, from where the cookie rides along. Guest accounts never open an app. `public` apps need none of this.
- **The backend** gets its own request headers, including its own cookies and `authorization`, but not the cookie that says who the visitor is, and `x-forwarded-host` and `x-forwarded-proto`. When it knows who is asking, it also gets `x-pim-user` (their username), `x-pim-user-id`, `x-pim-time` (milliseconds) and `x-pim-signature`: the base64url HMAC-SHA256, keyed by the `$PIM_APP_SECRET` it was started with, of `<x-pim-user-id>.<x-pim-time>`. A backend that acts on who is asking checks the signature and that the time is recent, because the port is open to every program on the computer. Headers of those names a visitor sends are dropped. The secret is the app's own, made from the space's key.
- **What it serves** is its own, with Pim's few rules: cookies it sets are kept to its own address (a `Domain` is removed, and the cookie Pim keeps is dropped), and it can't set `Strict-Transport-Security` or `Clear-Site-Data`, which would bind the hosts around it. It may set its own content security policy and framing rules.
- **Opening it.** Open in the bar above its preview goes to its address in a new tab, where its owner signs in as above, and people it is shared with find it under Shared with you, as a page that says whose it is and opens it.
- **In the app.** Its page shows a bar above the preview: whether the backend runs (a green, amber, red or grey dot), which version, how often it restarted, the end of what it printed (Logs, refreshed while open), Stop, and Run version N, which starts the latest version when another one runs or none does. It is how someone who didn't deploy it from a chat starts it again. Sharing isn't offered for these apps.
- **Without the computer.** The page shows that the backend isn't running (`503`). Nothing else changes: its versions, the files and its data on the computer stay.

## Sharing

An app can be shared with your circles (see [Sharing](reference.md#sharing)): Share on its page lists them. The people in those circles find it in Apps under Shared with you, as its latest version, which they can use and print but not change, see older versions of, or download. Stop sharing it, delete it, delete the circle, or take someone out of the circle, and their next look is refused.

- **It runs in their space.** Their web app asks their own space, which asks yours (`guestArtifact`) and checks nothing itself: your space checks, at every request, that they're in a circle it's shared with and that the version is the latest. The page is framed and sandboxed as your own are.
- **What it keeps for them is theirs.** `pim.storage` keeps their data in their own space, apart from yours and everyone else's. `pim.ask` uses their model and counts toward their limits, and `pim.tools.call` their connectors' tools, under their permissions. Nothing of yours is reached but the app and its `pim.shared` data.
- **What it keeps for everyone is yours.** `pim.shared` writes go to your space (`guestArtifactShared`), within the app's limits. Anyone it's shared with can change or delete that data, so an app should keep there only what they may all see.

## Publishing

An app can also be published for everyone on the Pim, from Share on its page, as agents are published (see [Your agents](reference.md#your-agents)). The Gallery keeps a copy of its latest version, which Discover lists. Publishing again replaces the copy with the latest version; until then, a new version stays the author's own.

- **Anyone signed in can open it.** It runs framed and sandboxed, as their own apps do. Like an app shared with them, what it keeps for them is in their own space (under `gallery/<id>`), and its model and tool calls are theirs, once they allow the published version. It keeps nothing for everyone: `pim.shared` fails.
- **Make it your own** copies the published version into their apps, as a new app of theirs to change, and counts the use.
- **Taking it down.** Unpublishing, deleting the app, deleting the account, or the admin's takedown removes it from Discover, and the next request for it is refused. Copies people made, and what it kept for them, stay theirs.
- Each person can publish up to 20 apps.

### Public links

A published page, React app, drawing or diagram can also be seen by anyone with its link, without an account, once its author turns on "Anyone with the link" under Share. Links are off until the deployment sets `PIM_CONTENT_ORIGIN` to an origin of its own, such as `https://pim-content.example.com`, apart from the web app's: a link is `<that origin>/p/<id>`.

- **The content origin serves only published pages.** A request to it gets `/p/<id>` for a published app whose link is on, `/artifact-runtime/*`, and `404` for everything else, including the API and `/auth`: nobody signs in there, and the web app's cookies, which belong to its own host, aren't sent. Route only `<content host>/p/*` to the Gate and `<content host>/artifact-runtime/*` to the web app, and answer nothing else (the Compose Caddy file and the Kubernetes ingress do it for the content host).
- **The page is the one Pim frames**, under the same sandbox and headers, plus `x-robots-tag: noindex`, and with the content origin's runtime. At the top of a tab, the bridge has no space to answer it: every `window.pim` call fails ("Pim isn't here"), so it keeps nothing and asks for nothing.
- **Anyone who has the link can pass it on.** Its id is random (64 bits), but it isn't a secret once shared. Turning the link off, unpublishing, deleting the app or the account, or the admin's takedown makes the next request `404`; pages already open stay as they are. Requests are rate-limited per address.
- Markdown apps don't get links: they're shown in the web app, not as pages.

## Markdown

A note's editor shows its live text as Markdown source, which renders nothing, so nothing in it loads or runs there. Older versions, and notes shared with or published for others, are shown in the web app itself, through an allowlist of Pim's own (`UNTRUSTED_SCHEMA` in [`markdown.tsx`](../web/src/components/chat/markdown.tsx)), not Streamdown's defaults:

- **No raw HTML is parsed.** Streamdown's raw-HTML plugin isn't run, so raw HTML in an app shows as plain text, never as elements.
- **Only text elements survive:** formatting, headings, lists and task lists, tables, code, and links. There are no `picture`, `source`, media, frames, forms, `style` attributes or event handlers.
- **No image is shown, inline or not.** The schema keeps only an image's alt text, shown as "[Image blocked: alt text]", and the web app's image component never renders a `src`. Showing a Markdown app requests nothing.
- **Links** keep only `http(s):`, `mailto:` and `#` addresses, and open with `noopener noreferrer`. Any other link, including `javascript:`, `data:`, relative and protocol-relative ones, shows as its text only. Streamdown's link hardening runs as well, after the schema.

Downloads are `text/plain`. An agent's chat messages keep the rest of Markdown, but for the same reason show only Pim's own images (`/api/images/<id>`, or an image or video file in the workspace, by its `/workspace/...` path), and any other as its alt text. A render test ([`markdown.test.tsx`](../web/src/components/chat/markdown.test.tsx)) pins this with a hostile corpus: `picture`/`source` and `img` with `src` and `srcset`, `video` with `poster`, `audio`, `iframe`, `object`, `embed`, `link`, `style` elements and inline `style` with `url()`, event handlers, `form` with `input type=image` and `formaction`, and `javascript:`, `data:`, relative and protocol-relative links and images. It checks that no element or attribute that could load, run, submit or send anything survives, that the only links are the allowed ones, and that raw HTML and images show only as text. It fails if the raw-HTML plugin comes back, if Streamdown's default schema replaces Pim's, or if the link filter is removed.

## Storage

A version is a set of files: an HTML page's `index.html`, a JSX app's `App.jsx`, and so on (the main file of each kind, in [`packages/app/src/apps.ts`](../packages/app/src/apps.ts)). A version's files are one map of path to content, kept with the version in PostgreSQL ([`app-files.ts`](../packages/app/src/app-files.ts)): a text file as it is, and a file that is not text (an image, a dataset) as `pim-binary:` and its bytes in base64, so one version stays one document and the same code reads both.

- **A version is whole.** A write checks the limits first, then adds the version, or is refused (`409`, `413`, `429`) and changes nothing.
- **Restore is append-only.** Restoring an older version makes a new version of its files, so permissions given to that version still hold.
- **Deleting removes the versions with the app.** There is nothing else to free: the files are the versions'.
- Others' spaces read a version through the owner's space, after it has said which: an app shared with a circle, or published, is never copied to them, except by making it their own.

## Limits

Each limit is checked against the stored versions before anything is written. They are set with `PIM_LIMIT_*` (see [reference.md](reference.md#deploy)), or per person with the admin API. A version also has at most 100 files besides its main one. What the agent writes in one tool call is bounded by its chat's transcript, which keeps the call, far below these:

| Limit | Meaning | Always at most |
| --- | --- | --- |
| `artifacts` | Apps kept | |
| `artifactVersions` | Versions one app keeps. At the limit, it takes no new versions: delete it, or make a new one | |
| `artifactBytes` | One version's size: all its files, in bytes | 10,000,000 (a framed version is served as one page) |
| `artifactStorageBytes` | All apps' files | 100,000,000 |
| `storageBytes` | The whole space: a write is refused if it wouldn't fit | |

## Export and deletion

- **Export** (`/export`, and `/account/export`) includes every app with every version and the files it lists, what each keeps (its own and shared data), the circles it's shared with, and what apps others share or publish keep for you. The files' contents are in `artifactFiles`, by SHA-256, once each: text as text, anything else as base64. Past 32,000,000 bytes, files are listed there without their contents, which the web app still downloads.
- **Deleting an app** removes all its versions, and the blocks in chats that named it say it was deleted. The chats keep their own copy: what the agent sent to make or change it is part of the conversation until that chat is deleted. The web app says so when you delete one.
- **Deleting an account** erases apps with everything else: their versions and files with the owner's rows. A request or a run still under way when the deletion begins writes nothing.
- **Already downloaded files** can't be taken back.

## Acceptance

These requirements were checked by the Cloudflare version's tests, named in the right-hand column (`test/artifacts.test.ts`, `test/people.test.ts` and `test/mcp.test.ts` at the git tag `v1-final`). The v2 server checks them in `packages/app/test/` (`surfaces`, `files`, `domain` and `security`), `packages/server/test/compat-app-bridge.test.ts` and the web app's tests.

| Requirement | Checked by |
| --- | --- |
| Created by the model, answered with a reference; read returns the requested source, in parts | `test/artifacts.test.ts`: "are made by the model…" |
| Frame and download headers: `sandbox allow-scripts`, no unsafe sandbox flags, `connect-src 'none'`, `frame-ancestors` the Pim's origin, `no-store`, `nosniff`, `no-referrer` | "are shown only in an opaque sandbox…", "download as plain-text attachments…" |
| SVG and Mermaid: the same sandbox; only diagrams may load Pim's runtime; diagram source is escaped text; content a kind can't show is refused | "draw SVG and Mermaid in the same sandbox…" |
| JSX: kept as source and compiled for the frame; the page loads React, Tailwind and only the modules it imports; its strings can't close a script; compile errors, other imports and a missing default export are refused | "run JSX compiled…" |
| Downloads are plain-text attachments with names that can't inject headers, sandboxed and `nosniff` | "download as plain-text attachments…" |
| `?token=` refused on app paths; WebSockets still take it | "refuse an API token in the address, which WebSockets still use" |
| Stale base version refused, edits match exactly once, unchanged content makes no version | "get new versions only from the latest…" |
| Restore is append-only and needs the latest base | "restore an older version as a new one…" |
| The person's edits are versions from the latest base, refused when stale or unshowable, and read by the model as theirs | "take the person's edits as new versions…" |
| A version's files are kept with it, text and binary alike, and a restore is a new version of the older one's files | "keep each file once in R2…" |
| Several files: a page's own scripts, styles, data and images put inline when shown, with what names no file of its own left alone; an app's modules, JSON, CSS and images compiled into one script; files copied from the person's files; one file read, changed, downloaded or deleted at a time; the main file kept; other kinds refused more files | "span several files…" |
| Delete removes every version; export has every version | "are deleted with every version…" |
| Per-version, version-count, app-count, total and storage limits, checked before writing | "stay within their limits…" |
| A refused write (`413` too big, `429` too many versions or too much in all, `409` stale base, for an edit or a restore) leaves the title, time, latest version, history and content as they were | "change nothing on a refused write…" |
| Racing writes: an edit and a restore on the same base give one version and a `409`; two creates that don't both fit give one and a `429`, under a limit and under the hard cap | "take one of two writes racing on the same version…", "export near their total cap…" |
| The bridge is the page's first script; storage is the app's own, within its limits, kept across versions, exported and deleted with it; the model and connector tools need the person's yes for each version; tools that ask first can't be allowed or called | "keep their own data through the bridge…", `test/mcp.test.ts`: "lets an artifact call a tool…" |
| A note's drawings: a diagram only in the sandboxed frame, a drawing only as an image of its own source, anything else as code | `web/src/components/chat/markdown.test.tsx`: "a note's drawings" |
| Markdown: the hostile corpus above leaves no loading, running or submitting element or attribute; only `http(s)`, `mailto` and `#` links; raw HTML and images only as text; task lists, tables and code still render | `web/src/components/chat/markdown.test.tsx` |
| Export near the total cap, inlining what fits and listing the rest, and the cap holding with no limits set | "export near their total cap…" |
| Shared with circles: their people see only the latest version, from their own space, with their own storage apart and shared data in the owner's space; stopping sharing, an older version, or someone outside the circles gets `404` | `test/people.test.ts`: "are shown to the people of the circles they're shared with…" |
| Published: a copy of one version for everyone signed in, with their own storage, model and tools and no `pim.shared`; republishing replaces the version; made their own as a copy; taken down by unpublishing, deletion or the admin | `test/people.test.ts`: "are published to everyone as a copy of one version…" |
| Public links: off until the author turns them on, only for framed kinds; the content origin serves the sandboxed page with no bridge and `404` for anything else, cookies or not; turning the link off ends it | "are published to everyone as a copy of one version…" |
| Another person's space returns `404` for the app; anonymous `401` | `test/people.test.ts`: "are shown only to their owner" |
| Fresh requests refused: signed out `401`, passkey removed `401`, suspended `403`, deleted `410` on frame, download and metadata; account export has every version; erased | "stop showing when the browser signs out, its passkey is removed…" |
| A tool call or a restore under way during the erasure leaves nothing | "keeps an artifact the model asks for during the erasure…", "refuses an artifact restore in the agent's handler…" |
| In a real browser: the card and viewer render on desktop and a 390 px phone; the page's own script runs; a hostile app can't read cookies or storage, reach the parent or the API, fetch or load remote resources, open windows or submit forms (it can still navigate itself away, which the web app notices); leaving is noticed; restore and delete work; Markdown loads nothing remote; signing out unmounts every frame | Browser acceptance against the local preview, recorded in the pull request |
