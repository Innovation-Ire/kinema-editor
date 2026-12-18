import {
	notifyManager,
	type QueryClient,
	queryOptions,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { api, fetchAll, queryString } from "#/lib/api.ts";
import type { VideoPageData } from "#/lib/queries/video.ts";
import {
	type Breadcrumb,
	type DeleteResult,
	type Folder,
	type FolderExpanded,
	QUERY_KEYS,
	type Video,
	type VideoExpanded,
} from "#shared/contract.ts";

/* Folders nest by parentId. The sidebar tree loads one level at a time
   (`folders(parent)`, null for the top level); a folder's page loads
   `folder(id)`, which also carries its path, subfolders and videos (stack
   heads). Mutations keep both shapes in step. */

/** One level of the tree, every page of it. */
export type FolderLevel = { data: Folder[] };

/** A folder page: GET /folders/:id?expand=path,children,videos, with the
    inlined lists completed from the list endpoints when they were capped. */
export type FolderPage = { folder: Folder; path: Breadcrumb[]; children: Folder[]; videos: Video[] };

const folderPath = (folderId: string) => `/api/folders/${encodeURIComponent(folderId)}`;

/** The folder fields, without the expansions. */
function plainFolder(folder: FolderExpanded | Folder): Folder {
	return {
		id: folder.id,
		parentId: folder.parentId,
		name: folder.name,
		description: folder.description,
		createdAt: folder.createdAt,
		updatedAt: folder.updatedAt,
		etag: folder.etag,
	};
}

export function foldersQueryOptions(parent: string | null) {
	return queryOptions({
		queryKey: QUERY_KEYS.folders(parent),
		queryFn: async ({ signal }): Promise<FolderLevel> => {
			const folders = await fetchAll<FolderExpanded>(
				`/api/folders${queryString({ parent: parent ?? "root" })}`,
				{
					signal,
				},
			);
			return { data: folders.map(plainFolder) };
		},
	});
}

export function useFolders(parent: string | null, options?: { enabled?: boolean }) {
	return useQuery({ ...foldersQueryOptions(parent), enabled: options?.enabled ?? true });
}

/** Direct subfolder and video counts for one level, by folder id (FolderTile's "3 folders · 27 videos"). */
export type FolderCountsById = ReadonlyMap<string, { folders: number; videos: number }>;

export function folderCountsQueryOptions(parent: string | null) {
	return queryOptions({
		/* Not under ["folders"]: readers of that prefix expect FolderLevel data. */
		queryKey: ["folder-counts", parent] as const,
		queryFn: async ({ signal }): Promise<FolderCountsById> => {
			const folders = await fetchAll<FolderExpanded>(
				`/api/folders${queryString({ parent: parent ?? "root", expand: "counts" })}`,
				{ signal },
			);
			return new Map(
				folders.map((folder) => [
					folder.id,
					{ folders: folder.counts?.folders ?? 0, videos: folder.counts?.videos ?? 0 },
				]),
			);
		},
	});
}

export function useFolderCounts(parent: string | null, options?: { enabled?: boolean }) {
	return useQuery({ ...folderCountsQueryOptions(parent), enabled: options?.enabled ?? true });
}

export function folderQueryOptions(folderId: string) {
	return queryOptions({
		queryKey: QUERY_KEYS.folder(folderId),
		queryFn: async ({ signal }): Promise<FolderPage> => {
			const { folder } = await api<{ folder: FolderExpanded }>(
				`${folderPath(folderId)}?expand=path,children,videos`,
				{ signal },
			);
			const [children, videos] = await Promise.all([
				folder.children?.truncated
					? fetchAll<FolderExpanded>(`/api/folders?parent=${encodeURIComponent(folderId)}`, { signal })
					: (folder.children?.data ?? []),
				folder.videos?.truncated
					? fetchAll<VideoExpanded>(`/api/videos?folder=${encodeURIComponent(folderId)}&sort=-created`, {
							signal,
						})
					: (folder.videos?.data ?? []),
			]);
			return {
				folder: plainFolder(folder),
				path: folder.path ?? [{ id: folder.id, name: folder.name }],
				children: children.map(plainFolder),
				videos,
			};
		},
	});
}

export function useFolder(folderId: string | null) {
	return useQuery({ ...folderQueryOptions(folderId ?? ""), enabled: folderId !== null });
}

const byName = (a: Folder, b: Folder) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/* Every cached place a folder appears: its parent's level list and its
   parent's FolderPage.children. */
type Snapshot = Array<[readonly unknown[], unknown]>;

function snapshot(queryClient: QueryClient, keys: ReadonlyArray<readonly unknown[]>): Snapshot {
	return keys.map((key) => [key, queryClient.getQueryData(key)]);
}

function restore(queryClient: QueryClient, saved: Snapshot | undefined) {
	for (const [key, data] of saved ?? []) queryClient.setQueryData(key, data);
}

function editLevel(queryClient: QueryClient, parentId: string | null, edit: (folders: Folder[]) => Folder[]) {
	queryClient.setQueryData<FolderLevel>(QUERY_KEYS.folders(parentId), (data) =>
		data ? { data: edit(data.data) } : data,
	);
	if (parentId !== null) {
		queryClient.setQueryData<FolderPage>(QUERY_KEYS.folder(parentId), (data) =>
			data ? { ...data, children: edit(data.children) } : data,
		);
	}
}

function levelKeys(parentIds: Array<string | null>) {
	const keys: Array<readonly unknown[]> = [];
	for (const parentId of new Set(parentIds)) {
		keys.push(QUERY_KEYS.folders(parentId));
		if (parentId !== null) keys.push(QUERY_KEYS.folder(parentId));
	}
	return keys;
}

function invalidateFolders(queryClient: QueryClient) {
	void queryClient.invalidateQueries({
		queryKey: ["editor"],
		predicate: ({ queryKey }) => queryKey.at(-1) === "projects",
	});
	void queryClient.invalidateQueries({ queryKey: ["folders"] });
	void queryClient.invalidateQueries({ queryKey: ["folder-counts"] });
	void queryClient.invalidateQueries({ queryKey: ["folder"] });
	void queryClient.invalidateQueries({ queryKey: ["search"] });
}

/** Writes a folder the server returned (with its new etag) into the caches that hold it. */
function storeFolder(queryClient: QueryClient, folder: Folder) {
	editLevel(queryClient, folder.parentId, (folders) => folders.map((f) => (f.id === folder.id ? folder : f)));
	queryClient.setQueryData<FolderPage>(QUERY_KEYS.folder(folder.id), (data) =>
		data ? { ...data, folder } : data,
	);
}

export function useCreateFolder() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ name, parentId }: { name: string; parentId: string | null }) =>
			api<{ folder: Folder }>("/api/folders", {
				method: "POST",
				body: { name, parentId },
				idempotencyKey: crypto.randomUUID(),
			}),
		onSuccess: ({ folder }) => {
			editLevel(queryClient, folder.parentId, (folders) =>
				folders.some((f) => f.id === folder.id) ? folders : [...folders, folder].sort(byName),
			);
		},
		onSettled: () => invalidateFolders(queryClient),
	});
}

