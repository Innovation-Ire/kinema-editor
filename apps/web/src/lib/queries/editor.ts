import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError } from "#/lib/api.ts";
import type { Annotation } from "#shared/annotations.ts";
import type { Comment } from "#shared/contract.ts";
import { Sha256 } from "../../../../worker/storage/sha256.ts";

export type EditorSearch = { project?: string; sequence?: string; revision?: string; comment?: string };
export function editorSearch(search: Record<string, unknown>): EditorSearch {
	const result: EditorSearch = {};
	for (const key of ["project", "sequence", "revision", "comment"] as const) {
		const value = search[key];
		if (typeof value === "string" && value.length > 0 && value.length <= 256) result[key] = value;
	}
	return result;
}

// Same-origin DTO boundary: host credentials and filesystem paths never enter these responses.
export type EditorSession = {
	hostId: string;
	setupRequired: boolean;
	csrfToken: string;
	user: { id: string; name: string; role: "owner" | "reviewer" } | null;
	devices: { id: string; name: string; current: boolean; lastSeenAt: string }[];
};
export type EditorRange = { startFrame: number; endFrame: number; occurrenceId?: string };
export type EditorAction = "discussion" | "ask" | "edit";
export type EditorOrigin = { commentId: string; videoId: string; parentId: string; revisionId: string };
export type EditorRequestInput = {
	action: EditorAction;
	annotation?: Annotation;
	annotationFrame?: number;
	text: string;
	expectedRevisionId: string;
	range?: EditorRange;
	origin?: EditorOrigin;
	followUpRequestId?: string;
	idempotencyKey: string;
};
export type EditorRevision = {
	id: string;
	name: string;
	parentId: string | null;
	createdAt: string;
	durationFrames: number;
	frameRate: { numerator: number; denominator: number };
	width: number;
	height: number;
	videoId: string | null;
	previewUrl: string | null;
	summary: string;
};
export type EditorJob = {
	id: string;
	requestId: string | null;
	revisionId: string;
	state:
		| "queued"
		| "working"
		| "searching"
		| "inspecting"
		| "downloading"
		| "rendering"
		| "awaiting_clarification"
		| "published"
		| "cancelled"
		| "failed";
	progress: number | null;
	message: string | null;
	canCancel: boolean;
	canRetry: boolean;
	artifactUrl?: string;
	resultRevisionId?: string;
};
export type EditorMessage = {
	id: string;
	author: string;
	agent: boolean;
	text: string;
	createdAt: string;
	action: EditorAction;
	revisionId: string;
	requestId?: string;
	jobId?: string;
	resultRevisionId?: string;
	range?: EditorRange;
	origin?: EditorOrigin;
};
export type EditorDrive = {
	status: "disconnected" | "connected" | "paused" | "expired";
	folderId: string | null;
	folderName: string | null;
	includeDescendants: boolean;
	autonomousSourcing: boolean;
	lastScanAt: string | null;
	cacheBytes: number;
	maxDownloadBytes: number;
	maxCacheBytes: number;
	scope: string;
};
export type EditorModel = {
	status: "disconnected" | "connected" | "expired" | "limited";
	model: string | null;
	reasoning: string | null;
	verifiedAt: string | null;
	backgroundAuthorized: boolean;
	message: string | null;
};
export type EditorProject = { id: string; name: string; sequences: { id: string; name: string }[] };
export type EditorSequence = {
	id: string;
	projectId: string;
	name: string;
	currentRevisionId: string;
	revisions: EditorRevision[];
	messages: EditorMessage[];
	jobs: EditorJob[];
	comments: Comment[];
	drive: EditorDrive;
	model: EditorModel;
};
export type EditorExportFormat = "mp4" | "otio" | "portable";
export type EditorPreflight = {
	id: string;
	revisionId: string;
	format: EditorExportFormat;
	totalBytes: number | null;
	blockers: string[];
	warnings: { id: string; message: string; requiresAcceptance: boolean }[];
	compatibility: string[];
};
export type EditorAuthorization = { instructions?: string };

export type EditorCompare = { fromRevisionId: string; toRevisionId: string; changes: string[] };

export const editorKey = (session: EditorSession) =>
	["editor", globalThis.location?.origin ?? "", session.hostId, session.user?.id ?? "anonymous"] as const;
export const editorPath = (kind: "projects" | "sequences" | "jobs" | "devices", id: string) =>
	`/${kind}/${encodeURIComponent(id)}`;

export function driveFolderId(input: string) {
	const value = input.trim();
	if (/^[\w-]{1,256}$/.test(value)) return value;
	return /^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]{1,256})\/?(?:[?#].*)?$/.exec(
		value,
	)?.[1];
}

