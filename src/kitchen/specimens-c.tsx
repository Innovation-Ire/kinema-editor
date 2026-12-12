import { useState } from "react";
import { ArrowRightIcon, LinkIcon, PencilSimpleIcon, TrashIcon } from "#/components/icons/icons.tsx";
import { DropOverlay } from "#/components/molecules/media/drop-overlay.tsx";
import { FolderTile } from "#/components/molecules/media/folder-tile.tsx";
import { MediaCard } from "#/components/molecules/media/media-card.tsx";
import { MediaGrid, MediaGridSkeleton } from "#/components/molecules/media/media-grid.tsx";
import { useMediaSelection } from "#/components/molecules/media/media-selection.ts";
import {
	type MediaState,
	MediaStatusChip,
	MediaStatusLabel,
	ProgressLine,
} from "#/components/molecules/media/media-status.tsx";
import {
	MediaTable,
	MediaTableSkeleton,
	type MediaTableSort,
} from "#/components/molecules/media/media-table.tsx";
import { MenuItems } from "#/components/molecules/menu-items.tsx";
import { Row, Specimen } from "#/kitchen/specimen.tsx";
import type { Video, VideoFile } from "#shared/contract.ts";

/* Stream C: media lists (cards, tiles, tables, grids, the drop overlay,
   status words and lines). The fixture videos have made-up ids, so their
   thumbnails stay on the camera glyph. The uploads row and popover live
   in the shell's sidebar (they read the live upload queue). */

const NOW = Date.UTC(2026, 11, 10, 12);
const MINUTE = 60_000;

function file(role: VideoFile["role"], overrides: Partial<VideoFile> = {}): VideoFile {
	return {
		role,
		status: "ready",
		method: "multipart",
		filename: null,
		contentType: "video/quicktime",
		sizeBytes: 482_000_000,
		uploadedBytes: null,
		uploadedFraction: null,
		width: 3840,
		height: 2160,
		sha256: null,
		importUrl: null,
		error: null,
		uploadId: null,
		...overrides,
	};
}

function video(id: string, overrides: Partial<Video> = {}): Video {
	return {
		id,
		folderId: "kitchen-folder",
		kind: "cut",
		title: "Launch film 60s",
		description: null,
		status: "processing",
		workflowStatus: "review",
		resolutionTier: "2160p",
		pendingResolutionTier: null,
		stackId: id,
		versionNumber: 1,
		variant: null,
		picked: true,
		isHead: true,
		durationSeconds: 62,
		width: 3840,
		height: 2160,
		frameRate: 23.976,
		codec: "h264",
		thumbnailTimeSeconds: null,
		uploadedBy: { id: "kitchen-user", name: "Sam", email: "sam@example.com", avatarUrl: null },
		source: file("source"),
		proxy: file("proxy"),
		commentCount: 0,
		unresolvedCommentCount: 0,
		errorMessage: null,
		createdAt: NOW - 4 * MINUTE,
		updatedAt: NOW - 4 * MINUTE,
		etag: `"${id}"`,
		...overrides,
	};
}

const CUT = video("k-cut", { versionNumber: 3, commentCount: 9, unresolvedCommentCount: 6 });
const LOOKS = video("k-looks", {
	title: "Holiday 15s",
	versionNumber: 2,
	variant: "Warm",
	workflowStatus: "rework",
});
const APPROVED = video("k-approved", { title: "Brand refresh", workflowStatus: "done", commentCount: 2 });
const UPLOADING = video("k-uploading", {
	title: "Founder interview",
	status: "uploading",
	source: file("source", { status: "uploading", uploadedFraction: 0.42 }),
});
const UPLOAD_QUEUED = video("k-queued", {
	title: "Product tour",
	status: "uploading",
	source: file("source", { status: "uploading" }),
});
const FAILED = video("k-failed", {
	title: "Night exterior",
	status: "failed",
	errorMessage: "Mux couldn’t read the file",
});
const RAW = video("k-raw", {
	kind: "raw",
	title: "A001_C003",
	durationSeconds: 72,
	source: file("source", {
		filename: "A001_C003.MP4",
		sizeBytes: 3_400_000_000,
		camera: { cameraModel: "ILME-FX3A" },
	}),
});
const RAW_2 = video("k-raw-2", {
	kind: "raw",
	title: "Drone over city",
	durationSeconds: 42,
	source: file("source", { filename: "C1382.MP4", sizeBytes: 1_200_000_000 }),
});

const ALL = [CUT, LOOKS, APPROVED, UPLOADING, UPLOAD_QUEUED, FAILED, RAW, RAW_2];
const IDS = ALL.map((entry) => entry.id);

const FOLDER_MENU = (
	<MenuItems
		items={[
			{ label: "Rename…", icon: <PencilSimpleIcon /> },
			{ label: "Move to…", icon: <ArrowRightIcon /> },
			{ label: "Copy link", icon: <LinkIcon /> },
			{ kind: "separator" },
			{ label: "Delete folder…", icon: <TrashIcon />, tone: "destructive" },
		]}
	/>
);
const VIDEO_MENU = (
	<MenuItems
		items={[
			{ label: "Move to…", icon: <ArrowRightIcon /> },
			{ kind: "separator" },
			{ label: "Delete", icon: <TrashIcon />, tone: "destructive" },
		]}
	/>
);

