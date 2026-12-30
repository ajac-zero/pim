import type { TranscriptMessage } from "@pim/shared/transcript";
import { ChatGPT, type ChatGPTOptions } from "./chatgpt.ts";
import { Agents } from "./agents.ts";
import { ComputerApps } from "./computer-apps.ts";
import { Apps } from "./apps.ts";
import { Bundles } from "./bundles.ts";
import { Conversations } from "./conversations.ts";
import { type Connectors as ConnectorsType, Connectors, type CodeExchanger, type ToolFetcher } from "./connectors.ts";
import { KeyringCrypto } from "./crypto.ts";
import { type Db } from "./db.ts";
import { Guests } from "./guests.ts";
import { Identity } from "./identity.ts";
import { Email, type Mailer } from "./mail.ts";
import { McpOAuth } from "./mcp.ts";
import { Memories } from "./memory.ts";
import { Quota } from "./quota.ts";
import { Providers } from "./providers.ts";
import { RateLimits } from "./ratelimit.ts";
import { Notices } from "./notices.ts";
import { Sharing, type TranscriptSource } from "./sharing.ts";
import { Triggers } from "./triggers.ts";
import { Usage } from "./usage.ts";
import { ExternalSignIn, type ProviderId, type ProviderSettings } from "./oauth.ts";
import { Approvals, Operations } from "./operations.ts";
import type { EnvelopeCrypto, ObjectStore } from "@pim/contracts/platform";
import { randomBytes } from "node:crypto";
import { Objects } from "./objects.ts";
import { Relay } from "./relay.ts";
import { SignIn } from "./signin.ts";

/** The application's services, built once over one database and one object store. Optional parts (a computer, a coding pool) are simply absent. */
/**
 * A chat whose records PostgreSQL does not hold, as one a conversation family keeps in its own Durable Object: what Pim reads of it from whoever does.
 * The caller has already checked the chat is its owner's.
 */
export type KeptChat = {
	/** A page of the transcript, as Live's snapshot of a chat answers it. */
	page(options?: { before?: string | null; limit?: number }): Promise<{ messages: (TranscriptMessage & { partial: boolean; uiState: Record<string, unknown> })[]; nextBefore: string | null; queue: unknown[]; liveCursor: string | null }>;
	/** The newest stored entries, newest first. */
	entries(limit: number): Promise<{ kind?: string; model?: { role?: string; content?: unknown; directReply?: unknown; stopReason?: string }[] }[]>;
	/** What became of the message sent with this request id. */
	submission(requestId: string): Promise<{ status: string; reason?: unknown } | undefined>;
	/** The status of one of the chat's tasks. */
	taskStatus(taskId: number): Promise<string | undefined>;
};

export class App {
	readonly identity: Identity;
	readonly conversations: Conversations;
	readonly memories: Memories;
	readonly operations: Operations;
	readonly approvals: Approvals;
	readonly objects: Objects;
	readonly relay: Relay;
	readonly signin: SignIn;
	readonly external: ExternalSignIn;
	readonly mcp: McpOAuth;
	readonly agents: Agents;
	readonly providers: Providers;
	readonly chatgpt: ChatGPT;
	readonly connectors: ConnectorsType;
	readonly usage: Usage;
	/** The person's confirmed address, and emailing them there: available only when the deployment has a mail sender. */
	readonly mail: Email;
	readonly quota: Quota;
	readonly triggers: Triggers;
	readonly apps: Apps;
	readonly computerApps: ComputerApps;
	readonly sharing: Sharing;
	readonly guests: Guests;
	readonly limits: RateLimits;
	readonly crypto: EnvelopeCrypto;
	/**
	 * Makes chats and runs count against per-space limits. It needs `pim_app.usage_days` (migration 0621 of the server's band), so it is
	 * the deployed processes' wiring, not the constructor's: the services alone work on the application's own migrations.
	 */
	limitSpaces(): this {
		this.conversations.quota = this.quota;
		return this;
	}

	/** Tells a person's open apps what happened at once (a canvas to open, a file that changed); connected to the bus by the process that has one. */
	readonly notices = new Notices();
	/** The chats kept elsewhere than PostgreSQL's runtime tables and projections; undefined for one that is kept there. Unset, every chat is. */
	keptChats: ((ownerId: string, publicChatId: string) => Promise<KeptChat | undefined>) | undefined;

	constructor(readonly db: Db, store: ObjectStore, opts: { hideSuspended?: boolean; providers?: Partial<Record<ProviderId, ProviderSettings>>; crypto?: EnvelopeCrypto; appKey?: string; fetchTools?: ToolFetcher; exchange?: CodeExchanger; transcripts?: TranscriptSource; chatgpt?: ChatGPTOptions; env?: Record<string, string | undefined>; mcpReplyWaitMs?: number; allowHttpConnectors?: boolean; mailer?: Mailer } = {}) {
		this.identity = new Identity(db, opts.env ? () => opts.env! : undefined);
		this.conversations = new Conversations(db);
		this.memories = new Memories(db);
		this.operations = new Operations(db);
		this.approvals = new Approvals(db);
		this.objects = new Objects(db, store, opts);
		this.relay = new Relay(db, this.identity, undefined, opts.appKey);
		this.signin = new SignIn(db, this.identity);
		this.external = new ExternalSignIn(db, this.signin, this.identity, opts.providers ?? {});
		this.mcp = new McpOAuth(db, this.identity, this.signin, this.conversations, { ...(opts.transcripts ? { transcripts: opts.transcripts } : {}), ...(opts.mcpReplyWaitMs !== undefined ? { replyWaitMs: opts.mcpReplyWaitMs } : {}) });
		// Without a configured keyring (PIM_KEYS) a process gets a key of its own, so values it seals do not survive a restart: fine for a trial, never for a deployment.
		this.crypto = opts.crypto ?? new KeyringCrypto("ephemeral", { ephemeral: new Uint8Array(randomBytes(32)) });
		this.agents = new Agents(db);
		this.providers = new Providers(db, this.crypto);
		this.chatgpt = new ChatGPT(db, this.crypto, opts.chatgpt);
		this.usage = new Usage(db);
		this.mail = new Email(db, opts.mailer);
		this.quota = new Quota(opts.env);
		this.triggers = new Triggers(db, this.conversations);
		this.connectors = new Connectors(db, this.crypto, this.triggers, this.signin, { ...(opts.fetchTools ? { fetchTools: opts.fetchTools } : {}), ...(opts.exchange ? { exchange: opts.exchange } : {}), ...(opts.allowHttpConnectors ? { allowHttp: true } : {}) });
		this.computerApps = new ComputerApps(db, this.relay, this.identity.authz, this.objects);
		this.apps = new Apps(db, this.signin, { hideSuspended: opts.hideSuspended ?? false });
		this.sharing = new Sharing(db, this.conversations, this.agents, opts.transcripts);
		this.guests = new Guests(db, this.agents);
		const bundles = new Bundles(db, this.objects);
		this.agents.bundles = this.sharing.bundles = this.guests.bundles = bundles;
		this.limits = new RateLimits(db);
	}
}
