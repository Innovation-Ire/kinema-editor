import { type ReactNode, useId } from "react";
import { Checkbox } from "#/components/ui/checkbox.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Label } from "#/components/ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";

export function EditorField({ label, ...props }: React.ComponentProps<typeof Input> & { label: string }) {
	const id = useId();
	return (
		<div className="flex flex-col gap-2">
			<Label htmlFor={id}>{label}</Label>
			<Input id={id} {...props} />
		</div>
	);
}
export function EditorCheck({
	children,
	checked,
	onChange,
	disabled,
}: {
	children: ReactNode;
	checked: boolean;
	onChange: (checked: boolean) => void;
	disabled?: boolean;
}) {
	const id = useId();
	return (
		<Label htmlFor={id} className="items-start leading-relaxed">
			<Checkbox id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} />
			{children}
		</Label>
	);
}
export function EditorSelect({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: string;
	options: { value: string; label: string }[];
	onChange: (value: string) => void;
}) {
	const id = useId();
	return (
		<div className="flex min-w-0 flex-col gap-2">
			<Label htmlFor={id}>{label}</Label>
			<Select
				value={value}
				onValueChange={(value) => {
					if (value !== null) onChange(value);
				}}
				items={options}
			>
				<SelectTrigger id={id} className="w-full">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{options.map((option) => (
						<SelectItem key={option.value} value={option.value}>
							{option.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	);
}
export function EditorError({ error }: { error: unknown }) {
	if (!error) return null;
	return (
		<p role="alert" className="text-small text-destructive-ink">
			{error instanceof Error ? error.message : "The host couldn’t complete this request."}
		</p>
	);
}
export function editorBytes(value: number | null) {
	if (value === null) return "Not yet estimated";
	return new Intl.NumberFormat(undefined, {
		style: "unit",
		unit: value >= 1024 ** 3 ? "gigabyte" : "megabyte",
		maximumFractionDigits: 1,
	}).format(value / (value >= 1024 ** 3 ? 1024 ** 3 : 1024 ** 2));
}
