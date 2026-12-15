import { describe, expect, it } from "vitest";
import { checkUiState, compile, initialUiState, UI_EXAMPLE } from "../src/index";

/** A seeded PRNG, so a failure replays. */
function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

const TOKENS = [
	"root",
	"=",
	"Stack",
	"(",
	")",
	"[",
	"]",
	'", "',
	'"x"',
	"42",
	"$seats",
	"@ToAssistant",
	"Form",
	"NumberInput",
	"answer",
	"\n",
	" ",
	"<form",
	"{",
	"}",
	"\\",
	"\u0000",
	"é",
	"`",
	"```ui",
];

describe("compiling anything a stream might cut", () => {
	it("never throws on random token soup, and whatever it accepts keeps a state the server accepts", () => {
		const random = rng(1234);
		for (let trial = 0; trial < 400; trial++) {
			const length = 1 + Math.floor(random() * 40);
			let source = "";
			for (let i = 0; i < length; i++) source += TOKENS[Math.floor(random() * TOKENS.length)];
			const program = compile(source);
			expect(typeof program.valid).toBe("boolean");
			if (program.valid) {
				expect(checkUiState(program, initialUiState()).ok).toBe(true);
				for (const form of Object.values(program.forms)) {
					for (const field of form.fields) expect(program.stateKeys).toContain(field.key);
				}
			}
		}
	});

	it("never throws on any prefix of the example, as a stream arrives", () => {
		for (let end = 0; end <= UI_EXAMPLE.length; end++) {
			const program = compile(UI_EXAMPLE.slice(0, end));
			if (program.valid) expect(checkUiState(program, initialUiState()).ok).toBe(true);
		}
	});

	it("never throws on single-character mutations of the example", () => {
		const random = rng(99);
		for (let trial = 0; trial < 300; trial++) {
			const at = Math.floor(random() * UI_EXAMPLE.length);
			const mutated = UI_EXAMPLE.slice(0, at) + TOKENS[Math.floor(random() * TOKENS.length)] + UI_EXAMPLE.slice(at + 1);
			expect(() => compile(mutated)).not.toThrow();
		}
	});
});
