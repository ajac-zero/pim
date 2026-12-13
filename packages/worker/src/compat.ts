import type { Route } from "@pim/app/http";
import { computerAppRoutes } from "@pim/server/compat/computer-apps";
import { guestRoutes } from "@pim/server/compat/guests";
import { notificationRoutes } from "@pim/server/compat/notifications";
import { connectorScreens } from "@pim/server/compat/connectors";
import { connectorRoutes } from "@pim/server/connector-routes";
import { bootRoutes } from "@pim/server/compat/boot";
import { modelRoutes } from "@pim/server/compat/model";
import { chatgptImagesRoutes } from "@pim/server/compat/chatgpt-images";
import { fileRoutes } from "@pim/server/compat/chat-files";
import { bridgeRoutes } from "@pim/server/compat/app-bridge";
import { adminCompatRoutesFor } from "@pim/server/compat/admin";
import { chatRoutes } from "@pim/server/compat/chat";
import { usageRoutes } from "@pim/server/compat/usage";
import { apiClientRoutes } from "@pim/server/compat/api-clients";

/**
 * The web app's v1-shaped compat routes as the Worker serves them, in the same priority
 * order as `webCompatRoutesFor` on Node. Only the host-only areas that require a local
 * filesystem, Docker, or host daemon (`hostRoutes`, `managedComputerRoutes`,
 * `diagnosticsRoutes`) stay on Node; every portable web-standard route (themes, boot,
 * models, connectors, workspace files, admin, circles/guests, notifications, chat,
 * usage, API clients, computer apps) runs directly in workerd.
 */
export function workerCompatRoutes(env: Record<string, string | undefined>): Route[] {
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
		...chatRoutes,
		...usageRoutes(),
		...apiClientRoutes(),
	];
}

