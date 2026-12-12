import { queryOptions, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import { api, fetchAll, queryString } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	API_QUERY_KEYS,
	type createWebhookBody,
	type updateWebhookBody,
	type Webhook,
	type WebhookDelivery,
	type WebhookSecretResponse,
} from "#shared/api.ts";
import type { ListResponse } from "#shared/contract.ts";

/** Every subscription, all pages: a team has a handful. */
type WebhookList = { data: Webhook[] };

const DELIVERIES_PAGE = 50;

/* Outgoing webhooks and their deliveries. Create and rotate return the
   signing secret once. The enabled switch is optimistic: it flips at once
   and goes back if the request fails. */

const webhookPath = (webhookId: string) => `/api/webhooks/${encodeURIComponent(webhookId)}`;

export function webhooksQueryOptions() {
	return queryOptions({
		queryKey: API_QUERY_KEYS.webhooks(),
		queryFn: async ({ signal }): Promise<WebhookList> => ({
			data: await fetchAll<Webhook>("/api/webhooks", { signal }),
		}),
	});
}

export function useWebhooks() {
	return useQuery(webhooksQueryOptions());
}

/* Newest first, a page at a time (the table loads more as it scrolls). */
export function useWebhookDeliveries(webhookId: string) {
	return useInfiniteQuery({
		queryKey: API_QUERY_KEYS.deliveries(webhookId),
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			api<ListResponse<WebhookDelivery>>(
				`${webhookPath(webhookId)}/deliveries${queryString({ limit: DELIVERIES_PAGE, cursor: pageParam })}`,
				{ signal },
			),
		getNextPageParam: (page) => page.nextCursor,
		/* Retries land in the background; keep the table current while it's open. */
		refetchInterval: 15_000,
	});
}

export type CreateWebhookInput = z.input<typeof createWebhookBody>;
export type UpdateWebhookInput = z.input<typeof updateWebhookBody>;

function replaceWebhook(data: WebhookList | undefined, webhook: Webhook) {
	if (!data) return data;
	return data.data.some((entry) => entry.id === webhook.id)
		? { data: data.data.map((entry) => (entry.id === webhook.id ? webhook : entry)) }
		: { data: [webhook, ...data.data] };
}

export function useCreateWebhook() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (body: CreateWebhookInput) =>
			api<WebhookSecretResponse>("/api/webhooks", {
				method: "POST",
				body,
				idempotencyKey: crypto.randomUUID(),
			}),
		onSuccess: ({ webhook }) => {
			queryClient.setQueryData<WebhookList>(API_QUERY_KEYS.webhooks(), (data) =>
				replaceWebhook(data, webhook),
			);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: API_QUERY_KEYS.webhooks() }),
	});
}

/* Any field; `enabled` alone is the list's switch, applied optimistically. */
export function useUpdateWebhook() {
	const queryClient = useQueryClient();
	const queryKey = API_QUERY_KEYS.webhooks();
	return useMutation({
		mutationFn: ({ webhookId, body }: { webhookId: string; body: UpdateWebhookInput }) =>
			api<{ webhook: Webhook }>(webhookPath(webhookId), { method: "PATCH", body }),
		onMutate: async ({ webhookId, body }) => {
			await queryClient.cancelQueries({ queryKey });
			const previous = queryClient.getQueryData<WebhookList>(queryKey);
			if (previous && body.enabled !== undefined) {
				const enabled = body.enabled;
				queryClient.setQueryData<WebhookList>(queryKey, {
					data: previous.data.map((webhook) =>
						webhook.id === webhookId
							? { ...webhook, enabled, disabledReason: enabled ? null : webhook.disabledReason }
							: webhook,
					),
				});
			}
			return { previous };
		},
		onError: (error, { body }, context) => {
			if (context?.previous) queryClient.setQueryData(queryKey, context.previous);
			toastApiError(
				body.enabled === undefined
					? "Couldn’t update the webhook"
					: body.enabled
						? "Couldn’t turn the webhook on"
						: "Couldn’t turn the webhook off",
				error,
			);
		},
		onSuccess: ({ webhook }) => {
			queryClient.setQueryData<WebhookList>(queryKey, (data) => replaceWebhook(data, webhook));
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey }),
	});
}

export function useDeleteWebhook() {
	const queryClient = useQueryClient();
	const queryKey = API_QUERY_KEYS.webhooks();
	return useMutation({
		mutationFn: ({ webhookId }: { webhookId: string }) =>
			api<{ webhook: Webhook }>(webhookPath(webhookId), { method: "DELETE" }),
		onMutate: async ({ webhookId }) => {
			await queryClient.cancelQueries({ queryKey });
			const previous = queryClient.getQueryData<WebhookList>(queryKey);
			if (previous) {
				queryClient.setQueryData<WebhookList>(queryKey, {
					data: previous.data.filter((webhook) => webhook.id !== webhookId),
				});
			}
			return { previous };
		},
		onError: (error, _variables, context) => {
			if (context?.previous) queryClient.setQueryData(queryKey, context.previous);
			toastApiError("Couldn’t delete the webhook", error);
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey }),
	});
}

export function useRotateWebhookSecret() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ webhookId }: { webhookId: string }) =>
			api<WebhookSecretResponse>(`${webhookPath(webhookId)}/rotate-secret`, { method: "POST" }),
		onSuccess: ({ webhook }) => {
			queryClient.setQueryData<WebhookList>(API_QUERY_KEYS.webhooks(), (data) =>
				replaceWebhook(data, webhook),
			);
		},
		onError: (error) => toastApiError("Couldn’t rotate the signing secret", error),
	});
}

export function useTestWebhook() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ webhookId }: { webhookId: string }) =>
			api<{ delivery: WebhookDelivery }>(`${webhookPath(webhookId)}/test`, { method: "POST" }),
		onError: (error) => toastApiError("Couldn’t send the test event", error),
		onSettled: (_data, _error, { webhookId }) => {
			void queryClient.invalidateQueries({ queryKey: API_QUERY_KEYS.deliveries(webhookId) });
			void queryClient.invalidateQueries({ queryKey: API_QUERY_KEYS.webhooks() });
		},
	});
}
