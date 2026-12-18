import { z } from "zod";
import { HostError } from "../db/repository.ts";

const API = "https://www.googleapis.com/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";
const FIELDS =
	"id,name,mimeType,parents,trashed,createdTime,size,version,md5Checksum,sha256Checksum,capabilities(canDownload)";
const folderId = z.string().regex(/^[\w-]{1,256}$/);
const folderPage = z.object({
	files: z
		.array(
			z.object({
				id: folderId,
				name: z.string().min(1).max(4096),
				parents: z.array(folderId).max(100).optional(),
				mimeType: z.literal(FOLDER),
				trashed: z.literal(false),
			}),
		)
		.max(1000),
	nextPageToken: z.string().min(1).max(4096).optional(),
	incompleteSearch: z.boolean().optional(),
});

export async function listDriveFolders(
	token: string,
	pageToken: string | undefined,
	signal: AbortSignal,
	fetcher: typeof fetch = fetch,
) {
	const url = new URL(API);
	url.search = new URLSearchParams({
		q: `mimeType = '${FOLDER}' and trashed = false`,
		corpora: "allDrives",
		spaces: "drive",
		supportsAllDrives: "true",
		includeItemsFromAllDrives: "true",
		fields: "nextPageToken,incompleteSearch,files(id,name,parents,mimeType,trashed)",
		pageSize: "1000",
		orderBy: "name_natural",
		...(pageToken ? { pageToken } : {}),
	}).toString();
	const response = await fetcher(url, {
		headers: { Authorization: `Bearer ${token}` },
		redirect: "error",
		signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new HostError(
			"drive_list_failed",
			response.status === 401
				? "Google access expired. Disconnect and sign in again."
				: "Google Drive could not list folders. Check Drive API access and retry.",
			502,
		);
	}
	const page = folderPage.safeParse(await response.json());
	if (!page.success || (pageToken && page.data.nextPageToken === pageToken))
		throw new HostError("drive_list_invalid", "Google Drive returned an invalid folder list. Retry.", 502);
	return {
		folders: page.data.files.map(({ id, name, parents }) => ({ id, name, parentId: parents?.[0] })),
		nextPageToken: page.data.nextPageToken,
		incomplete: page.data.incompleteSearch === true,
	};
}

export interface DriveFile {
	id: string;
	name: string;
	createdTime?: string;
	thumbnailLink?: string;
	mimeType: string;
	parents?: string[];
	trashed?: boolean;
	size?: string;
	version?: string;
	md5Checksum?: string;
	sha256Checksum?: string;
	capabilities?: { canDownload?: boolean };
}
export interface DriveGrant {
	projectId: string;
	connectionId: string;
	rootId: string;
	includeDescendants: boolean;
}
export interface DriveCatalogEntry {
	projectId: string;
	connectionId: string;
	fileId: string;
	version: string;
	name: string;
	parentIds: string[];
	folderName?: string;
	createdTime?: string;
	mimeType?: string;
	bytes: number;
	md5?: string;
	sha256?: string;
}
export interface DriveCatalog {
	/** Atomically complete the scan; only this operation may mark absent entries missing. */
	completeScan(grant: DriveGrant, entries: readonly DriveCatalogEntry[], scannedAt: number): Promise<void>;
}
export interface DrivePolicy {
	/** Rechecks project role, active connection, folder policy and background consent. */
	authorize(grant: DriveGrant, action: "scan" | "read" | "download", signal: AbortSignal): Promise<void>;
	accessToken(connectionId: string): Promise<string>;
}
export interface TransferBudget {
	remainingBytes: number;
	maxFileBytes: number;
	chunkBytes: number;
	reserve?: (bytes: number) => Promise<void>;
}
export interface DownloadSink {
	/** Exclusive project/file/version lease with durable offset; mismatches must discard partial data. */
	begin(entry: DriveCatalogEntry): Promise<{ offset: number; version: string; localMediaId?: string }>;
	append(bytes: Uint8Array, expectedOffset: number): Promise<void>;
	/** Verify size, supplied checksum, signature and decodable streams, then atomically promote. */
	verifyAndPromote(
		entry: DriveCatalogEntry,
		signal: AbortSignal,
	): Promise<{ mediaId: string; sha256: string }>;
	/** Release lease and retain only a resumable partial; abort on revoked/disconnected grants. */
	release(): Promise<void>;
}
function id(value: string) {
	if (!/^[\w-]{1,256}$/.test(value)) throw new Error("Invalid Drive identifier");
	return value;
}
function usable(file: DriveFile) {
	return !file.trashed && file.mimeType !== SHORTCUT;
}
function entry(grant: DriveGrant, file: DriveFile): DriveCatalogEntry {
	const bytes = Number(file.size);
	if (!file.version || !file.size || !Number.isSafeInteger(bytes) || bytes <= 0)
		throw new Error("Drive file has no stable downloadable content");
	return {
		projectId: grant.projectId,
		connectionId: grant.connectionId,
		fileId: file.id,
		version: file.version,
		name: file.name,
		parentIds: file.parents ?? [],
		bytes,
		md5: file.md5Checksum,
		sha256: file.sha256Checksum,
	};
}
export class DriveConnector {
	private readonly stopped = new AbortController();
	constructor(
		private readonly grant: DriveGrant,
		private readonly policy: DrivePolicy,
		private readonly fetcher: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
	) {
		id(grant.rootId);
	}
	/** Call immediately on pause, disconnect or revocation, before deleting credentials. */
	stop() {
		this.stopped.abort();
	}
	private signal(signal: AbortSignal) {
		return AbortSignal.any([signal, this.stopped.signal]);
	}
	private async check(action: "scan" | "read" | "download", signal: AbortSignal) {
		signal.throwIfAborted();
		await this.policy.authorize(this.grant, action, signal);
		signal.throwIfAborted();
	}
	private async request(url: URL, signal: AbortSignal, headers: Record<string, string> = {}) {
		for (let attempt = 0; ; attempt++) {
			await this.check("read", signal);
			const token = await this.policy.accessToken(this.grant.connectionId);
			signal.throwIfAborted();
			const response = await this.fetcher(url, {
				headers: { ...headers, Authorization: `Bearer ${token}` },
				signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
				redirect: "error",
			});
			if (response.ok) return response;
			await response.body?.cancel();
			if (attempt >= 2 || (response.status !== 429 && response.status < 500))
				throw new Error(`Drive read failed (${response.status})`);
			await new Promise<void>((resolve, reject) => {
				const abort = () => {
					clearTimeout(timer);
					reject(new Error("Drive read cancelled"));
				};
				const timer = setTimeout(
					() => {
						signal.removeEventListener("abort", abort);
						resolve();
					},
					250 * 2 ** attempt,
				);
				signal.addEventListener("abort", abort, { once: true });
				if (signal.aborted) abort();
			});
		}
	}
	private async metadata(fileId: string, signal: AbortSignal, preview = false): Promise<DriveFile> {
		const url = new URL(`${API}/${id(fileId)}`);
		url.search = new URLSearchParams({
			fields: preview ? `${FIELDS},thumbnailLink` : FIELDS,
			supportsAllDrives: "true",
		}).toString();
		const file = (await (await this.request(url, signal)).json()) as DriveFile;
		if (file.id !== fileId || !usable(file)) throw new Error("Drive file is unavailable");
		return file;
	}
	/** Metadata traversal is not catalogue trust: recheck the current ancestry before every content read. */
	async authorizedFile(fileId: string, signal: AbortSignal, preview = false): Promise<DriveFile> {
		signal = this.signal(signal);
		await this.check("read", signal);
		const file = await this.metadata(fileId, signal, preview);
		let current = file;
		const seen = new Set<string>();
		for (let depth = 0; depth < 128; depth++) {
			if (seen.has(current.id)) throw new Error("Cyclic Drive ancestry");
			seen.add(current.id);
			if (current.id === this.grant.rootId) {
				if (current.mimeType !== FOLDER) throw new Error("Linked root is not a folder");
				return file;
			}
			if (!this.grant.includeDescendants && depth >= 1) throw new Error("Drive descendants are disabled");
			if (current.parents?.length !== 1) throw new Error("File is outside the linked folder");
			current = await this.metadata(current.parents[0] as string, signal);
			if (current.mimeType !== FOLDER) throw new Error("Invalid Drive ancestor");
		}
		throw new Error("Drive ancestry limit reached");
	}
	async thumbnail(fileId: string, version: string, signal: AbortSignal) {
		signal = this.signal(signal);
		const file = await this.authorizedFile(fileId, signal, true);
		if (file.version !== version || !file.capabilities?.canDownload || !file.thumbnailLink) return null;
		const url = new URL(file.thumbnailLink);
		if (
			url.protocol !== "https:" ||
			!/^lh[0-9]+\.googleusercontent\.com$/.test(url.host) ||
			url.username ||
			url.password
		)
			return null;
		await this.check("read", signal);
		const response = await this.fetcher(url, {
			redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
		});
		const type = response.headers.get("content-type");
		const length = Number(response.headers.get("content-length"));
		if (
			!response.ok ||
			!response.body ||
			(type !== "image/jpeg" && type !== "image/png") ||
			length > 1024 * 1024
		) {
			await response.body?.cancel();
			return null;
		}
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				size += value.byteLength;
				if (size > 1024 * 1024) return null;
				chunks.push(value);
			}
		} finally {
			await reader.cancel();
			reader.releaseLock();
		}
		const bytes = Buffer.concat(chunks);
		const signature = type === "image/jpeg" ? "ffd8ff" : "89504e470d0a1a0a";
		if (bytes.subarray(0, signature.length / 2).toString("hex") !== signature) return null;
		await this.check("read", signal);
		return { type, bytes };
	}
	async verifyReadable(fileId: string, signal: AbortSignal) {
		signal = this.signal(signal);
		await this.check("download", signal);
		const before = await this.authorizedFile(fileId, signal);
		if (!before.capabilities?.canDownload || !before.version || Number(before.size) < 1)
			throw new Error("Child is not readable media");
		const url = new URL(`${API}/${id(fileId)}?alt=media&supportsAllDrives=true`);
		const response = await this.request(url, signal, { Range: "bytes=0-0" });
		if (
			response.status !== 206 ||
			response.headers.get("content-range") !== `bytes 0-0/${before.size}` ||
			!response.body
		) {
			await response.body?.cancel();
			throw new Error("Bounded child access check failed");
		}
		const reader = response.body.getReader();
		try {
			const chunk = await reader.read();
			if (chunk.done || chunk.value.length !== 1) throw new Error("Child content is unavailable");
		} finally {
			await reader.cancel();
			reader.releaseLock();
		}
		const after = await this.authorizedFile(fileId, signal);
		if (after.version !== before.version || !after.capabilities?.canDownload)
			throw new Error("Child changed during verification");
		return after;
	}

	async scan(
		catalog: DriveCatalog,
		signal: AbortSignal,
		limits = { files: 10_000, pages: 1_000 },
	): Promise<number> {
		signal = this.signal(signal);
		await this.check("scan", signal);
		const folders = [this.grant.rootId];
		const visited = new Set<string>();
		const entries = new Map<string, DriveCatalogEntry>();
		let pages = 0;
		let folderName = "";
		for (const folderId of folders) {
			if (visited.has(folderId)) continue;
			visited.add(folderId);
			let pageToken: string | undefined;
			const tokens = new Set<string>();
			do {
				if (++pages > limits.pages)
					throw new Error("Drive scan page limit reached; previous catalogue retained");
				await this.check("scan", signal);
				const folder = await this.authorizedFile(folderId, signal);
				if (folderId === this.grant.rootId) folderName = folder.name;
				const url = new URL(API);
				url.search = new URLSearchParams({
					q: `'${id(folderId)}' in parents and trashed = false`,
					pageSize: "1000",
					fields: `nextPageToken,incompleteSearch,files(${FIELDS})`,
					supportsAllDrives: "true",
					includeItemsFromAllDrives: "true",
					...(pageToken ? { pageToken } : {}),
				}).toString();
				const result = (await (await this.request(url, signal)).json()) as {
					files?: DriveFile[];
					nextPageToken?: string;
					incompleteSearch?: boolean;
				};
				if (result.incompleteSearch || !Array.isArray(result.files))
					throw new Error("Drive scan incomplete; previous catalogue retained");
				for (const file of result.files) {
					if (!usable(file) || !file.parents?.includes(folderId)) continue;
					if (file.mimeType === FOLDER) {
						if (this.grant.includeDescendants) folders.push(id(file.id));
					} else if (
						!file.mimeType.startsWith("application/vnd.google-apps.") &&
						file.capabilities?.canDownload
					)
						entries.set(id(file.id), {
							...entry(this.grant, file),
							folderName,
							createdTime: file.createdTime,
							mimeType: file.mimeType,
						});
					if (entries.size + folders.length > limits.files)
						throw new Error("Drive scan file limit reached; previous catalogue retained");
				}
				pageToken = result.nextPageToken;
				if (pageToken && tokens.has(pageToken)) throw new Error("Repeated Drive page token");
				if (pageToken) tokens.add(pageToken);
			} while (pageToken);
		}
		await this.check("scan", signal);
		await catalog.completeScan(this.grant, [...entries.values()], Date.now());
		return entries.size;
	}
	async download(
		fileId: string,
		expectedVersion: string,
		sink: DownloadSink,
		budget: TransferBudget,
		signal: AbortSignal,
	) {
		signal = this.signal(signal);
		await this.check("download", signal);
		const initial = await this.authorizedFile(fileId, signal);
		const source = entry(this.grant, initial);
		if (!initial.capabilities?.canDownload || source.version !== expectedVersion)
			throw new Error("Drive content changed or download is forbidden");
		if (
			!Number.isSafeInteger(budget.remainingBytes) ||
			budget.remainingBytes < 0 ||
			!Number.isSafeInteger(budget.chunkBytes) ||
			budget.chunkBytes < 1 ||
			budget.chunkBytes > 4 * 1024 * 1024 ||
			source.bytes > budget.maxFileBytes
		)
			throw new Error("Download exceeds transfer limits");
		try {
			const partial = await sink.begin(source);
			if (
				partial.version !== source.version ||
				!Number.isSafeInteger(partial.offset) ||
				partial.offset < 0 ||
				partial.offset > source.bytes
			)
				throw new Error("Resume version or offset changed");
			if (source.bytes - partial.offset > budget.remainingBytes) throw new Error("Download budget exhausted");
			for (let offset = partial.offset; offset < source.bytes; ) {
				await this.check("download", signal);
				const before = await this.authorizedFile(fileId, signal);
				if (
					before.version !== source.version ||
					before.size !== initial.size ||
					!before.capabilities?.canDownload
				)
					throw new Error("Drive content changed during download");
				const end = Math.min(source.bytes, offset + budget.chunkBytes) - 1;
				const length = end - offset + 1;
				if (length > budget.remainingBytes) throw new Error("Download budget exhausted");
				await budget.reserve?.(length);
				budget.remainingBytes -= length;
				const url = new URL(`${API}/${id(fileId)}`);
				url.search = "alt=media&supportsAllDrives=true";
				const response = await this.request(url, signal, { Range: `bytes=${offset}-${end}` });
				if (
					response.status !== 206 ||
					response.headers.get("content-range") !== `bytes ${offset}-${end}/${source.bytes}` ||
					!response.body
				) {
					await response.body?.cancel();
					throw new Error("Drive did not honor the bounded range");
				}
				const reader = response.body.getReader();
				const data = new Uint8Array(length);
				let received = 0;
				try {
					for (;;) {
						signal.throwIfAborted();
						const { done, value } = await reader.read();
						if (done) break;
						if (received + value.length > length) throw new Error("Drive range exceeded its bound");
						data.set(value, received);
						received += value.length;
					}
				} finally {
					await reader.cancel();
					reader.releaseLock();
				}
				if (received !== length) throw new Error("Drive download was truncated");
				await this.check("download", signal);
				const after = await this.authorizedFile(fileId, signal);
				if (
					after.version !== source.version ||
					after.size !== initial.size ||
					!after.capabilities?.canDownload
				)
					throw new Error("Drive content changed during download");
				await sink.append(data, offset);
				offset += length;
			}
			await this.check("download", signal);
			const final = await this.authorizedFile(fileId, signal);
			if (final.version !== source.version || final.size !== initial.size || !final.capabilities?.canDownload)
				throw new Error("Drive content changed before verification");
			return await sink.verifyAndPromote(source, signal);
		} finally {
			await sink.release();
		}
	}
}
