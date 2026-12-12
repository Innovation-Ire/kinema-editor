// An in-memory fake of the Kinema Worker's API v2 (and R2, and signed media
// URLs) for the CLI's tests: no network beyond localhost. Started with
// Bun.serve on a random port; tests read `calls` and `requests` to see what
// the CLI sent and queue one-off responses with `respondOnce`.
//
// Shapes follow shared/contract.ts and shared/api.ts: lists are
// `{ data, nextCursor }`, writes return the resource, multipart uploads are
// addressed by uploadId (/api/uploads/:uploadId/...), and a repeated
// Idempotency-Key replays the first response.

import type { ApiKey, KinemaEvent, WhoAmIResponse } from "#shared/api.ts";
import type {
	Comment,
	DeleteResult,
	FileRole,
	Folder,
	User,
	VersionGroup,
	Video,
	VideoFile,
} from "#shared/contract.ts";
import type { MediaIndex, Shot } from "#shared/operations/media-index.ts";
import type { QcReport, QcRun } from "#shared/operations/qc.ts";
import type { Notification, VideoView } from "#shared/operations/social.ts";
import { DEFAULT_QC_PROFILE } from "#shared/qc.ts";
import type { Collection, Select, Stringout } from "#shared/schemas/selects.ts";
import type { Clip, StorageJob } from "#shared/schemas/storage.ts";

/** A multipart upload in storage; `uploadId` stands in for R2's multipart upload id. */
export type FakeUpload = {
	uploadId: string;
	videoId: string;
	role: FileRole;
	key: string;
	size: number;
	partSize: number;
	parts: Map<number, Uint8Array>;
	completed: Uint8Array | null;
};

export type RecordedRequest = {
	method: string;
	path: string;
	search: string;
	headers: Headers;
	body: unknown;
};

export const TEAM: WhoAmIResponse["team"] = { id: "team1", name: "Acme", slug: "acme" };
export const USER: User = {
	id: "u1",
	name: "Ada Editor",
	email: "ada@example.com",
	avatarUrl: null,
	role: "member",
	createdAt: 1,
};
const SUMMARY = { id: USER.id, name: USER.name, email: USER.email, avatarUrl: USER.avatarUrl };

export function makeFile(role: FileRole, overrides: Partial<VideoFile> = {}): VideoFile {
	return {
		role,
		status: "ready",
		method: "multipart",
		filename: role === "source" ? "C0040.MP4" : "C0040_review.mp4",
		contentType: "video/mp4",
		sizeBytes: 1000,
		uploadedBytes: null,
		uploadedFraction: null,
		width: 3840,
		height: 2160,
		sha256: null,
		importUrl: null,
		error: null,
		uploadId: null,
		...overrides,
	};
}

export function makeVideo(overrides: Partial<Video> = {}): Video {
	const id = overrides.id ?? "v1";
	return {
		id,
		folderId: "p1",
		kind: "cut",
		title: "Launch cut",
		description: null,
		status: "ready",
		workflowStatus: "review",
		resolutionTier: "2160p",
		pendingResolutionTier: null,
		stackId: id,
		versionNumber: 1,
		variant: null,
		picked: false,
		isHead: true,
		durationSeconds: 125,
		width: 3840,
		height: 2160,
		frameRate: 25,
		codec: "h264",
		thumbnailTimeSeconds: null,
		uploadedBy: SUMMARY,
		source: makeFile("source"),
		proxy: makeFile("proxy"),
		commentCount: 0,
		unresolvedCommentCount: 0,
		errorMessage: null,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		etag: "1700000000000",
		...overrides,
	};
}

export function makeFolder(overrides: Partial<Folder> = {}): Folder {
	return {
		id: "p1",
		parentId: null,
		name: "Launch",
		description: null,
		createdAt: 1,
		updatedAt: 1,
		etag: "1",
		...overrides,
	};
}

export function makeShot(id: string, videoId: string, index: number, start: number, end: number): Shot {
	return {
		id,
		videoId,
		index,
		start,
		end,
		thumbnailUrl: null,
		previewUrl: null,
		tags: [],
		people: [],
		autoTags: ["a carousel"],
		updatedAt: 1,
		etag: "1",
	};
}

export function makeEvent(id: number, overrides: Partial<KinemaEvent> = {}): KinemaEvent {
	return {
		id,
		type: "video.ready",
		createdAt: 1_700_000_000_000 + id,
		teamId: TEAM.id,
		folderId: "p1",
		videoId: "v1",
		commentId: null,
		actor: null,
		data: {},
		...overrides,
	};
}

export const KEY: ApiKey = {
	id: "abc123",
	name: "agent",
	hint: "knm_…wxyz",
	scopes: ["team:read", "videos:read"],
	constraints: { folderIds: null, videoKinds: null, allowedIps: null, rateLimitPerMinute: null },
	owner: USER,
	createdByKeyId: null,
	createdAt: 1,
	expiresAt: null,
	lastUsedAt: null,
	revokedAt: null,
};

export type FakeOptions = {
	/** Multipart part size the fake hands out (like a server that predates the start body's partSizeBytes). */
	partSizeBytes?: number;
	/** Honour the start body's partSizeBytes when given, as the current API does. */
	clientPartSize?: boolean;
	/** When set, every /api request must carry `Authorization: Bearer <apiKey>`. */
	apiKey?: string;
	/**
	 * Read part bodies and keep only their length (the bench's multi-GB
	 * uploads): stored parts are views of one shared buffer, and a completed
	 * upload holds no bytes.
	 */
	sinkParts?: boolean;
};

const MAX_PUT = 100 * 1024 ** 2;

type Incoming = { method: string; url: URL; headers: Headers; body: unknown; raw: Uint8Array };

