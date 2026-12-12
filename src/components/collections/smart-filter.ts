// A smart collection's rules: its stored GET /videos query
// (shared/schemas/selects.ts, smartFilterSchema) read as chips, the rules
// the + Filter menu can add, and the rules a folder page's view becomes.
import type { FolderFilter } from "#/components/folders/folder-filters.ts";
import { WORKFLOW_LABELS } from "#/components/folders/video-menu.tsx";
import {
	VIDEO_KINDS,
	VIDEO_STATUSES,
	type VideoKind,
	type VideoStatus,
	WORKFLOW_STATUSES,
	type WorkflowStatus,
} from "#shared/contract.ts";
import type { SmartFilter } from "#shared/schemas/selects.ts";

const KIND_LABELS: Record<VideoKind, string> = { cut: "Cuts", raw: "Raw clips" };
const STATUS_LABELS: Record<VideoStatus, string> = {
	uploading: "Uploading",
	processing: "Encoding",
	ready: "Ready",
	failed: "Failed",
};

/* Parameters whose values are comma lists the chips split (one chip per
   value, any of them matches). */
const LIST_KEYS = ["kind", "workflowStatus", "status"] as const;
type ListKey = (typeof LIST_KEYS)[number];

const LABELS: Record<ListKey, Record<string, string>> = {
	kind: KIND_LABELS,
	workflowStatus: WORKFLOW_LABELS,
	status: STATUS_LABELS,
};
const PREFIX: Record<ListKey, string> = { kind: "", workflowStatus: "Review: ", status: "Status: " };

export type RuleChip = { id: string; key: string; value: string; label: string };

const isListKey = (key: string): key is ListKey => (LIST_KEYS as readonly string[]).includes(key);
const split = (value: string | number | boolean) =>
	String(value)
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);

/* The rules as chips, in a stable order. `folderName` names a folder id. */
export function ruleChips(filter: SmartFilter, folderName: (id: string) => string | undefined): RuleChip[] {
	const chips: RuleChip[] = [];
	for (const [key, raw] of Object.entries(filter)) {
		if (isListKey(key)) {
			for (const value of split(raw)) {
				chips.push({
					id: `${key}:${value}`,
					key,
					value,
					label: `${PREFIX[key]}${LABELS[key][value] ?? value}`,
				});
			}
		} else if (key === "folder" || key === "ancestor") {
			const name = folderName(String(raw)) ?? "a folder";
			chips.push({
				id: `${key}:${raw}`,
				key,
				value: String(raw),
				label: key === "folder" ? `In “${name}”` : `In “${name}” and below`,
			});
		} else if (key === "media") {
			chips.push({
				id: `media:${raw}`,
				key,
				value: String(raw),
				label: raw === "photo" ? "Photos" : "Videos",
			});
		} else if (key === "q") {
			chips.push({ id: `q:${raw}`, key, value: String(raw), label: `Title contains “${raw}”` });
		} else {
			chips.push({ id: `${key}:${raw}`, key, value: String(raw), label: `${key}: ${raw}` });
		}
	}
	return chips;
}

/* The filter without one chip's value. */
export function withoutRule(filter: SmartFilter, chip: RuleChip): SmartFilter {
	const next: SmartFilter = { ...filter };
	if (isListKey(chip.key)) {
		const rest = split(filter[chip.key] ?? "").filter((value) => value !== chip.value);
		if (rest.length > 0) next[chip.key] = rest.join(",");
		else delete next[chip.key];
	} else {
		delete next[chip.key];
	}
	return next;
}

export type RuleOption = { id: string; label: string; apply: (filter: SmartFilter) => SmartFilter };

/* What + Filter can add: a kind, a review state, a file state, a folder.
   A folder replaces any folder rule (a collection lives under one place). */
export function ruleOptions(
	filter: SmartFilter,
	folders: readonly { id: string; label: string }[],
): RuleOption[] {
	const options: RuleOption[] = [];
	const addValue = (key: ListKey, value: string, label: string) => {
		if (split(filter[key] ?? "").includes(value)) return;
		options.push({
			id: `${key}:${value}`,
			label,
			apply: (current) => ({ ...current, [key]: [...split(current[key] ?? ""), value].join(",") }),
		});
	};
	for (const media of ["photo", "video"]) {
		if (filter.media !== media)
			options.push({
				id: `media:${media}`,
				label: media === "photo" ? "Photos" : "Videos",
				apply: (current) => ({ ...current, media }),
			});
	}
	for (const kind of VIDEO_KINDS) addValue("kind", kind, KIND_LABELS[kind]);
	for (const status of WORKFLOW_STATUSES)
		addValue("workflowStatus", status, `Review: ${WORKFLOW_LABELS[status]}`);
	for (const status of VIDEO_STATUSES) addValue("status", status, `Status: ${STATUS_LABELS[status]}`);
	for (const folder of folders) {
		if (filter.ancestor === folder.id) continue;
		options.push({
			id: `ancestor:${folder.id}`,
			label: `In “${folder.label}”`,
			apply: ({ folder: _folder, ancestor: _ancestor, ...rest }) => ({ ...rest, ancestor: folder.id }),
		});
	}
	return options;
}

const STATE_TO_STATUS: Record<string, VideoStatus> = {
	uploading: "uploading",
	encoding: "processing",
	failed: "failed",
	ready: "ready",
};

/* A folder page's view as a smart filter: the folder itself, the tab's
   kind, and the review and file-state filters. Uploader, camera and date
   filters have no GET /videos parameter, so they're returned in `dropped`
   for the dialog to name. */
export function filterFromFolderView(
	folderId: string,
	tab: "all" | "cuts" | "raw" | "photos",
	filters: readonly FolderFilter[],
): { filter: SmartFilter; dropped: string[] } {
	const filter: SmartFilter = { folder: folderId };
	if (tab === "photos") filter.media = "photo";
	if (tab === "cuts" || tab === "raw") {
		filter.kind = tab === "cuts" ? "cut" : "raw";
		filter.media = "video";
	}
	const review: WorkflowStatus[] = [];
	const status: VideoStatus[] = [];
	const dropped: string[] = [];
	for (const entry of filters) {
		if (entry.field === "review") review.push(entry.value as WorkflowStatus);
		else if (entry.field === "state" && STATE_TO_STATUS[entry.value]) {
			status.push(STATE_TO_STATUS[entry.value] as VideoStatus);
		} else dropped.push(entry.label);
	}
	if (review.length > 0) filter.workflowStatus = review.join(",");
	if (status.length > 0) filter.status = status.join(",");
	return { filter, dropped };
}

const sameValue = (a: SmartFilter[string] | undefined, b: SmartFilter[string] | undefined) =>
	String(a ?? "") === String(b ?? "");

export function sameFilter(a: SmartFilter, b: SmartFilter) {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	return [...keys].every((key) => sameValue(a[key], b[key]));
}
