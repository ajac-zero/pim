/**
 * The globals workerd does not provide that bundled dependencies reach for.
 * `pi-schema` keeps its shared-regex cache in a `WeakRef` map cleaned up by a
 * `FinalizationRegistry`; unguarded, the missing constructor ends the isolate before
 * the first request. The first shims below are deliberately weak: a `WeakRef` that
 * holds its target strongly, and a registry whose cleanup never fires. The cache then
 * keeps its few schema patterns for the isolate's life — the price of loading at all,
 * and a bounded one.
 *
 * The last shim is a `DOMParser` for the AWS SDK's S3 XML responses: workerd bundles
 * the SDK's browser XML parser, which parses with `DOMParser` and walks `Node` trees.
 * The parser below covers what S3 answers with — elements, text, CDATA, attributes and
 * entity references — and nothing more; it is not a general-purpose DOM.
 *
 * This module must be the first import of the entry (`index.ts`): module initialization
 * runs in import order, so the shims stand before any dependency's top level executes.
 */
const globals = globalThis as Record<string, unknown>;

if (typeof globals.FinalizationRegistry !== "function") {
	globals.FinalizationRegistry = class FinalizationRegistry {
		register(): void {}
		unregister(): boolean {
			return true;
		}
	};
}
if (typeof globals.WeakRef !== "function") {
	globals.WeakRef = class WeakRef<T extends object> {
		constructor(private readonly target: T) {}
		deref(): T {
			return this.target;
		}
	};
}

/** One node of the shim's XML tree, in the few terms the SDK's parser walks: kind, name, text and children. */
class ShimXmlNode {
	readonly attributes: { name: string; value: string }[] = [];
	readonly childNodes: ShimXmlNode[] = [];
	textContent = "";

	constructor(
		readonly nodeType: number,
		readonly nodeName: string,
		text = "",
	) {
		this.textContent = text;
	}

	get firstChild(): ShimXmlNode | null {
		return this.childNodes[0] ?? null;
	}
}

const decodeXmlEntities = (text: string): string =>
	text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (whole, entity: string) => {
		if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
		if (entity.startsWith("#")) return String.fromCodePoint(Number(entity.slice(1)));
		return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[entity] ?? whole;
	});

/** Parses one well-formed XML document (the shape S3 answers with) into the shim's tree, or throws on anything it does not follow. */
function parseXmlDocument(xml: string): ShimXmlNode {
	const document = new ShimXmlNode(9, "#document");
	const stack: ShimXmlNode[] = [document];
	let index = 0;
	const text = (raw: string) => {
		if (!raw) return;
		stack.at(-1)!.childNodes.push(new ShimXmlNode(3, "#text", decodeXmlEntities(raw)));
	};
	while (index < xml.length) {
		const open = xml.indexOf("<", index);
		if (open < 0) {
			text(xml.slice(index));
			break;
		}
		text(xml.slice(index, open));
		if (xml.startsWith("<!--", open)) {
			const end = xml.indexOf("-->", open);
			if (end < 0) throw new Error("unterminated comment");
			index = end + 3;
		} else if (xml.startsWith("<![CDATA[", open)) {
			const end = xml.indexOf("]]>", open);
			if (end < 0) throw new Error("unterminated CDATA");
			stack.at(-1)!.childNodes.push(new ShimXmlNode(3, "#text", xml.slice(open + 9, end)));
			index = end + 3;
		} else if (xml.startsWith("<?", open) || xml.startsWith("<!", open)) {
			const end = xml.indexOf(">", open);
			if (end < 0) throw new Error("unterminated declaration");
			index = end + 1;
		} else {
			const end = xml.indexOf(">", open);
			if (end < 0) throw new Error("unterminated tag");
			const inside = xml.slice(open + 1, end).trim();
			if (inside.startsWith("/")) {
				const name = inside.slice(1).trim();
				const node = stack.pop();
				if (!node || node === document || node.nodeName !== name) throw new Error(`mismatched closing tag ${name}`);
				node.textContent = node.childNodes.map((child) => child.textContent).join("");
			} else {
				const selfClosing = inside.endsWith("/");
				const head = (selfClosing ? inside.slice(0, -1) : inside).trim();
				const space = head.search(/\s/);
				const node = new ShimXmlNode(1, space < 0 ? head : head.slice(0, space));
				if (space >= 0) {
					for (const match of head.slice(space).matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attributes.push({ name: match[1]!, value: decodeXmlEntities(match[2] ?? match[3] ?? "") });
				}
				stack.at(-1)!.childNodes.push(node);
				if (!selfClosing) stack.push(node);
			}
			index = end + 1;
		}
	}
	if (stack.length !== 1) throw new Error("unclosed elements");
	const root = document.childNodes.find((node) => node.nodeType === 1);
	if (!root) throw new Error("no document element");
	return document;
}

if (typeof globals.DOMParser !== "function") {
	globals.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_NODE: 9 };
	globals.DOMParser = class DOMParser {
		parseFromString(xml: string): ShimXmlNode & { documentElement: ShimXmlNode; getElementsByTagName: (name: string) => ShimXmlNode[] } {
			let document: ShimXmlNode;
			try {
				document = parseXmlDocument(xml);
			} catch {
				const error = new ShimXmlNode(1, "parsererror");
				document = new ShimXmlNode(9, "#document");
				document.childNodes.push(error);
				return Object.assign(document, { documentElement: error, getElementsByTagName: () => [error] }) as never;
			}
			const root = document.childNodes.find((node) => node.nodeType === 1)!;
			const collect = (node: ShimXmlNode, name: string, into: ShimXmlNode[]): ShimXmlNode[] => {
				if (node.nodeName === name) into.push(node);
				for (const child of node.childNodes) collect(child, name, into);
				return into;
			};
			return Object.assign(document, { documentElement: root, getElementsByTagName: (name: string) => collect(document, name, []) }) as never;
		}
	};
}

export {};
