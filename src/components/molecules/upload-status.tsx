import { useCallback, useEffect, useState } from "react";
import { ProgressLine } from "#/components/molecules/media/media-status.tsx";
import {
	UploadsGlyph,
	UploadsPopover,
	UploadsRing,
	useUploadsSummary,
} from "#/components/molecules/uploads/uploads-popover.tsx";
import { SIDEBAR_ROW } from "#/components/shell/sidebar-chrome.ts";
import { Button } from "#/components/ui/button.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { formatShortcut, useShortcuts } from "#/lib/shortcuts.ts";
import { useUploadQueue } from "#/lib/upload/queue-store.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import { cn } from "#/lib/utils.ts";

/* The sidebar footer row for uploads:
   shown only while the queue has items, above Settings. A 32px sidebar
   row (glyph, "Uploading 2 files", percent) over a 2px progress line; it
   opens the queue popover to its right (⇧U). When everything is uploaded
   and encoded it says so with a check and leaves 8s later, unless the
   pointer or focus is on it.

   `collapsed` is the 47px rail: the row becomes a 20px progress ring
   around the upload glyph, its label in the tooltip. */

const DONE_LINGER_MS = 8000;

export function UploadStatus({ collapsed }: { collapsed: boolean }) {
	const summary = useUploadsSummary();
	const { clearFinished } = useUploadQueue();
	const isPhone = useMobileViewport();
	const [open, setOpen] = useState(false);
	const [held, setHeld] = useState(false);
	/* In the phone sidebar sheet, the popover portals into the sheet. */
	const [sheet, setSheet] = useState<HTMLElement | null>(null);
	const rowRef = useCallback((node: HTMLDivElement | null) => {
		setSheet(node?.closest<HTMLElement>("[data-slot='sheet-content']") ?? null);
	}, []);
	const shown = summary.kind !== "idle";

	useEffect(() => {
		if (summary.kind !== "done" || held || open) return;
		const timer = window.setTimeout(clearFinished, DONE_LINGER_MS);
		return () => window.clearTimeout(timer);
	}, [summary.kind, held, open, clearFinished]);

	useShortcuts(
		[
			{
				id: "uploads.open",
				label: "Show uploads",
				keys: "Shift+U",
				group: "Global",
				/* The phone sheet's copy of the row stays out of the keymap. */
				enabled: shown && !isPhone && sheet === null,
				run: () => setOpen((current) => !current),
			},
		],
		{ scope: "shell" },
	);

	if (!shown) return null;

	const percent =
		summary.kind === "uploading" && summary.fraction !== null
			? `${Math.floor(summary.fraction * 100)}%`
			: null;
	const trigger = collapsed ? (
		<Button
			variant="ghost"
			size={null}
			aria-label={percent ? `${summary.label}, ${percent}` : summary.label}
			className={cn(SIDEBAR_ROW, "w-8 justify-center px-0")}
		>
			<UploadsRing summary={summary} />
		</Button>
	) : (
		<Button
			variant="ghost"
			size={null}
			className={cn(SIDEBAR_ROW, "w-full justify-start font-normal", open && "bg-state-hover")}
		>
			<UploadsGlyph summary={summary} />
			<span
				className={cn(
					"min-w-0 flex-1 truncate text-left",
					summary.kind === "failed" && "text-destructive-ink",
				)}
			>
				{summary.label}
			</span>
			{percent ? (
				<span className="shrink-0 text-mini text-muted-foreground tabular-nums">{percent}</span>
			) : null}
		</Button>
	);

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: pointer and focus only hold the finished row on screen; the button inside is the control
		<div
			ref={rowRef}
			data-upload-status
			onPointerEnter={() => setHeld(true)}
			onPointerLeave={() => setHeld(false)}
			onFocus={() => setHeld(true)}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHeld(false);
			}}
			className={cn(
				"flex flex-col transition-opacity duration-(--duration-base) ease-out starting:opacity-0",
				collapsed ? "items-center" : "w-full",
			)}
		>
			<UploadsPopover
				open={open}
				onOpenChange={setOpen}
				summary={summary}
				portalRoot={sheet}
				trigger={
					collapsed ? (
						<KeyTooltip label={summary.label} shortcut={formatShortcut("Shift+U")} side="right">
							{trigger}
						</KeyTooltip>
					) : (
						trigger
					)
				}
			/>
			{collapsed || summary.kind !== "uploading" ? null : (
				<ProgressLine value={summary.fraction} className="mx-2.25 -mt-0.5 mb-0.5 w-auto" />
			)}
		</div>
	);
}

/* Phones: the header's uploads key while uploads run (the sidebar is in
   the ☰ sheet there). A 40px ghost icon key with the ring; it opens the
   same queue as a bottom sheet. Renders nothing when idle. */
export function UploadsHeaderKey() {
	const summary = useUploadsSummary();
	const [open, setOpen] = useState(false);
	if (summary.kind === "idle") return null;
	const percent =
		summary.kind === "uploading" && summary.fraction !== null
			? `, ${Math.floor(summary.fraction * 100)}%`
			: "";
	return (
		<UploadsPopover
			open={open}
			onOpenChange={setOpen}
			summary={summary}
			side="bottom"
			trigger={
				<Button variant="ghost" size="icon" aria-label={`${summary.label}${percent}`} className="shrink-0">
					<UploadsRing summary={summary} />
				</Button>
			}
		/>
	);
}
