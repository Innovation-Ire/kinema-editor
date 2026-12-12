import { createContext, use, useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { Annotation, AnnotationShape } from "#shared/annotations.ts";

/* Drawings being written: one for the new-comment box ("new") and one per
   open reply box ("reply:<parent id>"). The page owns them; the stage
   draws, and the boxes show the drawing as a chip and send it with the
   comment. Only one drawing is open at a time.

   A drawing is part of its comment's draft from the first stroke: the
   editor writes every change here as it happens (`update`), so closing the
   drawing (Done, Esc, the pencil again) loses nothing, and Send posts what
   is on the frame even while the drawing is still open. */

export type DraftKey = "new" | `reply:${string}`;

export const replyDraftKey = (parentId: string): DraftKey => `reply:${parentId}`;

/** A finished drawing and the frame it was drawn on. */
export type AnnotationDraft = { annotation: Annotation; seconds: number };

/** An open drawing: which box it belongs to, its frame, and the shapes it opened with. */
export type DrawingSession = { key: DraftKey; seconds: number; shapes: readonly AnnotationShape[] };

export type AnnotationDrafts = {
	drafts: Partial<Record<DraftKey, AnnotationDraft>>;
	drawing: DrawingSession | null;
	/** Opens the drawing for `key` at `seconds` (the existing drawing's own frame, if it has one). */
	start: (key: DraftKey, seconds: number) => void;
	/** The open drawing changed: keep `annotation` as its draft (null: no shapes). */
	update: (annotation: Annotation | null) => void;
	/** Closes the drawing, keeping `annotation` (null: none). */
	finish: (annotation: Annotation | null) => void;
	/** Closes the drawing, keeping its draft as it stands. */
	close: () => void;
	remove: (key: DraftKey) => void;
	/** Puts a removed draft back (undo). */
	restore: (key: DraftKey, draft: AnnotationDraft) => void;
	/** The draft for `key`, removed (when its comment is sent); closes its drawing if open. */
	take: (key: DraftKey) => AnnotationDraft | undefined;
};

export function useAnnotationDrafts({
	onStart,
	onFinish,
}: {
	/** Pause and seek to the frame before drawing begins. */
	onStart: (session: DrawingSession) => void;
	onFinish?: (session: DrawingSession, draft: AnnotationDraft | null) => void;
}): AnnotationDrafts {
	const [drafts, setDrafts] = useState<Partial<Record<DraftKey, AnnotationDraft>>>({});
	const [drawing, setDrawing] = useState<DrawingSession | null>(null);
	const latest = useRef({ drafts, drawing, onStart, onFinish });
	latest.current = { drafts, drawing, onStart, onFinish };

	const write = useCallback((key: DraftKey, draft: AnnotationDraft | null) => {
		latest.current.drafts = draft
			? { ...latest.current.drafts, [key]: draft }
			: Object.fromEntries(Object.entries(latest.current.drafts).filter(([entry]) => entry !== key));
		setDrafts(({ [key]: _previous, ...rest }) => (draft ? { ...rest, [key]: draft } : rest));
	}, []);

	const start = useCallback((key: DraftKey, seconds: number) => {
		const existing = latest.current.drafts[key];
		const session = { key, seconds: existing?.seconds ?? seconds, shapes: existing?.annotation.shapes ?? [] };
		latest.current.onStart(session);
		latest.current.drawing = session;
		setDrawing(session);
	}, []);

	const update = useCallback(
		(annotation: Annotation | null) => {
			const session = latest.current.drawing;
			if (!session) return;
			write(session.key, annotation ? { annotation, seconds: session.seconds } : null);
		},
		[write],
	);

	const close = useCallback(() => {
		const session = latest.current.drawing;
		if (!session) return;
		latest.current.drawing = null;
		setDrawing(null);
		latest.current.onFinish?.(session, latest.current.drafts[session.key] ?? null);
	}, []);

	const finish = useCallback(
		(annotation: Annotation | null) => {
			update(annotation);
			close();
		},
		[update, close],
	);

	const remove = useCallback(
		(key: DraftKey) => {
			write(key, null);
			if (latest.current.drawing?.key === key) {
				latest.current.drawing = null;
				setDrawing(null);
			}
		},
		[write],
	);

	const restore = useCallback((key: DraftKey, draft: AnnotationDraft) => write(key, draft), [write]);

	const take = useCallback(
		(key: DraftKey) => {
			const draft = latest.current.drafts[key];
			if (draft) write(key, null);
			if (latest.current.drawing?.key === key) {
				latest.current.drawing = null;
				setDrawing(null);
			}
			return draft;
		},
		[write],
	);

	return useMemo(
		() => ({ drafts, drawing, start, update, finish, close, remove, restore, take }),
		[drafts, drawing, start, update, finish, close, remove, restore, take],
	);
}

/** Removes `key`'s drawing (closing it if open), with an Undo toast that puts it back. */
export function discardDrawing(drafts: AnnotationDrafts, key: DraftKey) {
	const previous = drafts.drafts[key];
	drafts.remove(key);
	if (!previous) return;
	toast("Drawing discarded", {
		action: { label: "Undo", onClick: () => drafts.restore(key, previous) },
	});
}

/** The page's drafts, for the comment and reply boxes; null where drawing is
 * off (nothing to draw on yet). */
export const AnnotationDraftsContext = createContext<AnnotationDrafts | null>(null);

export function useAnnotationDraftsContext() {
	return use(AnnotationDraftsContext);
}
