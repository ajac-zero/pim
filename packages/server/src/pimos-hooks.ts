/**
 * PimOS hooks, wired: the Gate that holds a computer's socket answers what a terminal on it sends (`{"type":"pimos"}`, services/computer/pimos-hooks.ts) with
 * `handlePimOsHook` (packages/app/src/pimos-hooks.ts). The computer's connection names the space, so there is nothing else to configure.
 */
import type { App } from "@pim/app/app";
import { handlePimOsHook } from "@pim/app/pimos-hooks";

export function servePimOsHooks(app: App): void {
	app.relay.pimosHook = (ownerId, hook, signal) => handlePimOsHook(app, ownerId, hook, { signal });
}
