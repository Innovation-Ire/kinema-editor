import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ArrowUpIcon, AtIcon, PaperclipIcon, PencilSimpleIcon, XIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Kbd } from "#/components/ui/kbd.tsx";
import { PendingIcon } from "#/components/ui/pending-icon.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import {
	type AnnotationDraft,
	type DraftKey,
	discardDrawing,
	useAnnotationDraftsContext,
} from "#/components/video/annotation-drafts.tsx";
import { usePendingAttachments } from "#/lib/queries/attachments.ts";
import { useMembers } from "#/lib/queries/team.ts";
import { cn } from "#/lib/utils.ts";
import type { CommentAttachment } from "#shared/contract.ts";
import { type PlayerStore, type TimeSpan, usePlayerSelector } from "../player/player-store.ts";
import type { Storyboard } from "../player/storyboard-preview.tsx";
import { DrawingThumb } from "../player/timeline-scrubber.tsx";
import { AnchorChip } from "./anchor-chip.tsx";
import { PendingAttachmentChips } from "./comment-attachments.tsx";
import { type Mentionable, MentionMenu, matchMembers } from "./mention-menu.tsx";

/* The one way to write a comment: an inset surface with a borderless field (1–8 lines, 3 once
   focused), a row of what is attached (the drawing, then files), and a
   40px tray: the AnchorChip, Draw, Attach, Mention, and Send.

   - The anchor follows the playhead while the field is empty and
     unfocused; focusing, typing or pressing C holds it. A held anchor
     offers "Set end" (a span from it to the playhead). A timeline
     selection anchors the comment as a span (an in point alone, as its
     start); a drawing holds it to the frame it was drawn on.
   - Draw (D) is a toggle: pressed while the frame is being drawn on, and
     pressing it again finishes. The drawing is a chip from its first
     stroke (its frame as a thumbnail; click to edit, ✕ discards with an
     undo), and Send posts it with the text, even mid-drawing. Esc in the
     field finishes the drawing before it blurs.
   - Enter or ⌘↵ sends, ⇧↵ adds a line, Esc blurs. The row appears in the
     list at once (pending) and the field clears.
   - @ (the key or typing it) opens the mention menu.
   - Not ready, the whole surface is one muted line.
   - `variant="reply"` sits under a thread: no anchor chip (a reply takes
     its thread's time), a secondary send (the page's one primary stays
     the main composer's), and Cancel.
   - With `attachVideoId`, files attach three ways: the paperclip, pasting
     an image, or dropping files on the surface. Each uploads at once as a
     chip above the tray (progress, then size; × removes it); Send waits
     for the uploads and posts the files with the text. */

const ATTACH_ACCEPT = "image/*,application/pdf,video/mp4,video/quicktime,video/webm,.heic,.heif,.mov,.m4v";

function hasFiles(event: { dataTransfer: DataTransfer | null }) {
	return event.dataTransfer?.types.includes("Files") ?? false;
}

export type ComposerFocusRequest = { seconds: number; nonce: number; focus?: boolean };

/* "Set end" in the anchor chip: ready once the playhead is past the start
   (a leaf subscription that flips once, not a render per frame). */
function SpanAnchorChip({
	store,
	start,
	...props
}: Omit<Parameters<typeof AnchorChip>[0], "endReady" | "seconds"> & { store: PlayerStore; start: number }) {
	const endReady = usePlayerSelector(store, (state) => state.currentTime > start + 1e-3);
	return <AnchorChip {...props} seconds={start} endReady={endReady} />;
}

/* The drawing attached to a draft: its frame as a thumbnail (click to
   edit), "Drawing", ✕ to discard (with an undo toast). Pressed while the
   frame is being drawn on. */
function DrawingChip({
	draft,
	storyboard,
	active,
	onEdit,
	onRemove,
}: {
	draft: AnnotationDraft;
	storyboard?: Storyboard;
	active: boolean;
	onEdit?: () => void;
	onRemove: () => void;
}) {
	return (
		<span
			data-slot="drawing-chip"
			data-active={active || undefined}
			className="inline-flex h-6 max-w-full items-center gap-1 rounded-sm bg-muted text-mini text-foreground data-active:bg-info/15"
		>
			<Button
				type="button"
				variant="text"
				size={null}
				aria-label="Edit the drawing"
				aria-pressed={onEdit ? active : undefined}
				disabled={!onEdit}
				className="h-6 gap-1.5 rounded-sm pr-1 text-mini font-normal hover:bg-state-hover disabled:opacity-100"
				onClick={onEdit}
			>
				<DrawingThumb
					storyboard={storyboard}
					seconds={draft.seconds}
					annotation={draft.annotation}
					width={42}
					height={24}
				/>
				Drawing
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="icon-2xs"
				aria-label="Discard the drawing"
				className="mr-0.5"
				onClick={onRemove}
			>
				<XIcon />
			</Button>
		</span>
	);
}

