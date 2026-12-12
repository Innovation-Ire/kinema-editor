// kinema: Kinema from the shell. Reviews, folders, media and automation over
// the API (v2; with an API key or Cloudflare Access), and the Mac uploader: a
// 1080p review copy made with VideoToolbox goes up first so review can start,
// then the original, resumably. See apps/cli/README.md and apps/cli/AGENTS.md.

import { existsSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	FILE_ROLES,
	type FileRole,
	MAX_PUT_UPLOAD_BYTES,
	RESOLUTION_TIERS,
	type ResolutionTier,
	VIDEO_KINDS,
	type Video,
	type VideoKind,
} from "#shared/contract.ts";
import type { QcProfile } from "#shared/qc.ts";
import { type KinemaApi, normalizeServer } from "./lib/api.ts";
import { str, type Values } from "./lib/bodies.ts";
import { type CameraRead, describeCamera, type FfprobeTagsJson, readCamera } from "./lib/camera.ts";
import {
	apiCommand,
	batch,
	events,
	keys,
	login,
	logout,
	mcpConfig,
	webhooks,
	whoami,
} from "./lib/commands/account.ts";
import {
	comment,
	comments,
	find,
	link,
	ls,
	mkdir,
	mv,
	pick,
	rm,
	setResolved,
	statusSet,
	variant,
	versionLabel,
	versions,
	video,
} from "./lib/commands/browse.ts";
import { conform } from "./lib/commands/conform.ts";
import { clip, timeline } from "./lib/commands/exports.ts";
import { download, frame, frames, transcript } from "./lib/commands/media.ts";
import { localQc, qc, qcProfileFor } from "./lib/commands/qc.ts";
import { collection, selects, stringout } from "./lib/commands/selects.ts";
import { indexCommand, shots } from "./lib/commands/shots.ts";
import { inbox, react, seen } from "./lib/commands/social.ts";
import { storage, verify } from "./lib/commands/storage.ts";
import { type Ctx, createContext } from "./lib/context.ts";
import { describeError, EXIT, UsageError } from "./lib/errors.ts";
import {
	emitJson,
	endStatus,
	formatBytes,
	formatCompactDuration,
	formatPercent,
	formatRate,
	out,
	setJsonMode,
	status,
	warn,
} from "./lib/format.ts";
import { COMMANDS, commandHelp, overview, RECIPES } from "./lib/help.ts";
import {
	chooseLut,
	deleteCachedProxy,
	detectLog,
	displaySize,
	type FfprobeJson,
	makeProxy,
	parseProbe,
	probeJson,
} from "./lib/proxy.ts";
import { formatQcReport } from "./lib/qc.ts";
import {
	installDefaultLut,
	isDone,
	listStates,
	loadConfig,
	loadState,
	lutsDir,
	rolesToUpload,
	saveState,
	stateIdFor,
	statePath,
	type UploadState,
} from "./lib/state.ts";
import { putWhole, type RoleFile, uploadRole } from "./lib/upload.ts";
import { versionInfo, versionLine } from "./lib/version.ts";

/** Keeps the Mac awake (idle sleep) until this process exits. */
function keepAwake(): void {
	try {
		Bun.spawn(["caffeinate", "-i", "-w", String(process.pid)], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		}).unref();
	} catch {
		warn("caffeinate is not available; the computer may sleep during the upload");
	}
}

function fileStat(path: string): { sizeBytes: number; mtimeMs: number } {
	const st = statSync(path);
	if (!st.isFile()) throw new UsageError(`not a file: ${path}`);
	return { sizeBytes: st.size, mtimeMs: st.mtimeMs };
}

// ---------------------------------------------------------------------------
// Creating the video: a new one, a new version of a stack, or a variant

type VideoSpec = {
	folderId: string;
	kind: VideoKind;
	title: string;
	/** null: the server's default (a version or variant takes its stack's tier). */
	tier: ResolutionTier | null;
	versionOf: string | null;
	variantOf: string | null;
	variant: string | null;
};

async function createVideoFor(api: KinemaApi, spec: VideoSpec, idempotencyKey?: string): Promise<Video> {
	const opts = { idempotencyKey };
	const tier = spec.tier ? { resolutionTier: spec.tier } : {};
	if (spec.variantOf) {
		const body = { variant: spec.variant ?? "", title: spec.title, ...tier };
		return (await api.createVariant(spec.variantOf, body, opts)).video;
	}
	if (spec.versionOf) {
		const body = { title: spec.title, ...tier, ...(spec.variant ? { variant: spec.variant } : {}) };
		return (await api.createVersion(spec.versionOf, body, opts)).video;
	}
	const body = {
		folderId: spec.folderId,
		kind: spec.kind,
		title: spec.title,
		...tier,
		...(spec.variant ? { variant: spec.variant } : {}),
	};
	return (await api.createVideo(body, opts)).video;
}

