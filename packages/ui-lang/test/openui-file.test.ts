import { describe, expect, it } from "vitest";
import {
	actionPropOf,
	actionPropsOf,
	componentManifestPathOf,
	componentPropsZod,
	createOpenUiParser,
	isInShareScope,
	isOpenUiPath,
	jsonSchemaToZod,
	normalizeWorkspacePath,
	openUiShouldReload,
	parseComponentManifest,
	shareModeAllows,
	shareModeOf,
	shareRootsOf,
	validateComponentManifest,
} from "../src/index";

const MANIFEST = {
	name: "Gauge",
	description: "Shows a value as a gauge.",
	props: {
		type: "object",
		properties: {
			label: { type: "string" },
			value: { type: "number" },
			onSelect: { "x-action": true },
		},
		required: ["label", "value"],
	},
	events: [{ name: "select", description: "The person picked a band." }],
	defaultHeight: 180,
};

describe("workspace paths for .openui files", () => {
	it("accepts canonical paths under /workspace and refuses ways out of it", () => {
		expect(normalizeWorkspacePath("/workspace/data.json")).toBe("/workspace/data.json");
		expect(normalizeWorkspacePath("/workspace")).toBeNull();
		expect(normalizeWorkspacePath("/etc/passwd")).toBeNull();
		expect(normalizeWorkspacePath("/workspace/../secret.txt")).toBeNull();
		expect(normalizeWorkspacePath("/workspace/a/../b.txt")).toBeNull();
		expect(normalizeWorkspacePath("/workspace//a.txt")).toBeNull();
		expect(normalizeWorkspacePath("/workspace/a.txt/")).toBeNull();
		expect(normalizeWorkspacePath("workspace/a.txt")).toBeNull();
		expect(normalizeWorkspacePath("/workspace/a\\b.txt")).toBeNull();
		expect(normalizeWorkspacePath(42)).toBeNull();
	});

	it("names .openui files", () => {
		expect(isOpenUiPath("/workspace/board.openui")).toBe(true);
		expect(isOpenUiPath("/workspace/board.openui.txt")).toBe(false);
		expect(isOpenUiPath("/workspace/board.txt")).toBe(false);
	});

	it("scopes a share to the file's folder plus named roots, and nothing else", () => {
		const roots = shareRootsOf("/workspace/boards/today.openui", ["/workspace/components", "/etc", 9]);
		expect(roots).toEqual(["/workspace/boards", "/workspace/components"]);
		expect(shareRootsOf("/workspace/top.openui")).toEqual(["/workspace"]);
		expect(isInShareScope("/workspace/boards/today.openui", "/workspace/boards/today.openui", roots)).toBe(true);
		expect(isInShareScope("/workspace/boards/data.json", "/workspace/boards/today.openui", roots)).toBe(true);
		expect(isInShareScope("/workspace/components/Gauge/index.html", "/workspace/boards/today.openui", roots)).toBe(true);
		expect(isInShareScope("/workspace/private/notes.md", "/workspace/boards/today.openui", roots)).toBe(false);
		expect(isInShareScope("/workspace/../private/notes.md", "/workspace/boards/today.openui", roots)).toBe(false);
		expect(isInShareScope("/etc/passwd", "/workspace/boards/today.openui", roots)).toBe(false);
	});
});

describe("share modes", () => {
	it("view allows nothing, interactive allows local state only", () => {
		for (const action of ["toAssistant", "mutation", "state"] as const) {
			expect(shareModeAllows("view", action)).toBe(false);
		}
		expect(shareModeAllows("interactive", "state")).toBe(true);
		expect(shareModeAllows("interactive", "toAssistant")).toBe(false);
		expect(shareModeAllows("interactive", "mutation")).toBe(false);
		expect(shareModeOf("interactive")).toBe("interactive");
		expect(shareModeOf("anything-else")).toBe("view");
		expect(shareModeOf(undefined)).toBe("view");
	});

	it("reloads a canvas when its file or a queried file changes, not otherwise", () => {
		expect(openUiShouldReload("/workspace/a.openui", ["/workspace/d.json"], "/workspace/a.openui")).toBe(true);
		expect(openUiShouldReload("/workspace/a.openui", ["/workspace/d.json"], "/workspace/d.json")).toBe(true);
		expect(openUiShouldReload("/workspace/a.openui", ["/workspace/d.json"], "/workspace/other.json")).toBe(false);
	});
});

