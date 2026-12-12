// One D1 request for a wave of independent reads.
//
// Reads that don't depend on each other used to run in a Promise.all: one
// round trip, but one D1 request per statement, and the primary serialises
// them, so each extra member added ~3 ms on prod. A Wave collects the same
// queries and sends them as one db.batch.
//
// Two drizzle 0.45 limits apply to anything added here:
// - batched rows come back keyed by column name, so a join whose columns
//   share a name (two full tables with `id`) maps wrongly; select each
//   table through `aliased` (or distinct names) before adding it;
// - `db.all(sql)` with bound parameters can't go in a batch (it has no
//   prepared statement); wrap raw SQL with `rawRows` instead.
import type { SQL, Table } from "drizzle-orm";
import { getTableColumns, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "./client.ts";

export class Wave {
	private readonly queries: BatchItem<"sqlite">[] = [];
	private results: readonly unknown[] | null = null;

	constructor(private readonly db: Db) {}

	/** Adds a query; the returned function gives its rows once `run` has resolved. */
	add<Q extends BatchItem<"sqlite">>(query: Q): () => Awaited<Q> {
		if (this.results) throw new Error("wave already ran");
		const index = this.queries.push(query) - 1;
		return () => {
			if (!this.results) throw new Error("wave has not run");
			return this.results[index] as Awaited<Q>;
		};
	}

	/** Adds a tuple of queries (e.g. a page's hydration queries); the getter gives their rows in order. */
	addAll<const T extends readonly BatchItem<"sqlite">[]>(
		queries: T,
	): () => { readonly [K in keyof T]: Awaited<T[K]> } {
		const getters = queries.map((query) => this.add(query));
		return () => getters.map((get) => get()) as unknown as { readonly [K in keyof T]: Awaited<T[K]> };
	}

	/** Sends every query added so far as one db.batch (nothing when empty). */
	async run(): Promise<void> {
		const [first, ...rest] = this.queries;
		this.results = first ? ((await this.db.batch([first, ...rest])) as readonly unknown[]) : [];
	}
}

/**
 * A raw SELECT as a batchable query: `select <columns> from (<query>)`,
 * ordered by `orderBy` when given (a subquery's own ORDER BY isn't kept).
 * Column values come back as SQLite returns them.
 */
export function rawRows<Row extends Record<string, unknown>>(
	db: Db,
	query: SQL,
	columns: readonly (keyof Row & string)[],
	orderBy?: keyof Row & string,
) {
	const fields = Object.fromEntries(columns.map((name) => [name, sql.raw(`"${name}"`)])) as {
		[K in keyof Row]: SQL<Row[K]>;
	};
	const select = db.select(fields).from(sql`(${query})`);
	return orderBy ? select.orderBy(sql.raw(`"${orderBy}"`)) : select;
}

/**
 * A table's columns as `<prefix><column>` aliases, decoded like the columns
 * themselves. `db.select({ comments: aliased(comments, "c_"), videos:
 * aliased(videos, "v_") })` gives the same nested rows as `select()` on the
 * join, without two `id` columns, so it can go in a batch.
 */
export function aliased<T extends Table>(
	table: T,
	prefix: string,
): { [K in keyof T["$inferSelect"]]: SQL.Aliased<T["$inferSelect"][K]> } {
	return Object.fromEntries(
		Object.entries(getTableColumns(table)).map(([key, column]) => [
			key,
			sql`${column}`.mapWith(column).as(`${prefix}${column.name}`),
		]),
	) as { [K in keyof T["$inferSelect"]]: SQL.Aliased<T["$inferSelect"][K]> };
}
