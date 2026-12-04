# Connectors, watches and Pim's own MCP server

How a person connects services to Pim to Pim, what an agent can then do with them, and where each part lives. It covers the directory (`/api/app-directory`), native connectors (Spotify), Google Workspace's MCP servers, OAuth sign-in to remote MCP servers, per-tool permissions, watches, and Pim as an MCP server.

## What a connection is

One row of `pim_app.connectors` per connection, owner-scoped by row-level security:

| Column | Meaning |
|---|---|
| `kind` | `native` (Pim implements the service: Spotify), `custom_mcp` (a remote MCP server), `builtin` |
| `url` | the MCP server's address; null for a native connector |
| `app_ref` (0640) | the directory entry it connects: `spotify/spotify`, `pim.apps/<id>` (popular servers, Google Workspace's among them), `custom/<id>` (the admin's); null when added by address. One connection per entry per person |
| `status`, `auth_url`, `error` (0640) | `connected`; `auth_required` with the address to send the person to; `disconnected` with why it failed |
| `credential` | the sealed credential (below) |
| `enabled_tools`, `discovered_tools`, `approval` | which tools exist and are on, and the connector's default (`writes`: read-only tools run, others ask; `all`; `none`) |

**Credential shape.** The sealed value (key ring, AAD `connector:<owner>/<id>`) is a bearer token, or a JSON bundle, which is what OAuth sign-ins store and what a migration of a v1 connection should write:

```json
{ "access_token": "…", "refresh_token": "…", "expires_at": 1763000000000, "token_endpoint": "https://…/token", "client_id": "…", "client_secret": "…", "scope": "…" }
```

`expires_at` is in milliseconds. Whoever uses the credential renews it first when it is within 30 s of expiring (`refresh` in `packages/server/src/connector-tools.ts`): the Runner before a call, the Gate before a native connector's tool is called for an app, maintenance before a watch renewal; the new bundle replaces the sealed value. A v1 native credential (`{ accessToken, refreshToken, expiresAt, scope }`, sealed under `APP_CREDENTIALS_KEY`) converts field by field once the provider's token endpoint and the deployment's client are added; the person's grant at the provider stays valid. A v1 MCP server's registration is not in the export, so those servers are connected again.

## The directory and connecting

