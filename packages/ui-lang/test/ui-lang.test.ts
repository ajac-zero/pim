import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	CATALOG,
	CATALOG_VERSION,
	checkUiState,
	compile,
	createUiStreamParser,
	formSummary,
	gradeField,
	httpUrlOf,
	initialUiState,
	numberOf,
	splitUiResponse,
	stringOf,
	uiBlockId,
	uiBlockIds,
	uiBlockReference,
	uiFences,
	UI_EXAMPLE,
	uiParser,
	uiResponseOf,
	uiTurn,
} from "../src/index";

/** A $variable slider program, as a model writes a live calculator. */
const CALCULATOR = [
	"$seats = 8",
	'sld = Slider("seats", "Seats", 1, 50, $seats, 1, "seats")',
	'lab = Text($seats + " seats cost $" + $seats * 29 + " a month")',
	"root = Stack([sld, lab])",
].join("\n");

describe("compiling a ui block", () => {
	it("compiles the example: its form, fields, answers and tolerances", () => {
		const program = compile(UI_EXAMPLE);
		expect(program.valid).toBe(true);
		expect(program.version).toBe(CATALOG_VERSION);
		expect(program.hasRoot).toBe(true);
		expect(program.diagnostics).toEqual([]);
		const form = program.forms.knn;
		expect(form?.title).toBe("Quiz");
		expect(form?.fields.map((field) => field.key)).toEqual(["knn.d1", "knn.d2", "knn.pred"]);
		expect(form?.fields[0]).toMatchObject({ tag: "number", answer: 5, tol: 0.01, explain: "(2-1)²+(3-1)²", required: true });
		expect(form?.fields[1]).toMatchObject({ answer: 13, tol: 0.01 });
		expect(form?.fields[2]).toMatchObject({ tag: "select", answer: "A", graded: true });
		expect(program.stateKeys).toEqual(["knn.d1", "knn.d2", "knn.pred"]);
	});

	it("keeps answers and tolerances out of the fallback, which still reads as the quiz", () => {
		const fallback = compile(UI_EXAMPLE).fallbackMarkdown;
		expect(fallback).toContain("Quiz (form knn)");
		expect(fallback).toContain("Predicted label");
		expect(fallback).toContain("(1, 1)");
		expect(fallback).not.toContain("0.01");
		expect(fallback).not.toContain("(2-1)²");
	});

	it("names $state, standalone controls and their starting values", () => {
		const program = compile(CALCULATOR);
		expect(program.valid).toBe(true);
		expect(program.stateKeys).toContain("$seats");
		expect(program.stateKeys).toContain("seats");
		expect(program.initial.$seats).toBe(8);
		expect(program.controls.seats).toEqual({ kind: "slider", min: 1, max: 50, step: 1 });
	});

	it("reports an unknown component and a missing required prop as errors to fix", () => {
		const unknown = compile('root = Stack([Gauge("x")])');
		expect(unknown.diagnostics.some((d) => d.code === "unknown-component")).toBe(true);
		const missing = compile('n = NumberInput()\nroot = Stack([n])');
		expect(missing.diagnostics.some((d) => d.code === "missing-required")).toBe(true);
	});

	it("degrades a legacy v2 block without a root and without throwing", () => {
		const legacy = '<form id="x" onSubmit={[issueNewTurn(formSummary("x"))]}><number name="a" answer={5}/></form>';
		const program = compile(legacy);
		expect(program.hasRoot).toBe(false);
		expect(program.valid).toBe(false);
		expect(program.fallbackMarkdown).toBe("");
		expect(program.forms).toEqual({});
	});

	it("parses a block progressively through the streaming parser", () => {
		const stream = createUiStreamParser();
		expect(stream.set('t = Title("He').root).toBeNull();
		const done = stream.set('t = Title("Hello")\nroot = Stack([t])\n', true);
		expect(done.root?.typeName).toBe("Stack");
		expect(done.meta.errors).toEqual([]);
	});

	it("has a parser library rooted at Stack with every catalog component", () => {
		const result = uiParser().parse(UI_EXAMPLE);
		expect(result.root?.typeName).toBe("Stack");
		expect(Object.keys(CATALOG).length).toBeGreaterThanOrEqual(20);
	});
});