const STATES: { name: string; state: MediaState }[] = [
	{ name: "queued", state: { kind: "uploading", fraction: null } },
	{ name: "uploading", state: { kind: "uploading", fraction: 0.42 } },
	{ name: "encoding", state: { kind: "encoding" } },
	{ name: "failed", state: { kind: "failed", message: "Mux couldn’t read the file" } },
	{ name: "ready", state: { kind: "ready" } },
];

export function SpecimensC() {
	const selection = useMediaSelection(IDS, "kitchen");
	const [sort, setSort] = useState<MediaTableSort>("newest");
	const selecting = selection.selectedIds.size > 0;
	return (
		<>
			<Specimen
				title="Media status"
				description="One set of glyphs and words for a video’s files: on a thumbnail, in a row, as a 2px line."
			>
				<Row label="Chip (on a picture; ready has none)">
					{STATES.filter(({ state }) => state.kind !== "ready").map(({ name, state }) => (
						<span key={name} className="grid h-10 place-items-center rounded-md bg-muted px-3">
							<MediaStatusChip state={state} />
						</span>
					))}
				</Row>
				<Row label="Label (in a row)">
					{STATES.map(({ name, state }) => (
						<MediaStatusLabel key={name} state={state} showReady />
					))}
				</Row>
				<Row label="ProgressLine: before bytes move, 42%, on a picture">
					<div className="flex w-80 flex-col gap-4">
						<ProgressLine value={null} />
						<ProgressLine value={0.42} />
						<div className="rounded-sm bg-black/80 p-2">
							<ProgressLine value={0.7} tone="on-media" />
						</div>
					</div>
				</Row>
			</Specimen>

			<Specimen
				title="MediaGrid, FolderTile, MediaCard"
				description="One grid: folders first, then cards. Hover for the check, ⋯ and scrub; ⌘- or ⇧-click selects; arrows, J/K and X work inside."
			>
				<MediaGrid
					label="Kitchen folder"
					onToggle={(id) => selection.toggle(id, false)}
					onExtend={(to, from) => selection.extendTo(to, from)}
					folders={
						<>
							<FolderTile
								folder={{ id: "k-day-1", name: "Day 1", parentId: null }}
								href="/kitchen"
								counts={{ folders: 3, videos: 27 }}
								menu={FOLDER_MENU}
							/>
							<FolderTile
								folder={{ id: "k-day-2", name: "Day 2", parentId: null }}
								href="/kitchen"
								counts={{ folders: 0, videos: 0 }}
								menu={FOLDER_MENU}
							/>
						</>
					}
				>
					{ALL.map((entry) => (
						<MediaCard
							key={entry.id}
							video={entry}
							href="/kitchen"
							looks={entry.id === LOOKS.id ? 3 : undefined}
							seen={entry.id === CUT.id ? false : undefined}
							qc={entry.id === APPROVED.id ? "warn" : undefined}
							selectable
							selected={selection.selectedIds.has(entry.id)}
							selecting={selecting}
							onSelectChange={(_next, range) => selection.toggle(entry.id, range)}
							menu={VIDEO_MENU}
						/>
					))}
				</MediaGrid>
				<Row label="Loading: tiles and cards in grid geometry">
					<div className="w-full">
						<MediaGridSkeleton folders={2} cards={4} />
					</div>
				</Row>
			</Specimen>

			<Specimen
				title="MediaTable"
				description="The list view: folders first, a 44px row each, sortable headers, the check and ⋯ on hover. Phones keep thumb, name, status glyph and ⋯."
			>
				<MediaTable
					label="Kitchen folder"
					columns={["length", "size", "format", "version", "status", "uploaded"]}
					folders={[
						{
							id: "k-day-1",
							name: "Day 1",
							parentId: null,
							href: "/kitchen",
							counts: { folders: 3, videos: 27 },
							menu: FOLDER_MENU,
						},
					]}
					videos={ALL}
					hrefFor={() => "/kitchen"}
					menuFor={() => VIDEO_MENU}
					selectable
					selectedIds={selection.selectedIds}
					onSelect={selection.toggle}
					onSelectAll={selection.selectedIds.size === ALL.length ? selection.clear : selection.selectAll}
					onExtend={(to, from) => selection.extendTo(to, from)}
					sort={sort}
					onSortChange={setSort}
				/>
				<Row label="Loading">
					<div className="w-full">
						<MediaTableSkeleton rows={3} />
					</div>
				</Row>
			</Specimen>

			<Specimen
				title="DropOverlay"
				description="Covers the panel while files are dragged over it, naming where they’ll land. The folder under the pointer takes the drop-over wash and ring."
			>
				<div
					data-page-frame
					className="relative flex h-56 flex-col gap-3 overflow-clip rounded-2xl bg-card p-6"
				>
					<div data-drop-over className="w-72 rounded-lg">
						<ul className="grid">
							<FolderTile
								folder={{ id: "k-over", name: "Day 2", parentId: null }}
								href="/kitchen"
								counts={{ folders: 0, videos: 8 }}
							/>
						</ul>
					</div>
					<DropOverlay target={{ id: "k-over", name: "Day 2" }} />
				</div>
			</Specimen>
		</>
	);
}
