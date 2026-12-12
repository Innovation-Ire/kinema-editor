import { Command as CommandPrimitive, useCommandState } from "cmdk";
import * as React from "react";
import { MagnifyingGlassIcon } from "#/components/icons/icons.tsx";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog.tsx";
import {
	MENU_ROW,
	MENU_ROW_CMDK,
	MENU_SEARCH_ICON,
	MENU_SEARCH_INPUT,
	MENU_SEARCH_ROW,
	MENU_SEPARATOR,
} from "#/components/ui/menu.ts";
import { cn } from "#/lib/utils.ts";

/* cmdk calls scrollIntoView({block:"nearest"}) on the selected item (and
   its group heading) on mount and on every selection change, with no
   opt-out. block:"nearest" scrolls EVERY scrollable ancestor — including
   the document — so a palette rendered inline below the fold (the /demos
   spec pages) yanks the whole page down on load. Auto-scroll only matters
   while the user is driving the palette, so allow it only when focus is
   inside the command root. */
function guardScrollIntoView(el: Element) {
	const native = el.scrollIntoView.bind(el);
	/* defineProperty (not assignment): happy-dom exposes scrollIntoView as a
	   read-only accessor, where a plain assignment throws and would take the
	   whole component down in tests. If the property can't be replaced, keep
	   the native behavior — the guard is a UX nicety, not a correctness fix. */
	try {
		Object.defineProperty(el, "scrollIntoView", {
			configurable: true,
			writable: true,
			value: (arg?: boolean | ScrollIntoViewOptions) => {
				/* A list pinned to the top for a new query (CommandList) ignores
				   cmdk's scroll to the row that was selected before it. */
				if (el.closest("[data-pin-top]")) return;
				if (el.closest("[cmdk-root]")?.contains(document.activeElement)) {
					native(arg);
				}
			},
		});
	} catch {
		/* Non-configurable in this environment — leave the native method. */
	}
}

type CommandFilter = NonNullable<React.ComponentProps<typeof CommandPrimitive>["filter"]>;

/* A filter handed down by CommandDialog. With it, cmdk's own filtering and
   sorting are off and each CommandItem renders itself or nothing for the
   current query. cmdk filters by re-appending every matching row to the
   list on each keystroke, even when the results are unchanged, which
   restarts the rows' animations (a running thread's spinner) and drops
   hover; rows that render themselves are left untouched. Rows keep their
   order within a group. */
const CommandFilterContext = React.createContext<CommandFilter | null>(null);
/* True inside a PickerCommand: its rows, headings and dividers take the
   Neo select menu's (32px rows with 8px corners and 13px text, a solid
   gray-3 hover, 12px gray-10 headings, gray-3 dividers). */
const PickerMenuContext = React.createContext(false);

function Command({ className, ...props }: React.ComponentProps<typeof CommandPrimitive>) {
	return (
		<CommandPrimitive
			data-slot="command"
			className={cn(
				/* The float panel chrome comes from the host (PopoverContent /
	           dialog); the root only matches the panel fill. Rows sit 4px
	           (the group's p-1) inside a 12px float panel, so they take the
	           concentric 8px (docs/design/tokens.md, "Nested radii");
	           CommandDialog resets it for its own inset and corner. */
				"flex h-full w-full flex-col overflow-hidden rounded-lg bg-popover text-popover-foreground [--corner-child-radius:calc(var(--radius-lg)-var(--spacing))]",
				className,
			)}
			{...props}
		/>
	);
}

/* A Command inside a picker popover (project, branch), behaving like the
   Select dropdowns: the highlight starts on the current selection
   (`selectedValue`, an item's `value`), follows the pointer, and clears
   when the pointer leaves the rows, so a stray row never reads as
   highlighted. Typing still highlights the first match. */
