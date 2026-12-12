// Example objects for the registry's request/response examples, shared so
// every example uses the same ids and names. apps/worker/test/registry.test.ts
// parses every example against its operation's schemas, so these must stay
// valid instances of shared/contract.ts and shared/api.ts.

import type { ApiKey, KinemaEvent, Webhook, WebhookDelivery } from "../api.ts";
import type {
	Comment,
	Folder,
	Team,
	User,
	UserSummary,
	Video,
	VideoFile,
	VideoSummary,
} from "../contract.ts";

export const T0 = 1_765_000_000_000;

export const EX_USER: User = {
	id: "u_ada",
	name: "Ada Lovelace",
	email: "ada@example.com",
	avatarUrl: null,
	role: "member",
	createdAt: T0 - 86_400_000,
};
export const EX_USER_SUMMARY: UserSummary = {
	id: EX_USER.id,
	name: EX_USER.name,
	email: EX_USER.email,
	avatarUrl: null,
};
export const EX_ADMIN: User = {
	id: "u_grace",
	name: "Grace Hopper",
	email: "grace@example.com",
	avatarUrl: null,
	role: "admin",
	createdAt: T0 - 172_800_000,
};

export const EX_TEAM: Team = {
	id: "t_acme",
	name: "Acme",
	slug: "acme",
	createdAt: T0 - 172_800_000,
	updatedAt: T0 - 172_800_000,
	etag: String(T0 - 172_800_000),
	counts: { members: 4, folders: 12, videos: 87, cuts: 9, rawClips: 61, comments: 140, openComments: 17 },
	storage: { bytes: 912_000_000_000, sourceBytes: 880_000_000_000, proxyBytes: 32_000_000_000 },
};

export const EX_FOLDER: Folder = {
	id: "f_launch",
	parentId: null,
	name: "Launch film",
	description: "Spring launch, all cuts and footage.",
	createdAt: T0 - 50_000_000,
	updatedAt: T0 - 40_000_000,
	etag: String(T0 - 40_000_000),
};
export const EX_SUBFOLDER: Folder = {
	id: "f_day1",
	parentId: EX_FOLDER.id,
	name: "Day 1 footage",
	description: null,
	createdAt: T0 - 45_000_000,
	updatedAt: T0 - 45_000_000,
	etag: String(T0 - 45_000_000),
};

export function exFile(role: "source" | "proxy", ready = true): VideoFile {
	return {
		role,
		status: ready ? "ready" : "missing",
		method: ready ? "multipart" : null,
		filename: ready ? (role === "source" ? "launch_v3.mov" : "launch_v3_proxy.mp4") : null,
		contentType: ready ? (role === "source" ? "video/quicktime" : "video/mp4") : null,
		sizeBytes: ready ? (role === "source" ? 21_474_836_480 : 734_003_200) : null,
		uploadedBytes: null,
		uploadedFraction: null,
		width: ready ? (role === "source" ? 3840 : 1920) : null,
		height: ready ? (role === "source" ? 2160 : 1080) : null,
		sha256: null,
		importUrl: null,
		error: null,
		uploadId: null,
	};
}

export const EX_VIDEO: Video = {
	id: "v_launch3",
	folderId: EX_FOLDER.id,
	kind: "cut",
	title: "Launch film",
	description: null,
	status: "ready",
	workflowStatus: "review",
	resolutionTier: "2160p",
	pendingResolutionTier: null,
	stackId: "v_launch1",
	versionNumber: 3,
	variant: null,
	picked: false,
	isHead: true,
	durationSeconds: 92.4,
	width: 3840,
	height: 2160,
	frameRate: 24,
	codec: "h264",
	thumbnailTimeSeconds: null,
	uploadedBy: EX_USER_SUMMARY,
	source: exFile("source"),
	proxy: exFile("proxy"),
	commentCount: 5,
	unresolvedCommentCount: 2,
	errorMessage: null,
	createdAt: T0 - 3_600_000,
	updatedAt: T0 - 600_000,
	etag: String(T0 - 600_000),
};

/** A fresh video awaiting files. */
export const EX_NEW_VIDEO: Video = {
	...EX_VIDEO,
	id: "v_new",
	stackId: "v_new",
	versionNumber: 1,
	title: "Interview A-cam",
	kind: "raw",
	status: "uploading",
	resolutionTier: "1080p",
	durationSeconds: null,
	width: null,
	height: null,
	frameRate: null,
	codec: null,
	source: exFile("source", false),
	proxy: exFile("proxy", false),
	commentCount: 0,
	unresolvedCommentCount: 0,
	createdAt: T0,
	updatedAt: T0,
	etag: String(T0),
};

