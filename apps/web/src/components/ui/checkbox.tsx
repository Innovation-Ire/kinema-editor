import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox";
import type * as React from "react";
import { CheckMicroIcon } from "#/components/icons/check-micro-icon.tsx";

import { FIELD_CONTROL_OFFSET } from "#/components/ui/field.tsx";
import { cn } from "#/lib/utils.ts";

/* The face and the tick, shared by Checkbox and CheckboxMark, so a drawn
   mark can never drift from the control. The tick paints on the frame of
   the click, with no fade or scale, like a native control; it draws in
   currentColor, which the face sets (ink at rest, the primary key's
   foreground once the checked face fills; styles/components.css). */
const CHECKBOX_FACE = "checkbox-face grid size-4 shrink-0 place-items-center rounded-xs";
const CHECK_GLYPH = "scale-[0.25] text-current opacity-0 [grid-area:1/1]";

function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
	return (
		<CheckboxPrimitive.Root
			data-slot="checkbox"
			className={cn(
				/* The ::after pad grows the hit target to 24px without moving
				   the 16px face, for checkboxes used alone (row selection).
				   Hover, press and their transitions live in the checkbox-face
				   recipe (styles/components.css). */
				CHECKBOX_FACE,
				FIELD_CONTROL_OFFSET,
				"group/checkbox relative after:absolute after:-inset-1 after:content-[''] pointer-coarse:after:-inset-3.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring aria-invalid:inset-ring aria-invalid:inset-ring-destructive data-invalid:inset-ring data-invalid:inset-ring-destructive data-disabled:cursor-not-allowed data-disabled:opacity-50 data-readonly:cursor-default data-readonly:[--tw-inset-ring-color:var(--border)] data-readonly:bg-transparent data-readonly:shadow-none data-readonly:[&_*]:transition-none",
				className,
			)}
			{...props}
		>
			<CheckboxPrimitive.Indicator
				data-slot="checkbox-indicator"
				keepMounted
				className="grid place-items-center"
			>
				<CheckMicroIcon
					className={cn(
						CHECK_GLYPH,
						"group-data-checked/checkbox:scale-100 group-data-checked/checkbox:opacity-100",
					)}
				/>
				<span className="h-[2px] w-[8px] scale-[0.25] rounded-full bg-current opacity-0 [grid-area:1/1] group-data-indeterminate/checkbox:scale-100 group-data-indeterminate/checkbox:opacity-100" />
			</CheckboxPrimitive.Indicator>
		</CheckboxPrimitive.Root>
	);
}

/* CheckboxMark: the Checkbox face, drawn only, for an element that is
   itself the checkbox (a SelectableCard, a selectable row). A real
   Checkbox inside it would be a control inside a control: an extra tab
   stop and axe's nested-interactive. The outer element carries the state
   (aria-pressed / aria-checked); this shows it. */
function CheckboxMark({ checked, className }: { checked: boolean; className?: string }) {
	return (
		<span
			aria-hidden
			data-slot="checkbox-mark"
			data-checked={checked ? "" : undefined}
			className={cn(CHECKBOX_FACE, className)}
		>
			<CheckMicroIcon className={cn(CHECK_GLYPH, checked && "scale-100 opacity-100")} />
		</span>
	);
}

export { Checkbox, CheckboxMark };
