/**
 * Compiling a ```ui block: OpenUI Lang parses it against the catalog, and
 * what is left to Pim is checking the sizes, naming its forms, fields,
 * controls and $state for grading and keeping, and making its fallback as
 * plain Markdown. The web app parses again on its side to draw the same
 * tree; a block it cannot draw shows this fallback, or its source as code.
 */

import type { ElementNode } from "@openuidev/lang-core";
import { CATALOG_VERSION } from "./catalog";
import { uiParser } from "./library";
import { MAX_DEPTH, MAX_NODES, MAX_SOURCE_BYTES } from "./limits";
import type { ControlSpec, Diagnostic, Field, FormSpec, UiProgram, Value } from "./program";
import { isStorable } from "./state";
import { stringOf } from "./value";

/** The component names that are fields: inside a Form they answer it, outside they are state. */
const FIELD_TAGS: Record<string, Field["tag"]> = {
	TextInput: "input",
	NumberInput: "number",
	Select: "select",
	Checkbox: "checkbox",
	Slider: "slider",
};

/** Whether a value in a parsed tree is one of its component nodes. */
function isElement(value: unknown): value is ElementNode {
	return typeof value === "object" && value !== null && !Array.isArray(value) && (value as { type?: unknown }).type === "element";
}

/** Every component node in a parsed value, itself first, depth first. */
function* elementsIn(value: unknown): Generator<ElementNode> {
	if (isElement(value)) {
		yield value;
		for (const prop of Object.values(value.props)) yield* elementsIn(prop);
	} else if (Array.isArray(value)) {
		for (const item of value) yield* elementsIn(item);
	} else if (typeof value === "object" && value !== null) {
		for (const prop of Object.values(value)) yield* elementsIn(prop);
	}
}

/** A prop as text, or null when it isn't one. */
function textProp(props: Record<string, unknown>, name: string): string | null {
	const value = props[name];
	return typeof value === "string" ? value : null;
}

/** A prop as a kept value (a field's answer), or undefined when it carries none. */
function answerOf(value: unknown): Value | undefined {
	return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : undefined;
}

/** The control a checkbox or slider element holds, from its props. */
function controlOf(tag: Field["tag"], props: Record<string, unknown>): ControlSpec | null {
	if (tag === "checkbox") return { kind: "checkbox" };
	if (tag !== "slider") return null;
	const min = typeof props.min === "number" ? props.min : 0;
	const max = typeof props.max === "number" ? props.max : min;
	const step = typeof props.step === "number" && props.step > 0 ? props.step : 1;
	return { kind: "slider", min, max, step };
}

/** A field as its element declares it, under its form's id. */
function fieldOf(form: string, element: ElementNode): Field | null {
	const tag = FIELD_TAGS[element.typeName];
	const name = textProp(element.props, "name");
	if (tag === undefined || name === null || name === "") return null;
	const answer = answerOf(element.props.answer);
	return {
		key: `${form}.${name}`,
		form,
		name,
		label: textProp(element.props, "label"),
		tag,
		required: tag === "checkbox" ? element.props.required === true : element.props.required !== false,
		graded: answer !== undefined,
		...(answer !== undefined ? { answer } : {}),
		...(typeof element.props.tol === "number" ? { tol: element.props.tol } : {}),
		...(textProp(element.props, "explain") !== null ? { explain: textProp(element.props, "explain") as string } : {}),
	};
}

