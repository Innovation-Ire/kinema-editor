// Storage: usage and monthly cost (team or one folder's subtree), and
// checksum verification of a stored file.

import { FILE_ROLES } from "#shared/contract.ts";
import type { StorageJob, StorageReport } from "#shared/schemas/storage.ts";
import { str } from "../bodies.ts";
import type { Ctx } from "../context.ts";
import { UsageError } from "../errors.ts";
import { endStatus, formatBytes, formatPercent, formatTable, out, status } from "../format.ts";
import { choice } from "./exports.ts";

const enc = encodeURIComponent;
const usd = (n: number) => `$${n.toFixed(2)}`;

function printReport(r: StorageReport): void {
	const scope = r.scope.folder
		? r.scope.folder.path.map((c) => c.name).join(" / ") || r.scope.folder.name
		: "team";
	out(`${scope}: ${formatBytes(r.totals.bytes)} in ${r.totals.files} files`);
	const rows = [
		...r.byClass.map((c) => [
			`  ${c.storageClass}`,
			formatBytes(c.bytes),
			`${c.files} files`,
			`${usd(c.monthlyCost)}/mo`,
		]),
		...r.byKind.map((k) => [`  ${k.kind}`, formatBytes(k.bytes), `${k.files} files`, ""]),
		...r.byRole.map((k) => [
			`  ${k.role === "source" ? "originals" : "review copies"}`,
			formatBytes(k.bytes),
			`${k.files} files`,
			"",
		]),
	];
	for (const line of formatTable(rows)) out(line);
	const c = r.cost;
	out(
		`cost/month: R2 ${usd(c.r2Monthly)} (${usd(c.r2MonthlyAfterPriceChange)} after the price change; ` +
			`${usd(c.r2MonthlyIfAllStandard)} if all Standard), Mux ${usd(c.muxMonthly)}, total ${usd(c.totalMonthly)}`,
	);
	if (r.folders.length > 0) {
		out("folders:");
		const folders = r.folders.map((f) => [
			`  ${f.folder.id}`,
			formatBytes(f.bytes),
			`IA ${formatBytes(f.infrequentAccessBytes)}`,
			`${usd(f.monthlyCost)}/mo`,
			f.folder.name,
		]);
		for (const line of formatTable(folders)) out(line);
	}
	if (r.pendingJobs > 0) out(`${r.pendingJobs} storage jobs queued or running`);
}

/** `kinema storage [--folder <id>]`. */
export async function storage(ctx: Ctx, args: string[]): Promise<void> {
	if (args.length > 0) throw new UsageError(`unexpected arguments: ${args.join(" ")}`, "storage");
	const folder = str(ctx.values, "folder");
	const api = await ctx.api();
	const res = await api.call<{ storage: StorageReport }>(
		"GET",
		folder ? `/api/folders/${enc(folder)}/storage` : "/api/storage",
	);
	ctx.result(res, () => printReport(res.storage));
}

function jobLine(j: StorageJob): string {
	const progress = j.progress === null ? "" : ` ${formatPercent(j.progress)}`;
	const result = j.result
		? j.result.match === null
			? `, recorded sha256 ${j.result.sha256}`
			: j.result.match
				? ", sha256 matches"
				: `, MISMATCH: stored ${j.result.sha256}, expected ${j.result.expected}`
		: "";
	return `${j.id}  verify ${j.videoId} ${j.role}  ${j.status}${progress}${result}${j.error ? `: ${j.error}` : ""}`;
}

/**
 * `kinema verify <videoId> [--role source|proxy] [--wait]`: re-hash the stored
 * file. Exits 1 when a finished verification doesn't match.
 */
export async function verify(ctx: Ctx, args: string[]): Promise<void> {
	const [videoId, ...extra] = args;
	if (!videoId) throw new UsageError("verify needs a video id", "verify");
	if (extra.length > 0) throw new UsageError(`unexpected arguments: ${extra.join(" ")}`, "verify");
	const role = choice(ctx, "role", FILE_ROLES, "verify") ?? "source";
	const api = await ctx.api();
	let { job } = await api.call<{ job: StorageJob }>(
		"POST",
		`/api/videos/${enc(videoId)}/files/${role}/verify`,
	);
	for (
		let attempt = 1;
		ctx.values.wait === true && (job.status === "queued" || job.status === "running");
		attempt++
	) {
		status(jobLine(job));
		await Bun.sleep(Math.min(1000 * attempt, 10_000));
		job = (await api.call<{ job: StorageJob }>("GET", `/api/storage/jobs/${enc(job.id)}`)).job;
	}
	endStatus();
	ctx.result({ job }, () => out(jobLine(job)));
	if (job.status === "failed" || job.result?.match === false) process.exitCode = 1;
}
