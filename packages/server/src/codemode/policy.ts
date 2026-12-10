/**
 * Central codemode-first gateway policy for Pim agents.
 *
 * Every Pim agent tool — including core tools, grouped namespaces, hostops, and any future extension installed into
 * an agent's registry — is restricted to `callers: ["tools"]` (callable only inside codemode scripts) and cleared of
 * `deferred` so it stays discoverable inside codemode. Only the `codemode` tool itself has `callers: ["model"]`,
 * which makes direct model calls to raw tools and nested `codemode` recursion structurally impossible.
 */
import type { Extension, Registry, ToolRegistration } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";

/** Applies the codemode-first caller policy to one extension before installing it in an agent's registry. */
export function enforceCodemodeGatewayExtension(extension: Extension): Extension {
	if (!extension.tools || extension.tools.length === 0) return extension;
	const tools = extension.tools.map((tool): ToolRegistration => {
		const record = tool as unknown as { name: string; callers?: readonly string[]; deferred?: boolean };
		if (record.name === CODEMODE_TOOL_NAME) {
			return { ...(tool as object), callers: ["model"], deferred: undefined } as unknown as ToolRegistration;
		}
		return { ...(tool as object), callers: ["tools"], deferred: undefined } as unknown as ToolRegistration;
	});
	return { ...extension, tools };
}

/** Installs an extension into an agent registry with the central codemode-first gateway policy enforced. */
export function installAgentExtension(registry: Registry, extension: Extension): void {
	registry.install(enforceCodemodeGatewayExtension(extension));
}

/**
 * Verifies that an agent registry satisfies the codemode-first invariant:
 * - only `codemode` is callable by `"model"`;
 * - `codemode` is never callable by `"tools"` (no recursive codemode);
 * - every other tool is callable by `"tools"` only.
 */
export function assertCodemodeGateway(registry: Registry): void {
	const extensions = (registry as unknown as { snapshot?(): { installed(): Extension[] }; installed?(): Extension[] }).snapshot?.().installed()
		?? (registry as unknown as { installed?(): Extension[] }).installed?.()
		?? [];
	let sawCodemode = false;
	for (const ext of extensions) {
		for (const tool of ext.tools ?? []) {
			const record = tool as unknown as { name: string; callers?: readonly ("model" | "tools")[] };
			const callers = record.callers ?? ["model", "tools"];
			if (record.name === CODEMODE_TOOL_NAME) {
				sawCodemode = true;
				if (!callers.includes("model") || callers.includes("tools")) {
					throw new Error(`Codemode gateway violation: ${CODEMODE_TOOL_NAME} must have callers: ["model"], got ${JSON.stringify(callers)}`);
				}
			} else if (callers.includes("model")) {
				throw new Error(`Codemode gateway violation: tool ${record.name} in extension ${ext.name} must not be directly callable by model`);
			}
		}
	}
	if (!sawCodemode) throw new Error("Codemode gateway violation: codemode tool is not installed");
}
