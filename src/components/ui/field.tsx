import { cva, type VariantProps } from "class-variance-authority";
import { Label } from "#/components/ui/label.tsx";
import { Separator } from "#/components/ui/separator.tsx";
import { INSTANT_TOGGLE_CLASS, markInstantToggle } from "#/lib/instant-toggle.ts";
import { cn } from "#/lib/utils.ts";

function FieldSet({ className, ...props }: React.ComponentProps<"fieldset">) {
	return (
		<fieldset
			data-slot="field-set"
			className={cn(
				"flex flex-col gap-6",
				"has-[>[data-slot=checkbox-group]]:gap-3 has-[>[data-slot=radio-group]]:gap-3",
				className,
			)}
			{...props}
		/>
	);
}

function FieldLegend({
	className,
	variant = "legend",
	...props
}: React.ComponentProps<"legend"> & { variant?: "legend" | "label" }) {
	return (
		<legend
			data-slot="field-legend"
			data-variant={variant}
			className={cn(
				"mb-3 font-medium",
				/* A fieldset's legend heads a section inside a page or form:
				   the section-heading role, not the dialog-title one. */
				"data-[variant=legend]:text-large",
				"data-[variant=label]:text-regular",
				className,
			)}
			{...props}
		/>
	);
}

function FieldGroup({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="field-group"
			className={cn(
				"group/field-group @container/field-group flex w-full flex-col gap-7 data-[slot=checkbox-group]:gap-3 [&>[data-slot=field-group]]:gap-4",
				className,
			)}
			{...props}
		/>
	);
}

/* An invalid field marks its label and error, never the user's typed value:
   the control's own aria-invalid border is the field signal. */
/* A checkbox or radio beside a label + description block sits 1px lower, on
   the label's first line. Carried by the control (Checkbox, RadioGroupItem)
   rather than written here as `[&>[role=checkbox]]`: a :has() rule whose
   target is an attribute makes Chrome restyle every element carrying that
   attribute whenever anything its argument watches changes (each keystroke
   in a composer). A class target keeps the restyle to those controls. */
export const FIELD_CONTROL_OFFSET =
	"[:where([data-slot=field][data-orientation=horizontal]):has(>[data-slot=field-content])>&]:mt-px @md/field-group:[:where([data-slot=field][data-orientation=responsive]):has(>[data-slot=field-content])>&]:mt-px";

const fieldVariants = cva("group/field flex w-full gap-3", {
	variants: {
		orientation: {
			vertical: ["flex-col [&>*]:w-full [&>.sr-only]:w-auto"],
			horizontal: [
				"flex-row items-center",
				"[&>[data-slot=field-label]]:flex-auto",
				"has-[>[data-slot=field-content]]:items-start",
			],
			responsive: [
				"flex-col @md/field-group:flex-row @md/field-group:items-center [&>*]:w-full @md/field-group:[&>*]:w-auto [&>.sr-only]:w-auto",
				"@md/field-group:[&>[data-slot=field-label]]:flex-auto",
				"@md/field-group:has-[>[data-slot=field-content]]:items-start",
			],
		},
	},
	defaultVariants: {
		orientation: "vertical",
	},
});

function Field({
	className,
	orientation = "vertical",
	...props
}: React.ComponentProps<"div"> & VariantProps<typeof fieldVariants>) {
	return (
		<div
			data-slot="field"
			data-orientation={orientation}
			className={cn(fieldVariants({ orientation }), className)}
			{...props}
		/>
	);
}

function FieldContent({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="field-content"
			className={cn("group/field-content flex flex-1 flex-col gap-1.5 leading-snug", className)}
			{...props}
		/>
	);
}

