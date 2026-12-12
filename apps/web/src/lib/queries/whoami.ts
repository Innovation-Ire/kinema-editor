import { queryOptions, useQuery } from "@tanstack/react-query";
import { api } from "#/lib/api.ts";
import type { WhoAmIResponse } from "#shared/api.ts";
import { QUERY_KEYS } from "#shared/contract.ts";

/* The signed-in user, their team (implicit: everyone belongs to one) and
   what they may do (scopes ∩ role). Access signs every request, so this
   never 401s in normal use; it changes when an admin edits a role
   (team.changed refetches it). */
export function whoamiQueryOptions() {
	return queryOptions({
		queryKey: QUERY_KEYS.whoami(),
		queryFn: ({ signal }) => api<WhoAmIResponse>("/api/whoami", { signal }),
		staleTime: 5 * 60_000,
	});
}

export function useWhoAmI() {
	return useQuery(whoamiQueryOptions());
}

/** Viewers can watch and comment but not upload, move or delete. */
export function useCanEdit() {
	const { data } = useWhoAmI();
	return data ? data.user.role !== "viewer" : false;
}