export async function editorApi<T>(
	path: string,
	options: { session?: EditorSession; body?: unknown; signal?: AbortSignal; method?: "DELETE" } = {},
): Promise<T> {
	const response = await fetch(`/api/editor${path}`, {
		method: options.method ?? (options.body === undefined ? "GET" : "POST"),
		credentials: "same-origin",
		signal: options.signal,
		headers:
			options.body === undefined && !options.method
				? {}
				: { "content-type": "application/json", "x-csrf-token": options.session?.csrfToken ?? "" },
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
	});
	if (!response.ok) {
		const body = await response.json().catch(() => null);
		throw new ApiRequestError(
			response.status,
			body?.error?.code ?? "editor_error",
			body?.error?.message ?? `Host request failed (${response.status})`,
		);
	}
	if (response.status === 204) return undefined as T;
	return response.json() as Promise<T>;
}
export const editorSessionKey = () => ["editor-session", globalThis.location?.origin ?? ""] as const;
export async function clearEditorIdentity(client: QueryClient, session?: EditorSession) {
	if (session)
		client.setQueryData(editorSessionKey(), { ...session, user: null, devices: [], csrfToken: "" });
	await client.cancelQueries({ queryKey: ["editor"] });
	client.removeQueries({ queryKey: ["editor"] });
}
export async function acceptEditorSession(client: QueryClient, next: EditorSession) {
	const previous = client.getQueryData<EditorSession>(editorSessionKey());
	if (!previous || previous.hostId !== next.hostId || previous.user?.id !== next.user?.id)
		await clearEditorIdentity(client);
	return next;
}
export function useEditorSession(enabled = true) {
	const client = useQueryClient();
	return useQuery({
		queryKey: editorSessionKey(),
		enabled,
		queryFn: async ({ signal }) => {
			const next = await editorApi<EditorSession>("/session", { signal });
			signal.throwIfAborted();
			return acceptEditorSession(client, next);
		},
		retry: false,
		refetchInterval: 30_000,
	});
}
export function useEditorProjects(session: EditorSession) {
	return useQuery({
		queryKey: [...editorKey(session), "projects"],
		queryFn: ({ signal }) => editorApi<{ projects: EditorProject[] }>("/projects", { signal }),
		enabled: !!session.user,
	});
}
export function useEditorSequence(session: EditorSession, id: string) {
	const client = useQueryClient();
	return useQuery({
		queryKey: [...editorKey(session), "sequence", id],
		queryFn: async ({ signal }) => {
			try {
				return await editorApi<EditorSequence>(editorPath("sequences", id), { signal });
			} catch (error) {
				if (error instanceof ApiRequestError && error.status === 401) {
					client.removeQueries({ queryKey: editorKey(session) });
					void client.invalidateQueries({ queryKey: ["editor-session"] });
				}
				throw error;
			}
		},
		enabled: !!session.user && !!id,
		refetchInterval: 3_000,
		retry: false,
	});
}
export function useEditorCommand<T = unknown>(session: EditorSession) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: ({ path, body }: { path: string; body: unknown }) => editorApi<T>(path, { session, body }),
		onSuccess: async (_data, { path }) => {
			if (["/sign-out", "/sign-in", "/setup"].includes(path)) {
				await client.cancelQueries({ queryKey: editorSessionKey() });
				await clearEditorIdentity(client, session);
			}
			void client.invalidateQueries({ queryKey: editorKey(session) });
			void client.invalidateQueries({ queryKey: ["editor-session"] });
		},
		onError: (error, { path }) => {
			if (path === "/model/verify")
				void client.invalidateQueries({ queryKey: [...editorKey(session), "model"] });
			if (error instanceof ApiRequestError && (error.status === 401 || error.status === 403)) {
				client.removeQueries({ queryKey: editorKey(session) });
				void client.invalidateQueries({ queryKey: ["editor-session"] });
			}
		},
	});
}

export function parseEditorRange(
	start: string,
	end: string,
	durationFrames: number,
): EditorRange | undefined {
	if (!start && !end) return undefined;
	const startFrame = Number(start),
		endFrame = Number(end);
	if (
		!start ||
		!end ||
		!Number.isSafeInteger(startFrame) ||
		!Number.isSafeInteger(endFrame) ||
		startFrame < 0 ||
		endFrame <= startFrame ||
		endFrame > durationFrames
	)
		throw new Error("Choose a valid frame range: start is inclusive, end is exclusive.");
	return { startFrame, endFrame };
}
export function canCreateEditorExport(
	preflight: EditorPreflight,
	fullOriginalConsent: boolean,
	acceptedWarnings: string[],
) {
	return (
		preflight.blockers.length === 0 &&
		(preflight.format !== "portable" || fullOriginalConsent) &&
		preflight.warnings.every(
			(warning) => !warning.requiresAcceptance || acceptedWarnings.includes(warning.id),
		)
	);
}

