import type { Route } from "@pim/app/http";
import { computerAppRoutes } from "@pim/server/compat/computer-apps";
import { guestRoutes } from "@pim/server/compat/guests";
import { notificationRoutes } from "@pim/server/compat/notifications";
import { chatRoutes } from "@pim/server/compat/chat";
import { usageRoutes } from "@pim/server/compat/usage";
import { apiClientRoutes } from "@pim/server/compat/api-clients";

/**
 * The web app's v1-shaped compat routes as the Worker serves them: the areas that run
 * on Web-standard services alone (circles and guests, notifications, chat surroundings
 * and its files, usage, API clients, computer apps), in the same order the Node Gate
 * tries them. The areas that need what workerd has not got stay on Node for now: the
 * model routes and boot screens (the agent host and its model catalog), the connector
 * screens and app bridge (the connector tools), the admin screens, computer files and
 * host operations (the host's filesystem and Docker), and diagnostics (host probes).
 * Their paths answer 404 here rather than failing at load, which is what keeps the
 * bundle able to start in workerd at all.
 */
export function workerCompatRoutes(env: Record<string, string | undefined>): Route[] {
	return [...computerAppRoutes, ...guestRoutes(), ...notificationRoutes(env), ...chatRoutes, ...usageRoutes(), ...apiClientRoutes()];
}
