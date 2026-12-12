import { Children, type ComponentProps, type CSSProperties, type ReactNode } from "react";

import { Button } from "#/components/ui/button.tsx";
import { cardSurfaceVariants } from "#/components/ui/card-variants.ts";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { cn } from "#/lib/utils.ts";
import { isInlineOnMobile } from "./card-row-layout.ts";
import { KitTag } from "./section-header.tsx";
import { SettingStatus } from "./setting-status.tsx";
import { STATUS_TONE_CLASS, type StatusTone, TONE_INK_CLASS } from "./status-tone.ts";

/* The raised settings card from the Paper redesigns: one --card-panel slab
   (18px radius, the panel emboss) holding hairline-separated rows. Two row
   grammars share it:
     - "setting": label + one-line hint on the left, a control on the right.
     - "table":   64px rows whose trailing cells sit in fixed-width lanes so
                  columns line up across rows and with a mono header row.
   Direct children are divided by hairlines; wrap rows in <CardSection> to
   group them under a label without hairlines between them. */

export function CardList({
	divided = true,
	empty,
	className,
	children,
	...props
}: {
	divided?: boolean;
	/* Shown inside the slab when there are no rows, so an empty list never
	   renders as a bare 0-height card. */
	empty?: ReactNode;
	className?: string;
	children: ReactNode;
} & Omit<ComponentProps<"div">, "children">) {
	const isEmpty = empty !== undefined && Children.toArray(children).length === 0;
	return (
		<div
			data-slot="card-list"
			className={cn(
				cardSurfaceVariants({ variant: "panel" }),
				"flex w-full flex-col overflow-clip",
				divided && "divide-y divide-border/40",
				className,
			)}
			{...props}
		>
			{isEmpty ? (
				<div data-slot="card-list-empty" className="px-5 py-8 text-center text-regular text-muted-foreground">
					{empty}
				</div>
			) : (
				children
			)}
		</div>
	);
}

/* A fixed-width cell. Every row (and the header) must render the same lanes
   in the same order — including empty ones — so the columns align. */
export function CardLane({
	width,
	grow = false,
	align = "start",
	className,
	children,
}: {
	/* px; ignored when `grow`. */
	width?: number;
	grow?: boolean;
	align?: "start" | "end" | "center";
	className?: string;
	children?: ReactNode;
}) {
	const style: CSSProperties | undefined = !grow && width !== undefined ? { width } : undefined;
	return (
		<div
			data-slot="card-lane"
			style={style}
			className={cn(
				"flex min-w-0 flex-col gap-0.75",
				grow ? "flex-1" : "shrink-0",
				align === "end" && "items-end text-right",
				align === "center" && "items-center",
				className,
			)}
		>
			{children}
		</div>
	);
}

/* Column labels for a table-layout list, in the settings hint voice: small,
   medium weight, muted ink, sentence case (no mono, no capitals). */
export function CardListHeader({ className, children }: { className?: string; children: ReactNode }) {
	return (
		<div
			data-slot="card-list-header"
			className={cn(
				"flex h-9 shrink-0 items-center gap-4 pr-3 pl-5 text-small leading-tight font-medium text-muted-foreground",
				className,
			)}
		>
			{children}
		</div>
	);
}

/* Where a setting's value comes from, said only when it's the exception
   (inheriting the wider value is the norm, so it shows nothing):
   - override: the row sets its own value over a wider one. An "Overridden"
     tag follows the label, and a Reset key joins the control under the
     pointer or keyboard focus (always shown on touch), its tooltip naming
     what it returns to.
   - tag: any other exception worth a word, after the label ("Overridden in
     2 projects" on an organization default). */
export type SettingOverride = {
	onReset: () => void;
	/* What Reset returns to: "the organization's value (Squash)". */
	resetTo: string;
};

export function SettingLabel({
	label,
	tag,
	override,
}: {
	label: ReactNode;
	tag: ReactNode;
	override: SettingOverride | undefined;
}) {
	if (tag === undefined && override === undefined) return label;
	return (
		<span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
			{label}
			{override ? <KitTag>Overridden</KitTag> : null}
			{tag}
		</span>
	);
}

export function SettingReset({ override }: { override: SettingOverride }) {
	return (
		<KeyTooltip label={`Back to ${override.resetTo}`}>
			<Button
				variant="ghost"
				size="sm"
				onClick={override.onReset}
				className="opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/setting-row:opacity-100 group-hover/setting-row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
			>
				Reset
			</Button>
		</KeyTooltip>
	);
}

