import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { toast } from "sonner";
import {
	ArrowCounterClockwiseIcon,
	FolderIcon,
	ImageIcon,
	TrashIcon,
	VideoCameraIcon,
} from "#/components/icons/icons.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { PageError, PageState } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { api } from "#/lib/api.ts";
import { useCanEdit } from "#/lib/queries/whoami.ts";
import { useDocumentTitle } from "#/lib/use-document-title.ts";
import type { TrashItem } from "#shared/operations/library.ts";

export const Route = createFileRoute("/t/$teamSlug/trash")({
	component: TrashPage,
	staticData: { pageHeader: true },
});

function TrashPage() {
	useDocumentTitle("Recently deleted");
	const client = useQueryClient();
	const canEdit = useCanEdit();
	const items = useQuery({
		queryKey: ["trash"],
		enabled: canEdit,
		staleTime: 0,
		queryFn: ({ signal }) => api<{ data: TrashItem[] }>("/api/trash", { signal }),
	});
	const restore = useMutation({
		mutationFn: (item: TrashItem) => api(`/api/trash/${item.id}/restore`, { method: "POST" }),
		onSuccess: (_, item) => toast.success(`Restored “${item.name}”`),
		onError: (error) => toast.error(error.message),
		onSettled: () => client.invalidateQueries(),
	});
	return (
		<>
			<PageHeader title="Recently deleted" />
			{!canEdit ? (
				<PageState icon={<TrashIcon />} title="Only editors can restore items" />
			) : items.isError ? (
				<PageError error={items.error} retrying={items.isFetching} onRetry={items.refetch} />
			) : items.data?.data.length === 0 ? (
				<PageState
					icon={<TrashIcon />}
					title="Nothing in Recently deleted"
					description="Deleted items stay here for 30 days."
				/>
			) : (
				<div className="flex-1 overflow-y-auto px-page-gutter-phone py-4 md:px-6">
					<div className="mx-auto max-w-4xl">
						<p className="mb-4 text-small text-muted-foreground">
							Files, comments and attachments can be restored together for 30 days.
						</p>
						{items.data?.data.map((item) => {
							const Icon =
								item.kind === "folder" ? FolderIcon : item.kind === "photo" ? ImageIcon : VideoCameraIcon;
							const days = Math.max(1, Math.ceil((item.expiresAt - Date.now()) / 86400000));
							return (
								<div key={item.id} className="flex items-center gap-3 py-3 hairline-b">
									<Icon className="size-5 text-muted-foreground" />
									<div className="min-w-0 flex-1 text-regular">
										<div className="truncate font-medium">{item.name}</div>
										<div className="text-mini text-muted-foreground">
											{item.kind === "folder" || item.kind === "stack"
												? `${item.videos} ${item.videos === 1 ? "file" : "files"} · `
												: null}
											{item.deletedBy} · {new Date(item.deletedAt).toLocaleDateString()}
										</div>
									</div>
									<span className="text-mini text-muted-foreground">
										{days} {days === 1 ? "day" : "days"} left
									</span>
									<Button
										size="sm"
										variant="secondary"
										disabled={restore.isPending}
										onClick={() => restore.mutate(item)}
									>
										<ArrowCounterClockwiseIcon />
										Restore
									</Button>
								</div>
							);
						})}
					</div>
				</div>
			)}
		</>
	);
}
