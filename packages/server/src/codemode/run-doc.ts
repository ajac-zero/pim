// The codemode run document, shared by the engine (which writes it) and the gated Outpost tools
// (which read it before dispatching an approved action: a nested call whose owning script has
// already ended — deadline, timeout, cancellation — must not resurrect its external action).
import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";

export type CodemodeDeclaredTool = {
	name: string;
	jsName: string;
	description: string;
	structured?: true;
	scopedOnly?: true;
};

export type CodemodeStart = {
	version: number;
	wrapperHash: string;
	startedAt: number;
	seed: number;
	fingerprint?: string;
	deadline?: number;
	tools: CodemodeDeclaredTool[];
	namespaces: { name: string; description?: string; instructions?: string; tools: string[] }[];
	globals: { name: string; spread: boolean }[];
	maxOutputTokens: number;
	store: Record<string, JsonValue>;
};

export type CodemodeRunState = {
	start?: CodemodeStart;
	outputDir?: string;
	result?: JsonObject;
	/** Set by the tool's `cancel()` hook when a parked run is aborted: a late wake must not resurrect it. */
	cancelled?: boolean;
	/** Active-CPU budget remaining when the run parked; a wake resumes with it, not a fresh budget. */
	remainingCpuMs?: number;
};

export const PimCodemodeRunDoc = defineDoc<CodemodeRunState>({
	kind: "pi.codemode.run",
	version: 1,
	scope: "task",
	initial: () => ({}),
	checkpointWhen: () => false,
});
