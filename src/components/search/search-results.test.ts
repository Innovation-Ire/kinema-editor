import { describe, expect, test } from "vitest";
import type { SearchHit } from "#shared/contract.ts";
import { filterFromFolderView, ruleChips, withoutRule } from "../collections/smart-filter.ts";
import { groupResults, rowsForTab, tabCount } from "./search-results.ts";

/* Pure tests: how the search page groups hits into rows and counts tabs,
   and how a folder view becomes a smart collection's rules. */

const path = [{ id: "f1", name: "Launch" }];
const hit = (partial: Partial<SearchHit> & Pick<SearchHit, "type" | "id">): SearchHit => ({
	title: "Launch film",
	snippet: null,
	t: null,
	path,
	...partial,
});

describe("groupResults", () => {
	const names = [
		hit({ type: "folder", id: "f2", title: "Car shots", path: [...path, { id: "f2", name: "Car shots" }] }),
		hit({ type: "video", id: "v1" }),
		hit({ type: "transcript", id: "v2", title: "Interview", t: 40, snippet: "the car" }),
	];
	const moments = [
		hit({ type: "frame", id: "v1", videoId: "v1", t: 12, end: 14, score: 0.4, source: "visual" }),
		hit({ type: "shot", id: "v3", videoId: "v3", title: "B-roll", t: 3, end: 5, score: 0.9, source: "tag" }),
	];
	const rows = groupResults("team", names, moments);

	test("one row per video, title matches first, folders apart", () => {
		expect(rows.folders.map((folder) => folder.id)).toEqual(["f2"]);
		expect(rows.folders[0]?.path).toBe("Launch");
		expect(rows.videos.map((row) => row.id)).toEqual(["v1", "v3", "v2"]);
		expect(rows.videos[0]?.nameMatch).toBe(true);
		expect(rows.videos[0]?.hits.map((entry) => entry.kind)).toEqual(["picture"]);
	});

	test("hits open the video at their moment, with their span selected", () => {
		expect(rows.videos[0]?.hits[0]?.href).toBe("/t/team/v/v1?t=12.000&end=14.000");
		expect(rows.videos[2]?.hits[0]).toMatchObject({ kind: "speech", t: 40, snippet: "the car" });
	});

	test("tabs narrow rows to a kind of hit, and count what they show", () => {
		expect(rowsForTab(rows, "visual").videos.map((row) => row.id)).toEqual(["v1", "v3"]);
		expect(rowsForTab(rows, "speech").videos.map((row) => row.id)).toEqual(["v2"]);
		expect(rowsForTab(rows, "comments").videos).toEqual([]);
		expect(tabCount(rows, "names")).toBe(2);
		expect(tabCount(rows, "all")).toBe(4);
	});
});

describe("smart filters", () => {
	test("a folder view keeps its tab, review and state filters, and names the rest", () => {
		const { filter, dropped } = filterFromFolderView("f1", "raw", [
			{ field: "review", value: "rework", label: "Needs changes" },
			{ field: "state", value: "encoding", label: "Encoding" },
			{ field: "camera", value: "A", label: "Camera A" },
		]);
		expect(filter).toEqual({
			folder: "f1",
			kind: "raw",
			media: "video",
			workflowStatus: "rework",
			status: "processing",
		});
		expect(dropped).toEqual(["Camera A"]);
	});

	test("a chip per value, and removing one keeps the others", () => {
		const filter = { kind: "cut,raw", ancestor: "f1" };
		const chips = ruleChips(filter, () => "Launch");
		expect(chips.map((chip) => chip.label)).toEqual(["Cuts", "Raw clips", "In “Launch” and below"]);
		expect(withoutRule(filter, chips[0] as (typeof chips)[number])).toEqual({ kind: "raw", ancestor: "f1" });
	});
});