/**
 * The video to create, from --folder, --kind, --tier, --title, --version-of,
 * --variant-of and --variant. A version or variant goes into its stack's
 * folder and takes the base video's title unless --title says otherwise.
 */
async function videoSpec(ctx: Ctx, command: string, defaultTitle: string | null): Promise<VideoSpec> {
	const values = ctx.values;
	const versionOf = str(values, "version-of") ?? null;
	const variantOf = str(values, "variant-of") ?? null;
	const variantName = str(values, "variant")?.trim() || null;
	if (versionOf && variantOf) throw new UsageError("use one of --version-of and --variant-of", command);
	if (variantOf && !variantName) throw new UsageError("--variant-of needs --variant <name>", command);
	const kindFlag = str(values, "kind") as VideoKind | undefined;
	if (kindFlag !== undefined && !VIDEO_KINDS.includes(kindFlag)) {
		throw new UsageError(`--kind must be one of ${VIDEO_KINDS.join(", ")}`, command);
	}
	const tierFlag = str(values, "tier") as ResolutionTier | undefined;
	if (tierFlag !== undefined && !RESOLUTION_TIERS.includes(tierFlag)) {
		throw new UsageError(`--tier must be one of ${RESOLUTION_TIERS.join(", ")}`, command);
	}
	const titleFlag = str(values, "title")?.trim() || null;
	const base = versionOf ?? variantOf;
	if (base) {
		if (kindFlag === "raw") throw new UsageError("only cuts have versions and variants", command);
		const { video } = await (await ctx.api()).getVideo(base);
		if (video.kind !== "cut")
			throw new UsageError(`${base} is a raw clip; only cuts have versions and variants`, command);
		return {
			folderId: video.folderId,
			kind: "cut",
			title: titleFlag ?? video.title,
			tier: tierFlag ?? null,
			versionOf,
			variantOf,
			variant: variantName,
		};
	}
	const folderId = folderFlag(ctx, command);
	const kind = kindFlag ?? "raw";
	const title = titleFlag ?? defaultTitle;
	if (!title) throw new UsageError("--title is required", command);
	return {
		folderId,
		kind,
		title,
		tier: tierFlag ?? (kind === "cut" ? "2160p" : "1080p"),
		versionOf: null,
		variantOf: null,
		variant: variantName,
	};
}

/** --folder (or the old --project, which still works and warns). */
function folderFlag(ctx: Ctx, command: string): string {
	const project = str(ctx.values, "project");
	if (project !== undefined) warn("--project is now --folder; --project still works for now");
	const folder = str(ctx.values, "folder") ?? project;
	if (!folder) {
		throw new UsageError(
			"--folder <folderId> is required (or --version-of / --variant-of <videoId>)",
			command,
		);
	}
	return folder;
}

// ---------------------------------------------------------------------------
// The upload pipeline, shared by `upload` and `resume`

async function ensureVideo(api: KinemaApi, state: UploadState): Promise<string> {
	if (state.videoId) return state.videoId;
	// Saved before the request: if this run dies before the id is saved, the
	// next one replays the same create and gets the same video back.
	if (!state.createKey) {
		state.createKey = crypto.randomUUID();
		saveState(state);
	}
	const video = await createVideoFor(
		api,
		{
			folderId: state.projectId,
			kind: state.kind,
			title: state.title,
			tier: state.resolutionTier,
			versionOf: state.versionOf,
			variantOf: state.variantOf ?? null,
			variant: state.variant ?? null,
		},
		state.createKey,
	);
	state.videoId = video.id;
	saveState(state);
	out(
		`created ${state.kind} video ${video.id} "${video.title}" (${versionLabel(video)}, ${video.resolutionTier})`,
	);
	return video.id;
}

const cameraReads = new Map<string, CameraRead>();

/**
 * A source file's camera metadata (its Sony sidecar plus ffprobe's tags; see
 * apps/cli/lib/camera.ts), read once per run and logged once. Sent with both the
 * review copy and the original, so a conform map has the source timecode as
 * soon as the review copy is up.
 */
function sourceCamera(path: string, json: unknown): CameraRead {
	const cached = cameraReads.get(path);
	if (cached) return cached;
	let read: CameraRead;
	try {
		read = readCamera(path, json as FfprobeTagsJson | null);
	} catch (error) {
		read = { camera: null, from: [], notes: [`couldn't read camera metadata (${error})`] };
	}
	cameraReads.set(path, read);
	out(`camera ${basename(path)}  ${describeCamera(read)}`);
	for (const note of read.notes) warn(`${basename(path)}: ${note}`);
	return read;
}

