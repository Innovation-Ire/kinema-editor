import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, fetchAll, queryString } from "#/lib/api.ts";
import type { Stringout, TimelineFormat } from "#shared/schemas/selects.ts";

/* Stringouts: ordered lists of selects that play back to back and export
   to an NLE (shared/schemas/selects.ts). Every write that the API guards
   sends the etag as If-Match (PATCH and PUT items); a 412 means someone
   else changed it, and the page refetches and says so. */

const STRINGOUTS_KEY = ["stringouts"] as const;
export const stringoutKey = (id: string) => [...STRINGOUTS_KEY, "one", id] as const;

const stringoutPath = (id: string) => `/api/stringouts/${encodeURIComponent(id)}`;

/** Every stringout the team can see, most recently changed first. */
export function useStringouts() {
	return useQuery({
		queryKey: [...STRINGOUTS_KEY, "list"],
		queryFn: ({ signal }) =>
			fetchAll<Stringout>(`/api/stringouts${queryString({ sort: "-updated" })}`, { signal }),
	});
}

export function stringoutQueryOptions(id: string) {
	return queryOptions({
		queryKey: stringoutKey(id),
		queryFn: ({ signal }) =>
			api<{ stringout: Stringout }>(stringoutPath(id), { signal }).then((r) => r.stringout),
	});
}

export function useStringout(id: string) {
	return useQuery(stringoutQueryOptions(id));
}

export type StringoutItemInput = { selectId: string; note?: string | null };

export function useCreateStringout() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (body: { name: string; description?: string | null; items?: StringoutItemInput[] }) =>
			api<{ stringout: Stringout }>("/api/stringouts", { method: "POST", body }).then((r) => r.stringout),
		onSuccess: (stringout) => {
			queryClient.setQueryData(stringoutKey(stringout.id), stringout);
			void queryClient.invalidateQueries({ queryKey: [...STRINGOUTS_KEY, "list"] });
		},
	});
}

/** Rename or describe, conditional on the etag. Optimistic: the page and
 *  the list show the new name at once; a failure puts both back. */
export function useUpdateStringout() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({
			stringout,
			patch,
		}: {
			stringout: Pick<Stringout, "id" | "etag">;
			patch: { name?: string; description?: string | null };
		}) =>
			api<{ stringout: Stringout }>(stringoutPath(stringout.id), {
				method: "PATCH",
				body: patch,
				ifMatch: stringout.etag,
			}).then((r) => r.stringout),
		onMutate: async ({ stringout, patch }) => {
			const one = stringoutKey(stringout.id);
			const list = [...STRINGOUTS_KEY, "list"];
			await Promise.all([
				queryClient.cancelQueries({ queryKey: one }),
				queryClient.cancelQueries({ queryKey: list }),
			]);
			const previous = {
				one: queryClient.getQueryData<Stringout>(one),
				list: queryClient.getQueryData<Stringout[]>(list),
			};
			if (previous.one) queryClient.setQueryData<Stringout>(one, { ...previous.one, ...patch });
			if (previous.list)
				queryClient.setQueryData<Stringout[]>(
					list,
					previous.list.map((item) => (item.id === stringout.id ? { ...item, ...patch } : item)),
				);
			return { previous };
		},
		onSuccess: (stringout) => {
			queryClient.setQueryData(stringoutKey(stringout.id), stringout);
			void queryClient.invalidateQueries({ queryKey: [...STRINGOUTS_KEY, "list"] });
		},
		onError: (_error, { stringout }, context) => {
			if (context?.previous.one) queryClient.setQueryData(stringoutKey(stringout.id), context.previous.one);
			if (context?.previous.list)
				queryClient.setQueryData([...STRINGOUTS_KEY, "list"], context.previous.list);
			void queryClient.invalidateQueries({ queryKey: STRINGOUTS_KEY });
		},
	});
}

/**
 * Replaces the items (reorder, remove, notes), conditional on the etag.
 * Optimistic: the new order shows at once with the items it names, and a
 * failure (412 included) puts the server's version back.
 */
