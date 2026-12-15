/**
 * The catalog of native components a ```ui block may draw, written in OpenUI
 * Lang (@openuidev/lang-core): each component's props as a Zod schema, whose
 * key order is the positional order the model writes. The same schemas build
 * the parser's library here and the React library in the web app (which adds
 * the renderers), so a block can only draw what is here, and the model's
 * reference (`uiBlockReference`) is generated from this table.
 */

import { action, defineAction } from "@openuidev/lang-core";
import { reactive } from "@openuidev/lang-core/runtime";
import type { $ZodObject } from "zod/v4/core";
import { z } from "zod/v4";

/** The catalog version a ```ui block is checked against. */
export const CATALOG_VERSION = 3;

const gap = z.enum(["none", "sm", "md", "lg"]).optional().describe("Space between things: none, sm, md or lg.");
const tone = z.enum(["default", "muted", "good", "bad", "warn"]).optional().describe("What it means: neutral, quiet, good, bad or a warning.");
const children = z.array(z.any()).optional().describe("The components inside, as a list of references.");
const required = z.boolean().optional().describe("Whether the form can be submitted while empty; default true (false for Checkbox).");
const chartData = z.array(z.any()).describe("Points: numbers, or tables such as [{label: \"Jan\", value: 4}]; x and y name the keys.");

/** One component of the catalog: its schema, what it is for, and its line in the model's reference. */
export type ComponentSpec = {
	name: string;
	description: string;
	/** Its line in `uiBlockReference`, arguments in positional order. */
	signature: string;
	props: $ZodObject;
	/** Props a $variable may bind to: the web library marks these reactive in its own runtime instance. */
	reactiveProps?: readonly string[];
};

/** The answer-checking props a field inside a Form may carry. */
const graded = {
	answerText: z.string().optional().describe("The text it is checked against on submit."),
	answerNumber: z.number().optional().describe("The number it is checked against on submit."),
	tol: z.number().optional().describe("How far a number may be off; default 0, exact."),
	explain: z.string().optional().describe("Shown with the mark when the answer is wrong."),
};

