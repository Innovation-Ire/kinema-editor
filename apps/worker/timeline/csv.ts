// CSV for every export (review notes, stringouts, conform maps): RFC 4180
// with CRLF rows, every field quoted and quotes doubled. A cell a spreadsheet
// would run as a formula (starting with = + - @, tab or CR) gets a leading
// apostrophe. The columns are each export's own; this only serialises them.

/** One quoted CSV field, neutralised against formula injection. */
export function csvField(value: string): string {
	const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
	return `"${safe.replaceAll('"', '""')}"`;
}

/** A header row, then the rows, each line ending in CRLF. */
export function toCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
	return `${[header, ...rows].map((row) => row.map(csvField).join(",")).join("\r\n")}\r\n`;
}
