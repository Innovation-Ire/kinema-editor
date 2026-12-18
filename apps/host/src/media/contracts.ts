/** Persistence adapters must use PostgreSQL; filesystem bytes are never application metadata. */
export type Rate = { numerator: number; denominator: number };
export type MediaDescriptor = {
	id: string;
	fingerprint: string;
	frameRate: Rate;
	durationFrames: number;
	hasVideo: boolean;
	hasAudio: boolean;
	variableFrameRate: boolean;
	sourceTimecode?: string;
	filename: string;
};
export type MediaRecord = {
	musicProvenance?: Record<string, Record<string, unknown>>;
	id: string;
	projectId: string;
	fingerprint: string;
	filename: string;
	contentType: string;
	size: number;
	path: string;
	descriptor: MediaDescriptor;
	probe: MediaProbe;
};
export type MediaProbe = {
	duration: number;
	streams: {
		index: number;
		kind: "video" | "audio";
		codec: string;
		width?: number;
		height?: number;
		rate?: Rate;
		sampleRate?: number;
		duration?: number;
		frameCount?: number;
		startTime?: number;
	}[];
	variableFrameRate: boolean;
	sourceTimecode?: string;
};
export type UploadRecord = {
	userId?: string;
	id: string;
	projectId: string;
	filename: string;
	contentType: string;
	size: number;
	checksum: string;
	offset: number;
	expiresAt: number;
	mediaId?: string;
};
export type TranscriptCue = { start: number; end: number; text: string };
export type InspectionOptions = {
	startSeconds?: number;
	endSeconds?: number;
	sampleCount?: number;
	adjacentFrames?: number;
};
export type LocalTranscription = { executable: string; modelPath: string; timeoutMs?: number };
export type TranscriptResult = { status: "ready" | "unavailable"; cues: TranscriptCue[]; reason?: string };
export interface MediaRepository {
	get(projectId: string, id: string): Promise<MediaRecord | null>;
	/** Unique (projectId, fingerprint); return the existing record on a retry. */
	/** Persist provenance with the original, merging on deduplication; guard runs before transaction commit. */
	put(record: MediaRecord, beforeCommit?: () => Promise<void>): Promise<MediaRecord>;
	relink(projectId: string, id: string, path: string): Promise<void>;
	createUpload(record: UploadRecord): Promise<void>;
	/** Hold a project-scoped advisory lock, including across filesystem work. */
	withUpload<T>(
		projectId: string,
		id: string,
		task: (record: UploadRecord, save: (next: UploadRecord) => Promise<void>) => Promise<T>,
	): Promise<T>;
	transcript(projectId: string, mediaId: string): Promise<TranscriptCue[] | null>;
	putTranscript?(projectId: string, mediaId: string, cues: TranscriptCue[]): Promise<void>;
}
export type MediaAction = "read" | "import" | "download" | "render" | "export";
export type Authorize<Context> = (context: Context, projectId: string, action: MediaAction) => Promise<void>;
export type ToolRunner = (
	tool: "ffmpeg" | "ffprobe",
	args: readonly string[],
	options?: {
		signal?: AbortSignal;
		timeoutMs?: number;
		onProgress?: (seconds: number) => void;
	},
) => Promise<string>;
export class MediaError extends Error {
	constructor(
		public readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "MediaError";
	}
}