/** `background`: encoding while another file uploads, so it draws no progress line of its own. */
async function prepareProxy(state: UploadState, background = false): Promise<RoleFile> {
	const source = state.source.path;
	const name = basename(source);
	const json = await probeJson(source);
	const info = parseProbe(json as FfprobeJson);
	const { camera } = sourceCamera(source, json);
	const log = detectLog(source, info);
	const defaultLut = loadConfig().lut ?? null;
	const forced = state.forceLut === true && state.lut !== null && state.noLut !== true;
	const { lut, origin } = forced
		? { lut: state.lut, origin: "flag" as const }
		: chooseLut({
				log,
				flag: state.lut,
				noLut: state.noLut === true,
				defaultLut,
				lutsDir: lutsDir(),
			});
	if (lut && forced && !log.isLog) {
		out(`${name}: applying ${basename(lut)} (--force-lut; not detected as log)`);
	} else if (lut) {
		const why = origin === "gamut" ? " (S-Gamut3 clip)" : origin === "default" ? " (default LUT)" : "";
		out(`${name}: log footage (${log.reason}); applying ${basename(lut)}${why}`);
	} else if (log.isLog && state.noLut) {
		out(`${name}: log footage (${log.reason}); no LUT (--no-lut)`);
	} else if (log.isLog) {
		const missing = defaultLut ? ` The default LUT ${defaultLut} is missing.` : "";
		warn(
			`${name} is log footage (${log.reason}); the review copy will look flat.${missing} ` +
				`Run kinema lut set <file.cube> or pass --lut` +
				`${log.suggestedLut ? ` (the camera names ${log.suggestedLut})` : ""}.`,
		);
	} else if (state.lut) {
		warn(
			`${name} was not detected as log footage; not applying ${basename(state.lut)} (--force-lut applies it anyway)`,
		);
	}
	const startedAt = performance.now();
	const proxy = await makeProxy({
		source,
		info,
		lut,
		timecode: camera?.startTimecode ?? null,
		onProgress: (fraction, speed) => {
			if (background) return;
			const elapsed = (performance.now() - startedAt) / 1000;
			const eta = fraction > 0 ? (elapsed / fraction) * (1 - fraction) : Number.POSITIVE_INFINITY;
			status(
				`proxy  ${name}  making review copy  ${formatPercent(fraction)}` +
					`${speed ? `  ${speed.toFixed(1)}x` : ""}  ETA ${formatCompactDuration(eta)}`,
			);
		},
	});
	if (proxy.cached) {
		out(`proxy  ${name}  review copy cached (${formatBytes(proxy.sizeBytes)})`);
	} else {
		if (!background) endStatus();
		const seconds = (performance.now() - startedAt) / 1000;
		const rate = info.durationSeconds > 0 ? formatRate(proxy.sizeBytes / info.durationSeconds) : "?";
		out(
			`proxy  ${name}  review copy ${formatBytes(proxy.sizeBytes)} (${rate}) in ${formatCompactDuration(seconds)}`,
		);
	}
	const stem = basename(source, extname(source));
	return {
		path: proxy.path,
		filename: `${stem}_review.mp4`,
		sizeBytes: proxy.sizeBytes,
		mtimeMs: proxy.mtimeMs,
		size: await probedSize(proxy.path),
		camera,
	};
}

/** A file's displayed pixel size for the upload's start request; null (with a warning) if ffprobe fails. */
async function probedSize(path: string): Promise<{ width: number; height: number } | null> {
	return (await probed(path)).size;
}

/** One ffprobe of `path`: its displayed size and its raw JSON (null, with a warning, if ffprobe fails). */
async function probed(
	path: string,
): Promise<{ size: { width: number; height: number } | null; json: unknown }> {
	try {
		const json = await probeJson(path);
		return { size: displaySize(parseProbe(json as FfprobeJson)), json };
	} catch (error) {
		warn(`couldn't probe ${basename(path)}; uploading without its size (${error})`);
		return { size: null, json: null };
	}
}

async function sourceFile(state: UploadState): Promise<RoleFile> {
	const { path } = state.source;
	if (!existsSync(path)) throw new Error(`${path} not found (is the drive connected?)`);
	const now = fileStat(path);
	if (now.sizeBytes !== state.source.sizeBytes || now.mtimeMs !== state.source.mtimeMs) {
		throw new Error(`${path} changed since its upload began; remove ${statePath(state.id)} to start over`);
	}
	const { size, json } = await probed(path);
	return { path, filename: basename(path), ...now, size, camera: sourceCamera(path, json).camera };
}

