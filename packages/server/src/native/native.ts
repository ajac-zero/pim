/**
 * The connectors Pim implements itself because their service has no MCP server of its own (Spotify): each is an OAuth sign-in and a few tools that call the service's API with the
 * person's token. Ported from v1's `src/extensions/spotify.ts`, minus the Cloudflare runtime and the widgets. Gmail and Google Drive were once here too; Google's own MCP servers
 * replaced them (`./popular-apps.ts`).
 *
 * A connector is offered once the deployment's environment holds its OAuth client (`SPOTIFY_CLIENT_ID`/`_SECRET`), as in v1: with none set, the directory does not list it. The
 * service's addresses can be pointed elsewhere (`PIM_SPOTIFY_AUTH_URL`, `PIM_SPOTIFY_TOKEN_URL`, `PIM_SPOTIFY_API_URL`): a proxy, or a stand-in in tests. The tools call only the
 * configured API's origin.
 */
import type { TSchema } from "typebox";
import { spotifyApp } from "./spotify.ts";

export type Env = Readonly<Record<string, string | undefined>>;

export type Endpoints = {
	/** Where a retired Google connector's grant is revoked (`RETIRED_NATIVE_APPS`). */
	googleRevoke: string;
	spotifyAuth: string;
	spotifyToken: string;
	spotifyApi: string;
};

/** What a tool is given: the person's current access token and where the service's API is. */
export type ToolContext = { readonly bearer: string; readonly endpoints: Endpoints; readonly fetch: typeof fetch };

export type NativeTool = {
	readonly name: string;
	readonly description: string;
	/** A TypeBox schema, which is JSON Schema as it stands. */
	readonly parameters: TSchema;
	readonly readOnly?: boolean;
	readonly destructive?: boolean;
	execute(args: Record<string, any>, context: ToolContext): Promise<string>;
};

/** What a native connector's sign-in and tools need. */
export type NativeApp = {
	/** `<extension>/<app>`: stored in people's agents, so never renamed. */
	readonly ref: string;
	readonly name: string;
	readonly description: string;
	readonly icon?: string;
	readonly category: string;
	/** The environment variables holding its OAuth client; it is offered once both are set. */
	readonly client: { readonly id: string; readonly secret: string };
	readonly scopes: readonly string[];
	readonly authorizeUrl: (e: Endpoints) => string;
	readonly tokenUrl: (e: Endpoints) => string;
	readonly revokeUrl?: (e: Endpoints) => string;
	readonly tools: readonly NativeTool[];
};

export const endpointsOf = (env: Env): Endpoints => ({
	googleRevoke: env.PIM_GOOGLE_REVOKE_URL ?? "https://oauth2.googleapis.com/revoke",
	spotifyAuth: env.PIM_SPOTIFY_AUTH_URL ?? "https://accounts.spotify.com/authorize",
	spotifyToken: env.PIM_SPOTIFY_TOKEN_URL ?? "https://accounts.spotify.com/api/token",
	spotifyApi: (env.PIM_SPOTIFY_API_URL ?? "https://api.spotify.com/v1").replace(/\/+$/, ""),
});

/** Every native connector Pim implements, offered or not. */
export const NATIVE_APPS: readonly NativeApp[] = [spotifyApp];

export const nativeApp = (ref: string): NativeApp | undefined => NATIVE_APPS.find((a) => a.ref === ref);

/**
 * Native connectors Pim no longer implements, each with the directory entry that replaced it. Connections people made to them stay until they disconnect, and say to connect the
 * replacement. Google issued their grants, so disconnecting (or erasing the account) still revokes them.
 */
export const RETIRED_NATIVE_APPS: ReadonlyMap<string, string> = new Map([["google/gmail", "pim.apps/gmail"], ["google/drive", "pim.apps/google-drive"]]);

/** The environment variables that are not set: what the admin must set before the connector is offered. */
export const missingSettings = (app: NativeApp, env: Env): string[] => [app.client.id, app.client.secret].filter((name) => !env[name]);

/** Those the deployment's environment sets up. */
export const offeredNativeApps = (env: Env): NativeApp[] => NATIVE_APPS.filter((a) => missingSettings(a, env).length === 0);
