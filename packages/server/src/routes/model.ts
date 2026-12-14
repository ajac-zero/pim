/**
 * The web app's model settings over the Gate: `GET /api/model` (the model agents run on when they have none of their own, the choices, the ChatGPT plan and the person's providers),
 * `PUT /api/model`, `PUT /api/model/utility`, `PUT /api/model/compaction`, the built-in services. The ChatGPT images sign-in is `chatgpt-images.ts`; this only reports whether it is connected.
 * The choices are what the Gate can know: the plan's catalog when ChatGPT is signed in, the services whose key a person added, their own OpenAI-compatible endpoints,
 * the deployment's gateway and its default model. The Runner is what runs them, from its own catalog (`agent-host.ts`); a person's providers are `own:<id>` here and `<id>` there.
 */
import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { BadRequestError, NotFoundError, PimError } from "@pim/app/errors";
import { ok, type Route, route } from "@pim/app/http";
import { providerCatalog, toWebProvider } from "@pim/app/web-providers";
import { isThinkingLevel, THINKING_LEVELS } from "@pim/shared/thinking";
import { CodexImagesSignIn } from "../codex-images.ts";
import { compatibleProvider } from "../agent-host.ts";
import { offeredModels } from "../deployment.ts";
import { priceOf } from "../model-prices.ts";
import { BACKGROUND_TASKS, backgroundTasksOf, parseBackgroundTasks, type BackgroundTaskId } from "./utility.ts";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

type Env = Record<string, string | undefined>;
type ModelRef = { provider: string; id: string };
const OWN = "own:";
const SHARED = "shared:";

const CATALOGS: Record<string, { name: string; models: () => readonly Model<Api>[] }> = {
	anthropic: { name: "Anthropic", models: () => anthropicProvider().getModels() as never },
	// The plan's models are the ones that answer in the Responses API; the API-key service offers the same catalog.
	openai: { name: "OpenAI API", models: () => (openaiProvider().getModels() as readonly Model<Api>[]).filter((m) => m.api === "openai-responses") },
	google: { name: "Google Gemini", models: () => googleProvider().getModels() as never },
};

const describe = (m: Model<Api>, provider = m.provider) => ({ provider, id: m.id, name: m.name ?? m.id, images: Array.isArray(m.input) && m.input.includes("image"), contextWindow: m.contextWindow, maxTokens: m.maxTokens, cost: m.cost });
const catalogInfo = (m: Model<Api>) => ({ id: m.id, name: m.name ?? m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens, maxTokensSource: "catalog" as const, images: Array.isArray(m.input) && m.input.includes("image"), reasoning: m.reasoning === true, cost: m.cost });
/** The reasoning levels a model takes natively, by pi-ai's catalog; none when it has fewer than two, since there is then nothing to choose. */
const levelsOf = (m: Model<Api> | undefined): string[] => {
	const levels = m ? getSupportedThinkingLevels(m) : [];
	return levels.length > 1 ? levels : [];
};
const parse = (v: string | undefined): ModelRef | null => (v && v.includes("/") ? { provider: v.split("/")[0]!, id: v.split("/").slice(1).join("/") } : null);
const same = (a: ModelRef, b: ModelRef) => a.provider === b.provider && a.id === b.id;

/** pi-ai's catalog by model id, from the first of the services that has each: what a provider's card says of a model its server did not describe. */
let knownById: Map<string, Model<Api>> | undefined;
const knownModel = (id: string) => (knownById ??= new Map([anthropicProvider(), openaiProvider(), googleProvider()].flatMap((p) => (p.getModels() as unknown as Model<Api>[]).map((m) => [m.id, m] as const)).reverse())).get(id);

/**
 * How many tokens a model's context holds (what the person set for it, or its server listed, else what pi-ai's catalog knows of its id, else 128,000 as the Runner's catalog does,
 * `described` in `agent-host.ts`) and what a million tokens of its input cost, from the same sources then Pim's own table of gateway prices; null when none knows. `provider` is
 * the Runner's id for it, as an answer records it, not `own:<id>`.
 */