export function CardRow({
	label,
	hint,
	status,
	tag,
	override,
	lock,
	leading,
	layout = "setting",
	density = "default",
	muted = false,
	className,
	children,
}: {
	label?: ReactNode;
	hint?: ReactNode;
	/* One SettingStatus line under the hint: a note or a warning
	   (kit/setting-status.tsx). */
	status?: ReactNode;
	/* An exception worth a word, as a tag after the label. */
	tag?: ReactNode;
	/* The row overrides a wider value: a tag and a Reset (SettingOverride). */
	override?: SettingOverride;
	/* Why the control can't change ("Set by your organization"): a lock line
	   under the control, and a not-allowed cursor over the whole control
	   column (a disabled key has no pointer events of its own). The control
	   itself is disabled by the caller. */
	lock?: ReactNode;
	/* Icon tile / avatar before the label block. */
	leading?: ReactNode;
	layout?: "setting" | "table";
	/* compact: the 56px permission rows (12px hint, tighter stack). */
	density?: "default" | "compact";
	/* Disabled/inactive entity: label and hint recede. */
	muted?: boolean;
	className?: string;
	/* setting: the trailing control(s). table: the trailing <CardLane>s. */
	children?: ReactNode;
}) {
	const labelBlock =
		label !== undefined || hint !== undefined || status !== undefined ? (
			<div
				className={cn(
					"flex min-w-0 flex-col",
					layout === "table" ? "gap-0.75" : density === "compact" ? "gap-px" : "gap-0.5",
					/* Beside a leading tile, the text centres on it by its ink:
					   the first line trims to cap height and the last to its
					   baseline (descenders hang), so the block isn't pushed ~3px
					   low by the room above the label's capitals. Spacing
					   between the lines is unchanged. */
					leading !== undefined &&
						"[&>:first-child]:[text-box-edge:cap_alphabetic] [&>:first-child:not(:last-child)]:[text-box-trim:trim-start] [&>:last-child]:[text-box-edge:cap_alphabetic] [&>:last-child:not(:first-child)]:[text-box-trim:trim-end] [&>:only-child]:[text-box-trim:trim-both]",
				)}
			>
				{label !== undefined ? (
					/* A string label truncates with its full text in a title; a
					   rich label in a setting row wraps to two lines instead, so
					   a long name is never unreachable. */
					<div
						title={typeof label === "string" ? label : undefined}
						className={cn(
							"text-regular font-medium",
							/* Single line: clipped sideways only, so the optical trim
							   (leading rows) never shaves descenders off a lone label. */
							typeof label === "string" || layout === "table"
								? "overflow-x-clip overflow-y-visible text-ellipsis whitespace-nowrap"
								: "line-clamp-2",
							muted ? "text-muted-foreground" : "text-foreground",
						)}
					>
						<SettingLabel label={label} tag={tag} override={override} />
					</div>
				) : null}
				{hint !== undefined ? (
					<div
						className={cn(
							density === "compact" || layout === "table" ? "text-mini" : "text-small",
							muted ? "text-faint-foreground" : "text-muted-foreground",
						)}
					>
						{hint}
					</div>
				) : null}
				{status}
			</div>
		) : null;

	if (layout === "table") {
		return (
			<div
				data-slot="card-row"
				data-layout="table"
				className={cn(
					"flex h-16 shrink-0 items-center gap-4 pr-3 pl-5 text-regular text-muted-foreground tabular-nums",
					className,
				)}
			>
				{labelBlock ? (
					<div className="flex min-w-0 flex-1 items-center gap-3">
						{leading}
						{labelBlock}
					</div>
				) : null}
				{children}
			</div>
		);
	}

	return (
		<div
			data-slot="card-row"
			data-layout="setting"
			className={cn(
				"group/setting-row flex items-center justify-between gap-6 px-5 narrow:flex-wrap narrow:gap-x-4 narrow:gap-y-2.5 max-md:px-3.5",
				density === "compact" ? "min-h-14 py-2 narrow:py-3.5" : "min-h-15 py-3.5",
				/* A lock note hangs under the control: the row aligns to the top
				   and the label block takes the control's 32px height, so the
				   label lines up with the control, not with control plus note. */
				children && lock !== undefined && "md:items-start",
				className,
			)}
		>
			<div
				className={cn(
					"flex min-w-0 items-center gap-3 narrow:min-w-[min(100%,12rem)] narrow:flex-1",
					children && lock !== undefined && "md:min-h-8",
				)}
			>
				{leading}
				{labelBlock}
				{/* On phones a wide control takes its own line, so its Reset
				    stays up here beside the label instead of wrapping above it. */}
				{override && children && lock === undefined ? (
					<span className="ms-auto hidden shrink-0 narrow:block">
						<SettingReset override={override} />
					</span>
				) : null}
			</div>
			{/* Below md the row wraps rather than stacks: a compact control (a
			    switch, a key, a ⋯) keeps its place at the label's right, and a
			    wide one (a field, a select, a value slot, a slider) takes its
			    own full-width line under the label. A segmented control wraps
			    under it only when it can't fit beside it. */}
			{children && lock !== undefined ? (
				<div className="flex shrink-0 cursor-not-allowed flex-col items-end gap-1.5 narrow:w-full narrow:items-stretch">
					<div className="flex items-center gap-toolbar narrow:w-full narrow:flex-wrap">{children}</div>
					<SettingStatus tone="locked" className="pt-0">
						{lock}
					</SettingStatus>
				</div>
			) : children ? (
				<div
					data-slot="card-row-control"
					className={cn(
						"flex shrink-0 items-center gap-toolbar narrow:flex-wrap",
						!isInlineOnMobile(className) &&
							/* A switch and a checkbox carry a hidden checkbox input, so
							   only text-like inputs count as wide. */
							"narrow:has-[input:not([type=checkbox],[type=radio]),textarea,[data-slot=select-trigger],[data-slot=field-trigger],[data-slot=input-group],[data-slot=slider],[data-slot=radio-group]]:w-full",
					)}
				>
					{override ? (
						<span className="contents narrow:hidden">
							<SettingReset override={override} />
						</span>
					) : null}
					{children}
				</div>
			) : null}
		</div>
	);
}