/** The components a ```ui block may use, with their props in positional order. */
export const COMPONENT_SPECS: ComponentSpec[] = [
	{
		name: "Stack",
		description: "Things stacked one under another. The usual root.",
		signature: 'Stack(children?, gap?: "none"|"sm"|"md"|"lg") — things stacked; usually the root',
		props: z.object({ children, gap }),
	},
	{
		name: "Row",
		description: "Things side by side, wrapping as needed.",
		signature: 'Row(children?, gap?: "none"|"sm"|"md"|"lg") — things side by side',
		props: z.object({ children, gap }),
	},
	{
		name: "Card",
		description: "A bordered box.",
		signature: 'Card(children?, title?) — a bordered box with an optional title',
		props: z.object({ children, title: z.string().optional().describe("Shown at the top of the box.") }),
	},
	{
		name: "TabItem",
		description: "One tab of a Tabs: its label and what it holds.",
		signature: "TabItem(label, children?) — one tab: its label and its contents",
		props: z.object({ label: z.string().describe("The tab's label."), children }),
	},
	{
		name: "Tabs",
		description: "Tabbed pages; bind value to a $variable to keep the page in state.",
		signature: "Tabs(tabs, value?, onChange?)— tabbed pages; value is the active index",
		reactiveProps: ["value"],
		props: z.object({
			tabs: z.array(z.any()).describe("The TabItems, in order."),
			value: reactive(z.number().optional()).describe("The active tab's index, bound to a $variable."),
			onChange: action().optional().describe("What choosing a tab does, such as @Set($tab, 1)."),
		}),
	},
	{
		name: "Title",
		description: "A short heading.",
		signature: "Title(text) — a short heading",
		props: z.object({ text: z.string().describe("The heading's text.") }),
	},
	{
		name: "Text",
		description: "A line of text; its value may be a $variable or an expression.",
		signature: "Text(value)— a line of text, may read $state",
		reactiveProps: ["value"],
		props: z.object({ value: reactive(z.string()).describe("The text to show.") }),
	},
	{
		name: "Badge",
		description: "A small label, such as a status.",
		signature: 'Badge(label, tone?: "default"|"muted"|"good"|"bad"|"warn") — a small label',
		props: z.object({ label: z.string().describe("The label's text."), tone }),
	},
	{
		name: "Callout",
		description: "A short note set apart from the rest.",
		signature: 'Callout(text, tone?: "default"|"muted"|"good"|"bad"|"warn") — a note set apart',
		props: z.object({ text: z.string().describe("The note's text."), tone }),
	},
	{
		name: "TableRow",
		description: "One row of a Table: its cells, text or input fields.",
		signature: "TableRow(cells) — one row: text or fields, in order",
		props: z.object({ cells: z.array(z.any()).optional().describe("Each cell: text, a number, or a field component.") }),
	},
	{
		name: "Table",
		description: "A table; cells may hold fields.",
		signature: "Table(headers?, rows?) — a table; rows are TableRows, cells may be fields",
		props: z.object({
			headers: z.array(z.string()).optional().describe("The column titles."),
			rows: z.array(z.any()).optional().describe("The TableRows, in order."),
		}),
	},
	{
		name: "BarChart",
		description: "A bar chart; redraws as $state changes.",
		signature: "BarChart(data, x?, y?, title?) — a bar chart of numbers or tables",
		props: z.object({ data: chartData, x: z.string().optional().describe("The key naming each point."), y: z.string().optional().describe("The key holding each point's number."), title: z.string().optional().describe("What the chart shows.") }),
	},
	{
		name: "LineChart",
		description: "A line chart; redraws as $state changes.",
		signature: "LineChart(data, x?, y?, title?) — a line chart of numbers or tables",
		props: z.object({ data: chartData, x: z.string().optional().describe("The key naming each point."), y: z.string().optional().describe("The key holding each point's number."), title: z.string().optional().describe("What the chart shows.") }),
	},
	{
		name: "PieChart",
		description: "A pie chart; redraws as $state changes.",
		signature: "PieChart(data, x?, y?, title?) — a pie chart of numbers or tables",
		props: z.object({ data: chartData, x: z.string().optional().describe("The key naming each point."), y: z.string().optional().describe("The key holding each point's number."), title: z.string().optional().describe("What the chart shows.") }),
	},
	{
		name: "Form",
		description: "A form: checks each answered field on submit, shows marks, locks, runs onSubmit (a @ToAssistant gets the score and answers appended).",
		signature: 'Form(id, title?, submitLabel?, onSubmit?, children?) — a form; onSubmit is an action such as @ToAssistant("…")',
		props: z.object({
			id: z.string().describe("The form's own id, which names its answers in later turns."),
			title: z.string().optional().describe("What the form is called, in its summary."),
			submitLabel: z.string().optional().describe("The submit button's label; default \"Submit\"."),
			onSubmit: action().optional().describe("What submitting does, such as @ToAssistant(\"Done\")."),
			children,
		}),
	},
	{
		name: "TextInput",
		description: "Text typed in; in a Form with answer, checked trimmed, regardless of case.",
		signature: 'TextInput(name, label?, answer?, explain?, required?, placeholder?, value?)— a text field; answer checks it on submit',
		reactiveProps: ["value"],
		props: z.object({
			name: z.string().describe("The field's (or state's) name."),
			label: z.string().optional().describe("What the field is called."),
			answer: graded.answerText,
			tol: graded.tol,
			explain: graded.explain,
			required,
			placeholder: z.string().optional().describe("A hint shown in the empty field."),
			value: reactive(z.string().optional()).describe("Bound to a $variable outside a form."),
		}),
	},
	{
		name: "NumberInput",
		description: "A number typed in; in a Form with answer/tol, checked on submit.",
		signature: "NumberInput(name, label?, answer?, tol?, explain?, required?, value?)— a number field; answer and tol check it",
		reactiveProps: ["value"],
		props: z.object({
			name: z.string().describe("The field's (or state's) name."),
			label: z.string().optional().describe("What the field is called."),
			answer: graded.answerNumber,
			tol: graded.tol,
			explain: graded.explain,
			required,
			value: reactive(z.union([z.number(), z.string()]).optional()).describe("Bound to a $variable outside a form."),
		}),
	},
	{
		name: "Select",
		description: "A choice; in a Form with answer, checked exactly.",
		signature: "Select(name, label?, options, answer?, explain?, required?, value?)— a choice; answer checks it",
		reactiveProps: ["value"],
		props: z.object({
			name: z.string().describe("The field's (or state's) name."),
			label: z.string().optional().describe("What the field is called."),
			options: z.array(z.string()).describe("The choices, in order."),
			answer: graded.answerText,
			tol: graded.tol,
			explain: graded.explain,
			required,
			value: reactive(z.string().optional()).describe("Bound to a $variable outside a form."),
		}),
	},
	{
		name: "Checkbox",
		description: "A tick box; checked binds $state outside a Form, answer checks it inside.",
		signature: "Checkbox(name, label?, answer?, explain?, required?, checked?)— a tick box; checked binds a $variable",
		reactiveProps: ["checked"],
		props: z.object({
			name: z.string().describe("The field's (or state's) name."),
			label: z.string().optional().describe("What the box is called."),
			answer: z.boolean().optional().describe("Whether it should be ticked, checked on submit."),
			tol: graded.tol,
			explain: graded.explain,
			required: z.boolean().optional().describe("Whether the form can be submitted unticked; default false."),
			checked: reactive(z.boolean().optional()).describe("Bound to a $variable outside a form."),
		}),
	},
	{
		name: "Slider",
		description: "A picked number; value binds $state outside a Form, answer checks it inside.",
		signature: 'Slider(name, label?, min, max, value?, step?, unit?, answer?, tol?, explain?)— picks a number in [min, max]; value binds a $variable',
		reactiveProps: ["value"],
		props: z.object({
			name: z.string().describe("The field's (or state's) name."),
			label: z.string().optional().describe("What the slider is called."),
			min: z.number().describe("The lowest value."),
			max: z.number().describe("The highest value; above min."),
			value: reactive(z.number().optional()).describe("Bound to a $variable, or where it starts."),
			step: z.number().optional().describe("The distance between values; default 1."),
			unit: z.string().optional().describe("Shown after the value, such as \"seats\"."),
			answer: graded.answerNumber,
			tol: graded.tol,
			explain: graded.explain,
		}),
	},
	{
		name: "Button",
		description: "Acts on click: one @step, or Action([...]). Without one, sends its label.",
		signature: 'Button(label, onClick?, variant?) — a button; onClick is @ToAssistant("…"), @OpenUrl("https://…") or @Copy("…")',
		props: z.object({
			label: z.string().describe("The button's text."),
			onClick: action().optional().describe("What clicking does."),
			variant: z.enum(["default", "secondary", "ghost", "destructive"]).optional().describe("How the button looks."),
		}),
	},
	{
		name: "AudioClip",
		description: "An audio clip played in the chat, by label.",
		signature: "AudioClip(src, label?) — plays an audio address, such as a workspace file's",
		props: z.object({
			src: z.string().describe("The audio address: a file in the person's workspace or Pim's own, or an http(s) address."),
			label: z.string().optional().describe("What the clip is called, shown beside its play button."),
		}),
	},
];

