/**
 * What a reply shows under its text besides what it says: widgets, cards the web app draws from data (`web/src/components/widgets.tsx`). An agent asks for them in a ```widget block of its
 * reply, one name per line (`@pim/shared/widgets`). Pim's own are what is scheduled and the newest memories; the web app asks for each as it draws the reply (`GET /api/widgets`), so a widget
 * shows what is true then, not what was true when the agent wrote it.
 */
import type { App } from "@pim/app/app";
import type { Principal } from "@pim/contracts/identity";
import type { TriggerSpec } from "@pim/triggers/spec";
import { previewFirings } from "@pim/triggers/time";

type Text = string | { en: string; [locale: string]: string };
type Item = { title: string; detail?: string; time?: string; value?: number; max?: number };
export type ShownWidget = { id: string; title: Text; empty: Text } & ({ kind: "list" | "progress"; items: Item[] } | { failed: true });

export const WIDGETS: Record<string, { title: Text; empty: Text; description: string; load(app: App, p: Principal, agentId: string | null): Promise<{ kind: "list" | "progress"; items: Item[] }> }> = {
	"pim.schedule/upcoming": {
		title: { en: "Coming up", es: "Próximamente" },
		empty: { en: "Nothing scheduled. Ask for a reminder or a recurring check-in.", es: "Nada programado. Pide un recordatorio o un seguimiento periódico." },
		description: "The next timed and codemode triggers in this space, soonest first, with when each runs.",
		async load(app, p) {
			const rows = await app.db.owner(p.ownerId, async (tx) => (await tx.query("SELECT t.spec, c.wake_at FROM pim_app.triggers t LEFT JOIN pim_app.trigger_codemode_state c ON c.owner_id = t.owner_id AND c.trigger_id = t.id WHERE t.lifecycle = 'enabled' AND t.source IN ('time', 'codemode')")).rows);
			const now = Date.now();
			const upcoming: { title: string; at: number }[] = [];
			for (const row of rows) {
				const spec = row.spec as TriggerSpec;
				let at: number | null = null;
				if (spec.source.kind === "time") {
					try {
						at = previewFirings(spec.source, { now, count: 1 }).firings[0]?.at ?? null;
					} catch {
						at = null;
					}
				} else if (spec.source.kind === "codemode") {
					at = row.wake_at ? new Date(row.wake_at as Date).getTime() : null;
				}
				if (at !== null && Number.isFinite(at)) upcoming.push({ title: spec.label, at });
			}
			upcoming.sort((a, b) => a.at - b.at);
			return { kind: "list", items: upcoming.slice(0, 5).map((u) => ({ title: u.title.length > 120 ? `${u.title.slice(0, 119)}…` : u.title, time: new Date(u.at).toISOString() })) };
		},
	},
	"pim.memory/recent": {
		title: { en: "Recent memories", es: "Recuerdos recientes" },
		empty: { en: "Nothing remembered yet.", es: "Aún no hay recuerdos." },
		description: "The newest memories this agent can read.",
		async load(app, p, agentId) {
			const found = await app.memories.list(p, agentId ? (await app.agents.memoryOf(p, agentId)).reads : undefined);
			return { kind: "list", items: found.slice(0, 5).map((m) => ({ title: m.title, detail: m.body.length > 100 ? `${m.body.slice(0, 99)}…` : m.body, time: m.updatedAt.toISOString() })) };
		},
	},
};

/** Pim's own extensions, the ones that bring the widgets above, as `GET /api/extensions` lists them. */
const OWN_EXTENSIONS: Record<string, { name: string; description: string }> = {
	"pim.schedule": { name: "Schedules", description: "Work Pim does later, once or on a schedule." },
	"pim.memory": { name: "Memory", description: "What Pim remembers about you, in every chat." },
};
export const installedExtensions = () =>
	Object.entries(OWN_EXTENSIONS).map(([id, e]) => ({ id, ...e, widgets: widgetRefs().filter((ref) => ref.startsWith(`${id}/`)) }));

/** The widgets a chat can show, for the prompt that tells the model which ones exist. */
export const widgetRefs = () => Object.keys(WIDGETS);

/** Loads each widget asked for; one that throws comes back failed and the others still load. */
export async function loadWidgets(app: App, p: Principal, agentId: string | null, refs: string[]): Promise<ShownWidget[]> {
	return Promise.all(refs.map(async (id): Promise<ShownWidget> => {
		const w = WIDGETS[id]!;
		try {
			return { id, title: w.title, empty: w.empty, ...(await w.load(app, p, agentId)) };
		} catch (error) {
			console.warn(`widget ${id} failed`, error);
			return { id, title: w.title, empty: w.empty, failed: true };
		}
	}));
}
