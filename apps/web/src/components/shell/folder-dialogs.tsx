import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { pluralize } from "#/components/folders/format.ts";
import { FolderIcon } from "#/components/icons/icons.tsx";
import { ConfirmDialog, ConfirmSubject } from "#/components/kit/confirm-dialog.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { Input } from "#/components/ui/input.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	deleteFolderDryRun,
	useCreateFolder,
	useDeleteFolder,
	useUpdateFolder,
} from "#/lib/queries/folders.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import type { DeleteResult, Folder as Project } from "#shared/contract.ts";

const NAME_MAX = 120;

/* New folder, at the top level or inside `parentId`. */
export function CreateFolderDialog({
	parentId,
	open,
	onOpenChange,
	onCreated,
}: {
	parentId: string | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCreated?: (project: Project) => void;
}) {
	const [name, setName] = useState("");
	const create = useCreateFolder();
	const trimmed = name.trim();
	return (
		<SheetDialog
			open={open}
			onOpenChange={(next) => {
				onOpenChange(next);
				if (!next) setName("");
			}}
			title="New folder"
			description={
				parentId === null ? "A top-level folder for a shoot, a client or a cut." : "A folder inside this one."
			}
			confirmLabel="Create folder"
			confirmDisabled={trimmed.length === 0}
			pending={create.isPending}
			submitOnEnter
			onConfirm={() =>
				create.mutate(
					{ name: trimmed, parentId },
					{
						onSuccess: ({ folder }) => {
							onOpenChange(false);
							setName("");
							onCreated?.(folder);
						},
						onError: (error) => toastApiError("Couldn’t create the folder", error),
					},
				)
			}
		>
			<SheetDialogField label="Name">
				{(id) => (
					<Input
						id={id}
						value={name}
						autoFocus
						autoComplete="off"
						maxLength={NAME_MAX}
						disabled={create.isPending}
						placeholder="Untitled folder"
						onChange={(event) => setName(event.target.value)}
					/>
				)}
			</SheetDialogField>
		</SheetDialog>
	);
}

/* Rename is optimistic: the dialog closes on submit and the new name shows
   everywhere at once; a failure puts the old name back and says so. */
export function RenameFolderDialog({ project, onClose }: { project: Project; onClose: () => void }) {
	const [name, setName] = useState(project.name);
	const update = useUpdateFolder();
	const trimmed = name.trim();
	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Rename folder"
			confirmLabel="Rename"
			confirmDisabled={trimmed.length === 0 || trimmed === project.name}
			submitOnEnter
			onConfirm={() => {
				/* The dialog unmounts before the request settles, and mutate()'s
				   own callbacks skip an unmounted caller, so the failure is read
				   from the promise. */
				update
					.mutateAsync({ folder: project, name: trimmed })
					.catch((error: unknown) => toastApiError(`Couldn’t rename “${project.name}”`, error));
				onClose();
			}}
		>
			<SheetDialogField label="Name">
				{(id) => (
					<Input
						id={id}
						value={name}
						autoFocus
						autoComplete="off"
						maxLength={NAME_MAX}
						onFocus={(event) => event.currentTarget.select()}
						onChange={(event) => setName(event.target.value)}
					/>
				)}
			</SheetDialogField>
		</SheetDialog>
	);
}

/** "2 subfolders, 5 videos and 12 comments · 3.2 GB", from a dry run. */
function removalSummary(result: DeleteResult) {
	const { folders, videos, comments, bytes } = result.removes;
	// removes.folders counts the folder itself.
	const subfolders = Math.max(0, folders - 1);
	const parts = [
		subfolders > 0 ? pluralize(subfolders, "subfolder") : null,
		pluralize(videos, "video"),
		comments > 0 ? pluralize(comments, "comment") : null,
	].filter((part): part is string => part !== null);
	const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "");
	return bytes > 0 ? `${list} · ${formatBytes(bytes)}` : list;
}

export function DeleteFolderDialog({
	project,
	onClose,
	onDeleted,
}: {
	project: Project;
	onClose: () => void;
	/* Runs before the request, so a page showing this folder can leave it
	   before its data is gone. */
	onDeleted?: () => void;
}) {
	const remove = useDeleteFolder();
	/* A dry run first: the dialog says exactly what goes with the folder. */
	const preview = useQuery({
		queryKey: ["folder-delete-preview", project.id],
		queryFn: () => deleteFolderDryRun(project.id),
		staleTime: 0,
		gcTime: 0,
	});
	const meta = preview.data
		? removalSummary(preview.data)
		: preview.isError
			? "Couldn’t count what’s inside"
			: "Counting what’s inside…";
	return (
		<ConfirmDialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Delete this folder?"
			description="Moves the entire folder, including files and comments, to Recently deleted for 30 days."
			footerHint="Restore within 30 days"
			subject={<ConfirmSubject icon={<FolderIcon />} title={project.name} meta={meta} />}
			confirmLabel="Delete folder"
			tone="destructive"
			pending={remove.isPending}
			onConfirm={() => {
				onDeleted?.();
				remove.mutate(
					{ folder: project },
					{
						onSuccess: () => {
							toast.success(`Deleted “${project.name}”`);
							onClose();
						},
						onError: (error) => {
							toastApiError(`Couldn’t delete “${project.name}”`, error);
							onClose();
						},
					},
				);
			}}
		/>
	);
}
