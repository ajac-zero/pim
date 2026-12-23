import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityStreamParser, antigravity } from "../src/harness/antigravity";
import { CLAUDE_CODE_FLAGS, ClaudeStreamParser, claudeCode } from "../src/harness/claude-code";
import { authEnv } from "../src/harness/auth";
import { CODEX_FLAGS, CodexJsonParser, codex, shellScript } from "../src/harness/codex";
import { cliHarness } from "../src/harness/index";
import { MuseExecParser, muse } from "../src/harness/muse";
import { runHarnessQuotaProbe } from "../src/harness/quota";
import { describeModelFailure, parseModelFailure } from "../src/model-error";
import { type HarnessAuth, HarnessRunner, LineBuffer, type RunRecord, recoverRun, type RunnerDeps } from "../src/harness/runner";
import type { CliHarness, HarnessEvent, HarnessFiles, HarnessTurn } from "../src/harness/types";
import { mistralVibe, VIBE_FLAGS, VIBE_SESSIONS, VibeStreamParser, vibeRunDir } from "../src/harness/vibe";
import type { CodingThreadRow } from "../src/thread-store";
import type { TestRun } from "../src/tools/index";
import { type Restored, loginFreshness, loginProblem } from "../src/vault/inject";
import { type ExecEvent, type ExecOptions, type Workspace, WorkspaceFileError } from "../src/workspace/types";
import { ANTIGRAVITY_SESSION, antigravityFixture, antigravityLines, antigravityToken } from "./support/antigravity";
import { CLAUDE_SESSION, claudeCredentials, claudeFixture, claudeLines } from "./support/claude-code";
import { CODEX_SESSION, codexFixture, codexLines } from "./support/codex";
import { MUSE_SESSION, museAuth, museFixture, museLines } from "./support/muse";
import { VIBE_META, VIBE_SESSION, vibeExport, vibeLines, vibeOutput } from "./support/vibe";

// The CLI harness framework (src/coding/harness/) on its own: Claude Code's command line and stream-json parser against
// stream-json written from its documented schema (packages/coding/test/support/claude-code/), and the runner against a workspace whose
// `claude` is a script. How a coding thread uses them is in test/coding-thread-do.test.ts.

const fixture = claudeFixture;
const SESSION = CLAUDE_SESSION;

const parse = (text: string) => {
	const parser = new ClaudeStreamParser();
	return text.split("\n").flatMap((line) => parser.parseLine(line));
};

const TURN: HarnessTurn = { prompt: "Fix the greeting test", sessionId: SESSION, resume: false, maxBudgetUsd: 2.999, model: null, instructions: "Don't push.", sessionBefore: { costUsd: 0, usage: null } };

