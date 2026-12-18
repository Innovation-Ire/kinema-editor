import { z } from "zod";
import {
	type ClipPlacement,
	type EditOperation,
	type SequenceDocument,
	SequenceDocumentSchema,
} from "../../../shared/editor/schema.ts";
import { applyEdits } from "../../../shared/editor/sequence.ts";
import { convertFrames, rangeDuration } from "../../../shared/editor/time.ts";
import { type Pool, type Row, transaction } from "./db/pool.ts";
import { assertProjectAccess, HostError } from "./db/repository.ts";
import type { MediaRecord } from "./media/contracts.ts";

export type SequenceImportInput = {
	userId: string;
	projectId: string;
	document: SequenceDocument;
	idPrefix: string;
	source: { selectIds: string[] } | { stringoutId: string };
	timelineStart?: number;
	mode: "ripple" | "preserve";
};
export type SequenceImportSnapshot = {
	operations: EditOperation[];
	document: SequenceDocument;
	selections: {
		selectId: string;
		mediaId: string;
		fingerprint: string;
		sourceIn: number;
		sourceOut: number;
		occurrenceId: string;
	}[];
};
/** Resolve verified originals through the host media service, never trust a filename match. */
export type ImportMediaResolver = (
	userId: string,
	projectId: string,
	mediaId: string,
) => Promise<MediaRecord>;
function secondsFrame(value: unknown, rate: { numerator: number; denominator: number }): number {
	const seconds = z.number().finite().nonnegative().parse(value);
	// Existing selects store seconds. Quantize each absolute boundary once to nanoseconds.
	const nanoseconds = Math.round(seconds * 1e9);
	if (!Number.isSafeInteger(nanoseconds))
		throw new HostError("invalid_select", "Select time exceeds accurate conversion range", 400);
	return convertFrames(nanoseconds, { numerator: 1e9, denominator: 1 }, rate);
}
export async function snapshotSequenceImport(
	pool: Pool,
	resolveMedia: ImportMediaResolver,
	input: SequenceImportInput,
): Promise<SequenceImportSnapshot> {
	const prefix = z.string().min(1).max(120).parse(input.idPrefix);
	const document = SequenceDocumentSchema.parse(input.document);
	const rows = await transaction(pool, async (db) => {
		await assertProjectAccess(db, input.userId, input.projectId, "edit");
		if (
			!(await db.query("SELECT user_id FROM host_owner WHERE user_id=$1 FOR SHARE", [input.userId])).rows
				.length
		)
			throw new HostError("forbidden", "Only the host owner can assemble a sequence", 403);
		let selected: Row[];
		if ("selectIds" in input.source) {
			const ids = z.array(z.string().min(1)).min(1).max(1000).parse(input.source.selectIds);
			selected = (
				await db.query(
					`SELECT s.* FROM unnest($1::text[]) WITH ORDINALITY chosen(id,position) JOIN selects s ON s.id=chosen.id JOIN videos v ON v.id=s.video_id WHERE v.project_id=$2 ORDER BY chosen.position`,
					[ids, input.projectId],
				)
			).rows;
			if (selected.length !== ids.length)
				throw new HostError("not_found", "Select is missing or outside this project", 404);
		} else {
			const id = z.string().min(1).parse(input.source.stringoutId);
			const stringout = (
				await db.query("SELECT id FROM stringouts WHERE id=$1 AND project_id=$2 FOR SHARE", [
					id,
					input.projectId,
				])
			).rows[0];
			if (!stringout) throw new HostError("not_found", "Stringout not found in this project", 404);
			selected = (
				await db.query(
					`SELECT s.*,v.project_id AS source_project_id FROM stringout_items i LEFT JOIN selects s ON s.id=i.select_id LEFT JOIN videos v ON v.id=s.video_id WHERE i.stringout_id=$1 ORDER BY i.position`,
					[id],
				)
			).rows;
			if (
				!selected.length ||
				selected.length > 1000 ||
				selected.some((s) => !s.id || s.source_project_id !== input.projectId)
			)
				throw new HostError("invalid_stringout", "Stringout contains missing or out-of-project selects", 400);
		}
		const sources = await db.query(
			"SELECT id,video_id FROM host_media WHERE project_id=$1 AND kind='original' AND status='ready' AND video_id=ANY($2::text[])",
			[input.projectId, selected.map((s) => String(s.video_id))],
		);
		return selected.map((select) => {
			const matches = sources.rows.filter((m) => m.video_id === select.video_id);
			if (matches.length !== 1)
				throw new HostError("ambiguous_original", "Each select must resolve to one verified original", 409);
			return { ...select, media_id: String(matches[0]?.id) } as Row & { media_id: string };
		});
	});
	const records = new Map<string, MediaRecord>();
	for (const id of new Set([...document.clips.map((c) => c.mediaId), ...rows.map((r) => r.media_id)])) {
		const record = await resolveMedia(input.userId, input.projectId, id);
		if (
			record.id !== id ||
			record.projectId !== input.projectId ||
			record.descriptor.id !== id ||
			record.fingerprint !== record.descriptor.fingerprint
		)
			throw new HostError("media_unavailable", "Original identity does not match this project", 403);
		records.set(id, record);
	}
	const picture = document.tracks.find((t) => t.role === "picture");
	const linked = document.tracks.find((t) => t.role === "linked");
	if (!picture) throw new HostError("invalid_sequence", "Picture track is required", 400);
	let cursor = z
		.number()
		.int()
		.nonnegative()
		.max(Number.MAX_SAFE_INTEGER)
		.parse(input.timelineStart ?? Math.max(0, ...document.clips.map((c) => c.timelineStart + c.duration)));
	const operations: EditOperation[] = [];
	const selections: SequenceImportSnapshot["selections"] = [];
	for (const [index, row] of rows.entries()) {
		const record = records.get(row.media_id);
		if (!record || record.projectId !== input.projectId)
			throw new HostError("media_unavailable", "Original outside project", 403);
		const video = record.probe.streams.find((s) => s.kind === "video"),
			audio = record.probe.streams.find((s) => s.kind === "audio");
		if (!video) throw new HostError("invalid_select", "Picture selects require a video stream", 400);
		if (audio && !linked)
			throw new HostError("invalid_sequence", "Source audio requires a linked audio track", 400);
		const sourceIn = secondsFrame(row.start_seconds, record.descriptor.frameRate),
			sourceOut = secondsFrame(row.end_seconds, record.descriptor.frameRate);
		const duration = rangeDuration(sourceIn, sourceOut, record.descriptor.frameRate, document.frameRate);
		const occurrenceId = `${prefix}:${index}:picture`,
			group = audio ? `${prefix}:${index}:linked` : null;
		const clip: ClipPlacement = {
			id: occurrenceId,
			mediaId: record.id,
			fingerprint: record.fingerprint,
			streamIndex: video.index,
			sourceIn,
			sourceOut,
			timelineStart: cursor,
			duration,
			trackId: picture.id,
			linkedGroupId: group,
			gainDb: 0,
		};
		const clips = [clip];
		if (audio && linked)
			clips.push({ ...clip, id: `${prefix}:${index}:audio`, trackId: linked.id, streamIndex: audio.index });
		operations.push({ type: "insert", clips, mode: input.mode });
		selections.push({
			selectId: String(row.id),
			mediaId: record.id,
			fingerprint: record.fingerprint,
			sourceIn,
			sourceOut,
			occurrenceId,
		});
		cursor += duration;
	}
	const snapshot = applyEdits(
		document,
		operations,
		[...records.values()].map((r) => r.descriptor),
	);
	return structuredClone({ operations, document: snapshot, selections });
}
