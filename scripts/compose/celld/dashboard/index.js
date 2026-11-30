// A dashboard: its page is a static file; /hit counts in KV and in D1 and says which app and version answered; /who says only that; /d1 checks what D1's batch promises on the real runtime. The scripts deploy it under several names and versions at once.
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
		if (pathname === "/d1") {
			await env.DB.exec("CREATE TABLE IF NOT EXISTS t2 (id INTEGER PRIMARY KEY, tag TEXT NOT NULL, part TEXT)");
			const ins = (tag, part) => env.DB.prepare("INSERT INTO t2 (tag, part) VALUES (?, ?)").bind(tag, part);
			// A failing second statement undoes the first.
			const failed = await env.DB.batch([ins("rb", "1"), ins(null, "2"), ins("rb", "3")]).then(() => null, (e) => e.message);
			const rolledBack = (await env.DB.prepare("SELECT count(*) AS c FROM t2 WHERE tag = 'rb'").first("c")) === 0;
			// Batches and single statements sent together: each batch's rows are next to each other, so nothing ran in the middle of one.
			const run = Date.now();
			await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 3 ? env.DB.batch([ins(`b${run}-${i}`, "1"), ins(`b${run}-${i}`, "2"), ins(`b${run}-${i}`, "3")]) : ins(`s${run}-${i}`, "x").run())));
			const rows = (await env.DB.prepare("SELECT id, tag FROM t2 WHERE tag LIKE ? ORDER BY id").bind(`b${run}-%`).all()).results;
			let contiguous = rows.length === 24;
			for (let i = 0; i < rows.length; i += 3) contiguous &&= rows[i + 2].id - rows[i].id === 2 && rows[i].tag === rows[i + 2].tag;
			const errors = {};
			for (const [name, run] of Object.entries({
				begin: () => env.DB.prepare("BEGIN").run(),
				several: () => env.DB.prepare("SELECT 1; SELECT 2").run(),
				undef: () => env.DB.prepare("SELECT ?").bind(undefined),
				attach: () => env.DB.prepare("ATTACH DATABASE ':memory:' AS x").run(),
				column: () => env.DB.prepare("SELECT 1 AS a").first("b"),
			})) errors[name] = await Promise.resolve().then(run).then(() => null, (e) => e.message);
			const exec = await env.DB.exec("INSERT INTO t2 (tag) VALUES ('e1'); INSERT INTO t2 (tag) VALUES ('e2')");
			return Response.json({ failed, rolledBack, contiguous, errors, exec, internal: Object.keys(env).filter((k) => k.startsWith("__")) });
		}
		if (pathname === "/who") return Response.json({ app: env.APP, version: env.VERSION });
		return new Response("not found\n", { status: 404 });
	},
};