/* Rows grouped under a small label, with no hairlines between them. */
export function CardSection({
	label,
	className,
	children,
}: {
	label?: ReactNode;
	className?: string;
	children: ReactNode;
}) {
	return (
		<div data-slot="card-section" className={cn("flex flex-col pb-2", className)}>
			{label ? <CardGroupLabel>{label}</CardGroupLabel> : null}
			{children}
		</div>
	);
}

export function CardGroupLabel({ className, children }: { className?: string; children: ReactNode }) {
	return (
		<div
			data-slot="card-group-label"
			className={cn(
				"flex items-center px-5 pt-4 pb-1 text-small font-medium text-muted-foreground",
				className,
			)}
		>
			{children}
		</div>
	);
}

/* The quieter strip closing a list ("Show 7 more · Sorted by last used"). */
export function CardListFooter({
	action,
	meta,
	className,
}: {
	action?: ReactNode;
	meta?: ReactNode;
	className?: string;
}) {
	return (
		<div
			data-slot="card-list-footer"
			className={cn(
				"flex h-11 shrink-0 items-center justify-between gap-4 bg-card px-5 text-small",
				className,
			)}
		>
			<div className="font-medium text-foreground">{action}</div>
			<div className="text-faint-foreground">{meta}</div>
		</div>
	);
}

/* A tinted notice across the top of a card (rotation in progress, legacy
   permissions). */
export function CardBanner({
	tone,
	icon,
	className,
	children,
}: {
	tone: Extract<StatusTone, "warn" | "info" | "error">;
	icon?: ReactNode;
	className?: string;
	children: ReactNode;
}) {
	return (
		<div
			data-slot="card-banner"
			data-tone={tone}
			className={cn(
				STATUS_TONE_CLASS[tone],
				"flex items-start gap-2.5 border-b border-(--tone)/18 bg-(--tone)/8 px-5 py-3 text-small text-pretty",
				TONE_INK_CLASS,
				"[&>svg]:mt-px [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-(--tone)",
				className,
			)}
		>
			{icon}
			<div className="min-w-0 flex-1">{children}</div>
		</div>
	);
}

/* The rounded square that holds an entity icon (service account robot,
   empty-state glyph, page-header identity). */
export function IconTile({
	size = "sm",
	className,
	children,
}: {
	/* sm 32px (table rows), lg 44px (page headers, empty states). */
	size?: "sm" | "lg";
	className?: string;
	children: ReactNode;
}) {
	return (
		<div
			data-slot="icon-tile"
			className={cn(
				"flex shrink-0 items-center justify-center bg-control text-secondary-foreground",
				size === "sm"
					? "size-8 rounded-md [&_svg:not([class*='size-'])]:size-4"
					: "size-11 rounded-lg [&_svg:not([class*='size-'])]:size-5",
				className,
			)}
		>
			{children}
		</div>
	);
}
