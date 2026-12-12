import type { ReactNode } from "react";

import { InfoIcon, LockSimpleIcon, WarningCircleIcon } from "#/components/icons/icons.tsx";
import { Button } from "#/components/ui/button.tsx";
import { cn } from "#/lib/utils.ts";

/* The one status line a setting row may carry: why it can't change, or a
   fact that needs saying. One quiet line with a 12px glyph, so locks and
   warnings read the same on every page. Where a value comes from is not a
   status line: inheriting says nothing, and an override is a tag and a
   Reset (CardRow's `override`).

   - locked: a wider scope or a role fixes the value ("Set by your
     organization"); the control is disabled alongside it. CardRow places
     it under the control from its `lock` prop.
   - note: a fact about the value, under the hint.
   - warning: something needs attention for the setting to work.

   The action is an inline text key at the end of the line (Reset, View). */
type SettingStatusTone = "locked" | "note" | "warning";

const ICON = {
	locked: LockSimpleIcon,
	note: InfoIcon,
	warning: WarningCircleIcon,
} as const;

export function SettingStatus({
	tone,
	action,
	className,
	children,
}: {
	tone: SettingStatusTone;
	action?: { label: string; onClick: () => void };
	className?: string;
	children: ReactNode;
}) {
	const Icon = ICON[tone];
	return (
		<div
			data-slot="setting-status"
			data-tone={tone}
			className={cn(
				"flex min-w-0 items-center gap-1.5 pt-1 text-small",
				tone === "warning" ? "text-status-waiting-ink" : "text-muted-foreground",
				className,
			)}
		>
			<Icon aria-hidden className="size-3 shrink-0" />
			<span className="min-w-0">
				{children}
				{action ? (
					<>
						{" · "}
						<Button
							variant="link"
							size="inline"
							onClick={action.onClick}
							className="font-medium text-foreground"
						>
							{action.label}
						</Button>
					</>
				) : null}
			</span>
		</div>
	);
}

export type { SettingStatusTone };