/** The catalog by component name. */
export const CATALOG: Record<string, ComponentSpec> = Object.fromEntries(COMPONENT_SPECS.map((spec) => [spec.name, spec]));

/** The custom action a button may run besides the built-in @ToAssistant, @OpenUrl, @Set and @Reset: @Copy(text). */
export const copyAction = defineAction({
	name: "Copy",
	description: "Put text on the clipboard when the person clicks.",
	params: z.object({ text: z.string().describe("The text to copy.") }),
});

/** The actions a block's handlers may run, for the model's reference. */
export const ACTIONS: Record<string, string> = {
	ToAssistant: "@ToAssistant(message, context?): send a turn; a form's score and answers are appended, context rides hidden.",
	OpenUrl: "@OpenUrl(url): open an http or https address in a new tab, after the person confirms it, shown in full. Any other address is refused.",
	Copy: "@Copy(text): put text on the clipboard.",
	Set: "@Set($var, value): set a $variable when the action runs.",
	Reset: "@Reset($var, …): restore $variables to their declared values.",
};

/** A ```ui block the model can copy the shape of, checked by Pim's own tests. */
export const UI_EXAMPLE = [
	'title1 = Title("Nearest point")',
	'd1 = NumberInput("d1", "d to (1, 1)", 5, 0.01, "(2-1)²+(3-1)²")',
	'd2 = NumberInput("d2", "d to (4, 5)", 13, 0.01)',
	'row1 = TableRow(["(1, 1)", "A", d1])',
	'row2 = TableRow(["(4, 5)", "B", d2])',
	'tbl = Table(["Point", "Label", "d²"], [row1, row2])',
	'pred = Select("pred", "Predicted label", ["A", "B"], "A")',
	'form = Form("knn", "Quiz", "Check and send", @ToAssistant("Quiz submitted"), [tbl, pred])',
	"root = Stack([title1, form])",
].join("\n");

/**
 * The model's compact reference to the ```ui language (OpenUI Lang), generated
 * from the catalog so it can't drift: the components with their arguments in
 * order, the actions, and one whole example. Submitting a form grades it,
 * locks it, and sends the @ToAssistant message with the score and answers
 * appended; answers with answer are never shown before that.
 */
export function uiBlockReference(): string {
	const components = COMPONENT_SPECS.map((spec) => `- ${spec.signature}: ${spec.description}`);
	const actions = Object.values(ACTIONS).join(" ");
	return [
		"To draw a small interactive piece in the chat, such as a quiz, checklist or form, put a ```ui block alone on its lines: OpenUI Lang, one statement per line, `name = Component(args)`, arguments positional (? optional, null skips), every name used by `root = Stack([...])`. Strings use double quotes. A $variable (`$seats = 8`) is state the person changes; expressions (+ - * / % == != < > <= >= && || ! ?:, member access, @Count/@Sum/@First) read it and re-work out as it changes, so text and charts follow live. Checked when you send; errors come back to fix. Renders as components, never code; its fallback reads as plain Markdown.",
		`The components (v${CATALOG_VERSION}):`,
		...components,
		`An action prop takes one @step bare, or Action([@steps]) for several, run in order on click or submit. Actions: ${actions} Pim runs them in the app without asking you, so keep them to what the person is doing.`,
		"Example (submitting grades within tol, shows marks, locks, and sends the message with score and answers):",
		UI_EXAMPLE,
	].join("\n");
}
