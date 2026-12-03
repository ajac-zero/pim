/**
 * How an agent asks for widgets in its reply: a fenced block, ```widget, whose body is one widget name per line, such as `pim.schedule/upcoming`. The server (which
 * says which widgets exist and loads them) and the web app (which draws them) read it the same way.
 */

/** The most widgets one reply shows. */
export const MAX_WIDGETS = 4;

/** A widget block's fence, alone on its lines. */
export const WIDGET_FENCE = /^```widget[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;

/** The names a widget block's body lists, each once, in order. */
export function widgetNamesIn(source: string): string[] {
	return [...new Set(source.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== ""))];
}
