// D1Database shim over node:sqlite (DatabaseSync). apps/worker/db/client.ts keeps
// calling drizzle-orm/d1 unchanged; this answers what drizzle's d1 session and
// the Worker call: prepare/bind/all/raw/run/first, batch (one transaction, as
// D1), exec, withSession. Migrations: the same migrations/*.sql wrangler
// applies, recorded in d1_migrations like wrangler does.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export type D1Meta = {
	duration: number;
	changes: number;
	last_row_id: number;
	rows_read: number;
	rows_written: number;
	changed_db: boolean;
	size_after: number;
};

export type D1Result<T = Record<string, unknown>> = { success: true; results: T[]; meta: D1Meta };

function toBindable(value: unknown): SQLInputValue {
	if (value === undefined || value === null) return null;
	if (typeof value === "boolean") return value ? 1 : 0; // D1 stores booleans as 1/0
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	if (typeof value === "object" && !(value instanceof Uint8Array)) {
		throw new TypeError(`D1_TYPE_ERROR: Type '${typeof value}' not supported for value '${String(value)}'`);
	}
	return value as SQLInputValue;
}

function meta(started: number, changes = 0, lastRowId = 0): D1Meta {
	return {
		duration: performance.now() - started,
		changes,
		last_row_id: lastRowId,
		rows_read: 0,
		rows_written: changes,
		changed_db: changes > 0,
		size_after: 0,
	};
}

/** D1 wraps SQLite errors as `D1_ERROR: <message>` with the original as cause. */
function d1Error(error: unknown): Error {
	const message = error instanceof Error ? error.message : String(error);
	return new Error(`D1_ERROR: ${message}`, { cause: error });
}

export class D1Statement {
	constructor(
		private readonly db: DatabaseSync,
		readonly sql: string,
		private readonly params: SQLInputValue[] = [],
	) {}

	bind(...values: unknown[]): D1Statement {
		return new D1Statement(this.db, this.sql, values.map(toBindable));
	}

	allSync<T = Record<string, unknown>>(): D1Result<T> {
		const started = performance.now();
		try {
			const results = this.db.prepare(this.sql).all(...this.params) as T[];
			return { success: true, results, meta: meta(started) };
		} catch (error) {
			throw d1Error(error);
		}
	}

	runSync<T = Record<string, unknown>>(): D1Result<T> {
		const started = performance.now();
		try {
			const before = this.db.prepare("select total_changes() as t").get() as { t: number };
			// all() rather than run(): drizzle sends RETURNING statements through run() for raw sql.
			const results = this.db.prepare(this.sql).all(...this.params) as T[];
			const after = this.db.prepare("select total_changes() as t, last_insert_rowid() as r").get() as {
				t: number;
				r: number;
			};
			return { success: true, results, meta: meta(started, after.t - before.t, after.r) };
		} catch (error) {
			throw d1Error(error);
		}
	}

	async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
		return this.allSync<T>();
	}

	async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
		return this.runSync<T>();
	}

	async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
		try {
			const stmt = this.db.prepare(this.sql);
			stmt.setReturnArrays(true);
			const rows = stmt.all(...this.params) as unknown as T[];
			if (options?.columnNames) return [stmt.columns().map((c) => c.name) as T, ...rows];
			return rows;
		} catch (error) {
			throw d1Error(error);
		}
	}

	async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
		try {
			const row = this.db.prepare(this.sql).get(...this.params) as Record<string, unknown> | undefined;
			if (!row) return null;
			if (column === undefined) return row as T;
			if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
			return (row[column] ?? null) as T;
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("D1_")) throw error;
			throw d1Error(error);
		}
	}
}

export class D1Shim {
	constructor(readonly sqlite: DatabaseSync) {}

	prepare(sql: string): D1Statement {
		return new D1Statement(this.sqlite, sql);
	}

	/** D1 runs a batch as one implicit transaction: all statements commit or none do. */
	async batch<T = Record<string, unknown>>(statements: D1Statement[]): Promise<D1Result<T>[]> {
		this.sqlite.exec("BEGIN IMMEDIATE");
		try {
			const out = statements.map((s) => s.runSync<T>());
			this.sqlite.exec("COMMIT");
			return out;
		} catch (error) {
			this.sqlite.exec("ROLLBACK");
			throw error;
		}
	}

	async exec(sql: string): Promise<{ count: number; duration: number }> {
		const started = performance.now();
		try {
			this.sqlite.exec(sql);
		} catch (error) {
			throw d1Error(error);
		}
		const count = sql.split("\n").filter((line) => line.trim()).length;
		return { count, duration: performance.now() - started };
	}

	/** Read replication doesn't exist locally: a session is the database itself. */
	withSession(): D1Shim & { getBookmark(): string | null } {
		return Object.assign(Object.create(this) as D1Shim, { getBookmark: () => null });
	}

	async dump(): Promise<ArrayBuffer> {
		throw new Error("D1 dump is not supported by the local host");
	}
}

/**
 * Applies migrations in order, each in a transaction, recording names in
 * d1_migrations as wrangler does. Statements are split on drizzle's
 * `--> statement-breakpoint`. Returns the names applied now.
 */
export function applyMigrations(sqlite: DatabaseSync, migrations: readonly [string, string][]): string[] {
	sqlite.exec(
		"CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
	);
	const applied: string[] = [];
	for (const [name, body] of migrations) {
		if (sqlite.prepare("SELECT 1 FROM d1_migrations WHERE name = ?").get(name)) continue;
		sqlite.exec("BEGIN");
		try {
			for (const stmt of body.split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
			sqlite.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
			sqlite.exec("COMMIT");
		} catch (error) {
			sqlite.exec("ROLLBACK");
			throw new Error(`migration ${name} failed: ${error instanceof Error ? error.message : error}`, {
				cause: error,
			});
		}
		applied.push(name);
	}
	return applied;
}