/** Prints the local QC summary; never blocks the upload (--no-qc skips it). */
async function preflightQc(path: string, profile: QcProfile | undefined): Promise<void> {
	try {
		const report = await localQc(path, "cut", profile);
		for (const line of formatQcReport(report).trimEnd().split("\n")) out(line);
		if (report.summary !== "pass") out("qc     advisory only; uploading anyway (--no-qc skips this check)");
	} catch (error) {
		warn(
			`QC pre-flight skipped for ${basename(path)}: ${error instanceof Error ? error.message.split("\n")[0] : error}`,
		);
	}
}

/**
 * Review copies of every file first, so review can start; then the originals.
 * The review copies are pipelined: the next file's copy encodes (CPU) while
 * this one uploads (network), so a batch's uplink isn't idle during encodes.
 */
async function runUploads(ctx: Ctx, states: UploadState[]): Promise<void> {
	keepAwake();
	const needsProxy = states.filter((s) => rolesToUpload(s).includes("proxy"));
	const encodes = new Map<UploadState, Promise<RoleFile>>();
	const encode = (state: UploadState | undefined, background: boolean) => {
		if (!state || encodes.has(state)) return;
		const p = prepareProxy(state, background);
		// Awaited in its turn; until then a failure must not surface as an unhandled rejection.
		p.catch(() => undefined);
		encodes.set(state, p);
	};
	for (const state of states) {
		const api = await ctx.apiFor(state.server);
		if (rolesToUpload(state).includes("proxy")) {
			encode(state, false);
			const proxy = await (encodes.get(state) as Promise<RoleFile>);
			await ensureVideo(api, state);
			encode(needsProxy[needsProxy.indexOf(state) + 1], true);
			await uploadRole(api, state, "proxy", proxy);
			out(`proxy  ${basename(state.source.path)}  uploaded; review can start (video ${state.videoId})`);
		} else {
			await ensureVideo(api, state);
		}
	}
	const profiles = new Map<string, Promise<QcProfile | undefined>>();
	for (const state of states) {
		const api = await ctx.apiFor(state.server);
		if (rolesToUpload(state).includes("source")) {
			const file = await sourceFile(state);
			// Advisory QC on a cut's original before it goes up (not on one already under way).
			if (state.kind === "cut" && !state.uploads.source && ctx.values["no-qc"] !== true) {
				if (!profiles.has(state.server)) profiles.set(state.server, qcProfileFor(api));
				await preflightQc(state.source.path, await profiles.get(state.server));
			}
			await uploadRole(api, state, "source", file);
		}
		const proxyPath = state.uploads.proxy?.path;
		if (proxyPath && isDone(state)) deleteCachedProxy(proxyPath);
		out(`done   ${basename(state.source.path)}  original uploaded (video ${state.videoId})`);
	}
}

// ---------------------------------------------------------------------------
// Commands

function uploadSummary(state: UploadState) {
	return {
		id: state.id,
		file: state.source.path,
		title: state.title,
		kind: state.kind,
		folderId: state.projectId,
		versionOf: state.versionOf,
		variantOf: state.variantOf ?? null,
		variant: state.variant ?? null,
		server: state.server,
		videoId: state.videoId,
		done: isDone(state),
		proxy: roleProgress(state, "proxy"),
		source: roleProgress(state, "source"),
		stateFile: statePath(state.id),
	};
}

/** --lut, --no-lut and --force-lut, checked. */
function lutFlags(ctx: Ctx, command: string): { lut: string | null; noLut: boolean; forceLut: boolean } {
	const lutFlag = str(ctx.values, "lut");
	const lut = lutFlag ? resolve(lutFlag) : null;
	if (lut && !existsSync(lut)) throw new UsageError(`LUT not found: ${lut}`, command);
	if (lut && extname(lut).toLowerCase() !== ".cube")
		throw new UsageError("--lut must be a .cube file", command);
	const noLut = ctx.values["no-lut"] === true;
	if (lut && noLut) throw new UsageError("--lut and --no-lut cannot be combined", command);
	const forceLut = ctx.values["force-lut"] === true;
	if (forceLut && noLut) throw new UsageError("--force-lut and --no-lut cannot be combined", command);
	return { lut, noLut, forceLut };
}

