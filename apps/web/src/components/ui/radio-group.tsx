import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import type * as React from "react";

import { FIELD_CONTROL_OFFSET } from "#/components/ui/field.tsx";
import { cn } from "#/lib/utils.ts";

/* The face and the dot, shared by RadioGroupItem and RadioMark. The dot
   paints on the frame of the click, with no fade or scale. */
const RADIO_FACE = "checkbox-face grid size-4 shrink-0 place-items-center rounded-full";
const RADIO_DOT = "size-[6px] scale-[0.25] rounded-full bg-primary-key opacity-0";

/* Generic over the value type so `onValueChange` narrows to the union the
   call site already declares (Base UI's RadioGroup is itself generic; a
   `React.ComponentProps<typeof …>` wrapper would collapse it to `any` and
   force every consumer into a cast). */
function RadioGroup<Value>({ className, ...props }: RadioGroupPrimitive.Props<Value>) {
	return <RadioGroupPrimitive data-slot="radio-group" className={cn("grid gap-2.5", className)} {...props} />;
}

function RadioGroupItem({ className, ...props }: React.ComponentProps<typeof RadioPrimitive.Root>) {
	return (
		<RadioPrimitive.Root
			data-slot="radio-group-item"
			className={cn(
				/* Hover, press and their transitions live in the checkbox-face
				   recipe (styles/components.css), shared with Checkbox. */
				RADIO_FACE,
				FIELD_CONTROL_OFFSET,
				/* The hit area grows past the 16px face like Checkbox's: 24px
				   under a mouse, 44px under a finger. */
				"group/radio relative after:absolute after:-inset-1 after:content-[''] pointer-coarse:after:-inset-3.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring aria-invalid:inset-ring aria-invalid:inset-ring-destructive data-invalid:inset-ring data-invalid:inset-ring-destructive data-disabled:cursor-not-allowed data-disabled:opacity-50 data-readonly:cursor-default data-readonly:[--tw-inset-ring-color:var(--border)] data-readonly:bg-transparent data-readonly:shadow-none data-readonly:[&_*]:transition-none",
				className,
			)}
			{...props}
		>
			<RadioPrimitive.Indicator
				data-slot="radio-group-indicator"
				keepMounted
				className={cn(RADIO_DOT, "group-data-checked/radio:scale-100 group-data-checked/radio:opacity-100")}
			/>
		</RadioPrimitive.Root>
	);
}

/* RadioMark: the radio face, drawn only, for an element that is itself the
   radio (a SelectableCard in a radiogroup). See CheckboxMark. */
function RadioMark({ checked, className }: { checked: boolean; className?: string }) {
	return (
		<span
			aria-hidden
			data-slot="radio-mark"
			data-checked={checked ? "" : undefined}
			className={cn(RADIO_FACE, className)}
		>
			<span className={cn(RADIO_DOT, checked && "scale-100 opacity-100")} />
		</span>
	);
}

export { RadioGroup, RadioGroupItem, RadioMark };
