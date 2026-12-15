import { describe, expect, it } from "vitest";
import {
	checkUiState,
	compile,
	MAX_DEPTH,
	MAX_NODES,
	MAX_SOURCE_BYTES,
	MAX_STATE_BYTES,
	MAX_TURN_BYTES,
	turnFits,
	uiTurn,
} from "../src/index";

describe("the sizes a block may reach", () => {
	it("refuses a source over the byte limit", () => {
		const source = `root = Stack([Text("${"a".repeat(MAX_SOURCE_BYTES)}")])`;
		const program = compile(source);
		expect(program.valid).toBe(false);
		expect(program.diagnostics.some((d) => d.code === "too_long_source")).toBe(true);
	});

	it("refuses a tree with too many components", () => {
		const count = MAX_NODES + 50;
		const statements = Array.from({ length: count }, (_, i) => `t${i} = Text("x")`);
		const source = [...statements, `root = Stack([${Array.from({ length: count }, (_, i) => `t${i}`).join(", ")}])`].join("\n");
		const program = compile(source);
		expect(program.diagnostics.some((d) => d.code === "too_many_nodes")).toBe(true);
		expect(program.valid).toBe(false);
	});

	it("refuses a tree nested too deep", () => {
		const statements = ["s0 = Stack([])"];
		for (let i = 1; i <= MAX_DEPTH + 2; i++) statements.push(`s${i} = Stack([s${i - 1}])`);
		const source = [...statements, `root = s${MAX_DEPTH + 2}`].join("\n");
		const program = compile(source);
		expect(program.diagnostics.some((d) => d.code === "too_deep")).toBe(true);
	});

	it("refuses kept state over the byte limit", () => {
		const declarations = Array.from({ length: 120 }, (_, i) => `$v${i} = 0`);
		const source = [...declarations, "root = Stack([])"].join("\n");
		const program = compile(source);
		const values = Object.fromEntries(declarations.map((_, i) => [`$v${i}`, "x".repeat(400)]));
		const checked = checkUiState(program, { values, revealed: {}, submitted: {} });
		expect(checked.ok).toBe(false);
		if (!checked.ok) expect(checked.error).toContain(`at most ${MAX_STATE_BYTES} bytes`);
	});

	it("measures a turn against the byte limit, multibyte included", () => {
		const at = "é".repeat(MAX_TURN_BYTES / 2);
		expect(turnFits(at)).toBe(true);
		expect(turnFits(`${at}x`)).toBe(false);
		const turn = uiTurn("Answers", {
			block: "f",
			values: { "f.a": "y".repeat(MAX_TURN_BYTES) },
			graded: {},
		});
		expect(turnFits(turn)).toBe(false);
	});
});
