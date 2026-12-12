// Human-readable output for the CLI. Biome forbids console.log, so program
// output goes straight to stdout/stderr. With --json, stdout carries only the
// JSON result (`emitJson`); everything human, progress included, goes to
// stderr.

let statusOpen = false;
let lastPlainStatus = 0;
let human: NodeJS.WriteStream = process.stdout;
let jsonMode = false;

/** --json: human output moves to stderr so stdout is JSON only. */
export function setJsonMode(on: boolean): void {
	jsonMode = on;
	human = on ? process.stderr : process.stdout;
}

export function isJsonMode(): boolean {
	return jsonMode;
}

/** The machine result, on stdout: pretty JSON, or one compact line (`ndjson`) for streams. */
export function emitJson(value: unknown, { ndjson = false } = {}): void {
	endStatus();
	process.stdout.write(`${ndjson ? JSON.stringify(value) : JSON.stringify(value, null, 2)}\n`);
}

export function out(line = ""): void {
	endStatus();
	human.write(`${line}\n`);
}

export function warn(line: string): void {
	endStatus();
	process.stderr.write(`warning: ${line}\n`);
}

/* Without a TTY a status line is printed at most this often. 10 s keeps logs
   short; a program reading progress (Kinema Desktop) sets
   KINEMA_PROGRESS_INTERVAL_MS, 100 ms at the least. */
export function plainStatusInterval(env: NodeJS.ProcessEnv = process.env): number {
	const ms = Number(env.KINEMA_PROGRESS_INTERVAL_MS);
	return Number.isFinite(ms) && ms > 0 ? Math.max(100, ms) : 10_000;
}
const PLAIN_STATUS_INTERVAL = plainStatusInterval();

/** Rewrites the current terminal line (progress); without a TTY, prints a line every KINEMA_PROGRESS_INTERVAL_MS (10 s default). */
export function status(line: string, tty = Boolean(human.isTTY)): void {
	if (!tty) {
		if (performance.now() - lastPlainStatus < PLAIN_STATUS_INTERVAL) return;
		lastPlainStatus = performance.now();
		out(line);
		return;
	}
	human.write(`\r\x1b[2K${line}`);
	statusOpen = true;
}

/** Ends an open `status` line so the next output starts on a fresh line. */
export function endStatus(): void {
	if (!statusOpen) return;
	statusOpen = false;
	human.write("\n");
}

export function formatBytes(bytes: number): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (Math.abs(value) >= 1000 && unit < units.length - 1) {
		value /= 1000;
		unit++;
	}
	return unit === 0 ? `${value} B` : `${value.toFixed(value < 10 ? 2 : 1)} ${units[unit]}`;
}

/** Network-style rate: megabits per second. */
export function formatRate(bytesPerSecond: number): string {
	return `${((bytesPerSecond * 8) / 1e6).toFixed(1)} Mbps`;
}

/** A compact length for progress, ETAs and totals: "6h30m", "1m05s" or "42s". */
export function formatCompactDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return "--";
	const s = Math.round(seconds);
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
	if (m > 0) return `${m}m${String(sec).padStart(2, "0")}s`;
	return `${sec}s`;
}

export function formatPercent(fraction: number): string {
	return `${(Math.min(1, Math.max(0, fraction)) * 100).toFixed(1)}%`;
}

/**
 * Throughput over a sliding window, so the rate and ETA follow the current
 * connection rather than the whole run's average.
 */
export class RateMeter {
	private samples: { at: number; bytes: number }[] = [];
	private total = 0;

	constructor(
		private readonly windowMs = 30_000,
		private readonly now: () => number = () => performance.now(),
	) {
		this.samples.push({ at: this.now(), bytes: 0 });
	}

	add(bytes: number): void {
		this.total += bytes;
		const at = this.now();
		this.samples.push({ at, bytes: this.total });
		while (this.samples.length > 2 && at - (this.samples[1]?.at ?? at) > this.windowMs) this.samples.shift();
	}

	/** Bytes per second since the oldest sample in the window, or 0 before any progress. */
	rate(): number {
		const first = this.samples[0];
		const last = this.samples[this.samples.length - 1];
		if (!first || !last || last.at <= first.at) return 0;
		return ((last.bytes - first.bytes) * 1000) / (last.at - first.at);
	}

	/** Seconds left for `remainingBytes`, or Infinity when the rate is unknown. */
	eta(remainingBytes: number): number {
		const rate = this.rate();
		return rate > 0 ? remainingBytes / rate : Number.POSITIVE_INFINITY;
	}
}

/** Left-aligned columns separated by two spaces; the last column is not padded. */
export function formatTable(rows: string[][]): string[] {
	const widths: number[] = [];
	for (const row of rows) {
		row.forEach((cell, i) => {
			widths[i] = Math.max(widths[i] ?? 0, cell.length);
		});
	}
	return rows.map((row) =>
		row
			.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
			.join("  ")
			.trimEnd(),
	);
}
