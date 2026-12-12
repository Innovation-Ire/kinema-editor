"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { useRender } from "@base-ui/react/use-render";
import type * as React from "react";
import { Children, createContext, isValidElement, use } from "react";
import { CaretDownIcon, CaretUpIcon } from "#/components/icons/icons.tsx";
import { PhoneSheetHeader } from "#/components/kit/sheet-dialog.tsx";
import {
	MOBILE_SHEET_BACKDROP_MOTION_CLASS,
	MOBILE_SHEET_EDGE_CLASS,
	MOBILE_SHEET_SLIDE_CLASS,
} from "#/components/kit/sheet-dialog-classes.ts";
import {
	MENU_LABEL,
	MENU_LIST,
	MENU_MOTION,
	MENU_ROW,
	MENU_ROW_BASE_UI,
	MENU_SEPARATOR,
	MENU_SURFACE,
} from "#/components/ui/menu.ts";
import { SelectionCheck } from "#/components/ui/selection-check.tsx";
import { cn } from "#/lib/utils.ts";

/* Select variants. `plain` drops the per-row selection indicator — the
   trailing check — for a clean list
   where the trigger alone conveys the current value, e.g. the composer model
   switcher. Set on SelectContent; consumed by SelectItem through context so it
   cascades to every row without threading a prop onto each. */
/* A select item's value: anything JSON-shaped (a JsonValue). */
type JsonValue = boolean | null | number | string | JsonValue[] | { [key: string]: JsonValue };

type SelectVariant = "default" | "plain";
const SelectVariantContext = createContext<SelectVariant>("default");

/* Base UI's Select.Value renders the label for the selected value only when
   Root is given an `items` map (unlike Radix, which rendered the selected
   item's own content). To keep the declarative `<SelectItem value>label` API
   while using Base UI's native label resolution, derive that `items` map from
   the SelectItem elements and hand it to Root. */
function collectSelectItems(
	children: React.ReactNode,
	items: Array<{
		value: JsonValue;
		label: React.ReactNode;
	}>,
): void {
	Children.forEach(children, (child) => {
		if (!isValidElement(child)) return;
		if (child.type === SelectItem) {
			const props = child.props as {
				value?: JsonValue;
				children?: React.ReactNode;
			};
			if (props.value !== undefined) {
				items.push({ value: props.value, label: props.children });
			}
			return;
		}
		const props = child.props as { children?: React.ReactNode };
		if (props.children != null) collectSelectItems(props.children, items);
	});
}

/* What the Select's own items say about its value. A null SelectItem
   ("All apps", "Use CLI default") makes null a real choice, so the trigger
   shows it in full ink; without one, null is the empty placeholder and
   keeps the placeholder ink. `listed` holds the serialized item values, so
   SelectValue can mute a value no item lists (a retired model id); it is
   null when the caller supplies its own `items` or none were collected. */
const SelectItemsContext = createContext<{
	hasNullChoice: boolean;
	listed: Set<string> | null;
}>({ hasNullChoice: false, listed: null });

function Select<Value, Multiple extends boolean | undefined = false>(
	props: SelectPrimitive.Root.Props<Value, Multiple>,
) {
	const collected: Array<{
		value: JsonValue;
		label: React.ReactNode;
	}> = [];
	collectSelectItems(props.children, collected);
	const items = collected as SelectPrimitive.Root.Props<Value, Multiple>["items"];
	const info = {
		hasNullChoice: collected.some((item) => item.value === null),
		/* Only when the items were found here: items rendered by a wrapper
		   component can't be collected, and then nothing is known unlisted. */
		listed:
			props.items === undefined && collected.length > 0
				? new Set(collected.map((item) => JSON.stringify(item.value)))
				: null,
	};
	// A caller-supplied `items` (via ...props) wins over the derived one.
	return (
		<SelectItemsContext.Provider value={info}>
			<SelectPrimitive.Root items={items} {...props} />
		</SelectItemsContext.Provider>
	);
}

