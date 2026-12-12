import {
	type InfiniteData,
	infiniteQueryOptions,
	queryOptions,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import type { z } from "zod";
import { api, queryString } from "#/lib/api.ts";
import type {
	markReadResultSchema,
	Notification,
	NotificationList,
	NotificationType,
} from "#shared/operations/social.ts";

/* Your inbox (GET /api/notifications, POST /api/notifications/read;
   shared/operations/social.ts). The list pages by cursor; every page
   carries the unread count, which also feeds the sidebar's badge.

   Marking read is optimistic: the rows change at once, and the count comes
   from the server's answer. A row marked read stays in an "Unread only"
   list until the list is fetched again, so nothing moves under the
   pointer. New notifications arrive through the events stream
   (components/inbox/inbox-live.ts), which invalidates everything here. */

export type NotificationFilters = { unread: boolean; types: readonly NotificationType[] | null };
type MarkReadResult = z.infer<typeof markReadResultSchema>;

const PAGE = 50;
export const NOTIFICATIONS_KEY = ["notifications"] as const;
const LIST_KEY = [...NOTIFICATIONS_KEY, "list"] as const;
const COUNT_KEY = [...NOTIFICATIONS_KEY, "unread-count"] as const;

export function notificationsQueryOptions(filters: NotificationFilters) {
	return infiniteQueryOptions({
		queryKey: [...LIST_KEY, filters.unread, filters.types?.join(",") ?? null] as const,
		queryFn: ({ signal, pageParam }) =>
			api<NotificationList>(
				`/api/notifications${queryString({
					unread: filters.unread ? true : undefined,
					type: filters.types?.join(","),
					limit: PAGE,
					cursor: pageParam,
				})}`,
				{ signal },
			),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.nextCursor,
	});
}

export function useNotifications(filters: NotificationFilters) {
	const queryClient = useQueryClient();
	const query = useInfiniteQuery(notificationsQueryOptions(filters));
	/* The first page's count is the badge's too. */
	const count = query.data?.pages[0]?.unreadCount;
	const fetchedAt = query.dataUpdatedAt;
	useEffect(() => {
		if (count !== undefined && fetchedAt > 0) queryClient.setQueryData(COUNT_KEY, count);
	}, [count, fetchedAt, queryClient]);
	return query;
}

export function unreadCountQueryOptions() {
	return queryOptions({
		queryKey: COUNT_KEY,
		queryFn: async ({ signal }) =>
			(
				await api<NotificationList>(`/api/notifications${queryString({ unread: true, limit: 1 })}`, {
					signal,
				})
			).unreadCount,
		staleTime: 30_000,
	});
}

export function useUnreadCount() {
	return useQuery(unreadCountQueryOptions());
}

type MarkRead = { ids: readonly string[]; read: boolean } | { all: true };

/* Read (or unread) by id, or everything. */
export function useMarkRead() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (change: MarkRead) =>
			api<MarkReadResult>("/api/notifications/read", {
				method: "POST",
				body: "all" in change ? { all: true } : { ids: change.ids, read: change.read },
			}),
		onMutate: (change) => {
			void queryClient.cancelQueries({ queryKey: LIST_KEY });
			const saved = queryClient.getQueriesData<InfiniteData<NotificationList>>({ queryKey: LIST_KEY });
			const now = Date.now();
			const ids = "all" in change ? null : new Set(change.ids);
			const read = "all" in change ? true : change.read;
			const edit = (item: Notification): Notification =>
				ids === null || ids.has(item.id) ? { ...item, readAt: read ? (item.readAt ?? now) : null } : item;
			queryClient.setQueriesData<InfiniteData<NotificationList>>({ queryKey: LIST_KEY }, (data) =>
				data ? { ...data, pages: data.pages.map((page) => ({ ...page, data: page.data.map(edit) })) } : data,
			);
			const count = queryClient.getQueryData<number>(COUNT_KEY);
			if (count !== undefined && "all" in change) queryClient.setQueryData(COUNT_KEY, 0);
			return { saved, count };
		},
		onSuccess: (result) => queryClient.setQueryData(COUNT_KEY, result.unreadCount),
		onError: (_error, _change, context) => {
			for (const [key, data] of context?.saved ?? []) queryClient.setQueryData(key, data);
			if (context?.count !== undefined) queryClient.setQueryData(COUNT_KEY, context.count);
		},
	});
}
