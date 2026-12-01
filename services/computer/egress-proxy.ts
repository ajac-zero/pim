import { lookup } from "node:dns/promises";
import { createServer, request } from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";

const denied = new BlockList();
for (const [ip, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) denied.addSubnet(ip, bits, "ipv4");
const global = new BlockList();
global.addSubnet("2000::", 3, "ipv6");
for (const [ip, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) denied.addSubnet(ip, bits, "ipv6");

export function isPublicAddress(ip: string): boolean {
	if (ip.includes("%")) return false;
	const family = isIP(ip);
	return family === 4 ? !denied.check(ip, "ipv4") : family === 6 && global.check(ip, "ipv6") && !denied.check(ip, "ipv6");
}

export type ProxyOptions = {
	lookup?: (host: string) => Promise<string[]>;
	/** Explicit IP exceptions for local integration tests; never read from the environment. */
	permit?: (ip: string) => boolean;
	connections?: number;
};

/** Resolve every request, reject mixed public/private answers, then connect by IP. */
export async function resolveTarget(host: string, options: ProxyOptions = {}): Promise<string> {
	host = host.replace(/^\[|\]$/g, "");
	const ips = isIP(host) ? [host] : await (options.lookup ?? (async (name) => (await lookup(name, { all: true })).map((a) => a.address)))(host);
	if (!ips.length || ips.some((ip) => !isIP(ip) || !(isPublicAddress(ip) || options.permit?.(ip)))) throw new Error("Public-only egress denied this destination");
	return ips[0]!;
}

export async function startEgressProxy(options: ProxyOptions = {}): Promise<{ url: string; close(): Promise<void> }> {
	const sockets = new Set<Socket>();
	const server = createServer(async (req, res) => {
		try {
			const url = new URL(req.url!);
			if (url.protocol !== "http:" || url.username || url.password) throw new Error("HTTP proxy requires an http URL");
			const ip = await resolveTarget(url.hostname, options);
			if (req.destroyed) return;
			const headers = { ...req.headers, host: url.host, connection: "close" };
			for (const key of String(req.headers.connection ?? "").split(",").map((s) => s.trim().toLowerCase())) delete headers[key as keyof typeof headers];
			for (const key of Object.keys(headers)) if (key.startsWith("proxy-") || ["connection", "upgrade", "keep-alive", "te", "trailer"].includes(key)) delete headers[key as keyof typeof headers];
			headers.host = url.host;
			const upstream = request({ hostname: ip, port: url.port || 80, method: req.method, path: url.pathname + url.search, headers, agent: false }, (reply) => {
				res.writeHead(reply.statusCode ?? 502, reply.headers);
				reply.pipe(res);
			});
			upstream.setTimeout(30_000, () => upstream.destroy(new Error("Proxy timeout")));
			upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
			res.on("close", () => upstream.destroy());
			req.pipe(upstream);
		} catch { res.writeHead(403).end("Public-only egress denied this request"); }
	});
	server.on("connect", async (req, client, head) => {
		try {
			const authority = /^(\[[^\]]+\]|[^:/?#@]+):([0-9]+)$/.exec(req.url ?? "");
			if (!authority || Number(authority[2]) < 1 || Number(authority[2]) > 65535) throw new Error("Invalid CONNECT port");
			const url = new URL(`http://${req.url}`);
			if (!authority[2] || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid CONNECT authority");
			const ip = await resolveTarget(url.hostname, options);
			if (client.destroyed) return;
			const upstream = connect({ host: ip, port: Number(authority[2]) });
			sockets.add(upstream);
			upstream.on("close", () => sockets.delete(upstream));
			upstream.setTimeout(30_000, () => upstream.destroy());
			upstream.on("connect", () => {
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length) upstream.write(head);
				client.pipe(upstream); upstream.pipe(client);
			});
			upstream.on("error", () => client.destroy());
			upstream.on("close", () => client.destroy());
			client.on("error", () => upstream.destroy());
			client.on("close", () => upstream.destroy());
		} catch { client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); }
	});
	server.on("connection", (socket) => {
		if (sockets.size >= (options.connections ?? 64)) { socket.destroy(); return; }
		sockets.add(socket);
		socket.setTimeout(30_000, () => socket.destroy());
		socket.on("error", () => {});
		socket.on("close", () => sockets.delete(socket));
	});
	server.on("clientError", (_err, socket) => socket.destroy());
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
	return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise((resolve, reject) => { for (const s of sockets) s.destroy(); server.close((error) => error ? reject(error) : resolve()); }) };
}