/** A block's fallback as plain Markdown, of what the parser left: text, tables, forms and charts as lists. Answers never appear in it. */
function markdownOf(root: ElementNode | null): string {
	if (root === null) return "";
	const lines: string[] = [];
	const inline = (value: unknown): string => {
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return stringOf(value);
		if (isElement(value)) {
			if (FIELD_TAGS[value.typeName] !== undefined) return textProp(value.props, "label") ?? textProp(value.props, "name") ?? "";
			if (value.typeName === "Text") return textProp(value.props, "value") ?? "";
			if (value.typeName === "Title") return textProp(value.props, "text") ?? "";
			if (value.typeName === "Badge") return textProp(value.props, "label") ?? "";
			return (Array.isArray(value.props.children) ? value.props.children : []).map(inline).filter((part) => part !== "").join(" ");
		}
		if (Array.isArray(value)) return value.map(inline).filter((part) => part !== "").join(" ");
		return "";
	};
	/** A value's own component nodes, not their descendants': a container's direct children. */
	const direct = (value: unknown): ElementNode[] =>
		Array.isArray(value) ? value.filter(isElement) : isElement(value) ? [value] : [];
	const block = (element: ElementNode): void => {
		switch (element.typeName) {
			case "Text":
				if (textProp(element.props, "value")) lines.push(textProp(element.props, "value") as string);
				return;
			case "Title":
				if (textProp(element.props, "text")) lines.push(`**${textProp(element.props, "text")}**`);
				return;
			case "Badge":
				if (textProp(element.props, "label")) lines.push(textProp(element.props, "label") as string);
				return;
			case "Callout":
				if (textProp(element.props, "text")) lines.push(textProp(element.props, "text") as string);
				return;
			case "Card": {
				const title = textProp(element.props, "title");
				if (title !== null) lines.push(`**${title}**`);
				for (const child of direct(element.props.children)) block(child);
				return;
			}
			case "Table": {
				const headers = Array.isArray(element.props.headers) ? element.props.headers.map((header) => inline(header)) : [];
				const rows = direct(element.props.rows)
					.filter((node) => node.typeName === "TableRow")
					.map((row) => (Array.isArray(row.props.cells) ? row.props.cells : []).map((cell) => inline(cell).replace(/\|/g, "\\|").replace(/\r?\n/g, " ")));
				if (headers.length > 0 && rows.length > 0) {
					lines.push(`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`, ...rows.map((row) => `| ${row.join(" | ")} |`));
				} else {
					for (const row of rows) lines.push(row.join(" · "));
				}
				return;
			}
			case "BarChart":
			case "LineChart":
			case "PieChart": {
				const title = textProp(element.props, "title");
				if (title !== null) lines.push(`**${title}**`);
				const data = Array.isArray(element.props.data) ? element.props.data : [];
				const xKey = textProp(element.props, "x") ?? "label";
				const yKey = textProp(element.props, "y") ?? "value";
				for (const point of data) {
					if (typeof point === "number") lines.push(`- ${stringOf(point)}`);
					else if (typeof point === "object" && point !== null) {
						const row = point as Record<string, unknown>;
						const label = row[xKey] ?? row.label ?? row.name ?? "";
						const shown = typeof label === "string" || typeof label === "number" ? stringOf(label) : "";
						const value = row[yKey] ?? row.value;
						if (typeof value === "number") lines.push(shown === "" ? `- ${stringOf(value)}` : `- ${shown}: ${stringOf(value)}`);
					}
				}
				return;
			}
			case "Form": {
				const id = textProp(element.props, "id") ?? "";
				const title = textProp(element.props, "title");
				lines.push(title !== null ? `**${title} (form ${id})**` : `Form ${id}`);
				// The form's own pieces in order: a table whole, a field by its label, neither descended into twice.
				const parts = (value: unknown): void => {
					if (isElement(value)) {
						if (value.typeName === "Table") block(value);
						else if (FIELD_TAGS[value.typeName] !== undefined) {
							const label = textProp(value.props, "label") ?? textProp(value.props, "name") ?? "";
							if (label !== "") lines.push(`- ${label}`);
						} else {
							for (const prop of Object.values(value.props)) parts(prop);
						}
					} else if (Array.isArray(value)) {
						for (const item of value) parts(item);
					} else if (typeof value === "object" && value !== null) {
						for (const prop of Object.values(value)) parts(prop);
					}
				};
				parts(element.props.children);
				return;
			}
			case "Button":
				if (textProp(element.props, "label")) lines.push(textProp(element.props, "label") as string);
				return;
			case "AudioClip": {
				const label = textProp(element.props, "label") ?? "Audio";
				const src = textProp(element.props, "src") ?? "";
				lines.push(src === "" ? label : `[${label}](${src})`);
				return;
			}
			case "Tabs":
				for (const tab of direct(element.props.tabs)) block(tab);
				return;
			case "TabItem":
				if (textProp(element.props, "label")) lines.push(`**${textProp(element.props, "label")}**`);
				for (const child of direct(element.props.children)) block(child);
				return;
			default:
				for (const child of direct(element.props.children)) block(child);
				if (FIELD_TAGS[element.typeName] !== undefined) {
					const label = textProp(element.props, "label") ?? textProp(element.props, "name");
					if (label !== null && label !== "") lines.push(`- ${label}`);
				}
		}
	};
	block(root);
	return lines.join("\n");
}

