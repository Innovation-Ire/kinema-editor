import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import { api } from "#/lib/api.ts";
import type { qcProfileResponseSchema, UpdateQcProfileBody } from "#shared/operations/qc.ts";

/* The team's QC profile, the thresholds every QC run is judged against
   (GET/PATCH /api/qc/profile). Reading is open to everyone; changing it is
   for admins. Every write sends the etag it read as If-Match, so two admins
   can't silently overwrite each other: a 412 means someone else changed it
   first, and the caller refetches. */

export type QcProfileResponse = z.infer<typeof qcProfileResponseSchema>;

const PATH = "/api/qc/profile";
export const QC_PROFILE_KEY = ["qc-profile"] as const;

export function qcProfileQueryOptions() {
	return queryOptions({
		queryKey: QC_PROFILE_KEY,
		queryFn: ({ signal }) => api<QcProfileResponse>(PATH, { signal }),
	});
}

export function useQcProfile(options?: { enabled?: boolean }) {
	return useQuery({ ...qcProfileQueryOptions(), enabled: options?.enabled ?? true });
}

export function useUpdateQcProfile() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ body, etag }: { body: UpdateQcProfileBody; etag: string }) =>
			api<QcProfileResponse>(PATH, { method: "PATCH", body, ifMatch: etag }),
		/* Each section merges into the cached profile at once; the response
		   (or the refetch after an error) settles it. */
		onMutate: async ({ body }) => {
			await queryClient.cancelQueries({ queryKey: QC_PROFILE_KEY });
			const previous = queryClient.getQueryData<QcProfileResponse>(QC_PROFILE_KEY);
			if (previous && !body.reset) {
				const profile = { ...previous.profile } as Record<string, object>;
				for (const [section, change] of Object.entries(body))
					if (change && typeof change === "object") profile[section] = { ...profile[section], ...change };
				queryClient.setQueryData<QcProfileResponse>(QC_PROFILE_KEY, {
					...previous,
					profile: profile as QcProfileResponse["profile"],
				});
			}
		},
		onSuccess: (data) => queryClient.setQueryData(QC_PROFILE_KEY, data),
		/* A 412 leaves a stale etag behind: read the profile again either way. */
		onError: () => void queryClient.invalidateQueries({ queryKey: QC_PROFILE_KEY }),
	});
}