export async function modelFacts(app: any, p: any, ref: ModelRef): Promise<{ contextWindow: number; inputPricePerM: number | null }> {
	const rows = [...(await app.providers.list(p)), ...(await app.providers.shared(p))];
	const row = rows.find((r: any) => r.id === ref.provider);
	const listed = row && toWebProvider(row).models.find((m) => m.id === ref.id);
	const price = listed?.cost?.input ?? knownModel(ref.id)?.cost?.input ?? priceOf(ref.id)?.input;
	return { contextWindow: listed?.contextWindow ?? knownModel(ref.id)?.contextWindow ?? 128_000, inputPricePerM: typeof price === "number" && price > 0 ? price : null };
}

/**
 * The models this Pim offers everyone, which an admin may give a bot's guests: the deployment's default and its gateway's models, and the providers the admin shared
 * with everyone. Never the admin's own ChatGPT plan or providers, nor the services only their own key opens.
 */
export async function everyoneModels(app: any, p: any, env: Env): Promise<ModelRef[]> {
	const found: ModelRef[] = [];
	const add = (provider: string, id: string) => found.some((m) => m.provider === provider && m.id === id) || found.push({ provider, id });
	const fallback = parse(env.PIM_DEFAULT_MODEL);
	if (fallback) add(fallback.provider, fallback.id);
	for (const shared of ((await app.db.anonymous(async (tx: any) => (await tx.query("SELECT pim_app.instance_provider_models() AS p")).rows[0]?.p)) ?? []) as { id: string; models: { id: string }[] }[]) for (const m of shared.models) add(shared.id, m.id);
	for (const row of await app.providers.shared(p)) {
		const kind = row.config.builtin ?? row.kind;
		if (row.hasKey && row.config.builtin && kind !== "openai") for (const m of CATALOGS[kind]?.models() ?? []) if (!row.config.chosen || row.config.chosen.includes(m.id)) add(m.provider, m.id);
		if (row.kind === "openai_compatible" && Array.isArray(row.config.models)) for (const m of row.config.models) add(`${SHARED}${row.id}`, m.id);
	}
	if (env.PIM_AI_GATEWAY_URL) for (const id of offeredModels(env)) add("gateway", id);
	return found;
}

const setting = (app: any, ownerId: string, key: string): Promise<ModelRef | null> => app.db.owner(ownerId, async (tx: any) => (await tx.query("SELECT value FROM pim_app.owner_settings WHERE key = $1", [key])).rows[0]?.value ?? null);

