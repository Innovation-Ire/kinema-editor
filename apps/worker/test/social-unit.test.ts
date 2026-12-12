// Pure parts of the social area: mention parsing, heartbeat merging and
// throttling, emoji validation, QC result parsing and notification text.
import { describe, expect, it } from "vitest";
import { notificationLinks, qcFailure, renderText, videoLabel } from "../notify/fanout.ts";
import { parseMentions } from "../notify/mentions.ts";
import { normalizeEmoji } from "../notify/reactions.ts";
import { mergeHeartbeat, mergeRanges, type StoredView } from "../notify/views.ts";

const ada = { id: "u_ada", name: "Ada Lovelace", email: "ada@example.com" };
const grace = { id: "u_grace", name: "Grace Hopper", email: "grace@example.com" };
const sam1 = { id: "u_sam1", name: "Sam", email: "sam.k@example.com" };
const sam2 = { id: "u_sam2", name: "Sam", email: "sam.t@example.com" };
const members = [ada, grace, sam1, sam2];

describe("mention parsing", () => {
	it("resolves full names and email local parts, ignoring case, in order", () => {
		expect(parseMentions("@grace and @Ada Lovelace, look", members).userIds).toEqual(["u_grace", "u_ada"]);
		expect(parseMentions("@ADA please", members).userIds).toEqual(["u_ada"]);
		expect(parseMentions("@ada @Ada Lovelace @ada", members).userIds).toEqual(["u_ada"]);
	});

	it("prefers the longest handle and needs a boundary after it", () => {
		expect(parseMentions("@Ada Lovelace's cut", members).userIds).toEqual(["u_ada"]);
		expect(parseMentions("@adam isn't anyone", members).userIds).toEqual([]);
		expect(parseMentions("@ada.", members).userIds).toEqual(["u_ada"]);
	});

	it("ignores emails and lone @", () => {
		expect(parseMentions("mail ada@example.com or x@grace", members).userIds).toEqual([]);
		expect(parseMentions("@ nobody", members).userIds).toEqual([]);
	});

	it("mentions no one for an ambiguous handle, but the email part works", () => {
		const parsed = parseMentions("@Sam can you check? cc @sam.t", members);
		expect(parsed.userIds).toEqual(["u_sam2"]);
		expect(parsed.ambiguous).toEqual(["sam"]);
	});
});

describe("view merging", () => {
	const t0 = 1_000_000;
	const stored = (over: Partial<StoredView> = {}): StoredView => ({
		ranges: [[0, 10]],
		watchedSeconds: 10,
		lastPositionSeconds: 10,
		completed: false,
		lastSeenAt: t0,
		...over,
	});

	it("merges overlapping and near-touching ranges", () => {
		expect(
			mergeRanges([
				[5, 8],
				[0, 4.8],
				[20, 30],
				[7, 12],
			]),
		).toEqual([
			[0, 12],
			[20, 30],
		]);
	});

	it("records the first heartbeat and clamps to the duration", () => {
		const m = mergeHeartbeat(null, { positionSeconds: 70, watchedRanges: [{ start: 50, end: 70 }] }, 60, t0);
		expect(m).toMatchObject({ write: true, ranges: [[50, 60]], watchedSeconds: 10, lastPositionSeconds: 60 });
		expect(m.percentWatched).toBeCloseTo(10 / 60);
	});

	it("infers the span from the previous position at plausible speed only", () => {
		expect(mergeHeartbeat(stored(), { positionSeconds: 20 }, 100, t0 + 10_000).ranges).toEqual([[0, 20]]);
		// A seek forward: 50 s of playhead in 10 s is not playback.
		expect(mergeHeartbeat(stored(), { positionSeconds: 60 }, 100, t0 + 10_000).ranges).toEqual([[0, 10]]);
		// Too long since the last heartbeat.
		expect(mergeHeartbeat(stored(), { positionSeconds: 20 }, 100, t0 + 120_000).ranges).toEqual([[0, 10]]);
	});

	it("throttles writes that add nothing within 5 seconds", () => {
		const quick = mergeHeartbeat(stored(), { positionSeconds: 10.3 }, 100, t0 + 2_000);
		expect(quick.write).toBe(false);
		expect(quick.lastPositionSeconds).toBe(10);
		expect(mergeHeartbeat(stored(), { positionSeconds: 10.3 }, 100, t0 + 6_000).write).toBe(true);
		// New coverage or completion is written at once.
		expect(
			mergeHeartbeat(
				stored(),
				{ positionSeconds: 14, watchedRanges: [{ start: 10, end: 14 }] },
				100,
				t0 + 1_000,
			).write,
		).toBe(true);
		expect(mergeHeartbeat(stored(), { positionSeconds: 10, completed: true }, 100, t0 + 1_000)).toMatchObject(
			{
				write: true,
				completed: true,
			},
		);
	});

	it("completes at 95% and never un-completes", () => {
		const m = mergeHeartbeat(null, { positionSeconds: 96, watchedRanges: [{ start: 0, end: 96 }] }, 100, t0);
		expect(m.completed).toBe(true);
		const again = mergeHeartbeat(
			stored({ completed: true }),
			{ positionSeconds: 1, completed: false },
			100,
			t0 + 10_000,
		);
		expect(again.completed).toBe(true);
	});

	it("leaves percent null while the duration is unknown", () => {
		expect(mergeHeartbeat(null, { positionSeconds: 5 }, null, t0).percentWatched).toBeNull();
	});
});