export type EditorMedia = {
	id: string;
	name: string;
	state: "ready" | "importing" | "missing" | "changed" | "failed";
	durationFrames: number;
	frameRate: { numerator: number; denominator: number };
	bytes: number;
	message?: string;
};
export type EditorMediaCatalogue = { media: EditorMedia[]; roots: { id: string; name: string }[] };
export type EditorSourceRange = { mediaId: string; sourceInFrame: number; sourceOutFrame: number };
export type EditorUpload = {
	id: string;
	offset: number;
	size: number;
	state: "uploading" | "verifying" | "complete" | "cancelled";
	chunkBytes: number;
};
export function useEditorMedia(session: EditorSession, projectId: string) {
	return useQuery({
		queryKey: [...editorKey(session), "media", projectId],
		queryFn: async ({ signal }) => {
			const result = await editorApi<{
				media: (
					| EditorMedia
					| {
							id: string;
							filename: string;
							size: number;
							descriptor: { durationFrames: number; frameRate: { numerator: number; denominator: number } };
					  }
				)[];
				roots?: EditorMediaCatalogue["roots"];
			}>(`${editorPath("projects", projectId)}/media`, { signal });
			return {
				roots: result.roots ?? [],
				media: result.media.map((asset) =>
					"state" in asset
						? asset
						: {
								id: asset.id,
								name: asset.filename,
								bytes: asset.size,
								state: "ready" as const,
								durationFrames: asset.descriptor.durationFrames,
								frameRate: asset.descriptor.frameRate,
							},
				),
			};
		},
		enabled: !!projectId,
		refetchInterval: 3000,
	});
}
export function editorSourceRanges(
	selections: { mediaId: string; start: string; end: string }[],
	media: EditorMedia[],
): EditorSourceRange[] {
	if (selections.length === 0) throw new Error("Choose at least one verified source for the sequence.");
	return selections.map((selection) => {
		const asset = media.find((asset) => asset.id === selection.mediaId);
		if (!asset || asset.state !== "ready")
			throw new Error("Every selected source must be verified and available.");
		const range = parseEditorRange(selection.start, selection.end, asset.durationFrames);
		if (!range) throw new Error("Set both source frame boundaries.");
		return { mediaId: asset.id, sourceInFrame: range.startFrame, sourceOutFrame: range.endFrame };
	});
}
export async function editorUploadChunk(
	session: EditorSession,
	uploadId: string,
	projectId: string,
	offset: number,
	chunk: Blob,
	signal?: AbortSignal,
): Promise<{ offset: number }> {
	const response = await fetch(
		`/api/editor/projects/${encodeURIComponent(projectId)}/uploads/${encodeURIComponent(uploadId)}`,
		{
			method: "PUT",
			credentials: "same-origin",
			headers: {
				"x-csrf-token": session.csrfToken,
				"content-type": "application/octet-stream",
				"upload-offset": String(offset),
			},
			body: chunk,
			signal,
		},
	);
	if (!response.ok) {
		const body = await response.json().catch(() => null);
		throw new ApiRequestError(
			response.status,
			body?.error?.code ?? "upload_error",
			body?.error?.message ?? `Upload failed (${response.status}). Resume to check the host offset.`,
		);
	}
	return response.json() as Promise<{ offset: number }>;
}

export type EditorUploadStatus = {
	id: string;
	offset: number;
	size: number;
	expiresAt: number;
	mediaId: string | null;
};
export const editorUploadState = (status: EditorUploadStatus): EditorUpload => ({
	...status,
	state: status.mediaId ? "complete" : "uploading",
	chunkBytes: 8 * 1024 * 1024,
});
export const EDITOR_HASH_CHUNK_BYTES = 1024 * 1024;
export async function editorFileChecksum(
	file: Blob,
	signal?: AbortSignal,
	onProgress?: (fraction: number) => void,
) {
	const hasher = new Sha256();
	signal?.throwIfAborted();
	for (let offset = 0; offset < file.size; offset += EDITOR_HASH_CHUNK_BYTES) {
		signal?.throwIfAborted();
		const bytes = await file
			.slice(offset, Math.min(offset + EDITOR_HASH_CHUNK_BYTES, file.size))
			.arrayBuffer();
		signal?.throwIfAborted();
		hasher.update(new Uint8Array(bytes));
		onProgress?.(Math.min(1, (offset + bytes.byteLength) / file.size));
		// Yield between bounded chunks so cancellation and UI input are serviced.
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
	signal?.throwIfAborted();
	return hasher.digestHex();
}