/** What the person can choose from, and what they have chosen. */
export async function modelSettings(env: Env, app: any, p: any) {
	const chatgpt = await app.chatgpt.status(p);
	const all = await app.providers.list(p);
	// What an admin shares is everyone's, and is `shared:<id>` to the catalog whoever's row it is; an admin's own list does not repeat it.
	const providers = all.filter((r: any) => r.config.shared !== true);
	const shared = await app.providers.shared(p);
	const choices: (ReturnType<typeof describe> & { thinkingLevels?: string[] })[] = [];
	const add = (m: ReturnType<typeof describe>) => choices.some((c) => same(c, m)) || choices.push(m);
	const fallback = parse(env.PIM_DEFAULT_MODEL);
	const known = (r: ModelRef) => Object.values(CATALOGS).flatMap((c) => c.models()).find((m) => m.provider === r.provider && m.id === r.id);
	if (fallback) add(known(fallback) ? describe(known(fallback)!) : { provider: fallback.provider, id: fallback.id, name: fallback.id, images: false } as never);
	// The Runner's models for the endpoints pi-ai's catalog does not list, built as its catalog builds them, so what a choice takes natively is what the Runner will run.
	const endpoints = new Map<string, Model<Api>>();
	const learn = (provider: string, id: string, url: unknown, models: { id: string }[], api?: unknown) => {
		if (typeof url !== "string") return;
		for (const m of compatibleProvider(id, id, url, models, () => undefined, api === "anthropic-messages" ? "anthropic-messages" : "openai-completions").getModels() as Model<Api>[]) endpoints.set(`${provider}/${m.id}`, m);
	};
	if (chatgpt.connected) for (const m of CATALOGS.openai!.models()) add(describe(m));
	for (const row of providers) {
		if (Array.isArray(row.config.models)) learn(`${OWN}${row.id}`, row.id, row.config.baseUrl ?? row.config.url, row.config.models.filter((m: any) => typeof m?.id === "string"), row.config.api);
		const kind = row.config.builtin ?? row.kind;
		if (row.hasKey && row.config.builtin && kind !== "openai") for (const m of CATALOGS[kind]?.models() ?? []) if (!row.config.chosen || row.config.chosen.includes(m.id)) add(describe(m));
		if (row.kind === "openai_compatible" && Array.isArray(row.config.models)) for (const m of row.config.models) add({ provider: `${OWN}${row.id}`, id: m.id, name: m.name ?? m.id, images: m.images === true } as never);
	}
	// The providers the admin shared with everyone: their models, by the name the Runner's catalog gives them.
	for (const shared of ((await app.db.anonymous(async (tx: any) => (await tx.query("SELECT pim_app.instance_provider_models() AS p")).rows[0]?.p)) ?? []) as { id: string; models: { id: string; name?: string; images?: boolean }[] }[]) {
		learn(shared.id, shared.id, "http://shared.invalid", shared.models);
		for (const m of shared.models) add({ provider: shared.id, id: m.id, name: m.name ?? m.id, images: m.images === true } as never);
	}
	for (const row of shared) {
		if (Array.isArray(row.config.models)) learn(`${SHARED}${row.id}`, row.id, row.config.baseUrl ?? row.config.url, row.config.models.filter((m: any) => typeof m?.id === "string"), row.config.api);
		const kind = row.config.builtin ?? row.kind;
		if (row.hasKey && row.config.builtin && kind !== "openai") for (const m of CATALOGS[kind]?.models() ?? []) if (!row.config.chosen || row.config.chosen.includes(m.id)) add(describe(m));
		if (row.kind === "openai_compatible" && Array.isArray(row.config.models)) for (const m of row.config.models) add({ provider: `${SHARED}${row.id}`, id: m.id, name: m.name ?? m.id, images: m.images === true } as never);
	}
	if (env.PIM_AI_GATEWAY_URL) {
		learn("gateway", "gateway", env.PIM_AI_GATEWAY_URL, offeredModels(env).map((id) => ({ id })));
		for (const id of offeredModels(env)) add({ provider: "gateway", id, name: id, images: false } as never);
	}
	// What each model takes natively, which the web app offers as the chat's thinking level: nothing for a model with no choice to make.
	for (const c of choices) {
		const levels = levelsOf(known(c) ?? endpoints.get(`${c.provider}/${c.id}`));
		if (levels.length > 0) c.thinkingLevels = levels;
	}
	const info = (r: ModelRef | null) => (r ? (choices.find((c) => same(c, r)) ?? null) : null);
	const chosen = await setting(app, p.ownerId, "model");
	const utilitySaved = await setting(app, p.ownerId, "model_utility");
	const utility = utilitySaved && { provider: providers.some((r: any) => r.id === utilitySaved.provider) ? `${OWN}${utilitySaved.provider}` : utilitySaved.provider, id: utilitySaved.id };
	const compactionSaved = await setting(app, p.ownerId, "model_compaction");
	const compaction = compactionSaved && { provider: providers.some((r: any) => r.id === compactionSaved.provider) ? `${OWN}${compactionSaved.provider}` : compactionSaved.provider, id: compactionSaved.id };
	const defaults = info(fallback) ?? choices[0] ?? { provider: "", id: "", name: "No model", images: false };
	return {
		model: info(chosen && { provider: providers.some((r: any) => r.id === chosen.provider) ? `${OWN}${chosen.provider}` : chosen.provider, id: chosen.id }) ?? defaults,
		default: defaults,
		choices,
		workersAi: false,
		utility: { model: info(utility), default: null, choices },
		compaction: { model: info(compaction), default: null, choices },
		backgroundTasks: await backgroundTasksOf(app, p.ownerId),
		chatgpt: { ...chatgpt, error: null },
		chatgptImages: await new CodexImagesSignIn(app, env).status(p),
		providers: [...providers.map((row: any) => ({ ...toWebProvider(row), provider: `${OWN}${row.id}` })), ...shared.map((row: any) => ({ ...toWebProvider(row), shared: true, provider: `${SHARED}${row.id}` }))],
	};
}

