/**
 * The web app (web/) was built against the v1 Worker's API. These routes answer the paths and shapes it calls over v2's services, area by area,
 * each in a file of its own. They are tried before the Gate's built-in routes. A feature v2 does not have yet answers as v1 did when it was not
 * configured, so the app shows it as off rather than failing.
 */
import { computerAppRoutes } from "./computer-apps.ts";
import { openUiRoutes } from "./openui.ts";
import type { Route } from "@pim/app/http";
import { fileRoutes } from "./chat-files.ts";
import { adminCompatRoutesFor } from "./admin.ts";
import { bootRoutes } from "./boot.ts";
import { modelRoutes } from "./model.ts";
import { computerRoutes } from "./computer.ts";
import { connectorRoutes } from "../connector-routes.ts";
import { chatRoutesFor } from "./chat.ts";
import { apiClientRoutes } from "./api-clients.ts";
import { diagnosticsRoutes } from "./diagnostics.ts";
import { usageRoutes } from "./usage.ts";
import { bridgeRoutes } from "./app-bridge.ts";
import { notificationRoutes } from "./notifications.ts";
import { connectorScreens } from "./connectors.ts";
import { chatgptImagesRoutes } from "./chatgpt-images.ts";
import { guestRoutes } from "./guests.ts";
import { hostRoutes, managedComputerRoutes } from "../hostops/routes.ts";

/**
 * `/api/files` names one store per request, never a merge of two. Without `?outpost=` the path is Pim's own files (`chat-files.ts`):
 * listed, read, written and deleted in the objects whether zero, one or many Outposts are paired, connected, offline or missing the
 * folder — a paired computer is not consulted, discovered or fallen back to. With an explicit `?outpost=<idOrName>` the path is that
 * Outpost's files (`computer.ts`, as `managedComputerRoutes` leaves it): bound strictly to the named computer, failing closed when it is
 * offline (501 `capability_unavailable`), with no fallback to Pim or to any other computer, even where Pim holds a file at the same path.
 */
export function filesByStore(computer: Route[], objects: Route[]): Route[] {
	const mine = (r: Route, other: Route[]) => other.find((o) => o.method === r.method && o.pattern.source === r.pattern.source);
	return computer.map((c) => {
		const o = mine(c, objects);
		if (!o) return c;
		const run: Route["run"] = async (ctx) => (ctx.url.searchParams.get("outpost") ? c.run(ctx) : o.run(ctx));
		return { ...c, run };
	});
}

export const webCompatRoutesFor = (env: Record<string, string | undefined>): Route[] => [
	// Circles, visits and a guest's bot first: they replace the application's own answers to the same paths, which the web app does not read.
	...computerAppRoutes,
	...openUiRoutes,
	...guestRoutes(),
	...notificationRoutes(env),
	// Connectors come first: their approve and deny add "always approve" to the plain decision the boot routes make.
	...connectorScreens(),
	...connectorRoutes(),
	...bootRoutes,
	// Model settings first: /api/providers/built-in is answered by both, and the model work's answer is the one the provider forms use.
	...modelRoutes(env),
	...chatgptImagesRoutes(env),
	// The computer host and host operations, and a person's computer where the host keeps it (`../hostops/`): before the computer routes, which answer none paired.
	...hostRoutes({ env }),
	...filesByStore(managedComputerRoutes(computerRoutes()), fileRoutes()),
	...bridgeRoutes(env),
	...adminCompatRoutesFor(env),
	...chatRoutesFor(env),
	...usageRoutes(),
	...apiClientRoutes(),
	...diagnosticsRoutes(env),
];

export const webCompatRoutes: Route[] = webCompatRoutesFor(process.env);
