// QC pre-flight: the server's quality checks, run on a local file before it
// is uploaded. Same ffprobe and ffmpeg commands, same parsing and the same
// judging as the QC container (all in shared/qc.ts), so a file that passes
// here passes there, given the same profile. Pass the team's profile from
// GET /api/qc/profile to match exactly; without one the defaults apply.
//
// For the CLI's command layer (owned elsewhere), e.g. `kinema qc <file>`:
//
//   const report = await runLocalQc(path, { kind: "cut", profile });
//   if (json) print(report); else process.stderr.write(formatQcReport(report));
//   exit code: report.summary === "fail" ? 1 : 0
//
// Duration-vs-previous-version and variant checks need the server's context;
// pass `context` to include them, otherwise the duration check only reports.
import {
	buildAnalysisArgs,
	buildProbeArgs,
	createAnalysisParser,
	DEFAULT_QC_PROFILE,
	detectParams,
	judgeQc,
	parseProbe,
	plannedAnalyses,
	QC_CHECK_IDS,
	type QcCheckId,
	type QcContext,
	type QcJudgement,
	type QcMeasurements,
	type QcProfile,
	withStreamIndex,
} from "#shared/qc.ts";
import { formatClock } from "./timecode.ts";

export type LocalQcOptions = {
	/** cut: the full profile; raw: footage, judged lightly (see QcProfile.raw). */
	kind: "cut" | "raw";
	/** The team's profile (GET /api/qc/profile .profile). Defaults to DEFAULT_QC_PROFILE. */
	profile?: QcProfile;
	/** Previous version and variants, for the duration check. */
	context?: Pick<QcContext, "previousVersion" | "variants">;
	/** Defaults to every check (flash only when the profile enables it). */
	checks?: readonly QcCheckId[];
	/** Called with the analysed position in seconds, about once a second of ffmpeg progress. */
	onProgress?: (seconds: number, durationSeconds: number | null) => void;
	ffmpegPath?: string;
	ffprobePath?: string;
};

export type LocalQcReport = QcJudgement & {
	file: string;
	measurements: QcMeasurements;
	elapsedMs: number;
};

async function firstLine(cmd: string[]): Promise<string | null> {
	try {
		const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
		const text = await new Response(proc.stdout).text();
		await proc.exited;
		return text.split("\n")[0]?.trim() || null;
	} catch {
		return null;
	}
}

/** Runs the QC checks on a local file with the local ffmpeg; throws if ffprobe/ffmpeg fail. */
export async function runLocalQc(path: string, options: LocalQcOptions): Promise<LocalQcReport> {
	const started = Date.now();
	const profile = options.profile ?? DEFAULT_QC_PROFILE;
	const ffmpeg = options.ffmpegPath ?? "ffmpeg";
	const ffprobe = options.ffprobePath ?? "ffprobe";
	const checks = options.checks ?? QC_CHECK_IDS.filter((id) => id !== "flash" || profile.flash.enabled);
	const params = detectParams(profile);

	const probeProc = Bun.spawn([ffprobe, ...buildProbeArgs(path)], { stdout: "pipe", stderr: "pipe" });
	const [probeOut, probeErr, probeCode] = await Promise.all([
		new Response(probeProc.stdout).text(),
		new Response(probeProc.stderr).text(),
		probeProc.exited,
	]);
	if (probeCode !== 0) throw new Error(`ffprobe failed on ${path}: ${probeErr.trim()}`);
	const probe = parseProbe(JSON.parse(probeOut));

	const parser = createAnalysisParser(plannedAnalyses(probe, checks), params);
	const args = buildAnalysisArgs(path, probe, checks, params);
	if (args) {
		const proc = Bun.spawn([ffmpeg, ...args], { stdout: "ignore", stderr: "pipe" });
		const decoder = new TextDecoder();
		const tail: string[] = [];
		let buffer = "";
		let lastProgress = 0;
		const take = (line: string) => {
			parser.push(line);
			const t = /pts_time:([\d.]+)/.exec(line);
			if (t && options.onProgress) {
				const seconds = Number(t[1]);
				if (seconds - lastProgress >= 1) {
					lastProgress = seconds;
					options.onProgress(seconds, probe.durationSeconds);
				}
			} else if (!t && !line.includes("lavfi.signalstats")) {
				tail.push(line);
				if (tail.length > 15) tail.shift();
			}
		};
		for await (const chunk of proc.stderr) {
			buffer += decoder.decode(chunk, { stream: true });
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? "";
			for (const line of lines) take(line);
		}
		if (buffer) take(buffer);
		const code = await proc.exited;
		if (code !== 0) throw new Error(`ffmpeg failed on ${path} (${code}): ${tail.join("\n").slice(-800)}`);
	}

	const measurements: QcMeasurements = {
		probe,
		analysis: withStreamIndex(parser.finish(probe.durationSeconds), probe),
		ffmpegVersion: await firstLine([ffmpeg, "-version"]),
	};
	const context: QcContext = {
		kind: options.kind,
		previousVersion: options.context?.previousVersion ?? null,
		variants: options.context?.variants ?? [],
	};
	return {
		...judgeQc(measurements, profile, context),
		file: path,
		measurements,
		elapsedMs: Date.now() - started,
	};
}

const MARK = { pass: "ok  ", warn: "WARN", fail: "FAIL", info: "info", skipped: "skip" } as const;

/** A plain-text report for a terminal: one line per check, then its timestamped events. */
export function formatQcReport(
	report: Pick<LocalQcReport, "summary" | "checks" | "file">,
	maxEvents = 10,
): string {
	const lines = [`QC ${report.summary.toUpperCase()}  ${report.file}`];
	for (const check of report.checks) {
		lines.push(`  ${MARK[check.status]}  ${check.label}: ${check.summary}`);
		for (const event of check.events.slice(0, maxEvents)) {
			const span =
				event.endSeconds == null
					? formatClock(event.startSeconds)
					: `${formatClock(event.startSeconds)}-${formatClock(event.endSeconds)}`;
			lines.push(`          ${span}  ${event.note}`);
		}
		if (check.eventCount > Math.min(check.events.length, maxEvents)) {
			lines.push(`          … ${check.eventCount - Math.min(check.events.length, maxEvents)} more`);
		}
	}
	return `${lines.join("\n")}\n`;
}
