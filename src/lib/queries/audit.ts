import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "#/lib/api.ts";
import { API_QUERY_KEYS, type AuditEntry } from "#shared/api.ts";
import type { ListResponse } from "#shared/contract.ts";

/* The audit log (admins only), newest first, a page at a time: each page's
   nextCursor is the cursor of the next. */

export type AuditFilters = {
	keyId?: string;
	userId?: string;
	operation?: string;
	/** A resource id named in the request's path. */
	target?: string;
	/** Epoch milliseconds, inclusive. */
	since?: number;
	/** Epoch milliseconds, exclusive. */
	until?: number;
};

const PAGE_SIZE = 50;

export function auditSearch(filters: AuditFilters) {
	const params = new URLSearchParams();
	if (filters.keyId) params.set("keyId", filters.keyId);
	if (filters.userId) params.set("userId", filters.userId);
	if (filters.operation) params.set("operation", filters.operation);
	if (filters.target) params.set("target", filters.target);
	if (filters.since !== undefined) params.set("since", String(filters.since));
	if (filters.until !== undefined) params.set("until", String(filters.until));
	return params.toString();
}

export function useAuditLog(filters: AuditFilters, options?: { enabled?: boolean }) {
	const filterKey = auditSearch(filters);
	return useInfiniteQuery({
		queryKey: API_QUERY_KEYS.audit(filterKey),
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) => {
			const params = new URLSearchParams(filterKey);
			params.set("limit", String(PAGE_SIZE));
			if (pageParam !== null) params.set("cursor", pageParam);
			return api<ListResponse<AuditEntry>>(`/api/audit?${params}`, { signal });
		},
		getNextPageParam: (page) => page.nextCursor,
		enabled: options?.enabled ?? true,
	});
}
