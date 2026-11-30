// The D1 API apps get (host/d1.js) over the SQLite object's statements (host/sqldb.js), run here on node:sqlite shaped like the runtime's storage: `sql.exec(text, ...params)` with a cursor, and `transactionSync`.
// What the runtime itself guarantees (a Durable Object runs one call at a time; a throw in transactionSync undoes the transaction) was checked on a real celld; see the /d1 check in scripts/v2-compose/deploy-verify.sh.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { wrapEnv } from '../host/d1.js'
import { runBatch, runScript, runStatement, splitStatements } from '../host/sqldb.js'

function storage(log = []) {
	const db = new DatabaseSync(':memory:')
	let depth = 0
	const sql = {
		exec(text, ...params) {
			log.push(text)
			const stmt = db.prepare(text)
			stmt.setReturnArrays(true)
			const columns = stmt.columns().map((c) => c.name)
			let rows = []
			let rowsWritten = 0
			if (columns.length) rows = stmt.all(...params)
			else rowsWritten = Number(stmt.run(...params).changes)
			const cursor = { columnNames: columns, rowsRead: rows.length, rowsWritten, raw: () => ({ toArray: () => rows }), toArray: () => rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]]))), one: () => cursor.toArray()[0] }
			return cursor
		},
	}
	return {
		sql,
		transactionSync(fn) {
			assert.equal(depth++, 0, 'transactions do not nest')
			db.exec('BEGIN')
			try {
				const out = fn()
				db.exec('COMMIT')
				return out
			} catch (e) {
				db.exec('ROLLBACK')
				throw e
			} finally {
				depth--
			}
		},
		db,
	}
}

/** What an app's binding is: the `Sql` entrypoint over a database, with its calls going through a promise as an RPC would. */
function app(store) {
	const rpc = {
		query: async (text, params) => runStatement(store.sql, text, params),
		batch: async (statements) => runBatch(store, statements),
		exec: async (text) => runScript(store.sql, text),
	}
	return wrapEnv({ __pim: { d1: ['DB'] }, __d1_DB: rpc, GREETING: 'hi' }).DB
}

const count = (store, table = 't') => store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n

test('batch is one transaction: a failing second statement undoes the first', async () => {
	const store = storage()
	const DB = app(store)
	await DB.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL)').run()
	await assert.rejects(
		DB.batch([DB.prepare('INSERT INTO t (name) VALUES (?)').bind('a'), DB.prepare('INSERT INTO t (name) VALUES (?)').bind(null), DB.prepare('INSERT INTO t (name) VALUES (?)').bind('c')]),
		/D1_ERROR: .*NOT NULL/,
	)
	assert.equal(count(store), 0)
	const ok = await DB.batch([DB.prepare('INSERT INTO t (name) VALUES (?)').bind('a'), DB.prepare('SELECT name FROM t')])
	assert.deepEqual(ok.map((r) => r.results), [[], [{ name: 'a' }]])
	assert.equal(ok[0].meta.changes, 1)
	assert.equal(count(store), 1)
})

test('a batch is never interleaved with another call, and is checked before anything runs', async () => {
	const log = []
	const store = storage(log)
	const DB = app(store)
	await DB.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)').run()
	log.length = 0
	const batch = (tag) => DB.batch([DB.prepare(`INSERT INTO t (name) VALUES ('${tag}1')`), DB.prepare(`INSERT INTO t (name) VALUES ('${tag}2')`)])
	await Promise.all([batch('a'), DB.prepare("INSERT INTO t (name) VALUES ('x')").run(), batch('b')])
	const mine = log.filter((l) => /VALUES \('[ab]\d'\)/.test(l)).map((l) => l.match(/'(.*?)'/)[1])
	assert.deepEqual(mine, ['a1', 'a2', 'b1', 'b2'])
	// The object's method is synchronous: nothing can run between two of its statements.
	assert.ok(!(runBatch(store, [{ sql: 'SELECT 1', params: [] }]) instanceof Promise))
	// A bad statement anywhere refuses the batch before the first one runs.
	const before = count(store)
	await assert.rejects(DB.batch([DB.prepare("INSERT INTO t (name) VALUES ('late')"), DB.prepare('BEGIN')]), /transactions are not supported/)
	assert.equal(count(store), before)
})

