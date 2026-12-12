// Per-request timing for the `Server-Timing` response header: total, auth,
// D1 (statements and sequential round trips), R2, Mux, Durable Objects and
// Workers AI/Vectorize, plus the in-process /api calls an MCP request makes.
//
// One RequestTiming per incoming request, carried in AsyncLocalStorage so
// every binding call and outbound fetch made while serving it is counted,
// including the in-process /api calls MCP tools make (they share the outer
// request's timing). Bindings are wrapped once per env object (instrumentEnv);
// a wrapped call outside any request (queues, cron, tests) records nothing.
//
// The header carries durations and counts only: no SQL, ids, keys or URLs.
// Workers clocks advance only across I/O, so durations are I/O waits, which is
// what we want to attribute.
import { AsyncLocalStorage } from "node:async_hooks";

export type TimingCategory = "d1" | "r2" | "mux" | "do" | "ai";

type Span = {
	/** Operations (D1 requests: a statement or a whole batch; R2 calls, fetches). */
	count: number;
	/** SQL statements (D1 only): a batch counts each of its statements. */
	statements: number;
	/** Time with at least one operation in flight (parallel work counts once). */
	busyMs: number;
	/** Times the category went from idle to busy: sequential round trips on the critical path. */
	trips: number;
	inFlight: number;
	since: number;
};

export type RequestTiming = {
	start: number;
	spans: Partial<Record<TimingCategory, Span>>;
	authMs: number;
	/** In-process /api requests made while serving this one (MCP tools). */
	internalCalls: number;
	cold: boolean;
};

const storage = new AsyncLocalStorage<RequestTiming>();
let servedRequests = 0;

export function currentTiming(): RequestTiming | undefined {
	return storage.getStore();
}

export function newTiming(): RequestTiming {
	servedRequests++;
	return { start: performance.now(), spans: {}, authMs: 0, internalCalls: 0, cold: servedRequests === 1 };
}

export function runWithTiming<T>(timing: RequestTiming, fn: () => T): T {
	return storage.run(timing, fn);
}

function begin(category: TimingCategory, statements = 1): (() => void) | null {
	const timing = storage.getStore();
	if (!timing) return null;
	let span = timing.spans[category];
	if (!span) {
		span = { count: 0, statements: 0, busyMs: 0, trips: 0, inFlight: 0, since: 0 };
		timing.spans[category] = span;
	}
	const s = span;
	s.count++;
	s.statements += statements;
	if (s.inFlight === 0) {
		s.trips++;
		s.since = performance.now();
	}
	s.inFlight++;
	return () => {
		s.inFlight--;
		if (s.inFlight === 0) s.busyMs += performance.now() - s.since;
	};
}

/** Times one awaited operation in a category (no-op outside a request). */
export async function timed<T>(category: TimingCategory, work: () => Promise<T>, statements = 1): Promise<T> {
	const end = begin(category, statements);
	if (!end) return work();
	try {
		return await work();
	} finally {
		end();
	}
}

/** `fetch` that counts as `category` in Server-Timing. */
export function timedFetch(
	category: TimingCategory,
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> {
	return timed(category, () => fetch(input, init));
}

// ---------------------------------------------------------------------------
// Bindings

type Statement = {
	bind(...values: unknown[]): Statement;
	first(...args: unknown[]): Promise<unknown>;
	all(): Promise<unknown>;
	raw(...args: unknown[]): Promise<unknown>;
	run(): Promise<unknown>;
};

const REAL = Symbol("real statement");

/**
 * `fn.bind(self)` without touching `fn`'s own properties: on RPC stubs (test
 * bindings, service bindings) every property, `bind` and `apply` included,
 * is a remote method.
 */
function bindTo(fn: unknown, self: unknown): unknown {
	return (...args: unknown[]) => Reflect.apply(fn as (...a: unknown[]) => unknown, self, args);
}

/** Wraps a prepared statement; batch() unwraps it again (D1 needs its own objects). */
function wrapStatement(real: D1PreparedStatement): D1PreparedStatement {
	const stmt = real as unknown as Statement;
	const wrapped: Statement & { [REAL]: D1PreparedStatement } = {
		[REAL]: real,
		bind: (...values) => wrapStatement(stmt.bind(...values) as unknown as D1PreparedStatement) as never,
		first: (...args) => timed("d1", () => stmt.first(...args)),
		all: () => timed("d1", () => stmt.all()),
		raw: (...args) => timed("d1", () => stmt.raw(...args)),
		run: () => timed("d1", () => stmt.run()),
	};
	return wrapped as unknown as D1PreparedStatement;
}

function unwrap(statement: D1PreparedStatement): D1PreparedStatement {
	return (statement as unknown as { [REAL]?: D1PreparedStatement })[REAL] ?? statement;
}

function instrumentD1(db: D1Database): D1Database {
	return new Proxy(db, {
		get(target, prop) {
			if (prop === "prepare") return (query: string) => wrapStatement(target.prepare(query));
			if (prop === "batch")
				return (statements: D1PreparedStatement[]) =>
					timed("d1", () => target.batch(statements.map(unwrap)), statements.length);
			if (prop === "exec") return (query: string) => timed("d1", () => target.exec(query));
			const value = Reflect.get(target, prop);
			return typeof value === "function" ? bindTo(value, target) : value;
		},
	});
}

/** Every async method of a binding (R2 bucket, AI, Vectorize) timed as `category`. */
function instrumentMethods<T extends object>(binding: T, category: TimingCategory): T {
	return new Proxy(binding, {
		get(target, prop) {
			const value = Reflect.get(target, prop);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				const end = begin(category);
				let result: unknown;
				try {
					result = Reflect.apply(value, target, args);
				} catch (error) {
					end?.();
					throw error;
				}
				if (end && result instanceof Promise) return result.finally(end);
				end?.();
				return result;
			};
		},
	});
}