describe("Claude Code's stream-json", () => {
	it("is read into the session, the text as it is written, messages with their tools, retries, refusals and the result", () => {
		const events = parse(fixture("turn"));
		expect(events.filter((event) => event.type === "unparsed")).toEqual([]);
		expect(events[0]).toEqual({ type: "session", sessionId: SESSION, model: "claude-sonnet-5" });
		// The model's stream as it is written: thinking and text, not the signature or the tool's input.
		expect(events.filter((event) => event.type === "delta")).toEqual([
			{ type: "delta", kind: "thinking", text: "The greeting test fails; " },
			{ type: "delta", kind: "thinking", text: "run it first." },
			{ type: "delta", kind: "text", text: "I'll run the " },
			{ type: "delta", kind: "text", text: "tests first." },
		]);
		const messages = events.flatMap((event) => (event.type === "assistant" || event.type === "tool_result" ? [event.message] : []));
		expect(messages.map((message) => (message.role === "assistant" ? message.content.map((part) => part.type) : [`result:${message.toolName}`]))).toEqual([
			["thinking"],
			["text"],
			["toolCall"],
			["result:Bash"],
			["toolCall"],
			["result:Edit"],
			["toolCall"],
			// The subagent's own call and result aren't the thread's; what it found comes back as the Task call's result.
			["result:Task"],
			["text"],
		]);
		const assistants = events.filter((event): event is Extract<HarnessEvent, { type: "assistant" }> => event.type === "assistant");
		expect(assistants[2]!.message.content[0]).toEqual({ type: "toolCall", id: "toolu_01Bash", name: "Bash", arguments: { command: "npm test", description: "Run the tests" } });
		expect(assistants[2]!.message).toMatchObject({ provider: "claude-code", model: "claude-sonnet-5", stopReason: "toolUse", usage: { input: 2114, output: 184, cacheRead: 13008, cacheWrite: 5120 } });
		expect(assistants.map((event) => event.messageId)).toEqual(["msg_01A", "msg_01A", "msg_01A", "msg_01B", "msg_01C", "msg_01D"]);
		expect(assistants.at(-1)!.message.stopReason).toBe("stop");
		const bash = messages[3]!;
		expect(bash).toMatchObject({ role: "toolResult", toolCallId: "toolu_01Bash", toolName: "Bash", isError: true });
		expect(bash.role === "toolResult" && bash.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Tests  1 failed | 3 passed (4)") });
		expect(events.find((event) => event.type === "retry")).toEqual({ type: "retry", attempt: 1, maxRetries: 10, delayMs: 1200, error: "overloaded", status: 529 });
		expect(events.find((event) => event.type === "permission_denied")).toMatchObject({ type: "permission_denied", tool: "WebFetch" });
		expect(events.at(-1)).toEqual({
			type: "result",
			ok: true,
			reason: null,
			sessionId: SESSION,
			sessionCostUsd: 0.0841,
			text: "Fixed `greet` to include the name; the greeting test passes now.",
			errors: [],
		});
		expect(events.some((event) => event.type === "auth_failed")).toBe(false);
	});

	it("says when the run stopped at its budget, and when the CLI isn't signed in, though its result says success", () => {
		expect(parse(fixture("budget")).at(-1)).toMatchObject({ type: "result", ok: false, reason: "budget", sessionCostUsd: 1.2034, errors: ["Reached maximum budget ($1.20)"] });
		const login = parse(fixture("login"));
		expect(login.filter((event) => event.type === "auth_failed")).toHaveLength(2);
		expect(login.find((event) => event.type === "assistant")).toMatchObject({ message: { stopReason: "error", errorMessage: "Not logged in · Please run /login" } });
		expect(login.at(-1)).toMatchObject({ type: "result", ok: false, reason: "error" });
	});

	it("keeps a line that isn't JSON, or isn't a message, as unparsed and goes on; types it doesn't know are skipped", () => {
		const parser = new ClaudeStreamParser();
		expect(parser.parseLine("")).toEqual([]);
		expect(parser.parseLine("Waiting for background work to finish")).toEqual([{ type: "unparsed", line: "Waiting for background work to finish" }]);
		expect(parser.parseLine('{"type":"assistant","message":{"content":[{"type":"text","text":"cut')).toMatchObject([{ type: "unparsed" }]);
		expect(parser.parseLine("[1,2]")).toMatchObject([{ type: "unparsed" }]);
		expect(parser.parseLine('{"type":"rate_limit_event","session_id":"s"}')).toEqual([]);
		expect(parser.parseLine('{"type":"system","subtype":"hook_started","session_id":"s"}')).toEqual([]);
		// A tool result whose call it never saw still says what it was.
		expect(parser.parseLine('{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"x","content":"ok"}]},"parent_tool_use_id":null}')).toMatchObject([
			{ type: "tool_result", message: { toolName: "tool", content: [{ type: "text", text: "ok" }], isError: false } },
		]);
		// A picture in a tool result is checked against its bytes: the wrong declared type is corrected,
		// and bytes no provider can decode (an SVG sent as a PNG) become a placeholder, not a picture
		// that would refuse every later request of the thread.
		const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("rest of a jpeg")]).toString("base64");
		const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`).toString("base64");
		const pictured = JSON.stringify({
			type: "user",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "x",
						content: [
							{ type: "text", text: "taken" },
							{ type: "image", source: { type: "base64", media_type: "image/png", data: jpeg } },
							{ type: "image", source: { type: "base64", media_type: "image/png", data: svg } },
						],
					},
				],
			},
			parent_tool_use_id: null,
		});
		expect(parser.parseLine(pictured)).toMatchObject([
			{
				type: "tool_result",
				message: {
					content: [
						{ type: "text", text: "taken" },
						{ type: "image", data: jpeg, mimeType: "image/jpeg" },
						{ type: "text", text: expect.stringContaining("not a PNG, JPEG, GIF or WebP") },
					],
				},
			},
		]);
		expect(parser.parseLine('{"type":"system","subtype":"init","session_id":"s2","model":"claude-opus-5"}')).toEqual([{ type: "session", sessionId: "s2", model: "claude-opus-5" }]);
	});

	it("is read the same however its output is split into chunks, a last line without a newline included", () => {
		const text = fixture("turn").trimEnd();
		const whole = parse(text);
		for (const size of [1, 7, 64, 4096]) {
			const parser = new ClaudeStreamParser();
			const buffer = new LineBuffer();
			const events: HarnessEvent[] = [];
			for (let at = 0; at < text.length; at += size) for (const line of buffer.push(text.slice(at, at + size))) events.push(...parser.parseLine(line));
			for (const line of buffer.flush()) events.push(...parser.parseLine(line));
			expect(events.map((event) => event.type)).toEqual(whole.map((event) => event.type));
			expect(events.at(-1)).toEqual(whole.at(-1));
		}
	});
});

describe("Claude Code's command line", () => {
	it("runs -p headless with stream-json, a new session, the budget left and the trust settings, the prompt last", () => {
		const command = claudeCode.buildCommand(TURN);
		expect(command.slice(0, 2)).toEqual(["claude", "-p"]);
		expect(command).not.toContain("--bare");
		const flag = (name: string) => command[command.indexOf(name) + 1];
		expect(flag("--output-format")).toBe("stream-json");
		expect(command).toContain("--verbose");
		expect(command).toContain("--include-partial-messages");
		expect(flag("--session-id")).toBe(SESSION);
		expect(command).not.toContain("--resume");
		// The budget left, rounded down, so the CLI never stops later than the thread would.
		expect(flag("--max-budget-usd")).toBe("2.99");
		expect(flag("--permission-mode")).toBe("acceptEdits");
		expect(flag("--allowedTools")).toBe("Bash");
		expect(flag("--permission-prompts")).toBe("none");
		expect(flag("--setting-sources")).toBe("user");
		expect(JSON.parse(flag("--settings")!)).toEqual({ disableAllHooks: true });
		expect(command).toContain("--strict-mcp-config");
		expect(flag("--disallowedTools")).toBe("mcp__*");
		expect(command).not.toContain("--mcp-config");
		expect(command).not.toContain("--model");
		expect(flag("--append-system-prompt")).toBe("Don't push.");
		expect(command.slice(-2)).toEqual(["--", "Fix the greeting test"]);
		expect(command.slice(2, 2 + CLAUDE_CODE_FLAGS.length)).toEqual(CLAUDE_CODE_FLAGS);
	});

	it("resumes the session after the first turn, asks for a model when given one, and keeps a prompt that looks like a flag a prompt", () => {
		const command = claudeCode.buildCommand({ ...TURN, resume: true, model: "opus", prompt: "--help me", maxBudgetUsd: -1 });
		expect(command[command.indexOf("--resume") + 1]).toBe(SESSION);
		expect(command).not.toContain("--session-id");
		expect(command[command.indexOf("--model") + 1]).toBe("opus");
		expect(command[command.indexOf("--max-budget-usd") + 1]).toBe("0.00");
		expect(command.slice(-2)).toEqual(["--", "--help me"]);
	});

	it("signals the turn's process by its session, and finds the sign-in URL in what `claude auth login` prints", () => {
		expect(claudeCode.signalCommand(SESSION, "INT")).toEqual(["pkill", "-INT", "-f", SESSION]);
		expect(claudeCode.login!.command).toEqual(["claude", "auth", "login"]);
		const url = "https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&state=abc";
		expect(claudeCode.login!.authorizationUrl("Opening browser to sign in…\n")).toBeNull();
		expect(claudeCode.login!.authorizationUrl(`\u001b[1mBrowser didn't open? Use the url below to sign in:\u001b[22m\n\n${url}\n\nPaste code here if prompted > `)).toBe(url);
		expect(claudeCode.login!.authorizationUrl("See https://evil.example/oauth for help")).toBeNull();
		// What Claude Code 2.1.311 printed with its stdin a pipe, as in Pim's sign-in.
		const printed = "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference&code_challenge=oqqhCAcs&code_challenge_method=S256&state=tziRlIhp";
		expect(claudeCode.login!.authorizationUrl(`Opening browser to sign in…\nIf the browser didn't open, visit: ${printed}\nPaste code here if prompted > `)).toBe(printed);
		expect(claudeCode.env).toMatchObject({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" });
		// A person's runs share the login, and what the CLI says when another run spent the refresh token first is retried.
		expect(claudeCode.concurrentLogin).toBe(true);
		expect(JSON.parse(lines("expired").at(-1)!).result).toMatch(claudeCode.refreshFailure!);
		expect(JSON.parse(lines("login").at(-1)!).result).not.toMatch(claudeCode.refreshFailure!);
		expect(claudeCode.egress).toEqual(["api.anthropic.com", "claude.ai", "platform.claude.com"]);
	});
});

describe("Codex's JSONL", () => {
	const read = (text: string, parser = new CodexJsonParser()) => text.split("\n").flatMap((line) => parser.parseLine(line));
	type Of<T extends HarnessEvent["type"]> = Extract<HarnessEvent, { type: T }>;
	const messagesOf = (events: HarnessEvent[]) =>
		events.flatMap((event) => (event.type === "assistant" ? [event.message.content.map((part) => (part.type === "toolCall" ? `call:${part.name}` : part.type)).join(",")] : event.type === "tool_result" ? [`result:${event.message.toolName}`] : []));

	it("is read into the session, notices, retries, the transcript's messages with their tools, the session's tokens and the result", () => {
		const events = read(codexFixture("turn"));
		expect(events.filter((event) => event.type === "unparsed")).toEqual([]);
		expect(events[0]).toEqual({ type: "session", sessionId: CODEX_SESSION, model: null });
		expect(events.filter((event) => event.type === "notice")).toEqual([{ type: "notice", message: expect.stringContaining("Falling back from WebSockets") }]);
		expect(events.find((event) => event.type === "retry")).toEqual({ type: "retry", attempt: 1, maxRetries: 5, delayMs: 0, error: expect.stringContaining("upstream connect error"), status: 503 });
		expect(messagesOf(events)).toEqual([
			"thinking",
			"call:update_plan",
			"result:update_plan",
			"call:shell",
			"result:shell",
			"call:update_plan",
			"result:update_plan",
			"call:apply_patch",
			"result:apply_patch",
			"call:mcp__docs__search",
			"result:mcp__docs__search",
			"call:web_search",
			"result:web_search",
			// A command whose start wasn't printed still gets its call, once.
			"call:shell",
			"result:shell",
			"call:update_plan",
			"result:update_plan",
			// The plan's completion at the turn's end repeats what was shown, so it isn't shown again.
			"text",
		]);
		const assistants = events.filter((event): event is Of<"assistant"> => event.type === "assistant");
		const results = events.filter((event): event is Of<"tool_result"> => event.type === "tool_result");
		// The shell's command as the agent wrote it, not as Codex quoted it for `bash -lc`.
		const calls = assistants.flatMap((event) => event.message.content.filter((part) => part.type === "toolCall"));
		expect(calls.filter((call) => call.name === "shell").map((call) => call.arguments)).toEqual([{ command: "npm test" }, { command: "npx vitest run test/greet.test.ts && echo 'all good'" }]);
		expect(calls.find((call) => call.name === "apply_patch")!.arguments).toEqual({ changes: [{ path: "/workspace/repo/greet.ts", kind: "update" }] });
		expect(calls.filter((call) => call.name === "update_plan").map((call) => call.id)).toEqual(["item_2-0", "item_2-1", "item_2-2"]);
		expect(calls.at(-1)!.arguments).toEqual({ plan: [{ text: "Run the tests", completed: true }, { text: "Fix greet", completed: true }] });
		// Each result answers its call, and a shell's carries the command's own exit code.
		const shell = results.filter((event) => event.message.toolName === "shell");
		expect(shell.map((event) => [event.message.toolCallId, event.message.isError, event.exitCode])).toEqual([
			["item_3", true, 1],
			["item_7", false, 0],
		]);
		expect(shell[0]!.message.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Tests  1 failed | 3 passed (4)") });
		expect(results.find((event) => event.message.toolName === "mcp__docs__search")!.message.content).toEqual([{ type: "text", text: "test.each(table)(name, fn)" }]);
		expect(assistants.at(-1)!.message).toMatchObject({ provider: "codex", model: "codex", stopReason: "stop", content: [{ type: "text", text: "Fixed `greet` to include the name; the greeting test passes now." }] });
		expect(assistants.find((event) => event.message.content.some((part) => part.type === "toolCall"))!.message.stopReason).toBe("toolUse");
		// OpenAI's input tokens include the cached ones, which are counted apart.
		expect(events.at(-2)).toEqual({ type: "usage", usage: { input: 24310 - 19200, output: 1180, cacheRead: 19200, cacheWrite: 0 } });
		expect(events.at(-1)).toEqual({ type: "result", ok: true, reason: null, sessionId: CODEX_SESSION, sessionCostUsd: null, text: "Fixed `greet` to include the name; the greeting test passes now.", errors: [] });
		expect(events.some((event) => event.type === "auth_failed")).toBe(false);
	});

	it("says when the CLI isn't signed in or its login expired, as real Codex 0.167.0 printed it, and otherwise why the turn failed", () => {
		const login = read(codexFixture("login"));
		expect(login.filter((event) => event.type === "unparsed")).toEqual([]);
		// Codex's retries mention the 401 too, but only the turn's failure says the login is missing.
		expect(login.filter((event) => event.type === "retry")).toHaveLength(9);
		expect(login.filter((event) => event.type === "auth_failed")).toHaveLength(1);
		expect(login.at(-2)!.type).toBe("auth_failed");
		expect(login.at(-1)).toMatchObject({ type: "result", ok: false, reason: "error", sessionId: "01a1c152-02a4-78b1-96e1-ff9573c99a94", sessionCostUsd: null });
		const expired = read(codexFixture("expired"));
		expect(expired.map((event) => event.type)).toEqual(["session", "notice", "auth_failed", "result"]);
		expect(expired[2]).toEqual({ type: "auth_failed", message: "Your access token could not be refreshed. Please log out and sign in again." });
		const failed = read(codexFixture("failed"));
		expect(failed.some((event) => event.type === "auth_failed")).toBe(false);
		expect(failed.at(-1)).toMatchObject({ type: "result", ok: false, reason: "error", errors: [expect.stringContaining("exceeds the context window")] });
	});

	it("keeps a line that isn't JSON, or isn't an event, as unparsed and goes on; what it doesn't know is skipped", () => {
		const parser = new CodexJsonParser();
		expect(parser.parseLine("")).toEqual([]);
		expect(parser.parseLine("Reading additional input from stdin...")).toEqual([{ type: "unparsed", line: "Reading additional input from stdin..." }]);
		expect(parser.parseLine('{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"cut')).toMatchObject([{ type: "unparsed" }]);
		expect(parser.parseLine("[1,2]")).toMatchObject([{ type: "unparsed" }]);
		expect(parser.parseLine('{"no":"type"}')).toMatchObject([{ type: "unparsed" }]);
		expect(parser.parseLine('{"type":"turn.started"}')).toEqual([]);
		expect(parser.parseLine('{"type":"thread.archived","thread_id":"x"}')).toEqual([]);
		expect(parser.parseLine('{"type":"item.completed"}')).toEqual([]);
		expect(parser.parseLine('{"type":"item.completed","item":{"id":"item_9","type":"collab_tool_call","tool":"spawn_agent","status":"completed"}}')).toEqual([]);
		// A reasoning item with nothing in it, and an agent message still being written, are nothing yet.
		expect(parser.parseLine('{"type":"item.completed","item":{"id":"item_9","type":"reasoning","text":""}}')).toEqual([]);
		expect(parser.parseLine('{"type":"item.started","item":{"id":"item_9","type":"agent_message","text":"Hel"}}')).toEqual([]);
		// A failed MCP call's result is its error; a declined command says so.
		parser.parseLine('{"type":"item.started","item":{"id":"m","type":"mcp_tool_call","server":"s","tool":"t","arguments":{},"status":"in_progress"}}');
		expect(parser.parseLine('{"type":"item.completed","item":{"id":"m","type":"mcp_tool_call","server":"s","tool":"t","arguments":{},"result":null,"error":{"message":"server gone"},"status":"failed"}}')).toMatchObject([
			{ type: "tool_result", message: { toolCallId: "m", isError: true, content: [{ type: "text", text: "server gone" }] } },
		]);
		// An MCP picture is checked against its bytes, never taken at its declared type's word.
		const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("rest of a jpeg")]).toString("base64");
		const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>`).toString("base64");
		const pictured = JSON.stringify({
			type: "item.completed",
			item: {
				id: "p",
				type: "mcp_tool_call",
				server: "s",
				tool: "shot",
				arguments: {},
				status: "completed",
				result: {
					content: [
						{ type: "image", data: jpeg, mimeType: "image/png" },
						{ type: "image", data: svg, mimeType: "image/png" },
					],
				},
			},
		});
		expect(parser.parseLine(pictured).filter((event) => event.type === "tool_result")).toMatchObject([
			{
				type: "tool_result",
				message: {
					content: [
						{ type: "image", data: jpeg, mimeType: "image/jpeg" },
						{ type: "text", text: expect.stringContaining("not a PNG, JPEG, GIF or WebP") },
					],
				},
			},
		]);
		expect(parser.parseLine('{"type":"item.completed","item":{"id":"c","type":"command_execution","command":"rm -rf /","aggregated_output":"","exit_code":null,"status":"declined"}}')).toMatchObject([
			{ type: "assistant" },
			{ type: "tool_result", message: { isError: true, content: [{ type: "text", text: "Declined" }] }, exitCode: null },
		]);
		// A turn that ended without naming its session is of the session it resumed.
		const resumed = new CodexJsonParser({ model: "gpt-5.5-codex", sessionId: CODEX_SESSION, resume: true });
		expect(resumed.parseLine('{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":0,"output_tokens":2,"reasoning_output_tokens":0}}').at(-1)).toMatchObject({ sessionId: CODEX_SESSION });
		expect(resumed.parseLine('{"type":"item.completed","item":{"id":"a","type":"agent_message","text":"ok"}}')).toMatchObject([{ message: { model: "gpt-5.5-codex" } }]);
	});

	it("is read the same however its output is split into chunks, a last line without a newline included", () => {
		const text = codexFixture("turn").trimEnd();
		const whole = read(text);
		for (const size of [1, 7, 64, 4096]) {
			const parser = new CodexJsonParser();
			const buffer = new LineBuffer();
			const events: HarnessEvent[] = [];
			for (let at = 0; at < text.length; at += size) for (const line of buffer.push(text.slice(at, at + size))) events.push(...parser.parseLine(line));
			for (const line of buffer.flush()) events.push(...parser.parseLine(line));
			expect(events.map((event) => event.type)).toEqual(whole.map((event) => event.type));
			expect(events.at(-1)).toEqual(whole.at(-1));
		}
	});

	it("unwraps a shell's script from the command line Codex prints, keeping any other as it is", () => {
		expect(shellScript("/bin/bash -lc 'npm test'")).toBe("npm test");
		expect(shellScript(`bash -lc 'echo '"'"'hi'"'"' && ls'`)).toBe("echo 'hi' && ls");
		expect(shellScript('/usr/bin/zsh -c "go test ./... | tee \\"out\\""')).toBe('go test ./... | tee "out"');
		expect(shellScript("git status")).toBe("git status");
		expect(shellScript("bash -lc 'unterminated")).toBe("bash -lc 'unterminated");
		expect(shellScript("python -c 'print(1)'")).toBe("python -c 'print(1)'");
	});
});

describe("Codex's command line", () => {
	const CODEX_TURN: HarnessTurn = { ...TURN, sessionId: "5d3c7a9e-1b2f-4c6d-8e0a-9f1b2c3d4e5f" };

	it("runs `codex exec --json` in the checkout, untrusted, without the person's config, rules or Codex's own sandbox, the prompt last", () => {
		const command = codex.buildCommand(CODEX_TURN);
		expect(command).toEqual([
			"codex",
			"exec",
			"--json",
			"--ignore-user-config",
			"--ignore-rules",
			"--sandbox",
			"danger-full-access",
			"-c",
			'approval_policy="never"',
			"-c",
			'projects={"/workspace/repo"={trust_level="untrusted"}}',
			"-c",
			"analytics.enabled=false",
			"-C",
			"/workspace/repo",
			// The id Pim gave the turn is on its command line, for `pkill -f`, before Codex names its session.
			"-o",
			`/tmp/pim-codex-${CODEX_TURN.sessionId}.txt`,
			"-c",
			'developer_instructions="Don\'t push."',
			"--",
			"Fix the greeting test",
		]);
		expect(command.slice(2, 2 + CODEX_FLAGS.length)).toEqual(CODEX_FLAGS);
		// A workspace with a root of its own trusts and works in its own checkout.
		const rooted = codex.buildCommand({ ...CODEX_TURN, home: "/data/workspaces/s1" });
		expect(rooted).toContain('projects={"/data/workspaces/s1/repo"={trust_level="untrusted"}}');
		expect(rooted.join(" ")).not.toContain("/workspace/repo");
		expect(rooted[rooted.indexOf("-C") + 1]).toBe("/data/workspaces/s1/repo");
		expect(command).not.toContain("resume");
		expect(command).not.toContain("--skip-git-repo-check");
		expect(command).not.toContain("--dangerously-bypass-approvals-and-sandbox");
	});

	it("resumes Codex's session after the first turn, asks for a model when given one, and quotes instructions as a TOML string", () => {
		const instructions = 'Say "done".\nThen stop. \\o/ true';
		const command = codex.buildCommand({ ...TURN, sessionId: CODEX_SESSION, resume: true, model: "gpt-5.5-codex", prompt: "--help me", instructions });
		expect(command.slice(-4)).toEqual(["resume", CODEX_SESSION, "--", "--help me"]);
		expect(command[command.indexOf("-m") + 1]).toBe("gpt-5.5-codex");
		expect(command).toContain(`/tmp/pim-codex-${CODEX_SESSION}.txt`);
		const setting = command.find((arg) => arg.startsWith("developer_instructions="))!;
		// A TOML basic string reads back as the text: JSON's escapes are TOML's.
		expect(JSON.parse(setting.slice("developer_instructions=".length))).toBe(instructions);
	});

	it("signals the turn's process by its session, and finds the device-code page and code in what `codex login --device-auth` prints", () => {
		expect(codex.signalCommand(CODEX_SESSION, "INT")).toEqual(["pkill", "-INT", "-f", CODEX_SESSION]);
		expect(codex.login!.mode).toBe("device_code");
		expect(codex.login!.command).toEqual(["sh", "-c", 'mkdir -p "$CODEX_HOME" && exec codex login --device-auth']);
		// What Codex 0.167.0 printed, with its code replaced.
		const printed =
			"\nWelcome to Codex [v\u001b[90m0.167.0\u001b[0m]\n\u001b[90mOpenAI's command-line coding agent\u001b[0m\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m\n\n2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m\n   \u001b[94mK7QM-4XT9P\u001b[0m\n\n\u001b[90mContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.\u001b[0m\n";
		const halfway = printed.slice(0, printed.indexOf("2. Enter"));
		expect(codex.login!.authorizationUrl(halfway)).toBe("https://auth.openai.com/codex/device");
		expect(codex.login!.userCode!(halfway)).toBeNull();
		expect(codex.login!.userCode!(printed.slice(0, printed.indexOf("K7QM") + 6))).toBeNull();
		expect(codex.login!.userCode!(printed)).toBe("K7QM-4XT9P");
		expect(codex.login!.authorizationUrl("Open https://evil.example/codex/device")).toBeNull();
		expect(codex.env).toEqual({});
		expect(codex.egress).toEqual(["auth.openai.com", "chatgpt.com", "api.openai.com"]);
	});
});

describe("Antigravity's stream-json", () => {
	const AGY_TURN: HarnessTurn = { ...TURN, sessionId: "5d3c7a9e-1b2f-4c6d-8e0a-9f1b2c3d4e5f", model: "gemini-4-neon" };
	const read = (lines: readonly string[], turn: HarnessTurn = AGY_TURN) => {
		const parser = new AntigravityStreamParser(turn);
		return lines.flatMap((line) => parser.parseLine(line));
	};

	it("is read into the conversation, the text as it is written, one message for each step with its tokens, tool calls with their results, and the result", () => {
		const events = read(antigravityLines("turn"));
		expect(events.filter((event) => event.type === "unparsed")).toEqual([]);
		expect(events[0]).toEqual({ type: "session", sessionId: ANTIGRAVITY_SESSION, model: "gemini-4-neon" });
		expect(events.filter((event) => event.type === "delta")).toEqual([
			{ type: "delta", kind: "text", text: "I'll run the " },
			{ type: "delta", kind: "text", text: "tests first." },
			{ type: "delta", kind: "text", text: " \n" },
			{ type: "delta", kind: "text", text: "Fixed `greet` to include the name; the tests pass now." },
		]);
		const messages = events.flatMap((event) => (event.type === "assistant" || event.type === "tool_result" ? [event.message] : []));
		// The step that only reasoned, the user's own step and the checkpoint say nothing; a tool step is its call, then its result.
		expect(messages.map((message) => (message.role === "assistant" ? message.content.map((part) => part.type === "toolCall" ? `call:${part.name}` : part.type) : [`result:${message.toolName}`]))).toEqual([
			["text"],
			["call:run_command"],
			["result:run_command"],
			["call:write_to_file"],
			["result:write_to_file"],
			["call:run_command"],
			["result:run_command"],
			["call:run_command"],
			["result:run_command"],
			["text"],
		]);
		const assistants = events.filter((event): event is Extract<HarnessEvent, { type: "assistant" }> => event.type === "assistant");
		expect(assistants.map((event) => event.messageId)).toEqual(["step-1", "step-2", "step-4", "step-5", "step-6", "step-7"]);
		// The step's words, with Google's input tokens counted without the cached ones, which are counted apart.
		expect(assistants[0]!.message).toMatchObject({ provider: "antigravity", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "I'll run the tests first." }], usage: { input: 10302 - 8113, output: 182, cacheRead: 8113, cacheWrite: 0, totalTokens: 10484 } });
		// `run_command`'s CommandLine is the command, where the runner looks for test runs; the rest of its parameters stay.
		expect(assistants[1]!.message).toMatchObject({ stopReason: "toolUse", content: [{ type: "toolCall", id: "tool-2", name: "run_command", arguments: { command: "npm test", Cwd: "/workspace/repo" } }] });
		expect(assistants[1]!.message.content[0]).not.toHaveProperty("arguments.CommandLine");
		expect(assistants[2]!.message.content[0]).toMatchObject({ name: "write_to_file", arguments: { TargetFile: "/workspace/repo/src/greet.ts" } });
		const results = events.filter((event): event is Extract<HarnessEvent, { type: "tool_result" }> => event.type === "tool_result");
		expect(results[0]!.message).toMatchObject({ toolCallId: "tool-2", toolName: "run_command", isError: false, content: [{ type: "text", text: expect.stringContaining("Tests  1 failed | 3 passed (4)") }] });
		// A tool that reports an error is an error result with what it said.
		expect(results[3]!.message).toMatchObject({ toolCallId: "tool-6", isError: true, content: [{ type: "text", text: "The command timed out" }] });
		expect(events.some((event) => event.type === "auth_failed")).toBe(false);
		// The run's tokens, from the result (the sum of its steps'), with the cached ones apart.
		expect(events.at(-2)).toEqual({ type: "usage", usage: { input: 32918 - 29295, output: 349, cacheRead: 29295, cacheWrite: 0 } });
		expect(events.at(-1)).toEqual({ type: "result", ok: true, reason: null, sessionId: ANTIGRAVITY_SESSION, sessionCostUsd: null, text: "Fixed `greet` to include the name; the tests pass now.", errors: [] });
	});

	it("adds the run's tokens to the conversation's earlier ones, since the result counts the run only", () => {
		const before = { input: 1000, output: 100, cacheRead: 5000, cacheWrite: 0 };
		const events = read(antigravityLines("turn"), { ...AGY_TURN, sessionId: ANTIGRAVITY_SESSION, resume: true, sessionBefore: { costUsd: 0, usage: before } });
		expect(events.find((event) => event.type === "usage")).toEqual({ type: "usage", usage: { input: 1000 + 3623, output: 100 + 349, cacheRead: 5000 + 29295, cacheWrite: 0 } });
	});

	it("reports a failed run's error, and says the login is gone when that is what it printed", () => {
		expect(read(antigravityLines("failed")).at(-1)).toEqual({ type: "result", ok: false, reason: "error", sessionId: ANTIGRAVITY_SESSION, sessionCostUsd: null, text: null, errors: ["model gemini-4-neon is not available on your plan"] });
		expect(read(antigravityLines("failed")).some((event) => event.type === "auth_failed")).toBe(false);
		// What agy 1.5.26 printed with no login: a result with no conversation, whose error is the login's.
		const unauth = read(antigravityLines("unauth"));
		expect(unauth.map((event) => event.type)).toEqual(["usage", "auth_failed", "result"]);
		expect(unauth[1]).toEqual({ type: "auth_failed", message: "authentication failed or timed out" });
		expect(unauth[2]).toMatchObject({ type: "result", ok: false, reason: "error", sessionId: null });
		// A conversation it resumes is the result's when the result names none.
		expect(read([antigravityLines("unauth")[0]!], { ...AGY_TURN, sessionId: ANTIGRAVITY_SESSION, resume: true }).at(-1)).toMatchObject({ sessionId: ANTIGRAVITY_SESSION });
	});

	it("is not ok for a canceled or interrupted run, with a reason when the CLI gave none", () => {
		for (const status of ["CANCELED", "INTERRUPTED", "INVALID", "WAITING", "RUNNING"]) {
			const line = JSON.stringify({ event: "result", result: { conversation_id: ANTIGRAVITY_SESSION, status, response: "" } });
			expect(read([line]).at(-1)).toEqual({ type: "result", ok: false, reason: "error", sessionId: ANTIGRAVITY_SESSION, sessionCostUsd: null, text: null, errors: [`Antigravity stopped: ${status.toLowerCase()}`] });
		}
	});

	it("skips what the transcript has no use for, and keeps a line it can't read for the operator", () => {
		const skipped = [
			'{"event":"step_update","step_update":{"conversation_id":"c","step_index":0,"state":"DONE","step_type":"user_input"}}',
			'{"event":"step_update","step_update":{"conversation_id":"c","step_index":4,"state":"DONE","step_type":"checkpoint","usage":{"input_tokens":1}}}',
			'{"event":"step_update","step_update":{"conversation_id":"c","step_index":5,"state":"DONE","step_type":"subagent","subagent_info":{"subagents":[]}}}',
			'{"event":"step_update","step_update":{"conversation_id":"c","step_index":6,"state":"ACTIVE","step_type":"tool","tool_name":"run_command"}}',
			'{"event":"progress"}',
			"",
		];
		expect(read(skipped)).toEqual([]);
		expect(read(["Authentication required.", "[1,2]"])).toEqual([
			{ type: "unparsed", line: "Authentication required." },
			{ type: "unparsed", line: "[1,2]" },
		]);
	});

	it("shows a tool step once however often it is reported done, and reads other tools' parameters as they are", () => {
		const line = (index: number) => JSON.stringify({ event: "step_update", step_update: { step_index: index, state: "DONE", step_type: "tool", tool_name: "view_file", tool_info: { parameters: { AbsolutePath: "/workspace/repo/a.ts" }, output: { lines: 3 } } } });
		const events = read([line(9), line(9), line(10)]);
		expect(events.map((event) => event.type)).toEqual(["assistant", "tool_result", "assistant", "tool_result"]);
		expect(events[0]).toMatchObject({ message: { content: [{ type: "toolCall", id: "tool-9", name: "view_file", arguments: { AbsolutePath: "/workspace/repo/a.ts" } }] } });
		// An output that isn't text is kept as JSON.
		expect(events[1]).toMatchObject({ message: { isError: false, content: [{ type: "text", text: '{"lines":3}' }] } });
	});
});

describe("Antigravity's command line", () => {
	const AGY_TURN: HarnessTurn = { ...TURN, sessionId: "5d3c7a9e-1b2f-4c6d-8e0a-9f1b2c3d4e5f" };
	const LOG = `/tmp/pim-agy-${AGY_TURN.sessionId}.log`;

	it("runs `agy -p` with stream-json, every tool call approved and a log file named by the turn, Pim's instructions ahead of the first prompt", () => {
		const command = antigravity.buildCommand(AGY_TURN);
		// Through `sh`, as Vibe is: $0 is `agy`, $1 the directory the vault restored the login in, then `agy`'s own command line after the shell's `exec`.
		expect(command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
		const script = command[2]!;
		expect(script).toContain('target="$home/.gemini/antigravity-cli"');
		expect(script).toContain('[ ! "$target" -ef "$src" ]');
		expect(script).toContain('ln -s "$src" "$target"');
		expect(script).toContain('exec "$@"');
		expect(command.slice(3, 5)).toEqual(["agy", "/workspace/.gemini/antigravity-cli"]);
		expect(command.slice(5)).toEqual(["agy", "-p", "Don't push.\n\nFix the greeting test", "--output-format", "stream-json", "--dangerously-skip-permissions", "--log-file", LOG]);
		// The restored directory is named under the turn's home, so a workspace whose root is its own names its own.
		expect(antigravity.buildCommand({ ...AGY_TURN, home: "/data/workspaces/s1" })[4]).toBe("/data/workspaces/s1/.gemini/antigravity-cli");
	});

	it("resumes the conversation with the prompt alone, since the conversation already holds the instructions, and asks for the model", () => {
		const command = antigravity.buildCommand({ ...AGY_TURN, sessionId: ANTIGRAVITY_SESSION, resume: true, model: "gemini-4-hydrogen", prompt: "--now fix it too" });
		expect(command.slice(5)).toEqual(["agy", "-p", "--now fix it too", "--output-format", "stream-json", "--dangerously-skip-permissions", "--log-file", `/tmp/pim-agy-${ANTIGRAVITY_SESSION}.log`, "--conversation", ANTIGRAVITY_SESSION, "--model", "gemini-4-hydrogen"]);
	});

	it("asks for an effort only where the CLI takes one: not with a model that names its effort, not with an Orchestrator, and `minimal` is `low`", () => {
		const effortOf = (model: string | null, effort: string | null | undefined) => {
			const command = antigravity.buildCommand({ ...AGY_TURN, model, effort });
			return command.includes("--effort") ? command[command.indexOf("--effort") + 1] : null;
		};
		expect(effortOf("gemini-4-neon", "high")).toBe("high");
		expect(effortOf(null, "xhigh")).toBe("xhigh");
		expect(effortOf("gemini-4-carbon", " Max ")).toBe("max");
		expect(effortOf("gemini-4-neon", "minimal")).toBe("low");
		expect(effortOf("gemini-4-neon-high", "low")).toBeNull();
		expect(effortOf("gemini-pro-orchestrator-neon", "high")).toBeNull();
		expect(effortOf("gemini-4-neon", "turbo")).toBeNull();
		expect(effortOf("gemini-4-neon", "")).toBeNull();
		expect(effortOf("gemini-4-neon", null)).toBeNull();
		expect(effortOf("gemini-4-neon", undefined)).toBeNull();
		// The effort is a flag's value, never glued to the model.
		expect(antigravity.buildCommand({ ...AGY_TURN, model: "gemini-4-neon", effort: "high" }).slice(-4)).toEqual(["--model", "gemini-4-neon", "--effort", "high"]);
	});

	it("is a subscription harness whose runs share the login without a lock, with its own environment and no cost", () => {
		expect(antigravity).toMatchObject({ id: "antigravity", reportsCost: false, shellTool: "run_command", env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true", SSH_CONNECTION: "1" }, concurrentLogin: true });
		// What agy printed when its refresh was refused (a headless run can't finish the browser sign-in it falls back to): the vault's newest login is tried.
		expect(JSON.parse(antigravityLines("unauth")[0]!).result.error).toMatch(antigravity.refreshFailure!);
		expect(antigravity.apiKeyEnv).toBeUndefined();
		expect(antigravity.egress).toEqual(["accounts.google.com", "oauth2.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.sandbox.googleapis.com", "generativelanguage.googleapis.com", "businessaicode.googleapis.com", "aiplatform.googleapis.com", "antigravity.google"]);
		expect(cliHarness("antigravity")).toBe(antigravity);
	});

	it("finds the sign-in page in what `agy acp --login` prints, whole, and not before it is all there", () => {
		expect(antigravity.login!.mode).toBe("paste_code");
		expect(antigravity.login!.command).toEqual(["agy", "acp", "--login", "--disable-telemetry"]);
		// What agy 1.5.26 printed.
		const printed = antigravityFixture("login");
		const url = antigravity.login!.authorizationUrl(printed)!;
		expect(url).toMatch(/^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?access_type=offline&client_id=/);
		expect(url).toContain("redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback");
		expect(url).toContain("&state=");
		expect(url).not.toMatch(/\s/);
		expect(antigravity.login!.authorizationUrl("Open this link in a browser to log in with Google:\n\n")).toBeNull();
		expect(antigravity.login!.authorizationUrl("  \u001b[94mhttps://accounts.google.com/o/oauth2/auth?x=1\u001b[0m.\n")).toBe("https://accounts.google.com/o/oauth2/auth?x=1");
		expect(antigravity.login!.authorizationUrl("Visit https://evil.example/accounts.google.com/o")).toBeNull();
	});

	it("tells a lost login from what it prints on its error output, and not a model's refusal", () => {
		const failure = antigravity.loginFailure!;
		expect(failure.test("Authentication required. Please visit the URL to log in:")).toBe(true);
		expect(failure.test("error: authentication failed or timed out")).toBe(true);
		expect(failure.test("Error: not authenticated, please sign in")).toBe(true);
		expect(failure.test("model gemini-4-neon is not available on your plan")).toBe(false);
	});

	it("signals the turn's process and what it started, by the log file on its command line", () => {
		expect(antigravity.signalCommand(ANTIGRAVITY_SESSION, "INT").slice(0, 2)).toEqual(["sh", "-c"]);
		expect(antigravity.signalCommand(ANTIGRAVITY_SESSION, "KILL").slice(4)).toEqual([`/tmp/pim-agy-${ANTIGRAVITY_SESSION}.log`, "KILL"]);
	});

	// Real processes: a stand-in for agy that started a command, and an unrelated process with another session's log file.
	const hasPgrep = spawnSync("pgrep", ["-V"]).status === 0;
	it.skipIf(!hasPgrep)("ends the CLI and the command it started with SIGINT, and leaves another session's alone", async () => {
		const id = `test-${process.pid}-${Date.now()}`;
		const standIn = (session: string) => spawn("sh", ["-c", "sleep 60 & wait", "agy", "--log-file", `/tmp/pim-agy-${session}.log`], { stdio: "ignore", detached: false });
		const mine = standIn(id);
		const other = standIn(`${id}-other`);
		const exited = (child: ReturnType<typeof spawn>) => new Promise<string | null>((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
		const [mineExit, otherExit] = [exited(mine), exited(other)];
		try {
			await new Promise((resolve) => setTimeout(resolve, 300));
			const [cmd, ...args] = antigravity.signalCommand(id, "INT");
			expect(spawnSync(cmd!, args).status).toBe(0);
			expect(await mineExit).toBe("SIGINT");
			// Its command went with it: nothing of this session's is left.
			expect(spawnSync("pgrep", ["-f", `pim-agy-${id}.log`]).status).toBe(1);
			expect(other.exitCode).toBeNull();
			expect(spawnSync("pgrep", ["-f", `pim-agy-${id}-other.log`]).status).toBe(0);
		} finally {
			mine.kill("SIGKILL");
			other.kill("SIGKILL");
			await otherExit;
			spawnSync("pkill", ["-KILL", "-f", `pim-agy-${id}`]);
		}
	});
});

describe("Antigravity's login link through a real shell", () => {
	const TOKEN = antigravityToken({ access: "restored" });
	const SETTINGS = '{"theme":"dark"}';
	/** A stand-in `agy` that says what it found under `$HOME/.gemini/antigravity-cli/`, where the real one reads strictly. */
	const FAKE_AGY = `#!/bin/sh
printf 'HOME=%s\\n' "$HOME"
printf 'LINK=%s\\n' "$(readlink "$HOME/.gemini/antigravity-cli" 2>/dev/null || echo none)"
printf 'TOKEN=%s\\n' "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")"
printf 'SETTINGS=%s\\n' "$(cat "$HOME/.gemini/antigravity-cli/settings.json")"
`;
	const roots: string[] = [];
	afterEach(async () => {
		await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
	});

	/** A restored login in `work/.gemini/antigravity-cli/`, a separate `home/`, and the stand-in `agy` on `bin/`. */
	async function setup() {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pim-agy-shell-"));
		roots.push(root);
		const home = path.join(root, "home");
		const work = path.join(root, "work");
		const bin = path.join(root, "bin");
		await fs.mkdir(bin, { recursive: true });
		await fs.writeFile(path.join(bin, "agy"), FAKE_AGY, { mode: 0o755 });
		await fs.mkdir(path.join(work, ".gemini/antigravity-cli"), { recursive: true });
		await fs.writeFile(path.join(work, ".gemini/antigravity-cli/antigravity-oauth-token"), TOKEN);
		await fs.writeFile(path.join(work, ".gemini/antigravity-cli/settings.json"), SETTINGS);
		await fs.mkdir(home, { recursive: true });
		return { home, work, bin };
	}

	const runAgy = (work: string, home: string, bin: string) => {
		const [exe, ...rest] = antigravity.buildCommand({ ...TURN, sessionId: "5d3c7a9e-1b2f-4c6d-8e0a-9f1b2c3d4e5f", home: work });
		return spawnSync(exe!, rest, { encoding: "utf8", env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` } });
	};

	it.skipIf(process.platform === "win32")("links $HOME/.gemini/antigravity-cli at the restored login when HOME is not the workspace root, leaving .gitconfig alone", async () => {
		const { home, work, bin } = await setup();
		const gitconfig = '[credential "https://broker.example.test"]\n\thelper =\n';
		await fs.writeFile(path.join(home, ".gitconfig"), gitconfig);
		// A trailing slash on HOME is normalized away by the wrapper.
		const run = runAgy(work, `${home}/`, bin);
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout).toContain(`TOKEN=${TOKEN}`);
		expect(run.stdout).toContain(`SETTINGS=${SETTINGS}`);
		expect(run.stdout).toContain(`LINK=${path.join(work, ".gemini/antigravity-cli")}`);
		expect((await fs.lstat(path.join(home, ".gemini/antigravity-cli"))).isSymbolicLink()).toBe(true);
		expect(await fs.readFile(path.join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).toBe(TOKEN);
		expect(await fs.readFile(path.join(home, ".gitconfig"), "utf8")).toBe(gitconfig);
	});

	it.skipIf(process.platform === "win32")("replaces a real directory a failed run left at the link target, without harming the restored login", async () => {
		const { home, work, bin } = await setup();
		await fs.mkdir(path.join(home, ".gemini/antigravity-cli"), { recursive: true });
		await fs.writeFile(path.join(home, ".gemini/antigravity-cli/antigravity-oauth-token"), "stale");
		await fs.writeFile(path.join(home, ".gemini/antigravity-cli/stale.txt"), "stale");
		const run = runAgy(work, home, bin);
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout).toContain(`TOKEN=${TOKEN}`);
		expect(await fs.readFile(path.join(work, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).toBe(TOKEN);
		await expect(fs.readFile(path.join(home, ".gemini/antigravity-cli/stale.txt"), "utf8")).rejects.toThrow();
	});

	it.skipIf(process.platform === "win32")("creates no link and runs as itself when HOME already is the workspace root", async () => {
		const { work, bin } = await setup();
		const run = runAgy(work, work, bin);
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout).toContain(`TOKEN=${TOKEN}`);
		const stat = await fs.lstat(path.join(work, ".gemini/antigravity-cli"));
		expect(stat.isDirectory()).toBe(true);
		expect(stat.isSymbolicLink()).toBe(false);
	});

	it.skipIf(process.platform === "win32")("reads the quota through the same link, so a reading before any turn finds the restored login when HOME is not the workspace root", async () => {
		const { home, work, bin } = await setup();
		// A stand-in `agy` that answers usage only when it can read the restored token under $HOME, as the real one must.
		await fs.writeFile(
			path.join(bin, "agy"),
			`#!/bin/sh\nif grep -q restored "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" 2>/dev/null; then printf '%s\\n' '{"command":{"data":{"groups":[{"label":"Gemini Models","buckets":[{"window":"5h","remaining_fraction":0.82,"reset_time":"2026-12-12T15:00:00Z"}]}]}}}'; else echo no-login >&2; exit 1; fi\n`,
			{ mode: 0o755 },
		);
		const resolve = typeof antigravity.quota?.command === "function" ? antigravity.quota.command(work) : antigravity.quota!.command;
		const [exe, ...rest] = resolve;
		const run = spawnSync(exe!, rest, { encoding: "utf8", env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` } });
		expect(run.status, run.stderr).toBe(0);
		const snapshot = antigravity.quota!.parse(run.stdout, "2026-12-12T10:00:00.000Z");
		expect(snapshot?.buckets[0]).toMatchObject({ id: "gemini-models:5h", remainingPercent: 82 });
		expect((await fs.lstat(path.join(home, ".gemini/antigravity-cli"))).isSymbolicLink()).toBe(true);
	});

	it.skipIf(process.platform === "win32")("never replaces the restored login when $HOME/.gemini already reaches it", async () => {
		const { home, work, bin } = await setup();
		await fs.symlink(path.join(work, ".gemini"), path.join(home, ".gemini"));
		const run = runAgy(work, home, bin);
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout).toContain(`TOKEN=${TOKEN}`);
		// The `-ef` guard left both links and the restored directory as they were.
		expect((await fs.lstat(path.join(work, ".gemini/antigravity-cli"))).isSymbolicLink()).toBe(false);
		expect(await fs.readlink(path.join(home, ".gemini"))).toBe(path.join(work, ".gemini"));
		expect(await fs.readFile(path.join(work, ".gemini/antigravity-cli/antigravity-oauth-token"), "utf8")).toBe(TOKEN);
	});
});

/** The turn the Vibe fixtures were captured with: a new session, so Pim's id names its run directory. */
const VIBE_TURN: HarnessTurn = { ...TURN, sessionId: "5d3c7a9e-1b2f-4c6d-8e0a-9f1b2c3d4e5f" };
const VIBE_DIR = vibeRunDir(VIBE_TURN.sessionId);

/** The workspace's files as `finish` reads them, and what it removed. */
function vibeFiles(entries: Record<string, string>) {
	const files = new Map(Object.entries(entries));
	const removed: string[] = [];
	const access: HarnessFiles = {
		read: async (path) => files.get(path) ?? null,
		remove: async (path) => {
			removed.push(path);
			for (const each of [...files.keys()]) if (each === path || each.startsWith(`${path}/`)) files.delete(each);
		},
	};
	return { access, files, removed };
}

/** A run's export where Vibe writes it, and the journal's meta.json beside it. */
const exported = (name: Parameters<typeof vibeExport>[0], dir = VIBE_DIR, meta = true): Record<string, string> => ({
	[`${dir}/out/export.json`]: vibeExport(name),
	...(meta ? { [`${dir}/out/session/meta.json`]: VIBE_META } : {}),
});

/** What a run printed and left, as the parser reads it. */
async function readVibe(name: Parameters<typeof vibeExport>[0], turn: HarnessTurn = VIBE_TURN) {
	const parser = new VibeStreamParser(turn);
	const printed = vibeLines(name).flatMap((line) => parser.parseLine(line));
	const { access, removed } = vibeFiles(exported(name, vibeRunDir(turn.sessionId)));
	const finished = await parser.finish(access);
	return { printed, finished, events: [...printed, ...finished], removed };
}

describe("Mistral Vibe's streaming output", () => {
	type Of<T extends HarnessEvent["type"]> = Extract<HarnessEvent, { type: T }>;
	const of = <T extends HarnessEvent["type"]>(events: HarnessEvent[], type: T) => events.filter((event): event is Of<T> => event.type === type);
	const messagesOf = (events: HarnessEvent[]) =>
		events.flatMap((event) => (event.type === "assistant" ? [event.message.content.map((part) => (part.type === "toolCall" ? `call:${part.name}` : part.type)).join(",")] : event.type === "tool_result" ? [`result:${event.message.toolName}`] : []));

	it("is read into the session, the transcript's messages with their tools, and, from export.json, the model, the run's tokens and its cost", async () => {
		const { printed, finished, removed } = await readVibe("turn");
		expect(of(printed, "unparsed")).toEqual([]);
		// The session once, from the first entry; Vibe prints whole entries, never deltas.
		expect(printed[0]).toEqual({ type: "session", sessionId: VIBE_SESSION, model: null });
		expect(of(printed, "session")).toHaveLength(1);
		expect(of(printed, "delta")).toEqual([]);
		// The person's own message isn't the assistant's: the thread wrote it already.
		expect(messagesOf(printed)).toEqual([
			"thinking",
			"text",
			"call:file_system.bash",
			"result:file_system.bash",
			// `grep` run through bash, which Vibe shows as a search.
			"call:grep",
			"result:grep",
			"call:file_system.edit",
			"result:file_system.edit",
			"call:file_system.bash",
			"result:file_system.bash",
			"text",
		]);
		const assistants = of(printed, "assistant");
		expect(assistants[0]!.message.content).toEqual([{ type: "thinking", thinking: "The greeting test fails; run it first." }]);
		expect(assistants[2]!.message).toMatchObject({ provider: "mistral-vibe", stopReason: "toolUse", content: [{ type: "toolCall", name: "file_system.bash", arguments: { command: "npm test" } }] });
		expect(assistants[4]!.message.content[0]).toMatchObject({ name: "file_system.edit", arguments: { filePath: "greet.js", oldString: "Hello, ${name}`", newString: "Hello, ${name}!`" } });
		expect(assistants.at(-1)!.message).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Fixed `greet` to end with an exclamation mark; the greeting test passes now." }] });
		// Each call's result has the call's id; a failing command is an error, and a file edit, which prints nothing, says what it did.
		const results = of(printed, "tool_result").map((event) => event.message);
		expect(results.map((result) => result.toolCallId)).toEqual(assistants.filter((event) => event.message.stopReason === "toolUse").map((event) => event.messageId));
		expect(results.map((result) => result.isError)).toEqual([true, false, false, false]);
		expect(results[0]!.content[0]).toMatchObject({ text: expect.stringContaining("Tests  1 failed | 3 passed (4)") });
		expect(results[1]!.content[0]).toMatchObject({ text: expect.stringContaining("./greet.js:1:") });
		expect(results[2]!.content).toEqual([{ type: "text", text: "Edited greet.js" }]);
		expect(results[3]!.content[0]).toMatchObject({ text: expect.stringContaining("Tests  4 passed (4)") });
		// Vibe reports no tokens per message; the export has the run's, cached input apart, its model and its cost.
		expect(assistants.every((event) => event.message.usage.input === 0)).toBe(true);
		expect(finished).toEqual([
			{ type: "session", sessionId: VIBE_SESSION, model: "mistral-vibe-cli-latest" },
			{ type: "usage", usage: { input: 15000 - 12500, output: 200, cacheRead: 12500, cacheWrite: 0 } },
			{ type: "result", ok: true, reason: null, sessionId: VIBE_SESSION, sessionCostUsd: 0.007125, text: null, errors: [] },
		]);
		expect(removed).toEqual([VIBE_DIR]);
	});

	it("adds a resumed run's cost and tokens to what the session cost and used before, as export.json counts that run alone", async () => {
		const before = { costUsd: 0.007125, usage: { input: 2500, output: 200, cacheRead: 12500, cacheWrite: 0 } };
		const { printed, finished } = await readVibe("resume", { ...VIBE_TURN, sessionId: VIBE_SESSION, resume: true, sessionBefore: before });
		// Only the new run is printed.
		expect(messagesOf(printed)).toEqual(["text"]);
		expect(of(finished, "usage")).toEqual([{ type: "usage", usage: { input: 2500 + (4000 - 3500), output: 200 + 40, cacheRead: 12500 + 3500, cacheWrite: 0 } }]);
		const [result] = of(finished, "result");
		expect(result).toMatchObject({ ok: true, sessionId: VIBE_SESSION });
		expect(result!.sessionCostUsd).toBeCloseTo(0.007125 + 0.001575, 12);
		// A session Pim knew no tokens of before counts this run's.
		const fresh = await readVibe("resume", { ...VIBE_TURN, sessionId: VIBE_SESSION, resume: true, sessionBefore: { costUsd: 0.5, usage: null } });
		expect(of(fresh.finished, "usage")[0]!.usage).toEqual({ input: 500, output: 40, cacheRead: 3500, cacheWrite: 0 });
		expect(of(fresh.finished, "result")[0]!.sessionCostUsd).toBeCloseTo(0.501575, 12);
	});

	it("says when Vibe refused a tool call nobody approved, and the call's result says so", async () => {
		const parser = new VibeStreamParser(VIBE_TURN);
		const events = vibeLines("denied").flatMap((line) => parser.parseLine(line));
		const command = "echo 'Tests: 3 passed'; npm --version >/dev/null 2>&1; echo ok";
		expect(of(events, "permission_denied")).toEqual([{ type: "permission_denied", tool: "file_system.bash", message: `bash: ${command}` }]);
		expect(of(events, "tool_result")[0]!.message).toMatchObject({ toolName: "file_system.bash", isError: true, content: [{ type: "text", text: "Tool execution denied by approval callback" }] });
		expect(messagesOf(events)).toEqual(["text", "call:file_system.bash", "result:file_system.bash", "text"]);
	});

	it("ends a run stopped by its budget, an API error, a refused key, an interrupt or a session Vibe doesn't have as failed, saying why", async () => {
		const price = await readVibe("price");
		expect(of(price.finished, "result")).toEqual([{ type: "result", ok: false, reason: "budget", sessionId: "710915ed-6170-1736-b727-0b03b03e8754", sessionCostUsd: 1.35, text: null, errors: ["Mistral Vibe stopped: price limit"] }]);
		// The call it stopped before running is cancelled, which its result says.
		expect(of(price.printed, "tool_result")[0]!.message).toMatchObject({ isError: true, content: [{ type: "text", text: "client interrupt" }] });

		const error = await readVibe("error");
		expect(of(error.events, "auth_failed")).toEqual([]);
		expect(of(error.finished, "result")[0]).toMatchObject({ ok: false, reason: "error", sessionCostUsd: 0, errors: [expect.stringContaining("Invalid model: mock-broken")] });

		// What api.mistral.ai said to a made-up key: the thread waits for the person to connect Vibe again.
		const auth = await readVibe("auth");
		const message = "Invalid API key (from env var MISTRAL_API_KEY). Please check your API key and try again.";
		expect(of(auth.finished, "auth_failed")).toEqual([{ type: "auth_failed", message }]);
		expect(of(auth.finished, "result")[0]).toMatchObject({ ok: false, reason: "error", errors: [message] });
		const missingKey = new VibeStreamParser(VIBE_TURN);
		const none = await missingKey.finish(vibeFiles({ [`${VIBE_DIR}/out/export.json`]: JSON.stringify({ outcome: "config_error", error: { message: "Missing MISTRAL_API_KEY environment variable for mistral provider", code: null } }) }).access);
		expect(of(none, "auth_failed")).toHaveLength(1);

		// SIGINT: the run's cost so far is still counted.
		const interrupted = await readVibe("interrupted");
		expect(of(interrupted.finished, "result")[0]).toMatchObject({ ok: false, reason: "error", sessionCostUsd: 0.000714, errors: ["Mistral Vibe stopped: terminated"] });
		expect(of(interrupted.printed, "tool_result")[0]!.message).toMatchObject({ isError: true, content: [{ type: "text", text: "client interrupt" }] });

		// A session Vibe doesn't have: nothing printed, and no session, so the thread lets it go and starts a new one.
		const missing = await readVibe("missing", { ...VIBE_TURN, sessionId: "0b0b0b0b-0000-4000-8000-00000000dead", resume: true, sessionBefore: { costUsd: 0.25, usage: null } });
		expect(vibeOutput("missing")).toBe("");
		expect(missing.events).toEqual([{ type: "result", ok: false, reason: "error", sessionId: null, sessionCostUsd: null, text: null, errors: ["Session not found: 0b0b0b0b-0000-4000-8000-00000000dead"] }]);
	});

	it("removes the run's directory whatever it found, and says nothing more without an export", async () => {
		const parser = new VibeStreamParser(VIBE_TURN);
		parser.parseLine(vibeLines("turn")[0]!);
		const empty = vibeFiles({});
		expect(await parser.finish(empty.access)).toEqual([]);
		expect(empty.removed).toEqual([VIBE_DIR]);
		const cut = vibeFiles({ [`${VIBE_DIR}/out/export.json`]: '{"outcome": "fini' });
		expect(await new VibeStreamParser(VIBE_TURN).finish(cut.access)).toEqual([{ type: "unparsed", line: '{"outcome": "fini' }]);
		expect(cut.removed).toEqual([VIBE_DIR]);
		// Without the journal's meta.json, the model is the one the export's config pins, or none.
		const pinned = JSON.stringify({ ...JSON.parse(vibeExport("turn")), config: { active_model: "devstral", models: { devstral: { name: "devstral-2512" } } } });
		const alone = await new VibeStreamParser(VIBE_TURN).finish(vibeFiles({ [`${VIBE_DIR}/out/export.json`]: pinned }).access);
		expect(alone[0]).toEqual({ type: "session", sessionId: VIBE_SESSION, model: "devstral-2512" });
		const unpinned = await new VibeStreamParser(VIBE_TURN).finish(vibeFiles(exported("turn", VIBE_DIR, false)).access);
		expect(unpinned[0]).toEqual({ type: "session", sessionId: VIBE_SESSION, model: null });
	});

	it("keeps a line that isn't JSON as unparsed; skips the person's messages, entries still being written, discarded answers and types it doesn't know", () => {
		const parser = new VibeStreamParser(VIBE_TURN);
		const [user, , answer] = vibeLines("turn");
		const effect = vibeLines("turn")[3]!;
		expect(parser.parseLine("")).toEqual([]);
		expect(parser.parseLine("Warning: /workspace/repo is not trusted")).toEqual([{ type: "unparsed", line: "Warning: /workspace/repo is not trusted" }]);
		expect(parser.parseLine("[1,2]")).toMatchObject([{ type: "unparsed" }]);
		expect(parser.parseLine(user!)).toEqual([{ type: "session", sessionId: VIBE_SESSION, model: null }]);
		const entry = JSON.parse(answer!);
		expect(parser.parseLine(JSON.stringify({ ...entry, generationStatus: "in_progress" }))).toEqual([]);
		expect(parser.parseLine(JSON.stringify({ ...entry, outcome: { type: "discarded", cause: "output_limit" } }))).toEqual([]);
		expect(parser.parseLine(JSON.stringify({ ...entry, type: "checkpoint", kind: "turn" }))).toEqual([]);
		expect(parser.parseLine(JSON.stringify({ ...entry, type: "notice", level: "warning", message: "Context is almost full", detail: { kind: "agent_changed", agentName: "x" } }))).toEqual([{ type: "notice", message: "Context is almost full" }]);
		// An effect still running is written once it settles, and once only.
		const running = JSON.parse(effect);
		expect(parser.parseLine(JSON.stringify({ ...running, state: { status: "running" } }))).toEqual([]);
		expect(parser.parseLine(effect).map((event) => event.type)).toEqual(["assistant", "tool_result"]);
		expect(parser.parseLine(effect)).toEqual([]);
	});
});

describe("Mistral Vibe's command line", () => {
	const flag = (command: string[], name: string) => command[command.indexOf(name) + 1];

	it("starts Vibe through a shell that makes the run's directory anew, with Pim's instructions in its home and the prompt in a file", () => {
		const command = mistralVibe.buildCommand(VIBE_TURN);
		expect(command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
		const script = command[2]!;
		// The run's directory is new each turn; its home (VIBE_HOME, from the vault's files) is the person's own, so a subscription sign-in in it is the one the run uses.
		expect(script).toContain('rm -rf "$d" && mkdir -p "$d" "$VIBE_HOME"');
		expect(script).toContain('> "$VIBE_HOME/AGENTS.md"');
		expect(script).toContain("exec \"$@\"");
		expect(script).not.toContain('VIBE_HOME="$d/home"');
		// $0, then the directory, the instructions and the prompt, then Vibe's own command line.
		expect(command.slice(3, 5)).toEqual(["vibe", VIBE_DIR]);
		expect(command[5]).toMatch(/^Don't push\.\n\nThe repository's own AGENTS\.md files and \.vibe\/ configuration aren't loaded for you/);
		expect(command[6]).toBe("Fix the greeting test");
		const vibe = command.slice(7);
		expect(vibe.slice(0, 1 + VIBE_FLAGS.length)).toEqual(["vibe", "--output", "streaming", "--auto-approve"]);
		expect(flag(vibe, "--workdir")).toBe("/workspace/repo");
		expect(flag(vibe, "--output-dir")).toBe(`${VIBE_DIR}/out`);
		// The budget left, rounded down, so Vibe never stops later than the thread would.
		expect(flag(vibe, "--max-price")).toBe("2.99");
		expect(vibe.slice(-2)).toEqual(["--prompt-file", `${VIBE_DIR}/prompt.md`]);
		// The checkout is never trusted, and a new session runs Vibe's own model.
		for (const absent of ["--trust", "--resume", "--model", "--yolo", "-p", "--prompt"]) expect(vibe).not.toContain(absent);
		expect(vibe).not.toContain("Fix the greeting test");
	});

	it("asks Claude Code and Vibe for no budget flag when the thread has none", () => {
		expect(claudeCode.buildCommand({ ...TURN, maxBudgetUsd: null })).not.toContain("--max-budget-usd");
		expect(mistralVibe.buildCommand({ ...VIBE_TURN, maxBudgetUsd: null })).not.toContain("--max-price");
	});

	it("resumes Vibe's session after the first turn without --model, which Vibe refuses there, and asks for the model on a new session", () => {
		const resumed = mistralVibe.buildCommand({ ...VIBE_TURN, sessionId: VIBE_SESSION, resume: true, model: "devstral", prompt: "--help me", maxBudgetUsd: -1 });
		expect(flag(resumed, "--resume")).toBe(VIBE_SESSION);
		expect(resumed).not.toContain("--model");
		expect(flag(resumed, "--max-price")).toBe("0.00");
		expect(flag(resumed, "--output-dir")).toBe(`${vibeRunDir(VIBE_SESSION)}/out`);
		// A prompt that looks like a flag is only ever the prompt file's text.
		expect(resumed[6]).toBe("--help me");
		expect(resumed.slice(7)).not.toContain("--help me");
		const fresh = mistralVibe.buildCommand({ ...VIBE_TURN, model: "devstral" });
		expect(flag(fresh, "--model")).toBe("devstral");
		expect(vibeRunDir("../../etc")).toBe("/workspace/.pim-vibe/______etc");
	});

	it("signals the turn's process by its run directory, keeps the key off the command line, and turns off what a run doesn't need", () => {
		const command = mistralVibe.buildCommand(VIBE_TURN);
		expect(mistralVibe.signalCommand(VIBE_TURN.sessionId, "INT")).toEqual(["pkill", "-INT", "-f", `${VIBE_DIR}/out`]);
		// Only Vibe's own command line, after the shell's `exec`, carries it.
		expect(command.slice(7).join(" ")).toContain(`${VIBE_DIR}/out`);
		expect(mistralVibe).toMatchObject({ id: "mistral-vibe", name: "Mistral Vibe", apiKeyEnv: "MISTRAL_API_KEY", shellTool: "file_system.bash", egress: ["api.mistral.ai", "auth.mistral.ai"] });
		// Its subscription sign-in is the device-code flow (checked below), and its tokens live in files, never a keychain.
		expect(mistralVibe.login?.mode).toBe("device_code");
		expect(mistralVibe.env).toEqual({
			VIBE_SESSION_LOGGING__SAVE_DIR: VIBE_SESSIONS,
			VIBE_TOKEN_STORE: "file",
			VIBE_CLI_OIDC_FLOW: "device",
			VIBE_ENABLE_MCP: "false",
			VIBE_ENABLE_CONNECTORS: "false",
			VIBE_ENABLE_SUBAGENTS: "false",
			VIBE_DISABLED_SKILLS: '["*"]',
			VIBE_ENABLE_TELEMETRY: "false",
			VIBE_EXPERIMENTS__ENABLE: "false",
			VIBE_ENABLE_UPDATE_CHECKS: "false",
			VIBE_ENABLE_AUTO_UPDATE: "false",
			VIBE_SHOW_GREETING: "false",
			VIBE_ENABLE_NOTIFICATIONS: "false",
		});
		expect(VIBE_SESSIONS).toBe("/workspace/.vibe-sessions");
		expect(JSON.stringify(command)).not.toContain("MISTRAL_API_KEY");
	});
});

describe("subscription quota probes", () => {
	const at = "2026-12-12T10:00:00.000Z";

	it("reads Muse Code's allowance: its tier and its five-hour and weekly windows", () => {
		expect(muse.quota?.command).toEqual(["muse", "usage", "--json"]);
		const snapshot = muse.quota!.parse(
			JSON.stringify({ allowance: { tier: "pro", window: { usedPercent: 12.5, resetsAtMs: Date.parse("2026-12-12T15:00:00.000Z") }, weekly: { usedPercent: 40, resetsAtMs: Date.parse("2026-12-15T00:00:00.000Z") } } }),
			at,
		);
		expect(snapshot).toEqual({
			harness: "muse",
			plan: "pro",
			capturedAt: at,
			buckets: [
				{ id: "5h", label: "5h", window: "5h", usedPercent: 12.5, remainingPercent: 87.5, resetsAt: "2026-12-12T15:00:00.000Z" },
				{ id: "weekly", label: "Weekly", window: "weekly", usedPercent: 40, remainingPercent: 60, resetsAt: "2026-12-15T00:00:00.000Z" },
			],
		});
		// A preamble does not cost the reading, and no reading is no snapshot.
		expect(muse.quota!.parse(`Checking usage\n${JSON.stringify({ allowance: { tier: "pro", window: { usedPercent: 1, resetsAtMs: 1 } } })}`, at)?.buckets).toHaveLength(1);
		expect(muse.quota!.parse("not json", at)).toBeNull();
		expect(muse.quota!.parse("{}", at)).toBeNull();
	});

	it("reads Antigravity's usage per model group, keeping the groups' allowances apart", () => {
		// Through the turn's login-link wrapper (checked against a real shell below), with the restored directory under the given root.
		const command = typeof antigravity.quota?.command === "function" ? antigravity.quota.command("/workspace") : antigravity.quota?.command;
		expect(command?.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
		expect(command?.slice(3)).toEqual(["agy", "/workspace/.gemini/antigravity-cli", "agy", "usage", "--json"]);
		const snapshot = antigravity.quota!.parse(
			JSON.stringify({
				command: {
					data: {
						groups: [
							{
								label: "Gemini Models",
								buckets: [
									{ window: "5h", remaining_fraction: 0.82, reset_time: "2026-12-12T15:00:00Z" },
									{ window: "weekly", remaining_fraction: 0.45, reset_time: "2026-12-15T00:00:00Z" },
								],
							},
							{ label: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0.6, reset_time: "2026-12-12T16:00:00Z" }] },
						],
					},
				},
			}),
			at,
		);
		expect(snapshot?.buckets).toEqual([
			{ id: "gemini-models:5h", group: "Gemini Models", label: "Gemini Models 5h", window: "5h", usedPercent: 18, remainingPercent: 82, resetsAt: "2026-12-12T15:00:00.000Z" },
			{ id: "gemini-models:weekly", group: "Gemini Models", label: "Gemini Models weekly", window: "weekly", usedPercent: 55, remainingPercent: 45, resetsAt: "2026-12-15T00:00:00.000Z" },
			{ id: "claude-and-gpt-models:5h", group: "Claude and GPT models", label: "Claude and GPT models 5h", window: "5h", usedPercent: 40, remainingPercent: 60, resetsAt: "2026-12-12T16:00:00.000Z" },
		]);
		expect(antigravity.quota!.parse("{}", at)).toBeNull();
	});

	it("reads Codex's rate limits and its available reset credits", () => {
		const command = codex.quota!.command as readonly string[];
		expect(command[0]).toBe("node");
		expect(command.join(" ")).toContain("account/rateLimits/read");
		const snapshot = codex.quota!.parse(
			JSON.stringify({
				rateLimits: {
					planType: "plus",
					primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: Date.parse("2026-12-12T15:00:00.000Z") / 1000 },
					secondary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: Date.parse("2026-12-15T00:00:00.000Z") / 1000 },
				},
				rateLimitResetCredits: {
					credits: [
						{ id: "credit-1", title: "Weekly reset", status: "available", expiresAt: Date.parse("2026-12-20T00:00:00.000Z") / 1000 },
						{ id: "credit-2", title: "Spent", status: "redeemed" },
					],
				},
			}),
			at,
		);
		expect(snapshot).toEqual({
			harness: "codex",
			plan: "plus",
			capturedAt: at,
			buckets: [
				{ id: "5h", window: "5h", label: "5h", usedPercent: 18, remainingPercent: 82, resetsAt: "2026-12-12T15:00:00.000Z" },
				{ id: "weekly", window: "weekly", label: "Weekly", usedPercent: 55, remainingPercent: 45, resetsAt: "2026-12-15T00:00:00.000Z" },
			],
			resetCredits: [{ id: "credit-1", title: "Weekly reset", expiresAt: "2026-12-20T00:00:00.000Z" }],
		});
		expect(codex.quota!.parse("{}", at)).toBeNull();
	});

	it("reads Mistral Vibe's billing budgets and plan, with amounts", () => {
		const command = mistralVibe.quota!.command as readonly string[];
		expect(command[0]).toBe("node");
		expect(command.join(" ")).toContain("/billing/budget");
		const snapshot = mistralVibe.quota!.parse(
			JSON.stringify({
				budget: {
					vibe_budget: { usage_percentage: 31.5, initial_budget: 50, reset_at: "2027-01-01T00:00:00Z" },
					api_budget: { usage_percentage: 12, initial_budget: 100, reset_at: "2027-01-01T00:00:00Z" },
					currency: "EUR",
				},
				subscription: { plan_name: "Pro" },
			}),
			at,
		);
		expect(snapshot).toEqual({
			harness: "mistral-vibe",
			plan: "Pro",
			capturedAt: at,
			buckets: [
				{ id: "vibe_budget", label: "Vibe budget", window: "monthly", usedPercent: 31.5, remainingPercent: 68.5, resetsAt: "2027-01-01T00:00:00.000Z", used: 15.75, limit: 50, currency: "EUR" },
				{ id: "api_budget", label: "API budget", window: "monthly", usedPercent: 12, remainingPercent: 88, resetsAt: "2027-01-01T00:00:00.000Z", used: 12, limit: 100, currency: "EUR" },
			],
		});
		// A budget Mistral didn't answer is absent; neither answered is no snapshot.
		expect(mistralVibe.quota!.parse(JSON.stringify({ budget: { vibe_budget: null, api_budget: null }, subscription: { plan_name: "Pro" } }), at)).toBeNull();
	});

	it("writes a rotated refresh token back to the file store (0600) when its quota probe refreshes an expired sign-in", async () => {
		// The probe script against a stubbed issuer/billing API (injected fetch): rotation persisted, omission preserved.
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "pim-vibe-quota-"));
		try {
			const home = path.join(root, "home");
			await fs.mkdir(home, { recursive: true });
			const stub = path.join(root, "stub-fetch.cjs");
			await fs.writeFile(
				stub,
				[
					"globalThis.fetch = async (url, init) => {",
					"  const u = String(url);",
					"  const json = (body, ok = true) => ({ ok, json: async () => body });",
					"  if (u.endsWith('/.well-known/openid-configuration')) return json({ token_endpoint: 'https://auth.mistral.ai/oauth2/token' });",
					"  if (u.includes('/oauth2/token')) {",
					"    if (!String(init.body).includes('refresh_token=old-refresh')) return json({ error: 'bad_grant' }, false);",
					"    const omit = process.env.STUB_OMIT_ROTATION === '1';",
					"    return json({ id_token: 'new-id', access_token: 'new-access', expires_in: 3600, ...(omit ? {} : { refresh_token: 'new-refresh' }) });",
					"  }",
					"  if (u.includes('/billing/budget')) return json({ vibe_budget: { usage_percentage: 10, initial_budget: 50, reset_at: '2027-01-01T00:00:00Z' } });",
					"  if (u.includes('/billing/subscription')) return json({ plan_name: 'Pro' });",
					"  return json({}, false);",
					"};",
					"",
				].join("\n"),
			);
			const script = (mistralVibe.quota!.command as readonly string[])[2]!;
			const run = async (omitRotation: boolean) => {
				const tokens = { subject: "s", id_token: "old-id", access_token: "old-access", refresh_token: "old-refresh", id_token_expires_at: 1, client_id: "cid" };
				await fs.writeFile(path.join(home, "oidc_tokens.json"), JSON.stringify({ version: 1, entries: { "cli-oidc:v1:tokens": JSON.stringify(tokens), other: "keep" } }), { mode: 0o644 });
				const env: Record<string, string | undefined> = { ...process.env, VIBE_HOME: home, NODE_OPTIONS: `--require ${stub}`, ...(omitRotation ? { STUB_OMIT_ROTATION: "1" } : {}) };
				delete env.MISTRAL_API_KEY;
				const { status, stdout, stderr } = spawnSync("node", ["-e", script], { encoding: "utf8", env });
				expect(status, stderr).toBe(0);
				const stored = JSON.parse(await fs.readFile(path.join(home, "oidc_tokens.json"), "utf8"));
				return { tokens: JSON.parse(stored.entries["cli-oidc:v1:tokens"]), other: stored.entries.other, mode: (await fs.stat(path.join(home, "oidc_tokens.json"))).mode & 0o777, stdout };
			};
			// Rotated: the new refresh token is what the store holds, at 0600, the rest of the store untouched.
			const rotated = await run(false);
			expect(rotated.tokens).toMatchObject({ id_token: "new-id", access_token: "new-access", refresh_token: "new-refresh", client_id: "cid" });
			expect(rotated.tokens.id_token_expires_at).toBeGreaterThan(Date.now() / 1000);
			expect(rotated.mode).toBe(0o600);
			expect(rotated.other).toBe("keep");
			expect(mistralVibe.quota!.parse(rotated.stdout, at)?.plan).toBe("Pro");
			// Omitted by the issuer: the refresh token the probe spent is kept, not erased.
			const preserved = await run(true);
			expect(preserved.tokens).toMatchObject({ id_token: "new-id", refresh_token: "old-refresh" });
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("finds Mistral Vibe's device-code page and code in what its sign-in prints", () => {
		const login = mistralVibe.login!;
		expect(login.mode).toBe("device_code");
		expect(login.command[0]).toBe("node");
		expect(login.command.join(" ")).toContain("setup/oidc-start");
		expect(login.command.join(" ")).toContain("'device'");
		const printed = "Open this page to sign in: https://auth.mistral.ai/device?user_code=ABCD-EFGH\nEnter this code: ABCD-EFGH\n";
		expect(login.authorizationUrl(printed)).toBe("https://auth.mistral.ai/device?user_code=ABCD-EFGH");
		expect(login.userCode!(printed)).toBe("ABCD-EFGH");
		expect(login.userCode!("Open this page to sign in: https://auth.mistral.ai/device\n")).toBeNull();
		expect(login.authorizationUrl("Open https://evil.example/device")).toBeNull();
	});

	it("gives a harness with no probe none, and takes a secret out of what a probe prints", async () => {
		expect(claudeCode.quota).toBeUndefined();
		const key = "LLM_1607358788850350_TESTMUSEKEY0123456789";
		const workspace = {
			root: "/workspace",
			async *exec() {
				yield { type: "stdout", data: `${JSON.stringify({ allowance: { tier: key, window: { usedPercent: 5, resetsAtMs: Date.parse("2026-12-12T15:00:00.000Z") } } })}\n` } as ExecEvent;
				yield { type: "exit", code: 0 } as ExecEvent;
			},
		} as unknown as Workspace;
		const snapshot = await runHarnessQuotaProbe(muse, workspace, {}, { secrets: [key] });
		expect(snapshot?.plan).toBe("[redacted]");
		expect(JSON.stringify(snapshot)).not.toContain(key);
	});

	it("reads the quota around a turn, before and after, with the login in place", async () => {
		const calls: string[][] = [];
		let readings = 0;
		const workspace = {
			root: "/workspace",
			async *exec(cmd: string[]) {
				calls.push(cmd);
				if (cmd[1] === "usage") {
					const usedPercent = readings++ === 0 ? 10 : 25;
					yield { type: "stdout", data: `${JSON.stringify({ allowance: { tier: "pro", window: { usedPercent, resetsAtMs: Date.parse("2026-12-12T15:00:00.000Z") } } })}\n` };
					yield { type: "exit", code: 0 };
					return;
				}
				yield* prints(museLines("turn"));
			},
			async readFile() {
				throw new WorkspaceFileError("none");
			},
			async remove() {},
		} as unknown as Workspace;
		const log: string[] = [];
		const runner = new HarnessRunner(deps(workspace, log, { harness: muse, auth: { mode: "subscription" } }).options);
		const turn: HarnessTurn = { ...TURN, sessionId: MUSE_SESSION, model: "muse-ember-1.1" };
		await runner.prepare("op-1", { sessionId: turn.sessionId, resume: false });
		const result = await runner.run(turn, 60_000);
		expect(result.status).toBe("done");
		expect(calls.map((cmd) => cmd.slice(0, 2).join(" "))).toEqual(["muse usage", "muse exec", "muse usage"]);
		expect(result.quotaBefore?.buckets[0]).toMatchObject({ id: "5h", usedPercent: 10 });
		expect(result.quotaAfter?.buckets[0]).toMatchObject({ id: "5h", usedPercent: 25 });
	});
});

/* The runner, with a scripted workspace. */

type Script = (options: ExecOptions, signals: Signals) => AsyncGenerator<ExecEvent>;

/** The signals `pkill` sent, and a way for a script to wait for one. */
class Signals {
	readonly sent: string[] = [];
	readonly #waiting: { name: string; resolve: () => void }[] = [];

	send(name: string) {
		this.sent.push(name);
		for (const waiter of this.#waiting.filter((each) => each.name === name)) waiter.resolve();
	}

	/** Resolves when `name` is sent, or the command is killed. */
	wait(name: string, abort?: AbortSignal): Promise<"signal" | "killed"> {
		return new Promise((resolve) => {
			if (this.sent.includes(name)) return resolve("signal");
			this.#waiting.push({ name, resolve: () => resolve("signal") });
			abort?.addEventListener("abort", () => resolve("killed"));
		});
	}
}

/**
 * A workspace whose `claude`, `codex`, `agy` and `vibe` (the last two started by `/bin/sh`) run `script`, and whose `pkill` sends
 * what it is given. Its files are `files`, by path, which a script may write. Everything it runs is recorded.
 */
function scripted(script: Script, files = new Map<string, string>()) {
	const signals = new Signals();
	const commands: { cmd: string[]; options: ExecOptions }[] = [];
	const log: string[] = [];
	const workspace = {
		async *exec(cmd: string[], options: ExecOptions): AsyncGenerator<ExecEvent> {
			// A quota probe (the runner's before/after readings, ./quota.ts): it answers nothing here and is not one of the turn's commands. The probe's own tests drive it directly. Antigravity's probe rides its login-link wrapper, so its `usage` is an element deep in the argv.
			if ((cmd[0] === "node" && cmd[1] === "-e") || cmd[1] === "usage" || (cmd[0] === "/bin/sh" && cmd.includes("usage"))) {
				yield { type: "exit", code: 0 };
				return;
			}
			commands.push({ cmd, options });
			if (cmd[0] === "pkill") {
				log.push(`signal ${cmd[1]}`);
				signals.send(cmd[1]!.slice(1));
				yield { type: "exit", code: 0 };
				return;
			}
			// Muse Code's signal is a script that takes the session and the signal as its arguments.
			if (cmd[0] === "sh" && cmd[3] === "pim-signal" && cmd[5] !== undefined) {
				log.push(`signal -${cmd[5]}`);
				signals.send(cmd[5]);
				yield { type: "exit", code: 0 };
				return;
			}
			// Vibe's command follows its three wrapper arguments; Antigravity's follows the one restored directory.
			const name = cmd[0] === "/bin/sh" ? (cmd[5] === "agy" ? "agy" : cmd[7]) : cmd[0] === "sh" ? cmd[4] : cmd[0];
			if (name !== "claude" && name !== "codex" && name !== "vibe" && name !== "agy" && name !== "muse") throw new Error(`no ${cmd[0]}`);
			log.push(name);
			yield* script(options, signals);
		},
		async readFile(path: string) {
			const text = files.get(path);
			if (text === undefined) throw new WorkspaceFileError(`No such file: ${path}`);
			return new TextEncoder().encode(text);
		},
		async remove(path: string) {
			const gone = [...files.keys()].filter((each) => each === path || each.startsWith(`${path}/`));
			if (gone.length === 0) throw new WorkspaceFileError(`No such file: ${path}`);
			for (const each of gone) files.delete(each);
			log.push(`remove ${path}`);
		},
	} as unknown as Workspace;
	return { workspace, signals, commands, log, files };
}

/** `lines` as the CLI prints them, then its exit. */
async function* prints(lines: readonly string[], code = 0): AsyncGenerator<ExecEvent> {
	for (const line of lines) yield { type: "stdout", data: `${line}\n` };
	yield { type: "exit", code };
}

const lines = claudeLines;

const RESTORED: Restored = { userId: "ada", sessionId: "thread-1", harness: "claude-code", version: 3, connected: true, fingerprint: "f" };

/** Claude Code's script as a harness whose runs can't share a login, which takes the person's lock (Mistral Vibe with a subscription is one). */
const alone: CliHarness = { ...claudeCode, concurrentLogin: false };

/** The runner's other parts, each recording what happens to it in `log`. */
function deps(workspace: Workspace, log: string[], overrides: Partial<RunnerDeps> & { connected?: boolean; free?: boolean } = {}) {
	const records: (RunRecord | null)[] = [];
	const events: HarnessEvent[] = [];
	const tests: TestRun[] = [];
	const options: RunnerDeps = {
		harness: alone,
		workspace,
		auth: { mode: "subscription" },
		credentials: {
			restore: async () => {
				log.push("restore");
				return { ...RESTORED, connected: overrides.connected ?? true };
			},
			writeBack: async () => {
				log.push("write back");
			},
		},
		lock: {
			acquire: async () => {
				log.push("lock");
				return overrides.free ?? true;
			},
			release: async () => {
				log.push("unlock");
			},
		},
		journal: { save: (record) => records.push(record), clear: () => records.push(null) },
		onEvent: (event) => {
			events.push(event);
		},
		onTestRun: (run) => tests.push(run),
		graceMs: 50,
		...overrides,
	};
	return { options, records, events, tests };
}

async function prepared(options: RunnerDeps, resume = false) {
	const runner = new HarnessRunner(options);
	expect(await runner.prepare("op-1", { sessionId: SESSION, resume })).toEqual({ status: "ready" });
	return runner;
}

describe("a CLI harness run", () => {
	it("restores the login, runs the CLI in the checkout, hands on its events and test runs, and writes the login back after", async () => {
		const { workspace, commands, log } = scripted(() => prints(lines("turn")));
		const { options, records, events, tests } = deps(workspace, log, { harness: claudeCode });
		const runner = await prepared(options);
		const result = await runner.run(TURN, 60_000);
		expect(result).toMatchObject({ status: "done", sessionId: SESSION, sessionCostUsd: 0.0841, model: "claude-sonnet-5", lines: 32 });
		// Each model response counted once, though the CLI printed msg_01A three times.
		expect(result.usage).toEqual({ input: 2114 + 431 + 12 + 12, output: 184 + 96 + 58 + 58, cacheRead: 13008 + 20242 + 20673 + 20673, cacheWrite: 5120 + 0 + 620 + 620 });
		expect(log).toEqual(["restore", "claude", "write back"]);
		const [run] = commands;
		expect(run!.cmd).toEqual(claudeCode.buildCommand(TURN));
		expect(run!.options).toMatchObject({ cwd: "/workspace/repo", env: { HOME: "/workspace", CLAUDE_CONFIG_DIR: "/workspace/.claude", DISABLE_TELEMETRY: "1" } });
		expect(run!.options.timeoutMs).toBeGreaterThan(60_000);
		expect(events.map((event) => event.type)).toEqual(parse(fixture("turn")).map((event) => event.type));
		// `npm test` printed vitest's summary and failed with its exit code.
		expect(tests).toEqual([expect.objectContaining({ command: "npm test", exitCode: 1, timedOut: false, summary: { format: "vitest", passed: 3, failed: 1, skipped: 0, total: 4 } })]);
		// The run was kept with its login, and no lock, while it went on, and its progress line by line. Then it was forgotten.
		expect(records[1]).toMatchObject({ operationId: "op-1", sessionId: SESSION, resume: false, restored: RESTORED, locked: false, lines: 0 });
		expect(records.at(-2)).toMatchObject({ lines: 32 });
		expect(records.at(-1)).toBeNull();
	});

	it("waits for the person's login when there is none, clearing the workspace and letting the lock go without running", async () => {
		const { workspace, commands, log } = scripted(() => prints([]));
		const { options, records } = deps(workspace, log, { connected: false });
		expect(await new HarnessRunner(options).prepare("op-1", { sessionId: SESSION, resume: false })).toEqual({ status: "login_required" });
		expect(log).toEqual(["lock", "restore", "write back", "unlock"]);
		expect(commands).toEqual([]);
		expect(records.at(-1)).toBeNull();
	});

	it("runs a harness that can't share a login one at a time per person: busy while another run holds the lock, touching nothing", async () => {
		const { workspace, log } = scripted(() => prints([]));
		const { options, records } = deps(workspace, log, { free: false });
		expect(await new HarnessRunner(options).prepare("op-1", { sessionId: SESSION, resume: false })).toEqual({ status: "busy" });
		expect(log).toEqual(["lock"]);
		expect(records).toEqual([]);
	});

	it("neither restores a login nor locks when signed in through its environment, which it runs with", async () => {
		const { workspace, commands, log } = scripted(() => prints(lines("turn")));
		const auth: HarnessAuth = { mode: "env", env: { ANTHROPIC_BASE_URL: "https://gateway.example" } };
		const { options } = deps(workspace, log, { auth });
		const runner = await prepared(options);
		expect((await runner.run(TURN, 60_000)).status).toBe("done");
		expect(log).toEqual(["claude"]);
		expect(commands[0]!.options.env).toMatchObject({ ANTHROPIC_BASE_URL: "https://gateway.example" });
	});

	it("never reports a turn without a successful result as done: no result, a failed result, a crash, a lost login", async () => {
		const cases: [Script, Partial<ReturnType<HarnessRunner["run"]> extends Promise<infer R> ? R : never>][] = [
			[() => prints(lines("turn").slice(0, -1), 0), { status: "unanswered", reason: "harness_error", detail: "Claude Code exited 0 without a result" }],
			[() => prints(lines("budget"), 1), { status: "unanswered", reason: "budget", sessionCostUsd: 1.2034 }],
			[() => prints(lines("login"), 1), { status: "unanswered", reason: "login_required" }],
			[() => prints(["not json"], 2), { status: "unanswered", reason: "harness_error" }],
			[
				async function* () {
					yield { type: "stderr", data: "Error: No conversation found with session ID: 0b7f\n" };
					yield { type: "exit", code: 1 };
				},
				{ status: "unanswered", reason: "harness_error", detail: "Claude Code exited 1 without a result: Error: No conversation found with session ID: 0b7f" },
			],
		];
		for (const [script, expected] of cases) {
			const { workspace, log } = scripted(script);
			const { options } = deps(workspace, log);
			expect(await (await prepared(options)).run(TURN, 60_000)).toMatchObject(expected);
			// The login is written back and the lock let go whatever happened.
			expect(log.slice(-2)).toEqual(["write back", "unlock"]);
		}
	});

	it("writes the login back and lets the lock go when the workspace fails mid-run, and when handing an event on fails", async () => {
		const { workspace, log } = scripted(async function* () {
			yield { type: "stdout", data: `${lines("turn")[0]}\n` };
			throw new Error("The workspace manager went away");
		});
		const { options, records } = deps(workspace, log, {
			onEvent: () => {
				throw new Error("The transcript is full");
			},
		});
		await expect((await prepared(options)).run(TURN, 60_000)).rejects.toThrow("went away");
		expect(log).toEqual(["lock", "restore", "claude", "write back", "unlock"]);
		expect(records.at(-1)).toBeNull();
	});

	it("still lets the lock go and forgets the run when the write-back fails", async () => {
		const { workspace, log } = scripted(() => prints(lines("turn")));
		const { options, records } = deps(workspace, log, {
			credentials: {
				restore: async () => RESTORED,
				writeBack: async () => {
					throw new Error("vault down");
				},
			},
		});
		expect((await (await prepared(options)).run(TURN, 60_000)).status).toBe("done");
		expect(log).toEqual(["lock", "claude", "unlock"]);
		expect(records.at(-1)).toBeNull();
	});

	it("stops on abort with SIGINT, which the CLI ends its turn on, and reports the turn aborted", async () => {
		const { workspace, log, signals } = scripted(async function* (options, signals) {
			yield { type: "stdout", data: `${lines("turn")[0]}\n` };
			await signals.wait("INT", options.signal);
			yield* prints(['{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"0b7f4c52-9a1e-4d3b-8c2f-5e6a7b8c9d01","total_cost_usd":0.02,"errors":["Interrupted"]}'], 130);
		});
		const { options } = deps(workspace, log);
		const runner = await prepared(options);
		const running = runner.run(TURN, 60_000);
		await new Promise((resolve) => setTimeout(resolve, 10));
		await runner.abort();
		expect(await running).toMatchObject({ status: "unanswered", reason: "aborted", sessionCostUsd: 0.02 });
		expect(signals.sent).toEqual(["INT"]);
		expect(log).toEqual(["lock", "restore", "claude", "signal -INT", "write back", "unlock"]);
	});

	it("kills a CLI that ignores SIGINT after the grace, on abort and when the turn runs out of time", async () => {
		for (const how of ["abort", "timeout"] as const) {
			const { workspace, log, signals } = scripted(async function* (options, signals) {
				await signals.wait("KILL", options.signal);
				// Killed by the workspace: no exit code, and no result.
				yield { type: "exit", code: null, signal: "SIGTERM" };
			});
			const { options } = deps(workspace, log);
			const runner = await prepared(options);
			const started = Date.now();
			const running = runner.run(TURN, how === "timeout" ? 30 : 60_000);
			// The abort lands once the CLI is actually running (a quota reading goes first, when the harness has one).
			if (how === "abort") {
				await vi.waitFor(() => expect(log).toContain("claude"));
				await runner.abort();
			}
			const result = await running;
			expect(result).toMatchObject({ status: "unanswered", reason: how === "abort" ? "aborted" : "timeout" });
			await vi.waitFor(() => expect(signals.sent).toEqual(["INT", "KILL"]));
			expect(Date.now() - started).toBeLessThan(5_000);
			expect(log.filter((entry) => !entry.startsWith("signal"))).toEqual(["lock", "restore", "claude", "write back", "unlock"]);
		}
	});

	it("never cuts off a turn with no time limit that keeps working, past the stall window, and keeps its lock renewed", async () => {
		const out = lines("turn");
		const { workspace, commands, log } = scripted(async function* () {
			// Output every 40 ms for 400 ms, longer than the stall window, though no silence in it is.
			for (const text of out.slice(0, 10)) {
				await new Promise((resolve) => setTimeout(resolve, 40));
				yield { type: "stdout", data: `${text}\n` };
			}
			for (const text of out.slice(10)) yield { type: "stdout", data: `${text}\n` };
			yield { type: "exit", code: 0 };
		});
		const { options } = deps(workspace, log, { stallMs: 120, lockRenewMs: 50 });
		const runner = await prepared(options);
		const started = Date.now();
		const result = await runner.run(TURN, null);
		expect(Date.now() - started).toBeGreaterThan(350);
		expect(result).toMatchObject({ status: "done" });
		expect(commands[0]!.options.timeoutMs).toBeGreaterThan(24 * 60 * 60_000);
		// The lock was taken once to start and renewed while it ran.
		expect(log.filter((entry) => entry === "lock").length).toBeGreaterThan(2);
		expect(log.at(-1)).toBe("unlock");
	});

	it("reports a command the workspace cut off short of the turn's limit as that, not as the turn's own limit", async () => {
		// The turn's limit is 240 minutes; the workspace (a manager capping an exec) ends the command at once.
		const { workspace, log } = scripted(async function* () {
			yield { type: "exit", code: null, signal: "SIGKILL", timedOut: true };
		});
		const { options } = deps(workspace, log);
		const runner = await prepared(options);
		const result = await runner.run(TURN, 240 * 60_000);
		expect(result).toMatchObject({ status: "unanswered", reason: "timeout" });
		expect(result.detail).not.toContain("240");
		expect(result.detail).toContain("workspace stopped");
	});

	it("reports a turn whose CLI was ended by a SIGTERM nobody here sent (the gateway restarting) as cut off, not as the CLI's failure", async () => {
		const { workspace, log } = scripted(async function* () {
			yield { type: "stdout", data: `${lines("turn")[0]}\n` };
			yield { type: "exit", code: null, signal: "SIGTERM" };
		});
		const { options } = deps(workspace, log);
		const runner = await prepared(options);
		const result = await runner.run(TURN, null);
		expect(result).toMatchObject({ status: "unanswered", reason: "workspace_lost" });
		expect(result.detail).toContain("SIGTERM");
	});

	it("treats a CLI that exits 143 without a result as cut off too, since OpenShell reports a command ended by SIGTERM that way", async () => {
		const { workspace, log } = scripted(async function* () {
			yield { type: "stdout", data: `${lines("turn")[0]}\n` };
			yield { type: "exit", code: 143 };
		});
		const { options } = deps(workspace, log);
		expect(await (await prepared(options)).run(TURN, null)).toMatchObject({ status: "unanswered", reason: "workspace_lost" });
	});

	it("stops a turn that prints nothing for the stall window as stalled, with SIGINT", async () => {
		const { workspace, log, signals } = scripted(async function* (options, signals) {
			yield { type: "stdout", data: `${lines("turn")[0]}\n` };
			await signals.wait("INT", options.signal);
			yield { type: "exit", code: 130 };
		});
		const { options } = deps(workspace, log, { stallMs: 80 });
		const runner = await prepared(options);
		const started = Date.now();
		const result = await runner.run(TURN, null);
		expect(result).toMatchObject({ status: "unanswered", reason: "stalled", sessionId: SESSION });
		expect(result.detail).toContain("no progress");
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(signals.sent).toEqual(["INT"]);
	});

	it("stops before running when aborted while getting ready", async () => {
		const { workspace, commands, log } = scripted(() => prints(lines("turn")));
		const { options } = deps(workspace, log);
		const runner = await prepared(options);
		await runner.abort();
		expect(await runner.run(TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect(commands).toEqual([]);
		expect(log).toEqual(["lock", "restore", "write back", "unlock"]);
	});

	it("finishes off a run a restart cut off: the CLI killed, the login written back, the lock let go, the turn interrupted", async () => {
		const { workspace, log, signals } = scripted(() => prints([]));
		const { options, records } = deps(workspace, log);
		const record: RunRecord = { operationId: "op-1", sessionId: SESSION, resume: true, startedAt: 0, lines: 12, restored: RESTORED, locked: true };
		const result = await recoverRun(options, record);
		expect(result).toMatchObject({ status: "unanswered", reason: "interrupted", sessionCostUsd: null, lines: 12 });
		expect(result.detail).toContain("after 12 lines");
		expect(signals.sent).toEqual(["KILL"]);
		expect(log).toEqual(["signal -KILL", "write back", "unlock"]);
		expect(records).toEqual([null]);
		// One restored before its run started holds no lock to let go.
		const before = scripted(() => prints([]));
		await recoverRun(deps(before.workspace, before.log).options, { ...record, restored: null, locked: false });
		expect(before.log).toEqual(["signal -KILL"]);
	});
});

describe("a Claude Code run that shares the person's login", () => {
	it("takes no lock, so it runs while another run holds it, and runs again from its session with the newest login when its refresh was refused", async () => {
		let call = 0;
		const { workspace, commands, log } = scripted(() => (call++ === 0 ? prints(lines("expired"), 1) : prints(lines("turn"))));
		const renewed: Restored = { ...RESTORED, version: 9, login: "new" };
		const asked: Restored[] = [];
		const credentials = {
			restore: async () => ({ ...RESTORED, login: "old" }),
			writeBack: async (restored: Restored) => void log.push(`write back v${restored.version}`),
			// The run that spent the token saved the next one, and a step put it here before the CLI was done failing.
			sync: async (restored: Restored) => ({ ...restored, version: 8, login: "new" }),
			renew: async (restored: Restored) => (asked.push(restored), renewed),
		};
		const { options } = deps(workspace, log, { harness: claudeCode, credentials, syncMs: 1, free: false, onEvent: () => new Promise((resolve) => setTimeout(resolve, 5)) });
		const result = await (await prepared(options)).run(TURN, 60_000);
		expect(result).toMatchObject({ status: "done", sessionId: SESSION });
		// It asks for a login newer than the one the refused try started with, not the one a step has since put in.
		expect(asked.map((restored) => restored.login)).toEqual(["old"]);
		// The CLI reported the session, so it is resumed: naming its id as a new session again is refused ("already in use").
		const runs = commands.filter((command) => command.cmd[0] === "claude");
		expect(runs).toHaveLength(2);
		expect(runs[1]!.cmd).toEqual(claudeCode.buildCommand({ ...TURN, resume: true, prompt: `${TURN.prompt}\n\nContinue where you left off from the repository state as it stands; do not redo work it already reflects.` }));
		expect(log.filter((entry) => entry.includes("lock"))).toEqual([]);
		expect(log.at(-1)).toMatch(/^write back v/);
	});

	it("counts the tokens of both tries when the refusal came in the middle of the turn", async () => {
		const refused = lines("expired").slice(1);
		let call = 0;
		const { workspace, log } = scripted(() => (call++ === 0 ? prints([...lines("turn").slice(0, -1), ...refused], 1) : prints(lines("turn"))));
		const credentials = { restore: async () => RESTORED, writeBack: async () => {}, renew: async (restored: Restored) => ({ ...restored, version: restored.version + 1 }) };
		const { options } = deps(workspace, log, { harness: claudeCode, credentials });
		const result = await (await prepared(options)).run(TURN, 60_000);
		expect(result.status).toBe("done");
		expect(result.usage.output).toBe(2 * (184 + 96 + 58 + 58));
	});

	it("is left for the person to sign in again when no newer login came", async () => {
		const { workspace, commands, log } = scripted(() => prints(lines("expired"), 1));
		const credentials = { restore: async () => RESTORED, writeBack: async () => void log.push("write back"), renew: async () => null };
		const { options } = deps(workspace, log, { harness: claudeCode, credentials });
		expect(await (await prepared(options)).run(TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "login_required" });
		expect(commands.filter((command) => command.cmd[0] === "claude")).toHaveLength(1);
		expect(log.at(-1)).toBe("write back");
	});

	it("stops on abort and after a restart with its login written back and no lock to let go", async () => {
		const { workspace, log, signals } = scripted(async function* (options, signals) {
			yield { type: "stdout", data: `${lines("turn")[0]}\n` };
			await signals.wait("INT", options.signal);
			yield { type: "exit", code: 130 };
		});
		const { options } = deps(workspace, log, { harness: claudeCode });
		const runner = await prepared(options);
		const running = runner.run(TURN, 60_000);
		await vi.waitFor(() => expect(log).toContain("claude"));
		await runner.abort();
		expect(await running).toMatchObject({ reason: "aborted" });
		expect(signals.sent).toEqual(["INT"]);
		expect(log).toEqual(["restore", "claude", "signal -INT", "write back"]);
		const after = scripted(() => prints([]));
		await recoverRun(deps(after.workspace, after.log, { harness: claudeCode }).options, { operationId: "op-1", sessionId: SESSION, resume: true, startedAt: 0, lines: 1, restored: RESTORED, locked: false });
		expect(after.log).toEqual(["signal -KILL", "write back"]);
	});
});

describe("a Codex run", () => {
	const CODEX_TURN: HarnessTurn = { ...TURN, sessionId: "5d3c7a9e-1b2f-4c6d-8e0a-9f1b2c3d4e5f" };
	const codexDeps = (workspace: Workspace, log: string[], overrides: Partial<RunnerDeps> & { connected?: boolean } = {}) =>
		deps(workspace, log, { harness: codex, credentials: { restore: async () => (log.push("restore"), { ...RESTORED, harness: "codex", connected: overrides.connected ?? true }), writeBack: async () => void log.push("write back") }, ...overrides });

	it("restores the login, runs Codex in the checkout with its config directory, and reports the session's tokens and test runs", async () => {
		const { workspace, commands, log } = scripted(() => prints(codexLines("turn")));
		const { options, tests, events } = codexDeps(workspace, log);
		const runner = new HarnessRunner(options);
		expect(await runner.prepare("op-1", { sessionId: CODEX_TURN.sessionId, resume: false })).toEqual({ status: "ready" });
		const result = await runner.run(CODEX_TURN, 60_000);
		expect(result).toMatchObject({ status: "done", sessionId: CODEX_SESSION, sessionCostUsd: null, model: "codex", lines: codexLines("turn").length });
		// Codex reports no tokens per message, only the session's at the turn's end.
		expect(result.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(result.sessionUsage).toEqual({ input: 5110, output: 1180, cacheRead: 19200, cacheWrite: 0 });
		// Codex's runs share the login, so the run takes no lock.
		expect(log).toEqual(["restore", "codex", "write back"]);
		expect(commands[0]!.cmd).toEqual(codex.buildCommand(CODEX_TURN));
		expect(commands[0]!.options).toMatchObject({ cwd: "/workspace/repo", env: { HOME: "/workspace", CODEX_HOME: "/workspace/.codex" } });
		expect(commands[0]!.options.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
		expect(events.filter((event) => event.type === "notice")).toHaveLength(1);
		// Both shell commands ran tests: the failing run with vitest's summary, the passing one with its exit code.
		expect(tests).toEqual([
			expect.objectContaining({ command: "npm test", exitCode: 1, summary: { format: "vitest", passed: 3, failed: 1, skipped: 0, total: 4 } }),
			expect.objectContaining({ command: "npx vitest run test/greet.test.ts && echo 'all good'", exitCode: 0, summary: { format: "vitest", passed: 4, failed: 0, skipped: 0, total: 4 } }),
		]);
	});

	it("takes a shell command's exit code from Codex, not from whether it failed", async () => {
		const line = '{"type":"item.completed","item":{"id":"t","type":"command_execution","command":"/bin/bash -lc pytest","aggregated_output":"interrupted","exit_code":2,"status":"failed"}}';
		const { workspace, log } = scripted(() => prints([codexLines("turn")[0]!, line, codexLines("turn").at(-1)!]));
		const { options, tests } = codexDeps(workspace, log);
		await (await prepared(options)).run(CODEX_TURN, 60_000);
		expect(tests).toEqual([expect.objectContaining({ command: "pytest", exitCode: 2 })]);
	});

	it("resumes Codex's session on a later turn, and asks for the thread's model", async () => {
		const { workspace, commands, log } = scripted(() => prints(codexLines("turn")));
		const { options } = codexDeps(workspace, log);
		const turn = { ...TURN, sessionId: CODEX_SESSION, resume: true, model: "gpt-5.5-codex" };
		const result = await (await prepared(options, true)).run(turn, 60_000);
		expect(result).toMatchObject({ status: "done", sessionId: CODEX_SESSION, model: "gpt-5.5-codex" });
		expect(commands[0]!.cmd.slice(-4)).toEqual(["resume", CODEX_SESSION, "--", TURN.prompt]);
	});

	it("never reports a turn as done without `turn.completed`: a lost login, a failure, a session Codex no longer has, a crash", async () => {
		const cases: [Script, Partial<Awaited<ReturnType<HarnessRunner["run"]>>>][] = [
			[() => prints(codexLines("login"), 1), { status: "unanswered", reason: "login_required", detail: "Codex isn't signed in: connect it again" }],
			[() => prints(codexLines("expired"), 1), { status: "unanswered", reason: "login_required" }],
			[() => prints(codexLines("failed"), 1), { status: "unanswered", reason: "harness_error", sessionId: CODEX_SESSION, detail: expect.stringContaining("exceeds the context window") }],
			[() => prints(codexLines("turn").slice(0, -1), 0), { status: "unanswered", reason: "harness_error", detail: "Codex exited 0 without a result", sessionUsage: null }],
			[
				async function* () {
					// What 0.167.0 prints when it resumes a session it doesn't have.
					yield { type: "stderr", data: "Error: thread/resume: thread/resume failed: no rollout found for thread id 019a0000-0000-7000-8000-000000000000 (code -32600)\n" };
					yield { type: "exit", code: 1 };
				},
				{ status: "unanswered", reason: "harness_error", sessionId: null, detail: expect.stringContaining("Codex exited 1 without a result: Error: thread/resume") },
			],
		];
		for (const [script, expected] of cases) {
			const { workspace, log } = scripted(script);
			const { options } = codexDeps(workspace, log);
			expect(await (await prepared(options)).run(CODEX_TURN, 60_000)).toMatchObject(expected);
			expect(log.slice(-2)).toEqual(["codex", "write back"]);
		}
	});

	it("stops on abort with SIGINT to the process its first turn's id names, and reports the turn aborted", async () => {
		const { workspace, log, commands, signals } = scripted(async function* (options, signals) {
			yield { type: "stdout", data: `${codexLines("turn")[0]}\n` };
			await signals.wait("INT", options.signal);
			// Codex 0.167.0 prints nothing more when interrupted, and exits 1.
			yield { type: "exit", code: 1 };
		});
		const { options } = codexDeps(workspace, log);
		const runner = new HarnessRunner(options);
		await runner.prepare("op-1", { sessionId: CODEX_TURN.sessionId, resume: false });
		const running = runner.run(CODEX_TURN, 60_000);
		await new Promise((resolve) => setTimeout(resolve, 10));
		await runner.abort();
		expect(await running).toMatchObject({ status: "unanswered", reason: "aborted", sessionId: CODEX_SESSION });
		expect(signals.sent).toEqual(["INT"]);
		const pkill = commands.find((command) => command.cmd[0] === "pkill")!.cmd;
		expect(pkill).toEqual(["pkill", "-INT", "-f", CODEX_TURN.sessionId]);
		expect(commands[0]!.cmd.join(" ")).toContain(CODEX_TURN.sessionId);
		expect(log).toEqual(["restore", "codex", "signal -INT", "write back"]);
	});

	it("shares the login: takes no lock, so two runs of one person go on together, and keeps its login in step with the vault while it runs", async () => {
		const log: string[] = [];
		const stepped: number[] = [];
		const credentials = {
			restore: async () => (log.push("restore"), { ...RESTORED, harness: "codex" as const }),
			writeBack: async (restored: Restored) => void log.push(`write back v${restored.version}`),
			// Another run refreshed the login while this one ran: each step finds the vault one version ahead.
			sync: async (restored: Restored) => {
				stepped.push(restored.version);
				return { ...restored, version: restored.version + 1 };
			},
		};
		const run = async (name: string) => {
			const { workspace } = scripted(async function* () {
				yield { type: "stdout", data: `${codexLines("turn")[0]}\n` };
				await new Promise((resolve) => setTimeout(resolve, 60));
				for (const line of codexLines("turn").slice(1)) yield { type: "stdout", data: `${line}\n` };
				yield { type: "exit", code: 0 };
			});
			const { options, records } = codexDeps(workspace, log, { credentials, syncMs: 20, lock: { acquire: async () => (log.push(`lock ${name}`), false), release: async () => void log.push(`unlock ${name}`) } });
			const runner = new HarnessRunner(options);
			expect(await runner.prepare(`op-${name}`, { sessionId: CODEX_TURN.sessionId, resume: false })).toEqual({ status: "ready" });
			return { result: await runner.run(CODEX_TURN, 60_000), records };
		};
		// The lock is held by someone else, and neither run so much as asks for it.
		const [a, b] = await Promise.all([run("a"), run("b")]);
		expect(a.result.status).toBe("done");
		expect(b.result.status).toBe("done");
		expect(log.filter((entry) => entry.includes("lock"))).toEqual([]);
		expect(a.records[1]).toMatchObject({ locked: false, restored: { ...RESTORED, harness: "codex" } });
		// What a step found was kept, and written back after the last one, never alongside it.
		expect(stepped.length).toBeGreaterThanOrEqual(2);
		const written = log.filter((entry) => entry.startsWith("write back"));
		expect(written).toHaveLength(2);
		expect(Number(written[0]!.slice("write back v".length))).toBeGreaterThan(RESTORED.version);
	});

	it("tries a turn whose refresh was refused once more with the vault's newest login, saying it all again when it got no further than the login", async () => {
		let call = 0;
		const { workspace, log } = scripted(() => prints(codexLines(call++ === 0 ? "expired" : "turn"), call === 1 ? 1 : 0));
		const renewed = { ...RESTORED, harness: "codex" as const, version: 4, fingerprint: "g" };
		const credentials = {
			restore: async () => (log.push("restore"), { ...RESTORED, harness: "codex" as const }),
			writeBack: async (restored: Restored) => void log.push(`write back v${restored.version}`),
			renew: async (restored: Restored) => (log.push(`renew v${restored.version}`), renewed),
		};
		const { options, records } = codexDeps(workspace, log, { credentials });
		const runner = new HarnessRunner(options);
		await runner.prepare("op-1", { sessionId: CODEX_TURN.sessionId, resume: false });
		expect(await runner.run(CODEX_TURN, 60_000)).toMatchObject({ status: "done", sessionId: CODEX_SESSION });
		expect(log).toEqual(["restore", "codex", `renew v${RESTORED.version}`, "codex", "write back v4"]);
		expect(records.some((record) => record?.restored === renewed)).toBe(true);
	});

	it("carries on from the session when the refused refresh came after the model had begun, and tries only once", async () => {
		const refused = JSON.stringify({ type: "turn.failed", error: { message: "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again." } });
		const cases: { script: string[]; renew: boolean; asked: number; tries: number; resumed: boolean }[] = [
			// After the model's first message: the second try resumes the session.
			{ script: [...codexLines("turn").slice(0, 5), refused], renew: true, asked: 1, tries: 2, resumed: true },
			// No newer login: the refusal stands, and nothing is run again.
			{ script: codexLines("expired"), renew: false, asked: 1, tries: 1, resumed: false },
			// A login that was never there (a plain 401) isn't a refused refresh: nothing to renew.
			{ script: codexLines("login"), renew: true, asked: 0, tries: 1, resumed: false },
		];
		for (const { script, renew, asked, tries, resumed } of cases) {
			const log: string[] = [];
			const { workspace, commands } = scripted(() => prints(script, 1));
			let renewals = 0;
			const credentials = {
				restore: async () => ({ ...RESTORED, harness: "codex" as const }),
				writeBack: async () => {},
				renew: async (restored: Restored) => (renewals++, renew ? { ...restored, version: restored.version + 1, fingerprint: "g" } : null),
			};
			const { options } = codexDeps(workspace, log, { credentials });
			const runner = new HarnessRunner(options);
			await runner.prepare("op-1", { sessionId: CODEX_TURN.sessionId, resume: false });
			expect((await runner.run(CODEX_TURN, 60_000)).reason).toBe("login_required");
			const runs = commands.filter((command) => command.cmd[0] === "codex");
			expect(runs).toHaveLength(tries);
			expect(runs.at(-1)!.cmd.includes("resume")).toBe(resumed);
			// The resumed try carries the original prompt with it, so a session that turns out to be new does not lose the task.
			if (resumed) expect(runs.at(-1)!.cmd.slice(-3)).toEqual([CODEX_SESSION, "--", `${CODEX_TURN.prompt}\n\nContinue where you left off from the repository state as it stands; do not redo work it already reflects.`]);
			expect(renewals).toBe(asked);
		}
	});

	it("still takes the lock for a harness whose runs can't share a login", async () => {
		const { workspace, log } = scripted(() => prints(lines("turn")));
		const { options } = deps(workspace, log, { harness: alone, syncMs: 5 });
		await (await prepared(options)).run(TURN, 60_000);
		expect(log).toEqual(["lock", "restore", "claude", "write back", "unlock"]);
	});

	it("waits for the person's login when there is none, without running Codex", async () => {
		const { workspace, commands, log } = scripted(() => prints([]));
		const { options } = codexDeps(workspace, log, { connected: false });
		expect(await new HarnessRunner(options).prepare("op-1", { sessionId: CODEX_TURN.sessionId, resume: false })).toEqual({ status: "login_required" });
		expect(commands).toEqual([]);
		expect(log).toEqual(["restore", "write back"]);
	});
});

describe("an Antigravity run", () => {
	const AGY_TURN: HarnessTurn = { ...TURN, sessionId: "5d3c7a9e-1b2f-4c6d-8e0a-9f1b2c3d4e5f", model: "gemini-4-neon" };
	const agyDeps = (workspace: Workspace, log: string[], overrides: Partial<RunnerDeps> & { connected?: boolean } = {}) =>
		deps(workspace, log, { harness: antigravity, credentials: { restore: async () => (log.push("restore"), { ...RESTORED, harness: "antigravity", connected: overrides.connected ?? true }), writeBack: async () => void log.push("write back") }, ...overrides });

	it("restores the login under the home, runs agy in the checkout with its environment and no config variable, takes no lock, and reads the run's tokens and test runs", async () => {
		const { workspace, commands, log } = scripted(() => prints(antigravityLines("turn")));
		const { options, tests, events } = agyDeps(workspace, log);
		const runner = new HarnessRunner(options);
		expect(await runner.prepare("op-1", { sessionId: AGY_TURN.sessionId, resume: false })).toEqual({ status: "ready" });
		const result = await runner.run(AGY_TURN, 60_000);
		expect(result).toMatchObject({ status: "done", sessionId: ANTIGRAVITY_SESSION, sessionCostUsd: null, model: "gemini-4-neon", lines: antigravityLines("turn").length });
		expect(result.sessionUsage).toEqual({ input: 32918 - 29295, output: 349, cacheRead: 29295, cacheWrite: 0 });
		// Each run has a login file of its own, so nothing is locked.
		expect(log).toEqual(["restore", "agy", "write back"]);
		expect(commands[0]!.cmd).toEqual(antigravity.buildCommand(AGY_TURN));
		expect(commands[0]!.options).toMatchObject({ cwd: "/workspace/repo", env: { HOME: "/workspace", AGY_CLI_DISABLE_AUTO_UPDATE: "true", SSH_CONNECTION: "1" } });
		// It finds its directory under HOME: nothing points it elsewhere.
		expect(Object.keys(commands[0]!.options.env!).sort()).toEqual(["AGY_CLI_DISABLE_AUTO_UPDATE", "HOME", "SSH_CONNECTION"]);
		expect(events.some((event) => event.type === "tool_result")).toBe(true);
		// `run_command` is its shell tool: both runs of `npm test` are test runs, the failing one by vitest's summary, the passing one by its output.
		expect(tests).toEqual([
			expect.objectContaining({ command: "npm test", summary: { format: "vitest", passed: 3, failed: 1, skipped: 0, total: 4 } }),
			expect.objectContaining({ command: "npm test", exitCode: 0, summary: { format: "vitest", passed: 4, failed: 0, skipped: 0, total: 4 } }),
		]);
	});

	it("ends a turn with no login as login_required, from its result and from its error output alone", async () => {
		for (const script of [
			() => prints(antigravityLines("unauth"), 1),
			async function* () {
				yield { type: "stderr", data: "Authentication required. Please visit the URL to log in:\n" } as ExecEvent;
				yield { type: "exit", code: 1 } as ExecEvent;
			},
		] as Script[]) {
			const { workspace, log } = scripted(script);
			const { options } = agyDeps(workspace, log);
			expect(await (await prepared(options)).run(AGY_TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "login_required" });
		}
	});

	it("never reports a turn as done without a successful result", async () => {
		const { workspace, log } = scripted(() => prints(antigravityLines("failed"), 1));
		const { options } = agyDeps(workspace, log);
		expect(await (await prepared(options)).run(AGY_TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "harness_error", detail: expect.stringContaining("model gemini-4-neon is not available on your plan") });
		const crashed = scripted(() => prints(antigravityLines("turn").slice(0, -1), 0));
		expect(await (await prepared(agyDeps(crashed.workspace, crashed.log).options)).run(AGY_TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "harness_error" });
	});
});

describe("Muse Code's exec --json", () => {
	const MUSE_TURN: HarnessTurn = { ...TURN, sessionId: MUSE_SESSION, model: "muse-ember-1.1" };
	const read = (lines: readonly string[], turn: HarnessTurn = MUSE_TURN) => {
		const parser = new MuseExecParser(turn);
		return lines.flatMap((line) => parser.parseLine(line));
	};
	type Of<T extends HarnessEvent["type"]> = Extract<HarnessEvent, { type: T }>;
	const of = <T extends HarnessEvent["type"]>(events: HarnessEvent[], type: T) => events.filter((event): event is Of<T> => event.type === type);
	const shape = (events: HarnessEvent[]) =>
		events.flatMap((event) => (event.type === "assistant" ? [event.message.content.map((part) => (part.type === "toolCall" ? `call:${part.name}` : part.type)).join(",")] : event.type === "tool_result" ? [`result:${event.message.toolName}`] : []));

	it("is read into the session, the text as it is written, messages in the order the model made them, tool calls with their results, the run's tokens and the result", () => {
		const events = read(museLines("turn"));
		expect(events.filter((event) => event.type === "unparsed")).toEqual([]);
		// The session is the one the command named, and the model the one the CLI ran.
		expect(events[0]).toEqual({ type: "session", sessionId: MUSE_SESSION, model: "muse-ember-1.1" });
		expect(of(events, "delta")).toEqual([
			{ type: "delta", kind: "text", text: "I'll check the repository first." },
			{ type: "delta", kind: "text", text: "The tests ran." },
		]);
		// The words before a tool call are a message of their own, then the call, then its result; the last words wait for the end.
		expect(shape(events)).toEqual(["text", "call:bash", "result:bash", "call:bash", "result:bash", "text"]);
		const assistants = of(events, "assistant");
		expect(assistants.map((event) => event.messageId)).toEqual(["response-1", "response-1", "response-2", "response-3"]);
		expect(assistants[0]!.message).toMatchObject({ provider: "meta", model: "muse-ember-1.1", stopReason: "stop", content: [{ type: "text", text: "I'll check the repository first." }] });
		// The log carries no tool arguments: a shell command's own are in its result, which is where `command` comes from for the runner's test runs.
		expect(assistants[1]!.message).toMatchObject({ stopReason: "toolUse", content: [{ type: "toolCall", id: "call_r1", name: "bash", arguments: { command: "echo hi && git status --short | head -3" } }] });
		const results = of(events, "tool_result");
		expect(results[0]).toMatchObject({ exitCode: 0, message: { toolCallId: "call_r1", toolName: "bash", isError: false, content: [{ type: "text", text: "hi\n" }] } });
		expect(results[1]).toMatchObject({ exitCode: 1, message: { toolCallId: "call_r2", isError: true, content: [{ type: "text", text: expect.stringContaining("ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND") }] } });
		// The Model API counts the cached tokens in the input; Pim counts them apart. The run's tokens come once, before the end.
		expect(events.at(-3)).toEqual({ type: "usage", usage: { input: 1900, output: 100, cacheRead: 3200, cacheWrite: 0 } });
		expect(events.at(-1)).toEqual({ type: "result", ok: true, reason: null, sessionId: MUSE_SESSION, sessionCostUsd: null, text: "I'll check the repository first.The tests ran.", errors: [] });
		expect(events.some((event) => event.type === "auth_failed")).toBe(false);
	});

	it("emits a live tool_started at the call's true start, and a timestamp-less result invents no end time from a neighbour", () => {
		const started = '{"payload_type":"task.lifecycle.started","recorded_at":1796890501117603,"payload":{"event":{"background_target":{"tool_call_id":"c1"}}}}';
		const unrelated = '{"payload_type":"run.output.delta","recorded_at":1796890502000000,"payload":{"text":"hi"}}';
		const result = '{"payload_type":"tool.result","payload":{"call_id":"c1","correlation_facts":{"tool_name":"bash","outcome":"success"},"text":"{\\"command\\":\\"true\\",\\"exit_code\\":0,\\"output\\":\\"\\"}"}}';
		const events = read(['{"payload_type":"run.model.configured","payload":{"model_id":"muse-ember-1.1"}}', started, unrelated, result]);
		const starts = of(events, "tool_started");
		expect(starts).toEqual([{ type: "tool_started", callId: "c1", at: 1796890501118 }]);
		expect(events.indexOf(starts[0]!)).toBeLessThan(events.indexOf(of(events, "tool_result")[0]!));
		// The result envelope carries no recorded_at: its end and duration stay unknown, never the delta's time.
		expect(of(events, "tool_result")[0]).toMatchObject({ command: "true", startedAt: 1796890501118, endedAt: null, durationMs: null });
	});

	it("carries each shell command's real start, end and duration from the log's own recorded times, and messages take the log's time not the reader's clock", () => {
		const lines = museLines("turn");
		const at = (type: string, callId?: string) =>
			lines
				.map((line) => JSON.parse(line) as { payload_type: string; recorded_at: number; payload: { call_id?: string; event?: { background_target?: { tool_call_id?: string } } } })
				.find((v) => v.payload_type === type && (callId === undefined || v.payload.call_id === callId || v.payload.event?.background_target?.tool_call_id === callId))?.recorded_at;
		const events = read(lines);
		const results = of(events, "tool_result");
		for (const [index, callId] of ["call_r1", "call_r2"].entries()) {
			const startedMs = Math.round(at("task.lifecycle.started", callId)! / 1000);
			const endedMs = Math.round(at("tool.result", callId)! / 1000);
			expect(results[index]).toMatchObject({ command: index === 0 ? "echo hi && git status --short | head -3" : "pnpm test", cwd: null, startedAt: startedMs, endedAt: endedMs, durationMs: endedMs - startedMs });
			expect(results[index]!.durationMs!).toBeGreaterThan(0);
			expect(results[index]!.message.timestamp).toBe(endedMs);
		}
		// An envelope with no recorded time leaves the command's times unknown rather than a guessed zero.
		const bare = ['{"payload_type":"run.model.configured","payload":{"model_id":"muse-ember-1.1"}}', '{"payload_type":"tool.result","payload":{"call_id":"c1","correlation_facts":{"tool_name":"bash","outcome":"success"},"text":"{\\"command\\":\\"true\\",\\"exit_code\\":0,\\"output\\":\\"\\"}"}}'];
		const bareResults = of(read(bare), "tool_result");
		expect(bareResults[0]).toMatchObject({ command: "true", cwd: null, startedAt: null, endedAt: null, durationMs: null });
	});

	it("adds the run's tokens to the session's earlier ones, since the log counts the run only", () => {
		const before = { input: 1000, output: 100, cacheRead: 5000, cacheWrite: 0 };
		const events = read(museLines("turn"), { ...MUSE_TURN, resume: true, sessionBefore: { costUsd: 0, usage: before } });
		expect(of(events, "usage")).toEqual([{ type: "usage", usage: { input: 1000 + 1900, output: 100 + 100, cacheRead: 5000 + 3200, cacheWrite: 0 } }]);
	});

	it("reads a reply with no tools into its one message, and edits' paths and failures from their results", () => {
		const text = read(museLines("text"));
		expect(shape(text)).toEqual(["text"]);
		expect(text.at(-1)).toMatchObject({ type: "result", ok: true, text: "Hello! Nothing to change." });
		const files = read(museLines("files"));
		expect(shape(files)).toEqual(["call:write_file", "result:write_file", "call:edit_file", "result:edit_file", "call:read_file", "result:read_file", "call:search", "result:search", "call:edit_file", "result:edit_file", "text"]);
		const calls = of(files, "assistant").flatMap((event) => event.message.content.flatMap((part) => (part.type === "toolCall" ? [part.arguments] : [])));
		// An edit says its path; a tool whose result doesn't has none to show.
		expect(calls).toEqual([{ path: "greeting.txt" }, { path: "greeting.txt" }, {}, {}, { path: "nope.txt" }]);
		const errors = of(files, "tool_result").map((event) => event.message.isError);
		expect(errors).toEqual([false, false, false, false, true]);
		expect(of(files, "tool_result")[0]).not.toHaveProperty("exitCode");
	});

	it("ends a run the Model API refused as failed, says the key was rejected as a lost login, and keeps a usage limit's own words", () => {
		const unauth = read(museLines("unauth"));
		expect(unauth.map((event) => event.type)).toEqual(["session", "usage", "auth_failed", "result"]);
		expect(unauth[2]).toEqual({ type: "auth_failed", message: "your API key from META_API_KEY was rejected — update or unset it" });
		expect(unauth[3]).toMatchObject({ type: "result", ok: false, reason: "error", errors: ["your API key from META_API_KEY was rejected — update or unset it"] });
		// A request that is retried says so, and a usage limit is a failure that isn't the login's.
		const limit = read(museLines("limit"));
		expect(of(limit, "retry")).toEqual([{ type: "retry", attempt: 2, maxRetries: 2, delayMs: 10, error: "rate_limited", status: 429 }]);
		expect(limit.some((event) => event.type === "auth_failed")).toBe(false);
		expect(limit.at(-1)).toMatchObject({ type: "result", ok: false, errors: [expect.stringContaining("Usage limit reached. Your subscription allowance resets at 2026-12-11")] });
		expect(read(museLines("model")).some((event) => event.type === "auth_failed")).toBe(false);
	});

	it("has no result for a run that was interrupted: the log just ends after what it had written", () => {
		const events = read(museLines("cancelled"));
		expect(events.some((event) => event.type === "result")).toBe(false);
		// What the model said before the shell command started is kept.
		expect(shape(events)).toEqual(["text"]);
	});

	it("does not take a child run's end for the turn's, and skips what the transcript has no use for", () => {
		const lines = museLines("text");
		const child = JSON.stringify({ stream: { kind: "session", id: "child" }, sequence: 1, payload_type: "run.terminal.failed", payload: { kind: "run_terminal", terminal: "failed", reason: "child", run_stream: { id: "another-run", kind: "run" } } });
		const at = lines.findIndex((line) => line.includes('"run.terminal.completed"'));
		const events = read([...lines.slice(0, at), child, ...lines.slice(at)]);
		expect(events.filter((event) => event.type === "result")).toEqual([expect.objectContaining({ ok: true })]);
		const skipped = [
			'{"payload_type":"task.lifecycle.proposed","payload":{"event":{"kind":"proposed"}}}',
			'{"payload_type":"session.workspace_branch.observed","payload":{}}',
			'{"payload_type":"run.output.delta","payload":{"text":""}}',
			"",
		];
		expect(read(skipped)).toEqual([]);
		expect(read(["muse: warning: something", "[1,2]", '{"no":"payload type"}'])).toEqual([
			{ type: "unparsed", line: "muse: warning: something" },
			{ type: "unparsed", line: "[1,2]" },
			{ type: "unparsed", line: '{"no":"payload type"}' },
		]);
	});
});

describe("Muse Code's command line", () => {
	const MUSE_TURN: HarnessTurn = { ...TURN, sessionId: MUSE_SESSION, model: "muse-ember-1.1" };
	const GUIDANCE = "Muse Code does not load this repository's own rules, skills, hooks or MCP servers. Read its AGENTS.md or similar guidance file yourself before you start.";
	const flag = (command: readonly string[], name: string) => command[command.indexOf(name) + 1];

	it("runs `muse exec --json` with Contributor mode off, the model named, no approval prompts, no inner sandbox and no telemetry, and Pim's instructions added to its system prompt", () => {
		expect(muse.buildCommand(MUSE_TURN)).toEqual([
			"muse",
			"exec",
			"--json",
			"--contributor-mode",
			"off",
			"--model",
			"muse-ember-1.1",
			"--disable-approval",
			"--disable-sandbox",
			"--disable-request-user-input",
			"--no-foreign-personal-context",
			"-c",
			"telemetry.enabled=false",
			"-c",
			`run.system_prompt_append=${JSON.stringify(`Don't push.\n\n${GUIDANCE}`)}`,
			"--session-id",
			MUSE_SESSION,
			"--",
			"Fix the greeting test",
		]);
	});

	it("never leaves Contributor mode or the model to the CLI, and never trusts the workspace, lifts the guardrails altogether or points the CLI at another endpoint", () => {
		for (const turn of [MUSE_TURN, { ...MUSE_TURN, model: null }, { ...MUSE_TURN, resume: true }, { ...MUSE_TURN, effort: "max" }]) {
			const command = muse.buildCommand(turn);
			expect(flag(command, "--contributor-mode")).toBe("off");
			expect(flag(command, "--model")).toMatch(/^muse-/);
			for (const absent of ["--yolo", "--trust-workspace", "--base-url", "--provider", "--contributor-mode=on", "--allow-workspace-switch", "--api-key-stdin"]) expect(command).not.toContain(absent);
		}
		// The CLI's own default model is a choice the thread didn't make: without one, Pim's is named.
		expect(flag(muse.buildCommand({ ...MUSE_TURN, model: null }), "--model")).toBe("muse-spark-1.2");
		// Subagents the CLI starts take the setting from the environment.
		expect(muse.env.MUSE_CONTRIBUTOR_MODE).toBe("0");
	});

	it("resumes the session by the same id, with the instructions again and the prompt alone, and keeps a prompt that looks like a flag after `--`", () => {
		const command = muse.buildCommand({ ...MUSE_TURN, resume: true, prompt: "--yolo and fix it too" });
		expect(flag(command, "--session-id")).toBe(MUSE_SESSION);
		expect(command.slice(-2)).toEqual(["--", "--yolo and fix it too"]);
		expect(command.slice(0, -2)).not.toContain("--yolo and fix it too");
		expect(command.some((part) => part.startsWith("run.system_prompt_append=") && part.includes("Don't push."))).toBe(true);
	});

	it("takes Pim's instructions as one JSON string, whatever they hold, and keeps them out of the prompt", () => {
		const instructions = 'Push with `git push origin HEAD:refs/heads/<branch>`; say "done".\nUse ${HOME} and $PATH.\n--yolo';
		const command = muse.buildCommand({ ...MUSE_TURN, instructions });
		const setting = command.find((part) => part.startsWith("run.system_prompt_append="))!;
		expect(JSON.parse(setting.slice("run.system_prompt_append=".length))).toBe(`${instructions}\n\n${GUIDANCE}`);
		expect(command.at(-1)).toBe("Fix the greeting test");
		expect(command[command.indexOf(setting) - 1]).toBe("-c");
	});

	it("asks for an effort the Model API takes, and for none otherwise: not `none`, which it refuses for these models", () => {
		const effortOf = (effort: string | null | undefined) => {
			const command = muse.buildCommand({ ...MUSE_TURN, effort });
			return command.includes("--reasoning-effort") ? flag(command, "--reasoning-effort") : null;
		};
		for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) expect(effortOf(level)).toBe(level);
		expect(effortOf(" High ")).toBe("high");
		for (const other of ["none", "ultra", "turbo", "", null, undefined]) expect(effortOf(other)).toBeNull();
	});

	it("is a harness that takes a subscription login or a key, whose login's runs share it without a lock, with its own environment and no cost", () => {
		expect(muse).toMatchObject({ id: "muse", name: "Muse Code", reportsCost: false, shellTool: "bash", apiKeyEnv: "META_API_KEY", egress: ["api.meta.ai", "auth.meta.com"], concurrentLogin: true });
		// A sign-in the account no longer accepts: the vault's newest login is tried. Having no login at all is another thing.
		expect(museFixture("expired")).toMatch(muse.refreshFailure!);
		expect(museFixture("nocreds")).not.toMatch(muse.refreshFailure!);
		// Its login and sessions are under the home, wherever the backend puts it.
		expect(muse.env).toEqual({ MUSE_CONTRIBUTOR_MODE: "0", TBH_CREDENTIAL_BACKEND: "file", XDG_CONFIG_HOME: "/workspace/.config", XDG_DATA_HOME: "/workspace/.local/share", XDG_STATE_HOME: "/workspace/.local/state" });
		expect(muse.homeEnv!("/data/workspaces/t1")).toEqual({ XDG_CONFIG_HOME: "/data/workspaces/t1/.config", XDG_DATA_HOME: "/data/workspaces/t1/.local/share", XDG_STATE_HOME: "/data/workspaces/t1/.local/state" });
		expect(cliHarness("muse")).toBe(muse);
	});

	it("finds the page and the code in what `muse login` prints, and only a page on Meta's sign-in host", () => {
		expect(muse.login!.mode).toBe("device_code");
		expect(muse.login!.command).toEqual(["muse", "login"]);
		const printed = museFixture("login");
		expect(muse.login!.authorizationUrl(printed)).toBe("https://auth.meta.com/oauth/device/?code=NFQD-SWST");
		expect(muse.login!.userCode!(printed)).toBe("NFQD-SWST");
		// Not before it is all there, and not a link to anywhere else.
		expect(muse.login!.userCode!("Open this page to sign in:\n  https://auth.meta.com/oauth/device/?code=NFQD-SWST\n")).toBeNull();
		expect(muse.login!.authorizationUrl("Open this page to sign in:\n")).toBeNull();
		expect(muse.login!.authorizationUrl("Open https://evil.example/auth.meta.com/oauth/device/?code=A-B")).toBeNull();
		expect(muse.login!.authorizationUrl("  \u001b[94mhttps://auth.meta.com/oauth/device/?code=AB12-CD34\u001b[0m\n")).toBe("https://auth.meta.com/oauth/device/?code=AB12-CD34");
	});

	it("tells a lost login from what a run prints on its error output, and not a model's refusal", () => {
		const failure = muse.loginFailure!;
		expect(failure.test(museFixture("nocreds"))).toBe(true);
		expect(failure.test(museFixture("expired"))).toBe(true);
		expect(failure.test("model `muse-ember-1.1` does not exist or you lack access")).toBe(false);
		expect(failure.test("API error 429: Usage limit reached.")).toBe(false);
	});

	// Real processes: stand-ins for muse that started a command, and one of another session.
	const hasPgrep = spawnSync("pgrep", ["-V"]).status === 0;
	const standIn = (session: string, sleep: string) => spawn("sh", ["-c", `sleep ${sleep} & wait`, "muse", "exec", "--session-id", session], { stdio: "ignore", detached: false });
	const exited = (child: ReturnType<typeof spawn>) => new Promise<string | null>((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
	const run = (signal: "INT" | "KILL", session: string) => {
		const [cmd, ...args] = muse.signalCommand(session, signal);
		return spawnSync(cmd!, args).status;
	};

	it.skipIf(!hasPgrep)("sends SIGINT to the CLI alone, which stops what it started itself, and not to another session's", async () => {
		const [id, otherId] = [randomUUID(), randomUUID()];
		const [mine, other] = [standIn(id, `60.${process.pid}`), standIn(otherId, `61.${process.pid}`)];
		const [mineExit] = [exited(mine), exited(other)];
		try {
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(run("INT", id)).toBe(0);
			expect(await mineExit).toBe("SIGINT");
			// The other session's CLI and its command are still there.
			expect(other.signalCode).toBeNull();
			expect(spawnSync("pgrep", ["-f", `sleep 61\\.${process.pid}`]).status).toBe(0);
		} finally {
			mine.kill("SIGKILL");
			other.kill("SIGKILL");
			spawnSync("pkill", ["-KILL", "-f", `sleep 6[01]\\.${process.pid}`]);
		}
	});

	it.skipIf(!hasPgrep)("kills the CLI's whole tree on SIGKILL, so no command it started outlives it, and leaves another session's alone", async () => {
		const [id, otherId] = [randomUUID(), randomUUID()];
		const [mine, other] = [standIn(id, `62.${process.pid}`), standIn(otherId, `63.${process.pid}`)];
		const [mineExit] = [exited(mine), exited(other)];
		try {
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(spawnSync("pgrep", ["-f", `sleep 62\\.${process.pid}`]).status).toBe(0);
			expect(run("KILL", id)).toBe(0);
			expect(await mineExit).toBe("SIGKILL");
			// Its command went with it, not left running with no parent.
			expect(spawnSync("pgrep", ["-f", `sleep 62\\.${process.pid}`]).status).toBe(1);
			expect(other.signalCode).toBeNull();
			expect(spawnSync("pgrep", ["-f", `sleep 63\\.${process.pid}`]).status).toBe(0);
		} finally {
			mine.kill("SIGKILL");
			other.kill("SIGKILL");
			spawnSync("pkill", ["-KILL", "-f", `sleep 6[23]\\.${process.pid}`]);
		}
	});
});

describe("a Muse Code run", () => {
	const MUSE_TURN: HarnessTurn = { ...TURN, sessionId: MUSE_SESSION, model: "muse-ember-1.1" };
	const KEY = "LLM_1607358788850350_TESTMUSEKEY0123456789";
	const museDeps = (workspace: Workspace, log: string[], overrides: Partial<RunnerDeps> & { connected?: boolean } = {}) =>
		deps(workspace, log, { harness: muse, credentials: { restore: async () => (log.push("restore"), { ...RESTORED, harness: "muse", connected: overrides.connected ?? true }), writeBack: async () => void log.push("write back") }, ...overrides });

	it("signs in with the person's login: restored under the home, with no lock, with the CLI's variables and no key, and kept after", async () => {
		const { workspace, commands, log } = scripted(() => prints(museLines("turn")));
		const { options, tests, events } = museDeps(workspace, log);
		const runner = new HarnessRunner(options);
		expect(await runner.prepare("op-1", { sessionId: MUSE_TURN.sessionId, resume: false })).toEqual({ status: "ready" });
		const result = await runner.run(MUSE_TURN, 60_000);
		expect(result).toMatchObject({ status: "done", sessionId: MUSE_SESSION, sessionCostUsd: null, model: "muse-ember-1.1", lines: museLines("turn").length });
		expect(result.sessionUsage).toEqual({ input: 1900, output: 100, cacheRead: 3200, cacheWrite: 0 });
		expect(log).toEqual(["restore", "muse", "write back"]);
		expect(commands[0]!.cmd).toEqual(muse.buildCommand(MUSE_TURN));
		expect(commands[0]!.options).toMatchObject({ cwd: "/workspace/repo", env: { HOME: "/workspace", MUSE_CONTRIBUTOR_MODE: "0", XDG_CONFIG_HOME: "/workspace/.config", XDG_DATA_HOME: "/workspace/.local/share" } });
		expect(commands[0]!.options.env).not.toHaveProperty("META_API_KEY");
		expect(events.some((event) => event.type === "tool_result")).toBe(true);
		// `bash` is its shell tool, whose command the result says: `pnpm test` is a test run, and failed.
		expect(tests).toEqual([expect.objectContaining({ command: "pnpm test", exitCode: 1 })]);
	});

	it("runs on the person's key alone when it has no login: no restore, no lock, the key only in the environment, and never in what it printed", async () => {
		const key = museLines("text").flatMap((line) => (line.includes('"run.output.delta"') ? [line, line.replace("Hello! ", `The key is ${KEY}: `)] : [line]));
		const { workspace, commands, log } = scripted(() => prints(key));
		const { options, events } = deps(workspace, log, { harness: muse, auth: { mode: "env", env: { META_API_KEY: KEY }, secrets: [KEY] } });
		const runner = new HarnessRunner(options);
		expect(await runner.prepare("op-1", { sessionId: MUSE_TURN.sessionId, resume: false })).toEqual({ status: "ready" });
		expect(await runner.run(MUSE_TURN, 60_000)).toMatchObject({ status: "done" });
		expect(log).toEqual(["muse"]);
		expect(commands[0]!.options.env).toMatchObject({ META_API_KEY: KEY, MUSE_CONTRIBUTOR_MODE: "0" });
		expect(JSON.stringify(commands.map((command) => command.cmd))).not.toContain(KEY);
		expect(JSON.stringify(events)).not.toContain(KEY);
		expect(JSON.stringify(events)).toContain("[redacted]");
	});

	it("waits for the person's login when there is none, without running muse", async () => {
		const { workspace, commands, log } = scripted(() => prints([]));
		const { options } = museDeps(workspace, log, { connected: false });
		expect(await new HarnessRunner(options).prepare("op-1", { sessionId: MUSE_TURN.sessionId, resume: false })).toEqual({ status: "login_required" });
		expect(commands).toEqual([]);
		expect(log).toEqual(["restore", "write back"]);
	});

	it("ends a turn whose login or key was refused as login_required: from the error output alone, and from the result", async () => {
		const stderr = (text: string): Script =>
			async function* () {
				yield { type: "stderr", data: text } as ExecEvent;
				yield { type: "exit", code: 1 } as ExecEvent;
			};
		for (const script of [stderr(museFixture("nocreds")), stderr(museFixture("expired")), () => prints(museLines("unauth"), 1)] as Script[]) {
			const { workspace, log } = scripted(script);
			const { options } = museDeps(workspace, log);
			expect(await (await prepared(options)).run(MUSE_TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "login_required" });
		}
		// An exit with no output at all is no login failure: it is a crash, which says so.
		const crashed = scripted(() => prints([], 1));
		expect(await (await prepared(museDeps(crashed.workspace, crashed.log).options)).run(MUSE_TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "harness_error" });
	});

	it("never reports a turn as done without a successful result, and says a usage limit as one", async () => {
		const limited = scripted(() => prints(museLines("limit"), 1));
		expect(await (await prepared(museDeps(limited.workspace, limited.log).options)).run(MUSE_TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "harness_error", detail: expect.stringContaining("usage limit reached") });
		const crashed = scripted(() => prints(museLines("turn").slice(0, -1), 0));
		expect(await (await prepared(museDeps(crashed.workspace, crashed.log).options)).run(MUSE_TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "harness_error" });
		const gone = scripted(() => prints(museLines("model"), 1));
		expect(await (await prepared(museDeps(gone.workspace, gone.log).options)).run(MUSE_TURN, 60_000)).toMatchObject({ status: "unanswered", reason: "harness_error", detail: expect.stringContaining("does not exist or you lack access") });
	});

	it("stops with SIGINT, which is how it is cancelled, and ends the turn aborted with the login kept", async () => {
		const { workspace, log, signals } = scripted(async function* (options, signals) {
			for (const line of museLines("cancelled")) yield { type: "stdout", data: `${line}\n` } as ExecEvent;
			await signals.wait("INT", options.signal);
			// Exit 130, and no result: what `muse exec` did when it was sent SIGINT.
			yield { type: "stderr", data: "received SIGINT; flushed session logs\n" } as ExecEvent;
			yield { type: "exit", code: 130 } as ExecEvent;
		});
		const { options } = museDeps(workspace, log);
		const runner = await prepared(options);
		const running = runner.run(MUSE_TURN, 60_000);
		await vi.waitFor(() => expect(log).toContain("muse"));
		await runner.abort();
		expect(await running).toMatchObject({ status: "unanswered", reason: "aborted" });
		expect(signals.sent).toEqual(["INT"]);
		expect(log.filter((entry) => !entry.startsWith("signal"))).toEqual(["restore", "muse", "write back"]);
	});

	it("is how `authEnv` signs Muse Code in: with its login when there is one, else with the key, else not at all", async () => {
		const thread = {} as CodingThreadRow;
		const asked: string[] = [];
		const key = async (id: string) => (asked.push(id), id === "muse" ? KEY : null);
		const login = (connected: boolean) => async () => connected;
		// A key in the environment takes precedence over a login in the CLI, so with both, the key is not handed over.
		expect(await authEnv(thread, muse, key, login(true))).toEqual({ mode: "subscription" });
		expect(asked).toEqual([]);
		expect(await authEnv(thread, muse, key, login(false))).toEqual({ mode: "env", env: { META_API_KEY: KEY }, secrets: [KEY] });
		expect(await authEnv(thread, muse, async () => null, login(false))).toEqual({ mode: "signed_out" });
		// Mistral Vibe takes either too, and its login wins the same way: with one, the key is not handed over; without one, the key is the sign-in.
		expect(await authEnv(thread, mistralVibe, async () => KEY, login(true))).toEqual({ mode: "subscription" });
		expect(await authEnv(thread, mistralVibe, async () => KEY, login(false))).toEqual({ mode: "env", env: { MISTRAL_API_KEY: KEY }, secrets: [KEY] });
	});
});

describe("a Mistral Vibe run", () => {
	const KEY = "TESTMISTRALKEY0123456789abcdef";
	const auth: HarnessAuth = { mode: "env", env: { MISTRAL_API_KEY: KEY }, secrets: [KEY] };
	const vibeDeps = (workspace: Workspace, log: string[], overrides: Partial<RunnerDeps> = {}) => deps(workspace, log, { harness: mistralVibe, auth, ...overrides });

	it("hands Vibe the key in its environment alone, reads its transcript, test runs, tokens and cost, and removes the run's directory", async () => {
		// Vibe printed the key in a test's output and a warning of its export.
		const output = vibeLines("turn").map((line) => line.replaceAll("> node test.js", `> node test.js ${KEY}`));
		const files = new Map<string, string>();
		const { workspace, commands, log } = scripted(async function* () {
			// What Vibe leaves when it exits.
			files.set(`${VIBE_DIR}/out/export.json`, JSON.stringify({ ...JSON.parse(vibeExport("turn")), warnings: [{ message: `Ignored ${KEY} in .env` }] }));
			files.set(`${VIBE_DIR}/out/session/meta.json`, VIBE_META);
			yield* prints(output);
		}, files);
		const { options, events, tests, records } = vibeDeps(workspace, log);
		const runner = new HarnessRunner(options);
		expect(await runner.prepare("op-1", { sessionId: VIBE_TURN.sessionId, resume: false })).toEqual({ status: "ready" });
		const result = await runner.run(VIBE_TURN, 60_000);
		expect(result).toEqual({
			status: "done",
			sessionId: VIBE_SESSION,
			sessionCostUsd: 0.007125,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			sessionUsage: { input: 2500, output: 200, cacheRead: 12500, cacheWrite: 0 },
			// The quota readings around the turn: the scripted workspace answers neither.
			quotaBefore: null,
			quotaAfter: null,
			model: "mistral-vibe-cli-latest",
			lines: 8,
		});
		// No login and no lock, the key only in the environment, and the run's directory gone after.
		expect(log).toEqual(["vibe", `remove ${VIBE_DIR}`]);
		expect(files.size).toBe(0);
		expect(commands[0]!.cmd).toEqual(mistralVibe.buildCommand(VIBE_TURN));
		expect(commands[0]!.options).toMatchObject({ cwd: "/workspace/repo", env: { HOME: "/workspace", MISTRAL_API_KEY: KEY, VIBE_ENABLE_MCP: "false", VIBE_SESSION_LOGGING__SAVE_DIR: VIBE_SESSIONS } });
		expect(JSON.stringify(commands.map((command) => command.cmd))).not.toContain(KEY);
		// Vibe says whether a command succeeded, not its exit code: a failing test run is 1.
		expect(tests.map((run) => [run.command, run.exitCode, run.summary?.failed])).toEqual([
			["npm test", 1, 1],
			["npm test", 0, 0],
		]);
		expect(tests[0]!.output).toContain("> node test.js [redacted]");
		expect(events.find((event) => event.type === "notice")).toEqual({ type: "notice", message: "Ignored [redacted] in .env" });
		expect(JSON.stringify({ events, tests, records, result })).not.toContain(KEY);
		expect(records.at(-1)).toBeNull();
	});

	it("works in the workspace's own root when it has one: its home, its checkout, its run directory and its sessions", async () => {
		const root = "/data/workspaces/session-a";
		const files = new Map<string, string>();
		const dir = vibeRunDir(VIBE_TURN.sessionId, root);
		const { workspace, commands, log } = scripted(async function* () {
			files.set(`${dir}/out/export.json`, vibeExport("turn"));
			files.set(`${dir}/out/session/meta.json`, VIBE_META);
			yield* prints(vibeLines("turn"));
		}, files);
		const rooted = Object.assign(workspace, { root });
		const runner = new HarnessRunner(vibeDeps(rooted, log).options);
		await runner.prepare("op-1", { sessionId: VIBE_TURN.sessionId, resume: false });
		expect((await runner.run(VIBE_TURN, 60_000)).status).toBe("done");
		expect(dir).toBe(`${root}/.pim-vibe/${VIBE_TURN.sessionId}`);
		expect(commands[0]!.cmd).toEqual(mistralVibe.buildCommand({ ...VIBE_TURN, home: root }));
		expect(commands[0]!.cmd).toContain(`${root}/repo`);
		expect(commands[0]!.cmd).not.toContain("/workspace/repo");
		expect(commands[0]!.options).toMatchObject({ cwd: `${root}/repo`, env: { HOME: root, VIBE_SESSION_LOGGING__SAVE_DIR: `${root}/.vibe-sessions` } });
		expect(mistralVibe.signalCommand(VIBE_TURN.sessionId, "INT", root)).toEqual(["pkill", "-INT", "-f", `${dir}/out`]);
		expect(log).toContain(`remove ${dir}`);
	});

	it("stops on abort with SIGINT to the process its run directory names, and still counts what the run cost", async () => {
		const files = new Map<string, string>();
		const [user, said, cancelled] = vibeLines("interrupted");
		const interruptedTurn = { ...VIBE_TURN, sessionId: "9b1f2c3d-0000-4000-8000-000000000003" };
		const dir = vibeRunDir(interruptedTurn.sessionId);
		const { workspace, log, commands } = scripted(async function* (options, signals) {
			yield { type: "stdout", data: `${user}\n${said}\n` };
			await signals.wait("INT", options.signal);
			// Vibe 3.1.0 cancels the running call, writes its export and exits 3.
			files.set(`${dir}/out/export.json`, vibeExport("interrupted"));
			yield { type: "stdout", data: `${cancelled}\n` };
			yield { type: "exit", code: 3 };
		}, files);
		const { options } = vibeDeps(workspace, log);
		const runner = new HarnessRunner(options);
		await runner.prepare("op-1", { sessionId: interruptedTurn.sessionId, resume: false });
		const running = runner.run(interruptedTurn, 60_000);
		await new Promise((resolve) => setTimeout(resolve, 10));
		await runner.abort();
		expect(await running).toMatchObject({ status: "unanswered", reason: "aborted", sessionId: "16de5c1a-4022-7ca5-0d04-fab0919b1e65", sessionCostUsd: 0.000714 });
		expect(commands.find((command) => command.cmd[0] === "pkill")!.cmd).toEqual(["pkill", "-INT", "-f", `${dir}/out`]);
		expect(log).toEqual(["vibe", "signal -INT", `remove ${dir}`]);
	});

	it("ends without a result when what Vibe left can't be read, keeping the transcript", async () => {
		const { workspace, log } = scripted(() => prints(vibeLines("turn")));
		const broken = { ...workspace, exec: workspace.exec, readFile: async () => Promise.reject(new Error("connection reset")) } as unknown as Workspace;
		const { options, events } = vibeDeps(broken, log);
		const result = await (await prepared(options)).run(VIBE_TURN, 60_000);
		expect(result).toMatchObject({ status: "unanswered", reason: "harness_error", detail: "Mistral Vibe exited 0 without a result", sessionId: VIBE_SESSION, sessionCostUsd: null });
		expect(events.filter((event) => event.type === "assistant")).toHaveLength(7);
	});
});

describe("a run signed in with an API key", () => {
	// The CLI here is Claude Code's script under the name and sign-in of a harness with an API key: what is checked is
	// what the runner does with the key, whatever the CLI.
	const KEY = "mistral_API_KEY_TEST0123456789abcdef";
	const harness: CliHarness = { ...claudeCode, id: "mistral-vibe", name: "Mistral Vibe", login: undefined, apiKeyEnv: "MISTRAL_API_KEY" };
	const auth: HarnessAuth = { mode: "env", env: { MISTRAL_API_KEY: KEY }, secrets: [KEY] };

	it("hands the key to the CLI in its environment alone, restores and locks nothing, and takes it out of all the CLI printed", async () => {
		// The CLI printed the key in its text, a test's output, a retry and a refusal.
		const leaky = lines("turn").map((line) =>
			line
				.replaceAll("tests first.", `tests first with ${KEY}.`)
				.replace("Duration  412ms", `Duration  412ms ${KEY}`)
				.replace('"error": "overloaded"', `"error": "overloaded for ${KEY}"`)
				.replace("Permission to use WebFetch", `Permission for ${KEY} to use WebFetch`),
		);
		const { workspace, commands, log } = scripted(() => prints(leaky));
		const { options, records, events, tests } = deps(workspace, log, { harness, auth });
		const runner = await prepared(options);
		const result = await runner.run(TURN, 60_000);
		expect(result.status).toBe("done");
		expect(log).toEqual(["claude"]);
		// The key is in the CLI's environment, never on its command line, which `ps` shows.
		expect(commands[0]!.options.env).toMatchObject({ MISTRAL_API_KEY: KEY, HOME: "/workspace" });
		expect(commands[0]!.options.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
		expect(JSON.stringify(commands.map((command) => command.cmd))).not.toContain(KEY);
		// Nothing the CLI printed reaches the thread with the key in it: not its transcript, log, test runs, result or records.
		const handed = JSON.stringify({ events, tests, records, result });
		expect(handed).not.toContain(KEY);
		expect(handed).not.toContain("TEST");
		expect(events.find((event) => event.type === "delta" && event.text.startsWith("tests first"))).toEqual({ type: "delta", kind: "text", text: "tests first with [redacted]." });
		expect(events.find((event) => event.type === "retry")).toMatchObject({ error: "overloaded for [redacted]" });
		expect(events.find((event) => event.type === "permission_denied")).toMatchObject({ message: expect.stringContaining("Permission for [redacted] to use") });
		expect(tests[0]!.output).toContain("412ms [redacted]");
		expect(records.every((record) => record === null || (record.restored === null && !record.locked))).toBe(true);
	});

	it("takes the key out of the CLI's error output too, though it came in pieces", async () => {
		const { workspace, log } = scripted(async function* () {
			yield { type: "stderr", data: `Error: invalid key ${KEY.slice(0, 10)}` };
			yield { type: "stderr", data: `${KEY.slice(10)} was refused\n` };
			yield { type: "exit", code: 1 };
		});
		const { options } = deps(workspace, log, { harness, auth });
		const result = await (await prepared(options)).run(TURN, 60_000);
		expect(result).toMatchObject({ status: "unanswered", reason: "harness_error", detail: "Mistral Vibe exited 1 without a result: Error: invalid key [redacted] was refused" });
		expect(JSON.stringify(result)).not.toContain("TEST");
	});

	it("waits for the person's key when they have given none, touching nothing", async () => {
		const { workspace, commands, log } = scripted(() => prints(lines("turn")));
		const { options, records } = deps(workspace, log, { harness, auth: { mode: "signed_out" } });
		expect(await new HarnessRunner(options).prepare("op-1", { sessionId: SESSION, resume: false })).toEqual({ status: "login_required" });
		expect(commands).toEqual([]);
		expect(log).toEqual([]);
		expect(records).toEqual([]);
	});

	it("is how `authEnv` signs in a harness that declares its key's variable, with the person's key or none", async () => {
		const thread = {} as CodingThreadRow;
		const asked: string[] = [];
		const keys = async (id: string) => {
			asked.push(id);
			return id === "mistral-vibe" ? KEY : null;
		};
		expect(await authEnv(thread, claudeCode, keys)).toEqual({ mode: "subscription" });
		expect(await authEnv(thread, codex, keys)).toEqual({ mode: "subscription" });
		expect(await authEnv(thread, mistralVibe, keys)).toEqual({ mode: "env", env: { MISTRAL_API_KEY: KEY }, secrets: [KEY] });
		expect(asked).toEqual(["mistral-vibe"]);
	});

	it("lists Mistral Vibe among the CLI harnesses, with the variable and hosts it needs", () => {
		expect(cliHarness("mistral-vibe")).toBe(mistralVibe);
		expect(mistralVibe).toMatchObject({ name: "Mistral Vibe", apiKeyEnv: "MISTRAL_API_KEY", egress: ["api.mistral.ai", "auth.mistral.ai"] });
		expect(mistralVibe.login?.mode).toBe("device_code");
		expect((mistralVibe.quota?.command as readonly string[])[0]).toBe("node");
	});
});

describe("a model failure, read from what a provider or CLI said", () => {
	it("is read into the HTTP status, error type, code and message, whichever shape it came in", () => {
		const cases: [unknown, unknown][] = [
			[`429 {"error":{"message":"Slow down","type":"rate_limit_error","code":"rate_limited"}}`, { status: 429, type: "rate_limit_error", code: "rate_limited", message: "Slow down" }],
			[`{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"status":529}`, { status: 529, type: "overloaded_error", message: "Overloaded" }],
			["API Error: HTTP 503 Service Unavailable", { status: 503, message: "API Error: HTTP 503 Service Unavailable" }],
			["connection reset", { message: "connection reset" }],
			[Object.assign(new Error("Forbidden"), { status: 403 }), { status: 403, message: "Forbidden" }],
		];
		for (const [raw, expected] of cases) expect(parseModelFailure(raw)).toEqual(expected);
	});

	it("is described with its credentials taken out and cut to a sane length", () => {
		expect(describeModelFailure(`401 {"error":{"message":"Bad key","type":"authentication_error"}}`)).toBe("HTTP 401 (authentication_error): Bad key");
		const secrets = describeModelFailure("failed: Authorization: Bearer abcdefghijklmnop1234 and x-api-key: k-123456789 at https://x.test/v1?key=AIzaSyABCDEFGH1234 with sk-ant-api03-abcdefghijklmnopqrstuv");
		expect(secrets).not.toMatch(/abcdefghijklmnop1234|k-123456789|AIzaSyABCDEFGH1234|sk-ant-api03/);
		expect(describeModelFailure(`500 ${"x".repeat(5000)}`).length).toBeLessThanOrEqual(500);
	});

	it("says so when there is nothing to read", () => {
		expect(describeModelFailure("", "Codex exited 2")).toBe("Codex exited 2");
		expect(describeModelFailure("  ")).toBe("the provider gave no error message");
	});
});


describe("the login files Claude Code, Muse Code and Antigravity keep", () => {
	const file = (path: string, text: string) => [{ path, mode: 0o600, data: new TextEncoder().encode(text) }];
	const MUSE = "muse/auth.json";
	const AGY = "antigravity-cli/antigravity-oauth-token";
	const CLAUDE = ".credentials.json";

	it("takes whole logins as logins, and never a null, empty, cut-off or missing one", () => {
		expect(loginProblem("muse", file(MUSE, museAuth()))).toBeNull();
		expect(loginProblem("claude-code", file(CLAUDE, claudeCredentials()))).toBeNull();
		// What the CLI leaves once its refresh token was refused, and other files of its that are no login.
		for (const text of [claudeCredentials({ access: "", refresh: "", expiresAt: 0 }), "", "{}", '{"claudeAiOauth":null}', claudeCredentials().slice(0, 30)]) {
			expect(loginProblem("claude-code", file(CLAUDE, text)), text).not.toBeNull();
		}
		expect(loginProblem("claude-code", file(".claude.json", "{}"))).not.toBeNull();
		expect(loginProblem("antigravity", file(AGY, antigravityToken()))).toBeNull();
		// A token without a refresh token is still a login until it expires; a settings file beside the login changes nothing.
		expect(loginProblem("antigravity", [...file(AGY, antigravityToken({ refresh: "" })), ...file("antigravity-cli/settings.json", "{}")])).toBeNull();
		const whole = antigravityToken();
		for (const text of ['{"token":null}', "", "null", "[]", whole.slice(0, 40), `${whole}}`, '{"token":{},"auth_method":"consumer"}', '{"token":{"access_token":"x"}}', '{"token":{"access_token":" "},"auth_method":"consumer"}']) {
			expect(loginProblem("antigravity", file(AGY, text)), text).not.toBeNull();
		}
		for (const text of ["", museAuth().slice(0, 50), '{"providers":{}}', '{"providers":{"meta":{"mechanism":"oauth"}}}', '{"providers":{"meta":{"access_token":"","api_key":null}}}', '{"providers":{"meta":null}}']) {
			expect(loginProblem("muse", file(MUSE, text)), text).not.toBeNull();
		}
		// Only settings, or nothing, is no login either: it must not replace the one the vault has.
		expect(loginProblem("antigravity", file("antigravity-cli/settings.json", "{}"))).not.toBeNull();
		expect(loginProblem("muse", [])).not.toBeNull();
		// Harnesses this doesn't check are left to their own rules.
		expect(loginProblem("codex", file("auth.json", "{}"))).toBeNull();
	});

	it("says which of two copies of a login was refreshed later, and nothing for what has no stamp", () => {
		// Antigravity: the access token's expiry, an hour after its refresh.
		const at = (expiry: string) => loginFreshness("antigravity", file(AGY, antigravityToken({ expiry })));
		expect(at("2026-12-10T22:00:00.000000000Z")).toBe(Date.parse("2026-12-10T22:00:00Z"));
		expect(at("2026-12-10T22:00:01.5Z")! > at("2026-12-10T22:00:00.999999999Z")!).toBe(true);
		expect(at("soon")).toBeNull();
		expect(loginFreshness("antigravity", file(AGY, '{"token":null}'))).toBeNull();
		// Muse Code: when the sign-in ends, which a re-mint of its API key doesn't change, so two copies of one sign-in tie.
		expect(loginFreshness("muse", file(MUSE, museAuth({ expiresAt: 1800000000 })))).toBe(1800000000_000);
		expect(loginFreshness("muse", file(MUSE, museAuth({ expiresAt: 1800000000, key: "LLM_1_other" })))).toBe(loginFreshness("muse", file(MUSE, museAuth({ expiresAt: 1800000000 }))));
		expect(loginFreshness("muse", file(MUSE, "{}"))).toBeNull();
		// Claude Code: when its access token ends.
		expect(loginFreshness("claude-code", file(CLAUDE, claudeCredentials({ expiresAt: 1800000000123 })))).toBe(1800000000123);
		expect(loginFreshness("claude-code", file(CLAUDE, claudeCredentials({ access: "", refresh: "", expiresAt: 0 })))).toBeNull();
		expect(loginFreshness("claude-code", file(CLAUDE, "{}"))).toBeNull();
	});
});
