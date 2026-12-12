import { Fragment } from "react";
import {
	CaretDownIcon,
	ColumnsIcon,
	PencilSimpleIcon,
	PlusIcon,
	StackIcon,
	StarIcon,
	UploadIcon,
} from "#/components/icons/icons.tsx";
import { StatusPill } from "#/components/kit/status.tsx";
import { type MenuItem, MenuItems } from "#/components/molecules/menu-items.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { formatRelativeTime } from "#/components/video/format.ts";
import { versionLabel } from "#/lib/queries/video.ts";
import { cn } from "#/lib/utils.ts";
import type { VersionGroup, Video, VideoStatus } from "#shared/contract.ts";

/* The one place to change version or look: a ghost chip after the title, "v3" (and "· Grade B"
   for a named look) with a caret. The menu lists versions newest first;
   looks indent under their version, the picked one starred. Its footer
   uploads the next version, adds a look, picks or renames this one, and
   opens Compare. Raw clips show a static "Raw" tag instead. V opens it
   (the page passes `open`). Each entry is its own video: choosing one
   navigates. */

const STATUS_NOTE: Record<VideoStatus, string | null> = {
	uploading: "Uploading",
	processing: "Encoding",
	failed: "Failed",
	ready: null,
};

const lookName = (video: Pick<Video, "variant">) => video.variant ?? "Unnamed";

function note(video: Video) {
	return [video.uploadedBy.name, STATUS_NOTE[video.status], formatRelativeTime(video.createdAt)]
		.filter(Boolean)
		.join(" · ");
}

/** The version's looks, when it has more than one or its one look is named. */
export function looksOf(video: Video, versions: readonly VersionGroup[]) {
	const group = versions.find((entry) => entry.versionNumber === video.versionNumber);
	if (!group) return null;
	const named = group.variants.length > 1 || group.variants.some((entry) => entry.variant !== null);
	return named ? group.variants : null;
}

export type VersionSwitcherActions = {
	onUploadVersion?: () => void;
	onAddVariant?: () => void;
	onPick?: () => void;
	onRename?: () => void;
	onCompare?: () => void;
};

export function VersionSwitcher({
	video,
	versions,
	open,
	onOpenChange,
	onSwitch,
	actions = {},
	variant = "ghost",
	label,
	className,
}: {
	video: Video;
	/** Oldest first, looks nested. */
	versions: readonly VersionGroup[];
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	onSwitch: (videoId: string) => void;
	actions?: VersionSwitcherActions;
	/** A raised or flat version menu trigger. */
	variant?: "ghost" | "secondary";
	/** Compare: "A", "B", drawn before the version. */
	label?: string;
	className?: string;
}) {
	if (video.kind !== "cut") {
		return <StatusPill tone="neutral">Raw</StatusPill>;
	}
	const newestFirst = [...versions].sort((a, b) => b.versionNumber - a.versionNumber);
	const versionCount = versions.length;
	const looks = looksOf(video, versions);
	const { onUploadVersion, onAddVariant, onPick, onRename, onCompare } = actions;
	const footer: MenuItem[] = [
		...(onUploadVersion
			? [{ label: "Upload new version…", icon: <UploadIcon />, onSelect: onUploadVersion }]
			: []),
		...(onAddVariant
			? [{ label: `Add variant to v${video.versionNumber}…`, icon: <PlusIcon />, onSelect: onAddVariant }]
			: []),
		...(looks && !video.picked && onPick
			? [{ label: `Pick “${lookName(video)}”`, icon: <StarIcon />, onSelect: onPick }]
			: []),
		...(looks && onRename
			? [{ label: `Rename “${lookName(video)}”…`, icon: <PencilSimpleIcon />, onSelect: onRename }]
			: []),
		...(onCompare
			? [{ label: "Compare…", icon: <ColumnsIcon />, shortcut: "Shift+C", onSelect: onCompare }]
			: []),
	];

	return (
		<DropdownMenu open={open} onOpenChange={onOpenChange}>
			<DropdownMenuTrigger
				render={
					<Button
						variant={variant}
						size="sm"
						className={cn("max-w-56 min-w-0 shrink-0 gap-1.5 px-2", className)}
						aria-label={`${label ? `${label}: ` : ""}${versionLabel(video)}, version ${video.versionNumber} of ${versionCount}`}
					/>
				}
			>
				{label ? (
					<span className="font-mono text-mini font-medium text-muted-foreground">{label}</span>
				) : (
					<StackIcon />
				)}
				<span className="min-w-0 truncate tabular-nums">{versionLabel(video)}</span>
				<CaretDownIcon className="size-3 text-muted-foreground" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" className="w-80">
				<DropdownMenuRadioGroup
					value={video.id}
					onValueChange={(value) => {
						if (value !== video.id) onSwitch(String(value));
					}}
				>
					<DropdownMenuLabel>Versions</DropdownMenuLabel>
					{newestFirst.map((group) => {
						const labelled = group.variants.length > 1 || group.variants.some((entry) => entry.variant);
						if (!labelled) {
							const only = group.variants[0];
							if (!only) return null;
							return (
								<DropdownMenuRadioItem key={only.id} value={only.id} className="h-9">
									<span className="font-medium tabular-nums">v{only.versionNumber}</span>
									<span className="min-w-0 truncate text-mini text-muted-foreground">{note(only)}</span>
								</DropdownMenuRadioItem>
							);
						}
						return (
							<Fragment key={group.versionNumber}>
								<div className="flex h-7 items-center gap-2 px-2 text-mini text-muted-foreground">
									<span className="font-medium text-foreground tabular-nums">v{group.versionNumber}</span>
									<span>{group.variants.length} looks</span>
								</div>
								{group.variants.map((entry) => (
									<DropdownMenuRadioItem key={entry.id} value={entry.id} className="h-9 pl-6">
										<span className="flex min-w-0 items-center gap-1.5 font-medium">
											<span className="truncate">{lookName(entry)}</span>
											{entry.picked ? (
												<StarIcon
													weight="fill"
													aria-label="Picked"
													className="size-3 shrink-0 text-status-waiting-ink"
												/>
											) : null}
										</span>
										<span className="min-w-0 truncate text-mini text-muted-foreground">{note(entry)}</span>
									</DropdownMenuRadioItem>
								))}
							</Fragment>
						);
					})}
				</DropdownMenuRadioGroup>
				{footer.length > 0 ? (
					<>
						<DropdownMenuSeparator />
						<MenuItems items={footer} />
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
