// Coding workspaces on a person's paired Outpost, reached through the Relay: the transport the `@pim/coding` outpost provider speaks (`coding_ws_*` calls and streamed exec), and the live
// destination list the coding picker shows. The resolver is supplied by the role that can reach the computer (the Gate holds its socket or asks the bus; the Forge role asks the bus), and
// every call re-resolves it, so a reconnect pins the new session instead of replaying the old one's frames. Nothing here falls back: an unreachable outpost is an error, not another backend.
import { type Computer, type OutpostRecord } from "@pim/app/relay";
import type { OutpostDestinationInfo } from "@pim/forge/http/rest";
import type { OutpostExecHandle, OutpostExecInput, OutpostTransport } from "@pim/coding/workspace/outpost";
import type { ExecEvent } from "@pim/coding/workspace/types";

/** Where one paired computer is reached, live: the Gate's Relay, or the bus to whoever holds its socket. */
export type OutpostComputerResolver = (ownerId: string, computerId: string) => Promise<Computer>;

/** The provider id a thread's workspace carries for one outpost destination, so its stored handle routes back to that computer alone. */
export const outpostProviderId = (ownerId: string, computerId: string): string => `outpost:${ownerId}:${computerId}`;

/** The destination a routed provider id names, or null when it is not an outpost's. */
export const parseOutpostProviderId = (providerId: string): { ownerId: string; computerId: string } | null => {
	if (!providerId.startsWith("outpost:")) return null;
	const rest = providerId.slice("outpost:".length);
	const at = rest.indexOf(":");
	if (at <= 0 || at === rest.length - 1) return null;
	return { ownerId: rest.slice(0, at), computerId: rest.slice(at + 1) };
};

/** The transport one outpost destination speaks, over a resolver that reaches its live connection. */
export function relayOutpostTransport(resolve: OutpostComputerResolver, ownerId: string, computerId: string): OutpostTransport {
	return {
		async call<T = unknown>(op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T> {
			const computer = await resolve(ownerId, computerId);
			return computer.call<T>(op, args, timeoutMs);
		},
		async openExec(input: OutpostExecInput, onEvent: (event: ExecEvent) => void): Promise<OutpostExecHandle> {
			const computer = await resolve(ownerId, computerId);
			if (!computer.openExec) throw new Error("This computer does not offer coding exec streams. Update pim-computer.");
			return computer.openExec(input, onEvent);
		},
	};
}

/** One paired outpost as the destinations picker shows it, from its Relay record: whether it can run coding threads now, and why not when it cannot. */
export function outpostDestinationInfo(record: OutpostRecord): OutpostDestinationInfo {
	const coding = record.info?.capabilities?.coding_ws;
	const supportsCoding = record.online && coding?.status === "enabled";
	let blockedReason: string | null = null;
	if (!record.online) blockedReason = "offline";
	else if (coding?.status !== "enabled") blockedReason = coding?.reason ?? "this outpost does not offer coding workspaces; update pim-computer there";
	else if (record.info?.availability && record.info.availability !== "online") blockedReason = record.info.availability;
	else if (record.info?.capabilities?.exec && record.info.capabilities.exec.status !== "enabled") blockedReason = record.info.capabilities.exec.reason ?? `exec is ${record.info.capabilities.exec.status} on this outpost`;
	return {
		computerId: record.id,
		name: record.name,
		online: record.online,
		platform: record.info?.platform ?? record.machine ?? "",
		supportsCoding,
		blockedReason,
		codingProjectsDir: record.info?.codingProjectsDir ?? null,
	};
}
