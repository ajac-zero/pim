// How a thread's recorded `message` event reads as transcript messages. pi and the vendor CLIs record a tool call on the assistant's event (`data.toolCalls`) and each result as an event of its own (role `tool`); an Amp
// thread's messages are recorded as Amp sends them, with their tool steps in `data.parts` (a call in the assistant's message, its result in the user message that follows).
import type { MessagePart, TranscriptMessage } from "@pim/shared/transcript";

type Row = { seq: any; kind?: any; role: any; data?: any; at: any };

const object = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const args = (value: unknown): Record<string, unknown> => object(value);

/** The tool calls an event carries, in pi's shape or Amp's. A call without an id or name can't be shown or paired with a result, so it is left out rather than guessed at. */
function calls(d: Record<string, unknown>): { id: string; name: string; arguments: Record<string, unknown> }[] {
	const found: { id: string; name: string; arguments: Record<string, unknown> }[] = [];
	for (const c of [...(Array.isArray(d.toolCalls) ? d.toolCalls : []), ...(Array.isArray(d.parts) ? d.parts.filter((p) => object(p).type === "toolCall") : [])]) {
		const o = object(c);
		if (typeof o.id === "string" && o.id !== "" && typeof o.name === "string") found.push({ id: o.id, name: o.name, arguments: args(o.arguments) });
	}
	return found;
}

/** The reasoning an event carries, a block each: `data.thinking` (pi and the CLIs), or the thinking parts of an Amp message. */
function thoughts(d: Record<string, unknown>): string[] {
	const found: string[] = [];
	if (typeof d.thinking === "string" && d.thinking.trim()) found.push(d.thinking.trim());
	for (const p of Array.isArray(d.parts) ? d.parts : []) {
		const o = object(p);
		if (o.type === "thinking" && typeof o.text === "string" && o.text.trim()) found.push(o.text.trim());
	}
	return found;
}

/** The tool results an Amp event carries. */
function results(d: Record<string, unknown>): { id: string; name: string; text: string; isError: boolean }[] {
	const found: { id: string; name: string; text: string; isError: boolean }[] = [];
	for (const p of Array.isArray(d.parts) ? d.parts : []) {
		const o = object(p);
		if (o.type === "toolResult" && typeof o.id === "string" && o.id !== "") found.push({ id: o.id, name: typeof o.name === "string" ? o.name : "tool", text: typeof o.text === "string" ? o.text : "", isError: o.isError === true });
	}
	return found;
}

/** The transcript messages of one recorded message event: the message itself, then each tool result it carries as a message of role `tool` (the result's own id after the event's). A queued steer reads as the person's message, marked queued under its operation's id; its delivery writes no message of its own, because the turn that reads it records the real user message. */
export function eventMessages(e: Row): TranscriptMessage[] {
	const d = object(e.data);
	const timestamp = new Date(e.at).getTime();
	if (e.kind === "steer.queued") {
		const text = typeof d.text === "string" ? d.text : "";
		if (!text) return [];
		return [{ id: typeof d.operationId === "string" && d.operationId ? `steer:${d.operationId}` : String(e.seq), role: "user", parts: [{ type: "text", text }], timestamp, steerQueued: true }];
	}
	if (e.kind === "steer.delivered") return [];
	// A person's message is named by the operation that carried it, the same id its queued row had, so the two are one message however they arrive (the transcript route or the live stream).
	const id = e.role === "user" && typeof d.operationId === "string" && d.operationId ? `steer:${d.operationId}` : String(e.seq);
	if (e.role === "tool") {
		return [{ id, role: "tool", timestamp, parts: [{ type: "tool-result", id: String(d.toolCallId ?? ""), name: String(d.name ?? "tool"), content: [{ type: "text", text: String(d.text ?? "") }], error: d.isError === true }] }];
	}
	const parts: MessagePart[] = [];
	// What the agent reasoned comes before what it said and did, as the model produced it. An Amp message carries its reasoning among its `parts`; pi and the vendor CLIs record it on the event as `thinking`.
	for (const t of thoughts(d)) parts.push({ type: "thinking", text: t });
	if (d.text) parts.push({ type: "text", text: String(d.text) });
	for (const c of calls(d)) parts.push({ type: "tool-call", id: c.id, name: c.name, arguments: c.arguments as never });
	const answers = results(d);
	const role = (["user", "assistant", "tool", "notice"].includes(e.role ?? "") ? e.role : "notice") as TranscriptMessage["role"];
	// A user message of nothing but tool results is the agent's own plumbing, not something a person said.
	const carrier = answers.length > 0 && parts.length === 0;
	return [
		...(carrier ? [] : [{ id, role, parts, timestamp }]),
		...answers.map((r): TranscriptMessage => ({ id: `${id}:${r.id}`, role: "tool", timestamp, parts: [{ type: "tool-result", id: r.id, name: r.name, content: [{ type: "text", text: r.text }], error: r.isError }] })),
	];
}
