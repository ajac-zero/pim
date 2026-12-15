/**
 * Agent-registered custom components: a folder under `/workspace/components`
 * holding a `component.json` manifest and an `index.html`, drawn inside a
 * `.openui` file through the same sandboxed iframe a static computer app
 * uses. This module is the manifest's rules and its translation into the
 * Zod schemas OpenUI's `defineComponent` takes: validation is pure and runs
 * when a manifest is read, never at module load, so importing this package
 * stays free of schema-compilation work a Worker cannot do in global scope.
 */

import { action } from "@openuidev/lang-core";
import { z } from "zod/v4";
import { CATALOG } from "./catalog";
import { OPENUI_COMPONENTS_ROOT } from "./openui-file";

/** One event a custom component may send up to its host, and the action prop it dispatches. */
export type OpenUiComponentEvent = {
	name: string;
	/** The prop holding the bound OpenUI action for this event; defaults to `on` plus the event name, capitalized. */
	actionProp?: string;
	/** What the event carries, in prose. */
	description?: string;
};

/** A validated `component.json`: the component's name, what it is for, its props as a JSON Schema object, and its events. */
export type OpenUiComponentManifest = {
	name: string;
	description: string;
	props: Record<string, unknown>;
	events: OpenUiComponentEvent[];
	defaultHeight?: number;
};

/** The tallest a custom component may ask to be. */
export const MAX_COMPONENT_HEIGHT = 2000;

/** The shortest a custom component may ask to be. */
export const MIN_COMPONENT_HEIGHT = 40;

/** A component name is an OpenUI component name: a capital letter, then letters, digits or underscores. */
export const isComponentName = (value: unknown): value is string =>
	typeof value === "string" && /^[A-Z][A-Za-z0-9_]*$/.test(value);

/** The folder a component named `name` lives in. */
export const componentDirOf = (name: string): string => `${OPENUI_COMPONENTS_ROOT}/${name}`;

/** The manifest path of the component named `name`. */
export const componentManifestPathOf = (name: string): string => `${componentDirOf(name)}/component.json`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Validates one parsed `component.json`, collecting every problem rather than
 * stopping at the first: a manifest an agent wrote by hand should come back
 * with all of it to fix at once. A name the catalog already draws is refused,
 * so a custom component can never shadow a built-in.
 */
export function validateComponentManifest(input: unknown): { ok: true; manifest: OpenUiComponentManifest } | { ok: false; errors: string[] } {
	const errors: string[] = [];
	if (!isRecord(input)) return { ok: false, errors: ["component.json must be a JSON object"] };
	const { name, description, props, events, defaultHeight } = input;
	if (!isComponentName(name)) errors.push("name must start with a capital letter and hold only letters, digits and underscores");
	else if (name in CATALOG) errors.push(`name ${name} is already a built-in component`);
	if (typeof description !== "string" || description.trim() === "") errors.push("description must be a non-empty string");
	if (!isRecord(props)) {
		errors.push("props must be a JSON Schema object describing the component's props");
	} else if (isRecord(props.properties)) {
		for (const [key, schema] of Object.entries(props.properties)) {
			if (!isRecord(schema)) errors.push(`props.properties.${key} must be a JSON Schema object`);
		}
		if (Array.isArray(props.required) && props.required.some((key) => typeof key !== "string")) errors.push("props.required must list prop names as strings");
	} else {
		for (const [key, schema] of Object.entries(props)) {
			if (key === "type" || key === "required") continue;
			if (!isRecord(schema)) errors.push(`props.${key} must be a JSON Schema object`);
		}
		if (Array.isArray(props.required) && props.required.some((key) => typeof key !== "string")) errors.push("props.required must list prop names as strings");
	}
	const parsedEvents: OpenUiComponentEvent[] = [];
	if (events !== undefined) {
		if (!Array.isArray(events)) errors.push("events must be a list of event names or objects");
		else {
			for (const event of events) {
				if (typeof event === "string" && event !== "") parsedEvents.push({ name: event });
				else if (isRecord(event) && typeof event.name === "string" && event.name !== "") {
					parsedEvents.push({
						name: event.name,
						...(typeof event.actionProp === "string" && event.actionProp !== "" ? { actionProp: event.actionProp } : {}),
						...(typeof event.description === "string" ? { description: event.description } : {}),
					});
				} else errors.push("each event must be a non-empty name or an object with a name");
			}
		}
	}
	if (
		defaultHeight !== undefined &&
		(typeof defaultHeight !== "number" || !Number.isFinite(defaultHeight) || defaultHeight < MIN_COMPONENT_HEIGHT || defaultHeight > MAX_COMPONENT_HEIGHT)
	) {
		errors.push(`defaultHeight must be a number between ${MIN_COMPONENT_HEIGHT} and ${MAX_COMPONENT_HEIGHT}`);
	}
	if (errors.length > 0 || !isComponentName(name) || !isRecord(props)) return { ok: false, errors };
	return {
		ok: true,
		manifest: {
			name,
			description: (description as string).trim(),
			props,
			events: parsedEvents,
			...(typeof defaultHeight === "number" ? { defaultHeight } : {}),
		},
	};
}

/** Parses and validates the text of a `component.json`. */
export function parseComponentManifest(text: string): { ok: true; manifest: OpenUiComponentManifest } | { ok: false; errors: string[] } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { ok: false, errors: ["component.json is not valid JSON"] };
	}
	return validateComponentManifest(parsed);
}

