// Adapted from pingdotgg/lawn (MIT)
// Exports a video's comment threads as CSV: one row per comment, replies
// under their thread, timecodes in the video's frame rate. Spreadsheets
// read a timecode like 00:31:12 as a time of day, so a plain Seconds
// column carries the same moment as a number.

import type { Comment } from "#shared/contract.ts";
import { formatTimecode } from "#shared/timecode.ts";

export type CsvCommentThread = { comment: Comment; replies: Comment[] };

function escapeCsvCell(value: string) {
	// A leading =, +, - or @ makes spreadsheets evaluate the cell as a formula.
	const spreadsheetSafeValue = /^\s*[=+\-@]/.test(value) ? `'${value}` : value;
	return `"${spreadsheetSafeValue.replaceAll('"', '""')}"`;
}

export function buildCommentsCsv(threads: CsvCommentThread[], frameRate: number | null, withHours: boolean) {
	const rows = threads.flatMap(({ comment, replies }) => [
		{ comment, text: comment.text, status: comment.resolved ? "Resolved" : "Open" },
		...replies.map((reply) => ({ comment: reply, text: `Reply: ${reply.text}`, status: "" })),
	]);

	return [
		"Timecode,Seconds,Author,Comment,Status",
		...rows.map(({ comment, text, status }) =>
			[
				escapeCsvCell(formatTimecode(comment.timestampSeconds, frameRate, withHours)),
				// Unquoted, so it imports as a number. Milliseconds are finer than a frame.
				Number(comment.timestampSeconds.toFixed(3)).toString(),
				escapeCsvCell(comment.author.name),
				escapeCsvCell(text),
				escapeCsvCell(status),
			].join(","),
		),
	].join("\r\n");
}

export function buildCommentsCsvFilename(videoTitle: string) {
	const slug = videoTitle
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80)
		.replace(/-+$/g, "");

	return `${slug || "video"}-comments.csv`;
}

export function downloadTextFile(text: string, filename: string, type = "text/csv;charset=utf-8") {
	const url = URL.createObjectURL(new Blob([text], { type }));
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = filename;
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
