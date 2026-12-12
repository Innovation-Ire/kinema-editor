import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, fetchAll, queryString } from "#/lib/api.ts";
import type { Video } from "#shared/contract.ts";
import type { Collection, SmartFilter } from "#shared/schemas/selects.ts";

/* Collections (/api/collections*, shared/schemas/selects.ts): saved
   groups of videos. Manual ones are a list you add to and take from; smart
   ones are a stored GET /videos query, evaluated live on every read.

   The sidebar reads the whole list; a collection's page reads the
   collection and its videos. Writes refresh both. A manual collection's
   order is the order videos were added: the API has no reorder, so moving
   a video takes the run from the first changed place to the end out and
   appends it again in the new order (useReorderCollection). */

export const COLLECTIONS_KEY = ["collections"] as const;
const collectionPath = (id: string) => `/api/collections/${encodeURIComponent(id)}`;

export function collectionsQueryOptions() {
	return queryOptions({
		queryKey: [...COLLECTIONS_KEY, "list"] as const,
		queryFn: ({ signal }) =>
			fetchAll<Collection>(`/api/collections${queryString({ sort: "name" })}`, { signal }),
		staleTime: 30_000,
	});
}

export function useCollections(options?: { enabled?: boolean }) {
	return useQuery({ ...collectionsQueryOptions(), enabled: options?.enabled ?? true });
}

export function collectionQueryOptions(id: string) {
	return queryOptions({
		queryKey: [...COLLECTIONS_KEY, "one", id] as const,
		queryFn: async ({ signal }) =>
			(await api<{ collection: Collection }>(collectionPath(id), { signal })).collection,
	});
}

export function useCollection(id: string) {
	return useQuery(collectionQueryOptions(id));
}

export function collectionVideosQueryOptions(id: string) {
	return queryOptions({
		queryKey: [...COLLECTIONS_KEY, "videos", id] as const,
		queryFn: ({ signal }) => fetchAll<Video>(`${collectionPath(id)}/videos`, { signal }),
	});
}

export function useCollectionVideos(id: string) {
	return useQuery(collectionVideosQueryOptions(id));
}

function useRefresh() {
	const queryClient = useQueryClient();
	return (collection?: Collection) => {
		if (collection) queryClient.setQueryData(collectionQueryOptions(collection.id).queryKey, collection);
		void queryClient.invalidateQueries({ queryKey: COLLECTIONS_KEY });
	};
}

export type NewCollection =
	| { kind: "manual"; name: string; videoIds?: readonly string[]; folderId?: string | null }
	| { kind: "smart"; name: string; filter: SmartFilter; description?: string; folderId?: string | null };

export function useCreateCollection() {
	const refresh = useRefresh();
	return useMutation({
		mutationFn: (body: NewCollection) =>
			api<{ collection: Collection }>("/api/collections", {
				method: "POST",
				body: { ...body, folderId: body.folderId ?? undefined },
				idempotencyKey: crypto.randomUUID(),
			}),
		onSuccess: ({ collection }) => refresh(collection),
	});
}

/* Rename, or replace a smart collection's filter. Carries the etag.
   Optimistic for the name and description (the sidebar and the page show
   them at once; a failure puts them back). A new filter changes the videos,
   so those wait for the server. */
export function useUpdateCollection() {
	const queryClient = useQueryClient();
	const refresh = useRefresh();
	return useMutation({
		mutationFn: ({
			collection,
			patch,
		}: {
			collection: Collection;
			patch: { name?: string; description?: string | null; filter?: SmartFilter };
		}) =>
			api<{ collection: Collection }>(collectionPath(collection.id), {
				method: "PATCH",
				body: patch,
				ifMatch: collection.etag,
			}),
		onMutate: async ({ collection, patch }) => {
			const one = collectionQueryOptions(collection.id).queryKey;
			const list = collectionsQueryOptions().queryKey;
			await Promise.all([
				queryClient.cancelQueries({ queryKey: one }),
				queryClient.cancelQueries({ queryKey: list }),
			]);
			const previous = { one: queryClient.getQueryData(one), list: queryClient.getQueryData(list) };
			const names = {
				...(patch.name !== undefined ? { name: patch.name } : {}),
				...(patch.description !== undefined ? { description: patch.description } : {}),
			};
			if (previous.one) queryClient.setQueryData(one, { ...previous.one, ...names });
			if (previous.list)
				queryClient.setQueryData(
					list,
					previous.list.map((item) => (item.id === collection.id ? { ...item, ...names } : item)),
				);
			return { previous };
		},
		onSuccess: ({ collection }) => refresh(collection),
		onError: (_error, { collection }, context) => {
			if (context?.previous.one)
				queryClient.setQueryData(collectionQueryOptions(collection.id).queryKey, context.previous.one);
			if (context?.previous.list)
				queryClient.setQueryData(collectionsQueryOptions().queryKey, context.previous.list);
			void queryClient.invalidateQueries({ queryKey: COLLECTIONS_KEY });
		},
	});
}

export function useDeleteCollection() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (collection: Collection) =>
			api<{ deleted: boolean }>(collectionPath(collection.id), { method: "DELETE" }),
		onSuccess: (_result, collection) => {
			queryClient.removeQueries({ queryKey: collectionQueryOptions(collection.id).queryKey });
			queryClient.removeQueries({ queryKey: collectionVideosQueryOptions(collection.id).queryKey });
			void queryClient.invalidateQueries({ queryKey: [...COLLECTIONS_KEY, "list"] });
		},
	});
}

/* Add to and take from a manual collection. */
export function useCollectionMembers() {
	const refresh = useRefresh();
	return useMutation({
		mutationFn: ({
			collectionId,
			add,
			remove,
		}: {
			collectionId: string;
			add?: readonly string[];
			remove?: readonly string[];
		}) =>
			api<{ collection: Collection }>(`${collectionPath(collectionId)}/videos`, {
				method: "POST",
				body: { add, remove },
			}),
		onSuccess: ({ collection }) => refresh(collection),
	});
}

/* A new order for a manual collection. The run from the first place that
   changed to the end comes out and goes back in, in the new order; if the
   second step fails, the old run goes back so no video is lost. The list
   shows the new order at once and returns to the old one on failure. */
export function useReorderCollection() {
	const queryClient = useQueryClient();
	const refresh = useRefresh();
	return useMutation({
		mutationFn: async ({
			collectionId,
			from,
			to,
		}: {
			collectionId: string;
			from: string[];
			to: string[];
		}) => {
			const start = to.findIndex((id, index) => from[index] !== id);
			if (start === -1) return null;
			const run = to.slice(start);
			const path = `${collectionPath(collectionId)}/videos`;
			await api(path, { method: "POST", body: { remove: run } });
			try {
				return await api<{ collection: Collection }>(path, { method: "POST", body: { add: run } });
			} catch (error) {
				await api(path, { method: "POST", body: { add: from.slice(start) } }).catch(() => {});
				throw error;
			}
		},
		onMutate: ({ collectionId, to }) => {
			const key = collectionVideosQueryOptions(collectionId).queryKey;
			void queryClient.cancelQueries({ queryKey: key });
			const saved = queryClient.getQueryData<Video[]>(key);
			if (saved) {
				const byId = new Map(saved.map((video) => [video.id, video]));
				queryClient.setQueryData(
					key,
					to.flatMap((id) => byId.get(id) ?? []),
				);
			}
			return { key, saved };
		},
		onError: (_error, _vars, context) => {
			if (context?.saved) queryClient.setQueryData(context.key, context.saved);
		},
		onSuccess: (result) => refresh(result?.collection),
	});
}
