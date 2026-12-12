import type { ComponentProps } from "react";
import {
	ArrowClockwiseIcon,
	ArrowCounterClockwiseIcon,
	CheckIcon,
	TrashIcon,
} from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Separator } from "#/components/ui/separator.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { cn } from "#/lib/utils.ts";
import { ANNOTATION_COLOR_HEX, ANNOTATION_COLOR_LABEL, type AnnotationColor } from "#shared/annotations.ts";
import { type AnnotateTool, TOOLS } from "./tools.tsx";

/* The drawing tools as the player's control-bar row: same 44px, same place, right under the
   frame, so nothing floats over the picture. Tools, five colours, undo and
   redo scroll inside the row when it is narrow (phones); the two ways out
   are pinned at its end and never scroll away: Discard (the drawing goes,
   with an undo toast) and Done (Esc), a raised key so it reads as the way
   back. Done keeps the drawing in the comment's draft; the one commit is
   the composer's Send. Presentational: the editor owns the state. */

/** The swatches on offer, keyed 1–5 while drawing. */
export const SWATCHES: readonly AnnotationColor[] = ["red", "yellow", "green", "blue", "white"];

/** A colour's dot. The ink is data shared with toSvg, not a theme role. */
export function ColorDot({ color, className }: { color: AnnotationColor; className?: string }) {
	return (
		<span
			aria-hidden
			className={cn("block size-3.5 rounded-full shadow-(--shadow-rim)", className)}
			style={{ backgroundColor: ANNOTATION_COLOR_HEX[color] }}
		/>
	);
}

/* A segment that can be a tooltip's trigger: the trigger would stamp its
   own data-slot over the segment's, and the sliding thumb finds the
   pressed segment by that slot. */
function ToolSegment(props: ComponentProps<typeof ToggleGroupItem<AnnotateTool>>) {
	return <ToggleGroupItem<AnnotateTool> {...props} data-slot="toggle-group-item" />;
}

function ColorSegment(props: ComponentProps<typeof ToggleGroupItem<AnnotationColor>>) {
	return <ToggleGroupItem<AnnotationColor> {...props} data-slot="toggle-group-item" />;
}

export function AnnotationToolbar({
	tool,
	color,
	canUndo,
	canRedo,
	canDiscard,
	onToolChange,
	onColorChange,
	onUndo,
	onRedo,
	onDiscard,
	onDone,
	className,
}: {
	tool: AnnotateTool;
	color: AnnotationColor;
	canUndo: boolean;
	canRedo: boolean;
	/** There is something to discard. */
	canDiscard: boolean;
	onToolChange: (tool: AnnotateTool) => void;
	onColorChange: (color: AnnotationColor) => void;
	onUndo: () => void;
	onRedo: () => void;
	onDiscard: () => void;
	onDone: () => void;
	className?: string;
}) {
	return (
		<div
			role="toolbar"
			aria-label="Drawing tools"
			data-slot="annotation-toolbar"
			className={cn(
				"flex h-(--control-bar-height) min-w-0 items-center gap-1 px-2 text-foreground",
				className,
			)}
		>
			{/* Scrolls on narrow screens; the fade at its end says there is more. */}
			<div
				data-scroll-x
				className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto mask-r-from-[calc(100%-24px)] [scrollbar-width:none]"
			>
				<ToggleGroup<AnnotateTool>
					aria-label="Tool"
					size="md"
					value={[tool]}
					onValueChange={(next) => {
						const picked = next.find((entry) => entry !== tool);
						if (picked) onToolChange(picked);
					}}
				>
					{TOOLS.map(({ tool: value, label, shortcut, icon: Icon }) => (
						<KeyTooltip key={value} label={label} shortcut={shortcut}>
							<ToolSegment value={value} aria-label={label} className="px-2">
								<Icon />
							</ToolSegment>
						</KeyTooltip>
					))}
				</ToggleGroup>
				<Separator orientation="vertical" className="mx-1 h-5" />
				<ToggleGroup<AnnotationColor>
					aria-label="Colour"
					size="md"
					value={SWATCHES.includes(color) ? [color] : []}
					onValueChange={(next) => {
						const picked = next.find((entry) => entry !== color);
						if (picked) onColorChange(picked);
					}}
				>
					{SWATCHES.map((value, index) => (
						<KeyTooltip key={value} label={ANNOTATION_COLOR_LABEL[value]} shortcut={String(index + 1)}>
							<ColorSegment value={value} aria-label={ANNOTATION_COLOR_LABEL[value]} className="px-2">
								<ColorDot color={value} />
							</ColorSegment>
						</KeyTooltip>
					))}
				</ToggleGroup>
				<Separator orientation="vertical" className="mx-1 h-5" />
				<KeyTooltip label="Undo" shortcut="⌘Z">
					<Button variant="ghost" size="icon-sm" aria-label="Undo" disabled={!canUndo} onClick={onUndo}>
						<ArrowCounterClockwiseIcon />
					</Button>
				</KeyTooltip>
				<KeyTooltip label="Redo" shortcut="⇧⌘Z">
					<Button variant="ghost" size="icon-sm" aria-label="Redo" disabled={!canRedo} onClick={onRedo}>
						<ArrowClockwiseIcon />
					</Button>
				</KeyTooltip>
			</div>
			<div className="flex shrink-0 items-center gap-1 pl-1">
				<KeyTooltip label="Discard the drawing">
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Discard the drawing"
						disabled={!canDiscard}
						onClick={onDiscard}
					>
						<TrashIcon />
					</Button>
				</KeyTooltip>
				<KeyTooltip label="Done drawing" shortcut="Esc">
					<Button variant="secondary" size="sm" onClick={onDone}>
						<CheckIcon />
						Done
					</Button>
				</KeyTooltip>
			</div>
		</div>
	);
}
