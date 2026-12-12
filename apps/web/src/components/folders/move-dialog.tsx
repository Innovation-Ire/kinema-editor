// Pick a destination folder by browsing the team's folder tree one level at a
// time. Videos need a folder; a folder can also move to the top level.
import { Fragment, useState } from "react";
import { CaretRightIcon, FolderIcon } from "#/components/icons/icons.tsx";
import { SheetDialog } from "#/components/kit/sheet-dialog.tsx";
import {
	Breadcrumb,
	BreadcrumbButton,
	BreadcrumbItem,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "#/components/ui/breadcrumb.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { useFolders } from "#/lib/queries/folders.ts";
import type { Breadcrumb as Crumb } from "#shared/contract.ts";

export type MoveSubject =
	| { kind: "videos"; videoIds: string[]; label: string; fromProjectId: string }
	| { kind: "folder"; folderId: string; label: string; fromParentId: string | null };

function FolderLevel({
	parentId,
	excludeId,
	onOpen,
}: {
	parentId: string | null;
	excludeId: string | null;
	onOpen: (folder: Crumb) => void;
}) {
	const { data, error, isPending } = useFolders(parentId);
	if (isPending) {
		return (
			<div key="loading" className="flex flex-col gap-2">
				<Skeleton className="h-9" />
				<Skeleton className="h-9" />
				<Skeleton className="h-9" />
			</div>
		);
	}
	if (error) {
		return <p className="py-6 text-center text-regular text-muted-foreground">Couldn’t load folders.</p>;
	}
	const folders = data.data.filter((folder) => folder.id !== excludeId);
	if (folders.length === 0) {
		return <p className="py-6 text-center text-regular text-muted-foreground">No folders inside.</p>;
	}
	return (
		<ul className="flex flex-col">
			{folders.map((folder) => (
				<li key={folder.id}>
					<Button
						variant="ghost"
						size={null}
						className="flex h-9 w-full items-center justify-start gap-2.5 px-2.5 text-left"
						onClick={() => onOpen({ id: folder.id, name: folder.name })}
					>
						<FolderIcon aria-hidden className="size-4 text-muted-foreground" />
						<span className="min-w-0 flex-1 truncate">{folder.name}</span>
						<CaretRightIcon aria-hidden className="size-3 text-faint-foreground" />
					</Button>
				</li>
			))}
		</ul>
	);
}

export function MoveDialog({
	subject,
	teamName,
	startTrail,
	pending,
	onMove,
	onClose,
}: {
	subject: MoveSubject;
	teamName: string;
	/** Where browsing starts: the open folder's breadcrumbs, top level first. */
	startTrail: Crumb[];
	pending: boolean;
	onMove: (targetId: string | null, targetName: string) => void;
	onClose: () => void;
}) {
	const [trail, setTrail] = useState<Crumb[]>(startTrail);
	const here = trail[trail.length - 1] ?? null;
	const hereId = here?.id ?? null;
	const current = subject.kind === "videos" ? subject.fromProjectId : subject.fromParentId;
	const disabled = hereId === current || (subject.kind === "videos" && hereId === null);
	const hint =
		subject.kind === "videos" && hereId === null
			? "Videos need a folder. Open one to move them there."
			: hereId === current
				? "Already here."
				: undefined;

	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Move ${subject.label}`}
			confirmLabel={here ? `Move to “${here.name}”` : "Move to top level"}
			confirmDisabled={disabled}
			pending={pending}
			onConfirm={() => onMove(hereId, here?.name ?? teamName)}
			footerHint={hint}
		>
			<Breadcrumb>
				<BreadcrumbList className="flex-wrap gap-y-1">
					<BreadcrumbItem>
						{trail.length === 0 ? (
							<BreadcrumbPage>{teamName}</BreadcrumbPage>
						) : (
							<BreadcrumbButton onClick={() => setTrail([])}>{teamName}</BreadcrumbButton>
						)}
					</BreadcrumbItem>
					{trail.map((crumb, index) => (
						<Fragment key={crumb.id}>
							<BreadcrumbSeparator />
							<BreadcrumbItem>
								{index === trail.length - 1 ? (
									<BreadcrumbPage>{crumb.name}</BreadcrumbPage>
								) : (
									<BreadcrumbButton onClick={() => setTrail(trail.slice(0, index + 1))}>
										{crumb.name}
									</BreadcrumbButton>
								)}
							</BreadcrumbItem>
						</Fragment>
					))}
				</BreadcrumbList>
			</Breadcrumb>
			{/* A fixed height, so the dialog doesn't resize as you go up and down levels. */}
			<div className="-mx-2.5 h-72 overflow-y-auto overscroll-contain">
				<FolderLevel
					key={hereId ?? "root"}
					parentId={hereId}
					excludeId={subject.kind === "folder" ? subject.folderId : null}
					onOpen={(folder) => setTrail([...trail, folder])}
				/>
			</div>
		</SheetDialog>
	);
}
