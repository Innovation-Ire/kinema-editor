import { CaretDownIcon } from "#/components/icons/icons.tsx";
import { StatusDot, type StatusTone } from "#/components/kit/status.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { cn } from "#/lib/utils.ts";
import { WORKFLOW_STATUSES, type WorkflowStatus } from "#shared/contract.ts";

/* Where a cut is in review: In review, Needs rework or Done, as a ghost
   chip with a status dot in the header's status slot.
   Viewers see it without the caret. */

export const WORKFLOW_LABEL: Record<WorkflowStatus, string> = {
	review: "In review",
	rework: "Needs rework",
	done: "Done",
};

export const WORKFLOW_TONE: Record<WorkflowStatus, StatusTone> = {
	review: "info",
	rework: "warn",
	done: "ok",
};

export function ReviewStatusMenu({
	status,
	disabled,
	onChange,
	variant = "ghost",
	className,
}: {
	status: WorkflowStatus;
	disabled: boolean;
	onChange: (status: WorkflowStatus) => void;
	/** Phones' context row uses secondary chips. */
	variant?: "ghost" | "secondary";
	className?: string;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant={variant}
						size="sm"
						disabled={disabled}
						aria-label={`Review status: ${WORKFLOW_LABEL[status]}`}
						className={cn("shrink-0 gap-1.5 px-2", className)}
					/>
				}
			>
				<StatusDot tone={WORKFLOW_TONE[status]} className="size-2" />
				<span>{WORKFLOW_LABEL[status]}</span>
				{disabled ? null : <CaretDownIcon className="size-3 text-muted-foreground" />}
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuRadioGroup
					value={status}
					onValueChange={(value) => {
						if (value !== status) onChange(value as WorkflowStatus);
					}}
				>
					{/* Base UI requires a group label inside its group. */}
					<DropdownMenuLabel>Review status</DropdownMenuLabel>
					{WORKFLOW_STATUSES.map((option) => (
						<DropdownMenuRadioItem key={option} value={option}>
							<StatusDot tone={WORKFLOW_TONE[option]} className="size-2" />
							{WORKFLOW_LABEL[option]}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
