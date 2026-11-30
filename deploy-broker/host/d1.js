// The D1 API an app sees (`env.DB.prepare(...)` and the rest), over the host Worker's `Sql` capability. `wrapEnv` is written to be copied as text into the module an app runs in (index.js puts its source in
// ENTRY), so it uses nothing outside itself.
//
// Where it differs from Cloudflare's D1, it says so rather than answer differently: `batch` is one transaction (all statements or none, and nothing else runs in between); `exec` runs its statements one
// by one and keeps the earlier ones if a later one fails, as D1 does; explicit BEGIN/COMMIT, `dump()` and `withSession()` throw. See "What an app can have" in docs/v2-operations.md.
export function wrapEnv(env) {
	const internal = (name) => name === '__pim' || name.startsWith('__d1_')
	const makeD1 = (sql) => {
		const own = new WeakSet()
		const unsupported = (what) => () => {
			throw new Error(`D1_ERROR: ${what} is not supported here`)
		}
		const rpc = async (call) => {
			try {
				return await call()
			} catch (e) {
				throw new Error(`D1_ERROR: ${String(e?.message ?? e).replace(/^(D1_ERROR: |SQL error: )/, '')}`, { cause: e })
			}
		}
		const meta = (r) => ({ duration: 0, changes: r.changes, changed_db: r.changes > 0, last_row_id: r.lastRowId, rows_read: r.rowsRead, rows_written: r.changes })
		const objects = (r) => r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])))
		const results = (r) => ({ success: true, meta: meta(r), results: objects(r) })
		const statement = (text, params) => {
			const s = {
				bind: (...args) => {
					args.forEach((v, i) => {
						if (v === undefined) throw new Error(`D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined' at position ${i + 1}; use null`)
					})
					return statement(text, args)
				},
				run: async () => results(await rpc(() => sql.query(text, params))),
				all: async () => results(await rpc(() => sql.query(text, params))),
				raw: async (options) => {
					const r = await rpc(() => sql.query(text, params))
					return options?.columnNames ? [r.columns, ...r.rows] : r.rows
				},
				first: async (column) => {
					const r = await rpc(() => sql.query(text, params))
					if (column !== undefined && !r.columns.includes(column)) throw new Error(`D1_ERROR: No such column: ${column}`)
					const row = r.rows[0]
					if (!row) return null
					return column === undefined ? objects({ columns: r.columns, rows: [row] })[0] : row[r.columns.lastIndexOf(column)]
				},
				// What `batch` sends: this statement's text and values.
				__statement: { sql: text, params },
			}
			own.add(s)
			return s
		}
		return {
			prepare: (text) => statement(String(text), []),
			// One transaction on the app's database, run in a single call to it: if a statement fails, none of them took effect.
			batch: async (list) => {
				if (!Array.isArray(list) || list.some((s) => !own.has(s))) throw new Error('D1_ERROR: batch() takes statements prepared with this database')
				return (await rpc(() => sql.batch(list.map((s) => s.__statement)))).map(results)
			},
			exec: async (text) => ({ count: await rpc(() => sql.exec(String(text))), duration: 0 }),
			dump: unsupported('dump()'),
			withSession: unsupported('withSession()'),
		}
	}
	// What the app sees is its own bindings and vars with the D1 ones replaced by the D1 API; the internal entries are not passed on, and are read only after everything else is copied.
	const out = {}
	for (const [name, value] of Object.entries(env)) if (!internal(name)) out[name] = value
	for (const name of env.__pim?.d1 ?? []) out[name] = makeD1(env[`__d1_${name}`])
	return out
}
