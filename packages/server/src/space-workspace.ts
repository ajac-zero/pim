/**
 * Pim-managed space workspace for the Runner's tools (`ObjectWorkspace` of `@pim/app/workspace`, with built-in skills under `/workspace/skills`).
 *
 * Pim-managed files, skills, and codemode spill artifacts NEVER silently divert to a paired Outpost:
 * they stay durable in Pim whether zero, one, or multiple Outposts are paired or online. Explicit Outpost file operations use
 * `ComputerWorkspace` bound to a specific Outpost inside `withOutpostContext(...)`.
 */
import type { App } from "@pim/app/app";
import { acquireRemote, type RelayBus, type RemoteComputer } from "@pim/app/relay";
import { ObjectWorkspace, type SkillEntry } from "@pim/app/workspace";
import { CapabilityUnavailableError } from "@pim/contracts/authz";
import type { Principal } from "@pim/contracts/identity";
import { shippedSkills } from "./builtin-skills.ts";

/** What the Runner needs for space workspace and optional Outpost presence checks. */
export type SpaceDeps = { app: App; relay?: (() => Promise<RelayBus>) | undefined; /** The host reading for a prompt, which is no act of the principal and asks nothing of them. */ trusted?: boolean };

/** The owner's computer when one is connected on the default subject, else null. */
export async function connectedTo(relay: SpaceDeps["relay"], ownerId: string, capability: string): Promise<RemoteComputer | null> {
	try {
		return await acquireRemote(relay ? await relay().catch(() => null) : null, ownerId, capability);
	} catch (error) {
		if (error instanceof CapabilityUnavailableError) return null;
		throw error;
	}
}

/** Strictly Pim-managed `ObjectWorkspace` under `/workspace` (zero computer fallback). */
export function pimWorkspace(deps: { app: App; trusted?: boolean }, p: Principal): ObjectWorkspace {
	return new ObjectWorkspace({ db: deps.app.db, objects: deps.app.objects, authz: deps.app.identity.authz }, p, {
		builtins: shippedSkills(),
		...(deps.trusted ? { trusted: true } : {}),
	});
}

/**
 * The skills in `/workspace/skills` for a prompt: strictly Pim-managed (`ObjectWorkspace` + built-in skills),
 * never changing location based on Outpost connectivity.
 */
export async function skillsIndex(deps: { app: App; relay?: SpaceDeps["relay"] }, p: Principal): Promise<SkillEntry[]> {
	return pimWorkspace({ app: deps.app, trusted: true }, p).skillsList();
}