function PickerCommand({
	selectedValue,
	onMouseOut,
	...props
}: React.ComponentProps<typeof CommandPrimitive> & {
	selectedValue?: string | null;
}) {
	/* Null until the highlight moves (pointer or keys): until then it is
	   the selection, which may arrive after the rows load. */
	const [moved, setValue] = React.useState<string | null>(null);
	return (
		<PickerMenuContext value={true}>
			<Command
				value={moved ?? selectedValue ?? ""}
				onValueChange={setValue}
				onMouseOut={(event) => {
					onMouseOut?.(event);
					/* Only a pointer leaving a row clears it: not a keyboard
				   highlight under a pointer that moves over the search field. */
					const from = event.target;
					const to = event.relatedTarget;
					if (!(from instanceof Element && from.closest("[cmdk-item]"))) return;
					if (!(to instanceof Element && to.closest("[cmdk-item]"))) setValue("");
				}}
				{...props}
				className={cn("bg-transparent", props.className)}
			/>
		</PickerMenuContext>
	);
}

function CommandDialog({
	title = "Command Palette",
	description = "Search for a command to run…",
	children,
	className,
	showCloseButton = true,
	filter,
	...props
}: React.ComponentProps<typeof Dialog> & {
	title?: string;
	description?: string;
	className?: string;
	showCloseButton?: boolean;
	/* Row matcher (value, search, keywords) → score; above 0 shows the row.
	   Without it, cmdk filters with its fuzzy subsequence score. */
	filter?: CommandFilter;
	/* Base UI's Dialog.Root widens children to include a payload render
	   function; the command palette only ever renders plain nodes. */
	children?: React.ReactNode;
}) {
	return (
		<Dialog {...props}>
			{/* Pinned by its top edge, so the search field never moves while
			    results grow, shrink or filter; the list animates its height
			    below it. The open and close scale plays around the card's
			    centre (the default origin), which the top anchor doesn't
			    change. */}
			<DialogContent
				className={cn("top-[13dvh] translate-y-0 overflow-hidden p-0 sm:max-w-xl", className)}
				showCloseButton={showCloseButton}
			>
				{/* Inside the popup, so the title names the dialog and leaves the page with it. */}
				<DialogHeader className="sr-only">
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{description}</DialogDescription>
				</DialogHeader>
				{/* Rows sit 8px inside the 18px dialog on the sides (the groups'
				    px-2) and above its bottom edge (the groups' 4px plus 4px on
				    the sizer, inside cmdk's measured height), so the corners are
				    a concentric 10px. The 56px search row carries no glyph on
				    desktop (the palette is self-evidently search); its text
				    starts 16px in, on the rows' icon line, with no rule under it:
				    the results follow the field directly. Phones keep the glyph:
				    there the field reads as a native search field. */}
				<Command
					label={title}
					shouldFilter={!filter}
					className="[--corner-child-radius:calc(var(--radius-xl)-var(--spacing)*2)] [&_[cmdk-list-sizer]]:pb-1 [&_[data-slot=command-list]:not(:has([cmdk-item]))>[cmdk-list-sizer]]:pb-0 [&_[data-slot=command-list]:not(:has([cmdk-item]))]:py-0 [&_[data-slot=command-input-wrapper]]:[box-shadow:none] **:data-[slot=command-input-wrapper]:h-14 md:**:data-[slot=command-input-wrapper]:px-4 md:[&_[data-slot=command-input-wrapper]>svg]:hidden [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group]]:px-2 [&_[cmdk-group]:has([cmdk-item])_~[cmdk-group]]:pt-0 [&_[cmdk-input-wrapper]_svg]:h-5 [&_[cmdk-input-wrapper]_svg]:w-5 [&_[cmdk-input]]:h-14 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-3 [&_[cmdk-item]_svg]:h-5 [&_[cmdk-item]_svg]:w-5"
				>
					<CommandFilterContext.Provider value={filter ?? null}>
						<CommandCaretContext.Provider value={true}>{children}</CommandCaretContext.Provider>
					</CommandFilterContext.Provider>
				</Command>
			</DialogContent>
		</Dialog>
	);
}

/* Set by CommandDialog: its search field's caret takes the brand colour. */
const CommandCaretContext = React.createContext(false);