async function upload(ctx: Ctx, positionals: string[]): Promise<void> {
	const values = ctx.values;
	if (positionals.length === 0) throw new UsageError("upload needs at least one file", "upload");
	const single = positionals.length === 1;
	for (const flag of ["title", "version-of", "variant-of", "variant"]) {
		if (!single && str(values, flag) !== undefined) {
			throw new UsageError(`--${flag} applies to a single file`, "upload");
		}
	}
	const { lut, noLut, forceLut } = lutFlags(ctx, "upload");
	if (forceLut && !lut) throw new UsageError("--force-lut needs --lut <file.cube>", "upload");
	const withProxy = values["no-proxy"] !== true;
	const first = positionals[0] as string;
	const spec = await videoSpec(ctx, "upload", basename(first, extname(first)));

	const api = await ctx.api();
	const { server } = api;
	const { user } = await api.whoami();
	out(`signed in to ${server} as ${user.email}`);

	const states: UploadState[] = [];
	const skipped: UploadState[] = [];
	for (const file of positionals.map((p) => resolve(p))) {
		if (!existsSync(file)) throw new UsageError(`file not found: ${file}`);
		const { sizeBytes, mtimeMs } = fileStat(file);
		const id = stateIdFor(file, sizeBytes, mtimeMs);
		const existing = loadState(id);
		if (existing) {
			if (existing.server !== server || existing.projectId !== spec.folderId) {
				throw new UsageError(
					`${basename(file)} is already being uploaded to folder ${existing.projectId} on ${existing.server}; ` +
						`run kinema resume, or remove ${statePath(id)} to start over`,
				);
			}
			if (isDone(existing)) {
				out(`skip   ${basename(file)}  already uploaded (video ${existing.videoId})`);
				skipped.push(existing);
				continue;
			}
			out(`resume ${basename(file)}  continuing the earlier upload`);
			states.push(existing);
			continue;
		}
		const state: UploadState = {
			version: 1,
			id,
			server,
			projectId: spec.folderId,
			kind: spec.kind,
			title: single ? spec.title : basename(file, extname(file)),
			resolutionTier: spec.tier,
			versionOf: spec.versionOf,
			variantOf: spec.variantOf,
			variant: spec.variant,
			videoId: null,
			source: { path: file, sizeBytes, mtimeMs },
			withProxy,
			lut,
			noLut,
			forceLut,
			uploads: {},
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		saveState(state);
		states.push(state);
	}
	await runUploads(ctx, states);
	ctx.result({ uploads: [...skipped, ...states].map(uploadSummary) }, () => undefined);
}

async function resumeCommand(ctx: Ctx, positionals: string[]): Promise<void> {
	const only = new Set(positionals.map((p) => resolve(p)));
	const states = listStates().filter((s) => !isDone(s) && (only.size === 0 || only.has(s.source.path)));
	const missing = [...only].filter((p) => !states.some((s) => s.source.path === p));
	if (missing.length > 0) warn(`no unfinished upload for ${missing.join(", ")}`);

	// --force-lut [--lut x]: for named files whose camera left no sidecar, so log isn't detected.
	const { lut, forceLut } = lutFlags(ctx, "resume");
	if (lut && !forceLut) throw new UsageError("on resume, --lut goes with --force-lut", "resume");
	if (forceLut) {
		if (only.size === 0) throw new UsageError("--force-lut applies to the files you name", "resume");
		for (const state of states) {
			const chosen = lut ?? state.lut;
			if (!chosen)
				throw new UsageError(`${basename(state.source.path)} has no LUT; pass --lut <file.cube>`, "resume");
			if (state.uploads.proxy?.completed) {
				warn(
					`${basename(state.source.path)}: its review copy is already uploaded; --force-lut changes nothing`,
				);
			}
			Object.assign(state, { lut: chosen, forceLut: true, noLut: false });
			saveState(state);
		}
	}
	// --server: continue on another host of the same Kinema (e.g. the API host with a key).
	const flagServer = str(ctx.values, "server");
	if (flagServer) {
		const server = normalizeServer(flagServer);
		for (const state of states.filter((s) => s.server !== server)) {
			warn(`${basename(state.source.path)}: continuing on ${server} (was ${state.server})`);
			state.server = server;
			saveState(state);
		}
	}
	if (states.length === 0) {
		ctx.result({ uploads: [] }, () => out("nothing to resume"));
		return;
	}
	out(`resuming ${states.length} upload${states.length === 1 ? "" : "s"}`);
	await runUploads(ctx, states);
	ctx.result({ uploads: states.map(uploadSummary) }, () => undefined);
}

function roleProgress(state: UploadState, role: "proxy" | "source"): string {
	if (role === "proxy" && !state.withProxy) return "skipped";
	const upload = state.uploads[role];
	if (!upload) return "not started";
	if (upload.completed) return `done (${formatBytes(upload.sizeBytes)})`;
	const parts = Object.keys(upload.etags).length;
	const bytes = Math.min(upload.sizeBytes, parts * upload.partSizeBytes);
	return `${parts}/${upload.partCount} parts, ${formatPercent(bytes / upload.sizeBytes)} of ${formatBytes(upload.sizeBytes)}`;
}

async function statusCommand(ctx: Ctx): Promise<void> {
	const states = listStates();
	const rows: (ReturnType<typeof uploadSummary> & {
		serverStatus: string | null;
		serverError: string | null;
	})[] = [];
	for (const state of states) {
		let serverStatus: string | null = null;
		let serverError: string | null = null;
		if (state.videoId) {
			try {
				const api = await ctx.apiFor(state.server);
				serverStatus = (await api.getVideo(state.videoId, { retry: false })).video.status;
			} catch (error) {
				serverError = error instanceof Error ? error.message : String(error);
			}
		}
		rows.push({ ...uploadSummary(state), serverStatus, serverError });
	}
	ctx.result({ uploads: rows }, () => {
		if (states.length === 0) {
			out("no uploads");
			return;
		}
		for (const [i, state] of states.entries()) {
			const row = rows[i];
			const remote = row?.serverStatus
				? `, server: ${row.serverStatus}`
				: row?.serverError
					? `, server: unavailable (${row.serverError})`
					: "";
			out(
				`${isDone(state) ? "done   " : "pending"} ${state.title}  (${state.kind}, ${state.resolutionTier ?? "stack tier"})`,
			);
			out(`        file    ${state.source.path}`);
			out(`        video   ${state.videoId ?? "not created yet"}${remote}`);
			out(`        folder  ${state.projectId} on ${state.server}`);
			out(`        proxy   ${roleProgress(state, "proxy")}`);
			out(`        source  ${roleProgress(state, "source")}`);
			out(`        state   ${statePath(state.id)}`);
		}
		if (states.some((s) => !isDone(s))) out("\nrun `kinema resume` to continue pending uploads");
	});
}

/** `kinema put <file>`: a file of up to 100 MiB, as it is, in one request (no review copy, nothing to resume). */
async function put(ctx: Ctx, positionals: string[]): Promise<void> {
	const [file, ...extra] = positionals;
	if (!file || extra.length > 0) throw new UsageError("put takes one file", "put");
	const path = resolve(file);
	if (!existsSync(path)) throw new UsageError(`file not found: ${path}`, "put");
	const { sizeBytes } = fileStat(path);
	if (sizeBytes > MAX_PUT_UPLOAD_BYTES) {
		throw new UsageError(
			`${basename(path)} is ${formatBytes(sizeBytes)}; put takes up to ${formatBytes(MAX_PUT_UPLOAD_BYTES)}. Use kinema upload`,
			"put",
		);
	}
	const role = roleFlag(ctx, "put");
	const api = await ctx.api();
	const existingId = str(ctx.values, "video");
	const videoId =
		existingId ?? (await createVideoFor(api, await videoSpec(ctx, "put", basename(path, extname(path))))).id;
	if (!existingId) out(`created video ${videoId}`);
	// Camera metadata when it is a clip ffprobe can read; anything else goes without.
	const json = await probeJson(path).catch(() => null);
	const { camera } = sourceCamera(path, json);
	const res = await putWhole(api, videoId, role, { path, filename: basename(path), sizeBytes, camera });
	ctx.result(res, () => out(`${res.video.title} (${videoId}): ${role} uploaded; ${res.video.status}`));
}

function roleFlag(ctx: Ctx, command: string): FileRole {
	const role = str(ctx.values, "role") ?? "source";
	if (!(FILE_ROLES as readonly string[]).includes(role)) {
		throw new UsageError(`--role must be ${FILE_ROLES.join(" or ")}`, command);
	}
	return role as FileRole;
}

/** `kinema import <url>`: Kinema fetches the file itself (server-side), into a new or existing video. */
async function importCommand(ctx: Ctx, positionals: string[]): Promise<void> {
	const [url, ...extra] = positionals;
	if (!url || extra.length > 0) throw new UsageError("import takes one https URL", "import");
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new UsageError(`not a URL: ${url}`, "import");
	}
	if (parsed.protocol !== "https:") throw new UsageError("import needs a public https URL", "import");
	const filename = decodeURIComponent(parsed.pathname.split("/").pop() ?? "") || undefined;
	const sha256 = str(ctx.values, "sha256");
	const role = roleFlag(ctx, "import");
	const api = await ctx.api();
	const existingId = str(ctx.values, "video");
	const videoId =
		existingId ??
		(
			await createVideoFor(
				api,
				await videoSpec(ctx, "import", filename ? basename(filename, extname(filename)) : null),
			)
		).id;
	const { video } = await api.importFile(videoId, role, {
		url,
		...(filename ? { filename } : {}),
		...(sha256 ? { sha256 } : {}),
	});
	ctx.result({ video }, () => {
		out(
			`importing ${parsed.origin}${parsed.pathname} into "${video.title}" (${video.id}); Kinema fetches it`,
		);
		out(`wait for it: kinema events tail --types video.ready,video.failed --video ${video.id} --count 1`);
	});
}

