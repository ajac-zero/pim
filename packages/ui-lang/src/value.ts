/**
 * The values a block holds, and how a form's answers are worked out and
 * graded. Expressions are OpenUI Lang's, worked out by its runtime; what is
 * left to Pim is turning a value to text or a number, keeping a control's
 * value to what it may be, and grading a submitted form.
 */

import type { ControlSpec, Field, FormSpec, UiState, Value } from "./program";

/** An EvalError kept for callers that caught the old interpreter's. */
export class EvalError extends Error {}

/** The state a block starts with: nothing. */
export function initialUiState(): UiState {
	return { values: {}, revealed: {}, submitted: {} };
}

/** A value as text, for showing and for joining. */
export function stringOf(value: Value): string {
	if (value === null) return "";
	if (typeof value === "string") return value;
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") return String(Number(value.toPrecision(12)));
	if (Array.isArray(value)) return value.map(stringOf).join(", ");
	return JSON.stringify(value);
}

/** A value as a number, or null when it isn't one. */
export function numberOf(value: Value): number | null {
	if (typeof value === "number") return value;
	if (typeof value === "boolean") return value ? 1 : 0;
	if (typeof value === "string") {
		const parsed = Number(value.trim());
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

/** What a control holds given something the person did, kept to what it may be: a slider's value within its range and on its step. Throws when it can't be. */
export function coerceControl(control: ControlSpec, given: Value): Value {
	if (control.kind === "checkbox") {
		if (given === true || given === "true") return true;
		if (given === false || given === "false") return false;
		throw new EvalError("A checkbox is true or false.");
	}
	let number = numberOf(given);
	if (number === null || !Number.isFinite(number)) throw new EvalError("A slider holds a number.");
	number = control.min + Math.round((number - control.min) / control.step) * control.step;
	return Number(Math.min(control.max, Math.max(control.min, number)).toPrecision(12));
}

/** Whether a control's kept value is one it could hold. */
export function controlValueOk(control: ControlSpec, value: Value): boolean {
	return control.kind === "checkbox" ? typeof value === "boolean" : typeof value === "number" && value >= control.min && value <= control.max;
}

/** Whether a field's answer is right: numbers within tol, text trimmed and regardless of case, choices exact. */
export function gradeField(field: Field, value: Value): boolean {
	if (field.tag === "checkbox") return value === (field.answer === true);
	if (field.tag === "number" || field.tag === "slider") {
		const answer = numberOf(field.answer ?? null);
		const given = numberOf(value);
		const tol = field.tol ?? 0;
		return answer !== null && given !== null && Math.abs(given - answer) <= tol;
	}
	if (field.tag === "input") {
		return stringOf(value).trim().toLowerCase() === stringOf(field.answer ?? "").trim().toLowerCase();
	}
	return stringOf(value) === stringOf(field.answer ?? "");
}

/** Whether a required field holds a valid value: text that isn't blank, and for a number a finite one. */
function filled(field: Field, value: Value | undefined): boolean {
	if (field.tag === "checkbox") return value === true;
	if (field.tag === "slider") return true;
	const text = stringOf(value ?? "").trim();
	if (text === "") return false;
	return field.tag !== "number" || Number.isFinite(Number(text));
}

/** Whether every required field of a form holds a valid value, so it may be submitted. */
export function formReady(spec: FormSpec, values: Record<string, Value>): boolean {
	return spec.fields.every((field) => !field.required || filled(field, values[field.key]));
}

/** How each graded field of a form did, by its key. */
export function gradeForm(spec: FormSpec, values: Record<string, Value>): Record<string, boolean> {
	const graded: Record<string, boolean> = {};
	for (const field of spec.fields) {
		if (field.graded) graded[field.key] = gradeField(field, values[field.key] ?? "");
	}
	return graded;
}

/** A form's answers as readable Markdown: its title, a field table and the score. */
export function formSummary(spec: FormSpec, submitted: { values: Record<string, Value>; graded: Record<string, boolean> }): string {
	/** Markdown table cells wrap badly: | and line breaks are stood in for. */
	const cell = (text: Value) => stringOf(text).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
	const head = spec.title ? `${spec.title} (form ${spec.id})` : `Form ${spec.id}`;
	if (spec.fields.length === 0) return head;
	const rows = spec.fields.map((field) => {
		const answer = cell(submitted.values[field.key] ?? "");
		const mark = field.graded ? (submitted.graded[field.key] ? " ✓" : " ✗") : "";
		return `| ${cell(field.label ?? field.name)} | ${answer === "" ? "—" : answer}${mark} |`;
	});
	const right = spec.fields.filter((field) => field.graded && submitted.graded[field.key]).length;
	const total = spec.fields.filter((field) => field.graded).length;
	return [head, "", "| Field | Answer |", "| --- | --- |", ...rows, "", `Score: ${right} / ${total}`].join("\n");
}