const MENTION_QUERY = /(?:^|\s)@([\p{L}\p{N}._-]*)$/u;

function FollowingChip({
	store,
	frameRate,
	withHours,
	onSeek,
}: {
	store: PlayerStore;
	frameRate: number | null;
	withHours: boolean;
	onSeek?: (seconds: number) => void;
}) {
	/* Whole seconds while playing (one render a second, not one a frame:
	   nobody anchors a note mid-play); the exact frame once paused. */
	const seconds = usePlayerSelector(store, (state) =>
		state.paused ? state.currentTime : Math.floor(state.currentTime),
	);
	return <AnchorChip seconds={seconds} frameRate={frameRate} withHours={withHours} onSeek={onSeek} />;
}

export function Composer({
	variant = "new",
	draftKey,
	store,
	frameRate,
	withHours,
	focusRequest = null,
	range = null,
	onClearRange,
	onSetRange,
	storyboard,
	disabledReason = null,
	canDraw = false,
	onDraw,
	onSeek,
	onSubmit,
	onCancel,
	onFocusChange,
	replySeconds = 0,
	sending = false,
	attachVideoId,
	className,
	placeholder = "Comment",
	children,
}: {
	variant?: "new" | "reply";
	draftKey: DraftKey;
	/** The main composer follows this player's playhead. */
	store?: PlayerStore;
	frameRate: number | null;
	withHours: boolean;
	focusRequest?: ComposerFocusRequest | null;
	/** The timeline's in/out selection (start = end: an in point alone). */
	range?: TimeSpan | null;
	onClearRange?: () => void;
	/** "Set end": the anchor becomes a span (the page's selection). */
	onSetRange?: (range: TimeSpan) => void;
	/** For the drawing chip's thumbnail. */
	storyboard?: Storyboard;
	/** Set while there's nothing playable: the surface becomes this line. */
	disabledReason?: string | null;
	canDraw?: boolean;
	/** Draw on `seconds` (pauses there). */
	onDraw?: (seconds: number) => void;
	onSeek?: (seconds: number) => void;
	onSubmit: (text: string, seconds: number, range: TimeSpan | null, attachments: CommentAttachment[]) => void;
	onCancel?: () => void;
	onFocusChange?: (focused: boolean) => void;
	/** Replies: the thread's time (the anchor isn't shown). */
	replySeconds?: number;
	sending?: boolean;
	/** The video files attach to; unset, the composer takes no files. */
	attachVideoId?: string;
	className?: string;
	placeholder?: string;
	/** Above the tray (the reply's context line). */
	children?: ReactNode;
}) {
	const [text, setText] = useState("");
	const [held, setHeld] = useState<number | null>(null);
	const [focused, setFocused] = useState(false);
	const [mention, setMention] = useState<{ query: string; active: number } | null>(null);
	const fieldRef = useRef<HTMLTextAreaElement>(null);
	const pickerRef = useRef<HTMLInputElement>(null);
	const [dragging, setDragging] = useState(false);
	const files = usePendingAttachments(attachVideoId);
	const menuId = useId();
	const annotate = useAnnotationDraftsContext();
	const draft = annotate?.drafts[draftKey];
	const drawingHere = annotate?.drawing?.key === draftKey;
	const members = useMembers({ enabled: mention !== null });
	const matches = mention ? matchMembers((members.data?.data ?? []) as Mentionable[], mention.query) : [];
	const isReply = variant === "reply";
	const fullRange = !isReply && range && range[1] > range[0] ? range : null;
	const inPoint = !isReply && range && !fullRange ? range[0] : null;
	const drawnAt = draft?.seconds ?? (drawingHere ? annotate?.drawing?.seconds : undefined);
	const anchored = isReply ? replySeconds : (drawnAt ?? fullRange?.[0] ?? inPoint ?? held);
	const canSend =
		(text.trim().length > 0 || draft !== undefined) && !sending && !files.uploading && !files.failed;

	useEffect(() => {
		if (!focusRequest || disabledReason) return;
		setHeld(focusRequest.seconds);
		if (focusRequest.focus !== false) fieldRef.current?.focus();
	}, [focusRequest, disabledReason]);

	if (disabledReason) {
		return (
			<p data-slot="composer" className={cn("px-1 py-2 text-small text-muted-foreground", className)}>
				{disabledReason}
			</p>
		);
	}

	const currentSeconds = () => anchored ?? store?.get().currentTime ?? 0;

	const submit = () => {
		if (!canSend) return;
		onSubmit(text.trim(), currentSeconds(), fullRange, files.take());
		setText("");
		setHeld(null);
		setMention(null);
		onClearRange?.();
	};

	const readMention = (value: string, caret: number) => {
		const found = MENTION_QUERY.exec(value.slice(0, caret));
		setMention((current) => (found ? { query: found[1] ?? "", active: current?.active ?? 0 } : null));
	};

	const pick = (member: Mentionable) => {
		const field = fieldRef.current;
		const caret = field?.selectionStart ?? text.length;
		const before = text.slice(0, caret).replace(/@([\p{L}\p{N}._-]*)$/u, `@${member.name} `);
		const next = before + text.slice(caret);
		setText(next);
		setMention(null);
		requestAnimationFrame(() => {
			field?.focus();
			field?.setSelectionRange(before.length, before.length);
		});
	};

	const openMention = () => {
		const field = fieldRef.current;
		const caret = field?.selectionStart ?? text.length;
		const spacer = caret > 0 && !/\s$/.test(text.slice(0, caret)) ? " " : "";
		const before = `${text.slice(0, caret)}${spacer}@`;
		setText(before + text.slice(caret));
		setMention({ query: "", active: 0 });
		requestAnimationFrame(() => {
			field?.focus();
			field?.setSelectionRange(before.length, before.length);
		});
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.nativeEvent.isComposing) return;
		if (mention && matches.length > 0) {
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const step = event.key === "ArrowDown" ? 1 : -1;
				setMention({ ...mention, active: (mention.active + step + matches.length) % matches.length });
				return;
			}
			if (event.key === "Enter" || event.key === "Tab") {
				event.preventDefault();
				const member = matches[mention.active] ?? matches[0];
				if (member) pick(member);
				return;
			}
		}
		if (event.key === "Escape") {
			event.preventDefault();
			if (mention) {
				setMention(null);
				return;
			}
			if (drawingHere) {
				annotate?.close();
				return;
			}
			if (isReply && !text.trim()) onCancel?.();
			event.currentTarget.blur();
			return;
		}
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			submit();
		}
	};

	return (
		<form
			data-slot="composer"
			data-variant={variant}
			data-dragging={dragging || undefined}
			className={cn(
				"relative flex flex-col rounded-xl bg-inset shadow-(--shadow-inset) [--corner-child-radius:calc(var(--radius-xl)-6px)] focus-within:outline-2 focus-within:outline-offset-0 focus-within:outline-focus-ring/60 data-dragging:outline-2 data-dragging:outline-offset-0 data-dragging:outline-focus-ring",
				className,
			)}
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
			onDragOver={
				attachVideoId
					? (event) => {
							if (!hasFiles(event)) return;
							event.preventDefault();
							event.dataTransfer.dropEffect = "copy";
							setDragging(true);
						}
					: undefined
			}
			onDragLeave={
				attachVideoId
					? (event) => {
							if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
						}
					: undefined
			}
			onDrop={
				attachVideoId
					? (event) => {
							if (!hasFiles(event)) return;
							event.preventDefault();
							setDragging(false);
							files.add([...event.dataTransfer.files]);
							fieldRef.current?.focus();
						}
					: undefined
			}
		>
			{mention ? (
				<MentionMenu
					id={menuId}
					className="absolute bottom-full left-0 z-10 mb-2"
					members={matches}
					active={Math.min(mention.active, Math.max(0, matches.length - 1))}
					loading={members.isPending}
					onPick={pick}
					onHover={(index) => setMention({ ...mention, active: index })}
				/>
			) : null}
			{children}
			<div className="relative flex">
				<Textarea
					ref={fieldRef}
					variant="inline"
					rows={1}
					value={text}
					aria-label={isReply ? "Reply" : "Comment"}
					aria-expanded={mention ? true : undefined}
					aria-controls={mention && matches.length > 0 ? menuId : undefined}
					aria-activedescendant={
						mention && matches.length > 0
							? `${menuId}-${Math.min(mention.active, matches.length - 1)}`
							: undefined
					}
					placeholder={placeholder}
					autoFocus={isReply}
					className={cn(
						"field-sizing-content max-h-48 min-h-10 w-full resize-none px-3 pt-2.5 pb-1 text-regular placeholder:text-placeholder",
						focused && "min-h-18",
					)}
					onChange={(event) => {
						setText(event.target.value);
						if (held === null && !isReply) setHeld(store?.get().currentTime ?? 0);
						readMention(event.target.value, event.target.selectionStart);
					}}
					onFocus={() => {
						setFocused(true);
						onFocusChange?.(true);
						if (!isReply) setHeld((value) => value ?? store?.get().currentTime ?? 0);
					}}
					onBlur={(event) => {
						setFocused(false);
						onFocusChange?.(false);
						setMention(null);
						/* Focus moving to the tray (Set end, Draw) keeps the anchor. */
						const next = event.relatedTarget;
						const inside = next instanceof Node && event.currentTarget.form?.contains(next) === true;
						if (!inside && !text.trim() && drawnAt === undefined) setHeld(null);
					}}
					onKeyDown={onKeyDown}
					onPaste={
						attachVideoId
							? (event) => {
									const pasted = [...event.clipboardData.files];
									if (pasted.length === 0) return;
									event.preventDefault();
									files.add(pasted);
								}
							: undefined
					}
				/>
				{!focused && !text && !isReply ? (
					<Kbd className="pointer-events-none absolute top-2.5 right-3 pointer-coarse:hidden max-md:hidden">
						C
					</Kbd>
				) : null}
			</div>
			{/* What the comment carries: the drawing, then files (their chips
			    flow into this row). */}
			{(draft && annotate) || files.items.length > 0 ? (
				<div data-slot="composer-attached" className="flex flex-wrap gap-1 px-2 pt-1 [&>ul]:contents">
					{draft && annotate ? (
						<DrawingChip
							draft={draft}
							storyboard={storyboard}
							active={drawingHere}
							onEdit={
								canDraw && onDraw && (annotate.drawing === null || drawingHere)
									? () => (drawingHere ? annotate.close() : onDraw(draft.seconds))
									: undefined
							}
							onRemove={() => discardDrawing(annotate, draftKey)}
						/>
					) : null}
					<PendingAttachmentChips items={files.items} onRemove={files.remove} />
				</div>
			) : null}
			<div className="flex h-10 items-center gap-1 px-2 max-md:h-12 max-md:gap-0 max-md:px-1 max-md:[&>[data-key]]:min-h-11 max-md:[&>[data-key]]:min-w-11 max-md:[&>[data-key]>svg]:size-4">
				{isReply || !store ? null : anchored !== null && anchored !== undefined ? (
					<SpanAnchorChip
						store={store}
						start={fullRange?.[0] ?? anchored}
						range={fullRange}
						frameRate={frameRate}
						withHours={withHours}
						onSeek={onSeek}
						onSetEnd={
							onSetRange && !drawingHere
								? () => {
										const start = fullRange?.[0] ?? anchored;
										const end = store.get().currentTime;
										if (end <= start) return;
										setHeld(start);
										onSetRange([start, end]);
									}
								: undefined
						}
						onRelease={
							fullRange
								? () => {
										setHeld(fullRange[0]);
										onClearRange?.();
									}
								: drawnAt !== undefined
									? undefined
									: inPoint !== null
										? () => onClearRange?.()
										: () => {
												setHeld(null);
											}
						}
					/>
				) : (
					<FollowingChip store={store} frameRate={frameRate} withHours={withHours} onSeek={onSeek} />
				)}
				{canDraw && onDraw ? (
					<KeyTooltip
						label={drawingHere ? "Done drawing" : draft ? "Edit the drawing" : "Draw on the frame"}
						shortcut={drawingHere ? "Esc" : isReply ? undefined : "D"}
					>
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label="Draw on the frame"
							aria-pressed={drawingHere}
							disabled={annotate?.drawing !== null && !drawingHere}
							className="aria-pressed:bg-info/15 aria-pressed:text-foreground"
							onClick={() => {
								if (drawingHere) {
									annotate?.close();
									return;
								}
								const seconds = currentSeconds();
								if (!isReply) setHeld(seconds);
								onDraw(seconds);
							}}
						>
							<PencilSimpleIcon />
						</Button>
					</KeyTooltip>
				) : null}
				{attachVideoId ? (
					<>
						<KeyTooltip label="Attach images, PDFs or clips">
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								aria-label="Attach files"
								onClick={() => pickerRef.current?.click()}
							>
								<PaperclipIcon />
							</Button>
						</KeyTooltip>
						<Input
							ref={pickerRef}
							type="file"
							multiple
							accept={ATTACH_ACCEPT}
							tabIndex={-1}
							aria-hidden
							className="hidden"
							onChange={(event) => {
								const picked = [...(event.target.files ?? [])];
								event.target.value = "";
								files.add(picked);
							}}
						/>
					</>
				) : null}
				<KeyTooltip label="Mention someone" shortcut="@">
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						aria-label="Mention someone"
						onClick={openMention}
					>
						<AtIcon />
					</Button>
				</KeyTooltip>
				<div className="flex-1" />
				{isReply ? (
					<Button type="button" variant="ghost" size="xs" onClick={onCancel}>
						Cancel
					</Button>
				) : null}
				<KeyTooltip label="Send" shortcut="↵">
					<Button
						type="submit"
						variant={isReply ? "secondary" : "primary"}
						size={isReply ? "icon-xs" : "icon-sm"}
						aria-label="Send"
						disabled={!canSend}
					>
						<PendingIcon pending={sending} icon={<ArrowUpIcon />} />
					</Button>
				</KeyTooltip>
			</div>
		</form>
	);
}