/** Durable Object namespaces: time stub.fetch(). */
function instrumentNamespace<T extends object>(namespace: T): T {
	return new Proxy(namespace, {
		get(target, prop) {
			const value = Reflect.get(target, prop);
			if (typeof value !== "function") return value;
			if (prop !== "get" && prop !== "getByName") return bindTo(value, target);
			return (...args: unknown[]) => {
				const stub = Reflect.apply(value, target, args) as { fetch: (...a: unknown[]) => Promise<Response> };
				return new Proxy(stub, {
					get(s, p) {
						const v = Reflect.get(s, p);
						if (p === "fetch" && typeof v === "function")
							return (...a: unknown[]) => timed("do", () => Reflect.apply(v, s, a) as Promise<Response>);
						return typeof v === "function" ? bindTo(v, s) : v;
					},
				});
			};
		},
	});
}

const INSTRUMENTED = Symbol("instrumented env");
const envs = new WeakMap<object, Env>();

/** The env with D1, R2, Durable Objects, AI and Vectorize timed. Memoised per env object. */
export function instrumentEnv(env: Env): Env {
	if ((env as unknown as Record<symbol, unknown>)[INSTRUMENTED]) return env;
	const hit = envs.get(env);
	if (hit) return hit;
	const wrapped = new Map<PropertyKey, unknown>();
	const wrap = (prop: PropertyKey, value: unknown): unknown => {
		if (!value || typeof value !== "object") return value;
		switch (prop) {
			case "DB":
				return instrumentD1(value as D1Database);
			case "BUCKET":
				return instrumentMethods(value, "r2");
			case "AI":
			case "MEDIA_INDEX":
				return instrumentMethods(value, "ai");
			case "VIDEO_ROOM":
			case "TEAM_ROOM":
				return instrumentNamespace(value);
			default:
				return value;
		}
	};
	const proxy = new Proxy(env, {
		get(target, prop) {
			if (prop === INSTRUMENTED) return true;
			const value = Reflect.get(target, prop);
			if (typeof prop === "symbol") return value;
			if (!wrapped.has(prop)) wrapped.set(prop, wrap(prop, value));
			return wrapped.get(prop);
		},
	});
	envs.set(env, proxy);
	return proxy;
}

// ---------------------------------------------------------------------------
// Header

const ms = (v: number) => Math.round(v * 10) / 10;

/**
 * `total;dur=…, auth;dur=…, d1;dur=…;desc="5 queries, 3 trips, 9 statements", …`.
 * D1 "queries" are requests to D1 (one per statement run alone, one per
 * batch); "statements" counts every SQL statement, batched or not.
 */
export function serverTimingHeader(timing: RequestTiming): string {
	const parts = [`total;dur=${ms(performance.now() - timing.start)}`];
	if (timing.authMs > 0) parts.push(`auth;dur=${ms(timing.authMs)}`);
	const labels: Record<TimingCategory, string> = {
		d1: "queries",
		r2: "calls",
		mux: "calls",
		do: "calls",
		ai: "calls",
	};
	for (const category of ["d1", "r2", "mux", "do", "ai"] as const) {
		const span = timing.spans[category];
		if (!span) continue;
		const busy = span.inFlight > 0 ? span.busyMs + performance.now() - span.since : span.busyMs;
		const statements = category === "d1" ? `, ${span.statements} statements` : "";
		parts.push(
			`${category};dur=${ms(busy)};desc="${span.count} ${labels[category]}, ${span.trips} trip${span.trips === 1 ? "" : "s"}${statements}"`,
		);
	}
	if (timing.internalCalls > 0) parts.push(`internal;desc="${timing.internalCalls} calls"`);
	parts.push(`isolate;desc="${timing.cold ? "cold" : "warm"}"`);
	return parts.join(", ");
}