function FieldLabel({ className, ...props }: React.ComponentProps<typeof Label>) {
	return (
		<Label
			data-slot="field-label"
			className={cn(
				"group/field-label peer/field-label flex w-fit gap-2 leading-snug group-data-[disabled=true]/field:opacity-50 group-data-[invalid=true]/field:text-destructive-ink",
				/* Choice card: a label wrapping a whole Field, in the house
				   selection language (SelectableCard): flat with a hairline at
				   rest, the hover wash, and the raised neutral face when its
				   radio or checkbox is checked (Base UI sets data-checked), with
				   no ring. The change of state is instant; only hover animates
				   (lib/instant-toggle.ts). Its own focus ring and the disabled
				   state follow. */
				"has-[>[data-slot=field]]:w-full has-[>[data-slot=field]]:flex-col has-[>[data-slot=field]]:rounded-xl has-[>[data-slot=field]]:hairline-inset has-[>[data-slot=field]]:transition-[background-color,box-shadow] has-[>[data-slot=field]]:duration-(--duration-fast) has-[>[data-slot=field]]:ease-out has-[>[data-slot=field]]:hover:not-has-data-checked:not-has-data-disabled:bg-state-hover [&>*]:data-[slot=field]:p-4",
				"has-[>[data-slot=field]]:has-data-checked:bg-card-selected has-[>[data-slot=field]]:has-data-checked:inset-ring-0 has-[>[data-slot=field]]:has-data-checked:shadow-(--elevation-1)",
				INSTANT_TOGGLE_CLASS,
				"has-[>[data-slot=field]]:has-focus-visible:outline-2 has-[>[data-slot=field]]:has-focus-visible:outline-offset-2 has-[>[data-slot=field]]:has-focus-visible:outline-focus-ring",
				"has-[>[data-slot=field]]:has-data-disabled:cursor-not-allowed has-[>[data-slot=field]]:has-data-disabled:opacity-50",
				className,
			)}
			/* A click that checks the wrapped radio or checkbox repaints the
			   card at once (no-op for a plain label). */
			onClick={markInstantToggle}
			{...props}
		/>
	);
}

function FieldTitle({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="field-title"
			className={cn(
				"flex w-fit items-center gap-2 text-regular font-medium text-foreground group-data-[disabled=true]/field:opacity-50",
				className,
			)}
			{...props}
		/>
	);
}

function FieldDescription({ className, ...props }: React.ComponentProps<"p">) {
	return (
		<p
			data-slot="field-description"
			className={cn(
				/* Helper text under a field: the mini role. */
				"text-mini font-normal text-muted-foreground [:where([data-slot=field]):has([data-orientation=horizontal])_&]:text-balance group-data-[disabled=true]/field:opacity-50",
				"last:mt-0 nth-last-2:-mt-1 [[data-variant=legend]+&]:-mt-1.5",
				"[&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary",
				className,
			)}
			{...props}
		/>
	);
}

function FieldSeparator({
	children,
	className,
	...props
}: React.ComponentProps<"div"> & {
	children?: React.ReactNode;
}) {
	return (
		<div
			data-slot="field-separator"
			data-content={Boolean(children)}
			className={cn(
				/* Two hairlines either side of the label, so the "or" never needs
				   a mask that has to know the surface behind it. */
				"relative -my-2 flex h-5 items-center gap-3 text-mini text-muted-foreground group-data-[variant=outline]/field-group:-mb-2",
				children
					? "before:h-(--hairline-width) before:flex-1 before:bg-border after:h-(--hairline-width) after:flex-1 after:bg-border"
					: undefined,
				className,
			)}
			{...props}
		>
			{children ? (
				<span data-slot="field-separator-content">{children}</span>
			) : (
				<Separator className="absolute inset-0 top-1/2" />
			)}
		</div>
	);
}

function FieldError({
	className,
	children,
	errors,
	...props
}: React.ComponentProps<"div"> & {
	errors?: Array<{ message?: string } | undefined>;
}) {
	const uniqueErrors = [...new Map((errors ?? []).map((error) => [error?.message, error])).values()];
	const content =
		children ||
		(uniqueErrors.length === 0 ? null : uniqueErrors.length === 1 ? (
			uniqueErrors[0]?.message
		) : (
			<ul className="ml-4 flex list-disc flex-col gap-1">
				{uniqueErrors.map((error) => error?.message && <li key={error.message}>{error.message}</li>)}
			</ul>
		));

	if (!content) {
		return null;
	}

	return (
		<div
			role="alert"
			data-slot="field-error"
			className={cn("text-mini font-normal text-destructive-ink", className)}
			{...props}
		>
			{content}
		</div>
	);
}

export {
	Field,
	FieldLabel,
	FieldDescription,
	FieldError,
	FieldGroup,
	FieldLegend,
	FieldSeparator,
	FieldSet,
	FieldContent,
	FieldTitle,
};
