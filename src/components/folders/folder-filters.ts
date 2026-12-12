// The folder toolbar's filters (+ Filter): each one is a field and a value
// ("Approved", "Uploaded by Sam"). Values of one field widen the match
// (any of them); different fields narrow it (all of them).
import type { FilterField } from "#/components/molecules/filter-bar.tsx";
import { type MediaState, mediaState } from "#/components/molecules/media/media-status.tsx";
import type { Video, WorkflowStatus } from "#shared/contract.ts";

export type FolderFilterField = "review" | "state" | "uploader" | "camera" | "date";
export type FolderFilter = { field: FolderFilterField; value: string; label: string };

const REVIEW_LABELS: Record<WorkflowStatus, string> = {
	review: "In review",
	rework: "Needs changes",
	done: "Approved",
};
const STATE_LABELS: Record<MediaState["kind"], string> = {
	uploading: "Uploading",
	encoding: "Encoding",
	failed: "Failed",
	ready: "Ready",
};
const DATE_LABELS = { today: "Uploaded today", week: "Uploaded this week", month: "Uploaded this month" };
const DAY_MS = 86_400_000;
const DATE_SPAN: Record<keyof typeof DATE_LABELS, number> = {
	today: DAY_MS,
	week: 7 * DAY_MS,
	month: 30 * DAY_MS,
};

export const filterId = (filter: Pick<FolderFilter, "field" | "value">) => `${filter.field}:${filter.value}`;

/* Every filter the folder's videos could take, for the + Filter menu. */
export function filterOptions(videos: readonly Video[]): FolderFilter[] {
	const options: FolderFilter[] = [];
	for (const [value, label] of Object.entries(REVIEW_LABELS)) {
		options.push({ field: "review", value, label: `Review status: ${label}` });
	}
	for (const [value, label] of Object.entries(STATE_LABELS)) {
		options.push({ field: "state", value, label: `Status: ${label}` });
	}
	const uploaders = new Map<string, string>();
	const cameras = new Set<string>();
	for (const video of videos) {
		uploaders.set(video.uploadedBy.id, video.uploadedBy.name || video.uploadedBy.email);
		const model = video.source.camera?.cameraModel;
		if (model) cameras.add(model);
	}
	for (const [value, name] of uploaders)
		options.push({ field: "uploader", value, label: `Uploaded by ${name}` });
	for (const model of cameras) options.push({ field: "camera", value: model, label: `Shot on ${model}` });
	for (const [value, label] of Object.entries(DATE_LABELS)) options.push({ field: "date", value, label });
	return options;
}

/* The + Filter menu's rows: the filters not yet applied, each labelled as
   its chip will be ("Review status: Approved", "Uploaded by Sam"). */
export function filterFields(
	options: readonly FolderFilter[],
	applied: readonly FolderFilter[],
): FilterField[] {
	const taken = new Set(applied.map(filterId));
	return options
		.filter((option) => !taken.has(filterId(option)))
		.map((option) => ({ id: filterId(option), label: option.label }));
}

function matchesOne(video: Video, filter: FolderFilter, now: number) {
	switch (filter.field) {
		case "review":
			return video.workflowStatus === filter.value;
		case "state":
			return mediaState(video, null).kind === filter.value;
		case "uploader":
			return video.uploadedBy.id === filter.value;
		case "camera":
			return video.source.camera?.cameraModel === filter.value;
		case "date":
			return now - video.createdAt < (DATE_SPAN[filter.value as keyof typeof DATE_SPAN] ?? 0);
	}
}

export function applyFilters(videos: readonly Video[], filters: readonly FolderFilter[]) {
	if (filters.length === 0) return videos;
	const now = Date.now();
	const byField = new Map<FolderFilterField, FolderFilter[]>();
	for (const filter of filters) byField.set(filter.field, [...(byField.get(filter.field) ?? []), filter]);
	return videos.filter((video) =>
		[...byField.values()].every((group) => group.some((filter) => matchesOne(video, filter, now))),
	);
}