describe("custom component manifests", () => {
	it("validates a manifest and names its paths", () => {
		const parsed = parseComponentManifest(JSON.stringify(MANIFEST));
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			expect(parsed.manifest.name).toBe("Gauge");
			expect(parsed.manifest.defaultHeight).toBe(180);
			expect(actionPropOf(parsed.manifest, "select")).toBe("onSelect");
			expect(actionPropsOf(parsed.manifest)).toContain("onSelect");
		}
		expect(componentManifestPathOf("Gauge")).toBe("/workspace/components/Gauge/component.json");
	});

	it("collects every problem in a bad manifest", () => {
		const bad = validateComponentManifest({ name: "gauge", props: { title: "text" }, defaultHeight: 5 });
		expect(bad.ok).toBe(false);
		if (!bad.ok) {
			expect(bad.errors.length).toBeGreaterThanOrEqual(3);
			expect(bad.errors.join(" ")).toContain("capital");
		}
		expect(validateComponentManifest({ ...MANIFEST, name: "Stack" }).ok).toBe(false);
		expect(parseComponentManifest("{nope").ok).toBe(false);
		expect(validateComponentManifest("x").ok).toBe(false);
	});

	it("converts JSON Schema props to Zod: enums, defaults, objects, actions", () => {
		const parsed = parseComponentManifest(JSON.stringify(MANIFEST));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const schema = componentPropsZod(parsed.manifest);
		expect(schema.safeParse({ label: "Load", value: 3 }).success).toBe(true);
		expect(schema.safeParse({ value: 3 }).success).toBe(false);
		expect(schema.safeParse({ label: "Load", value: "3" }).success).toBe(false);
		const level = jsonSchemaToZod({ type: "string", enum: ["low", "high"] });
		expect(level.safeParse("low").success).toBe(true);
		expect(level.safeParse("mid").success).toBe(false);
		const withDefault = jsonSchemaToZod({ type: "number", default: 7 });
		expect(withDefault.parse(undefined)).toBe(7);
		const list = jsonSchemaToZod({ type: "array", items: { type: "string" } });
		expect(list.safeParse(["a"]).success).toBe(true);
		const action = jsonSchemaToZod({ "x-action": true });
		expect(action.safeParse({ type: "continue_conversation" }).success).toBe(true);
	});
});

describe("parsing a .openui file with custom components and queries", () => {
	it("parses Query/Mutation statements and a registered custom component", () => {
		const parsed = parseComponentManifest(JSON.stringify(MANIFEST));
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const parser = createOpenUiParser([parsed.manifest]);
		const source = [
			'data = Query("workspace_read", {path: "/workspace/data.json"}, {value: 0})',
			'saved = Mutation("workspace_write", {path: "/workspace/data.json"})',
			'gauge = Gauge("Load", data.value, @ToAssistant("picked"), saved)',
			'btn = Button("Save", Action([@Run(saved), @Run(data)]))',
			"root = Stack([gauge, btn])",
		].join("\n");
		const result = parser.parse(source);
		expect(result.root?.typeName).toBe("Stack");
	});

	it("refuses a custom component that was not registered", () => {
		const parser = createOpenUiParser([]);
		const result = parser.parse(['gauge = Gauge("Load", 3)', "root = Stack([gauge])"].join("\n"));
		// An unregistered component is dropped from the tree, never drawn.
		expect((result.root?.props as { children?: unknown[] }).children ?? []).toEqual([]);
	});
});
