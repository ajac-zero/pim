/**
 * PimOS hooks, wired: the Gate that holds a computer's socket answers what a terminal on it sends (`{"type":"pimos"}`, services/computer/pimos-hooks.ts) with
 * `handlePimOsHook` (packages/app/src/pimos-hooks.ts). The computer's connection names the space, so there is nothing else to configure.
 */
import type { App } from "@pim/app/app";
import { handlePimOsHook } from "@pim/app/pimos-hooks";

/** `onAdmitted`, when given, runs after a hook that puts words in a chat or fires a trigger: in an `all-in-one` it wakes the loops that work now has. */
export function servePimOsHooks(app: App, onAdmitted?: () => void): void {
	app.relay.pimosHook = async (ownerId, hook, signal) => {
		const answered = await handlePimOsHook(app, ownerId, hook, { signal });
		const action = (hook as { action?: unknown })?.action;
		if (action === "send" || action === "attach" || action === "ask" || action === "event") onAdmitted?.();
		return answered;
	};
}
