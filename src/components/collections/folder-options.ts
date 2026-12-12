// Folders to narrow a list to ("In Launch film"): the top level and the
// level under it, each labelled with its trail, for the + Filter menus of
// the search page and a smart collection. Deeper folders get there from
// their own page or their search results.
import { useQueries } from "@tanstack/react-query";
import { foldersQueryOptions, useFolders } from "#/lib/queries/folders.ts";

export type FolderOption = { id: string; name: string; label: string };

export function useFolderOptions(): FolderOption[] {
	const roots = useFolders(null).data?.data ?? [];
	const children = useQueries({ queries: roots.map((root) => foldersQueryOptions(root.id)) });
	const options: FolderOption[] = [];
	roots.forEach((root, index) => {
		options.push({ id: root.id, name: root.name, label: root.name });
		for (const child of children[index]?.data?.data ?? []) {
			options.push({ id: child.id, name: child.name, label: `${root.name} / ${child.name}` });
		}
	});
	return options;
}