`GET /api/app-directory` lists, in this order: the popular remote MCP servers (`native/popular-apps.ts`, generated from v1; GitHub only when `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` are set, and Google Workspace's nine only when `GOOGLE_WORKSPACE_CLIENT_ID` and `GOOGLE_WORKSPACE_CLIENT_SECRET` are, since those servers take no registration), the native connectors whose OAuth client the admin set, then the admin's own (Settings → Admin). `POST /api/mcp { app }` connects an entry; `{ url, name?, credential? }` connects a server by its address. `GET /api/mcp` lists the person's connections with their state (`ready`, `authenticating` with `authUrl`, `failed` with `error`); `PUT /api/mcp/:id { approval }` sets the policy; `DELETE /api/mcp/:id` ends it (Spotify's and a retired Google connector's grant is revoked at its service).

- **Native sign-in** (`ConnectorService`, `packages/server/src/connector-service.ts`): authorization code with PKCE (S256) at the provider; the client is the admin's, from the environment. The provider returns the browser to `/mcp/callback/apps` (one address for everyone, as in v1, which is what gets registered at the provider). The sign-in's `state` is its own secret in `pim_app.auth_flows`, good fifteen minutes and once; a return in a browser signed in as someone else is refused.
- **MCP sign-in** (`native/oauth-client.ts`, the MCP authorization spec): Pim initializes the server without a credential; a 401 starts discovery (the `WWW-Authenticate` `resource_metadata`, or `/.well-known/oauth-protected-resource`, then the authorization server's metadata), then RFC 7591 registration of Pim as a public client (`redirect_uri` `/mcp/callback/<owner>`), or the admin's client (GitHub and Google Workspace, at `/mcp/callback/apps`, the one address that client has registered), or a client metadata document (Amp: `GET /mcp/client/<owner>`). A server that needs no sign-in is connected at once, as is one given a token; one with a client of the admin's always asks for a sign-in, since Google's servers answer `initialize` and `tools/list` for anyone and refuse only the calls.
- Everything reaching a remote server (probe, metadata, registration, tools) refuses private addresses unless `PIM_CONNECTOR_ALLOW_PRIVATE=1`, which a homelab sets; it also allows `http://` servers there.

## Google Workspace

Google's own remote MCP servers are in the directory as Gmail, Google Calendar, Google Chat, Google Contacts, Google Docs, Google Drive, Google Sheets, Google Slides and Google Tasks (`GOOGLE_WORKSPACE_APPS` in `native/popular-apps.ts`). They replaced the Gmail and Google Drive connectors Pim once implemented itself (`google/gmail` and `google/drive`); a connection made to those stays until the person disconnects it, which still revokes its grant at Google (`RETIRED_NATIVE_APPS` in `native/native.ts`), and Connectors says to connect the new Gmail or Drive. An agent that listed the old one lists nothing now: add the new one on its page, and set its tools.

Google's authorization server has no dynamic client registration, so the admin registers one OAuth client for all nine, once:

1. In Google Cloud (a project of your own; for a Pim only you use, **Personal mode onboarding** in the console makes the project, enables the APIs and creates the client in one step), enable the MCP services and the APIs of the products you offer: `gcloud services enable gmailmcp.googleapis.com drivemcp.googleapis.com docsmcp.googleapis.com sheetsmcp.googleapis.com slidesmcp.googleapis.com calendarmcp.googleapis.com chatmcp.googleapis.com tasksmcp.googleapis.com people.googleapis.com`, and `gmail.googleapis.com drive.googleapis.com docs.googleapis.com sheets.googleapis.com slides.googleapis.com calendar-json.googleapis.com chat.googleapis.com people.googleapis.com`. Google Chat's messages can only be sent once a Chat app is configured in the project (Google Chat API → Configuration; interactive features off).
2. Set up the consent screen (Google Auth Platform → Branding, Audience, Data access) and add the scopes of the products you offer. Pim asks for these, and no others: Gmail `gmail.readonly`, `gmail.compose`, `gmail.modify`; Drive `drive.readonly`, `drive.file`; Docs, Sheets and Slides those two and `documents`, `spreadsheets` or `presentations`, each with its `.readonly`; Calendar `calendar.calendarlist.readonly`, `calendar.events.freebusy`, `calendar.events.readonly`, `calendar.events`; Chat `chat.spaces.readonly`, `chat.memberships.readonly`, `chat.messages.readonly`, `chat.messages.create`, `chat.users.readstate`, `chat.users.spacesettings`; Tasks `tasks.readonly`, `tasks`; Contacts `directory.readonly`, `userinfo.profile`, `contacts.readonly` (all under `https://www.googleapis.com/auth/`). Gmail's `gmail.settings.basic`, which only the `create_filter` tool needs, is left out. Who may sign in is Google's to decide by the audience (Internal, or External with test users) and its verification rules for the restricted scopes.
3. Create the client (Google Auth Platform → Clients → Create client): type **Web application**, **Use this client for an AI-powered agent** selected (without it the servers refuse every call with `invalid token`), and `<PIM_PUBLIC_URL>/mcp/callback/apps` as its authorized redirect URI. A client from Personal mode onboarding already has the agent setting and works only for your own Google account.
4. Put its ID and secret in `.env` as `GOOGLE_WORKSPACE_CLIENT_ID` and `GOOGLE_WORKSPACE_CLIENT_SECRET`, and restart. The nine are offered once both are set.

Disconnecting one of the nine makes Pim forget the sign-in and leaves the grant at Google: all nine share the one client, and Google revokes a client's whole grant at once, so revoking it would end the rest. Erasing an account revokes it (`revoke` in `popular-apps.ts`). A person can also remove Pim at [myaccount.google.com/connections](https://myaccount.google.com/connections).

All nine connect at Google's primary `/mcp/v1` endpoint (`https://gmailmcp.googleapis.com/mcp/v1`, `https://people.googleapis.com/mcp/v1` and so on), which exposes every tool and full results. Eight of them (not People, which does not use elicitation) can answer a call with a request for the person's approval, by MCP form elicitation, as described next. `/mcp/v1self`, Google's fallback for hosts without elicitation, omits the tools that always need approval and filters approval-gated items out of list and search results; a connection made before Pim supported elicitation stays on it until the person disconnects it and connects again.

**Form elicitation** (`connector-elicitation.ts`, the stateless `2026-07-28` MCP spec, [Google's guide](https://developers.google.com/workspace/guides/mcp-elicitation)). Google decides on every call, by what it touches and by the Workspace admin's user-review policy, whether the person must approve it. Pim's `connector_call` therefore says in the `_meta` of `tools/list` and `tools/call` that it can show a form (`io.modelcontextprotocol/clientCapabilities`: `elicitation: { form: {} }`; there is no `initialize` session to say it in, and a server that does not know it ignores it), and the Off/Ask/On of the tool stays Pim's own and is read first: Off is never called, Ask asks before the call, and On lets it go to the server, which may still answer `resultType: "input_required"` with an `inputRequests.approval_choice` (a Markdown `message` and an enum of choices with `enumNames`) and a `requestState`. Then:

- The call parks on an approval of the action `connector:elicit`, as a tool that asks first does, and the agent's turn waits. Its arguments hold the server's message and choices, its `requestState` (which the web app never receives), the round, and the tool's redacted arguments. It is always the person's own (`explicit`): neither the auto policy nor the majordomo answers for them what the service asked of them, and it has no "always approve" of Pim's. It waits a day and is then denied.
- The approval card shows the message as Markdown and the server's own choices as buttons (`Allow once`, `Always allow this tool`, `Don't allow` and the like: whatever `enum` and `enumNames` offer, refusals first). `POST /api/approvals/:id/approve|deny` takes `{ choice }`, one of those values; anything else is a `400`. A `DENY_*` choice refuses whichever verb it came with. "Always" is the server's to keep: Pim sets no permission from it. A plain Approve (from `pim approve`, say) is `ALLOW_ONCE`; a plain Deny, or the timeout, is `DENY_ONCE`.
- The call is sent again with the same name and arguments and, beside them, `requestState` exactly as the server gave it and `inputResponses: { approval_choice: { action: "accept", content: { approval_choice: <value> } } }` (a decline when the server offers no way to say no). A server that asks again gets a second approval, for the second round, up to four rounds.
- Each round of a call with effects is its own external operation, kept `completed` with the question as its receipt, so a replay (a restart while the call waits) finds the question and what the person said, and does not send an earlier round again.
- A refusal comes back as a readable tool error. `UserDeniedAction` tells the agent not to try the same goal with another tool, and `AdminPolicyBlock` that an administrator blocks the action and no tool can do it; neither asks anybody. A question Pim cannot show (several questions, a form of more than one field, a URL) ends the call with that said, and nothing is made.

Only `connector_call` declares the capability. Calls made another way (a guest's, an app's own) do not, so Google refuses one that needs approval with `-32021` (`MissingRequiredClientCapability`), which they report as the call's error. To avoid asking twice on a Google tool, set it On: Google then asks only what it considers sensitive. A sign-in asks for offline access and for Google's consent screen each time (`access_type=offline`, `prompt=consent`), which is what gives a web client a refresh token: without one, the person would sign in again every hour. The scopes are each connector's own (`scope` in `popular-apps.ts`), not everything the server's metadata lists, which includes all of Gmail and all of Drive.

## What an agent can do

`connector_tools` and `connector_call` (Runner, `connector-tools.ts`) serve MCP and native connectors alike: `connector_tools` lists every tool a person has left on, 25 a page, and finds one by connector or query (the prompt names the first 60), `connector_call` checks the arguments against the tool's input schema before anyone is asked, and a picture a tool returns reaches the model as an image. Registering each tool as a tool of its own, as v1 did, is not possible here: a Runner's tools are fixed when its partition opens, while a connector's change. The agent also finds, connects and manages connectors (`connector-admin-tools.ts`, over `ConnectorService`): `find_connector`, `list_connectors`, `connect_connector` (answers with the link the person signs in at), `manage_connectors` (changes the agent's own list once the person approves) and the admin majordomo's `add_custom_connector`. Each tool is Off/Ask/On (Settings → Permissions, `tool-permission-routes.ts`) and "always approve" on an approval; a server that asks for the person's approval itself, as Google Workspace's do, is answered through form elicitation (under Google Workspace). A native connector's tools are Pim's own (`native/spotify.ts`): read-only ones (`now_playing`, `search`) run, Spotify's `play`/`pause` ask. A call that is not read-only is made once through an external operation.

**Skills a connector publishes** (`connector-skills.ts`, the MCP Skills extension `io.modelcontextprotocol/skills`): a server that declares the extension is asked `skills/list` (kept as long as it says, an hour by default), and the prompt lists each skill under its connector, as untrusted as the connector's instructions. `read_skill` and `read_skill_file` read a connector's skills only, so they take the connector's name besides the skill's (a skill on the computer is read with `file_read`): every file is read with `resources/read` and checked against the digest and size in the connector's manifest (a skill the connector changed since the listing is listed again once), a path that leaves the skill is refused, and what is loaded says it was written by the connector and must not widen what the person asked for. `GET /api/mcp/:id/skills` lists them for the connectors screen. v1's `save_to` (copy a file to the person's files) is not carried.

## Watches (B3.13)

`list_connector_events`, `watch_connector_event`, `list_watches`, `stop_watch` (`watch-tools.ts`). A watch is a trigger on a connector's event delivering to the chat that made it, plus a row in `pim_app.watch_subscriptions` (0641): the server is asked `events/subscribe` with the callback `<PIM_PUBLIC_URL>/mcp/events/<owner>/<event_key>`, a fresh Standard Webhooks secret (sealed), and a seven-day grant. Deliveries are verified against the watch's secret (and the subscription id the server named), deduplicated by event id, and fire the triggers on that connector's event with a message starting `[Connector event]` that carries the data, marked as data and not instructions. A verification challenge is answered; a gap or the server ending the subscription is recorded on the watch. The maintenance role subscribes again before a grant runs out (`renewDue`, once a minute); the request is idempotent at the server. Deliveries without Standard Webhooks headers are the older generic connector webhook (HMAC under the connector's own secret). If two watches of one chat share a connector and event name but differ in arguments, an event fires both (v1 fired the one it was bound to).

## Pim as an MCP server

`/mcp` is JSON-RPC over HTTP with OAuth 2.1 (`McpOAuth`, `packages/app/src/mcp.ts`): discovery metadata, dynamic client registration of public clients, PKCE (S256), one-hour access tokens and thirty-day rotating refresh tokens as `token_consumers`, a consent page, Settings listing and disconnecting clients, and API tokens accepted as bearers. **Clients re-register after a migration:** v1's registrations, grants and tokens are in `OAUTH_KV` in a library-internal format and are not carried; an MCP client (Claude, ChatGPT) that gets a 401 or `invalid_grant` repeats registration and consent by itself.

Tool by tool against v1 (v1 has one tool, `pim`): the title, the description, the input schema (with its descriptions), the output schema (`{ conversation, reply }`), the annotations, the reply wait and the continue-a-conversation behaviour now match. v2's call waits (45 s) for what the agent replies in that turn (the text of its final answer, read from the projection, so it needs the `live` role), and answers that Pim is still working if the turn outlasts it. Differences kept: the title says "Message Pim" and not the majordomo's own name; a process with no transcript source (no Live) answers at once that the message was accepted.

## Environment

| Variable | For |
|---|---|
| `GOOGLE_WORKSPACE_CLIENT_ID`, `GOOGLE_WORKSPACE_CLIENT_SECRET` | the one OAuth client of all nine Google Workspace MCP servers (redirect URI `<PIM_PUBLIC_URL>/mcp/callback/apps`; see [Google Workspace](#google-workspace)) |
| `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` | Spotify's client (redirect URI as above) |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | GitHub's MCP server's client, which GitHub does not let Pim register itself (redirect URI `<PIM_PUBLIC_URL>/mcp/callback/apps`) |
| `PIM_CONNECTOR_ALLOW_PRIVATE=1` | connectors at private addresses and `http://` servers (homelab, tests) |
| `PIM_GOOGLE_REVOKE_URL`, `PIM_SPOTIFY_AUTH_URL, `PIM_SPOTIFY_TOKEN_URL`, `PIM_SPOTIFY_API_URL` | the services' addresses, for a proxy or a stand-in; unset, the real ones |

All of them are in `.env`, which every Compose role reads. `PIM_PUBLIC_URL` must be the address the provider and the MCP servers reach. A connector that takes an OAuth client of the admin's (Spotify, GitHub, Google Workspace) is offered only once its client is set; a person asking for one that is not gets the names of what the admin must set.

## Migrations

`0640_native_connectors.sql` (`app_ref`, `auth_url`, `error`, `runner_connectors` now returns native connectors and `appRef`) and `0641_watches.sql` (`watch_subscriptions`).

## Trying it without any provider

`scripts/compose/fake-connectors.mjs` stands in for Spotify and an OAuth-protected MCP server (its header lists the `.env` lines and the container to run). `packages/server/test/native-connectors.test.ts` runs the same flows against the real stack in the test suite, and `test/mcp-surface.test.ts` covers Pim's MCP server.

## Not carried

- **Connector skills** (the MCP Skills extension: `skills/list`, `resources/read`, installing a connector's skill) and the cached event catalog: `GET /api/mcp/:id/skills` and `/events` answer empty (B3.05).
- **Real providers:** no real Google Workspace, Spotify or GitHub account was used. Google's servers were read (their `initialize`, protected-resource and authorization-server metadata) but no sign-in was made, so Google's consent screen, its token endpoint's handling of the `resource` parameter, and GitHub's OAuth app are untried here.
- **Notion MCP, Linear, Atlassian and the other popular servers** are listed and connect by the same standard flow; none was reached.
- Two native tools' widgets (v1 drew a card for now-playing and search results) are text only.
