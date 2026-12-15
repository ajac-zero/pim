/**
 * The OpenUI Lang library of the catalog, with no renderers: what the parser
 * checks a block against on the server and in the web app, and what the
 * model's reference is drawn from. The web app builds its own library from
 * the same schemas with its renderers added (@openuidev/react-lang).
 */

import { createLibrary, createParser, createStreamingParser, defineComponent } from "@openuidev/lang-core";
import type { ParseResult } from "@openuidev/lang-core";
import { COMPONENT_SPECS, copyAction } from "./catalog";

/** A component with no drawing of its own: the parser's library never renders. */
const undrawn = () => null;

/** The library a ```ui block is parsed against: the catalog's components and the Copy action, rooted at Stack. */
export const uiLibrary = createLibrary({
	components: COMPONENT_SPECS.map((spec) =>
		defineComponent({ name: spec.name, description: spec.description, props: spec.props, component: undrawn }),
	),
	actions: [copyAction],
	root: "Stack",
});

/** The parser of a whole block. */
export const uiParser = createParser(uiLibrary.toJSONSchema(), uiLibrary.root);

/** A streaming parser of one block: feed it the source as it arrives, read its latest result. */
export type UiStreamParser = {
	/** Sets the whole text so far and returns the latest parse; diffs against what it was fed. */
	set(source: string, complete?: boolean): ParseResult;
};

/** A streaming parser for one ```ui block, as it arrives token by token. */
export function createUiStreamParser(): UiStreamParser {
	return createStreamingParser(uiLibrary.toJSONSchema(), uiLibrary.root);
}