/* A folder's name also shows in the path of every folder and video inside it. */
function renameInTrails(queryClient: QueryClient, folderId: string, name: string) {
	const crumb = (c: Breadcrumb) => (c.id === folderId ? { ...c, name } : c);
	queryClient.setQueriesData<FolderPage>({ queryKey: ["folder"] }, (data) =>
		data?.path.some((c) => c.id === folderId) ? { ...data, path: data.path.map(crumb) } : data,
	);
	queryClient.setQueriesData<VideoPageData>({ queryKey: ["video"] }, (data) => {
		const folder = data?.folder;
		if (!data || !folder?.path.some((c) => c.id === folderId)) return data;
		return {
			...data,
			folder: { ...folder, name: folder.id === folderId ? name : folder.name, path: folder.path.map(crumb) },
		};
	});
}

/* Rename and move, both optimistic: the folder takes its new name or
   place in every cached list at once and goes back if the request fails.
   onMutate stays synchronous so the caches are patched inside mutate():
   a caller that leaves its edit state in the same handler never renders a
   frame with the old name. cancelQueries reverts an in-flight fetch
   synchronously, so patching right after it is safe without awaiting. One
   notify batch, so the tree, breadcrumbs and cards re-render together.
   The write carries the folder's etag (If-Match): a 412 means someone
   changed it first, and main.tsx refetches. */
