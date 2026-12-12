import { useRef } from "react";
import { MagnifyingGlassIcon, XIcon } from "#/components/icons/icons.tsx";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "#/components/ui/input-group.tsx";
import { useShortcuts } from "#/lib/shortcuts.ts";
import { cn } from "#/lib/utils.ts";

/* The search page's field:
   a 32px InputGroup with the magnifier, the query and a × that clears it.
   While it is mounted `/` focuses it (taking the key from the shell's
   palette), Esc clears a query and then leaves the field, and ↓ hands
   focus to the results through `onArrowDown`. */
export function SearchField({
	value,
	onChange,
	onArrowDown,
	placeholder = "Search footage, comments and words",
	autoFocus = false,
	className,
}: {
	value: string;
	onChange: (next: string) => void;
	onArrowDown?: () => void;
	placeholder?: string;
	autoFocus?: boolean;
	className?: string;
}) {
	const ref = useRef<HTMLInputElement>(null);
	/* A page registration, so it wins the shell's own `/` (open ⌘K). */
	useShortcuts([
		{
			id: "search.focus",
			label: "Focus the search field",
			keys: "/",
			group: "Page",
			run: () => {
				ref.current?.focus();
				ref.current?.select();
			},
		},
	]);
	return (
		<InputGroup size="sm" className={cn("w-full", className)}>
			<InputGroupAddon>
				<MagnifyingGlassIcon aria-hidden />
			</InputGroupAddon>
			<InputGroupInput
				ref={ref}
				type="search"
				aria-label="Search"
				value={value}
				placeholder={placeholder}
				autoFocus={autoFocus}
				autoComplete="off"
				spellCheck={false}
				enterKeyHint="search"
				onChange={(event) => onChange(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						if (value) onChange("");
						else event.currentTarget.blur();
					}
					if (event.key === "ArrowDown" && onArrowDown) {
						event.preventDefault();
						onArrowDown();
					}
				}}
				className="[&::-webkit-search-cancel-button]:hidden"
			/>
			{value ? (
				<InputGroupButton
					data-touch-target
					aria-label="Clear search"
					onClick={() => {
						onChange("");
						ref.current?.focus();
					}}
				>
					<XIcon />
				</InputGroupButton>
			) : null}
		</InputGroup>
	);
}
