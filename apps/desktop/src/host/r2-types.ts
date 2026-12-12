// The local R2's types (r2-store.ts): minimal structural R2 types, since
// Workers types are not available in apps/desktop/, and the store's error, whose
// code maps to the HTTP status the S3 emulator (s3-emulator.ts) answers with.

export type R2Range =
	| { offset: number; length?: number }
	| { offset?: number; length: number }
	| { suffix: number };

export type R2Conditional = {
	etagMatches?: string;
	etagDoesNotMatch?: string;
	uploadedBefore?: Date;
	uploadedAfter?: Date;
	secondsGranularity?: boolean;
};

export type R2HttpMetadata = {
	contentType?: string;
	contentLanguage?: string;
	contentDisposition?: string;
	contentEncoding?: string;
	cacheControl?: string;
	cacheExpiry?: Date;
};

export type R2PutValue = ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null;

export type Digest = string | ArrayBuffer | ArrayBufferView;

export type R2PutOptions = {
	httpMetadata?: R2HttpMetadata | Headers;
	customMetadata?: Record<string, string>;
	md5?: Digest;
	sha1?: Digest;
	sha256?: Digest;
	sha384?: Digest;
	sha512?: Digest;
	onlyIf?: R2Conditional | Headers;
};

export type R2GetOptions = { range?: R2Range | Headers; onlyIf?: R2Conditional | Headers };

export type R2ListOptions = {
	prefix?: string;
	cursor?: string;
	limit?: number;
	delimiter?: string;
	startAfter?: string;
	include?: ("httpMetadata" | "customMetadata")[];
};

export interface R2ObjectShim {
	readonly key: string;
	readonly version: string;
	readonly size: number;
	readonly etag: string;
	readonly httpEtag: string;
	readonly uploaded: Date;
	readonly httpMetadata: R2HttpMetadata;
	readonly customMetadata: Record<string, string>;
	readonly range?: { offset: number; length: number };
	readonly checksums: Record<string, never>;
	readonly storageClass: "Standard";
	writeHttpMetadata(headers: Headers): void;
}

export interface R2ObjectBodyShim extends R2ObjectShim {
	readonly body: ReadableStream<Uint8Array>;
	readonly bodyUsed: boolean;
	arrayBuffer(): Promise<ArrayBuffer>;
	text(): Promise<string>;
	json<T = unknown>(): Promise<T>;
	blob(): Promise<Blob>;
}

export type R2ObjectsShim = {
	objects: R2ObjectShim[];
	truncated: boolean;
	cursor?: string;
	delimitedPrefixes: string[];
};

export type R2UploadedPartShim = { partNumber: number; etag: string };

export interface R2MultipartUploadShim {
	readonly key: string;
	readonly uploadId: string;
	uploadPart(partNumber: number, value: Exclude<R2PutValue, null>): Promise<R2UploadedPartShim>;
	abort(): Promise<void>;
	complete(uploadedParts: R2UploadedPartShim[]): Promise<R2ObjectShim>;
}

export interface R2BucketShim {
	head(key: string): Promise<R2ObjectShim | null>;
	get(key: string, options?: R2GetOptions): Promise<R2ObjectBodyShim | R2ObjectShim | null>;
	put(key: string, value: R2PutValue, options?: R2PutOptions): Promise<R2ObjectShim | null>;
	delete(keys: string | string[]): Promise<void>;
	list(options?: R2ListOptions): Promise<R2ObjectsShim>;
	createMultipartUpload(
		key: string,
		options?: { httpMetadata?: R2HttpMetadata | Headers; customMetadata?: Record<string, string> },
	): Promise<R2MultipartUploadShim>;
	resumeMultipartUpload(key: string, uploadId: string): R2MultipartUploadShim;
}

export type R2StoreErrorCode =
	| "NoSuchKey"
	| "NoSuchUpload"
	| "InvalidPart"
	| "InvalidPartOrder"
	| "BadDigest"
	| "InvalidArgument"
	| "InvalidRange"
	| "PreconditionFailed";

const STATUS: Record<R2StoreErrorCode, number> = {
	NoSuchKey: 404,
	NoSuchUpload: 404,
	InvalidPart: 400,
	InvalidPartOrder: 400,
	BadDigest: 400,
	InvalidArgument: 400,
	InvalidRange: 416,
	PreconditionFailed: 412,
};

export class R2StoreError extends Error {
	readonly status: number;
	constructor(
		readonly code: R2StoreErrorCode,
		message: string,
	) {
		super(message);
		this.name = "R2StoreError";
		this.status = STATUS[code];
	}
}
