import {
	type InfiniteData,
	type QueryClient,
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api, queryString } from "#/lib/api.ts";
import type { FramesResponse, ListResponse } from "#shared/contract.ts";
import type {
	CreateSelectBody,
	Select,
	SelectColor,
	SelectDeleteResult,
	SelectExpanded,
} from "#shared/schemas/selects.ts";

/* Selects: named in–out ranges of a video (shared/schemas/selects.ts).
   The Selects page lists them team-wide with its filters in the URL; the
   video page (stream B) marks new ones with useCreateSelect. Every edit
   sends the select's etag as If-Match, so two people trimming the same
   range can't overwrite each other: a 412 refetches and says so. */

export type SelectFilters = {
	tag?: string;
	folder?: string;
	createdBy?: string;
	color?: SelectColor;
	q?: string;
};

const SELECTS_KEY = ["selects"] as const;
const PAGE_SIZE = 60;

export const selectsKey = (filters: SelectFilters) => [...SELECTS_KEY, "list", filters] as const;

function listPath(filters: SelectFilters, cursor: string | null) {
	return `/api/selects${queryString({
		tag: filters.tag,
		ancestor: filters.folder,
		createdBy: filters.createdBy,
		color: filters.color,
		q: filters.q,
		expand: "video,folder",
		limit: PAGE_SIZE,
		cursor,
	})}`;
}

/** Every select the filters match, newest first, a page at a time. */
export function useSelects(filters: SelectFilters) {
	return useInfiniteQuery({
		queryKey: selectsKey(filters),
		queryFn: ({ signal, pageParam }) =>
			api<ListResponse<SelectExpanded>>(listPath(filters, pageParam), { signal }),
		initialPageParam: null as string | null,
		getNextPageParam: (last) => last.nextCursor,
	});
}

/* Writes a changed select (or just the changed fields) into every cached
   list page that holds it. */
function patchCachedSelect(queryClient: QueryClient, next: Pick<Select, "id"> & Partial<Select>) {
	queryClient.setQueriesData<InfiniteData<ListResponse<SelectExpanded>>>(
		{ queryKey: [...SELECTS_KEY, "list"] },
		(data) =>
			data && {
				...data,
				pages: data.pages.map((page) => ({
					...page,
					data: page.data.map((select) => (select.id === next.id ? { ...select, ...next } : select)),
				})),
			},
	);
}

function dropCachedSelects(queryClient: QueryClient, ids: ReadonlySet<string>) {
	queryClient.setQueriesData<InfiniteData<ListResponse<SelectExpanded>>>(
		{ queryKey: [...SELECTS_KEY, "list"] },
		(data) =>
			data && {
				...data,
				pages: data.pages.map((page) => ({
					...page,
					data: page.data.filter((select) => !ids.has(select.id)),
				})),
			},
	);
}

/**
 * Marks a select on a video: for stream B's RangePopover ("Add to
 * select…", `A`). `start`/`end` are seconds (or timecode strings); name
 * defaults on the server to "<title> <start timecode>". Resolves with the
 * new select; every Selects list refetches.
 *
 *     const createSelect = useCreateSelect();
 *     createSelect.mutate({ videoId, start: inPoint, end: outPoint });
 */
export function useCreateSelect() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (body: CreateSelectBody) =>
			api<{ select: Select }>("/api/selects", { method: "POST", body }).then((response) => response.select),
		onSuccess: () => void queryClient.invalidateQueries({ queryKey: SELECTS_KEY }),
	});
}

export type SelectPatch = {
	name?: string;
	note?: string | null;
	tags?: string[];
	color?: SelectColor | null;
};

/** One select's name, note, tags or colour, conditional on its etag.
 *  Optimistic: the lists show the change at once; a failure (412 included)
 *  puts them back and refetches. */
export function useUpdateSelect() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ select, patch }: { select: Pick<Select, "id" | "etag">; patch: SelectPatch }) =>
			api<{ select: Select }>(`/api/selects/${encodeURIComponent(select.id)}`, {
				method: "PATCH",
				body: patch,
				ifMatch: select.etag,
			}).then((response) => response.select),
		onMutate: async ({ select, patch }) => {
			const lists = { queryKey: [...SELECTS_KEY, "list"] };
			await queryClient.cancelQueries(lists);
			const previous = queryClient.getQueriesData<InfiniteData<ListResponse<SelectExpanded>>>(lists);
			patchCachedSelect(queryClient, { id: select.id, ...patch });
			return { previous };
		},
		onSuccess: (select) => patchCachedSelect(queryClient, select),
		onError: (_error, _variables, context) => {
			for (const [key, data] of context?.previous ?? []) queryClient.setQueryData(key, data);
			void queryClient.invalidateQueries({ queryKey: SELECTS_KEY });
		},
	});
}

