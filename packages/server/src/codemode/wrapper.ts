/**
 * Deterministic QuickJS wrapper injected around every Pim codemode script.
 *
 * Provides:
 * - Extended `image(value)` accepting existing data URLs / `{ image_url }` / `{ type: "image", data, mimeType }`
 *   blocks AND authorized Pim `ImageArtifactRef` handles (`{ type: "image_artifact", ... }`) via the journaled
 *   `__pim_emit_image` global, flushing pending image emissions before script completion or `exit()`.
 * - Scoped `withOutpostContext(name, async (outpost) => ...)` resolving the outpost name once through the journaled
 *   `__pim_resolve_outpost` global and binding an immutable lexical `outpost` object whose methods invoke
 *   `__pim_outpost_call` (translated by the host into durable nested `outpost_*` tool calls with the captured
 *   `{ outpostId, incarnation, label }` before admission).
 * - `listOutposts()` via the journaled global of the same name.
 *
 * The wrapper is hashed (`WRAPPER_HASH`) and persisted in `CodemodeRunDoc.start` so in-flight scripts from an
 * earlier wrapper revision fail cleanly across upgrades rather than replaying divergently.
 */
import { createHash } from "node:crypto";
import { OUTPOST_METHOD_TO_TOOL } from "../computer-tools.ts";

/** Internal global names bridged by the Pim codemode host. */
export const INTERNAL_RESOLVE_OUTPOST = "__pim_resolve_outpost";
export const INTERNAL_OUTPOST_CALL = "__pim_outpost_call";
export const INTERNAL_EMIT_IMAGE = "__pim_emit_image";
export const PUBLIC_LIST_OUTPOSTS = "listOutposts";

const OUTPOST_METHODS = Object.keys(OUTPOST_METHOD_TO_TOOL);

/** `mac.coding.<method>` names, as host methods: each becomes the matching `coding_*` tool call with the scope's captured device identity attached. */
const CODING_METHODS = ["start", "steer", "interrupt", "runCheck", "commands", "status", "stop", "discardWorkspace"];

/** Host method name for a coding handle method (`codingStart`, …), shared with the engine's translation. */
export const codingHostMethod = (method: string): string => `coding${method[0]!.toUpperCase()}${method.slice(1)}`;

function buildHeader(): string {
	// Keep the prelude on a single line so user script line numbers shift predictably by exactly 1 line.
	const methodsJson = JSON.stringify(OUTPOST_METHODS);
	return [
		`const __pimExit = Object.freeze({});`,
		`const __pimPendingImages = [];`,
		`const __pimRawImage = globalThis.image;`,
		`const __pimEmit = typeof globalThis.${INTERNAL_EMIT_IMAGE} === "function" ? globalThis.${INTERNAL_EMIT_IMAGE} : null;`,
		`const __pimResolveOutpost = typeof globalThis.${INTERNAL_RESOLVE_OUTPOST} === "function" ? globalThis.${INTERNAL_RESOLVE_OUTPOST} : null;`,
		`const __pimOutpostCall = typeof globalThis.${INTERNAL_OUTPOST_CALL} === "function" ? globalThis.${INTERNAL_OUTPOST_CALL} : null;`,
		`const __pimMethods = Object.freeze(${methodsJson});`,
		`function image(value) {`,
		`  if (value && typeof value === "object" && !Array.isArray(value) && value.type === "image_artifact") {`,
		`    if (!__pimEmit) throw new Error("Image artifact emission is not available here.");`,
		`    const p = __pimEmit(value);`,
		`    __pimPendingImages.push(p.catch(() => undefined));`,
		`    return p;`,
		`  }`,
		`  return __pimRawImage(value);`,
		`}`,
		`function exit() { throw __pimExit; }`,
		`async function withOutpostContext(name, fn) {`,
		`  if (!__pimResolveOutpost || !__pimOutpostCall) throw new Error("Outposts are not available in this chat.");`,
		`  if (typeof name !== "string" || !name.trim()) throw new TypeError("withOutpostContext(name, fn) expects a non-empty outpost name.");`,
		`  if (typeof fn !== "function") throw new TypeError("withOutpostContext(name, fn) expects an async callback function.");`,
		`  const resolved = await __pimResolveOutpost({ name });`,
		`  const target = Object.freeze({ outpostId: resolved.outpostId, incarnation: resolved.incarnation, label: resolved.label });`,
		`  const handle = Object.create(null);`,
		`  handle.id = target.outpostId;`,
		`  handle.incarnation = target.incarnation;`,
		`  handle.name = target.label;`,
		`  handle.label = target.label;`,
		`  if (resolved.info !== undefined) handle.info = resolved.info;`,
		`  for (const method of __pimMethods) {`,
		`    handle[method] = (args = {}) => {`,
		`      if (args !== null && (typeof args !== "object" || Array.isArray(args))) throw new TypeError("outpost." + method + "() expects an object of arguments.");`,
		`      return __pimOutpostCall(method, target, args ?? {});`,
		`    };`,
		`  }`,
		`  const codingHandle = Object.create(null);`,
		`  for (const method of ${JSON.stringify(CODING_METHODS)}) {`,
		`    codingHandle[method] = async (args = {}) => {`,
		`      if (args !== null && (typeof args !== "object" || Array.isArray(args))) throw new TypeError("outpost.coding." + method + "() expects an object of arguments.");`,
		`      const hostMethod = "coding" + method[0].toUpperCase() + method.slice(1);`,
		`      const raw = await __pimOutpostCall(hostMethod, target, args ?? {});`,
		`      if (typeof raw === "string") { try { return JSON.parse(raw); } catch { return raw; } }`,
		`      return raw;`,
		`    };`,
		`  }`,
		`  handle.coding = Object.freeze(codingHandle);`,
		`  Object.freeze(handle);`,
		`  const proxy = new Proxy(handle, {`,
		`    get(obj, prop, receiver) {`,
		`      if (typeof prop !== "string" || prop in obj || prop in Object.prototype || prop === "then" || prop === "toJSON") return Reflect.get(obj, prop, receiver);`,
		`      throw new TypeError("outpost." + prop + " does not exist. Available methods: " + __pimMethods.join(", ") + ", coding.start, coding.steer, coding.interrupt, coding.runCheck, coding.commands, coding.status, coding.stop, coding.discardWorkspace.");`,
		`    }`,
		`  });`,
		`  return await fn(proxy);`,
		`}`,
		`let __pimResult;`,
		`try {`,
		`  __pimResult = await (async () => {`,
	].join(" ");
}

const HEADER = buildHeader();
const FOOTER = `})(); } catch (__pimErr) { if (__pimErr !== __pimExit) throw __pimErr; } if (__pimPendingImages.length > 0) await Promise.all(__pimPendingImages); return __pimResult;`;

/** Stable digest of the wrapper prelude, persisted on each durable run for upgrade-boundary safety. */
export const WRAPPER_HASH = createHash("sha256").update(`${HEADER}\n${FOOTER}`).digest("hex").slice(0, 16);

/** Wraps user codemode source with Pim's deterministic helpers (`image`, `withOutpostContext`, `exit`). */
export function wrapCodemodeScript(code: string): string {
	return `${HEADER}\n${code}\n${FOOTER}`;
}
