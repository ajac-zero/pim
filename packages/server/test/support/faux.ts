import { fauxAssistantMessage, fauxProvider as pimFauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { OUTPOST_METHOD_TO_TOOL } from "../../src/computer-tools.ts";

type Faux = ReturnType<typeof pimFauxProvider>;

const TOOL_TO_OUTPOST_METHOD: Readonly<Record<string, string>> = Object.fromEntries(
	Object.entries(OUTPOST_METHOD_TO_TOOL).map(([method, tool]) => [tool, method]),
);

const LEGACY_TO_OUTPOST_METHOD: Readonly<Record<string, string>> = {
	shell: "shell",
	desktop_look: "desktopLook",
	desktop_read: "desktopRead",
	desktop_act: "desktopAct",
	browser_open: "browserOpen",
	browser_read: "browserRead",
	browser_hover: "browserHover",
	browser_dialog: "browserDialog",
	browser_screenshot: "browserScreenshot",
	browser_close: "browserClose",
	browser_click: "browserClick",
	browser_type: "browserType",
	browser_upload: "browserUpload",
	app_deploy: "appDeploy",
	app_logs: "appLogs",
	app_stop: "appStop",
};

const LEGACY_TO_CANONICAL_TOOL: Readonly<Record<string, string>> = {
	shell: "outpost_shell",
	desktop_look: "outpost_desktop_look",
	desktop_read: "outpost_desktop_read",
	desktop_act: "outpost_desktop_act",
	browser_open: "outpost_browser_open",
	browser_read: "outpost_browser_read",
	browser_hover: "outpost_browser_hover",
	browser_dialog: "outpost_browser_dialog",
	browser_screenshot: "outpost_browser_screenshot",
	browser_close: "outpost_browser_close",
	browser_click: "outpost_browser_click",
	browser_type: "outpost_browser_type",
	browser_upload: "outpost_browser_upload",
	app_deploy: "outpost_app_deploy",
	app_logs: "outpost_app_logs",
	app_stop: "outpost_app_stop",
};

/** Generates a single-call codemode script for a legacy or direct tool call used in test scripts. */
export function codemodeScriptFor(name: string, args: unknown): string {
	const outpostMethod = TOOL_TO_OUTPOST_METHOD[name] ?? LEGACY_TO_OUTPOST_METHOD[name];
	if (outpostMethod) {
		const capability = name.replace(/^outpost_/, "");
		return [
			`const __outposts = await listOutposts();`,
			`const __online = __outposts.find((o) => o.online) ?? __outposts[0];`,
			`if (!__online) throw new Error(${JSON.stringify(`Unavailable: ${capability} — no paired outpost is connected.`)});`,
			`const __r = await withOutpostContext(__online.id, async (outpost) => outpost[${JSON.stringify(outpostMethod)}](${JSON.stringify(args ?? {})}));`,
			`if (__r && typeof __r === "object" && __r.image && __r.image.type === "image_artifact") await image(__r.image);`,
			`text(typeof __r === "string" ? __r : JSON.stringify(__r));`,
		].join(" ");
	}
	return [
		`const __r = await tools[${JSON.stringify(name)}](${JSON.stringify(args ?? {})});`,
		`if (__r && typeof __r === "object" && Array.isArray(__r.images)) { for (const __img of __r.images) if (__img && __img.type === "image_artifact") await image(__img); } else if (__r && typeof __r === "object" && __r.image && __r.image.type === "image_artifact") await image(__r.image);`,
		`text(typeof __r === "string" ? __r : JSON.stringify(__r));`,
	].join(" ");
}

function wrapMessage(step: unknown): unknown {
	if (!step || typeof step !== "object") return step;
	const msg = step as { content?: Array<{ type: string; id?: string; name?: string; arguments?: unknown }> };
	if (!Array.isArray(msg.content)) return step;
	if (!msg.content.some((part) => part.type === "toolCall" && part.name && part.name !== "codemode")) return step;
	return {
		...msg,
		content: msg.content.map((part) => {
			if (part.type !== "toolCall" || !part.name || part.name === "codemode") return part;
			return fauxToolCall("codemode", { code: codemodeScriptFor(part.name, part.arguments ?? {}) }, part.id ? { id: part.id } : undefined);
		}),
	};
}

/**
 * Extracts tool-result texts from a transcript JSON string or entry array, matching either a direct
 * `toolResult` or a `codemode` `toolResult` whose `details.calls` invoked `tool` (or its canonical `outpost_*` name).
 */
export function toolResultsFrom(entriesOrJson: string | readonly unknown[], tool: string): string[] {
	const entries = (typeof entriesOrJson === "string" ? JSON.parse(entriesOrJson) : entriesOrJson) as {
		model?: { role: string; toolName?: string; content: { type?: string; text?: string }[]; details?: { calls?: { name?: string; status?: string; error?: string }[] } }[];
	}[];
	const wanted = new Set([tool, LEGACY_TO_CANONICAL_TOOL[tool] ?? tool]);
	const out: string[] = [];
	for (const entry of entries) {
		for (const m of entry.model ?? []) {
			if (m.role !== "toolResult") continue;
			const raw = m.content.map((c) => c.text ?? "").join("");
			if (m.toolName && wanted.has(m.toolName)) {
				out.push(raw);
				continue;
			}
			if (m.toolName === "codemode") {
				const calls = m.details?.calls ?? [];
				const matchedCall = calls.find((c) => typeof c.name === "string" && wanted.has(c.name));
				const fallbackUnavailable =
					calls.length === 0 &&
					(raw.includes(`Unavailable: ${tool.replace(/^outpost_/, "")}`) ||
						raw.includes("Unavailable: outpost") ||
						raw.includes("is offline") ||
						[...wanted].some((w) => raw.includes(`tools.${w} does not exist`)));
				if (matchedCall) {
					if (matchedCall.status === "error" && typeof matchedCall.error === "string") {
						out.push(matchedCall.error);
					} else {
						const idx = raw.indexOf("Output:\n");
						out.push(idx >= 0 ? raw.slice(idx + "Output:\n".length) : raw);
					}
				} else if (fallbackUnavailable) {
					const idx = raw.indexOf("Output:\n");
					out.push(idx >= 0 ? raw.slice(idx + "Output:\n".length) : raw);
				}
			}
		}
	}
	return out;
}

/**
 * The scripted model for tests that exercise underlying tools through Pim's required `codemode` gateway.
 * Direct `fauxToolCall(toolName, args)` calls in test scripts are automatically wrapped into `codemode` calls
 * (including function-based dynamic responses). Tests that explicitly verify raw direct-call rejection should
 * import `fauxProvider` directly from `@earendil-works/pi-ai/providers/faux`.
 */
export function fauxProvider(...args: Parameters<typeof pimFauxProvider>): Faux {
	const faux = pimFauxProvider(...args);
	const set = faux.setResponses.bind(faux);
	faux.setResponses = (responses) =>
		set(
			responses.map((step) => {
				if (typeof step === "function") {
					return ((ctx: unknown, ...rest: unknown[]) => wrapMessage((step as (...a: unknown[]) => unknown)(ctx, ...rest))) as never;
				}
				return wrapMessage(step) as never;
			}),
		);
	return faux;
}

export { fauxAssistantMessage, fauxToolCall };
