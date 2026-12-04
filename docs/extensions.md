# What Pim is built from: abilities, connectors, widgets and themes

Pim is the platform; a space is one person's own part of it; an agent is what they create and chat with; a template is an agent shared through the gallery; an app is what an agent builds that people use; a connector is a service an agent works with, such as Gmail.

The Cloudflare version of Pim let a deployment add *extensions* in code (a `pim.config.ts`); the server has no such framework. What an extension brought is built in, as the modules below, and people add tools through connectors (remote MCP servers) instead. To add a capability for everyone, change the server: [AGENTS.md](../AGENTS.md) says where, and [reference.md](reference.md#develop) how a tool is added.

## Three layers

| Layer | What it is | Where |
| --- | --- | --- |
| Core | How every space works: replying in plain text (the person reads the final answer; `mark_done` when a background run has nothing to say), approvals, honesty, time. No space's instructions change it | The core preamble in [`packages/server/src/agent-prompts.ts`](../packages/server/src/agent-prompts.ts) |
| Abilities | Tools, prompt sections and background work every space has: schedules and triggers, memory, apps, tasks, the web, the computer, coding, connectors; and actions that ask first | `packages/server/src/*-tools.ts`, registered by [`agent-host.ts`](../packages/server/src/agent-host.ts) |
| Agents | What a person talks with: a name and their own instructions and connectors on top of how Pim's assistant works. Stored data, made in the app or by the agent | Your agents |

At every request an agent's chats get the core preamble, then an `agent` section with the agent's name, how Pim's assistant works, and the person's own instructions, which win. They also get every ability the agent is offered. Edits to an ability reach every agent at the next update: they aren't copies.

An ability's action that has effects outside the conversation asks first: it is listed in `NEEDS_APPROVAL` (`packages/app/src/authz.ts`) and uses `askFirst` (`tool-approval.ts`). Each such action files an approval, which is approved immediately unless the person chose Ask or Off in Settings → Tool permissions, or follows the person's approval policy. A risky action is marked so that every call waits for the person's decision, with no timeout or Always approve.

## Connectors

What people on the deployment can connect are remote MCP servers and connectors Pim implements itself, in the directory (`GET /api/app-directory`): the popular servers ([`popular-apps.ts`](../packages/server/src/native/popular-apps.ts)), Pim's own (Spotify), and those the admin adds in Connectors → Create new connector or by asking one of their agents, named `custom/<id>`. Each is named `<provider>/<id>`, and that name is what agents and templates list, never the URL. How they connect, store credentials and watch for events is in [connectors.md](connectors.md).

Each person connects a connector once, with their own account, from Connectors in the sidebar, an agent's page in Agents, or by asking an agent, whose `connect_connector` connects only the connectors that agent lists. Every agent of theirs that lists it then works with that one connection. A chat gets the tools and instructions of the connected connectors its agent lists. Connectors connected for another agent stay out of it. With `manage_connectors` enabled (Off / Ask in Tool permissions), an agent can add or remove a connector from its own list once the person approves it.

Each agent has Off, Ask and On for each tool of its connected connectors, on its page, and nothing about them is set for the account as a whole. Every tool starts Off: on, the tool runs in its chats and tasks without asking; ask, each call waits for the person's approval; off, it isn't offered, and the model's prompt doesn't list it. Circles keep their own permissions.

Most MCP servers let Pim register itself when someone signs in. For one that doesn't, such as GitHub's, register an OAuth client with the service whose redirect URL is this Pim's `/mcp/callback/apps`, and set it in `.env` (`GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`, or `GOOGLE_WORKSPACE_CLIENT_ID` and `GOOGLE_WORKSPACE_CLIENT_SECRET` for Google Workspace's nine MCP servers, [which](connectors.md#google-workspace) share one client); Pim signs everyone in with that client, and offers the connector only once they're set ([reference.md](reference.md#deploy) lists them).

### Connectors Pim implements

For a service with no MCP server, such as Spotify, Pim implements the connector: its sign-in and its tools, in [`packages/server/src/native/`](../packages/server/src/native). To everything else it is a connector like the others: agents list it, people connect it once from Connectors, and tool permissions and approvals cover its tools.

Calls to the service's API (`call` in [`http.ts`](../packages/server/src/native/http.ts)) go only to the connector's configured API origin, send the person's token, and don't follow redirects. A service that is busy (429, 5xx, or a rate-limit 403) or out of reach is tried up to three times, waiting longer each time or as `Retry-After` says, up to 5 seconds; a request that isn't GET, HEAD, PUT or DELETE is tried once unless marked idempotent. A 401 renews the token once and tries again; refused again, the connector needs connecting again. Any other refusal throws an `ApiError` with its `status`, the service's `reason` and message, never the token, read up to 16 KiB and said in one line of at most 300 characters.

The credential is a sealed bundle with an access token, a refresh token and when it expires. Renewing keeps the refresh token, which a service may leave out of its answer. `invalid_grant` (revoked, or expired) means connecting again: the connector's credential is cleared, it shows as needing a sign-in, and the person gets a notification. A renewal is made by one caller at a time and written only over the credential it began from, so calls at once spend a rotating refresh token once and a connection made again meanwhile is never overwritten; a service that only cannot answer now leaves the sign-in as it was.

Gmail and Google Drive were once implemented here too. Google's own MCP servers replaced them: see [Google Workspace](connectors.md#google-workspace).

## Widgets

A widget is data of a kind the web app knows how to draw ([`agent-widgets.ts`](../packages/server/src/agent-widgets.ts)). Its loader runs on the server, in the person's own space, when the app draws a reply that names it. No code runs in the browser.

| Kind | Items | Drawn as |
| --- | --- | --- |
| `list` | `{ title, detail?, time?, link? }` | Rows. `time` is ISO 8601, shown in the person's language and time zone |
| `progress` | `{ title, value, max, detail?, link? }` | A bar with `value/max`, and the detail under it |

A `link` is `{ chat }` or `{ artifact }`: the item opens it. `{ artifact, chat }` opens the app beside that chat. (`artifact` is still the key's name in the code.) The built-in widgets are `pim.schedule/upcoming` and `pim.memory/recent`. Each shows what belongs to the chat's agent: `pim.memory/recent` shows the newest memories of the [scopes](reference.md#scopes) it reads, so an agent's shows its own, the named ones it was given and everyone's. A widget that throws shows as failed, with the error logged; the reply's other widgets still load.

The model reads in its `replying` section which widgets the chat can show, each with its description. It names them in a ` ```widget ` block of its reply, one name to a line, up to four, instead of retyping what they show.

- **Loaded when read.** The app asks for the widgets as it draws the reply (`GET /api/sessions/:id/widgets?ref=…`), so a widget shows what is true then, not what was true when the agent wrote the reply. Nothing is kept with the message.
- **Mistakes stay visible.** A name the chat can't show, or a block that can't be loaded, is drawn as the block's own code with a note; the reply is not refused and the model isn't told.
- **Text where they can't be drawn.** An email, an API client's `replies`, a public link's copy and a notification leave the block out; `email_me` sends the widgets it names as Markdown under the message.
- **Not in visits or tasks' conversations**: a guest never sees the host's data in a widget (the route answers `404` for a chat with someone else's agent, and that chat's prompt doesn't offer them), and an agent at work on a task doesn't talk to the person.

Beyond widgets, a reply can carry interactive blocks the agent writes in the `ui` language (see [Interactive blocks](reference.md#interactive-blocks)).

## Themes

A theme gives the web app its colors, typography and icon style: every color token its components use (see [`web/DESIGN.md`](../web/DESIGN.md#color)), in light and in dark mode, the Shiki themes that color code in each, and optional choices of bundled fonts and icons. Like widgets, themes are data; no code from a theme runs in the browser. Pim's themes are in [`packages/shared/src/theme-data/`](../packages/shared/src/theme-data), and are shared by the server and the web app:

```ts
import { nord } from "@pim/shared/theme-data/nord";

export const acme = {
	id: "acme", // stored in people's browsers: don't rename it
	name: "Acme",
	light: { ...nord.light, primary: "#c2410c", ring: "#c2410c" },
	dark: { ...nord.dark, primary: "#fb923c", ring: "#fb923c" },
	code: { light: "github-light-default", dark: "github-dark-default" },
};
```

- **Every token, in each mode.** `light` and `dark` give every token in [`THEME_TOKENS`](../packages/shared/src/themes.ts) a CSS color; `bubble` and `bubble-foreground` are optional and follow the secondary surface and its foreground. Bubble fills should stay close to the canvas, with text meeting WCAG AA contrast (4.5:1). A missing or unknown token fails with the reason.
- **Ids** are lowercase letters, digits and hyphens, unique across themes.
- **Code colors** are a theme Shiki bundles, by name, or one recolored from it: `{ base, background, foreground, colors }`, mapping each of the base's colors to yours. A name Shiki doesn't ship leaves that theme's code uncolored.
- **Fonts** are optional: `fonts: { ui: "pixel", code: "pixel" }` chooses Pixeloid Sans (regular and bold) for interface text and Pixeloid Mono for monospace text. Each role independently accepts `"system"` (the default) or `"pixel"`. The `"system"` UI choice uses Pim's bundled Allo Friendly with system fallbacks; the code choice keeps the system monospace stack. Font files ship with the web app; missing characters use the fallback stack. Themes do not fetch fonts from third parties.
- **Icons** use Pim's Slab set in every theme, including named agent symbols. The legacy `icons` field is accepted but no longer selects the web UI's drawings. Uploaded images, emoji, connector logos and Pim's wordmark keep their identity. See [`ICONS.md`](../ICONS.md) for drawing and generation rules.
- **The default** is Tokyo Night: what people see until they pick another, and when the one they picked is gone.
- **The logo** at the top of the sidebar is Pim's own mark, or `PIM_LOGO`: an https or `data:` image URL, square, that works on light and dark. Hovering it shows Pim's version, from `package.json`.

People pick a theme in Settings → General, under Appearance; previews show its colors, fonts and Slab icons, and the choice is kept in their browser. Pim's Pixel theme pairs Tokyo Night's colors with pixel fonts; other themes use Allo for UI text and system monospace fonts for code. The server serves every theme's tokens as one stylesheet, `/api/themes.css`, which the app loads before it draws, and lists them at `/api/themes`. Both are public, since the sign-in screens use them too.

## Not built yet

- **Extensions a deployment writes in code**, as the Cloudflare version had: a deployment changes the server itself, and people bring tools through MCP connectors.
- **Choosing Pim's own abilities per space**: memory and the rest are every space's.
- **Widget actions** beyond opening a chat or an app, and more kinds.
- **Theme-specific shapes and spacing**, and translated theme names.
- **Widgets with arguments** in chat, such as one memory.
- **Widgets from MCP connectors' results**, and interfaces connectors ship themselves ([MCP Apps](https://modelcontextprotocol.io/extensions/apps)).
- **More than one account** of a connector per person, such as two banks.
