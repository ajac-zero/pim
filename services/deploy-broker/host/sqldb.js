// What runs inside an app's SQLite Durable Object (SqlDb in index.js): statements, a batch, and a script, over the object's own SQL storage. Kept free of the runtime's modules so it can be tested.
//
// Every method here is synchronous on purpose. A Durable Object runs one thing at a time and lets nothing else in until a synchronous call returns, so a call that never awaits cannot be interleaved with
// another request's statements, and `transactionSync` makes the batch all-or-nothing: if a statement throws, the ones before it are undone.

/** What the runtime's SQLite lets through is narrower than D1's. These are refused here, by name, so the error says what to do instead of "not authorized". */
const TRANSACTION = /^(begin|commit|end|rollback|savepoint|release)\b/i

/** The statements of a script: split at `;` outside quotes and comments. A trigger's body has `;` inside it, so a script that creates a trigger is not split (see `count`). */
export function splitStatements(text) {
	const out = []
	let start = 0
	let i = 0
	while (i < text.length) {
		const c = text[i]
		if (c === "'" || c === '"' || c === '`') {
			i = text.indexOf(c, i + 1)
			while (i !== -1 && text[i + 1] === c) i = text.indexOf(c, i + 2)
			if (i === -1) break
		} else if (c === '[') {
			i = text.indexOf(']', i + 1)
			if (i === -1) break
		} else if (c === '-' && text[i + 1] === '-') {
			i = text.indexOf('\n', i)
			if (i === -1) break
		} else if (c === '/' && text[i + 1] === '*') {
			i = text.indexOf('*/', i + 2)
			if (i === -1) break
			i++
		} else if (c === ';') {
			out.push(text.slice(start, i))
			start = i + 1
		}
		i++
	}
	out.push(text.slice(start))
	return out.map((s) => s.replace(/^(\s|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/, '').trim()).filter(Boolean)
}

const fail = (message) => {
	throw new Error(message)
}

/** One statement for `run`, `all`, `first`, `raw` and `batch`. */
export function checkStatement(text) {
	if (typeof text !== 'string' || !text.trim()) fail('The statement is empty')
	const parts = splitStatements(text)
	if (parts.length > 1 && !/\btrigger\b/i.test(text)) fail('prepare() takes one statement; use exec() for several')
	if (TRANSACTION.test(parts[0] ?? '')) fail('Explicit transactions are not supported: put the statements in batch(), which runs them as one transaction')
}

/** What a bound value may be: what SQLite stores. `undefined`, objects, dates and functions are refused, not stored as something else. */
export function checkParams(params) {
	if (!Array.isArray(params)) fail('The bound values are a list')
	params.forEach((v, i) => {
		const ok = v === null || ['string', 'number', 'boolean', 'bigint'].includes(typeof v) || v instanceof ArrayBuffer || ArrayBuffer.isView(v)
		if (!ok) fail(`Cannot bind ${typeof v === 'object' ? (v?.constructor?.name ?? 'object') : typeof v} at position ${i + 1}: values are null, numbers, text, booleans, or bytes (ArrayBuffer)`)
		if (typeof v === 'number' && !Number.isFinite(v)) fail(`Cannot bind ${v} at position ${i + 1}`)
	})
}

/** One statement's result: its columns, its rows as arrays, and what it changed. */
export function runStatement(sql, text, params) {
	checkStatement(text)
	checkParams(params)
	const cursor = sql.exec(text, ...params.map((v) => (typeof v === 'boolean' ? Number(v) : v)))
	const columns = cursor.columnNames
	// A statement is run to its end even when it returns nothing.
	const rows = cursor.raw().toArray()
	return { columns, rows, changes: cursor.rowsWritten, rowsRead: cursor.rowsRead, lastRowId: sql.exec('SELECT last_insert_rowid() AS id').one().id }
}

/** Several statements as one transaction: all of them, or none. The statements are checked before the first runs. */
export function runBatch(storage, statements) {
	if (!Array.isArray(statements)) fail('batch() takes a list of prepared statements')
	for (const s of statements) {
		checkStatement(s?.sql)
		checkParams(s?.params)
	}
	return storage.transactionSync(() => statements.map((s) => runStatement(storage.sql, s.sql, s.params)))
}

/** A script of several statements, as D1's exec() runs them: in order, one by one, the earlier ones staying if a later one fails. Returns how many it ran. */
export function runScript(sql, text) {
	if (typeof text !== 'string') fail('exec() takes SQL text')
	if (/\btrigger\b/i.test(text)) fail('exec() cannot run a script that creates a trigger, because its body has semicolons of its own: create it with prepare(...).run()')
	const statements = splitStatements(text)
	for (const s of statements) {
		if (TRANSACTION.test(s)) fail('Explicit transactions are not supported: put the statements in batch(), which runs them as one transaction')
		sql.exec(s).toArray()
	}
	return statements.length
}
