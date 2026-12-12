// window.kinemaDesktop v1: the contract between the preload bridge and the
// Kinema web client (documented in apps/desktop/BRIDGE.md). Types only, plus the
// IPC channel names main and preload share.

export const BRIDGE_VERSION = 1;

export const IPC = {
	bridgeNonce: "kinema:v1:bridge-nonce",
	openWorkspace: "kinema:v1:open-workspace",
	listWorkspaces: "kinema:v1:list-workspaces",
	closeWorkspace: "kinema:v1:close-workspace",
	mediaUrl: "kinema:v1:media-url",
	revealInFinder: "kinema:v1:reveal-in-finder",
	publish: "kinema:v1:publish",
	presenterSubscribe: "kinema:v1:presenter-subscribe",
	/** main → renderer */
	presenter: "kinema:v1:presenter",
	/** main → renderer */
	workspacesChanged: "kinema:v1:workspaces-changed",
	// Card offload (an optional bridge member, `cardOffload`; see CardOffloadBridge)
	offloadState: "kinema:v1:offload-state",
	offloadChooseDestination: "kinema:v1:offload-choose-destination",
	offloadStart: "kinema:v1:offload-start",
	offloadDismiss: "kinema:v1:offload-dismiss",
	offloadCancel: "kinema:v1:offload-cancel",
	offloadResume: "kinema:v1:offload-resume",
	offloadRetryUploads: "kinema:v1:offload-retry-uploads",
	offloadEject: "kinema:v1:offload-eject",
	offloadForget: "kinema:v1:offload-forget",
	/** main → renderer */
	offloadChanged: "kinema:v1:offload-changed",
} as const;

/** A file in an opened workspace: its workspace id and its path relative to the workspace root. */
export type FileRef = { workspaceId: string; path: string };

export type LocalWorkspace = {
	id: string;
	root: string;
	name: string;
	/** The workspace's top-level folder in the local Kinema, and one child per indexed folder. */
	folderId: string | null;
	folders: { path: string; kind: "raw" | "cut"; folderId: string | null }[];
	videoCount: number;
	missingCount: number;
	pendingCount: number;
	configPath: string;
	configError: string | null;
	watching: boolean;
};

/** An agent asked the window to show something (POST /api/local/present). */
export type PresenterEvent = {
	type: "present";
	/** A video in the local Kinema. */
	videoId: string;
	/** Seconds to seek to. */
	t: number | null;
	/** Loop or highlight a stretch, in seconds. */
	range: { start: number; end: number } | null;
	/** Open compare view against this video (another version or variant). */
	compareWith: string | null;
	/** Open this comment's thread. */
	showCommentId: string | null;
	/** The workspace that holds the video's file, when it is a local file. */
	workspaceId: string | null;
	requestedAt: number;
};

export type PublishOptions = {
	/** Cloud folder to publish into. */
	folderId: string;
	/** Publish as a new version of this cloud video. */
	versionOf?: string;
	/** Label the published video as this variant. */
	variant?: string;
};

export type PublishResult = {
	cloudVideoId: string;
	server: string;
	/** The CLI's JSON summary of the upload. */
	upload: unknown;
};

/** What `localApi` resolves to: a Response-like object (a real Response can't cross the context bridge). */
export type LocalApiResponse = {
	ok: boolean;
	status: number;
	statusText: string;
	headers: Record<string, string>;
	text(): Promise<string>;
	json(): Promise<unknown>;
	arrayBuffer(): Promise<ArrayBuffer>;
	/** Streams the body as text chunks (Server-Sent Events). Returns a function that stops reading. */
	stream(onChunk: (chunk: string) => void, onEnd?: (error: string | null) => void): () => void;
};

// ---------------------------------------------------------------------------
// Card offload: a camera card (e.g. a Sony XAVC CFexpress card) is copied to a
// drive, every copy is verified by SHA-256, the card is reported safe to
// eject, and the clips upload from the verified copy to the cloud Kinema.

/** A folder in the cloud Kinema, as the web client picked it. */
export type OffloadFolder = { id: string; name: string };

/** A place the prompt offers to copy to: a mounted drive, or the last folder used. */
export type OffloadDestination = {
	path: string;
	label: string;
	/** Free space there, in bytes; null when it can't be read. */
	freeBytes: number | null;
	kind: "last" | "volume";
};

/** A card that was just mounted and is waiting for the user's answer (nothing copies until start). */
export type DetectedCard = {
	id: string;
	volumeName: string;
	mountPath: string;
	/** The camera layout that recognised it, e.g. { id: "sony-xavc", name: "Sony XAVC" }. */
	layout: { id: string; name: string };
	clipCount: number;
	clipBytes: number;
	/** Every file that will be copied (clips, sidecars, the camera's index files). */
	fileCount: number;
	totalBytes: number;
	detectedAt: number;
	/** The volume name plus the date, e.g. "A042_2026-12-10". */
	defaultName: string;
	/** An unfinished offload of this card; starting with the same destination and name resumes it. */
	resumable: { jobId: string; destination: string; cardName: string } | null;
};