test('statements: results, meta, first, raw, and what is refused', async () => {
	const store = storage()
	const DB = app(store)
	await DB.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, n REAL, b BLOB)').run()
	const w = await DB.prepare('INSERT INTO t (name, n, b) VALUES (?, ?, ?)').bind('ada', 1.5, new Uint8Array([1, 2]).buffer).run()
	assert.deepEqual([w.success, w.meta.changes, w.meta.changed_db, w.meta.last_row_id, w.results], [true, 1, true, 1, []])
	await DB.prepare('INSERT INTO t (name, n) VALUES (?, ?)').bind('bob', 2).run()
	const all = await DB.prepare('SELECT id, name FROM t ORDER BY id').all()
	assert.deepEqual(all.results, [{ id: 1, name: 'ada' }, { id: 2, name: 'bob' }])
	assert.equal(all.meta.changed_db, false)
	assert.deepEqual(await DB.prepare('SELECT id, name FROM t ORDER BY id').raw(), [[1, 'ada'], [2, 'bob']])
	assert.deepEqual(await DB.prepare('SELECT id, name FROM t ORDER BY id').raw({ columnNames: true }), [['id', 'name'], [1, 'ada'], [2, 'bob']])
	assert.deepEqual(await DB.prepare('SELECT 1 AS a, 2 AS a').raw(), [[1, 2]], 'raw keeps a repeated column; objects, as in D1, keep the last')
	assert.deepEqual((await DB.prepare('SELECT 1 AS a, 2 AS a').all()).results, [{ a: 2 }])
	assert.equal(await DB.prepare('SELECT name FROM t WHERE id = ?').bind(2).first('name'), 'bob')
	assert.deepEqual(await DB.prepare('SELECT name FROM t WHERE id = ?').bind(1).first(), { name: 'ada' })
	assert.equal(await DB.prepare('SELECT name FROM t WHERE id = 99').first(), null)
	await assert.rejects(DB.prepare('SELECT name FROM t').first('nope'), /D1_ERROR: No such column: nope/)
	assert.equal(typeof (await DB.prepare('SELECT 1').first('1')), 'number')
	// Values: undefined is refused where D1 refuses it; objects and dates are not stored as something else; booleans are 0 and 1.
	assert.throws(() => DB.prepare('SELECT ?').bind(undefined), /D1_TYPE_ERROR/)
	await assert.rejects(DB.prepare('SELECT ?').bind(new Date()).run(), /Cannot bind Date at position 1/)
	await assert.rejects(DB.prepare('SELECT ?').bind({ a: 1 }).run(), /Cannot bind Object/)
	await assert.rejects(DB.prepare('SELECT ?').bind(Number.NaN).run(), /Cannot bind NaN/)
	assert.equal(await DB.prepare('SELECT ? AS v').bind(true).first('v'), 1)
	// Statements: one each, no transactions of their own.
	await assert.rejects(DB.prepare('SELECT 1; SELECT 2').run(), /one statement; use exec/)
	await assert.rejects(DB.prepare('BEGIN').run(), /use batch|batch\(\)/)
	await assert.rejects(DB.prepare('  commit').run(), /transactions are not supported/)
	await assert.rejects(DB.prepare('').run(), /empty/)
	assert.throws(() => DB.dump(), /dump\(\) is not supported/)
	assert.throws(() => DB.withSession(), /withSession\(\) is not supported/)
	await assert.rejects(DB.batch(['SELECT 1']), /batch\(\) takes statements prepared/)
	await assert.rejects(DB.batch([app(storage()).prepare('SELECT 1')]), /prepared with this database/)
})

test('exec runs a script statement by statement and counts them', async () => {
	const store = storage()
	const DB = app(store)
	const r = await DB.exec("CREATE TABLE t (name TEXT NOT NULL);\nINSERT INTO t VALUES ('a;b'); -- c; d\nINSERT INTO t VALUES ('e')\n")
	assert.deepEqual(r, { count: 3, duration: 0 })
	assert.equal(count(store), 2)
	// Not atomic, as in D1: the statements before the failing one stay.
	await assert.rejects(DB.exec("INSERT INTO t VALUES ('f'); INSERT INTO t VALUES (NULL); INSERT INTO t VALUES ('g')"), /D1_ERROR/)
	assert.equal(count(store), 3)
	await assert.rejects(DB.exec('BEGIN; DELETE FROM t; COMMIT'), /transactions are not supported/)
	await assert.rejects(DB.exec('CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END'), /trigger/)
	await DB.prepare('CREATE TRIGGER x AFTER INSERT ON t BEGIN SELECT 1; END').run()
	assert.deepEqual(splitStatements("SELECT ';' ; -- no;\n/* x; */ SELECT \"a;\"; "), ["SELECT ';'", 'SELECT "a;"'])
})

test('what the app sees: its names, never the internal entries; a var cannot stand in for them', async () => {
	const rpc = { query: async () => ({ columns: [], rows: [], changes: 0, rowsRead: 0, lastRowId: 0 }) }
	const env = wrapEnv({ __pim: { d1: ['DB'] }, __d1_DB: rpc, GREETING: 'hi', KV: { get() {} } })
	assert.deepEqual(Object.keys(env).sort(), ['DB', 'GREETING', 'KV'])
	assert.equal(typeof env.DB.prepare, 'function')
	// A d1 list that came from elsewhere cannot name an entry the host did not put there.
	assert.equal(wrapEnv({ __pim: { d1: ['DB'] }, __d1_DB: rpc }).__pim, undefined)
})