export const EX_VARIANT_WARM: Video = {
	...EX_VIDEO,
	id: "v_launch3_warm",
	variant: "Warm",
	picked: true,
	isHead: true,
	commentCount: 1,
	unresolvedCommentCount: 1,
};
export const EX_VARIANT_STEEL: Video = {
	...EX_VIDEO,
	id: "v_launch3_steel",
	variant: "Steel blue",
	picked: false,
	isHead: false,
	commentCount: 0,
	unresolvedCommentCount: 0,
};

export const EX_RAW: Video = {
	...EX_VIDEO,
	id: "v_raw_a001",
	stackId: "v_raw_a001",
	versionNumber: 1,
	kind: "raw",
	title: "A001_C014",
	folderId: EX_SUBFOLDER.id,
	resolutionTier: "1080p",
	commentCount: 0,
	unresolvedCommentCount: 0,
};

export function summary(video: Video): VideoSummary {
	return {
		id: video.id,
		folderId: video.folderId,
		kind: video.kind,
		title: video.title,
		status: video.status,
		workflowStatus: video.workflowStatus,
		stackId: video.stackId,
		versionNumber: video.versionNumber,
		variant: video.variant,
		durationSeconds: video.durationSeconds,
		unresolvedCommentCount: video.unresolvedCommentCount,
		updatedAt: video.updatedAt,
	};
}

export const EX_COMMENT: Comment = {
	id: "c_logo",
	videoId: EX_VIDEO.id,
	stackId: EX_VIDEO.stackId,
	folderId: EX_FOLDER.id,
	parentId: null,
	author: { ...EX_USER_SUMMARY, via: null },
	text: "Logo is too small here.",
	timestampSeconds: 12.5,
	timecode: "00:00:12:12",
	range: null,
	annotation: null,
	resolved: false,
	createdAt: T0 - 300_000,
	updatedAt: T0 - 300_000,
	editedAt: null,
	etag: String(T0 - 300_000),
	mentions: [],
	attachments: [],
};
export const EX_AGENT_COMMENT: Comment = {
	...EX_COMMENT,
	id: "c_music",
	author: { ...EX_USER_SUMMARY, via: { keyId: "k_agent", keyName: "Review agent" } },
	text: "Music swells before the title card; try holding it two seconds.",
	timestampSeconds: 41.2,
	timecode: "00:00:41:04",
	range: { start: 41.2, end: 45 },
	createdAt: T0 - 120_000,
	updatedAt: T0 - 120_000,
	etag: String(T0 - 120_000),
};
export const EX_REPLY: Comment = {
	...EX_COMMENT,
	id: "c_logo_reply",
	parentId: EX_COMMENT.id,
	text: "Fixed in v4.",
	createdAt: T0 - 60_000,
	updatedAt: T0 - 60_000,
	etag: String(T0 - 60_000),
};

export const EX_KEY: ApiKey = {
	id: "k_agent",
	name: "Review agent",
	hint: "knm_Ab3dQ8pL",
	scopes: ["team:read", "folders:read", "videos:read", "media:read", "comments:read", "comments:write"],
	constraints: { folderIds: [EX_FOLDER.id], videoKinds: null, allowedIps: null, rateLimitPerMinute: null },
	owner: EX_USER_SUMMARY,
	createdByKeyId: null,
	createdAt: T0 - 7_200_000,
	expiresAt: T0 + 90 * 86_400_000,
	lastUsedAt: T0 - 60_000,
	revokedAt: null,
};

export const EX_WEBHOOK: Webhook = {
	id: "wh_ci",
	url: "https://ci.example.com/kinema",
	description: "Notify CI when a cut is approved",
	eventTypes: ["video.updated", "comment.created"],
	folderIds: null,
	enabled: true,
	disabledReason: null,
	owner: EX_USER_SUMMARY,
	createdByKeyId: null,
	createdAt: T0 - 3_600_000,
	lastDeliveryAt: T0 - 60_000,
	lastDeliveryStatus: 200,
};

export const EX_DELIVERY: WebhookDelivery = {
	id: "d_1",
	webhookId: EX_WEBHOOK.id,
	eventId: 1042,
	eventType: "comment.created",
	test: false,
	attempt: 1,
	status: 200,
	error: null,
	durationMs: 184,
	createdAt: T0 - 60_000,
	nextAttemptAt: null,
};

export const EX_EVENT: KinemaEvent = {
	id: 1042,
	type: "comment.created",
	createdAt: T0 - 300_000,
	teamId: EX_TEAM.id,
	folderId: EX_FOLDER.id,
	videoId: EX_VIDEO.id,
	commentId: EX_COMMENT.id,
	actor: { user: EX_USER_SUMMARY, keyId: null },
	data: { comment: EX_COMMENT },
};

/** The standard error envelope, for examples of failures. */
export function exError(code: string, message: string, hint?: string) {
	return {
		error: {
			code,
			message,
			...(hint ? { hint } : {}),
			docs: `https://kinema-api.example.com/docs.md#error-${code.replaceAll("_", "-")}`,
			requestId: "req_8f2c1a",
		},
	};
}
