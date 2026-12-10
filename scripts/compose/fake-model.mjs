// OpenAI-compatible stand-in model for the Compose smoke test (scripts/compose/smoke.sh), like the preview's: it answers each user message in plain text ("Echo: ...");
// "/tool name {json}" makes it call that tool first (saying so in a line of text beside the call, as a model narrates its work), then answer with its result as text. "/say text" answers with
// the rest of the message as it is, for trying what a reply can hold (a ```ui or ```widget block, cards); "/stall" sends the response's headers and then
// nothing, as a model whose connection has gone quiet does (the run guard's proof).
import { createServer } from "node:http";
const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((p) => p.text ?? "").join(""));
createServer(async (req, res) => {
	let body = ""; for await (const c of req) body += c;
	if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "fake-1", object: "model" }] }));
	const request = JSON.parse(body || "{}");
	const msgs = request.messages ?? [];
	const system = textOf(msgs[0]);
	// A side job of the utility model (a title, a summary, ...) asks for one plain answer, not a stream; an app's window.pim.ask is told it comes from an app.
	if (request.stream === false && !system.includes("from a small app")) {
		const content = system.includes("name chats") ? "Fake Utility Title" : system.includes("improve messages") ? "Improved: " + textOf(msgs[1]) : system.includes("suggest") ? '{"messages":["Plan my week","Summarize this chat"]}' : "- Summary from the utility model";
		return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "c1", object: "chat.completion", model: request.model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
	}
	// A request with no tools, as an app's window.pim.ask makes, is answered with plain text.
	if (!request.tools?.length) {
		const asked = textOf([...msgs].reverse().find((m) => m.role === "user")).trim();
		res.writeHead(200, { "content-type": "application/json" });
		return res.end(JSON.stringify({ id: "c1", object: "chat.completion", created: 0, model: "fake-1", choices: [{ index: 0, message: { role: "assistant", content: `Echo: ${asked}` }, finish_reason: "stop" }] }));
	}
	// What the person said last, apart from the app's own context updates, and what came after it: the tool results the agent has, which it answers with.
	const lastUser = [...msgs].reverse().find((m) => m.role === "user" && !textOf(m).startsWith("[Context update]"));
	const since = msgs.slice(msgs.lastIndexOf(lastUser) + 1);
	const lastTool = since.findLast((x) => x.role === "tool");
	const text = textOf(lastUser).trim();
	const m = /^\/tool (\S+) (.*)$/s.exec(text);
	const say = /^\/say (.*)$/s.exec(text);
	console.log(new Date().toISOString(), request.model, since.at(-1)?.role ?? "user", JSON.stringify(text).slice(0, 80));
	res.writeHead(200, { "content-type": "text/event-stream" });
	if (text.startsWith("/stall") && !lastTool) return res.flushHeaders();
	const send = (o) => res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "fake-1", ...o })}\n\n`);
	const answer = (content) => send({ choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
	const call = (name, args) => {
		send({ choices: [{ index: 0, delta: { role: "assistant", content: `Calling ${name}.`, tool_calls: [{ index: 0, id: "call_" + Date.now(), type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
		send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
	};
	const offered = new Set((request.tools ?? []).map((t) => t?.function?.name ?? t?.name).filter(Boolean));
	const toCodemodeCall = (name, args) => {
		if (name === "codemode" || offered.has(name) || !offered.has("codemode")) return { name, args };
		return { name: "codemode", args: { code: `const r = await tools[${JSON.stringify(name)}](${JSON.stringify(args)}); text(typeof r === "string" ? r : JSON.stringify(r));` } };
	};
	if (m && !lastTool) {
		const target = toCodemodeCall(m[1], JSON.parse(m[2]));
		call(target.name, target.args);
	} else if (lastTool) answer(`Tool result: ${textOf(lastTool).slice(0, 400)}`);
	else if (say) answer(say[1]);
	else answer(`Echo: ${text}`);
	res.end("data: [DONE]\n\n");
}).listen(Number(process.env.PORT ?? 9000), () => console.log(`fake model on ${process.env.PORT ?? 9000}`));
