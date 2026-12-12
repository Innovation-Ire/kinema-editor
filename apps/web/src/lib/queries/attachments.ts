import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, fetchAll } from "#/lib/api.ts";
import {
	attachmentKindOf,
	attachmentProblem,
	toCommentAttachment,
	uploadAttachment,
} from "#/lib/upload/attachment-upload.ts";
import { isUploadCancelled } from "#/lib/upload/browser-upload.ts";
import type { AttachmentKind, CommentAttachment } from "#shared/contract.ts";
import { MAX_ATTACHMENTS_PER_COMMENT } from "#shared/contract.ts";
import type { Attachment } from "#shared/operations/attachments.ts";

/* Comment attachments in the web app. Comments carry each file's metadata;
   the signed URLs (an hour) come from one list per video, shared by every
   row through the query cache. A row whose file isn't in the list yet (a
   comment that just arrived) refetches it. */

export const attachmentsKey = (videoId: string) => ["attachments", videoId] as const;

/** Signed URLs last an hour; refetch well before. */
const URL_STALE_MS = 40 * 60_000;

export function useVideoAttachments(videoId: string) {
	return useQuery({
		queryKey: attachmentsKey(videoId),
		queryFn: async ({ signal }) => {
			const list = await fetchAll<Attachment>(`/api/videos/${encodeURIComponent(videoId)}/attachments`, {
				signal,
			});
			return new Map(list.map((attachment) => [attachment.id, attachment]));
		},
		staleTime: URL_STALE_MS,
		refetchInterval: URL_STALE_MS,
	});
}

/** The signed file for each of `ids`, refetching once when some are missing from the list. */
export function useAttachmentUrls(videoId: string, ids: readonly string[]) {
	const query = useVideoAttachments(videoId);
	const missing = query.isSuccess && ids.some((id) => !query.data.has(id));
	const { refetch, isFetching, dataUpdatedAt } = query;
	const tries = useRef(0);
	useEffect(() => {
		if (!missing) {
			tries.current = 0;
			return;
		}
		// A few spaced tries, so a file the server won't list can't loop.
		if (isFetching || tries.current >= 3) return;
		const timer = setTimeout(
			() => {
				tries.current += 1;
				void refetch();
			},
			Math.max(0, 2_000 - (Date.now() - dataUpdatedAt)),
		);
		return () => clearTimeout(timer);
	}, [missing, isFetching, dataUpdatedAt, refetch]);
	return query.data;
}

// ---------------------------------------------------------------------------
// The composer's uploads

export type PendingAttachment = {
	localId: string;
	filename: string;
	kind: AttachmentKind;
	sizeBytes: number;
	/** An object URL for an image's thumbnail; revoked when the chip goes. */
	previewUrl: string | null;
	status: "uploading" | "ready" | "failed";
	progress: number;
	attachment: CommentAttachment | null;
};

/**
 * Files the composer is attaching to its next comment: `add` validates and
 * starts each upload at once, `remove` cancels (or deletes) one, `take`
 * hands the ready ones to a comment and clears the tray without deleting
 * them. Unmounting cancels whatever is still uploading.
 */
export function usePendingAttachments(videoId: string | undefined) {
	const [items, setItems] = useState<PendingAttachment[]>([]);
	const controllers = useRef(new Map<string, AbortController>());
	const itemsRef = useRef(items);
	itemsRef.current = items;

	useEffect(
		() => () => {
			for (const controller of controllers.current.values()) controller.abort();
			for (const item of itemsRef.current) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
		},
		[],
	);

	const patch = useCallback((localId: string, change: Partial<PendingAttachment>) => {
		setItems((current) => current.map((item) => (item.localId === localId ? { ...item, ...change } : item)));
	}, []);

	const add = useCallback(
		(files: readonly File[]) => {
			if (!videoId) return;
			const room = MAX_ATTACHMENTS_PER_COMMENT - itemsRef.current.length;
			if (files.length > room) toast.error(`A comment can carry ${MAX_ATTACHMENTS_PER_COMMENT} files`);
			for (const file of files.slice(0, Math.max(0, room))) {
				const problem = attachmentProblem(file);
				if (problem) {
					toast.error(`Can’t attach: ${problem}`);
					continue;
				}
				const kind = attachmentKindOf(file);
				const localId = crypto.randomUUID();
				const controller = new AbortController();
				controllers.current.set(localId, controller);
				setItems((current) => [
					...current,
					{
						localId,
						filename: file.name,
						kind,
						sizeBytes: file.size,
						previewUrl: kind === "image" ? URL.createObjectURL(file) : null,
						status: "uploading",
						progress: 0,
						attachment: null,
					},
				]);
				uploadAttachment(videoId, file, {
					signal: controller.signal,
					onProgress: (progress) => patch(localId, { progress }),
				}).then(
					(attachment) => {
						controllers.current.delete(localId);
						patch(localId, { status: "ready", progress: 1, attachment: toCommentAttachment(attachment) });
					},
					(error: unknown) => {
						controllers.current.delete(localId);
						if (isUploadCancelled(error)) return;
						patch(localId, { status: "failed" });
						toast.error(`Couldn’t attach ${file.name}`);
					},
				);
			}
		},
		[videoId, patch],
	);

	const remove = useCallback((localId: string) => {
		const item = itemsRef.current.find((entry) => entry.localId === localId);
		controllers.current.get(localId)?.abort();
		controllers.current.delete(localId);
		if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
		if (item?.attachment) {
			void api(`/api/attachments/${encodeURIComponent(item.attachment.id)}`, { method: "DELETE" }).catch(
				() => undefined,
			);
		}
		setItems((current) => current.filter((entry) => entry.localId !== localId));
	}, []);

	/** The ready files, in order, and an empty tray. */
	const take = useCallback((): CommentAttachment[] => {
		const ready = itemsRef.current.flatMap((item) => (item.attachment ? [item.attachment] : []));
		for (const item of itemsRef.current) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
		setItems([]);
		return ready;
	}, []);

	return {
		items,
		add,
		remove,
		take,
		uploading: items.some((item) => item.status === "uploading"),
		failed: items.some((item) => item.status === "failed"),
	};
}