export function fakeServer(opts: FakeOptions | number = {}) {
	const options = typeof opts === "number" ? { partSizeBytes: opts } : opts;
	const defaultPartSize = options.partSizeBytes ?? 64;
	const uploads = new Map<string, FakeUpload>();
	const calls = {
		put: [] as number[],
		sign: [] as number[][],
		start: 0,
		startBodies: [] as Record<string, unknown>[],
		complete: [] as string[],
		completeBodies: [] as Record<string, unknown>[],
		/** PATCH /videos/:id/files/:role bodies. */
		filePatches: [] as { videoId: string; role: string; body: Record<string, unknown> }[],
		abort: [] as string[],
		/** Whole-file PUTs. */
		filePuts: [] as { videoId: string; role: string; bytes: number; sha256: string | null }[],
		imports: [] as Record<string, unknown>[],
		failOnce: new Set<number>(),
	};
	const requests: RecordedRequest[] = [];
	const once = new Map<string, (() => Response)[]>();
	const idempotent = new Map<string, { status: number; body: unknown }>();
	const db = {
		folders: new Map<string, Folder>([["p1", makeFolder()]]),
		videos: new Map<string, Video>([
			["v1", makeVideo()],
			["r1", makeVideo({ id: "r1", kind: "raw", title: "C0040", resolutionTier: "1080p" })],
			["r2", makeVideo({ id: "r2", kind: "raw", title: "C0041", resolutionTier: "1080p" })],
		]),
		links: new Map<string, string[]>([["v1", ["r1"]]]),
		comments: new Map<string, Comment>(),
		events: [] as KinemaEvent[],
		/** Bytes served at /dl/<name>; `rangeSupport: false` makes it ignore Range. */
		files: new Map<string, Uint8Array>(),
		rangeSupport: true,
		/** The SSE stream closes after sending this many events (then the client must reconnect). */
		streamBatch: Number.POSITIVE_INFINITY,
		createdKeys: [] as unknown[],
		/** GET /videos/:id/qc answers, by video id. */
		qc: new Map<string, { report: QcReport | null; run: QcRun | null }>(),
		/** Bytes stored by whole-file PUTs, by `${videoId}/${role}`. */
		stored: new Map<string, Uint8Array>(),
		selects: new Map<string, Select>(),
		/** Stringouts with their items as select ids (and notes), in order. */
		stringouts: new Map<string, { s: Stringout; items: { selectId: string; note: string | null }[] }>(),
		collections: new Map<string, Collection>(),
		shots: new Map<string, Shot[]>([
			["v1", [makeShot("sh1", "v1", 0, 0, 4.5), makeShot("sh2", "v1", 1, 4.5, 9)]],
		]),
		clips: new Map<string, Clip>(),
		/** GETs a review clip stays preparing for before it is ready. */
		clipPolls: 1,
		notifications: [] as Notification[],
		reactions: new Map<string, Map<string, number>>(),
		views: [] as VideoView[],
		jobs: new Map<string, StorageJob>(),
	};
	let seq = 0;
	const nextId = (prefix: string) => `${prefix}${++seq}`;

	/** The head of a stack: the picked (else newest) variant of its highest version. */
	const restack = (stackId: string) => {
		const stack = [...db.videos.values()].filter((v) => v.stackId === stackId);
		const top = Math.max(...stack.map((v) => v.versionNumber));
		const tops = stack.filter((v) => v.versionNumber === top).sort((a, b) => b.createdAt - a.createdAt);
		const head = tops.find((v) => v.picked) ?? tops[0];
		for (const v of stack) db.videos.set(v.id, { ...v, isHead: v.id === head?.id });
	};
	const groups = (stackId: string): VersionGroup[] => {
		const stack = [...db.videos.values()]
			.filter((v) => v.stackId === stackId)
			.sort((a, b) => a.createdAt - b.createdAt);
		const numbers = [...new Set(stack.map((v) => v.versionNumber))].sort((a, b) => a - b);
		return numbers.map((n) => {
			const variants = stack.filter((v) => v.versionNumber === n);
			return { versionNumber: n, pickedId: variants.find((v) => v.picked)?.id ?? null, variants };
		});
	};
	const setFile = (videoId: string, role: FileRole, patch: Partial<VideoFile>) => {
		const v = db.videos.get(videoId) as Video;
		const next = { ...v, [role]: { ...v[role], ...patch } };
		const anyReady = next.source.status === "ready" || next.proxy.status === "ready";
		db.videos.set(videoId, {
			...next,
			status: anyReady && v.status === "uploading" ? "processing" : v.status,
		});
	};
	const linksOf = (id: string) => ({
		data: (db.links.get(id) ?? []).map((x) => db.videos.get(x)).filter((v): v is Video => v !== undefined),
		nextCursor: null,
	});
	const newVideo = (fields: Partial<Video>): Video => {
		const id = nextId("vid");
		const now = 1_800_000_000_000 + seq;
		const missing = { status: "missing" as const, method: null, filename: null, sizeBytes: null };
		const video = makeVideo({
			id,
			status: "uploading",
			durationSeconds: null,
			source: makeFile("source", missing),
			proxy: makeFile("proxy", missing),
			createdAt: now,
			updatedAt: now,
			etag: String(now),
			...fields,
		});
		db.videos.set(id, video);
		restack(video.stackId);
		return db.videos.get(id) as Video;
	};
	const json = (b: unknown, status = 200, headers: Record<string, string> = {}) =>
		Response.json(b, { status, headers });
	const error = (status: number, code: string, message = code, extra: Record<string, unknown> = {}) =>
		json(
			{ error: { code, message, hint: `hint for ${code}`, docs: "", requestId: "req_fake", ...extra } },
			status,
		);
	const stale = (headers: Headers, etag: string) => {
		const ifMatch = headers.get("if-match");
		if (!ifMatch || ifMatch === "*" || ifMatch.replace(/^W\//, "").replace(/"/g, "") === etag) return null;
		return error(412, "precondition_failed", "The resource changed since you read it.", {
			details: { etag },
		});
	};

	async function route({ method: m, url, headers, body, raw }: Incoming): Promise<Response> {
		const p = url.pathname;
		const q = url.searchParams;

		// --- Identity
		if (p === "/api/whoami") {
			const res: WhoAmIResponse = {
				user: USER,
				team: TEAM,
				via: "api_key",
				key: KEY,
				effectiveScopes: KEY.scopes,
				constraints: KEY.constraints,
			};
			return json(res);
		}

		// --- Folders and search
		if (p === "/api/folders" && m === "GET") {
			const parent = q.get("parent");
			const parentId = parent === "root" ? null : parent;
			return json({
				data: [...db.folders.values()].filter((f) => f.parentId === parentId),
				nextCursor: null,
			});
		}
		if (p === "/api/folders" && m === "POST") {
			const b = body as { name: string; parentId?: string | null };
			const folder = makeFolder({ id: nextId("p"), name: b.name, parentId: b.parentId ?? null });
			db.folders.set(folder.id, folder);
			return json({ folder }, 201);
		}
		const folderMatch = /^\/api\/folders\/([\w-]+)$/.exec(p);
		if (folderMatch) {
			const f = db.folders.get(folderMatch[1] ?? "");
			if (!f) return error(404, "not_found", "Folder not found.");
			if (m === "PATCH") {
				const conflict = stale(headers, f.etag);
				if (conflict) return conflict;
				const updated = { ...f, ...(body as Partial<Folder>), etag: nextId("e") };
				db.folders.set(f.id, updated);
				return json({ folder: updated });
			}
			if (m === "DELETE") {
				const videos = [...db.videos.values()].filter((v) => v.folderId === f.id);
				const dryRun = q.get("dryRun") === "true";
				const result: DeleteResult = {
					id: f.id,
					dryRun,
					deleted: !dryRun,
					removes: { folders: 1, videos: videos.length, comments: 0, files: videos.length * 2, bytes: 2000 },
					folderIds: [f.id],
					videoIds: videos.map((v) => v.id),
					commentIds: [],
				};
				if (!dryRun) {
					db.folders.delete(f.id);
					for (const v of videos) db.videos.delete(v.id);
				}
				return json(result);
			}
			const expand = (q.get("expand") ?? "").split(",");
			const children = [...db.folders.values()].filter((c) => c.parentId === f.id);
			const videos = [...db.videos.values()].filter((v) => v.folderId === f.id && v.isHead);
			return json(
				{
					folder: {
						...f,
						...(expand.includes("path") ? { path: [{ id: f.id, name: f.name }] } : {}),
						...(expand.includes("children") ? { children: { data: children, truncated: false } } : {}),
						...(expand.includes("videos") ? { videos: { data: videos, truncated: false } } : {}),
					},
				},
				200,
				{ etag: `"${f.etag}"` },
			);
		}
		if (p === "/api/search") {
			const text = (q.get("q") ?? "").toLowerCase();
			if (/frames|speech|shots/.test(q.get("types") ?? "")) {
				const v = db.videos.get("r1") as Video;
				const hit = {
					id: v.id,
					title: v.title,
					snippet: null,
					path: [{ id: "p1", name: "Launch" }],
					videoId: v.id,
					thumbnailUrl: null,
				};
				return json({
					data: [
						{ ...hit, type: "frame", t: 41.2, end: 58.9, score: 0.8312, source: "visual", shotId: "sh1" },
						{ ...hit, type: "shot", t: 3, end: 4.5, score: 1, source: "person", shotId: "sh2" },
					],
					nextCursor: null,
				});
			}
			const data = [...db.videos.values()]
				.filter((v) => v.title.toLowerCase().includes(text))
				.map((video) => ({
					type: "video",
					id: video.id,
					title: video.title,
					snippet: null,
					t: null,
					path: [{ id: "p1", name: "Launch" }],
					video,
				}));
			return json({ data, nextCursor: null });
		}

		// --- Videos
		if (p === "/api/videos" && m === "GET") {
			const inFolder = q.get("folder");
			return json({
				data: [...db.videos.values()].filter((v) => !inFolder || v.folderId === inFolder),
				nextCursor: null,
			});
		}
		if (p === "/api/videos" && m === "POST") {
			const b = body as Pick<Video, "folderId" | "kind" | "title"> & Partial<Video>;
			if (!db.folders.has(b.folderId)) return error(400, "invalid_folder", "Unknown folder.");
			const video = newVideo({
				folderId: b.folderId,
				kind: b.kind,
				title: b.title,
				resolutionTier: b.resolutionTier ?? "1080p",
				variant: b.variant ?? null,
			});
			return json({ video }, 201);
		}
		const vid = /^\/api\/videos\/([\w-]+)(?:\/(versions|variants|links|files|frames|transcript))?$/.exec(p);
		if (vid) {
			const v = db.videos.get(vid[1] ?? "");
			if (!v) return error(404, "not_found", "Video not found.");
			const sub = vid[2];
			if (!sub && m === "GET") {
				const expand = (q.get("expand") ?? "").split(",");
				const crumbs = [{ id: v.folderId, name: db.folders.get(v.folderId)?.name ?? "Launch" }];
				return json(
					{
						video: {
							...v,
							...(expand.includes("folder")
								? { folder: { id: v.folderId, name: crumbs[0]?.name, path: crumbs } }
								: {}),
							...(expand.includes("versions")
								? { versions: { data: groups(v.stackId), truncated: false } }
								: {}),
							...(expand.includes("links") ? { links: { data: linksOf(v.id).data, truncated: false } } : {}),
						},
					},
					200,
					{ etag: `"${v.etag}"` },
				);
			}
			if (!sub && m === "PATCH") {
				const conflict = stale(headers, v.etag);
				if (conflict) return conflict;
				const patch = body as Partial<Video>;
				for (const s of [...db.videos.values()]) {
					if (s.stackId !== v.stackId) continue;
					if (patch.picked && s.versionNumber === v.versionNumber && s.id !== v.id) {
						db.videos.set(s.id, { ...s, picked: false });
					}
					// The whole stack moves together.
					if (patch.folderId)
						db.videos.set(s.id, { ...(db.videos.get(s.id) as Video), folderId: patch.folderId });
				}
				db.videos.set(v.id, { ...(db.videos.get(v.id) as Video), ...patch, etag: nextId("e") });
				restack(v.stackId);
				return json({ video: db.videos.get(v.id) });
			}
			if (!sub && m === "DELETE") {
				const dryRun = q.get("dryRun") === "true";
				const targets =
					q.get("stack") === "true" ? [...db.videos.values()].filter((s) => s.stackId === v.stackId) : [v];
				const result: DeleteResult = {
					id: v.id,
					dryRun,
					deleted: !dryRun,
					removes: {
						folders: 0,
						videos: targets.length,
						comments: 0,
						files: targets.length * 2,
						bytes: 2000,
					},
					folderIds: [],
					videoIds: targets.map((t) => t.id),
					commentIds: [],
				};
				if (!dryRun) for (const t of targets) db.videos.delete(t.id);
				return json(result);
			}
			if (sub === "versions" && m === "GET") return json({ data: groups(v.stackId), nextCursor: null });
			if (sub === "versions" && m === "POST") {
				if (v.kind !== "cut") return error(400, "invalid_version", "Only cuts have versions.");
				const b = (body ?? {}) as Partial<Video>;
				const stack = [...db.videos.values()].filter((s) => s.stackId === v.stackId);
				const video = newVideo({
					folderId: v.folderId,
					stackId: v.stackId,
					versionNumber: Math.max(...stack.map((s) => s.versionNumber)) + 1,
					title: b.title ?? v.title,
					resolutionTier: b.resolutionTier ?? v.resolutionTier,
					variant: b.variant ?? null,
				});
				return json({ video }, 201);
			}
			if (sub === "variants" && m === "POST") {
				const b = body as { variant: string } & Partial<Video>;
				const taken = [...db.videos.values()].some(
					(s) => s.stackId === v.stackId && s.versionNumber === v.versionNumber && s.variant === b.variant,
				);
				if (taken) return error(409, "variant_exists", "A variant with that name exists.");
				const video = newVideo({
					folderId: v.folderId,
					stackId: v.stackId,
					versionNumber: v.versionNumber,
					title: b.title ?? v.title,
					resolutionTier: b.resolutionTier ?? v.resolutionTier,
					variant: b.variant,
				});
				return json({ video }, 201);
			}
			if (sub === "links" && m === "GET") return json(linksOf(v.id));
			if (sub === "links" && m === "PUT") {
				db.links.set(v.id, (body as { videoIds: string[] }).videoIds);
				return json(linksOf(v.id));
			}
			if (sub === "files" && m === "GET") return json({ data: [v.source, v.proxy], nextCursor: null });
			if (sub === "frames") {
				const width = q.get("width");
				const t = q.get("t");
				if (t !== null) {
					return json({
						frames: t.split(",").map((s) => ({
							url: `${url.origin}/img/frame-${s}${width ? `-w${width}` : ""}.jpg`,
							timeSeconds: Number(s),
							expiresAt: Date.now() + 60_000,
						})),
					});
				}
				const count = Number(q.get("count") ?? 8);
				const duration = v.durationSeconds ?? 0;
				return json({
					frames: Array.from({ length: count }, (_, i) => ({
						url: `${url.origin}/img/f${i}.jpg`,
						timeSeconds: (duration * (i + 0.5)) / count,
						expiresAt: Date.now() + 60_000,
					})),
				});
			}
			if (sub === "transcript") {
				return json({
					status: "ready",
					language: "en",
					cues: [
						{ start: 0, end: 2.5, text: "Welcome to Kinema." },
						{ start: 2.5, end: 5, text: "Let's review." },
					],
					text: "Welcome to Kinema. Let's review.",
				});
			}
		}
		const linkOne = /^\/api\/videos\/([\w-]+)\/links\/([\w-]+)$/.exec(p);
		if (linkOne) {
			const [, a = "", b = ""] = linkOne;
			if (!db.videos.has(a) || !db.videos.has(b)) return error(404, "not_found", "Video not found.");
			const current = db.links.get(a) ?? [];
			db.links.set(a, m === "DELETE" ? current.filter((x) => x !== b) : [...new Set([...current, b])]);
			return json(linksOf(a));
		}

		// --- Files and uploads
		const fileRoute = /^\/api\/videos\/([\w-]+)\/files\/(source|proxy)(?:\/(uploads|import|download))?$/.exec(
			p,
		);
		if (fileRoute) {
			const [, videoId = "", roleText = "", action] = fileRoute;
			const role = roleText as FileRole;
			const v = db.videos.get(videoId);
			if (!v) return error(404, "not_found", "Video not found.");
			if (action === "download") {
				const file = v[role];
				if (file.status !== "ready") return error(409, "file_not_ready", "Not uploaded yet.");
				return json({
					url: `${url.origin}/dl/${file.filename}`,
					filename: file.filename,
					expiresAt: Date.now() + 3_600_000,
				});
			}
			if (!action && m === "PATCH") {
				calls.filePatches.push({ videoId, role, body: body as Record<string, unknown> });
				const { camera } = body as { camera?: unknown };
				if (camera !== undefined) setFile(videoId, role, { camera: camera as VideoFile["camera"] });
				return json({ file: db.videos.get(videoId)?.[role], job: null });
			}
			if (v[role].status === "ready")
				return error(409, "file_exists", `This video already has a ${role} file.`);
			if (action === "uploads" && m === "POST") {
				calls.start++;
				const b = body as { sizeBytes: number; filename: string; partSizeBytes?: number };
				const partSizeBytes = (options.clientPartSize && b.partSizeBytes) || defaultPartSize;
				calls.startBodies.push(b as Record<string, unknown>);
				// A new start replaces an upload in flight (and aborts it in storage).
				const previous = v[role].uploadId;
				if (previous) uploads.delete(previous);
				const uploadId = `up-${nextId("")}-${videoId}-${role}`;
				const upload: FakeUpload = {
					uploadId,
					videoId,
					role,
					key: `${v.kind === "raw" ? "raw" : "cuts"}/${videoId}/${role}/${b.filename}`,
					size: b.sizeBytes,
					partSize: partSizeBytes,
					parts: new Map(),
					completed: null,
				};
				uploads.set(uploadId, upload);
				setFile(videoId, role, {
					status: "uploading",
					method: "multipart",
					filename: b.filename,
					sizeBytes: b.sizeBytes,
					uploadId,
				});
				const partCount = Math.ceil(b.sizeBytes / partSizeBytes);
				return json(
					{
						upload: {
							uploadId,
							videoId,
							role,
							key: upload.key,
							sizeBytes: b.sizeBytes,
							partSizeBytes,
							partCount,
						},
					},
					201,
				);
			}
			if (action === "import" && m === "POST") {
				calls.imports.push(body as Record<string, unknown>);
				const b = body as { url: string; filename?: string };
				setFile(videoId, role, {
					status: "uploading",
					method: "import",
					filename: b.filename ?? null,
					importUrl: b.url,
					uploadId: nextId("imp"),
				});
				return json({ video: db.videos.get(videoId) }, 202);
			}
			if (!action && m === "PUT") {
				if (!headers.get("content-length")) return error(411, "length_required", "Send Content-Length.");
				if (raw.length > MAX_PUT) return error(413, "payload_too_large", "Too large.");
				const sha256 = q.get("sha256");
				const actual = new Bun.CryptoHasher("sha256").update(raw).digest("hex");
				if (sha256 && sha256 !== actual) return error(400, "checksum_mismatch", "sha256 mismatch.");
				calls.filePuts.push({ videoId, role, bytes: raw.length, sha256 });
				db.stored.set(`${videoId}/${role}`, raw);
				setFile(videoId, role, {
					status: "ready",
					method: "put",
					filename: q.get("filename"),
					sizeBytes: raw.length,
					sha256,
					uploadId: null,
				});
				return json({ video: db.videos.get(videoId) });
			}
		}
		const up = /^\/api\/uploads\/([\w-]+)(?:\/(parts|complete))?$/.exec(p);
		if (up) {
			const upload = uploads.get(up[1] ?? "");
			if (!upload || upload.completed) {
				return error(404, "not_found", "Upload not found; it may have completed or been cancelled.");
			}
			const action = up[2];
			if (action === "parts" && m === "GET") {
				return json({
					data: [...upload.parts].map(([partNumber, b]) => ({
						partNumber,
						etag: `"etag-${partNumber}-${b.length}"`,
						sizeBytes: b.length,
					})),
					nextCursor: null,
				});
			}
			if (action === "parts" && m === "POST") {
				const { partNumbers } = body as { partNumbers: number[] };
				calls.sign.push(partNumbers);
				return json({
					parts: partNumbers.map((n) => ({ partNumber: n, url: `${url.origin}/r2/${upload.uploadId}/${n}` })),
				});
			}
			if (action === "complete" && m === "POST") {
				const { parts } = body as { parts: { partNumber: number; etag: string }[] };
				calls.complete.push(upload.uploadId);
				calls.completeBodies.push(body as Record<string, unknown>);
				const count = Math.ceil(upload.size / upload.partSize);
				for (let n = 1; n <= count; n++) {
					const stored = upload.parts.get(n);
					if (!stored) return error(400, "incomplete_upload", `Part ${n} hasn't reached storage.`);
					const given = parts.find((x) => x.partNumber === n)?.etag.replace(/"/g, "");
					if (given !== `etag-${n}-${stored.length}`)
						return error(400, "etag_mismatch", `Part ${n} differs.`);
				}
				const chunks = [...parts]
					.sort((a, b) => a.partNumber - b.partNumber)
					.map((x) => upload.parts.get(x.partNumber) as Uint8Array);
				upload.completed = options.sinkParts ? new Uint8Array() : new Uint8Array(Buffer.concat(chunks));
				setFile(upload.videoId, upload.role, { status: "ready", uploadId: null });
				return json({ video: db.videos.get(upload.videoId) });
			}
			if (!action && m === "DELETE") {
				calls.abort.push(upload.uploadId);
				uploads.delete(upload.uploadId);
				setFile(upload.videoId, upload.role, { status: "missing", uploadId: null });
				return json({ video: db.videos.get(upload.videoId) });
			}
		}

		// --- Comments
		if (p === "/api/comments" && m === "GET") {
			let data = [...db.comments.values()];
			const video = q.get("video");
			if (video) data = data.filter((c) => c.videoId === video);
			const stack = q.get("stack");
			if (stack) data = data.filter((c) => c.stackId === stack);
			const ancestor = q.get("ancestor");
			if (ancestor) data = data.filter((c) => c.folderId === ancestor);
			if (q.get("status") === "open") {
				const open = new Set(data.filter((c) => !c.parentId && !c.resolved).map((c) => c.id));
				data = data.filter((c) => open.has(c.parentId ?? c.id));
			}
			if (q.get("mentions") === "me") data = data.filter((c) => c.mentions.some((u) => u.id === USER.id));
			if (q.get("sort") === "time") data.sort((a, b) => a.timestampSeconds - b.timestampSeconds);
			else data.sort((a, b) => b.createdAt - a.createdAt);
			const withVideo = (q.get("expand") ?? "").split(",").includes("video");
			return json({
				data: data.map((c) => (withVideo ? { ...c, video: db.videos.get(c.videoId) } : c)),
				nextCursor: null,
			});
		}
		if (p === "/api/comments" && m === "POST") {
			const b = body as Partial<Comment> & { videoId: string; text: string };
			const v = db.videos.get(b.videoId);
			if (!v) return error(404, "not_found", "Video not found.");
			const parent = b.parentId ? db.comments.get(b.parentId) : undefined;
			if (b.parentId && !parent) return error(400, "invalid_parent", "Unknown parent.");
			const at = b.timestampSeconds ?? b.range?.start ?? parent?.timestampSeconds ?? 0;
			const now = 1_800_000_000_000 + ++seq;
			const c: Comment = {
				id: nextId("c"),
				videoId: v.id,
				stackId: v.stackId,
				folderId: v.folderId,
				parentId: b.parentId ?? null,
				author: { ...SUMMARY, via: { keyId: KEY.id, keyName: KEY.name } },
				text: b.text,
				timestampSeconds: at,
				timecode: String(at),
				range: b.range ?? null,
				annotation: b.annotation ?? null,
				resolved: false,
				createdAt: now,
				updatedAt: now,
				editedAt: null,
				etag: String(now),
				mentions: b.text.includes(`@${USER.name}`) ? [SUMMARY] : [],
				attachments: [],
			};
			db.comments.set(c.id, c);
			return json({ comment: c }, 201);
		}
		const commentOne = /^\/api\/comments\/([\w-]+)$/.exec(p);
		if (commentOne) {
			const c = db.comments.get(commentOne[1] ?? "");
			if (!c) return error(404, "not_found", "Comment not found.");
			if (m === "PATCH") {
				const conflict = stale(headers, c.etag);
				if (conflict) return conflict;
				const updated = { ...c, ...(body as Partial<Comment>), etag: nextId("e") };
				db.comments.set(c.id, updated);
				return json({ comment: updated });
			}
			return json({ comment: c });
		}

		// --- QC
		if (p === "/api/qc/profile" && m === "GET") {
			return json({ profile: DEFAULT_QC_PROFILE, isDefault: true, updatedAt: null, etag: "0" });
		}
		const qcRoute = /^\/api\/videos\/([\w-]+)\/qc$/.exec(p);
		if (qcRoute) {
			const videoId = qcRoute[1] ?? "";
			if (!db.videos.has(videoId)) return error(404, "not_found", "Video not found.");
			if (m === "POST") {
				const run: QcRun = {
					id: nextId("qcr"),
					videoId,
					role: (body as { role?: FileRole } | undefined)?.role ?? "source",
					trigger: "manual",
					status: "queued",
					summary: null,
					error: null,
					createdAt: 1,
					startedAt: null,
					completedAt: null,
				};
				db.qc.set(videoId, { report: db.qc.get(videoId)?.report ?? null, run });
				return json({ run }, 202);
			}
			return json(db.qc.get(videoId) ?? { report: null, run: null });
		}

		// --- Selects, stringouts, collections
		const selectsRoute = /^\/api\/selects(?:\/([\w-]+))?$/.exec(p);
		if (selectsRoute) {
			const id = selectsRoute[1];
			if (!id && m === "GET") {
				const tag = q.get("tag")?.split(",");
				const data = [...db.selects.values()]
					.filter((s) => !q.get("video") || s.videoId === q.get("video"))
					.filter((s) => !tag || s.tags.some((t) => tag.includes(t)))
					.map((s) => ({
						...s,
						...(q.get("expand")?.includes("video") ? { video: db.videos.get(s.videoId) } : {}),
					}));
				return json({ data, nextCursor: null });
			}
			if (!id && m === "POST") {
				const b = body as { videoId: string; start: number; end: number } & Partial<Select>;
				const v = db.videos.get(b.videoId);
				if (!v) return error(404, "not_found", `Video ${b.videoId} not found.`);
				if (v.durationSeconds !== null && b.end > v.durationSeconds) {
					return error(400, "invalid_body", "end: after the video's end.");
				}
				const select: Select = {
					id: nextId("sel"),
					videoId: v.id,
					stackId: v.stackId,
					folderId: v.folderId,
					videoKind: v.kind,
					start: b.start,
					end: b.end,
					durationSeconds: b.end - b.start,
					startTimecode: String(b.start),
					endTimecode: String(b.end),
					name: b.name ?? `${v.title} ${b.start}`,
					note: b.note ?? null,
					tags: b.tags ?? [],
					color: b.color ?? null,
					createdBy: { ...SUMMARY, via: null },
					createdAt: 1,
					updatedAt: 1,
					etag: nextId("e"),
				};
				db.selects.set(select.id, select);
				return json({ select }, 201);
			}
			const select = db.selects.get(id ?? "");
			if (!select) return error(404, "not_found", "Select not found.");
			if (m === "GET") return json({ select }, 200, { etag: `"${select.etag}"` });
			if (m === "PATCH") {
				const conflict = stale(headers, select.etag);
				if (conflict) return conflict;
				const updated = { ...select, ...(body as Partial<Select>), etag: nextId("e") };
				db.selects.set(select.id, updated);
				return json({ select: updated });
			}
			if (m === "DELETE") {
				const dryRun = q.get("dryRun") === "true";
				const holding = [...db.stringouts.values()].filter((x) =>
					x.items.some((i) => i.selectId === select.id),
				);
				const removesItems = holding.reduce(
					(n, x) => n + x.items.filter((i) => i.selectId === select.id).length,
					0,
				);
				if (!dryRun) {
					db.selects.delete(select.id);
					for (const x of holding) x.items = x.items.filter((i) => i.selectId !== select.id);
				}
				return json({
					id: select.id,
					dryRun,
					deleted: !dryRun,
					stringoutIds: holding.map((x) => x.s.id),
					removesItems,
				});
			}
		}
		const stringoutView = (id: string): Stringout => {
			const entry = db.stringouts.get(id) as {
				s: Stringout;
				items: { selectId: string; note: string | null }[];
			};
			const items = entry.items.map((i, position) => ({
				position,
				selectId: i.selectId,
				note: i.note,
				select: db.selects.get(i.selectId) as Select,
			}));
			return {
				...entry.s,
				items,
				itemCount: items.length,
				durationSeconds: items.reduce((n, i) => n + i.select.durationSeconds, 0),
			};
		};
		const stringoutsRoute = /^\/api\/stringouts(?:\/([\w-]+)(?:\/(items|timeline))?)?$/.exec(p);
		if (stringoutsRoute) {
			const [, id, sub] = stringoutsRoute;
			if (!id && m === "GET") {
				const data = [...db.stringouts.keys()].map((k) => {
					const { items: _items, ...rest } = stringoutView(k);
					return rest;
				});
				return json({ data, nextCursor: null });
			}
			if (!id && m === "POST") {
				const b = body as { name: string; folderId?: string; items?: { selectId: string; note?: string }[] };
				const missing = b.items?.find((i) => !db.selects.has(i.selectId));
				if (missing) return error(404, "not_found", `Select ${missing.selectId} not found.`);
				const s: Stringout = {
					id: nextId("so"),
					name: b.name,
					description: null,
					folderId: b.folderId ?? null,
					itemCount: 0,
					hiddenItemCount: 0,
					missingItemCount: 0,
					durationSeconds: 0,
					createdBy: { ...SUMMARY, via: null },
					createdAt: 1,
					updatedAt: 1,
					etag: nextId("e"),
				};
				db.stringouts.set(s.id, {
					s,
					items: (b.items ?? []).map((i) => ({ selectId: i.selectId, note: i.note ?? null })),
				});
				return json({ stringout: stringoutView(s.id) }, 201);
			}
			const entry = db.stringouts.get(id ?? "");
			if (!entry) return error(404, "not_found", "Stringout not found.");
			if (!sub && m === "GET") return json({ stringout: stringoutView(entry.s.id) });
			if (sub === "items") {
				const b = body as { items: { selectId: string; note?: string | null }[]; at?: number };
				const added = b.items.map((i) => ({ selectId: i.selectId, note: i.note ?? null }));
				if (m === "PUT") {
					const conflict = stale(headers, entry.s.etag);
					if (conflict) return conflict;
					entry.items = added;
				} else entry.items.splice(b.at ?? entry.items.length, 0, ...added);
				entry.s = { ...entry.s, etag: nextId("e") };
				return json({ stringout: stringoutView(entry.s.id) });
			}
			if (sub === "timeline") {
				const view = stringoutView(entry.s.id);
				const format = q.get("format") ?? "otio";
				if (format === "edl") {
					const lines = (view.items ?? []).map(
						(i, n) => `${String(n + 1).padStart(3, "0")}  ${i.select.name}`,
					);
					return new Response(`TITLE: ${view.name}\n${lines.join("\n")}\n`, {
						headers: {
							"content-type": "text/plain; charset=utf-8",
							"content-disposition": `attachment; filename="${view.name}.edl"`,
						},
					});
				}
				return json({ OTIO_SCHEMA: "Timeline.1", name: view.name, tracks: { children: [] }, metadata: {} });
			}
		}
		const collectionsRoute = /^\/api\/collections(?:\/([\w-]+)(?:\/(videos))?)?$/.exec(p);
		if (collectionsRoute) {
			const [, id, sub] = collectionsRoute;
			if (!id && m === "GET") return json({ data: [...db.collections.values()], nextCursor: null });
			if (!id && m === "POST") {
				const b = body as {
					kind: "manual" | "smart";
					name: string;
					filter?: Record<string, string>;
					videoIds?: string[];
				};
				const c: Collection = {
					id: nextId("col"),
					kind: b.kind,
					name: b.name,
					description: null,
					folderId: null,
					filter: b.kind === "smart" ? (b.filter ?? {}) : null,
					videoIds: b.kind === "manual" ? (b.videoIds ?? []) : null,
					videoCount: b.kind === "manual" ? (b.videoIds ?? []).length : null,
					hiddenVideoCount: 0,
					createdBy: { ...SUMMARY, via: null },
					createdAt: 1,
					updatedAt: 1,
					etag: nextId("e"),
				};
				db.collections.set(c.id, c);
				return json({ collection: c }, 201);
			}
			const c = db.collections.get(id ?? "");
			if (!c) return error(404, "not_found", "Collection not found.");
			if (sub === "videos" && m === "GET") {
				const data =
					c.kind === "smart"
						? [...db.videos.values()].filter((v) => !c.filter?.kind || v.kind === c.filter.kind)
						: (c.videoIds ?? []).map((v) => db.videos.get(v)).filter((v): v is Video => v !== undefined);
				return json({ data, nextCursor: null });
			}
			if (sub === "videos" && m === "POST") {
				if (c.kind === "smart")
					return error(400, "invalid_body", "A smart collection's videos come from its filter.");
				const b = body as { add?: string[]; remove?: string[] };
				const missing = b.add?.find((v) => !db.videos.has(v));
				if (missing) return error(404, "not_found", `Video ${missing} not found.`);
				const ids = [...(c.videoIds ?? []), ...(b.add ?? [])].filter(
					(v, i, all) => all.indexOf(v) === i && !b.remove?.includes(v),
				);
				const updated = { ...c, videoIds: ids, videoCount: ids.length, etag: nextId("e") };
				db.collections.set(c.id, updated);
				return json({ collection: updated });
			}
		}

		// --- Media index, clips, timelines, views
		const mediaRoute = /^\/api\/videos\/([\w-]+)\/(shots|index|clips|timeline|views)$/.exec(p);
		if (mediaRoute) {
			const v = db.videos.get(mediaRoute[1] ?? "");
			if (!v) return error(404, "not_found", "Video not found.");
			const sub = mediaRoute[2];
			if (sub === "shots") return json({ data: db.shots.get(v.id) ?? [], nextCursor: null });
			if (sub === "index") {
				const index: MediaIndex = {
					videoId: v.id,
					status: m === "POST" ? "queued" : "ready",
					indexVersion: 1,
					currentIndexVersion: 1,
					steps:
						m === "POST"
							? { shots: "pending", frames: "pending", transcript: "pending" }
							: { shots: "done", frames: "done", transcript: "done" },
					counts: { shots: (db.shots.get(v.id) ?? []).length, frames: 4, transcriptChunks: 1 },
					error: null,
					queuedAt: 1,
					startedAt: null,
					completedAt: null,
				};
				return json({ index }, m === "POST" ? 202 : 200);
			}
			if (sub === "clips" && m === "POST") {
				const b = body as { start: number; end: number; source: "review" | "original" };
				const review = b.source === "review";
				const clip: Clip = {
					id: nextId("clp"),
					videoId: v.id,
					source: b.source,
					start: b.start,
					end: b.end,
					status: review ? "preparing" : "ready",
					url: review ? null : `${url.origin}/dl/C0040.MP4`,
					expiresAt: null,
					filename: `${v.title.replace(/\W+/g, "_")}_${b.start}-${b.end}.mp4`,
					sizeBytes: null,
					sourceTimecode: null,
					original: review ? null : { byteRange: null, allIntra: null, ffmpeg: "ffmpeg ...", note: "" },
					error: null,
					createdAt: 1,
					updatedAt: 1,
					readyAt: review ? null : 1,
				};
				db.clips.set(clip.id, clip);
				return json({ clip }, 201);
			}
			if (sub === "timeline" && m === "GET") {
				const format = q.get("format") ?? "otio";
				if (format === "otio") {
					return json({ OTIO_SCHEMA: "Timeline.1", name: v.title, metadata: { status: q.get("status") } });
				}
				return new Response(`<xmeml>${v.title}</xmeml>`, {
					headers: {
						"content-type": "application/xml",
						"content-disposition": `attachment; filename="C0040.${format === "xmeml" ? "xml" : format}"`,
					},
				});
			}
			if (sub === "timeline" && m === "POST") {
				const b = body as { format: string; content: string; mode: string };
				const raw = db.videos.get("r1") as Video;
				const clip = {
					name: "C0040.MP4",
					reel: "C0040",
					filename: "C0040.MP4",
					track: "V",
					sourceIn: "00:00:01:00",
					sourceOut: "00:00:02:00",
				};
				return json({
					matched: [{ clip, video: raw, matchedBy: "clip_name", sourceInSeconds: 1, sourceOutSeconds: 2 }],
					unmatched: [
						{
							clip: { ...clip, name: "B001" },
							reason: `no raw clip named B001 (${b.format}, ${b.mode})`,
							candidateIds: [],
						},
					],
					links: [raw],
					applied: q.get("dryRun") !== "true",
					warnings: [],
				});
			}
			if (sub === "views") {
				const members = q.get("members");
				const data = db.views.filter(
					(view) => view.videoId === v.id && (members !== "unseen" || view.lastSeenAt === null),
				);
				return json({ data, nextCursor: null });
			}
		}
		const clipRoute = /^\/api\/clips\/([\w-]+)$/.exec(p);
		if (clipRoute) {
			const clip = db.clips.get(clipRoute[1] ?? "");
			if (!clip) return error(404, "not_found", "Clip not found.");
			if (m === "DELETE") {
				const dryRun = q.get("dryRun") === "true";
				if (!dryRun) db.clips.delete(clip.id);
				const removes = { muxAsset: clip.source === "review" && clip.status !== "expired" };
				return json({ id: clip.id, dryRun, deleted: !dryRun, clip: { ...clip, url: null }, removes });
			}
			if (clip.status === "preparing" && --db.clipPolls < 0) {
				db.files.set(clip.filename ?? "clip.mp4", new Uint8Array(300).fill(3));
				db.clips.set(clip.id, {
					...clip,
					status: "ready",
					url: `${url.origin}/dl/${clip.filename}`,
					sizeBytes: 300,
				});
			}
			return json({ clip: db.clips.get(clip.id) });
		}
		const shotTagsRoute = /^\/api\/shots\/([\w-]+)\/tags$/.exec(p);
		if (shotTagsRoute && m === "PATCH") {
			for (const [videoId, list] of db.shots) {
				const i = list.findIndex((s) => s.id === shotTagsRoute[1]);
				const shot = list[i];
				if (!shot) continue;
				const conflict = stale(headers, shot.etag);
				if (conflict) return conflict;
				const edit = body as {
					addTags?: string[];
					removeTags?: string[];
					addPeople?: string[];
					removePeople?: string[];
				};
				const apply = (current: string[], add: string[] = [], remove: string[] = []) => {
					const drop = new Set(remove.map((t) => t.toLowerCase()));
					const kept = current.filter((t) => !drop.has(t.toLowerCase()));
					for (const t of add) if (!kept.some((k) => k.toLowerCase() === t.toLowerCase())) kept.push(t);
					return kept;
				};
				const updated = {
					...shot,
					tags: apply(shot.tags, edit.addTags, edit.removeTags),
					people: apply(shot.people, edit.addPeople, edit.removePeople),
					etag: nextId("e"),
				};
				list[i] = updated;
				db.shots.set(videoId, list);
				return json({ shot: updated });
			}
			return error(404, "not_found", "Shot not found.");
		}
		const shotRoute = /^\/api\/shots\/([\w-]+)$/.exec(p);
		if (shotRoute && m === "GET") {
			for (const list of db.shots.values()) {
				const shot = list.find((s) => s.id === shotRoute[1]);
				if (shot) return json({ shot });
			}
			return error(404, "not_found", "Shot not found.");
		}
		if (shotRoute && m === "PATCH") {
			for (const [videoId, list] of db.shots) {
				const i = list.findIndex((s) => s.id === shotRoute[1]);
				const shot = list[i];
				if (!shot) continue;
				const conflict = stale(headers, shot.etag);
				if (conflict) return conflict;
				const updated = { ...shot, ...(body as Partial<Shot>), etag: nextId("e") };
				list[i] = updated;
				db.shots.set(videoId, list);
				return json({ shot: updated });
			}
			return error(404, "not_found", "Shot not found.");
		}

		// --- Notifications and reactions
		if (p === "/api/notifications" && m === "GET") {
			const unread = q.get("unread") === "true";
			const data = db.notifications.filter((n) => !unread || n.readAt === null);
			return json({
				data,
				nextCursor: null,
				unreadCount: db.notifications.filter((n) => n.readAt === null).length,
			});
		}
		if (p === "/api/notifications/read" && m === "POST") {
			const b = body as { ids?: string[]; all?: true };
			let updated = 0;
			db.notifications = db.notifications.map((n) => {
				if (n.readAt !== null || !(b.all || b.ids?.includes(n.id))) return n;
				updated++;
				return { ...n, readAt: 2 };
			});
			return json({ updated, unreadCount: db.notifications.filter((n) => n.readAt === null).length });
		}
		const reactionRoute = /^\/api\/comments\/([\w-]+)\/reactions\/(.+)$/.exec(p);
		if (reactionRoute) {
			const commentId = reactionRoute[1] ?? "";
			const emoji = decodeURIComponent(reactionRoute[2] ?? "");
			const counts = db.reactions.get(commentId) ?? new Map<string, number>();
			if (m === "POST") counts.set(emoji, 1);
			if (m === "DELETE") counts.delete(emoji);
			db.reactions.set(commentId, counts);
			return json({
				commentId,
				reactions: [...counts].map(([e, count]) => ({ emoji: e, count, mine: true, users: [SUMMARY] })),
			});
		}

		// --- Storage
		if (p === "/api/storage" || /^\/api\/folders\/[\w-]+\/storage$/.test(p)) {
			const folderId = /^\/api\/folders\/([\w-]+)\/storage$/.exec(p)?.[1];
			const folder = folderId ? db.folders.get(folderId) : null;
			if (folderId && !folder) return error(404, "not_found", "Folder not found.");
			const usage = { bytes: 3000, files: 3 };
			return json({
				storage: {
					scope: {
						folder: folder
							? { id: folder.id, name: folder.name, path: [{ id: folder.id, name: folder.name }] }
							: null,
					},
					totals: usage,
					byClass: [{ storageClass: "Standard", ...usage, monthlyCost: 0.01 }],
					byKind: [{ kind: "raw", ...usage }],
					byRole: [{ role: "source", ...usage }],
					folders: [],
					cost: {
						currency: "USD",
						r2Monthly: 0.01,
						r2MonthlyAfterPriceChange: 0.01,
						r2MonthlyIfAllStandard: 0.01,
						muxMonthly: 0,
						totalMonthly: 0.01,
					},
					mux: { assets: 0, minutes: { "1080p": 0, "2160p": 0 } },
					pendingJobs: 0,
					rates: {},
					generatedAt: 1,
				},
			});
		}
		const verifyRoute = /^\/api\/videos\/([\w-]+)\/files\/(source|proxy)\/verify$/.exec(p);
		if (verifyRoute && m === "POST") {
			if (!db.videos.has(verifyRoute[1] ?? "")) return error(404, "not_found", "Video not found.");
			const job: StorageJob = {
				id: nextId("sj"),
				kind: "verify",
				videoId: verifyRoute[1] ?? "",
				role: verifyRoute[2] as FileRole,
				status: "queued",
				targetClass: null,
				bytesTotal: 1000,
				bytesDone: 0,
				progress: 0,
				result: null,
				error: null,
				createdAt: 1,
				updatedAt: 1,
				finishedAt: null,
			};
			db.jobs.set(job.id, job);
			return json({ job }, 202);
		}
		const jobRoute = /^\/api\/storage\/jobs\/([\w-]+)$/.exec(p);
		if (jobRoute) {
			const job = db.jobs.get(jobRoute[1] ?? "");
			if (!job) return error(404, "not_found", "Job not found.");
			const done: StorageJob = {
				...job,
				status: "succeeded",
				bytesDone: 1000,
				progress: 1,
				result: { sha256: "ab", expected: "ab", match: true },
				finishedAt: 2,
			};
			db.jobs.set(job.id, done);
			return json({ job: done });
		}

		// --- Keys
		if (p === "/api/keys" && m === "POST") {
			db.createdKeys.push(body);
			return json(
				{ key: { ...KEY, id: "new1", name: (body as { name: string }).name }, secret: "knm_new1_s3cret" },
				201,
			);
		}
		if (p === "/api/keys" && m === "GET") return json({ data: [KEY], nextCursor: null });

		// --- Batch: each request goes through this same router.
		if (p === "/api/batch" && m === "POST") {
			const b = body as {
				requests: { method: string; path: string; body?: unknown }[];
				stopOnError?: boolean;
			};
			const results: { status: number; skipped: boolean; etag: string | null; body: unknown }[] = [];
			let stopped = false;
			for (const r of b.requests) {
				if (stopped) {
					results.push({ status: 0, skipped: true, etag: null, body: null });
					continue;
				}
				const subUrl = new URL(`/api${r.path}`, url.origin);
				const res = await route({
					method: r.method,
					url: subUrl,
					headers: new Headers(),
					body: r.body,
					raw: new Uint8Array(),
				});
				results.push({ status: res.status, skipped: false, etag: null, body: await res.json() });
				if (res.status >= 400 && b.stopOnError) stopped = true;
			}
			return json({ results });
		}

		// --- Events (SSE)
		if (p === "/api/events/stream") {
			const after = Number(headers.get("last-event-id") ?? q.get("cursor") ?? 0);
			const pending = db.events.filter((e) => e.id > after).slice(0, db.streamBatch);
			const lines = [": hello\n\n", "retry: 10\n\n"];
			for (const e of pending) lines.push(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
			return new Response(lines.join(""), { headers: { "content-type": "text/event-stream" } });
		}

		return error(404, "not_found", `${m} ${p}`);
	}

	let shared = new Uint8Array();
	/** sinkParts: reads the body, returns a view of `shared` as long as it was. */
	async function sink(req: Request): Promise<Uint8Array> {
		let length = 0;
		if (req.body) for await (const chunk of req.body) length += chunk.length;
		if (shared.length < length) shared = new Uint8Array(length);
		return shared.subarray(0, length);
	}

	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			// --- R2 part PUTs (presigned; no auth; binary bodies)
			const r2 = /^\/r2\/([\w-]+)\/(\d+)$/.exec(url.pathname);
			if (r2 && req.method === "PUT") {
				const n = Number(r2[2]);
				if (calls.failOnce.delete(n)) return new Response("try later", { status: 503 });
				calls.put.push(n);
				const bytes = options.sinkParts ? await sink(req) : new Uint8Array(await req.arrayBuffer());
				uploads.get(r2[1] ?? "")?.parts.set(n, bytes);
				return new Response(null, { headers: { etag: `"etag-${n}-${bytes.length}"` } });
			}

			const raw =
				req.method === "GET" || req.method === "HEAD"
					? new Uint8Array()
					: new Uint8Array(await req.arrayBuffer());
			const isJson = (req.headers.get("content-type") ?? "").includes("json");
			let body: unknown;
			if (raw.length > 0 && isJson) {
				const text = new TextDecoder().decode(raw);
				try {
					body = JSON.parse(text);
				} catch {
					body = text;
				}
			}
			requests.push({
				method: req.method,
				path: url.pathname,
				search: url.search,
				headers: req.headers,
				body,
			});

			const injected = once.get(`${req.method} ${url.pathname}`)?.shift();
			if (injected) return injected();

			// --- Signed media (no auth)
			if (/^\/img\/(.+)$/.test(url.pathname)) {
				return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
					headers: { "content-type": "image/jpeg" },
				});
			}
			const dl = /^\/dl\/(.+)$/.exec(url.pathname);
			if (dl) {
				const bytes = db.files.get(dl[1] ?? "");
				if (!bytes) return new Response("no such file", { status: 404 });
				const range = /^bytes=(\d+)-$/.exec(req.headers.get("range") ?? "");
				if (!range || !db.rangeSupport) {
					return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
				}
				const start = Number(range[1]);
				if (start >= bytes.length) {
					return new Response(null, { status: 416, headers: { "content-range": `bytes */${bytes.length}` } });
				}
				return new Response(bytes.slice(start), {
					status: 206,
					headers: { "content-range": `bytes ${start}-${bytes.length - 1}/${bytes.length}` },
				});
			}

			// --- Auth, idempotent replay, routes
			if (options.apiKey && req.headers.get("authorization") !== `Bearer ${options.apiKey}`) {
				return error(401, "invalid_api_key", "invalid API key");
			}
			const key = req.headers.get("idempotency-key");
			const replayKey = key ? `${req.method} ${url.pathname}${url.search} ${key}` : null;
			const replay = replayKey ? idempotent.get(replayKey) : undefined;
			if (replay) return json(replay.body, replay.status, { "idempotent-replayed": "true" });
			const res = await route({ method: req.method, url, headers: req.headers, body, raw });
			if (replayKey && res.status < 500) {
				idempotent.set(replayKey, { status: res.status, body: await res.clone().json() });
			}
			return res;
		},
	});

	return {
		server,
		uploads,
		calls,
		requests,
		db,
		origin: `http://localhost:${server.port}`,
		/** The newest multipart upload for a video's file. */
		uploadFor(videoId: string, role: FileRole): FakeUpload | undefined {
			return [...uploads.values()].filter((u) => u.videoId === videoId && u.role === role).at(-1);
		},
		/**
		 * An upload the v1 CLI started: the server has it (method null, R2's id
		 * as uploadId) with the parts in `landed` already in storage.
		 */
		seedUpload(
			videoId: string,
			role: FileRole,
			uploadId: string,
			bytes: Uint8Array,
			landed: number[],
			filename: string,
		) {
			const upload: FakeUpload = {
				uploadId,
				videoId,
				role,
				key: `raw/${videoId}/${role}/${filename}`,
				size: bytes.length,
				partSize: defaultPartSize,
				parts: new Map(),
				completed: null,
			};
			for (const n of landed) {
				const start = (n - 1) * defaultPartSize;
				upload.parts.set(n, bytes.slice(start, Math.min(start + defaultPartSize, bytes.length)));
			}
			uploads.set(uploadId, upload);
			setFile(videoId, role, {
				status: "uploading",
				method: null,
				filename,
				sizeBytes: bytes.length,
				uploadId,
			});
			return upload;
		},
		/** The next request to `METHOD /path` gets this response instead. */
		respondOnce(route: string, response: () => Response) {
			const queue = once.get(route) ?? [];
			queue.push(response);
			once.set(route, queue);
		},
		apiError(
			status: number,
			code: string,
			message = code,
			headers: Record<string, string> = {},
			extra: Record<string, unknown> = {},
		) {
			return () =>
				Response.json(
					{
						error: {
							code,
							message,
							hint: `server hint for ${code}`,
							docs: "",
							requestId: "req_fake",
							...extra,
						},
					},
					{ status, headers },
				);
		},
		reset() {
			requests.length = 0;
			once.clear();
		},
	};
}