describe("the model's reference", () => {
	it("names every component and action, shows the example, and stays no longer than the old v2 reference", () => {
		const reference = uiBlockReference();
		for (const name of Object.keys(CATALOG)) expect(reference).toContain(name);
		for (const action of ["@ToAssistant", "@OpenUrl", "@Copy", "@Set", "@Reset"]) expect(reference).toContain(action);
		expect(reference).toContain(UI_EXAMPLE);
		// The v2 reference this replaced was 5049 characters.
		expect(reference.length).toBeLessThanOrEqual(5049);
	});
});

describe("grading", () => {
	const program = compile(UI_EXAMPLE);
	const fields = program.forms.knn?.fields ?? [];

	it("grades numbers within tol, and exact otherwise", () => {
		const d1 = fields[0]!;
		expect(gradeField(d1, "5")).toBe(true);
		expect(gradeField(d1, "5.009")).toBe(true);
		expect(gradeField(d1, 5.02)).toBe(false);
		expect(gradeField(d1, "soon")).toBe(false);
		const exact = { ...d1, tol: undefined };
		expect(gradeField(exact, "5.0")).toBe(true);
		expect(gradeField(exact, "5.1")).toBe(false);
	});

	it("grades text trimmed and regardless of case, and choices exactly", () => {
		const input = { key: "f.a", form: "f", name: "a", label: null, tag: "input" as const, required: true, graded: true, answer: "Paris" };
		expect(gradeField(input, "  paris ")).toBe(true);
		expect(gradeField(input, "Lyon")).toBe(false);
		const pred = fields[2]!;
		expect(gradeField(pred, "A")).toBe(true);
		expect(gradeField(pred, "a")).toBe(false);
	});

	it("grades a checkbox against whether it should be ticked", () => {
		const box = { key: "f.ok", form: "f", name: "ok", label: null, tag: "checkbox" as const, required: true, graded: true, answer: true };
		expect(gradeField(box, true)).toBe(true);
		expect(gradeField(box, false)).toBe(false);
	});

	it("summarises a submitted form with its score", () => {
		const summary = formSummary(program.forms.knn!, {
			values: { "knn.d1": "4", "knn.d2": "13", "knn.pred": "B" },
			graded: { "knn.d1": false, "knn.d2": true, "knn.pred": false },
		});
		expect(summary).toContain("| d to (1, 1) | 4 ✗ |");
		expect(summary).toContain("Score: 1 / 3");
	});
});

describe("state keeping", () => {
	it("accepts a draft of the example and refuses what the block has no state for", () => {
		const program = compile(UI_EXAMPLE);
		expect(checkUiState(program, { values: { "knn.d1": "5" }, revealed: {}, submitted: {} }).ok).toBe(true);
		expect(checkUiState(program, { values: { bogus: "1" } }).ok).toBe(false);
		expect(checkUiState(program, { values: { "knn.d1": "x".repeat(2001) } }).ok).toBe(false);
		expect(checkUiState(program, { revealed: { nope: true } }).ok).toBe(false);
	});

	it("checks a slider's kept value against its range, and a checkbox's against true or false", () => {
		const program = compile(CALCULATOR);
		expect(checkUiState(program, { values: { $seats: 12, seats: 12 } }).ok).toBe(true);
		expect(checkUiState(program, { values: { seats: 99 } }).ok).toBe(false);
		expect(checkUiState(program, { values: { $seats: "many" } }).ok).toBe(false);
	});

	it("accepts a submitted form's values and marks, and refuses other fields", () => {
		const program = compile(UI_EXAMPLE);
		const good = {
			values: { "knn.d1": "5" },
			revealed: { knn: true },
			submitted: { knn: { values: { "knn.d1": "5" }, graded: { "knn.d1": true } } },
		};
		expect(checkUiState(program, good).ok).toBe(true);
		const bad = structuredClone(good) as typeof good;
		(bad.submitted.knn.values as Record<string, string>)["knn.nope"] = "1";
		expect(checkUiState(program, bad).ok).toBe(false);
	});

	it("starts from empty state", () => {
		expect(initialUiState()).toEqual({ values: {}, revealed: {}, submitted: {} });
	});
});

