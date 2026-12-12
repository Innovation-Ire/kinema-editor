import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type * as React from "react";
import { use } from "react";
import { CaretRightIcon, CheckIcon } from "#/components/icons/icons.tsx";
import {
	MENU_LABEL,
	MENU_LIST,
	MENU_MOTION,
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

/* The action menu on the one menu (ui/menu.ts): its panel, rows, labels,
   separators and check, with raised-key checkbox faces for multi-select
   rows and a mono shortcut column. Rows sit flush, so the highlight never
   drops out between them. Its trigger takes no press wash and, while the
   menu is open, keeps the hover look it was clicked with (data-menu-trigger,
   styles/global.css). */

function DropdownMenu(props: React.ComponentProps<typeof MenuPrimitive.Root>) {
	return <MenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
}

function DropdownMenuTrigger({ className, ...props }: React.ComponentProps<typeof MenuPrimitive.Trigger>) {
	return (
		<MenuPrimitive.Trigger
			data-slot="dropdown-menu-trigger"
			data-menu-trigger=""
			data-press="none"
			className={className}
			{...props}
		/>
	);
}

function DropdownMenuContent({
	className,
	sideOffset = 6,
	align = "start",
	side,
	alignOffset,
	portalRoot,
	...props
}: React.ComponentProps<typeof MenuPrimitive.Popup> &
	Pick<
		React.ComponentProps<typeof MenuPrimitive.Positioner>,
		"align" | "side" | "sideOffset" | "alignOffset"
	> & {
		/* Render inside this element instead of document.body, so a menu
		   opened from a sheet stays in the sheet's layer. */
		portalRoot?: HTMLElement | null;
	}) {
	return (
		<MenuPrimitive.Portal container={portalRoot ?? undefined}>
			<MenuPrimitive.Positioner
				align={align}
				side={side}
				sideOffset={sideOffset}
				alignOffset={alignOffset}
				className="z-50"
			>
				<MenuPrimitive.Popup
					data-slot="dropdown-menu-content"
					className={cn(
						MENU_SURFACE,
						MENU_MOTION,
						MENU_LIST,
						"z-50 max-h-(--available-height) min-w-[131px] overflow-y-auto overscroll-contain motion-reduce:transition-none",
						className,
					)}
					{...props}
				/>
			</MenuPrimitive.Positioner>
		</MenuPrimitive.Portal>
	);
}

const menuRowClasses = cn(MENU_ROW, MENU_ROW_BASE_UI);

function DropdownMenuItem({
	className,
	variant = "default",
	...props
}: React.ComponentProps<typeof MenuPrimitive.Item> & {
	variant?: "default" | "destructive";
}) {
	return (
		<MenuPrimitive.Item
			data-slot="dropdown-menu-item"
			data-variant={variant}
			className={cn(menuRowClasses, variant === "destructive" && "text-destructive-ink", className)}
			{...props}
		/>
	);
}

/* `indicator="check"` marks a checked row with the trailing check radio
   items use, for multi-select lists that sit beside radio groups (a filter
   menu): one selection mark per menu instead of boxes beside checks. */
function DropdownMenuCheckboxItem({
	className,
	children,
	indicator = "box",
	...props
}: React.ComponentProps<typeof MenuPrimitive.CheckboxItem> & {
	indicator?: "box" | "check";
}) {
	if (indicator === "check")
		return (
			<MenuPrimitive.CheckboxItem
				data-slot="dropdown-menu-checkbox-item"
				className={cn(menuRowClasses, className)}
				{...props}
			>
				{children}
				<SelectionCheck className="ml-auto" />
			</MenuPrimitive.CheckboxItem>
		);
	return (
		<MenuPrimitive.CheckboxItem
			data-slot="dropdown-menu-checkbox-item"
			className={cn(menuRowClasses, "group/mcheck", className)}
			{...props}
		>
			<span className="checkbox-face grid size-3 shrink-0 place-items-center overflow-clip rounded-xs transition-[background-color,border-color,box-shadow] duration-(--duration-fast)">
				<MenuPrimitive.CheckboxItemIndicator keepMounted>
					<CheckIcon
						size={8}
						weight="bold"
						/* `size-2` pins the glyph at 8px: the row's svg fallback would
						   otherwise stretch it to 16px inside the 12px face and clip it. */
						className="size-2 scale-[0.25] text-current opacity-0 transition-[opacity,scale] duration-(--duration-fast) ease-swap group-data-checked/mcheck:scale-100 group-data-checked/mcheck:opacity-100"
					/>
				</MenuPrimitive.CheckboxItemIndicator>
			</span>
			{children}
		</MenuPrimitive.CheckboxItem>
	);
}

function DropdownMenuRadioGroup(props: React.ComponentProps<typeof MenuPrimitive.RadioGroup>) {
	return <MenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />;
}

/* A radio item is a single choice: picking one closes the menu and hands
   focus back to the trigger, so the page's shortcuts work again. Base UI
   keeps radio items open by default (closeOnClick: false), as the design system's
   wrapper still does; pass closeOnClick={false} for a menu that should stay
   open across picks. */
function DropdownMenuRadioItem({
	className,
	children,
	closeOnClick = true,
	...props
}: React.ComponentProps<typeof MenuPrimitive.RadioItem>) {
	return (
		<MenuPrimitive.RadioItem
			data-slot="dropdown-menu-radio-item"
			className={cn(menuRowClasses, className)}
			closeOnClick={closeOnClick}
			{...props}
		>
			{children}
			<SelectionCheck className="ml-auto" />
		</MenuPrimitive.RadioItem>
	);
}

function DropdownMenuLabel({ className, ...props }: React.ComponentProps<typeof MenuPrimitive.GroupLabel>) {
	return (
		<MenuPrimitive.GroupLabel
			data-slot="dropdown-menu-label"
			className={cn(MENU_LABEL, className)}
			{...props}
		/>
	);
}

function DropdownMenuGroup(props: React.ComponentProps<typeof MenuPrimitive.Group>) {
	return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

function DropdownMenuSeparator({
	className,
	...props
}: React.ComponentProps<typeof MenuPrimitive.Separator>) {
	return (
		<MenuPrimitive.Separator
			data-slot="dropdown-menu-separator"
			className={cn(MENU_SEPARATOR, className)}
			{...props}
		/>
	);
}

function DropdownMenuSub({ onOpenChange, ...props }: React.ComponentProps<typeof MenuPrimitive.SubmenuRoot>) {
	const swap = useSubmenuSwap(onOpenChange);
	return (
		<SubmenuSwapContext value={swap.motion}>
			<MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" onOpenChange={swap.onOpenChange} {...props} />
		</SubmenuSwapContext>
	);
}

function DropdownMenuSubTrigger({
	className,
	children,
	...props
}: React.ComponentProps<typeof MenuPrimitive.SubmenuTrigger>) {
	return (
		<MenuPrimitive.SubmenuTrigger
			data-slot="dropdown-menu-sub-trigger"
			data-submenu-trigger=""
			className={cn(menuRowClasses, MENU_ROW_SUBMENU_OPEN, className)}
			{...props}
		>
			{children}
			{/* `size-3` beats the row's svg fallback (size-4), which `size={12}`
				    alone loses to. */}
			<CaretRightIcon size={12} className="ml-auto size-3 text-muted-foreground" />
		</MenuPrimitive.SubmenuTrigger>
	);
}

function DropdownMenuSubContent({ className, ...props }: React.ComponentProps<typeof MenuPrimitive.Popup>) {
	/* Mid-swap with a neighbouring submenu the panel appears or goes in
	   place; left for a neighbour's row, it holds before fading. */
	const swap = use(SubmenuSwapContext);
	return (
		<MenuPrimitive.Portal>
			{/* The trigger row sits 4px inside the parent (its padding; the
			    panel draws no border). Offsetting by that much lines the
			    submenu's first row up with the trigger row and leaves a 2px gap
			    between the panels instead of an overlap. */}
			<MenuPrimitive.Positioner className="z-50" sideOffset={6} alignOffset={-4}>
				<MenuPrimitive.Popup
					data-swap={swap ?? undefined}
					data-slot="dropdown-menu-sub-content"
					className={cn(
						MENU_SURFACE,
						MENU_MOTION,
						MENU_LIST,
						"z-50 max-h-(--available-height) min-w-[131px] overflow-y-auto overscroll-contain motion-reduce:transition-none data-[swap=instant]:transition-none data-[swap=hold]:delay-(--duration-submenu-hold)",
						className,
					)}
					{...props}
				/>
			</MenuPrimitive.Positioner>
		</MenuPrimitive.Portal>
	);
}

export {
	DropdownMenu,
	DropdownMenuTrigger,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuCheckboxItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuLabel,
	DropdownMenuGroup,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubTrigger,
	DropdownMenuSubContent,
};
