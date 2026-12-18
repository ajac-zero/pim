import type { Route } from "@pim/app/http";
import { computerAppRoutes } from "@pim/server/routes/computer-apps";
import { guestRoutes } from "@pim/server/routes/guests";
import { notificationRoutes } from "@pim/server/routes/notifications";
import { connectorScreens } from "@pim/server/routes/connectors";
import { connectorRoutes } from "@pim/server/connector-routes";
import { bootRoutes } from "@pim/server/routes/boot";
import { modelRoutes } from "@pim/server/routes/model";
import { chatgptImagesRoutes } from "@pim/server/routes/chatgpt-images";
import { fileRoutes } from "@pim/server/routes/chat-files";
import { bridgeRoutes } from "@pim/server/routes/app-bridge";
import { adminCompatRoutesFor } from "@pim/server/routes/admin";
import { chatRoutesFor } from "@pim/server/routes/chat";
import type { SandboxdDONamespaceLike } from "@pim/server/codemode/sandboxd-client";
import { usageRoutes } from "@pim/server/routes/usage";
import { apiClientRoutes } from "@pim/server/routes/api-clients";

/**
 * The web app's v1-shaped compat routes as the Worker serves them, in the same priority
 * order as `webCompatRoutesFor` on Node. Only the host-only areas that require a local
 * filesystem, Docker, or host daemon (`hostRoutes`, `managedComputerRoutes`,
 * `diagnosticsRoutes`) stay on Node; every portable web-standard route (themes, boot,
 * models, connectors, workspace files, admin, circles/guests, notifications, chat,
 * usage, API clients, computer apps) runs directly in workerd.
 */
export function workerCompatRoutes(env: Record<string, string | undefined>, sandboxd?: SandboxdDONamespaceLike): Route[] {
	return [
		...computerAppRoutes,
		...guestRoutes(),
		...notificationRoutes(env),
		...connectorScreens(),
		...connectorRoutes(),
		...bootRoutes,
		...modelRoutes(env),
		...chatgptImagesRoutes(env),
		...fileRoutes(),
		...bridgeRoutes(env),
		...adminCompatRoutesFor(env),
		...chatRoutesFor(sandboxd ? { ...env, SANDBOXD: sandboxd } : env),
		...usageRoutes(),
		...apiClientRoutes(),
	];
}

