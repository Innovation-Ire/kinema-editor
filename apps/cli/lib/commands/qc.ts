// `kinema qc`: quality checks. On a local file, the same checks and judging as
// the server's QC container (apps/cli/lib/qc.ts, shared/qc.ts), as an advisory
// pre-flight; on a video id, the server's report (GET /videos/:id/qc), or a new
// run with --run.

import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { FILE_ROLES, type FileRole, VIDEO_KINDS, type VideoKind } from "#shared/contract.ts";
import type { QcProfile } from "#shared/qc.ts";
import type { KinemaApi } from "../api.ts";
import { str } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { UsageError } from "../errors.ts";
import { endStatus, formatCompactDuration, formatPercent, out, status, warn } from "../format.ts";
import { formatQcReport, type LocalQcReport, runLocalQc } from "../qc.ts";

/** The team's QC profile, so local judgements match the server's; undefined (the defaults) if it can't be read. */
export async function qcProfileFor(api: KinemaApi | null): Promise<QcProfile | undefined> {
	if (!api) return undefined;
	try {
		return (await api.getQcProfile()).profile;
	} catch (error) {
		warn(
			`QC: using the default profile; couldn't read the team's (${error instanceof Error ? error.message : error})`,
		);
		return undefined;
	}
}

/** Runs the local checks with progress on stderr. Throws if ffprobe/ffmpeg fail. */
export async function localQc(
	path: string,
	kind: VideoKind,
	profile: QcProfile | undefined,
): Promise<LocalQcReport> {
	const name = basename(path);
	const report = await runLocalQc(path, {
		kind,
		profile,
		onProgress: (seconds, duration) => {
			const done = duration ? `${formatPercent(seconds / duration)}` : formatCompactDuration(seconds);
			status(`qc     ${name}  checking  ${done}`);
		},
	});
	endStatus();
	return report;
}

export async function qc(ctx: Ctx, args: string[]): Promise<void> {
	const [target, ...extra] = args;
	if (!target || extra.length > 0) throw new UsageError("usage: kinema qc <file|videoId> [--run]", "qc");
	const path = resolve(target);
	if (existsSync(path)) {
		if (ctx.values.run === true) throw new UsageError("--run is for a video id (a server-side run)", "qc");
		const kind = (str(ctx.values, "kind") ?? "cut") as VideoKind;
		if (!VIDEO_KINDS.includes(kind))
			throw new UsageError(`--kind must be one of ${VIDEO_KINDS.join(", ")}`, "qc");
		// Signed in: judge with the team's profile. Not signed in: the defaults, with a warning.
		let api: KinemaApi | null = null;
		try {
			api = await ctx.api();
		} catch (error) {
			warn(
				`QC: not signed in, so the default profile applies (${error instanceof Error ? error.message : error})`,
			);
		}
		const report = await localQc(path, kind, await qcProfileFor(api));
		ctx.result(report, () => process.stdout.write(formatQcReport(report)));
		// Advisory, but scripts can branch on it.
		if (report.summary === "fail") process.exitCode = 1;
		return;
	}
	const api = await ctx.api();
	if (ctx.values.run === true) {
		const role = str(ctx.values, "role");
		if (role !== undefined && !(FILE_ROLES as readonly string[]).includes(role)) {
			throw new UsageError(`--role must be ${FILE_ROLES.join(" or ")}`, "qc");
		}
		const res = await api.runQc(target, role ? { role: role as FileRole } : {});
		ctx.result(res, () => {
			out(`QC run ${res.run.id} ${res.run.status} on the ${res.run.role} of ${target}`);
			out(`wait for it: kinema events tail --types video.qc.completed --video ${target} --count 1`);
		});
		return;
	}
	const res = await api.getQc(target);
	ctx.result(res, () => {
		if (res.report)
			process.stdout.write(formatQcReport({ ...res.report, file: `${target} (${res.report.role})` }));
		else out(`no QC report for ${target} yet`);
		if (res.run && res.run.id !== res.report?.runId) {
			out(`latest run ${res.run.id}: ${res.run.status}${res.run.error ? ` (${res.run.error})` : ""}`);
		}
	});
}
