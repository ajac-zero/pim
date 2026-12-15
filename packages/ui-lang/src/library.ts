/**
 * The OpenUI Lang library of the catalog, with no renderers: what the parser
 * checks a block against on the server and in the web app, and what the
 * model's reference is drawn from. The web app builds its own library from
 * the same schemas with its renderers added (@openuidev/react-lang).
 *
 * The library and parser are made on first use, not when the module loads:
 * building them is real work (schema compilation), and a module must be
 * loadable in a Cloudflare Worker, whose global scope allows no such work
 * at evaluation time — only inside a request, where they are first needed.
 */

import { createLibrary, createParser, createStreamingParser, defineComponent } from "@openuidev/lang-core";
import type { ParseResult } from "@openuidev/lang-core";
import { COMPONENT_SPECS, copyAction } from "./catalog";
import { componentPropsZod, type OpenUiComponentManifest } from "./components";

/** A component with no drawing of its own: the parser's library never renders. */
const undrawn = () => null;

let libraryCache: ReturnType<typeof createLibrary> | null = null;
let schemaCache: ReturnType<ReturnType<typeof createLibrary>["toJSONSchema"]> | null = null;
let parserCache: ReturnType<typeof createParser> | null = null;

/** The library a ```ui block is parsed against: the catalog's components and the Copy action, rooted at Stack. Made on first use (see above). */
export function uiLibrary() {
	if (libraryCache === null) {
		libraryCache = createLibrary({
			components: COMPONENT_SPECS.map((spec) =>
				defineComponent({ name: spec.name, description: spec.description, props: spec.props, component: undrawn }),
			),
			actions: [copyAction],
			root: "Stack",
		});
	}
	return libraryCache;
}

/** The library's JSON Schema, made once with it. */
function uiSchema() {
	if (schemaCache === null) schemaCache = uiLibrary().toJSONSchema();
	return schemaCache;
}

/** The parser of a whole block, made on first use. */
export function uiParser() {
	if (parserCache === null) parserCache = createParser(uiSchema(), uiLibrary().root);
	return parserCache;
}

/**
 * A parser for a whole `.openui` file: the catalog plus the given custom
 * components, undrawn. Made on each call, when a file is checked or opened,
 * never at module load (see the module note). A chat block never uses this:
 * it is parsed against the catalog alone, so custom components stay out of
 * every chat's prompt and parser.
 */
export function createOpenUiParser(manifests: readonly OpenUiComponentManifest[] = []) {
	const library = createLibrary({
		components: [
			...COMPONENT_SPECS.map((spec) => defineComponent({ name: spec.name, description: spec.description, props: spec.props, component: undrawn })),
			...manifests.map((manifest) => defineComponent({ name: manifest.name, description: manifest.description, props: componentPropsZod(manifest), component: undrawn })),
		],
		actions: [copyAction],
		root: "Stack",
	});
	return createParser(library.toJSONSchema(), library.root);
}

/** A streaming parser of one block: feed it the source as it arrives, read its latest result. */
export type UiStreamParser = {
	/** Sets the whole text so far and returns the latest parse; diffs against what it was fed. */
	set(source: string, complete?: boolean): ParseResult;
};

/** A streaming parser for one ```ui block, as it arrives token by token. */
export function createUiStreamParser(): UiStreamParser {
	return createStreamingParser(uiSchema(), uiLibrary().root);
}