export function useSetStringoutItems() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ stringout, items }: { stringout: Stringout; items: StringoutItemInput[] }) =>
			api<{ stringout: Stringout }>(`${stringoutPath(stringout.id)}/items`, {
				method: "PUT",
				body: { items },
				ifMatch: stringout.etag,
			}).then((r) => r.stringout),
		onMutate: async ({ stringout, items }) => {
			const key = stringoutKey(stringout.id);
			await queryClient.cancelQueries({ queryKey: key });
			const previous = queryClient.getQueryData<Stringout>(key);
			if (previous?.items) {
				/* Rebuild from the current items, matched by select and taken
				   in order, so a select that repeats keeps each place. */
				const pool = [...previous.items];
				const next = items.flatMap((input, position) => {
					const at = pool.findIndex((item) => item.selectId === input.selectId);
					if (at < 0) return [];
					const [item] = pool.splice(at, 1);
					return item ? [{ ...item, position, note: input.note ?? null }] : [];
				});
				queryClient.setQueryData<Stringout>(key, {
					...previous,
					items: next,
					itemCount: next.length + previous.hiddenItemCount,
					durationSeconds: next.reduce((total, item) => total + item.select.durationSeconds, 0),
				});
			}
			return { previous };
		},
		onSuccess: (stringout) => queryClient.setQueryData(stringoutKey(stringout.id), stringout),
		onError: (_error, { stringout }, context) => {
			if (context?.previous) queryClient.setQueryData(stringoutKey(stringout.id), context.previous);
			void queryClient.invalidateQueries({ queryKey: stringoutKey(stringout.id) });
		},
		onSettled: () => void queryClient.invalidateQueries({ queryKey: [...STRINGOUTS_KEY, "list"] }),
	});
}

/** Appends selects (POST items: no If-Match; the server appends to whatever is there). */
export function useAddStringoutItems() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ stringoutId, items }: { stringoutId: string; items: StringoutItemInput[] }) =>
			api<{ stringout: Stringout }>(`${stringoutPath(stringoutId)}/items`, {
				method: "POST",
				body: { items },
			}).then((r) => r.stringout),
		onSuccess: (stringout) => {
			queryClient.setQueryData(stringoutKey(stringout.id), stringout);
			void queryClient.invalidateQueries({ queryKey: [...STRINGOUTS_KEY, "list"] });
		},
	});
}

export function useDeleteStringout() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (stringout: Pick<Stringout, "id">) =>
			api<{ deleted: boolean }>(stringoutPath(stringout.id), { method: "DELETE" }),
		onSuccess: (_result, stringout) => {
			queryClient.removeQueries({ queryKey: stringoutKey(stringout.id) });
			void queryClient.invalidateQueries({ queryKey: [...STRINGOUTS_KEY, "list"] });
		},
	});
}

export const TIMELINE_EXPORTS: readonly { format: TimelineFormat; label: string; extension: string }[] = [
	{ format: "otio", label: "OpenTimelineIO", extension: "otio" },
	{ format: "edl", label: "CMX3600 EDL", extension: "edl" },
	{ format: "csv", label: "CSV", extension: "csv" },
];

/**
 * Downloads the stringout as an NLE timeline. Fetched (not a plain link)
 * so a failure surfaces as an error instead of a saved error page.
 */
export async function downloadTimeline(stringout: Pick<Stringout, "id" | "name">, format: TimelineFormat) {
	const response = await fetch(`${stringoutPath(stringout.id)}/timeline${queryString({ format })}`, {
		credentials: "same-origin",
	});
	if (!response.ok) throw new Error(`Export failed (${response.status})`);
	const blob = await response.blob();
	const extension = TIMELINE_EXPORTS.find((entry) => entry.format === format)?.extension ?? format;
	const safe = stringout.name.replace(/[^\w\- ]+/g, "").trim() || "stringout";
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = `${safe}.${extension}`;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}
