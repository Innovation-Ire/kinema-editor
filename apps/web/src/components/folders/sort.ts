// Adapted from pingdotgg/lawn (MIT)
// Ordering a folder's contents. Videos follow the toolbar's SortMenu
// (newest first by default); folders are always alphabetical, as in the
// sidebar tree.
import type { SortKey } from "#/components/molecules/view-controls.tsx";
import type { Folder as Project, Video } from "#shared/contract.ts";

export const FOLDER_SORTS: readonly SortKey[] = ["newest", "oldest", "name", "length", "size"];

function normalize(value: string) {
	return value.normalize("NFKD").toLocaleLowerCase();
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const byName =
	<T extends { id: string }>(name: (item: T) => string) =>
	(a: T, b: T) => {
		const order = collator.compare(normalize(name(a)), normalize(name(b)));
		return order !== 0 ? order : a.id.localeCompare(b.id);
	};

const sizeOf = (video: Video) => video.source.sizeBytes ?? video.proxy.sizeBytes ?? -1;

export function sortVideos(videos: readonly Video[], sort: SortKey, name: (video: Video) => string) {
	const tie = byName<Video>(name);
	const key: Record<SortKey, (a: Video, b: Video) => number> = {
		newest: (a, b) => b.createdAt - a.createdAt,
		oldest: (a, b) => a.createdAt - b.createdAt,
		name: () => 0,
		length: (a, b) => (b.durationSeconds ?? -1) - (a.durationSeconds ?? -1),
		size: (a, b) => sizeOf(b) - sizeOf(a),
	};
	return [...videos].sort((a, b) => key[sort](a, b) || tie(a, b));
}

export function sortFolders(folders: readonly Project[]) {
	return [...folders].sort(byName<Project>((folder) => folder.name));
}
