/**
 * The shapes a ```ui block is compiled to: what the OpenUI Lang parser found
 * in it — its forms and their fields, the $state and controls the person can
 * change, and its fallback as plain Markdown — with no tree of our own, so
 * the web app draws the parser's tree and this only checks and describes it.
 */

/** What a value in a block is: text, a number, true, false, nothing, a list or a table of them. */
export type Value = string | number | boolean | null | Value[] | { [name: string]: Value };

/** A field a person fills in: which form it belongs to, and what its answer is checked against. */
export type Field = {
	/** The field's stable key, its form's id and its own name: "quiz.q1". */
	key: string;
	/** The form it belongs to. */
	form: string;
	/** Its name in the form. */
	name: string;
	/** What it is called, when it says. */
	label: string | null;
	/** The kind of input it is. */
	tag: "number" | "input" | "select" | "checkbox" | "slider";
	/** Whether the form can't be submitted while it is empty. */
	required: boolean;
	/** Whether submitting checks it: it has an answer. */
	graded: boolean;
	/** What it is checked against. */
	answer?: Value;
	/** How far a number may be off. */
	tol?: number;
	/** Shown when its answer is wrong. */
	explain?: string;
};

/** A checkbox or slider, which holds a true or false or a number, not text: what its value may be. */
export type ControlSpec = { kind: "checkbox" } | { kind: "slider"; min: number; max: number; step: number };

/** A form as the language sees it: its id, its title and its fields. */
export type FormSpec = { id: string; title: string | null; fields: Field[] };

/** The state a block keeps between visits: what each named thing holds, what was shown, and what was submitted. */
export type UiState = {
	/** What each named thing holds: $variables, controls outside forms, and what each form field was filled with. */
	values: Record<string, Value>;
	/** The forms whose answers have been shown. */
	revealed: Record<string, true>;
	/** The forms that were submitted: what they held, and how each field did. */
	submitted: Record<string, { values: Record<string, Value>; graded: Record<string, boolean> }>;
};

/** What is wrong with a block, or worth a note: warnings still draw. */
export type Diagnostic = {
	severity: "error" | "warning";
	/** A short machine name for what is wrong. */
	code: string;
	message: string;
};

/** A ```ui block, compiled: checked against the catalog, with its fallback in hand. */
export type UiProgram = {
	/** The catalog it was checked against. */
	version: number;
	/** Whether it has a root the app can draw. */
	hasRoot: boolean;
	/** What each $variable starts as, by its name (with its $). */
	initial: Record<string, Value>;
	/** The keys of its stateful things: $variables, controls outside forms, and each field of each form. */
	stateKeys: string[];
	/** Its checkboxes and sliders, by the key of the state each holds. */
	controls: Record<string, ControlSpec>;
	/** Its forms, by their id. */
	forms: Record<string, FormSpec>;
	/** What was wrong with it, warnings and errors. */
	diagnostics: Diagnostic[];
	/** It as readable Markdown, for where it can't be drawn. Answers a form checks against never appear in it. */
	fallbackMarkdown: string;
	/** Whether it can be drawn at all. */
	valid: boolean;
};

/** A block's fields, by form, in order. */
export function fieldsOf(program: UiProgram): Field[] {
	return Object.values(program.forms).flatMap((form) => form.fields);
}
