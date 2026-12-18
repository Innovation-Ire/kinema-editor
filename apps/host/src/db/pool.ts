import { createRequire } from "node:module";

export type Row = Record<string, unknown>;
export interface QueryResult<T extends Row = Row> {
	rows: T[];
	rowCount: number | null;
}
export interface Queryable {
	query<T extends Row = Row>(sql: string, values?: unknown[]): Promise<QueryResult<T>>;
}
export interface Client extends Queryable {
	release(): void;
}
export interface Pool extends Queryable {
	connect(): Promise<Client>;
	end(): Promise<void>;
}

/** Native node-postgres; bigint stays a decimal string to avoid byte-count truncation. */
export function createPool(connectionString: string, max = 10): Pool {
	const { Pool: PgPool } = createRequire(import.meta.url)("pg") as {
		Pool: new (config: { connectionString: string; max: number }) => Pool;
	};
	return new PgPool({ connectionString, max });
}

export async function transaction<T>(pool: Pool, work: (client: Client) => Promise<T>): Promise<T> {
	const client = await pool.connect();
	try {
		await client.query("BEGIN");
		const result = await work(client);
		await client.query("COMMIT");
		return result;
	} catch (error) {
		try {
			await client.query("ROLLBACK");
		} catch {
			/* Preserve the original failure. */
		}
		throw error;
	} finally {
		client.release();
	}
}

/** Required RETURNING rows and foreign-key-backed lookups fail closed if an invariant breaks. */
export function requiredRow<T extends Row>(result: QueryResult<T>): T {
	const row = result.rows[0];
	if (!row) throw new Error("Database invariant violated: required row is missing");
	return row;
}
