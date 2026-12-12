// Adapted from pingdotgg/lawn (MIT)
//
// Saves in-flight multipart uploads to IndexedDB so a closed tab, a crash or a
// dropped connection can carry on from the last finished part. A session is
// matched to a file by name, size and lastModified (reading bytes to hash a
// 90 GB clip is too slow to do before every upload), and is always reconciled
// with R2's own part list before it is trusted (browser-upload.ts).
import type { FileRole, ResolutionTier, VideoKind } from "#shared/contract.ts";

const DB_NAME = "kinema-upload-resume";
const DB_VERSION = 1;
const STORE_NAME = "sessions";
const FILE_INDEX = "by_file";
/** R2's lifecycle rule aborts unfinished multipart uploads after 7 days. */
const RESUME_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** What createVideoAndUpload was asked for, so a re-picked file resumes into the same video. */
export type UploadIntent = {
	folderId: string;
	kind: VideoKind;
	title: string;
	resolutionTier: ResolutionTier;
	/** A video id: the upload is a new version on top of its stack (cuts only). */
	versionOf: string | null;
	/** A video id: the upload is a new variant at its version (cuts only). */
	variantOf: string | null;
	/** The label of the new version's or variant's look. */
	variant: string | null;
};

export type ResumeSession = {
	/** `${videoId}:${role}` */
	id: string;
	videoId: string;
	role: FileRole;
	intent: UploadIntent | null;
	/** `${name}:${size}:${lastModified}` */
	fileKey: string;
	fileName: string;
	fileSize: number;
	fileLastModified: number;
	key: string;
	uploadId: string;
	partSizeBytes: number;
	partCount: number;
	completedParts: { partNumber: number; etag: string }[];
	updatedAt: number;
};

export function sessionId(videoId: string, role: FileRole) {
	return `${videoId}:${role}`;
}

export function fileKeyOf(file: File) {
	return `${file.name}:${file.size}:${file.lastModified}`;
}

export function sessionMatchesFile(session: ResumeSession, file: File) {
	return (
		session.fileName === file.name &&
		session.fileSize === file.size &&
		session.fileLastModified === file.lastModified
	);
}

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onerror = () => reject(request.error ?? new Error("Failed to open upload resume DB"));
		request.onupgradeneeded = () => {
			const db = request.result;
			if (!db.objectStoreNames.contains(STORE_NAME)) {
				const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
				store.createIndex(FILE_INDEX, "fileKey", { unique: false });
			}
		};
		request.onsuccess = () => resolve(request.result);
	});
}

function runTransaction<T>(
	mode: IDBTransactionMode,
	run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
	return openDb().then(
		(db) =>
			new Promise<T>((resolve, reject) => {
				let settled = false;
				let result: T;
				const finish = (error?: Error) => {
					if (settled) return;
					settled = true;
					db.close();
					if (error) reject(error);
					else resolve(result);
				};
				const transaction = db.transaction(STORE_NAME, mode);
				const request = run(transaction.objectStore(STORE_NAME));
				request.onsuccess = () => {
					result = request.result;
				};
				request.onerror = () => finish(request.error ?? new Error("Upload resume DB request failed"));
				transaction.oncomplete = () => finish();
				transaction.onerror = () =>
					finish(transaction.error ?? new Error("Upload resume DB transaction failed"));
				transaction.onabort = () =>
					finish(transaction.error ?? new Error("Upload resume DB transaction aborted"));
			}),
	);
}

/** Best effort: resume persistence must never block or fail an upload. */
export async function saveResumeSession(session: ResumeSession) {
	try {
		await runTransaction("readwrite", (store) => store.put({ ...session, updatedAt: Date.now() }));
	} catch {}
}

export async function loadResumeSession(videoId: string, role: FileRole) {
	try {
		const session = await runTransaction<ResumeSession | undefined>("readonly", (store) =>
			store.get(sessionId(videoId, role)),
		);
		if (session && session.updatedAt < Date.now() - RESUME_SESSION_MAX_AGE_MS) {
			await deleteResumeSession(videoId, role);
			return undefined;
		}
		return session;
	} catch {
		return undefined;
	}
}

export async function deleteResumeSession(videoId: string, role: FileRole) {
	try {
		await runTransaction("readwrite", (store) => store.delete(sessionId(videoId, role)));
	} catch {}
}

/** Sessions saved for this exact file, newest first. Prunes expired sessions on the way. */
export async function findResumeSessionsForFile(file: File) {
	try {
		const all = await runTransaction<ResumeSession[]>("readonly", (store) => store.getAll());
		const cutoff = Date.now() - RESUME_SESSION_MAX_AGE_MS;
		await Promise.all(
			all
				.filter((session) => session.updatedAt < cutoff)
				.map((session) => deleteResumeSession(session.videoId, session.role)),
		);
		const key = fileKeyOf(file);
		return all
			.filter((session) => session.updatedAt >= cutoff && session.fileKey === key)
			.sort((a, b) => b.updatedAt - a.updatedAt);
	} catch {
		return [];
	}
}
