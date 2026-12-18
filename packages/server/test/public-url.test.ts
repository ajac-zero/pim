import { afterEach, describe, expect, test } from "vitest";
import { bindFetch, publicUrl } from "../src/agent-tools.ts";

const origDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

function mockUserAgent(ua: string) {
	Object.defineProperty(globalThis, "navigator", {
		value: { userAgent: ua },
		configurable: true,
		writable: true,
	});
}

afterEach(() => {
	if (origDescriptor) Object.defineProperty(globalThis, "navigator", origDescriptor);
	else Reflect.deleteProperty(globalThis, "navigator");
});

describe("publicUrl", () => {
	test("allows public hostnames resolved via lookupHost on Node", async () => {
		const url = await publicUrl("https://mcp.cloudflare.com/mcp", async () => ["104.18.0.1"]);
		expect(url.href).toBe("https://mcp.cloudflare.com/mcp");
	});

	test("rejects hostnames that resolve to private addresses on Node", async () => {
		await expect(publicUrl("https://rebind.example.com/", async () => ["127.0.0.1"])).rejects.toThrow("not on the public internet");
		await expect(publicUrl("https://rebind.example.com/", async () => ["169.254.169.254"])).rejects.toThrow("not on the public internet");
		await expect(publicUrl("https://rebind.example.com/", async () => ["::1"])).rejects.toThrow("not on the public internet");
	});

	test("rejects private IP literals and local hostnames on every runtime", async () => {
		for (const ua of ["Node.js/22", "Cloudflare-Workers"]) {
			mockUserAgent(ua);
			await expect(publicUrl("http://127.0.0.1/")).rejects.toThrow("not on the public internet");
			await expect(publicUrl("http://169.254.169.254/latest/meta-data/")).rejects.toThrow("not on the public internet");
			await expect(publicUrl("http://[::1]/")).rejects.toThrow("not on the public internet");
			await expect(publicUrl("http://localhost:8080/")).rejects.toThrow("not on the public internet");
			await expect(publicUrl("https://api.localhost/")).rejects.toThrow("not on the public internet");
			await expect(publicUrl("https://metadata.google.internal/")).rejects.toThrow("not on the public internet");
			await expect(publicUrl("https://printer.local/")).rejects.toThrow("not on the public internet");
		}
	});

	test("allows public hostnames on Cloudflare Workers without userland DNS", async () => {
		mockUserAgent("Cloudflare-Workers");
		const url = await publicUrl("https://mcp.cloudflare.com/mcp");
		expect(url.href).toBe("https://mcp.cloudflare.com/mcp");
	});

	test("still uses explicit lookupHost on Cloudflare Workers when provided", async () => {
		mockUserAgent("Cloudflare-Workers");
		await expect(publicUrl("https://mcp.cloudflare.com/mcp", async () => ["10.0.0.1"])).rejects.toThrow("not on the public internet");
	});

	test("rejects non-http protocols and embedded credentials", async () => {
		mockUserAgent("Cloudflare-Workers");
		await expect(publicUrl("file:///etc/passwd")).rejects.toThrow("Only http and https");
		await expect(publicUrl("https://user:pass@example.com/")).rejects.toThrow("credentials");
	});
});

describe("bindFetch", () => {
	test("does not pass receiver object as this when called as a property method", async () => {
		let seenThis: unknown = "unset";
		const strictFetch = function (this: unknown) {
			seenThis = this;
			if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
			return Promise.resolve(new Response("ok"));
		} as unknown as typeof fetch;

		const holder = { fetch: bindFetch(strictFetch) };
		const res = await holder.fetch("https://example.com");
		expect(await res.text()).toBe("ok");
		expect(seenThis).toBeUndefined();
	});
});