type BulkOutcome = { done: number; failed: number; stale: number };

async function settleAll<T>(
	items: readonly T[],
	run: (item: T) => Promise<unknown>,
	isStale: (error: unknown) => boolean,
) {
	const results = await Promise.allSettled(items.map(run));
	const outcome: BulkOutcome = { done: 0, failed: 0, stale: 0 };
	for (const result of results) {
		if (result.status === "fulfilled") outcome.done += 1;
		else if (isStale(result.reason)) outcome.stale += 1;
		else outcome.failed += 1;
	}
	return outcome;
}

const isPreconditionFailed = (error: unknown) =>
	typeof error === "object" && error !== null && "status" in error && error.status === 412;

/**
 * The same change to many selects (the Selects page's bulk tag and colour).
 * There is no bulk PATCH, so each goes on its own with its own If-Match;
 * `patchFor` builds each one (tags add to what a select already has).
 */
export function useUpdateSelects() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			selects,
			patchFor,
		}: {
			selects: readonly Select[];
			patchFor: (select: Select) => SelectPatch;
		}) =>
			settleAll(
				selects,
				(select) =>
					api<{ select: Select }>(`/api/selects/${encodeURIComponent(select.id)}`, {
						method: "PATCH",
						body: patchFor(select),
						ifMatch: select.etag,
					}).then((response) => patchCachedSelect(queryClient, response.select)),
				isPreconditionFailed,
			),
		onSettled: () => void queryClient.invalidateQueries({ queryKey: SELECTS_KEY }),
	});
}

/** Deletes selects (and their places in stringouts), each with If-Match. */
export function useDeleteSelects() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (selects: readonly Pick<Select, "id" | "etag">[]) =>
			settleAll(
				selects,
				(select) =>
					api<SelectDeleteResult>(`/api/selects/${encodeURIComponent(select.id)}`, {
						method: "DELETE",
						ifMatch: select.etag,
					}),
				isPreconditionFailed,
			),
		onMutate: (selects) => dropCachedSelects(queryClient, new Set(selects.map((select) => select.id))),
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: SELECTS_KEY });
			void queryClient.invalidateQueries({ queryKey: ["stringouts"] });
		},
	});
}

/** "3 changed · 1 was changed by someone else", as a toast, for a bulk outcome. */
export function toastBulkOutcome(verb: string, outcome: BulkOutcome) {
	const total = outcome.done + outcome.failed + outcome.stale;
	if (outcome.failed === 0 && outcome.stale === 0) return;
	if (outcome.stale > 0 && outcome.failed === 0) {
		toast.error(`Couldn’t ${verb} ${outcome.stale} of ${total}`, {
			description: "Someone else changed them first. The list now shows their version.",
		});
		return;
	}
	toast.error(`Couldn’t ${verb} ${outcome.failed + outcome.stale} of ${total}`);
}

/* ---- Frames ---------------------------------------------------------- */

const FRAME_TTL_MS = 5 * 60 * 60_000;

/**
 * A signed still of `videoId` at `t` seconds (GET /videos/:id/frames),
 * `width` pixels wide; null until it loads or when the video has none.
 * Mux signs its own frame params, so a thumbnail at an arbitrary time has
 * to come from the Worker.
 */
export function useFrameAt(videoId: string, t: number, width: number, enabled = true) {
	return useQuery({
		queryKey: ["frame", videoId, Math.round(t * 1000) / 1000, width],
		queryFn: ({ signal }) =>
			api<FramesResponse>(
				`/api/videos/${encodeURIComponent(videoId)}/frames${queryString({ t: t.toFixed(3), width })}`,
				{ signal },
			).then((response) => response.frames[0]?.url ?? null),
		enabled,
		staleTime: FRAME_TTL_MS,
		gcTime: FRAME_TTL_MS,
		retry: false,
	});
}
