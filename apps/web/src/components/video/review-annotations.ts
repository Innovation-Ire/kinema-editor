import { type Dispatch, type SetStateAction, useMemo } from "react";
import type { PlayerCommands } from "#/components/molecules/player/player-store.ts";
import type { TimelineMarker } from "#/components/molecules/player/timeline-scrubber.tsx";
import type { ComposerFocusRequest } from "#/components/molecules/review/composer.tsx";
import { type Annotation, annotationVisibleAt, readAnnotation } from "#shared/annotations.ts";
import type { Comment } from "#shared/contract.ts";
import { type DraftKey, useAnnotationDrafts } from "./annotation-drafts.tsx";
import type { CommentThread } from "./threads.ts";

/* The review page's drawings (video-page.tsx): the timeline's markers
   (which threads carry a drawing), the drafts being drawn, and the
   drawings on screen at a given time. The drawing editor itself is the
   page's (it needs the player's toolbar slot); its first-time hint is
   here. */

/* The drawing mode's first-time hint shows until a drawing has been kept once. */
const DRAWING_HINT_KEY = "kinema.drawing-hint-seen";
export function drawingHint(key: DraftKey) {
	try {
		if (localStorage.getItem(DRAWING_HINT_KEY)) return undefined;
	} catch {
		return undefined;
	}
	return key === "new"
		? "Draw on the frame. It attaches to your comment."
		: "Draw on the frame. It attaches to your reply.";
}

export function useReviewAnnotations({
	comments,
	threads,
	frame,
	commands,
	seek,
	isPhone,
	setFocusRequest,
}: {
	comments: Comment[] | undefined;
	threads: readonly CommentThread[];
	frame: number;
	commands: PlayerCommands;
	seek: (seconds: number) => void;
	isPhone: boolean;
	setFocusRequest: Dispatch<SetStateAction<ComposerFocusRequest | null>>;
}) {
	/* Drawings on screen: every annotated comment (replies too) visible at
	   the playhead. The picture's layer asks for them with the time, and
	   gets the same array back until the set changes. */
	const annotated = useMemo(
		() =>
			(comments ?? []).flatMap((comment) => {
				const annotation = readAnnotation(comment);
				return annotation ? [{ comment, annotation }] : [];
			}),
		[comments],
	);
	const markers = useMemo<TimelineMarker[]>(() => {
		const annotatedThreads = new Set(annotated.map(({ comment }) => comment.parentId ?? comment.id));
		return threads.map(({ comment }) => ({
			id: comment.id,
			time: comment.timestampSeconds,
			range:
				comment.range && comment.range.end > comment.range.start
					? [comment.range.start, comment.range.end]
					: undefined,
			tone: comment.resolved ? "resolved" : "open",
			annotated: annotatedThreads.has(comment.id),
			author: { name: comment.author.name, avatarUrl: comment.author.avatarUrl },
			text: comment.text,
			annotation: readAnnotation(comment) ?? undefined,
		}));
	}, [threads, annotated]);

	const annotate = useAnnotationDrafts({
		onStart: ({ seconds }) => {
			commands.pause();
			seek(seconds);
		},
		onFinish: ({ key, seconds }, draft) => {
			if (draft) {
				try {
					localStorage.setItem(DRAWING_HINT_KEY, "1");
				} catch {}
			}
			/* Back to the comment it belongs to (holding its frame), without
			   the phone's keyboard jumping up. */
			if (key === "new") setFocusRequest({ seconds, nonce: Date.now(), focus: !isPhone });
		},
	});
	const drawing = annotate.drawing !== null;

	/* Drawings not sent yet stay on their frame too (not while one is open:
	   the editor shows it then), so you see what your comment carries. */
	const draftDrawings = useMemo(
		() =>
			annotate.drawing
				? []
				: Object.entries(annotate.drafts).flatMap(([key, draft]) =>
						draft ? [{ id: `draft:${key}`, seconds: draft.seconds, annotation: draft.annotation }] : [],
					),
		[annotate.drawing, annotate.drafts],
	);
	const annotationsAt = useMemo(() => {
		let key = "";
		let shown: Annotation[] = [];
		const all = [
			...annotated.map(({ comment, annotation }) => ({
				id: comment.id,
				seconds: comment.timestampSeconds,
				annotation,
			})),
			...draftDrawings,
		];
		return (seconds: number): readonly Annotation[] => {
			const visible = all.filter(({ seconds: at, annotation }) =>
				annotationVisibleAt(annotation, at, seconds, { frameSeconds: frame }),
			);
			const next = visible.map(({ id }) => id).join(",");
			if (next !== key) {
				key = next;
				shown = visible.map(({ annotation }) => annotation);
			}
			return shown;
		};
	}, [annotated, draftDrawings, frame]);

	return { annotate, drawing, markers, annotationsAt };
}
