// What every command gets: its flags, JSON mode, lazily resolved credentials
// and API client, and paging. The team is implicit in API v2.

import type { ListResponse } from "#shared/contract.ts";
import { KinemaApi, listAll, type Page } from "./api.ts";
import { int, str, type Values } from "./bodies.ts";
import { type Credentials, defaultKeyStore, type KeyStore, resolveCredentials } from "./credentials.ts";
import { UsageError } from "./errors.ts";
import { emitJson, warn } from "./format.ts";
import { loadConfig } from "./state.ts";
import { versionInfo } from "./version.ts";

export type Ctx = {
	values: Values;
	json: boolean;
	store: KeyStore;
	credentials(): Promise<Credentials>;
	api(): Promise<KinemaApi>;
	/** A client for another server (an upload saved against it), with that server's credentials. */
	apiFor(server: string): Promise<KinemaApi>;
	/**
	 * A list command's page: `--limit` (page size, 1 to 200), `--cursor` (a
	 * nextCursor to continue from) and `--all` (follow nextCursor to the end).
	 */
	paged<T>(command: string, fetchPage: (page: Page) => Promise<ListResponse<T>>): Promise<ListResponse<T>>;
	/** With --json, prints `data` on stdout; otherwise runs `human`. */
	result(data: unknown, human: () => void): void;
};

export function createContext(values: Values, store: KeyStore = defaultKeyStore()): Ctx {
	const json = values.json === true;
	const interactive = Boolean(process.stdin.isTTY) && !json;
	// Only a checkout talks to the local dev Worker by default.
	const fallbackServer = versionInfo().runtime === "source" ? undefined : null;
	let credentials: Promise<Credentials> | null = null;
	const apis = new Map<string, Promise<KinemaApi>>();
	if (values.team !== undefined) {
		warn("--team is ignored: every caller belongs to one team, which the API picks");
	}

	const ctx: Ctx = {
		values,
		json,
		store,
		credentials() {
			credentials ??= resolveCredentials({
				flagServer: str(values, "server"),
				local: values.local === true,
				config: loadConfig(),
				store,
				interactive,
				fallbackServer,
			});
			return credentials;
		},
		async api() {
			const { server } = await ctx.credentials();
			return ctx.apiFor(server);
		},
		apiFor(server) {
			let api = apis.get(server);
			if (!api) {
				api = (async () => {
					const own = await ctx.credentials();
					const creds =
						own.server === server
							? own
							: await resolveCredentials({
									flagServer: server,
									config: loadConfig(),
									store,
									interactive,
									fallbackServer,
								});
					return new KinemaApi(server, creds.auth);
				})();
				apis.set(server, api);
			}
			return api;
		},
		async paged(command, fetchPage) {
			const limit = int(values, "limit", command);
			if (limit !== undefined && (limit < 1 || limit > 200)) {
				throw new UsageError("--limit must be 1 to 200", command);
			}
			const cursor = str(values, "cursor");
			if (values.all !== true) return await fetchPage({ limit, cursor });
			return await listAll((next) => fetchPage({ limit: limit ?? 200, cursor: next }), { cursor });
		},
		result(data, human) {
			if (json) emitJson(data);
			else human();
		},
	};
	return ctx;
}
