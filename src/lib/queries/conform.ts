import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api, queryString } from "#/lib/api.ts";
import type { ConformFormat, ConformMap } from "#shared/operations/conform.ts";

/* Offline editing for a folder (shared/operations/conform.ts):
   - the conform map (GET /api/folders/:id/conform), every page, with signed
     proxy URLs (they last six hours, so the map refetches when stale);
   - the map as a file (ale, csv or json) to save next to the proxies;
   - asking Mux for MP4 proxies of clips without a proxy file
     (POST /api/conform/proxies), which costs money and needs a member. */

export type ConformKind = "raw" | "cut" | "all";

export const CONFORM_KEY = ["conform"] as const;

/** Pages a dialog follows before it stops (1,000 clips each). */
const MAX_PAGES = 20;

const mapPath = (folderId: string, query: Record<string, string | number | boolean | undefined>) =>
	`/api/folders/${encodeURIComponent(folderId)}/conform${queryString(query)}`;

export function conformMapQueryOptions(folderId: string, kind: ConformKind) {
	return queryOptions({
		queryKey: [...CONFORM_KEY, folderId, kind] as const,
		queryFn: async ({ signal }): Promise<ConformMap> => {
			let cursor: string | undefined;
			let first: ConformMap | null = null;
			const data: ConformMap["data"] = [];
			for (let page = 0; page < MAX_PAGES; page += 1) {
				const map: ConformMap = await api<ConformMap>(mapPath(folderId, { kind, cursor }), { signal });
				first ??= map;
				data.push(...map.data);
				cursor = map.nextCursor ?? undefined;
				if (!cursor) break;
			}
			if (!first) throw new Error("no conform map");
			const count = (status: string) => data.filter((c) => c.proxy.status === status).length;
			return {
				...first,
				data,
				nextCursor: cursor ?? null,
				summary: {
					clips: data.length,
					proxiesReady: count("ready"),
					proxiesPreparing: count("preparing"),
					proxiesMissing: count("missing"),
					proxiesUnavailable: count("unavailable"),
					proxyBytes: data.reduce(
						(n, c) => n + (c.proxy.status === "ready" ? (c.proxy.sizeBytes ?? 0) : 0),
						0,
					),
					originalBytes: data.reduce((n, c) => n + (c.original.sizeBytes ?? 0), 0),
				},
			};
		},
		/* Signed URLs last six hours; anything older than ten minutes is re-read. */
		staleTime: 10 * 60_000,
	});
}

/** The map; re-read every 15 s while Mux is still preparing proxies. */
export function useConformMap(folderId: string, kind: ConformKind) {
	return useQuery({
		...conformMapQueryOptions(folderId, kind),
		refetchInterval: (query) => ((query.state.data?.summary.proxiesPreparing ?? 0) > 0 ? 15_000 : false),
	});
}

/** The map as a file (the first 1,000 clips), named by the server. */
export async function fetchConformFile(
	folderId: string,
	kind: ConformKind,
	format: ConformFormat,
	signal?: AbortSignal,
): Promise<{ filename: string; text: string }> {
	const res = await fetch(mapPath(folderId, { kind, format }), { signal, credentials: "same-origin" });
	if (!res.ok) {
		let message = `Request failed (${res.status})`;
		let code = "http_error";
		try {
			const body = (await res.json()) as { error: { code: string; message: string } };
			message = body.error.message;
			code = body.error.code;
		} catch {}
		throw new ApiRequestError(res.status, code, message);
	}
	const match = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "");
	return { filename: match?.[1] ?? `conform.${format}`, text: await res.text() };
}

export function usePrepareProxies(folderId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () =>
			api<{ requested: number; remaining: number }>("/api/conform/proxies", { body: { folderId } }),
		onSettled: () => queryClient.invalidateQueries({ queryKey: [...CONFORM_KEY, folderId] }),
	});
}
