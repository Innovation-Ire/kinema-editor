import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import { api } from "#/lib/api.ts";
import type { policyResultSchema, StoragePolicy } from "#shared/schemas/storage.ts";

/* The team's storage-class lifecycle policy (admins): which kinds move to
   Infrequent Access after how many days, and the bucket rules it maps to
   (GET/PUT /api/storage/policy). A dry run (?dryRun=true) saves nothing
   and answers with the rules the policy would write. */

export type StoragePolicyResult = z.infer<typeof policyResultSchema>;

const PATH = "/api/storage/policy";
export const STORAGE_POLICY_KEY = ["storage-policy"] as const;

export function storagePolicyQueryOptions() {
	return queryOptions({
		queryKey: STORAGE_POLICY_KEY,
		queryFn: ({ signal }) => api<StoragePolicyResult>(PATH, { signal }),
	});
}

export function useStoragePolicy(options?: { enabled?: boolean }) {
	return useQuery({ ...storagePolicyQueryOptions(), enabled: options?.enabled ?? true });
}

/* The rules a policy would write, without saving it. */
export function useStoragePolicyDryRun(policy: StoragePolicy | null) {
	return useQuery({
		queryKey: [...STORAGE_POLICY_KEY, "dry-run", policy] as const,
		queryFn: ({ signal }) =>
			api<StoragePolicyResult>(`${PATH}?dryRun=true`, { method: "PUT", body: policy, signal }),
		enabled: policy !== null,
		staleTime: Number.POSITIVE_INFINITY,
	});
}

export function useSaveStoragePolicy() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (policy: StoragePolicy) => api<StoragePolicyResult>(PATH, { method: "PUT", body: policy }),
		onSuccess: (data) => queryClient.setQueryData(STORAGE_POLICY_KEY, data),
	});
}
