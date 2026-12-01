import { createServer, request } from "node:http";
import { connect } from "node:net";
import { afterEach, expect, it } from "vitest";
import { isPublicAddress, resolveTarget, startEgressProxy } from "../egress-proxy.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const blocked = ["127.0.0.1", "10.0.0.1", "172.16.1.1", "192.168.1.1", "169.254.169.254", "::1", "fc00::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "0.0.0.0", "100.64.0.1", "224.0.0.1"];
it.each(blocked)("blocks direct and private DNS targets %s", async (ip) => {
	expect(isPublicAddress(ip)).toBe(false);
	await expect(resolveTarget(ip)).rejects.toThrow("denied");
	await expect(resolveTarget("rebind.invalid", { lookup: async () => ["8.8.8.8", ip] })).rejects.toThrow("denied");
});
it("accepts public unicast and rejects invalid or empty answers", async () => {
	for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(await resolveTarget(ip)).toBe(ip);
	await expect(resolveTarget("empty.invalid", { lookup: async () => [] })).rejects.toThrow();
	await expect(resolveTarget("bad.invalid", { lookup: async () => ["invalid"] })).rejects.toThrow();
});
function httpProxy(url: string, target: string): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => { const r = request(url, { path: target }, (res) => { let body = ""; res.on("data", (b) => body += b); res.on("end", () => resolve({ status: res.statusCode!, body })); }); r.on("error", reject); r.end(); });
}
function tunnel(url: string, authority: string, payload = ""): Promise<string> {
	const proxy = new URL(url);
	return new Promise((resolve, reject) => {
		const s = connect(Number(proxy.port), proxy.hostname, () => s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n${payload}`));
		let response = "";
		s.on("data", (b) => { response += b; if (response.startsWith("HTTP/1.1 403") || response.includes("pinned.invalid")) { s.destroy(); resolve(response); } });
		s.on("error", reject); s.on("end", () => resolve(response));
	});
}
it("HTTP and CONNECT reject forbidden literal and DNS targets on the wire", async () => {
	const proxy = await startEgressProxy({ lookup: async () => ["10.0.0.1"] }); cleanup.push(() => proxy.close());
	for (const ip of [...blocked, "private.invalid"]) {
		const host = ip.includes(":") ? `[${ip}]` : ip;
		expect((await httpProxy(proxy.url, `http://${host}/`)).status).toBe(403);
		expect(await tunnel(proxy.url, `${host}:443`)).toContain("403 Forbidden");
	}
});
it("HTTP and CONNECT pin an explicitly permitted local test target and preserve Host", async () => {
	const server = createServer((req, res) => res.end(req.headers.host));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	cleanup.push(() => new Promise<void>((r) => server.close(() => r())));
	const port = (server.address() as { port: number }).port;
	let lookups = 0;
	const proxy = await startEgressProxy({ permit: (ip) => ip === "127.0.0.1", lookup: async () => { lookups++; return ["127.0.0.1"]; } }); cleanup.push(() => proxy.close());
	expect(await httpProxy(proxy.url, `http://pinned.invalid:${port}/`)).toEqual({ status: 200, body: `pinned.invalid:${port}` });
	const response = await tunnel(proxy.url, `pinned.invalid:${port}`, `GET / HTTP/1.1\r\nHost: pinned.invalid\r\nConnection: close\r\n\r\n`);
	expect(response).toContain("200 Connection Established"); expect(response).toContain("pinned.invalid"); expect(lookups).toBe(2);
});
