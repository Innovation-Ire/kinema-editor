import { type Dispatch, type SetStateAction, useEffect, useRef } from "react";
import { toast } from "sonner";
import type { CommentView } from "#/components/molecules/review/comments-panel.tsx";
import type { Comment } from "#shared/contract.ts";
import type { VideoSearch } from "./video-page.tsx";

/* Deep links (?t=, ?end=, ?comment=): applied once the stream is in,
   and again whenever they change on this page (a shot in the Info strip
   links here with its span). */
export function useDeepLink({
	search,
	playerReady,
	comments,
	seek,
	selectSpan,
	setView,
}: {
	search: VideoSearch;
	playerReady: boolean;
	comments: Comment[] | undefined;
	seek: (seconds: number) => void;
	selectSpan: (start: number, end: number | null) => void;
	setView: Dispatch<SetStateAction<CommentView>>;
}) {
	const searchKey = `${search.t ?? ""}|${search.end ?? ""}|${search.comment ?? ""}`;
	const appliedSearch = useRef<string | null>(null);
	useEffect(() => {
		if (appliedSearch.current === searchKey || !playerReady) return;
		if (search.t !== undefined) {
			appliedSearch.current = searchKey;
			const end = search.end !== undefined && search.end > search.t ? search.end : null;
			if (end !== null) selectSpan(search.t, end);
			else seek(search.t);
			return;
		}
		if (search.comment) {
			if (!comments) return;
			appliedSearch.current = searchKey;
			const target = comments.find((comment) => comment.id === search.comment);
			if (target) {
				const parent = target.parentId ? comments.find((comment) => comment.id === target.parentId) : null;
				seek((parent ?? target).timestampSeconds);
				setView((current) => ({ ...current, filter: "all" }));
			} else {
				toast.error("That comment was deleted");
			}
			return;
		}
		appliedSearch.current = searchKey;
	}, [playerReady, searchKey, search.t, search.end, search.comment, comments, seek, selectSpan, setView]);
}