/** The action prop an event dispatches to when the manifest does not name one: `select` sends to `onSelect`. */
export function actionPropOf(manifest: OpenUiComponentManifest, event: string): string {
	const declared = manifest.events.find((candidate) => candidate.name === event);
	if (declared?.actionProp) return declared.actionProp;
	return `on${event.charAt(0).toUpperCase()}${event.slice(1)}`;
}

/**
 * Converts one prop's JSON Schema into the Zod schema `defineComponent`
 * takes, covering what a hand-written manifest plausibly declares: strings
 * (with enums), numbers and integers, booleans, arrays, objects, unions, and
 * action props, marked `{"x-action": true}` or `{"format": "action"}` so an
 * event can dispatch them. Anything unrecognized becomes any value rather
 * than refusing the component: the manifest is the agent's own, in the
 * person's own workspace.
 */
export function jsonSchemaToZod(schema: Record<string, unknown>): z.ZodType {
	if (schema["x-action"] === true || schema.format === "action") return action() as z.ZodType;
	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		const values = schema.enum.filter((value) => ["string", "number", "boolean"].includes(typeof value));
		if (values.length > 0) {
			const base = values.every((value) => typeof value === "string")
				? z.enum(values as [string, ...string[]])
				: values.every((value) => typeof value === "number")
					? z.union(values.map((value) => z.literal(value)) as unknown as [z.ZodType, ...z.ZodType[]])
					: z.any();
			return withDefault(base, schema);
		}
	}
	if ("const" in schema) return withDefault(z.literal(schema.const as string | number | boolean), schema);
	if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
		const options = schema.anyOf.filter(isRecord).map(jsonSchemaToZod);
		if (options.length > 0) return withDefault(options.length === 1 ? options[0]! : z.union(options as [z.ZodType, ...z.ZodType[]]), schema);
	}
	if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
		const options = schema.oneOf.filter(isRecord).map(jsonSchemaToZod);
		if (options.length > 0) return withDefault(options.length === 1 ? options[0]! : z.union(options as [z.ZodType, ...z.ZodType[]]), schema);
	}
	const type = schema.type;
	if (type === "string") return withDefault(z.string(), schema);
	if (type === "number" || type === "integer") return withDefault(z.number(), schema);
	if (type === "boolean") return withDefault(z.boolean(), schema);
	if (type === "array") {
		const items = isRecord(schema.items) ? jsonSchemaToZod(schema.items) : z.any();
		return withDefault(z.array(items), schema);
	}
	if (type === "object" || isRecord(schema.properties)) {
		if (!isRecord(schema.properties)) return withDefault(z.record(z.string(), z.any()), schema);
		return withDefault(zodObjectOf(schema.properties, Array.isArray(schema.required) ? schema.required : []), schema);
	}
	return z.any();
}

function withDefault(schema: z.ZodType, jsonSchema: Record<string, unknown>): z.ZodType {
	return "default" in jsonSchema ? (schema as z.ZodDefault<z.ZodType>).default(jsonSchema.default as never) : schema;
}

/** A Zod object from a JSON Schema `properties` map, marking each listed required prop required and the rest optional. */
export function zodObjectOf(properties: Record<string, unknown>, required: readonly unknown[]): z.ZodObject<Record<string, z.ZodType>> {
	const requiredNames = new Set(required.filter((key): key is string => typeof key === "string"));
	const shape: Record<string, z.ZodType> = {};
	for (const [key, schema] of Object.entries(properties)) {
		const converted = isRecord(schema) ? jsonSchemaToZod(schema) : z.any();
		shape[key] = requiredNames.has(key) ? converted : converted.optional();
	}
	return z.object(shape);
}

/** The names of a manifest's props that hold bound OpenUI actions: those an event names, and those marked as actions in the schema. */
export function actionPropsOf(manifest: OpenUiComponentManifest): string[] {
	const names = new Set(manifest.events.map((event) => event.actionProp ?? actionPropOf(manifest, event.name)));
	for (const [key, schema] of Object.entries(manifest.props)) {
		if (isRecord(schema) && (schema["x-action"] === true || schema.format === "action")) names.add(key);
	}
	return [...names];
}

/**
 * A component's props as one Zod object for `defineComponent`, in the order
 * the manifest declares them, with the host's own `height` prop appended
 * when the component does not declare one (its manifest `defaultHeight` is
 * the host's to apply). Made on each call, so callers build it when a
 * library is built, never when this module loads.
 */
export function componentPropsZod(manifest: OpenUiComponentManifest): z.ZodObject<Record<string, z.ZodType>> {
	// `props` is either a schema for the props object itself (`{type: "object", properties, required}`)
	// or the bare properties map (`{title: {type: "string"}}`); both name the same props.
	const asObjectSchema = isRecord(manifest.props.properties);
	const properties = asObjectSchema ? (manifest.props.properties as Record<string, unknown>) : manifest.props;
	const required = asObjectSchema && Array.isArray(manifest.props.required) ? manifest.props.required : [];
	const shape = { ...(zodObjectOf(properties, required) as unknown as { shape: Record<string, z.ZodType> }).shape };
	if (!("height" in shape)) shape.height = z.number().optional().describe("How tall the component is, in pixels.");
	return z.object(shape);
}