export type OffloadPhase = "copying" | "verifying" | "verified" | "paused" | "failed";

export type OffloadProblemCode =
	| "card_removed"
	| "destination_missing"
	| "destination_full"
	| "permission_denied"
	| "mismatch"
	| "io_error"
	| "cancelled";

export type OffloadProblem = { code: OffloadProblemCode; message: string; path: string | null };

export type OffloadProgress = {
	bytesDone: number;
	bytesTotal: number;
	filesDone: number;
	filesTotal: number;
	/** Path relative to the card root. */
	currentFile: string | null;
	bytesPerSecond: number | null;
	etaSeconds: number | null;
};

export type OffloadUploadStatus =
	| "queued"
	| "checking"
	| "uploading"
	| "done"
	| "skipped"
	| "failed"
	| "blocked";

export type OffloadUpload = {
	/** Path relative to the card root, e.g. "PRIVATE/M4ROOT/CLIP/C0001.MP4". */
	path: string;
	status: OffloadUploadStatus;
	/** The cloud video, once created (or the existing one when skipped as a duplicate). */
	videoId: string | null;
	/** 0..1 for the current stage while uploading. */
	fraction: number | null;
	stage: "proxy" | "source" | null;
	message: string | null;
};

export type OffloadJob = {
	id: string;
	cardName: string;
	volumeName: string;
	mountPath: string;
	layoutName: string;
	/** `<destination>/<card name>`: where the copy is. */
	copyRoot: string;
	folder: OffloadFolder;
	phase: OffloadPhase;
	/** Every file copied and verified. Only then may the card be ejected. */
	safeToEject: boolean;
	cardPresent: boolean;
	ejected: boolean;
	copy: OffloadProgress;
	verify: OffloadProgress;
	mismatches: { path: string; expected: string; actual: string }[];
	problem: OffloadProblem | null;
	uploads: {
		total: number;
		done: number;
		skipped: number;
		failed: number;
		/** False until the copy is verified: nothing uploads from an unverified copy. */
		started: boolean;
		items: OffloadUpload[];
	};
	startedAt: number;
	finishedAt: number | null;
};

export type OffloadState = {
	/** Cards waiting for an answer. */
	cards: DetectedCard[];
	jobs: OffloadJob[];
	/** The last choices, offered first next time. */
	prefs: { destination: string | null; folder: OffloadFolder | null };
	destinations: OffloadDestination[];
};

export type OffloadStartOptions = {
	cardId: string;
	/** An absolute folder; the copy goes to `<destination>/<cardName>/`. */
	destination: string;
	cardName: string;
	folder: OffloadFolder;
};

/**
 * `window.kinemaDesktop.cardOffload`: present only in builds that have card
 * offload (the bridge stays version 1; check for the member).
 */
export type CardOffloadBridge = {
	state(): Promise<OffloadState>;
	/** Called on every change (throttled while copying). Returns an unsubscribe function. */
	onState(callback: (state: OffloadState) => void): () => void;
	/** The native folder picker; null when cancelled. */
	chooseDestination(): Promise<string | null>;
	start(options: OffloadStartOptions): Promise<OffloadJob>;
	/** "Not now": forgets the prompt until the card is mounted again. */
	dismiss(cardId: string): Promise<void>;
	/** Stops copying or verifying; the manifest keeps what is done, so resume continues. */
	cancel(jobId: string): Promise<void>;
	resume(jobId: string): Promise<void>;
	retryUploads(jobId: string): Promise<void>;
	/** `diskutil eject` on the card. Refused unless the job is safe to eject. */
	eject(jobId: string): Promise<void>;
	/** Removes a finished or failed job from the list (the copy and its manifest stay on disk). */
	forget(jobId: string): Promise<void>;
};

export type KinemaDesktopBridge = {
	version: typeof BRIDGE_VERSION;
	openWorkspace(): Promise<LocalWorkspace | null>;
	listWorkspaces(): Promise<LocalWorkspace[]>;
	closeWorkspace(id: string): Promise<void>;
	localApi(
		path: string,
		init?: { method?: string; headers?: Record<string, string>; body?: string },
	): Promise<LocalApiResponse>;
	mediaUrl(fileRef: FileRef): Promise<string>;
	revealInFinder(target: FileRef | string): Promise<void>;
	onPresenter(callback: (event: PresenterEvent) => void): () => void;
	onWorkspacesChanged(callback: (workspaces: LocalWorkspace[]) => void): () => void;
	publish(localVideoId: string, options: PublishOptions): Promise<PublishResult>;
	/** Card offload; absent in desktop builds that predate it. */
	cardOffload?: CardOffloadBridge;
};