export function useUpdateFolder() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ folder, name, parentId }: { folder: Folder; name?: string; parentId?: string | null }) =>
			api<{ folder: Folder }>(folderPath(folder.id), {
				method: "PATCH",
				body: { name, parentId },
				ifMatch: folder.etag,
			}),
		onMutate: ({ folder, name, parentId }) =>
			notifyManager.batch(() => {
				const nextParent = parentId === undefined ? folder.parentId : parentId;
				const keys = [...levelKeys([folder.parentId, nextParent]), QUERY_KEYS.folder(folder.id)];
				for (const queryKey of keys) void queryClient.cancelQueries({ queryKey, exact: true });
				const saved = snapshot(queryClient, keys);
				const next: Folder = { ...folder, name: name ?? folder.name, parentId: nextParent };
				if (nextParent === folder.parentId) {
					editLevel(queryClient, folder.parentId, (folders) =>
						folders.map((f) => (f.id === folder.id ? next : f)).sort(byName),
					);
				} else {
					editLevel(queryClient, folder.parentId, (folders) => folders.filter((f) => f.id !== folder.id));
					editLevel(queryClient, nextParent, (folders) =>
						[...folders.filter((f) => f.id !== folder.id), next].sort(byName),
					);
				}
				queryClient.setQueryData<FolderPage>(QUERY_KEYS.folder(folder.id), (data) =>
					data ? { ...data, folder: { ...data.folder, name: next.name, parentId: next.parentId } } : data,
				);
				if (next.name !== folder.name) renameInTrails(queryClient, folder.id, next.name);
				return { saved };
			}),
		onError: (_error, { folder, name }, context) =>
			notifyManager.batch(() => {
				restore(queryClient, context?.saved);
				if (name !== undefined && name !== folder.name) renameInTrails(queryClient, folder.id, folder.name);
			}),
		onSuccess: ({ folder }) => storeFolder(queryClient, folder),
		onSettled: () => invalidateFolders(queryClient),
	});
}

/** What deleting a folder would remove (subfolders, videos, comments, files, bytes), changing nothing. */
export function deleteFolderDryRun(folderId: string) {
	return api<DeleteResult>(`${folderPath(folderId)}?dryRun=true`, { method: "DELETE" });
}

/* Deletes the folder, its subfolders and their videos (the Worker removes
   the files). The folder leaves the lists at once. */
export function useDeleteFolder() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ folder }: { folder: Folder }) =>
			api<DeleteResult>(folderPath(folder.id), { method: "DELETE" }),
		onMutate: async ({ folder }) => {
			const keys = levelKeys([folder.parentId]);
			await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
			const saved = snapshot(queryClient, keys);
			editLevel(queryClient, folder.parentId, (folders) => folders.filter((f) => f.id !== folder.id));
			return { saved };
		},
		onError: (_error, _variables, context) => restore(queryClient, context?.saved),
		onSuccess: (result) => {
			for (const id of result.folderIds) {
				queryClient.removeQueries({ queryKey: QUERY_KEYS.folder(id), exact: true });
				queryClient.removeQueries({ queryKey: QUERY_KEYS.folders(id), exact: true });
			}
		},
		onSettled: () => {
			invalidateFolders(queryClient);
			void queryClient.invalidateQueries({ queryKey: ["videos"] });
		},
	});
}
