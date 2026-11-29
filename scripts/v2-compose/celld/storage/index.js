// A Worker with KV and D1: every request to /hit counts in both, so a check can see that state is kept in celld's bucket and survives a new deploy and a rollback. VERSION says which deploy answered.
const VERSION = "storage-v1";

export default {
	async fetch(request, env) {
		const { pathname } = new URL(request.url);
		if (pathname !== "/hit") return Response.json({ version: VERSION });
		const kv = Number((await env.KV.get("hits")) ?? 0) + 1;
		await env.KV.put("hits", String(kv));
		await env.DB.exec("CREATE TABLE IF NOT EXISTS hits (n INTEGER)");
		await env.DB.prepare("INSERT INTO hits (n) VALUES (?)").bind(kv).run();
		const d1 = (await env.DB.prepare("SELECT count(*) AS c FROM hits").first()).c;
		return Response.json({ version: VERSION, kv, d1 });
	},
};
