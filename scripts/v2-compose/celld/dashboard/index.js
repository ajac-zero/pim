// A dashboard: its page is a static file; /hit counts in KV and in D1 and says which app and version answered; /who says only that. The scripts deploy it under several names and versions at once.
export default {
	async fetch(request, env) {
		const { pathname } = new URL(request.url);
		if (pathname === "/hit") {
			const kv = Number((await env.KV.get("hits")) ?? 0) + 1;
			await env.KV.put("hits", String(kv));
			await env.DB.exec("CREATE TABLE IF NOT EXISTS hits (n INTEGER)");
			await env.DB.prepare("INSERT INTO hits (n) VALUES (?)").bind(kv).run();
			const d1 = (await env.DB.prepare("SELECT count(*) AS c FROM hits").first()).c;
			return Response.json({ app: env.APP, version: env.VERSION, kv, d1, keys: (await env.KV.list()).keys.map((k) => k.name) });
		}
		if (pathname === "/who") return Response.json({ app: env.APP, version: env.VERSION });
		return new Response("not found\n", { status: 404 });
	},
};
