import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, media } from "../../../shared/editor/test-fixtures.ts";
import type { Pool, Row } from "./db/pool.ts";
import type { MediaRecord } from "./media/contracts.ts";
import { snapshotSequenceImport } from "./sequence-import.ts";

function setup() {
	const selects: Row[] = [
		{ id: "s1", video_id: "video-A", start_seconds: 1, end_seconds: 3, source_project_id: "p" },
		{ id: "s2", video_id: "video-B", start_seconds: 1, end_seconds: 3, source_project_id: "p" },
	];
	const records: MediaRecord[] = media.map((m) => ({
		id: m.id,
		projectId: "p",
		fingerprint: m.fingerprint,
		filename: m.filename,
		contentType: "video/mp4",
		size: 100,
		path: "/private",
		descriptor: m,
		probe: {
			duration: 100,
			variableFrameRate: false,
			streams: [
				...(m.hasVideo ? [{ index: 0, kind: "video" as const, codec: "h264" }] : []),
				...(m.hasAudio ? [{ index: m.hasVideo ? 1 : 0, kind: "audio" as const, codec: "aac" }] : []),
			],
		},
	}));
	const query = async (sql: string, values: unknown[] = []) => {
		let rows: Row[] = [];
		if (sql.includes("FROM users") || sql.includes("FROM projects") || sql.includes("FROM host_owner"))
			rows = [{ id: "owner" }];
		else if (sql.includes("FROM unnest"))
			rows = (values[0] as string[]).flatMap((id) => selects.filter((s) => s.id === id));
		else if (sql.includes("FROM stringouts")) rows = values[0] === "stringout" ? [{ id: "stringout" }] : [];
		else if (sql.includes("FROM stringout_items"))
			rows = [required(selects[0]), required(selects[1]), required(selects[0])];
		else if (sql.includes("FROM host_media"))
			rows = records.map((m) => ({ id: m.id, video_id: `video-${m.id}` }));
		else if (!["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) throw new Error(sql);
		return { rows, rowCount: rows.length };
	};
	const pool = { query, connect: async () => ({ query, release() {} }), async end() {} } as Pool;
	const resolve = async (_user: string, _project: string, id: string) => {
		const record = records.find((m) => m.id === id);
		if (!record) throw new Error("missing");
		return record;
	};
	const document = fixture();
	document.clips = [];
	return { pool, resolve, document, selects, records };
}
test("stringout A–B–A becomes immutable independent occurrences with linked source audio", async () => {
	const f = setup();
	const result = await snapshotSequenceImport(f.pool, f.resolve, {
		userId: "owner",
		projectId: "p",
		document: f.document,
		idPrefix: "request-1",
		source: { stringoutId: "stringout" },
		mode: "preserve",
	});
	assert.equal(result.operations.length, 3);
	assert.equal(result.document.clips.length, 5);
	assert.deepEqual(
		result.selections.map((s) => [s.mediaId, s.sourceIn, s.sourceOut]),
		[
			["A", 24, 72],
			["B", 30, 90],
			["A", 24, 72],
		],
	);
	assert.equal(new Set(result.selections.map((s) => s.occurrenceId)).size, 3);
	required(f.selects[0]).start_seconds = 50;
	assert.equal(result.selections[0]?.sourceIn, 24);
	assert.equal(f.document.clips.length, 0);
});
test("select IDs preserve caller order, repeat occurrences and snapshot exclusive frame boundaries", async () => {
	const f = setup();
	const result = await snapshotSequenceImport(f.pool, f.resolve, {
		userId: "owner",
		projectId: "p",
		document: f.document,
		idPrefix: "request-2",
		source: { selectIds: ["s2", "s1"] },
		timelineStart: 24,
		mode: "preserve",
	});
	assert.deepEqual(
		result.selections.map((s) => s.mediaId),
		["B", "A"],
	);
	assert.equal(result.document.clips[0]?.timelineStart, 24);
	assert.equal(result.document.clips[1]?.timelineStart, 72);
});
test("missing selects, foreign stringout entries and ambiguous originals fail closed", async () => {
	const input = { userId: "owner", projectId: "p", idPrefix: "req", mode: "preserve" as const };
	let f = setup();
	await assert.rejects(
		snapshotSequenceImport(f.pool, f.resolve, {
			...input,
			document: f.document,
			source: { selectIds: ["missing"] },
		}),
		/missing or outside/,
	);
	f = setup();
	required(f.selects[1]).source_project_id = "outside";
	await assert.rejects(
		snapshotSequenceImport(f.pool, f.resolve, {
			...input,
			document: f.document,
			source: { stringoutId: "stringout" },
		}),
		/out-of-project/,
	);
	f = setup();
	f.records.push({ ...required(f.records[0]) });
	await assert.rejects(
		snapshotSequenceImport(f.pool, f.resolve, {
			...input,
			document: f.document,
			source: { selectIds: ["s1"] },
		}),
		/one verified original/,
	);
});

function required<T>(value: T | undefined): T {
	assert.ok(value);
	return value;
}
