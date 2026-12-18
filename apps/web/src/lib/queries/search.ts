import { keepPreviousData, queryOptions, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, queryString } from "#/lib/api.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { type ListResponse, QUERY_KEYS, type SearchHit, type VideoKind } from "#shared/contract.ts";

/* The search page (GET /api/search, shared/operations/folders.ts). Two
   requests, so the media index's slower answer never holds up the rest:
   - names and words: folders, videos, comments and transcripts, grouped
     by type in the server's order;
   - moments: timed hits in the picture, the speech and shot tags
     (types=frames,speech,shots), best first. A team without the index, or
     a key without media:read, just has none.
   Both take the page's filters: `ancestor` (a folder and everything below
   it) and `kind` (cuts or raw clips). One page each, at the server's
   largest size: a search page shows the best matches, not every one.

   Names follow every key (TanStack Query cancels the request a key
   replaces); moments wait MOMENTS_DEBOUNCE_MS for a pause, since each
   request embeds the query. The previous results stay on screen while the
   next ones load, so the list never empties between keystrokes. */

const PAGE = 200;
const MOMENTS_PAGE = 100;
const MOMENTS_DEBOUNCE_MS = 150;

export type SearchFilters = { q: string; kind?: VideoKind; folderId?: string };

function searchOptions(filters: SearchFilters, part: "names" | "moments") {
	const q = filters.q.trim();
	return queryOptions({
		queryKey: [...QUERY_KEYS.search(q), part, filters.folderId ?? null, filters.kind ?? null] as const,
		queryFn: ({ signal }) =>
			api<ListResponse<SearchHit>>(
				`/api/search${queryString({
					q,
					types: part === "moments" ? "frames,speech,shots" : undefined,
					ancestor: filters.folderId,
					kind: filters.kind,
					limit: part === "moments" ? MOMENTS_PAGE : PAGE,
				})}`,
				{ signal },
			),
		enabled: q.length > 0 && (part === "names" || !isStandalone()),
		staleTime: 15_000,
		placeholderData: keepPreviousData,
	});
}

export function useSearchResults(filters: SearchFilters) {
	const names = useQuery(searchOptions(filters, "names"));
	const [momentsQ, setMomentsQ] = useState(filters.q);
	useEffect(() => {
		const timer = window.setTimeout(() => setMomentsQ(filters.q), MOMENTS_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [filters.q]);
	const moments = useQuery({ ...searchOptions({ ...filters, q: momentsQ }, "moments"), retry: false });
	return { names, moments };
}