function CommandInput({
	className,
	leading,
	...props
}: React.ComponentProps<typeof CommandPrimitive.Input> & {
	/* Takes the search icon's place at the start of the row (a back key). */
	leading?: React.ReactNode;
}) {
	const brandCaret = React.useContext(CommandCaretContext);
	const pickerMenu = React.useContext(PickerMenuContext);
	return (
		<div
			data-slot="command-input-wrapper"
			className={cn(
				pickerMenu ? MENU_SEARCH_ROW : "flex h-9 items-center gap-2 hairline-b inset-ring-border/50 px-3",
			)}
		>
			{leading ?? (
				<MagnifyingGlassIcon className={pickerMenu ? MENU_SEARCH_ICON : "size-4 shrink-0 opacity-50"} />
			)}
			<CommandPrimitive.Input
				data-slot="command-input"
				className={cn(
					"flex h-full w-full rounded-md bg-transparent py-0 text-regular outline-hidden placeholder:text-placeholder disabled:cursor-not-allowed disabled:opacity-50",
					brandCaret && "caret-brand forced-colors:[caret-color:auto]",
					pickerMenu && MENU_SEARCH_INPUT,
					className,
				)}
				{...props}
			/>
		</div>
	);
}

function CommandList({ className, ref, ...props }: React.ComponentProps<typeof CommandPrimitive.List>) {
	/* A new query starts the results from the top. cmdk keeps the old scroll
	   offset, and after a delete it scrolls the previously selected row into
	   view at its new, lower position before moving the selection to the
	   first row ("notif", then ⌘⌫, stranded the list mid-Settings). So a
	   change of query resets the scroll before paint and pins the list for
	   the two frames cmdk settles in, ignoring its scrolls; scrolling or
	   arrowing between keystrokes is left alone. */
	const search = useCommandState((state) => state.search);
	/* One row showing (cmdk counts the rows it renders): its group heading
	   only labels itself, so the list hides headings (styles/components.css). */
	const single = useCommandState((state) => state.filtered.count === 1);
	const listRef = React.useRef<HTMLDivElement | null>(null);
	const lastSearch = React.useRef(search);
	React.useLayoutEffect(() => {
		if (lastSearch.current === search) return;
		lastSearch.current = search;
		const list = listRef.current;
		if (!list) return;
		list.scrollTop = 0;
		list.dataset.pinTop = "";
		requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				delete list.dataset.pinTop;
				list.scrollTop = 0;
			}),
		);
	});
	const attachList = React.useCallback(
		(el: HTMLDivElement | null) => {
			listRef.current = el;
			if (typeof ref === "function") ref(el);
			else if (ref) ref.current = el;
		},
		[ref],
	);
	return (
		<CommandPrimitive.List
			ref={attachList}
			data-slot="command-list"
			data-single={single || undefined}
			className={cn(
				/* cmdk measures its content into --cmdk-list-height; easing the
				   height to it makes filtering grow and shrink the panel instead
				   of snapping (until the first measure, the height is auto).
				   The height eases to the content clamped to the list's cap
				   (--command-list-max, which callers set instead of max-h):
				   easing toward the unclamped 2000px a cleared query measures
				   would cross the visible 300px in the first frame and read as
				   a snap.
				   The measure excludes the list's own padding, so the height
				   sizes the content box (box-content) and padding adds to it;
				   the sizer is a flow root so a group's margin can't collapse
				   out of the measure. No scroll anchoring: rows reappearing
				   above the one in view would hold the scroll on it, past the
				   reset to the top. */
				"box-content [--command-list-max:300px] h-[min(var(--cmdk-list-height),var(--command-list-max))] max-h-(--command-list-max) [overflow-anchor:none] [&>[cmdk-list-sizer]]:flow-root scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain touch-pan-y",
				className,
			)}
			{...props}
		/>
	);
}

function CommandEmpty({ ...props }: React.ComponentProps<typeof CommandPrimitive.Empty>) {
	return (
		<CommandPrimitive.Empty data-slot="command-empty" className="py-6 text-center text-regular" {...props} />
	);
}

