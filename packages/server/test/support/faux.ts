import { fauxAssistantMessage, fauxProvider as pimFauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { isDeferred } from "../../src/agent-tools.ts";

type Faux = ReturnType<typeof pimFauxProvider>;

/**
 * The scripted model, for tests that are about a tool and not about finding it. A deferred tool is not offered to the model until `tool_search` has loaded it, so before each scripted answer that
 * calls one, the model asks `tool_search` for it by name, as a real model does. A scripted answer written as a function is left as it is. `deferred-tools.test.ts` scripts `tool_search` itself.
 */
export function fauxProvider(...args: Parameters<typeof pimFauxProvider>): Faux {
	const faux = pimFauxProvider(...args);
	const set = faux.setResponses.bind(faux);
	faux.setResponses = (responses) =>
		set(
			responses.flatMap((step) => {
				const calls = typeof step === "function" ? [] : ((step as { content?: { type: string; name?: string }[] }).content ?? []).filter((part) => part.type === "toolCall" && isDeferred(part.name ?? ""));
				const names = [...new Set(calls.map((part) => part.name!))];
				return names.length > 0 ? [fauxAssistantMessage(names.map((name) => fauxToolCall("tool_search", { query: name, limit: 1 })), { stopReason: "toolUse" }), step] : [step];
			}),
		);
	return faux;
}
