import { ContextMenu as ContextMenuPrimitive } from "@base-ui/react/context-menu";
import type * as React from "react";
import { use } from "react";
import { CaretRightIcon, CheckIcon } from "#/components/icons/icons.tsx";
import {
	MENU_LABEL,
	MENU_LIST,
	MENU_MOTION_AT_POINTER,
	MENU_ROW,
	MENU_ROW_BASE_UI,
	MENU_ROW_SUBMENU_OPEN,
	MENU_SEPARATOR,
	MENU_SURFACE,
	SubmenuSwapContext,
	useSubmenuSwap,
} from "#/components/ui/menu.ts";
import { SelectionCheck } from "#/components/ui/selection-check.tsx";
import { cn } from "#/lib/utils.ts";

/* Right-click / long-press menu on the one menu (ui/menu.ts), so a context
   menu and a dropdown opened over the same row look identical. Only its
   motion differs: it appears at the pointer at once (the macOS
   convention) and fades out on the popup exit clock. */

function ContextMenu(props: React.ComponentProps<typeof ContextMenuPrimitive.Root>) {
	return <ContextMenuPrimitive.Root data-slot="context-menu" {...props} />;
}

function ContextMenuTrigger({
	className,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Trigger>) {
	return (
		<ContextMenuPrimitive.Trigger
			data-slot="context-menu-trigger"
			className={cn("select-none", className)}
			{...props}
		/>
	);
}

const panelClasses = cn(
	MENU_SURFACE,
	MENU_LIST,
	MENU_MOTION_AT_POINTER,
	"z-50 max-h-(--available-height) min-w-[131px] origin-(--transform-origin) overflow-y-auto overscroll-contain",
);

function ContextMenuContent({
	className,
	align = "start",
	alignOffset = 4,
	side = "right",
	sideOffset = 0,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Popup> &
	Pick<
		React.ComponentProps<typeof ContextMenuPrimitive.Positioner>,
		"align" | "alignOffset" | "side" | "sideOffset"
	>) {
	return (
		<ContextMenuPrimitive.Portal>
			<ContextMenuPrimitive.Positioner
				className="isolate z-50 outline-none"
				align={align}
				alignOffset={alignOffset}
				side={side}
				sideOffset={sideOffset}
			>
				<ContextMenuPrimitive.Popup
					data-reduced-fade=""
					data-slot="context-menu-content"
					className={cn(panelClasses, className)}
					{...props}
				/>
			</ContextMenuPrimitive.Positioner>
		</ContextMenuPrimitive.Portal>
	);
}

const menuRowClasses = cn(MENU_ROW, MENU_ROW_BASE_UI);

function ContextMenuItem({
	className,
	variant = "default",
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
	variant?: "default" | "destructive";
}) {
	return (
		<ContextMenuPrimitive.Item
			data-slot="context-menu-item"
			data-variant={variant}
			className={cn(menuRowClasses, variant === "destructive" && "text-destructive-ink", className)}
			{...props}
		/>
	);
}

function ContextMenuCheckboxItem({
	className,
	children,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.CheckboxItem>) {
	return (
		<ContextMenuPrimitive.CheckboxItem
			data-slot="context-menu-checkbox-item"
			className={cn(menuRowClasses, "group/mcheck", className)}
			{...props}
		>
			<span className="checkbox-face grid size-3 shrink-0 place-items-center overflow-clip rounded-xs transition-[background-color,border-color,box-shadow] duration-(--duration-fast)">
				<ContextMenuPrimitive.CheckboxItemIndicator keepMounted>
					<CheckIcon
						size={8}
						weight="bold"
						/* `size-2` pins the glyph at 8px: the row's svg fallback would
						   otherwise stretch it to 16px inside the 12px face and clip it. */
						className="size-2 scale-[0.25] text-current opacity-0 transition-[opacity,scale] duration-(--duration-fast) ease-swap group-data-checked/mcheck:scale-100 group-data-checked/mcheck:opacity-100"
					/>
				</ContextMenuPrimitive.CheckboxItemIndicator>
			</span>
			{children}
		</ContextMenuPrimitive.CheckboxItem>
	);
}

function ContextMenuRadioGroup(props: React.ComponentProps<typeof ContextMenuPrimitive.RadioGroup>) {
	return <ContextMenuPrimitive.RadioGroup data-slot="context-menu-radio-group" {...props} />;
}

/* Single choice: picking closes the menu, as DropdownMenuRadioItem does
   (Base UI's default keeps it open); closeOnClick={false} opts out. */
function ContextMenuRadioItem({
	className,
	children,
	closeOnClick = true,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.RadioItem>) {
	return (
		<ContextMenuPrimitive.RadioItem
			data-slot="context-menu-radio-item"
			className={cn(menuRowClasses, className)}
			closeOnClick={closeOnClick}
			{...props}
		>
			{children}
			<SelectionCheck className="ml-auto" />
		</ContextMenuPrimitive.RadioItem>
	);
}

function ContextMenuLabel({
	className,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.GroupLabel>) {
	return (
		<ContextMenuPrimitive.GroupLabel
			data-slot="context-menu-label"
			className={cn(MENU_LABEL, className)}
			{...props}
		/>
	);
}

function ContextMenuGroup(props: React.ComponentProps<typeof ContextMenuPrimitive.Group>) {
	return <ContextMenuPrimitive.Group data-slot="context-menu-group" {...props} />;
}

function ContextMenuSeparator({
	className,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) {
	return (
		<ContextMenuPrimitive.Separator
			data-slot="context-menu-separator"
			className={cn(MENU_SEPARATOR, className)}
			{...props}
		/>
	);
}

function ContextMenuSub({
	onOpenChange,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubmenuRoot>) {
	const swap = useSubmenuSwap(onOpenChange);
	return (
		<SubmenuSwapContext value={swap.motion}>
			<ContextMenuPrimitive.SubmenuRoot
				data-slot="context-menu-sub"
				onOpenChange={swap.onOpenChange}
				{...props}
			/>
		</SubmenuSwapContext>
	);
}

function ContextMenuSubTrigger({
	className,
	children,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.SubmenuTrigger>) {
	return (
		<ContextMenuPrimitive.SubmenuTrigger
			data-slot="context-menu-sub-trigger"
			data-submenu-trigger=""
			className={cn(menuRowClasses, MENU_ROW_SUBMENU_OPEN, className)}
			{...props}
		>
			{children}
			<CaretRightIcon size={12} className="ml-auto size-3 text-muted-foreground" />
		</ContextMenuPrimitive.SubmenuTrigger>
	);
}

function ContextMenuSubContent({
	className,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Popup>) {
	/* Mid-swap with a neighbouring submenu the panel appears or goes in
	   place; left for a neighbour's row, it holds before fading. */
	const swap = use(SubmenuSwapContext);
	return (
		<ContextMenuPrimitive.Portal>
			{/* The trigger row sits 4px inside the parent (its padding; the
			    panel draws no border). Offsetting by that much lines the
			    submenu's first row up with the trigger row and leaves a 2px gap
			    between the panels instead of an overlap. */}
			<ContextMenuPrimitive.Positioner className="z-50" sideOffset={6} alignOffset={-4}>
				<ContextMenuPrimitive.Popup
					data-reduced-fade=""
					data-swap={swap ?? undefined}
					data-slot="context-menu-sub-content"
					className={cn(
						panelClasses,
						"data-[swap=instant]:transition-none data-[swap=hold]:delay-(--duration-submenu-hold)",
						className,
					)}
					{...props}
				/>
			</ContextMenuPrimitive.Positioner>
		</ContextMenuPrimitive.Portal>
	);
}

export {
	ContextMenu,
	ContextMenuTrigger,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuCheckboxItem,
	ContextMenuRadioGroup,
	ContextMenuRadioItem,
	ContextMenuLabel,
	ContextMenuGroup,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubTrigger,
	ContextMenuSubContent,
};