/** How many nodes a tree holds, and how deep it nests, for the size limits. */
function sizeOf(root: ElementNode | null): { nodes: number; depth: number } {
	let nodes = 0;
	let depth = 0;
	const visit = (value: unknown, at: number): void => {
		if (isElement(value)) {
			nodes += 1;
			depth = Math.max(depth, at);
			for (const prop of Object.values(value.props)) visit(prop, at + 1);
		} else if (Array.isArray(value)) {
			for (const item of value) visit(item, at);
		} else if (typeof value === "object" && value !== null) {
			for (const prop of Object.values(value)) visit(prop, at);
		}
	};
	visit(root, 1);
	return { nodes: nodes - (root === null ? 0 : 0), depth };
}

/**
 * Compiles a ```ui block source: parses it with OpenUI Lang against the
 * catalog, and reads its forms, fields, controls and $state out of the
 * parser's tree. A block with no root (a legacy v2 block, or one still
 * arriving) comes back not valid, with whatever fallback could be made.
 */
export function compile(source: string): UiProgram {
	const diagnostics: Diagnostic[] = [];
	// A character is at most three bytes, so a source under a third of the limit can't be over it.
	const bytes = source.length > MAX_SOURCE_BYTES / 3 ? new TextEncoder().encode(source).length : source.length;
	if (bytes > MAX_SOURCE_BYTES) {
		return {
			version: CATALOG_VERSION,
			hasRoot: false,
			initial: {},
			stateKeys: [],
			controls: {},
			forms: {},
			diagnostics: [
				{ severity: "error", code: "too_long_source", message: `A ui block may be at most ${MAX_SOURCE_BYTES} bytes; this one is ${bytes}.` },
			],
			fallbackMarkdown: "",
			valid: false,
		};
	}
	const result = uiParser().parse(source);
	for (const error of result.meta.errors) {
		diagnostics.push({ severity: error.severity ?? "error", code: error.code, message: error.message });
	}
	const forms: Record<string, FormSpec> = {};
	const controls: Record<string, ControlSpec> = {};
	const stateKeys: string[] = [];
	const seen = new Set<string>();
	const name = (key: string): void => {
		if (!seen.has(key)) {
			seen.add(key);
			stateKeys.push(key);
		}
	};
	for (const key of Object.keys(result.stateDeclarations)) name(key);
	const inForm = new Set<ElementNode>();
	if (result.root !== null) {
		for (const element of elementsIn(result.root)) {
			if (element.typeName !== "Form") continue;
			const id = textProp(element.props, "id");
			if (id === null || id === "") continue;
			if (id === "__proto__" || id === "constructor" || id === "prototype") {
				diagnostics.push({ severity: "error", code: "reserved_name", message: `A form may not be called ${id}.` });
				continue;
			}
			if (Object.hasOwn(forms, id)) continue;
			const fields: Field[] = [];
			for (const node of elementsIn(element.props)) {
				if (node === element || node.typeName === "Form") continue;
				const field = fieldOf(id, node);
				if (field === null) continue;
				if (fields.some((known) => known.key === field.key)) continue;
				fields.push(field);
				inForm.add(node);
				name(field.key);
				const control = controlOf(field.tag, node.props);
				if (control !== null) controls[field.key] = control;
			}
			forms[id] = { id, title: textProp(element.props, "title"), fields };
		}
		for (const element of elementsIn(result.root)) {
			if (inForm.has(element) || FIELD_TAGS[element.typeName] === undefined) continue;
			const control = controlOf(FIELD_TAGS[element.typeName] as Field["tag"], element.props);
			const fieldName = textProp(element.props, "name");
			if (control === null || fieldName === null || fieldName === "") continue;
			controls[fieldName] = control;
			name(fieldName);
		}
	}
	const { nodes, depth } = sizeOf(result.root);
	if (result.root !== null && nodes > MAX_NODES) {
		diagnostics.push({ severity: "error", code: "too_many_nodes", message: `A ui block may have at most ${MAX_NODES} components; this one has ${nodes}.` });
	}
	if (result.root !== null && depth > MAX_DEPTH) {
		diagnostics.push({ severity: "error", code: "too_deep", message: `A ui block may nest at most ${MAX_DEPTH} deep; this one nests ${depth}.` });
	}
	const initial: Record<string, Value> = {};
	for (const [key, value] of Object.entries(result.stateDeclarations)) {
		if (isStorable(value)) initial[key] = value as Value;
	}
	return {
		version: CATALOG_VERSION,
		hasRoot: result.root !== null,
		initial,
		stateKeys,
		controls,
		forms,
		diagnostics,
		fallbackMarkdown: markdownOf(result.root),
		valid: result.root !== null && diagnostics.every((diagnostic) => diagnostic.severity !== "error"),
	};
}