describe("emoji", () => {
	it("accepts names, single emoji and canonicalises the heart", () => {
		expect(normalizeEmoji("thumbsup")).toBe("👍");
		expect(normalizeEmoji(":fire:")).toBe("🔥");
		expect(normalizeEmoji("❤")).toBe("❤️");
		expect(normalizeEmoji("🦄")).toBe("🦄");
		expect(normalizeEmoji("👍🏽")).toBe("👍🏽");
		expect(normalizeEmoji("👩‍💻")).toBe("👩‍💻");
		expect(normalizeEmoji("🇬🇧")).toBe("🇬🇧");
	});

	it("rejects text, several emoji and digits", () => {
		for (const bad of ["hello", "👍👍", "a", "1", "", "👍 ok"]) expect(normalizeEmoji(bad), bad).toBeNull();
	});
});

describe("QC results", () => {
	it("reads the report badge and names the failing checks", () => {
		expect(
			qcFailure({
				report: {
					summary: "fail",
					checks: [
						{ label: "Loudness", status: "fail", summary: "-9.6 LUFS integrated (target -14.0)" },
						{ label: "Black frames", status: "pass", summary: "None." },
					],
				},
			}),
		).toEqual({ failed: true, summary: "Loudness: -9.6 LUFS integrated (target -14.0)" });
		expect(qcFailure({ report: { summary: "warn", checks: [] } }).failed).toBe(false);
		// A run that errored isn't a failed check.
		expect(qcFailure({ run: { status: "failed" }, status: "failed" }).failed).toBe(false);
		expect(qcFailure({ passed: false, message: "Black frames" })).toEqual({
			failed: true,
			summary: "Black frames",
		});
	});
});

describe("notification text", () => {
	const video = { title: "Launch film", kind: "cut" as const, versionNumber: 3, variant: null };

	it("renders a title and a quoted body", () => {
		expect(videoLabel({ ...video, variant: "Warm" })).toBe("Launch film v3 (Warm)");
		expect(
			renderText({
				type: "mention",
				actorName: "Grace Hopper via Review agent",
				video,
				comment: { text: "  @Ada   check\nthis ", timestampSeconds: 75.4 },
			}),
		).toEqual({
			title: "Grace Hopper via Review agent mentioned you on Launch film v3",
			body: "1:15 · @Ada check this",
		});
		expect(renderText({ type: "qc_failed", actorName: null, video, comment: null }).title).toBe(
			"QC failed on Launch film v3",
		);
	});

	it("links to the desktop app and the web app at the moment", () => {
		expect(notificationLinks("https://kinema.example.com", "acme", "v1", 12.5, "c1")).toEqual({
			app: "kinema://video/v1?t=12.5&comment=c1",
			web: "https://kinema.example.com/t/acme/v/v1?t=12.5&comment=c1",
		});
		expect(notificationLinks(null, "acme", "v1", null, null)).toEqual({
			app: "kinema://video/v1",
			web: "/t/acme/v/v1",
		});
	});
});