describe("the turn a form sends", () => {
	it("round-trips through its trailer, context and other state included", () => {
		const turn = uiTurn("Quiz submitted\n\nScore: 1 / 1", {
			block: "knn",
			messageId: "m1",
			values: { "knn.d1": "5" },
			graded: { "knn.d1": true },
			state: { $seats: 12 },
			context: { attempt: 2 },
		});
		expect(uiResponseOf(turn)).toMatchObject({
			block: "knn",
			values: { "knn.d1": "5" },
			graded: { "knn.d1": true },
			state: { $seats: 12 },
			context: { attempt: 2 },
		});
		const split = splitUiResponse(turn);
		expect(split?.readable).toBe("Quiz submitted\n\nScore: 1 / 1");
		expect(split?.readable).not.toContain("ui-response");
	});

	it("reads a trailer that only looks like one as none", () => {
		expect(uiResponseOf("hello\n\n```ui-response\nnot json\n```")).toBeNull();
		expect(uiResponseOf("no trailer at all")).toBeNull();
	});
});

describe("fences and block ids", () => {
	it("finds closed and open fences, ignoring fences inside other fences", () => {
		const text = "before\n\n```md\n```ui\nnot a block\n```\n\n```ui\nroot = Stack([])\n```\n\n```ui\nroot = Stack([";
		const fences = uiFences(text);
		expect(fences).toHaveLength(2);
		expect(fences[0]?.open).toBe(false);
		expect(fences[1]?.open).toBe(true);
	});

	it("names two blocks of one source apart, the first by its hash alone", () => {
		const ids = uiBlockIds([UI_EXAMPLE, UI_EXAMPLE, CALCULATOR]);
		expect(ids[0]).toBe(uiBlockId(UI_EXAMPLE));
		expect(ids[1]).toBe(`${uiBlockId(UI_EXAMPLE)}-1`);
		expect(ids[2]).toBe(uiBlockId(CALCULATOR));
	});
});

describe("addresses a block may open", () => {
	it("allows only http and https host addresses", () => {
		expect(httpUrlOf("https://example.com/docs?a=1#top")).toBe("https://example.com/docs?a=1#top");
		expect(httpUrlOf("http://example.com")).toBe("http://example.com/");
		expect(httpUrlOf("javascript:alert(1)")).toBeNull();
		expect(httpUrlOf("data:text/html,hi")).toBeNull();
		expect(httpUrlOf("/relative/path")).toBeNull();
		expect(httpUrlOf("java\tscript:alert(1)")).toBeNull();
		expect(httpUrlOf("https://user:pass@example.com")).toBeNull();
	});
});

describe("values as text and numbers", () => {
	it("stringifies and parses as the old language did", () => {
		expect(stringOf(null)).toBe("");
		expect(stringOf(true)).toBe("true");
		expect(stringOf(2.5)).toBe("2.5");
		expect(stringOf(["a", 1])).toBe("a, 1");
		expect(numberOf(" 12 ")).toBe(12);
		expect(numberOf("1e999")).toBeNull();
		expect(numberOf(true)).toBe(1);
		expect(numberOf(null)).toBeNull();
	});
});

describe("the ui examples in the docs", () => {
	it("compiles every ```ui block in docs/reference.md cleanly", () => {
		// The path as the scope graph reads it: docs/reference.md is data this package's tests read.
		const docs = readFileSync(new URL("../../../docs/reference.md", import.meta.url), "utf8");
		const examples = [...docs.matchAll(/```ui\n([\s\S]*?)\n```/g)].map((match) => match[1] as string);
		expect(examples.length).toBeGreaterThanOrEqual(2);
		for (const example of examples) {
			const program = compile(example);
			expect(program.diagnostics).toEqual([]);
			expect(program.valid).toBe(true);
		}
	});
});

describe("catalog positional signatures", () => {
	it("matches every component signature parameter list to its schema keys in exact order", () => {
		for (const spec of Object.values(CATALOG)) {
			const match = spec.signature.match(/\(([^)]*)\)/);
			const sigArgs = match
				? match[1]
						.split(",")
						.map((part) => part.trim().split(":")[0]!.replace(/\?$/, ""))
						.filter(Boolean)
				: [];
			const shape = (spec.props as unknown as { shape: Record<string, unknown> }).shape;
			expect(sigArgs, spec.name).toEqual(Object.keys(shape));
		}
	});
});