function lutCommand(ctx: Ctx, positionals: string[]): void {
	const [sub, file, ...extra] = positionals;
	if (sub === undefined) {
		const current = loadConfig().lut ?? null;
		const missing = current !== null && !existsSync(current);
		ctx.result({ lut: current, missing }, () => {
			if (!current) {
				out("no default LUT; log footage gets a flat review copy. Set one with kinema lut set <file.cube>");
			} else if (missing) {
				warn(`default LUT ${current} is missing; run kinema lut set <file.cube> again`);
			} else {
				out(`default LUT: ${current}`);
			}
		});
		return;
	}
	if (sub !== "set" || !file || extra.length > 0)
		throw new UsageError("usage: kinema lut [set <file.cube>]", "lut");
	let installed: string;
	try {
		installed = installDefaultLut(file);
	} catch (error) {
		throw new UsageError(error instanceof Error ? error.message : String(error), "lut");
	}
	ctx.result({ lut: installed, missing: false }, () =>
		out(`default LUT: ${installed} (applied to the review copy of log footage; --no-lut to skip)`),
	);
}

type Handler = (ctx: Ctx, args: string[]) => Promise<void> | void;

const HANDLERS: Record<string, Handler> = {
	login: (ctx) => login(ctx),
	logout: (ctx) => logout(ctx),
	whoami: (ctx) => whoami(ctx),
	ls,
	find,
	video,
	versions,
	comments,
	comment,
	resolve: (ctx, args) => setResolved(ctx, args, true),
	reopen: (ctx, args) => setResolved(ctx, args, false),
	"status-set": statusSet,
	pick,
	variant,
	mkdir,
	mv,
	rm,
	link,
	frame,
	frames,
	transcript,
	download,
	qc,
	selects,
	stringout,
	collection,
	shots,
	index: indexCommand,
	clip,
	timeline,
	conform,
	inbox,
	react,
	seen,
	storage,
	verify,
	upload,
	put,
	import: importCommand,
	resume: resumeCommand,
	status: (ctx) => statusCommand(ctx),
	lut: lutCommand,
	events,
	keys,
	webhooks,
	api: apiCommand,
	batch,
	"mcp-config": (ctx) => mcpConfig(ctx),
};