function SelectGroup({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.Group>) {
	return (
		<SelectPrimitive.Group data-slot="select-group" className={cn("flex flex-col", className)} {...props} />
	);
}

function SelectValue({ className, children, ...props }: React.ComponentProps<typeof SelectPrimitive.Value>) {
	const { listed } = use(SelectItemsContext);
	return (
		<SelectPrimitive.Value
			data-slot="select-value"
			className={(state) =>
				cn(
					/* A value no item lists shows raw, muted: honest about what is
					   set, but read as outside the list. */
					listed &&
						children == null &&
						state.value != null &&
						!Array.isArray(state.value) &&
						!listed.has(JSON.stringify(state.value)) &&
						"text-muted-foreground",
					typeof className === "function" ? className(state) : className,
				)
			}
			{...props}
		>
			{children}
		</SelectPrimitive.Value>
	);
}

/* The Neo select trigger: a key like the secondary and ghost buttons, the
   same fill, border, shadow, hover and focus ring, at fixed heights (sm
   32px with a 10px corner, default 36px with a 12px corner, lg 40px with a
   14px corner). 13px medium text, the value on the left and a chevron on
   the right; it keeps the hover fill while its popup is open. `secondary`
   is the raised key (white, or gray-d5 in dark, a top highlight and a
   hairline drop); `ghost` has no face until hovered. Placeholder ink,
   disabled 50%, the destructive edge when invalid, and a flat read-only
   look (no face, a hairline, no caret) under aria-readonly. The value is
   one truncating line, a leading icon set inline before its text. Shared
   by SelectTrigger and FieldTrigger. */
const FIELD_TRIGGER_CLASS = cn(
	"inline-flex w-fit min-w-0 shrink-0 cursor-pointer items-center justify-between gap-2 text-small font-medium whitespace-nowrap text-foreground outline-none transition-[background-color] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed data-disabled:cursor-not-allowed disabled:opacity-50 data-disabled:opacity-50 aria-invalid:border-destructive data-invalid:border-destructive data-[placeholder]:text-placeholder",
	"data-[size=sm]:h-8 data-[size=sm]:rounded-control-sm data-[size=sm]:pr-2 data-[size=sm]:pl-2.5 data-[size=default]:h-9 data-[size=default]:rounded-lg data-[size=default]:pr-2.5 data-[size=default]:pl-3 data-[size=lg]:h-10 data-[size=lg]:rounded-control-lg data-[size=lg]:pr-3 data-[size=lg]:pl-3.5",
	"*:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:truncate *:data-[slot=select-value]:[&>svg]:mr-2 *:data-[slot=select-value]:[&>svg]:inline-block *:data-[slot=select-value]:[&>svg]:align-[-0.1875em] [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
	"aria-readonly:cursor-default aria-readonly:border-transparent aria-readonly:bg-transparent aria-readonly:shadow-none aria-readonly:inset-ring aria-readonly:inset-ring-border",
);

/* Written out in full: Tailwind only generates classes it can read. */
const FIELD_TRIGGER_VARIANT_CLASS = {
	/* The raised neutral key, as Button's secondary. */
	secondary:
		"border border-transparent surface-button hover:not-disabled:not-aria-readonly:bg-(--secondary-key-hover) data-popup-open:bg-(--secondary-key-hover)",
	ghost:
		"border border-transparent bg-transparent hover:not-disabled:not-aria-readonly:bg-state-hover data-popup-open:bg-state-hover",
} as const;

type FieldTriggerVariant = keyof typeof FIELD_TRIGGER_VARIANT_CLASS;

/* The trigger's chevron, in gray-10. */
const FIELD_TRIGGER_CARET_CLASS = "size-3 text-faint-foreground in-aria-readonly:hidden";

function SelectTrigger({
	className,
	size = "default",
	variant = "secondary",
	children,
	...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> & {
	size?: "sm" | "default" | "lg";
	variant?: FieldTriggerVariant;
}) {
	const { hasNullChoice } = use(SelectItemsContext);
	return (
		<SelectPrimitive.Trigger
			data-slot="select-trigger"
			data-size={size}
			data-variant={variant}
			className={cn(
				FIELD_TRIGGER_CLASS,
				FIELD_TRIGGER_VARIANT_CLASS[variant],
				hasNullChoice && "data-[placeholder]:text-foreground",
				className,
			)}
			{...props}
		>
			{children}
			<SelectPrimitive.Icon render={<CaretDownIcon className={FIELD_TRIGGER_CARET_CLASS} />} />
		</SelectPrimitive.Trigger>
	);
}

/* SelectTrigger's well and caret on a plain button, for a field-shaped
   trigger that opens something other than a Select: a popover with a
   switch and two time pickers (quiet hours), a date range. Compose it into
   the real trigger with `render`:
     <PopoverTrigger render={<FieldTrigger aria-label="…" />}>Off</PopoverTrigger> */
function FieldTrigger({
	className,
	size = "default",
	variant = "secondary",
	render,
	children,
	...props
}: useRender.ComponentProps<"button"> & {
	size?: "sm" | "default" | "lg";
	variant?: FieldTriggerVariant;
}) {
	return useRender({
		defaultTagName: "button",
		render,
		props: mergeProps<"button">(
			{
				type: "button",
				"data-slot": "field-trigger",
				"data-size": size,
				"data-variant": variant,
				className: cn(FIELD_TRIGGER_CLASS, FIELD_TRIGGER_VARIANT_CLASS[variant], className),
				children: (
					<>
						{children}
						<CaretDownIcon aria-hidden className={FIELD_TRIGGER_CARET_CLASS} />
					</>
				),
			} as React.ComponentProps<"button">,
			props,
		),
	});
}

/* Unstyled trigger for callers that supply their own trigger element via
   `render` (e.g. the composer's ModelChip) — SelectTrigger's recessed-well
   styling + appended caret would fight a custom chip. */
function SelectTriggerBase(props: React.ComponentProps<typeof SelectPrimitive.Trigger>) {
	return <SelectPrimitive.Trigger data-slot="select-trigger" {...props} />;
}

function SelectContent({
	className,
	children,
	align = "start",
	side = "bottom",
	sideOffset = 4,
	alignOffset,
	alignItemWithTrigger = false,
	variant = "default",
	sheetOnMobile = false,
	sheetTitle,
	...props
}: React.ComponentProps<typeof SelectPrimitive.Popup> &
	Pick<
		React.ComponentProps<typeof SelectPrimitive.Positioner>,
		"align" | "side" | "sideOffset" | "alignOffset" | "alignItemWithTrigger"
	> & {
		variant?: SelectVariant;
		/* Below md, dock the popup to the bottom edge as a sheet over a scrim
		   (Paper "Mobile · App — Model picker sheet"). The `!` overrides beat
		   Floating UI's inline coordinates only on phones. The sheet opens with
		   the shared phone sheet anatomy: a grabber, then `sheetTitle` in the
		   52px title row. */
		sheetOnMobile?: boolean;
		sheetTitle?: React.ReactNode;
	}) {
	return (
		<SelectVariantContext.Provider value={variant}>
			<SelectPrimitive.Portal>
				{sheetOnMobile ? (
					<SelectPrimitive.Backdrop
						data-reduced-fade=""
						className={cn(
							"fixed inset-0 z-[60] bg-black/40 md:hidden dark:bg-black/65",
							MOBILE_SHEET_BACKDROP_MOTION_CLASS,
						)}
					/>
				) : null}
				<SelectPrimitive.Positioner
					/* Base UI portals this positioner to document.body and Floating UI
					   positions it with a transform, creating the stacking context that
					   participates beside dialog portals. The layer therefore belongs on
					   this outer element, not only on its Popup child. */
					className={cn(
						"z-[60]",
						sheetOnMobile &&
							"max-md:!fixed max-md:!inset-x-0 max-md:!top-auto max-md:!bottom-0 max-md:!transform-none",
					)}
					align={align}
					side={side}
					sideOffset={sideOffset}
					alignOffset={alignOffset}
					alignItemWithTrigger={alignItemWithTrigger}
				>
					<SelectPrimitive.Popup
						data-slot="select-content"
						data-reduced-fade={sheetOnMobile ? "" : undefined}
						className={cn(
							/* The one menu (ui/menu.ts), at least as wide as its
							   trigger. Its list scrolls once it passes 320px or the room
							   left in the viewport. */
							MENU_SURFACE,
							MENU_MOTION,
							"relative isolate z-[60] flex max-h-[min(var(--available-height),320px)] max-w-(--available-width) min-w-(--anchor-width) flex-col overflow-hidden",
							/* The phone sheet keeps its own reduced-motion fade. */
							sheetOnMobile ? "md:motion-reduce:transition-none" : "motion-reduce:transition-none",
							className,
							sheetOnMobile &&
								cn(
									/* Sheet rows meet the 44px touch target. */
									"max-md:!max-h-[75dvh] max-md:!w-full max-md:[&_[data-slot=select-item]]:min-h-11",
									MOBILE_SHEET_EDGE_CLASS,
									MOBILE_SHEET_SLIDE_CLASS,
								),
						)}
						{...props}
					>
						{sheetOnMobile ? <PhoneSheetHeader title={sheetTitle} /> : null}
						<SelectPrimitive.List
							className={cn(MENU_LIST, "min-h-0 scroll-py-1 overflow-y-auto overscroll-contain")}
						>
							{children}
						</SelectPrimitive.List>
					</SelectPrimitive.Popup>
				</SelectPrimitive.Positioner>
			</SelectPrimitive.Portal>
		</SelectVariantContext.Provider>
	);
}

function SelectLabel({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.GroupLabel>) {
	return (
		<SelectPrimitive.GroupLabel data-slot="select-label" className={cn(MENU_LABEL, className)} {...props} />
	);
}

function SelectItem({ className, children, ...props }: React.ComponentProps<typeof SelectPrimitive.Item>) {
	/* `plain` rows carry no selection indicator, so they drop the trailing
	   check slot and sit flush. */
	const plain = use(SelectVariantContext) === "plain";
	return (
		<SelectPrimitive.Item
			data-slot="select-item"
			className={cn("group", MENU_ROW, MENU_ROW_BASE_UI, className)}
			{...props}
		>
			<SelectPrimitive.ItemText
				data-slot="select-item-text"
				className="flex min-w-0 flex-1 items-center gap-2"
			>
				{children}
			</SelectPrimitive.ItemText>
			{!plain && <SelectionCheck />}
		</SelectPrimitive.Item>
	);
}

function SelectSeparator({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.Separator>) {
	return (
		<SelectPrimitive.Separator
			data-slot="select-separator"
			className={cn(MENU_SEPARATOR, className)}
			{...props}
		/>
	);
}

function SelectScrollUpButton({
	className,
	...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpArrow>) {
	return (
		<SelectPrimitive.ScrollUpArrow
			data-slot="select-scroll-up-button"
			className={cn("top-0 flex w-full cursor-default items-center justify-center py-1", className)}
			{...props}
		>
			<CaretUpIcon className="size-4" />
		</SelectPrimitive.ScrollUpArrow>
	);
}

function SelectScrollDownButton({
	className,
	...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownArrow>) {
	return (
		<SelectPrimitive.ScrollDownArrow
			data-slot="select-scroll-down-button"
			className={cn("bottom-0 flex w-full cursor-default items-center justify-center py-1", className)}
			{...props}
		>
			<CaretDownIcon className="size-4" />
		</SelectPrimitive.ScrollDownArrow>
	);
}

export {
	FieldTrigger,
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectScrollDownButton,
	SelectScrollUpButton,
	SelectSeparator,
	SelectTrigger,
	SelectTriggerBase,
	SelectValue,
};
