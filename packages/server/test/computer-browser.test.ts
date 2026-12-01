import { describe, expect, it, vi } from "vitest";
import { type Computer, PimBrowser } from "../src/computer-browser";

describe("browser ownership", () => {
	it("rejects every mutating tool cleanly before touching the browser, while reads remain available", async () => {
		let controlled = true;
		const computer: Computer = {
			paired: () => true,
			status: () => ({ state: "online" }),
			assertControl: async () => { if (controlled) throw new Error("browser_user_controlled The person is using this browser. Wait until they hand back control."); },
			browserStatus: async () => ({ available: true, running: false }),
			connectBrowser: vi.fn(async () => { throw new Error("must not connect"); }),
			stopBrowser: async () => {},
			fs: { mkdir: async () => {} },
			localPath: async (path) => path,
		};
		const browser = new PimBrowser(computer, { get: () => null, set: () => {} });
		for (const action of [() => browser.visit("chat", "https://example.com"), () => browser.click("chat", 1), () => browser.type("chat", 1, "x", false), () => browser.hover("chat", 1), () => browser.answerDialog("chat", true), () => browser.upload("chat", 1, ["/workspace/file"]), () => browser.close("chat")]) {
			await expect(action()).rejects.toThrow(/browser_user_controlled.*hand back/);
		}
		expect(await browser.read("chat")).toBeNull();
		expect(computer.connectBrowser).not.toHaveBeenCalled();
		controlled = false;
		await expect(browser.close("chat")).resolves.toBeUndefined();
		await browser.quit();
	});
});

it("reads the authenticated page left by the person after hand back", async () => {
	const { default: puppeteer } = await import("@cloudflare/puppeteer");
	const { EventEmitter } = await import("node:events");
	let signedIn = false;
	let controlled = false;
	const session = Object.assign(new EventEmitter(), { send: vi.fn(async () => ({})), detach: async () => {} });
	const target = { _targetId: "page1", type: () => "page", page: async () => page, createCDPSession: async () => session };
	const page = Object.assign(new EventEmitter(), {
		isClosed: () => false, target: () => target, _client: () => session,
		url: () => "https://example.com/account", title: async () => "Account",
		evaluate: async () => ({ text: signedIn ? "Signed in as Ada" : "Please sign in", truncated: false, next: 1 }),
	});
	const native = Object.assign(new EventEmitter(), { connected: true, target: () => target, targets: () => [target], userAgent: async () => "Chrome", disconnect: async () => {} });
	const connect = vi.spyOn(puppeteer, "connect").mockResolvedValue(native as never);
	const meta = new Map<string, string>([["browser_windows", JSON.stringify({ chat: { target: "page1", url: page.url(), title: "Account", usedAt: 1 } })]]);
	const computer: Computer = {
		paired: () => true, status: () => ({ state: "online" }),
		assertControl: async () => { if (controlled) throw new Error("browser_user_controlled"); },
		browserStatus: async () => ({ available: true, running: true }),
		connectBrowser: async () => ({ send: () => {}, close: () => {} }),
		stopBrowser: async () => {}, fs: { mkdir: async () => {} }, localPath: async (path) => path,
	};
	const browser = new PimBrowser(computer, { get: (key) => meta.get(key) ?? null, set: (key, value) => { if (value === null) meta.delete(key); else meta.set(key, value); } });
	try {
		expect((await browser.read("chat"))?.text).toBe("Please sign in");
		controlled = true;
		await expect(browser.visit("chat", "https://example.com/logout")).rejects.toThrow("browser_user_controlled");
		signedIn = true;
		controlled = false;
		expect((await browser.read("chat"))?.text).toBe("Signed in as Ada");
		expect(connect).toHaveBeenCalledTimes(1);
	} finally {
		await browser.quit();
		connect.mockRestore();
	}
});