const OPTIONS = {
	json: { type: "boolean" },
	server: { type: "string" },
	local: { type: "boolean" },
	/** Ignored (the team is implicit in API v2); accepted so old scripts keep working. */
	team: { type: "string" },
	help: { type: "boolean", short: "h" },
	version: { type: "boolean", short: "v" },
	// lists
	limit: { type: "string" },
	cursor: { type: "string" },
	all: { type: "boolean" },
	// upload, put, import
	/** The old name of --folder for upload; still accepted, with a warning. */
	project: { type: "string" },
	kind: { type: "string" },
	title: { type: "string" },
	tier: { type: "string" },
	"version-of": { type: "string" },
	"variant-of": { type: "string" },
	variant: { type: "string" },
	lut: { type: "string" },
	"no-lut": { type: "boolean" },
	"force-lut": { type: "boolean" },
	"no-proxy": { type: "boolean" },
	"no-qc": { type: "boolean" },
	run: { type: "boolean" },
	sha256: { type: "string" },
	// login
	key: { type: "boolean" },
	// review and organise
	open: { type: "boolean" },
	"mentions-me": { type: "boolean" },
	stack: { type: "string" },
	at: { type: "string" },
	to: { type: "string" },
	annotation: { type: "string" },
	"reply-to": { type: "string" },
	parent: { type: "string" },
	yes: { type: "boolean", short: "y" },
	"dry-run": { type: "boolean" },
	"all-versions": { type: "boolean" },
	replace: { type: "boolean" },
	"if-match": { type: "string" },
	// media
	out: { type: "string", short: "o" },
	count: { type: "string" },
	width: { type: "string" },
	format: { type: "string" },
	role: { type: "string" },
	// events
	types: { type: "string", multiple: true },
	after: { type: "string" },
	video: { type: "string" },
	// keys and webhooks (--folder is also upload's folder and comments' subtree)
	name: { type: "string" },
	preset: { type: "string" },
	scopes: { type: "string", multiple: true },
	folder: { type: "string", multiple: true },
	ip: { type: "string", multiple: true },
	"rate-limit": { type: "string" },
	"expires-days": { type: "string" },
	url: { type: "string" },
	description: { type: "string" },
	// api, batch, mcp-config
	data: { type: "string" },
	"stop-on-error": { type: "boolean" },
	"include-secret": { type: "boolean" },
	// selects, stringouts, collections, clips, timelines
	in: { type: "string" },
	tag: { type: "string", multiple: true },
	color: { type: "string" },
	note: { type: "string" },
	search: { type: "string" },
	sort: { type: "string" },
	mine: { type: "boolean" },
	smart: { type: "string" },
	manual: { type: "boolean" },
	source: { type: "string" },
	wait: { type: "boolean" },
	mode: { type: "string" },
	status: { type: "string" },
	// shots, index, inbox, react, seen
	add: { type: "string", multiple: true },
	rm: { type: "boolean" },
	rebuild: { type: "boolean" },
	read: { type: "boolean" },
	"read-all": { type: "boolean" },
	unseen: { type: "boolean" },
} as const;