function CommandGroup({ className, ref, ...props }: React.ComponentProps<typeof CommandPrimitive.Group>) {
	/* The heading div is rendered internally by cmdk; guard it here since
	   there is no wrapper of our own around it. */
	const pickerMenu = React.useContext(PickerMenuContext);
	const guardHeading = (el: HTMLDivElement | null) => {
		const heading = el?.querySelector("[cmdk-group-heading]");
		if (heading) guardScrollIntoView(heading);
		if (typeof ref === "function") ref(el);
		else if (ref) ref.current = el;
	};
	return (
		<CommandPrimitive.Group
			ref={guardHeading}
			data-slot="command-group"
			className={cn(
				/* Group headings take the micro role in faint ink, so they never
				   compete with the regular-role items they head. cmdk wraps the
				   items in [cmdk-group-items]; a 2px gap there gives command rows
				   the same 30px pitch as menu rows. A group with no rows left
				   hides: cmdk hides it when it filters, and rows that filter
				   themselves (CommandDialog's filter) need the same. */
				"flex flex-col overflow-hidden p-1 text-foreground not-has-[[cmdk-item]]:hidden [&_[cmdk-group-items]]:flex [&_[cmdk-group-items]]:flex-col [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-1.5 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-mini [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-faint-foreground",
				/* The one menu's label (MENU_LABEL) on cmdk's heading. */
				pickerMenu &&
					"[&_[cmdk-group-heading]]:flex [&_[cmdk-group-heading]]:h-7 [&_[cmdk-group-heading]]:items-center [&_[cmdk-group-heading]]:py-0 [&_[cmdk-group-items]]:gap-0",
				className,
			)}
			{...props}
		/>
	);
}

function CommandSeparator({ className, ...props }: React.ComponentProps<typeof CommandPrimitive.Separator>) {
	const pickerMenu = React.useContext(PickerMenuContext);
	return (
		<CommandPrimitive.Separator
			data-slot="command-separator"
			className={cn(pickerMenu ? MENU_SEPARATOR : "mx-1 my-0.5 h-(--hairline-width) bg-border/50", className)}
			{...props}
		/>
	);
}

function CommandItem({ className, ref, ...props }: React.ComponentProps<typeof CommandPrimitive.Item>) {
	const guardRef = (el: HTMLDivElement | null) => {
		if (el) guardScrollIntoView(el);
		if (typeof ref === "function") ref(el);
		else if (ref) ref.current = el;
	};
	const filter = React.useContext(CommandFilterContext);
	const pickerMenu = React.useContext(PickerMenuContext);
	const search = useCommandState((state) => state.search);
	if (
		filter &&
		search.trim() &&
		!props.forceMount &&
		props.value !== undefined &&
		filter(props.value, search, props.keywords) <= 0
	)
		return null;
	return (
		<CommandPrimitive.Item
			ref={guardRef}
			data-slot="command-item"
			className={cn(
				pickerMenu
					? /* A picker's row is the one menu's row (ui/menu.ts). */
						cn(MENU_ROW, MENU_ROW_CMDK)
					: /* The command palette's row, on the 28px rung (44px on a
						   coarse pointer), its corners concentric with the host
						   (--corner-child-radius, set on Command). */
						cn(
							"relative flex min-h-7 cursor-default items-center gap-2 rounded-concentric px-2 py-1 text-regular pointer-coarse:min-h-11 outline-hidden select-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
							MENU_ROW_CMDK,
						),
				className,
			)}
			{...props}
		/>
	);
}

function CommandShortcut({ className, ...props }: React.ComponentProps<"span">) {
	return (
		<span
			data-slot="command-shortcut"
			className={cn(
				"ml-auto shrink-0 font-mono text-micro tracking-caps text-faint-foreground uppercase",
				className,
			)}
			{...props}
		/>
	);
}

export {
	Command,
	PickerCommand,
	CommandDialog,
	CommandInput,
	CommandList,
	CommandEmpty,
	CommandGroup,
	CommandItem,
	CommandShortcut,
	CommandSeparator,
};
