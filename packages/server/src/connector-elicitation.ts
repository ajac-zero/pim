/**
 * MCP form elicitation as Google Workspace's servers use it (https://developers.google.com/workspace/guides/mcp-elicitation, the stateless `2026-07-28` MCP spec). A client says
 * in the `_meta` of each request that it can show a form. A server that wants the person's approval before a tool runs then answers `tools/call` with `resultType: "input_required"`:
 * an `inputRequests` map holding an `elicitation/create` request (a Markdown `message` and a schema with one enum, the choices) and an opaque `requestState`. The client asks the person
 * and sends the same call again with `requestState` and `inputResponses` beside the name and arguments. This file reads the request, answers it, and names what a refusal means;
 * `connector-tools.ts` parks the call on the person's decision, as it does for a tool that asks first.
 */
import { choiceDenies } from "@pim/app/operations";

/** Sent with each request that a person can be asked through: the stateless transport has no `initialize` to say it in, and a server that does not know this ignores it. */
export const ELICITATION_META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "Pim", version: "2.0.0" }, "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };

export type Choice = { value: string; label: string };
/** What a person is asked: what the server says and the choices it offers, with where the answer goes (`key` of the request, `field` of its schema) and the state to send back. */
export type Elicitation = { key: string; field: string; message: string; choices: Choice[]; requestState?: unknown };
/** What the person decided: yes or no, and the server's choice they took, when they took one. */
export type Decision = { approved: boolean; choice?: string | undefined };

const MAX_CHOICES = 12;
const humanize = (value: string) => value.toLowerCase().replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Whether the server wants an answer before it runs the call. */
export const inputRequired = (result: any): boolean => result?.resultType === "input_required";

/** The question in an `input_required` result, or why it cannot be shown: one form request of one enum is what the approval card takes. */
export function parseElicitation(result: any): Elicitation | string {
	const unsupported = (why: string) => `The service asked for something Pim cannot show (${why}), so the call was not made.`;
	const entries = Object.entries(result?.inputRequests ?? {});
	if (entries.length !== 1) return unsupported(entries.length === 0 ? "no question" : "several questions at once");
	const [key, request] = entries[0] as [string, any];
	const params = request?.params;
	if (request?.method !== "elicitation/create" || (params?.mode !== undefined && params.mode !== "form")) return unsupported("not a form");
	const properties = params?.requestedSchema?.properties;
	const fields = typeof properties === "object" && properties !== null ? Object.keys(properties) : [];
	if (fields.length !== 1) return unsupported("a form of more than one field");
	const field = fields[0]!;
	const schema = properties[field];
	const choices: Choice[] = Array.isArray(schema?.enum)
		? (schema.enum as unknown[]).flatMap((value, i): Choice[] => (typeof value === "string" ? [{ value, label: typeof schema.enumNames?.[i] === "string" ? schema.enumNames[i] : humanize(value) }] : []))
		: Array.isArray(schema?.oneOf)
			? (schema.oneOf as any[]).flatMap((option): Choice[] => (typeof option?.const === "string" ? [{ value: option.const, label: typeof option.title === "string" ? option.title : humanize(option.const) }] : []))
			: [];
	if (choices.length === 0) return unsupported("no choices");
	const message = typeof params.message === "string" && params.message.trim() ? params.message.trim() : "The service asks for your approval.";
	return { key, field, message: message.slice(0, 8000), choices: choices.slice(0, MAX_CHOICES).map((c) => ({ value: c.value.slice(0, 100), label: c.label.slice(0, 200) })), ...(result.requestState !== undefined ? { requestState: result.requestState } : {}) };
}

/**
 * The `inputResponses` for the person's decision. A choice they took is sent as it is; a plain Approve is `ALLOW_ONCE` and a plain Deny (or a timeout) `DENY_ONCE`, or a decline when
 * the server offers no such choice. A choice that refuses always refuses, whatever else was said.
 */
export function inputResponses(e: Elicitation, decision: Decision): Record<string, unknown> {
	const chosen = decision.choice !== undefined && e.choices.some((c) => c.value === decision.choice) ? decision.choice : undefined;
	const refused = !decision.approved || (chosen !== undefined && choiceDenies(chosen));
	const value = refused ? (chosen !== undefined && choiceDenies(chosen) ? chosen : e.choices.some((c) => c.value === "DENY_ONCE") ? "DENY_ONCE" : undefined) : (chosen ?? "ALLOW_ONCE");
	return { [e.key]: value === undefined ? { action: "decline" } : { action: "accept", content: { [e.field]: value } } };
}

/** What an agent should do about a refusal Google reports (`result._meta["google.com/error"]`): the model would otherwise try the same thing with another tool, and ask again. */
export function refusalGuidance(result: any): string | undefined {
	const reason = (result?._meta?.["google.com/error"]?.details as any[] | undefined)?.find((d) => typeof d?.reason === "string")?.reason;
	if (reason === "UserDeniedAction") return "The person declined this action. Do not try to reach the same goal with another tool; ask them what they would like instead.";
	if (reason === "AdminPolicyBlock") return "An administrator of the person's organization blocks this action, so it cannot be done with any tool from here. Tell the person.";
	return undefined;
}