/**
 * Flags that mean something else for one command. `clip` and `selects` take
 * an out point as --out, so their output file is -o/--output; `selects tag`
 * and `shots tag` remove tags with --rm <tag> (elsewhere --rm is a switch).
 */
const COMMAND_OPTIONS: Record<
	string,
	Record<string, { type: "string" | "boolean"; multiple?: boolean; short?: string }>
> = {
	clip: { out: { type: "string" }, output: { type: "string", short: "o" } },
	conform: {
		originals: { type: "boolean" },
		prepare: { type: "boolean" },
		timecode: { type: "boolean" },
		"map-only": { type: "boolean" },
	},
	selects: { out: { type: "string" }, rm: { type: "string", multiple: true } },
	shots: {
		rm: { type: "string", multiple: true },
		"add-people": { type: "string", multiple: true },
		"rm-people": { type: "string", multiple: true },
	},
};

function parse(argv: string[]): { values: Values; positionals: string[] } {
	try {
		// A lenient first pass finds the command, which picks the option table.
		const [command] = parseArgs({
			args: argv,
			allowPositionals: true,
			strict: false,
			options: OPTIONS,
		}).positionals;
		const { values, positionals } = parseArgs({
			args: argv,
			allowPositionals: true,
			strict: true,
			options: { ...OPTIONS, ...(command ? COMMAND_OPTIONS[command] : undefined) },
		});
		return { values: values as Values, positionals };
	} catch (error) {
		// node:util's messages are clear ("Unknown option '--foo'"); keep them, as usage errors.
		throw new UsageError(error instanceof Error ? error.message : String(error));
	}
}

function help(json: boolean, name: string | undefined): void {
	if (name !== undefined) {
		const text = commandHelp(name);
		if (!text) throw new UsageError(`unknown command: ${name}`);
		if (json) emitJson(name === "recipes" ? { recipes: RECIPES } : COMMANDS.find((c) => c.name === name));
		else process.stdout.write(text);
		return;
	}
	if (json) emitJson({ commands: COMMANDS });
	else process.stdout.write(overview());
}

async function main(argv: string[]): Promise<void> {
	// Before parsing, so a usage error in --json mode is still JSON.
	if (argv.includes("--json")) setJsonMode(true);
	const { values, positionals } = parse(argv);
	const [command, ...rest] = positionals;
	const json = values.json === true;
	if (values.version || command === "version") {
		const info = versionInfo();
		if (json) emitJson(info);
		else out(versionLine(info));
		return;
	}
	if (!command || command === "help") return help(json, rest[0]);
	if (values.help) return help(json, command);
	const handler = HANDLERS[command];
	if (!handler) throw new UsageError(`unknown command: ${command}`);
	if (command === "upload" || command === "resume") {
		process.on("SIGINT", () => {
			endStatus();
			process.stderr.write("stopped; progress is saved. Run `kinema resume` to continue.\n");
			process.exit(130);
		});
	}
	await handler(createContext(values), rest);
}

// `kinema ... | head -1` closes stdout early; that is not an error.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
	if (error.code === "EPIPE") process.exit(EXIT.ok);
	throw error;
});

// No top-level await: it keeps the entry an ES module, which rules out `--bytecode`.
main(Bun.argv.slice(2)).catch((error: unknown) => {
	endStatus();
	const described = describeError(error);
	const argv = Bun.argv.slice(2);
	if (argv.includes("--json")) {
		emitJson({ error: described });
	}
	process.stderr.write(`error: ${described.message}\n`);
	if (described.hint) process.stderr.write(`hint: ${described.hint}\n`);
	const command = argv.find((a) => !a.startsWith("-"));
	if (command === "upload" || command === "resume") {
		if (listStates().some((s) => !isDone(s)))
			process.stderr.write("progress is saved; run `kinema resume` to retry\n");
	}
	process.exit(described.exitCode);
});
