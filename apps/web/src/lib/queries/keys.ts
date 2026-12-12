import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import { api, fetchAll } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	API_QUERY_KEYS,
	type ApiKey,
	type ApiKeySecretResponse,
	type createApiKeyBody,
	type updateApiKeyBody,
} from "#shared/api.ts";

/** Every key, all pages: a team has dozens at most. */
type ApiKeyList = { data: ApiKey[] };

/* API keys: the list (your own, or everyone's for admins), create and
   rotate (both return the secret once; rotate returns a new key and revokes
   the old one), narrowing edits, and revoke. Revoke is optimistic: the row
   turns revoked at once and goes back if the request fails. */

const keyPath = (keyId: string) => `/api/keys/${encodeURIComponent(keyId)}`;

export function apiKeysQueryOptions() {
	return queryOptions({
		queryKey: API_QUERY_KEYS.keys(),
		queryFn: async ({ signal }): Promise<ApiKeyList> => ({
			data: await fetchAll<ApiKey>("/api/keys", { signal }),
		}),
	});
}

export function useApiKeys(options?: { enabled?: boolean }) {
	return useQuery({ ...apiKeysQueryOptions(), enabled: options?.enabled ?? true });
}

export type CreateApiKeyInput = z.input<typeof createApiKeyBody>;
export type UpdateApiKeyInput = z.input<typeof updateApiKeyBody>;

function upsertKey(keys: ApiKey[], key: ApiKey) {
	return keys.some((entry) => entry.id === key.id)
		? keys.map((entry) => (entry.id === key.id ? key : entry))
		: [key, ...keys];
}

export function useCreateApiKey() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (body: CreateApiKeyInput) =>
			api<ApiKeySecretResponse>("/api/keys", { method: "POST", body, idempotencyKey: crypto.randomUUID() }),
		onSuccess: ({ key }) => {
			queryClient.setQueryData<ApiKeyList>(API_QUERY_KEYS.keys(), (data) =>
				data ? { data: upsertKey(data.data, key) } : data,
			);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: API_QUERY_KEYS.keys() }),
	});
}

export function useUpdateApiKey() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ keyId, body }: { keyId: string; body: UpdateApiKeyInput }) =>
			api<{ key: ApiKey }>(keyPath(keyId), { method: "PATCH", body }),
		onSuccess: ({ key }) => {
			queryClient.setQueryData<ApiKeyList>(API_QUERY_KEYS.keys(), (data) =>
				data ? { data: upsertKey(data.data, key) } : data,
			);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: API_QUERY_KEYS.keys() }),
	});
}

export function useRotateApiKey() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ keyId }: { keyId: string }) =>
			api<ApiKeySecretResponse>(`${keyPath(keyId)}/rotate`, { method: "POST" }),
		onSuccess: ({ key }, { keyId }) => {
			const now = Date.now();
			queryClient.setQueryData<ApiKeyList>(API_QUERY_KEYS.keys(), (data) =>
				data
					? {
							data: upsertKey(
								data.data.map((entry) => (entry.id === keyId ? { ...entry, revokedAt: now } : entry)),
								key,
							),
						}
					: data,
			);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: API_QUERY_KEYS.keys() }),
	});
}

export function useRevokeApiKey() {
	const queryClient = useQueryClient();
	const queryKey = API_QUERY_KEYS.keys();
	return useMutation({
		mutationFn: ({ keyId }: { keyId: string }) => api<{ key: ApiKey }>(keyPath(keyId), { method: "DELETE" }),
		onMutate: async ({ keyId }) => {
			await queryClient.cancelQueries({ queryKey });
			const previous = queryClient.getQueryData<ApiKeyList>(queryKey);
			if (previous) {
				const now = Date.now();
				queryClient.setQueryData<ApiKeyList>(queryKey, {
					data: previous.data.map((key) => (key.id === keyId ? { ...key, revokedAt: now } : key)),
				});
			}
			return { previous };
		},
		onError: (error, _variables, context) => {
			if (context?.previous) queryClient.setQueryData(queryKey, context.previous);
			toastApiError("Couldn’t revoke the key", error);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey }),
	});
}
