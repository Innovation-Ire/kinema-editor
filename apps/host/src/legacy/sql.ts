/** Narrow compatibility for the existing Drizzle SQLite query builders, not user SQL. */
export class UnsupportedLegacySql extends Error {}
type Token = { text: string; kind: "word" | "quoted" | "string" | "symbol" | "parameter" };
function tokens(sql: string): Token[] {
	const out: Token[] = [];
	for (let i = 0; i < sql.length; ) {
		const c = sql[i]!;
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			const start = i++;
			let closed = false;
			while (i < sql.length) {
				if (sql[i++] === c) {
					if (sql[i] === c) i++;
					else {
						closed = true;
						break;
					}
				}
			}
			if (!closed) throw new UnsupportedLegacySql("Unterminated SQL quote");
			out.push({ text: sql.slice(start, i), kind: c === "'" ? "string" : "quoted" });
			continue;
		}
		if (
			c === ";" ||
			c === "`" ||
			c === "[" ||
			c === "$" ||
			(c === "-" && sql[i + 1] === "-") ||
			(c === "/" && sql[i + 1] === "*")
		)
			throw new UnsupportedLegacySql("Unsupported SQL syntax");
		const numeric = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(sql.slice(i));
		if (numeric) {
			out.push({ text: numeric[0], kind: "symbol" });
			i += numeric[0].length;
			continue;
		}
		const operator = /^(?:>=|<=|!=|<>|\|\||->>|->)/.exec(sql.slice(i));
		if (operator) {
			out.push({ text: operator[0], kind: "symbol" });
			i += operator[0].length;
			continue;
		}
		const word = /^[a-zA-Z_][a-zA-Z_0-9]*/.exec(sql.slice(i));
		if (word) {
			out.push({ text: word[0], kind: "word" });
			i += word[0].length;
			continue;
		}
		out.push({ text: c, kind: c === "?" ? "parameter" : "symbol" });
		i++;
	}
	return out;
}
const name = (t: Token | undefined) => t?.text.replace(/^"|"$/g, "").toLowerCase();
const booleans = new Set([
	"picked",
	"resolved",
	"enabled",
	"test",
	"rate_limit_enabled",
	"request_shots",
	"latest",
	"completed",
	"desktop",
]);
export function postgresSql(sql: string, parameterCount: number): string {
	const ts = tokens(sql);
	let count = 0;
	for (let i = 0; i < ts.length; i++) {
		if (name(ts[i]) !== "conflict" || ts[i + 1]?.text !== "(") continue;
		for (let j = i + 2; j < ts.length && ts[j]?.text !== ")"; j++) {
			if (ts[j]?.kind === "quoted" && ts[j + 1]?.text === "." && ts[j + 2]?.kind === "quoted") {
				ts[j]!.text = "";
				ts[j + 1]!.text = "";
			}
		}
	}
	if (!["select", "insert", "update", "delete", "with"].includes(name(ts[0]) ?? ""))
		throw new UnsupportedLegacySql("Only application DML is supported");
	for (let i = 0; i < ts.length; i++) {
		const t = ts[i]!;
		const n = name(t);
		if (t.kind === "parameter") {
			t.text = `$${++count}`;
			continue;
		}
		if (t.kind === "string") continue;
		if (n === "rowid") {
			const table = name(ts[i - 2]);
			if (ts[i - 1]?.text !== ".") throw new UnsupportedLegacySql("Unqualified rowid");
			if (table === "videos" || table === "h") t.text = "id";
			else if (table === "comment_reactions")
				t.text = "created_at, comment_reactions.user_id, comment_reactions.emoji";
			else throw new UnsupportedLegacySql("Unsupported rowid table");
		}
		if (n === "like") t.text = "ILIKE";
		if (booleans.has(n ?? "") && ts[i + 1]?.text === "=" && ["0", "1"].includes(ts[i + 2]?.text ?? ""))
			ts[i + 2]!.text = ts[i + 2]!.text === "1" ? "true" : "false";
		if (n === "collate") {
			if (name(ts[i + 1]) !== "nocase") throw new UnsupportedLegacySql("Unsupported collation");
			let start = i - 1;
			if (ts[i - 2]?.text === ".") start = i - 3;
			if (start < 0) throw new UnsupportedLegacySql("Unsupported collation expression");
			ts[start]!.text = `lower(${ts[start]!.text}`;
			ts[i - 1]!.text += ")";
			t.text = "";
			ts[i + 1]!.text = "";
		}
		if (
			[
				"pragma",
				"replace",
				"glob",
				"strftime",
				"unixepoch",
				"json_extract",
				"json_array",
				"json_group_array",
				"last_insert_rowid",
			].includes(n ?? "")
		)
			throw new UnsupportedLegacySql(`Unsupported SQLite operation: ${n}`);
	}
	if (count !== parameterCount) throw new UnsupportedLegacySql("SQL parameter count mismatch");
	// json_each only receives a bound JSON value or a schema-qualified JSON column.
	for (let i = 0; i < ts.length; i++) {
		if (name(ts[i]) !== "json_each") continue;
		if (ts[i + 1]?.text !== "(") throw new UnsupportedLegacySql("Invalid json_each");
		let end = i + 2;
		while (end < ts.length && ts[end]?.text !== ")") end++;
		const arg = ts.slice(i + 2, end);
		if (
			!(arg.length === 1 && arg[0]?.kind === "parameter") &&
			!(
				arg.length === 3 &&
				arg[1]?.text === "." &&
				arg.every((t) => ["word", "quoted"].includes(t.kind) || t.text === ".")
			)
		)
			throw new UnsupportedLegacySql("Unsupported json_each argument");
		const expr = arg.map((t) => t.text).join("");
		const next = name(ts[end + 1]);
		const alias =
			next &&
			!["where", "join", "on", "group", "order", "limit", "union", "intersect", "except"].includes(next) &&
			["word", "quoted"].includes(ts[end + 1]!.kind)
				? ""
				: ` AS legacy_json_${i}`;
		const replacement = `(SELECT key,value FROM jsonb_each_text(CASE WHEN jsonb_typeof(${expr}::jsonb)='object' THEN ${expr}::jsonb ELSE '{}'::jsonb END) UNION ALL SELECT (ordinality-1)::text AS key,value FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${expr}::jsonb)='array' THEN ${expr}::jsonb ELSE '[]'::jsonb END) WITH ORDINALITY)${alias}`;
		ts.splice(i, end - i + 1, { text: replacement, kind: "symbol" });
	}
	// Column-aware literal defaults emitted by the SQLite schema builders.
	if (name(ts[0]) === "insert" && ts[3]?.text === "(") {
		const close = ts.findIndex((t, i) => i > 3 && t.text === ")");
		const columns = ts
			.slice(4, close)
			.filter((t) => t.text !== ",")
			.map(name);
		const start = ts.findIndex((t) => name(t) === "values");
		if (start >= 0) {
			let depth = 0;
			let column = 0;
			for (let i = start + 1; i < ts.length; i++) {
				const t = ts[i]!;
				if (t.text === "(") {
					depth++;
					if (depth === 1) column = 0;
					continue;
				}
				if (t.text === ")") {
					depth--;
					continue;
				}
				if (depth === 1 && t.text === ",") {
					column++;
					continue;
				}
				if (depth === 1 && booleans.has(columns[column] ?? "") && ["0", "1"].includes(t.text))
					t.text = t.text === "1" ? "true" : "false";
			}
		}
	}
	// SQLite autoincrement inserts NULL; PostgreSQL identity requires DEFAULT.
	if (
		name(ts[0]) === "insert" &&
		["events", "notifications", "audit_log", "webhook_deliveries"].includes(name(ts[2]) ?? "")
	) {
		const values = ts.findIndex((t) => name(t) === "values");
		if (name(ts[4]) === "id" && ts[values + 1]?.text === "(" && name(ts[values + 2]) === "null")
			ts[values + 2]!.text = "DEFAULT";
	}
	// PostgreSQL 15 requires aliases on derived tables that SQLite leaves anonymous.
	for (let i = 0; i < ts.length - 1; i++) {
		if (!["from", "join"].includes(name(ts[i]) ?? "") || ts[i + 1]?.text !== "(") continue;
		let depth = 1;
		let end = i + 2;
		for (; end < ts.length && depth; end++) {
			if (ts[end]?.text === "(") depth++;
			if (ts[end]?.text === ")") depth--;
		}
		if (depth) throw new UnsupportedLegacySql("Unbalanced derived table");
		const next = ts[end];
		if (
			!next ||
			!["word", "quoted"].includes(next.kind) ||
			["where", "join", "on", "group", "order", "limit", "union", "intersect", "except"].includes(
				name(next) ?? "",
			)
		)
			ts[end - 1]!.text += ` AS legacy_sub_${i}`;
	}
	return ts.map((t) => t.text).join(" ");
}