/** Fallback models, as given: a list of `{ provider, id }`, each one of the models the person can choose (v1 refused any other). Answers them as given. */
export async function requireChoices(env: Env, app: any, p: any, models: unknown): Promise<ModelRef[]> {
	if (!Array.isArray(models) || models.length > 20 || models.some((m) => typeof m?.provider !== "string" || typeof m?.id !== "string")) throw new BadRequestError("models is a list of { provider, id }");
	const { choices } = await modelSettings(env, app, p);
	const refused = (models as ModelRef[]).find((m) => !choices.some((c) => same(c, m)));
	if (refused) throw new PimError(400, "bad_request", `${refused.provider}/${refused.id} is not one of the choices`);
	return (models as ModelRef[]).map((m) => ({ provider: m.provider, id: m.id }));
}

export function modelRoutes(env: Env): Route[] {
	// What the Gate's checks of a provider's form need of pi-ai, which `@pim/app` does not depend on.
	providerCatalog.builtin = (id) => CATALOGS[id]?.models().map((m) => m.id);
	providerCatalog.known = (id) => {
		const m = knownModel(id);
		return m && { contextWindow: m.contextWindow, maxTokens: m.maxTokens, images: Array.isArray(m.input) && m.input.includes("image"), reasoning: m.reasoning === true };
	};
	const settings = (app: any, p: any) => modelSettings(env, app, p);

	/** Stores a choice after checking it is one of the choices; `own:<id>` is kept as the Runner's provider id. A null provider clears an optional choice (`clearable`). */
	async function choose(app: any, p: any, key: string, body: Record<string, any>, clearable = false): Promise<{ model: unknown }> {
		await app.identity.authz.enforce(p, "api:write");
		if (clearable && body.provider === null) {
			await app.db.owner(p.ownerId, (tx: any) => tx.query("DELETE FROM pim_app.owner_settings WHERE key = $1", [key]));
			return { model: null };
		}
		if (typeof body.provider !== "string" || typeof body.id !== "string") throw new BadRequestError("provider and id must be strings");
		const now = await settings(app, p);
		const found = now.choices.find((c) => c.provider === body.provider && c.id === body.id);
		if (!found) throw new PimError(400, "bad_request", "That model is not one of the choices");
		const stored = { provider: found.provider.startsWith(OWN) ? found.provider.slice(OWN.length) : found.provider, id: found.id };
		await app.db.owner(p.ownerId, async (tx: any) => {
			if (key === "model" && same(found, now.default)) await tx.query("DELETE FROM pim_app.owner_settings WHERE key = 'model'");
			else await tx.query("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1,$2,$3) ON CONFLICT (owner_id, key) DO UPDATE SET value = $3", [p.ownerId, key, JSON.stringify(stored)]);
		});
		return { model: found };
	}

	return [
		route("GET", "/api/model", async ({ app, principal }) => {
			return ok(await settings(app, await principal()));
		}),
		route("PUT", "/api/model", async ({ app, principal, json }) => ok(await choose(app, await principal(), "model", await json()))),
		route("PUT", "/api/model/utility", async ({ app, principal, json }) => ok(await choose(app, await principal(), "model_utility", await json()))),
		// The model that summarizes long chats (compaction), instead of each chat's own; `{ provider: null }` goes back to the chat's own.
		route("PUT", "/api/model/compaction", async ({ app, principal, json }) => ok(await choose(app, await principal(), "model_compaction", await json(), true))),
		// One chat's own model, over its agent's; null follows the agent's again. The Runner reads it before the chat's next turn (migration 0670).
		route("PUT", "/api/sessions/:id/model", async ({ app, principal, params, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const body = await json();
			const now = await settings(app, p);
			// Null, or an empty model, clears the chat's own choice: it follows its agent's again.
			const clears = body.model === null || body.model === "" || body.provider === null || (body.provider === undefined && body.id === undefined && body.model === undefined);
			const hint = `Send {provider, id} of one of GET /model's choices (for example {"provider":"own:ai-gateway","id":"claude-sonnet-5-5"}), or {model:"<provider>/<id>"}.`;
			let found: { provider: string; id: string; name: string; images: boolean; thinkingLevels?: string[] } | null | undefined = null;
			if (!clears) {
				if (typeof body.provider === "string" && typeof body.id === "string") found = now.choices.find((c) => c.provider === body.provider && c.id === body.id);
				else if (typeof body.model === "string") {
					// The longest provider the string starts with, since a model id may hold "/" too; a bare id is the default's, or the one choice that has it.
					const text = body.model;
					const provider = [...new Set(now.choices.map((c) => c.provider))].filter((candidate) => text.startsWith(`${candidate}/`)).sort((a, b) => b.length - a.length)[0];
					const withId = now.choices.filter((c) => c.id === text);
					found = provider ? now.choices.find((c) => c.provider === provider && c.id === text.slice(provider.length + 1)) : now.default.id === text ? now.default : withId.length === 1 ? withId[0] : undefined;
				} else found = undefined;
				if (found === undefined) throw new PimError(400, "bad_request", `That model is not one of the choices. ${hint}`);
			}
			// A thinking level the new model does not take goes back to the default; a chat that follows its agent's model again keeps its level, which the Runner and the web app each check against whatever model that is.
			const changed = await app.db.owner(p.ownerId, async (tx: any) => (await tx.query(
				"UPDATE pim_app.conversations SET model = $2, thinking_level = CASE WHEN $3::text[] IS NULL OR thinking_level = ANY($3::text[]) THEN thinking_level END WHERE public_chat_id::text = $1 AND deleted_at IS NULL",
				[params[0]!, found && JSON.stringify({ provider: found.provider, id: found.id }), found ? (found.thinkingLevels ?? []) : null])).rowCount);
			if (!changed) throw new NotFoundError("No such chat");
			return ok({ model: found ?? now.model, override: found });
		}),
		// The person's background-task switches (Settings → Model): which side jobs run at all. Each is merged over the choices already stored, so sending one switch leaves the rest as they are; the Gate and the Runner both read the stored choices before a job's first model call.
		route("PUT", "/api/model/background-tasks", async ({ app, principal, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const { tasks } = await json();
			if (tasks === null || typeof tasks !== "object" || Array.isArray(tasks)) throw new BadRequestError("tasks must be an object of switches by name");
			for (const [name, on] of Object.entries(tasks as Record<string, unknown>)) {
				if (!(BACKGROUND_TASKS as readonly string[]).includes(name)) throw new BadRequestError(`Unknown background task ${name}`);
				if (typeof on !== "boolean") throw new BadRequestError(`${name} must be true or false`);
			}
			const merged = { ...(await backgroundTasksOf(app, p.ownerId)), ...(tasks as Partial<Record<BackgroundTaskId, boolean>>) };
			const stored = parseBackgroundTasks(merged);
			await app.db.owner(p.ownerId, (tx: any) => tx.query("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1,'background_tasks',$2) ON CONFLICT (owner_id, key) DO UPDATE SET value = $2", [p.ownerId, JSON.stringify(stored)]));
			return ok({ tasks: stored });
		}),
		// One chat's prompt-cache retention: auto (the workload's, migration 0277), short (5 minutes) or long (1 hour, Anthropic routes); null is auto again. The Runner reads it before the chat's next request.
		route("PUT", "/api/sessions/:id/cache-retention", async ({ app, principal, params, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const { retention = null } = await json();
			if (retention !== null && retention !== "auto" && retention !== "short" && retention !== "long") throw new BadRequestError("retention is auto, short, long, or null for auto");
			const changed = await app.db.owner(p.ownerId, async (tx: any) => (await tx.query("UPDATE pim_app.conversations SET cache_retention = $2 WHERE public_chat_id::text = $1 AND deleted_at IS NULL", [params[0]!, retention])).rowCount);
			if (!changed) throw new NotFoundError("No such chat");
			return ok({ retention: retention ?? "auto" });
		}),
		// One chat's thinking level (reasoning effort), for its next turns until it is changed; null goes back to the default. The Runner reads it before the chat's next turn (migration 0722).
		// A level the chat's model does not take is not refused here, since the model may be its agent's or the default, which only the Runner's catalog settles: it is not used, and the default is.
		route("PUT", "/api/sessions/:id/thinking", async ({ app, principal, params, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const { level = null } = await json();
			if (level !== null && !isThinkingLevel(level)) throw new BadRequestError(`level is one of ${THINKING_LEVELS.join(", ")}, or null for the default`);
			const before = await app.db.owner(p.ownerId, async (tx: any) => (await tx.query("SELECT thinking_level FROM pim_app.conversations WHERE public_chat_id::text = $1 AND deleted_at IS NULL", [params[0]!])).rows[0]?.thinking_level ?? null);
			const changed = await app.db.owner(p.ownerId, async (tx: any) => (await tx.query("UPDATE pim_app.conversations SET thinking_level = $2 WHERE public_chat_id::text = $1 AND deleted_at IS NULL", [params[0]!, level])).rowCount);
			if (!changed) throw new NotFoundError("No such chat");
			// A changed level changes the request's settings, so the cached prefix the provider already wrote may not be read back: the next message may have to write fresh cache entries at cache-write rates, which are above cache-read rates by a provider-dependent amount. No dollar figure is promised here, because the size of that prefix is the provider's to report.
			return ok({ level, cacheWarning: before === level ? null : "Changing the thinking level changes this chat's request settings, so its cached prefix may not be reusable: the next message may write fresh cache entries at cache-write rates (more than reading them back; the exact charge depends on the provider), after which it is warm again." });
		}),
		// The saved fallbacks are bare `{ provider, id }` (the cutover carries them so); the web app lists them by name.
		route("GET", "/api/model/fallbacks", async ({ app, principal }) => {
			const p = await principal();
			const refs = await app.providers.fallbacks(p);
			const { choices } = await settings(app, p);
			return ok({ models: refs.map((r: ModelRef) => choices.find((c) => same(c, r)) ?? { ...r, name: r.id, images: false }) });
		}),
		// The space's fallbacks are models the person can choose (an agent's own are checked the same way: `boot.ts`).
		route("PUT", "/api/model/fallbacks", async ({ app, principal, json }) => {
			const p = await principal();
			await app.identity.authz.enforce(p, "api:write");
			const models = await requireChoices(env, app, p, (await json()).models);
			const { choices } = await settings(app, p);
			return ok({ models: (await app.providers.setFallbacks(p, models)).map((r: ModelRef) => choices.find((c) => same(c, r)) ?? { ...r, name: r.id, images: false }) });
		}),
		route("GET", "/api/providers/built-in", async ({ app, principal }) => {
			await app.identity.authz.enforce(await principal(), "api:read");
			return ok({ providers: Object.entries(CATALOGS).map(([id, c]) => ({ id, name: c.name, models: c.models().map(catalogInfo) })) });
		}),
	];
}
