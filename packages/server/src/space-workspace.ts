/**
 * The person's files for the Runner's tools: their paired computer's folder, with the objects behind it, when a computer is connected and the caller may use it; the objects alone
 * (`ObjectWorkspace` of `@pim/app/workspace`) when none is. The built-in skills are always readable as files under /workspace/skills, so an agent with no computer reads them with
 * `file_read` and overrides them with `file_write`.
 */
import type { App } from "@pim/app/app";
import { acquireRemote, type RelayBus, type RemoteComputer } from "@pim/app/relay";
import { ObjectWorkspace, type SkillEntry, type SpaceWorkspace, workspaceOf } from "@pim/app/workspace";
import { CapabilityUnavailableError, ForbiddenError } from "@pim/contracts/authz";
import type { Principal } from "@pim/contracts/identity";
import { shippedSkills } from "./builtin-skills.ts";

/** What the person's files need of the Runner: the application, and the Relay's bus (made when first needed) to reach a computer by. */
export type SpaceDeps = { app: App; relay: (() => Promise<RelayBus>) | undefined; /** The host reading for a prompt, which is no act of the principal and asks nothing of them. */ trusted?: boolean };

/** The owner's computer when one is connected, else null; whether a caller may use it is `connectedComputer`'s to ask. */
export async function connectedTo(relay: SpaceDeps["relay"], ownerId: string, capability: string): Promise<RemoteComputer | null> {
	try {
		return await acquireRemote(relay ? await relay().catch(() => null) : null, ownerId, capability);
	} catch (error) {
		if (error instanceof CapabilityUnavailableError) return null;
		throw error;
	}
}

/** The owner's computer when one is connected and `p` may use it, else null. */
export async function connectedComputer(deps: SpaceDeps, p: Principal, capability: string): Promise<RemoteComputer | null> {
	try {
		if (!deps.trusted) await deps.app.identity.authz.enforce(p, "computer:use");
	} catch (error) {
		if (error instanceof ForbiddenError) return null;
		throw error;
	}
	return connectedTo(deps.relay, p.ownerId, capability);
}

const objectsOf = (deps: SpaceDeps, p: Principal) => new ObjectWorkspace({ db: deps.app.db, objects: deps.app.objects, authz: deps.app.identity.authz }, p, { builtins: shippedSkills(), ...(deps.trusted ? { trusted: true } : {}) });

export async function spaceWorkspace(deps: SpaceDeps, p: Principal, capability: string): Promise<SpaceWorkspace> {
	return workspaceOf(objectsOf(deps, p), await connectedComputer(deps, p, capability));
}

/**
 * The skills in `/workspace/skills` for a prompt, which is rendered at every model request: the computer's when one is connected, with those only the objects have, and the objects' with
 * the built-in skills when none is. It is the host's own reading for the prompt, so it asks nothing of the agent and leaves no audit row.
 */
export async function skillsIndex(deps: SpaceDeps, p: Principal): Promise<SkillEntry[]> {
	const trusted = { ...deps, trusted: true };
	return workspaceOf(objectsOf(trusted, p), await connectedTo(deps.relay, p.ownerId, "skills")).skillsList();
}
