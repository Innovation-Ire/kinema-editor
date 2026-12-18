import type { Pool, Queryable } from "../db/pool.ts";
import { transaction } from "../db/pool.ts";
import { postgresSql, UnsupportedLegacySql } from "./sql.ts";

type PgResult = {
	rows: unknown[][];
	fields: { name: string; dataTypeID: number }[];
	rowCount: number | null;
};
type ArrayQuery = { query(config: { text: string; values: unknown[]; rowMode: "array" }): Promise<PgResult> };
function value(v: unknown, oid: number): unknown {
	if (v === null) return null;
	if (oid === 16) return v ? 1 : 0;
	if (oid === 114 || oid === 3802) return JSON.stringify(v);
	if (oid === 20) {
		const n = Number(v);
		if (!Number.isSafeInteger(n)) throw new RangeError("Legacy API cannot safely represent this bigint");
		return n;
	}
	return v;
}
export class LegacyDatabase {
	readonly pool: Pool;
	readonly connection: Queryable;
	constructor(pool: Pool, connection: Queryable = pool) {
		this.pool = pool;
		this.connection = connection;
	}
	prepare(sql: string): LegacyStatement {
		return new LegacyStatement(this, sql, []);
	}
	async batch(statements: LegacyStatement[]) {
		if (statements.some((s) => s.db !== this)) throw new Error("Mixed database batch");
		const run = async (db: Queryable) => {
			const results = [];
			for (const s of statements) results.push(await s.result(db, true));
			return results;
		};
		return this.connection === this.pool ? transaction(this.pool, run) : run(this.connection);
	}
	async execute(sql: string, params: unknown[], db = this.connection): Promise<PgResult> {
		try {
			return await (db as unknown as ArrayQuery).query({
				text: postgresSql(sql, params.length),
				values: params,
				rowMode: "array",
			});
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "23505")
				throw new Error("UNIQUE constraint failed", { cause: error });
			throw error;
		}
	}
}
export class LegacyStatement {
	readonly db: LegacyDatabase;
	readonly sql: string;
	readonly params: unknown[];
	constructor(db: LegacyDatabase, sql: string, params: unknown[]) {
		this.db = db;
		this.sql = sql;
		this.params = params;
	}
	bind(...params: unknown[]) {
		return new LegacyStatement(this.db, this.sql, params);
	}
	async result(connection?: Queryable, positional = false) {
		const result = await this.db.execute(this.sql, this.params, connection);
		if (!positional && new Set(result.fields.map((f) => f.name)).size !== result.fields.length)
			throw new UnsupportedLegacySql("Batch columns must have unique aliases");
		const results = result.rows.map((row) =>
			Object.fromEntries(
				row.map((v, i) => [
					positional ? String(i) : result.fields[i]!.name,
					value(v, result.fields[i]!.dataTypeID),
				]),
			),
		);
		return { results, success: true, meta: { changes: result.rowCount ?? 0 } };
	}
	all<T = Record<string, unknown>>() {
		return this.result() as Promise<{ results: T[]; success: boolean; meta: { changes: number } }>;
	}
	run() {
		return this.result();
	}
	async raw() {
		const r = await this.db.execute(this.sql, this.params);
		return r.rows.map((row) => row.map((v, i) => value(v, r.fields[i]!.dataTypeID)));
	}
	async first(column?: string) {
		const row = (await this.result()).results[0];
		return column ? (row?.[column] ?? null) : (row ?? null);
	}
}
