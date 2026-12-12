import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sha256 } from "#worker/storage/sha256.ts";
import { fakeServer, makeFile, makeVideo } from "../test/fake-server.ts";
import { KinemaApi, noAuth } from "./api.ts";
import { loadState, saveState, type UploadState } from "./state.ts";
import {
	choosePartSize,
	completedParts,
	contentTypeFor,
	inferPartSize,
	partRange,
	pendingParts,
	planParts,
	putMaxBytes,
	reconcileParts,
	sha256Hex,
	uploadRole,
} from "./upload.ts";

const MiB = 1024 ** 2;

describe("part planning", () => {
	test("64 MiB parts cover the file exactly", () => {
		const size = 6_308_972_844; // C0040.MP4
		const parts = planParts(size, 64 * MiB);
		expect(parts).toHaveLength(95);
		expect(parts[0]).toEqual({ partNumber: 1, start: 0, end: 64 * MiB });
		expect(parts.at(-1)?.end).toBe(size);
		for (let i = 1; i < parts.length; i++) expect(parts[i]?.start).toBe(parts[i - 1]?.end as number);
	});

	test("an 88.4 GB clip fits the part limit; a file that would not is refused", () => {
		expect(planParts(88_400_000_000, 64 * MiB)).toHaveLength(1318);
		expect(() => planParts(10_001, 1)).toThrow("exceeds");
		expect(() => planParts(0, 64 * MiB)).toThrow("empty");
	});

	test("exact multiples have no short last part", () => {
		expect(planParts(20, 10)).toEqual([
			{ partNumber: 1, start: 0, end: 10 },
			{ partNumber: 2, start: 10, end: 20 },
		]);
		expect(partRange(3, 10, 25)).toEqual({ partNumber: 3, start: 20, end: 25 });
	});

	test("the CLI's part size: 5-8 MiB for review copies, growing to 32 MiB, within 10,000 parts", () => {
		expect(choosePartSize(1000)).toBe(5 * MiB); // R2's minimum
		expect(choosePartSize(8_600_000)).toBe(5 * MiB); // a 10 s review copy: 2 parts
		expect(choosePartSize(20_000_000)).toBe(5 * MiB); // a 20 MB review copy: 4 parts
		expect(choosePartSize(52_000_000)).toBe(7 * MiB); // 8 parts, one per slot
		expect(choosePartSize(148_000_000)).toBe(8 * MiB); // C0040's review copy: 18 parts
		expect(choosePartSize(6_308_972_844)).toBe(8 * MiB); // C0040.MP4: 753 parts
		expect(choosePartSize(20 * 1024 ** 3)).toBe(21 * MiB);
		expect(choosePartSize(60_000_000_000)).toBe(32 * MiB); // 1,789 parts
		const largest = 250 * 1024 ** 3;
		expect(choosePartSize(largest)).toBe(32 * MiB);
		expect(Math.ceil(largest / choosePartSize(largest))).toBeLessThanOrEqual(10_000);
		expect(choosePartSize(400 * 1024 ** 3)).toBe(41 * MiB); // past the API's limit, still under 10,000 parts
	});

	test("pending parts skip the ones with ETags", () => {
		expect(pendingParts(5, { "1": "a", "3": "c" })).toEqual([2, 4, 5]);
	});

	test("complete needs every part, in order", () => {
		const upload = {
			path: "",
			filename: "",
			contentType: "",
			sizeBytes: 25,
			mtimeMs: 0,
			key: "",
			uploadId: "",
			partSizeBytes: 10,
			partCount: 3,
			etags: { "3": "c", "1": "a", "2": "b" },
			completed: false,
		};
		expect(completedParts(upload)).toEqual([
			{ partNumber: 1, etag: "a" },
			{ partNumber: 2, etag: "b" },
			{ partNumber: 3, etag: "c" },
		]);
		expect(() => completedParts({ ...upload, etags: { "1": "a" } })).toThrow("part 2");
	});

	test("content types", () => {
		expect(contentTypeFor("C0040.MP4")).toBe("video/mp4");
		expect(contentTypeFor("grade.mov")).toBe("video/quicktime");
		expect(contentTypeFor("x.braw")).toBe("application/octet-stream");
	});
});

describe("inferPartSize", () => {
	const parts = (sizes: number[]) =>
		sizes.map((sizeBytes, i) => ({ partNumber: i + 1, etag: "e", sizeBytes }));

	test("the largest listed part, when every part fits it", () => {
		expect(inferPartSize(1000, parts([64, 64, 64]), 99)).toBe(64);
		// Only the short last part landed: the fallback (the server's part size) explains it.
		expect(inferPartSize(1000, [{ partNumber: 16, etag: "e", sizeBytes: 40 }], 64)).toBe(64);
	});

	test("null when no size explains the parts", () => {
		expect(inferPartSize(1000, parts([64, 50]), 64)).toBeNull();
		expect(inferPartSize(1000, [], 0)).toBeNull();
	});
});

describe("reconcileParts", () => {
	const upload = { partCount: 4, partSizeBytes: 10, sizeBytes: 35 };

	test("the server's parts are the truth", () => {
		const result = reconcileParts(upload, { "1": '"a"', "2": '"b"', "3": '"c"' }, [
			{ partNumber: 1, etag: "a", sizeBytes: 10 }, // matches (quotes differ)
			{ partNumber: 2, etag: "different", sizeBytes: 10 }, // ETag disagrees
			// part 3 never reached the server
			{ partNumber: 4, etag: "d", sizeBytes: 5 }, // uploaded, but the crash came before the save
		]);
		expect(result.etags).toEqual({ "1": '"a"', "4": "d" });
		expect(result.adopted).toEqual([4]);
		expect(result.dropped).toEqual([3]);
		expect(result.mismatched).toEqual([2]);
	});

	test("parts of the wrong size or out of range are redone or ignored", () => {
		const result = reconcileParts(upload, {}, [
			{ partNumber: 1, etag: "a", sizeBytes: 9 },
			{ partNumber: 4, etag: "d", sizeBytes: 10 },
			{ partNumber: 9, etag: "z", sizeBytes: 10 },
		]);
		expect(result.etags).toEqual({});
		expect(result.mismatched).toEqual([1, 4]);
	});
});

// ---------------------------------------------------------------------------
// uploadRole against the in-memory fake of the API v2 + R2 (no network).

const MISSING = { status: "missing" as const, method: null, filename: null, sizeBytes: null };

describe("uploadRole", () => {
	const dir = mkdtempSync(join(tmpdir(), "kinema-upload-"));
	const file = join(dir, "C0040.MP4");
	const bytes = new Uint8Array(1000).map((_, i) => (i * 7) % 251);
	writeFileSync(file, bytes);
	const fake = fakeServer(64);
	const api = new KinemaApi(fake.origin, noAuth);
	afterAll(() => fake.server.stop(true));
	const multipart = { allowPut: false };

	const roleFile = { path: file, filename: "C0040.MP4", sizeBytes: 1000, mtimeMs: 1 };
	let state: UploadState;
	beforeEach(() => {
		process.env.KINEMA_HOME = mkdtempSync(join(tmpdir(), "kinema-home-"));
		state = {
			version: 1,
			id: "s1",
			server: fake.origin,
			projectId: "p1",
			kind: "raw",
			title: "C0040",
			resolutionTier: "1080p",
			versionOf: null,
			videoId: "v1",
			source: { path: file, sizeBytes: 1000, mtimeMs: 1 },
			withProxy: false,
			lut: null,
			uploads: {},
			createdAt: 1,
			updatedAt: 1,
		};
		fake.db.videos.set(
			"v1",
			makeVideo({
				status: "uploading",
				source: makeFile("source", MISSING),
				proxy: makeFile("proxy", MISSING),
			}),
		);
		fake.uploads.clear();
		fake.calls.put = [];
		fake.calls.sign = [];
		fake.calls.start = 0;
		fake.calls.startBodies = [];
		fake.calls.complete = [];
		fake.calls.completeBodies = [];
		fake.calls.filePuts = [];
		fake.calls.filePatches = [];
		fake.reset();
	});

	const fileSha = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

	test("uploads every part, retries a failed PUT, completes, and saves state", async () => {
		fake.calls.failOnce.add(3);
		await uploadRole(api, state, "source", roleFile, multipart);
		expect(fake.uploadFor("v1", "source")?.completed).toEqual(bytes);
		expect(new Set(fake.calls.put)).toEqual(new Set(Array.from({ length: 16 }, (_, i) => i + 1)));
		const saved = loadState("s1");
		expect(saved?.uploads.source?.completed).toBe(true);
		expect(saved?.uploads.source?.method).toBe("multipart");
		expect(Object.keys(saved?.uploads.source?.etags ?? {})).toHaveLength(16);
		expect(fake.calls.sign.every((batch) => batch.length <= 100)).toBe(true);
		// Hashed while the parts were read, in one pass, and sent when completing.
		expect(fake.calls.completeBodies[0]?.sha256).toBe(fileSha);
		expect(saved?.uploads.source?.sha256).toBe(fileSha);
		expect(saved?.uploads.source?.hash).toBeUndefined();
		// v2 paths: started under the video, then addressed by uploadId.
		const id = saved?.uploads.source?.uploadId as string;
		const paths = fake.requests.map((r) => `${r.method} ${r.path}`);
		expect(paths).toContain("POST /api/videos/v1/files/source/uploads");
		expect(paths).toContain(`POST /api/uploads/${id}/parts`);
		expect(paths).toContain(`POST /api/uploads/${id}/complete`);
	}, 15_000);

	test("resume reconciles with the server and uploads only what is missing", async () => {
		// First run: start the upload and land parts 1-5 on the "server".
		const { upload: started } = await api.startUpload("v1", "source", {
			filename: "C0040.MP4",
			contentType: "video/mp4",
			sizeBytes: 1000,
		});
		const up = fake.uploads.get(started.uploadId);
		for (let n = 1; n <= 5; n++) {
			const { start, end } = partRange(n, 64, 1000);
			up?.parts.set(n, bytes.slice(start, end));
		}
		// The local state only recorded parts 1-3, plus a part 9 the server never got.
		state.uploads.source = {
			...roleFile,
			contentType: "video/mp4",
			key: started.key,
			uploadId: started.uploadId,
			partSizeBytes: 64,
			partCount: 16,
			etags: { "1": '"etag-1-64"', "2": '"etag-2-64"', "3": '"etag-3-64"', "9": '"etag-9-64"' },
			completed: false,
		};
		saveState(state);
		fake.calls.start = 0;

		await uploadRole(api, state, "source", roleFile, multipart);
		expect(fake.calls.start).toBe(0); // continued the same multipart upload
		expect(fake.calls.put.sort((a, b) => a - b)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
		expect(up?.completed).toEqual(bytes);
		// Parts went up without a hash checkpoint (an older CLI): no sha256 rather than a second read.
		expect(fake.calls.completeBodies[0]?.sha256).toBeUndefined();
	});

	test("resume continues the hash from its checkpoint, reading only parts past it", async () => {
		const { upload: started } = await api.startUpload("v1", "source", {
			filename: "C0040.MP4",
			contentType: "video/mp4",
			sizeBytes: 1000,
		});
		const up = fake.uploads.get(started.uploadId);
		// Parts 1-6 landed; the checkpoint covers 1-4 and the state recorded 1-4
		// (the run died after parts 5 and 6 landed, before saving them).
		const hasher = new Sha256();
		const etags: Record<string, string> = {};
		for (let n = 1; n <= 6; n++) {
			const { start, end } = partRange(n, 64, 1000);
			up?.parts.set(n, bytes.slice(start, end));
			if (n <= 4) {
				hasher.update(bytes.slice(start, end));
				etags[n] = `"etag-${n}-64"`;
			}
		}
		state.uploads.source = {
			...roleFile,
			contentType: "video/mp4",
			key: started.key,
			uploadId: started.uploadId,
			partSizeBytes: 64,
			partCount: 16,
			etags,
			completed: false,
			method: "multipart",
			hash: { through: 4, state: hasher.save() },
		};
		saveState(state);
		const sliced: number[] = [];
		const realSlice = Blob.prototype.slice;
		const file = Bun.file(roleFile.path);
		const proto = Object.getPrototypeOf(file) as { slice: typeof realSlice };
		const originalSlice = proto.slice;
		proto.slice = function (this: Blob, start?: number, end?: number, type?: string) {
			if (start !== undefined) sliced.push(start / 64 + 1);
			return originalSlice.call(this, start, end, type);
		};
		try {
			await uploadRole(api, state, "source", roleFile, multipart);
		} finally {
			proto.slice = originalSlice;
		}
		expect(fake.calls.put.sort((a, b) => a - b)).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
		// 5 and 6 are read to hash (not sent); 1-4 are never read again.
		expect(sliced.sort((a, b) => a - b)).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
		expect(fake.calls.completeBodies[0]?.sha256).toBe(fileSha);
		expect(up?.completed).toEqual(bytes);
	});

	test("a v1 state file resumes on v2 without re-sending its parts", async () => {
		// What the v1 CLI left: R2's multipart upload id, no `method`, parts 1-6
		// landed (the state saw 1-4 before the job stopped), and the server row
		// (method null) still pointing at that upload.
		const r2UploadId = "ALm1Yw-5_JkTe0bX2h9a3Q";
		const up = fake.seedUpload("v1", "source", r2UploadId, bytes, [1, 2, 3, 4, 5, 6], "C0040.MP4");
		const v1 = JSON.parse(
			JSON.stringify({
				...state,
				uploads: {
					source: {
						...roleFile,
						contentType: "video/mp4",
						key: "raw/v1/C0040.MP4",
						uploadId: r2UploadId,
						partSizeBytes: 64,
						partCount: 16,
						etags: { "1": '"etag-1-64"', "2": '"etag-2-64"', "3": '"etag-3-64"', "4": '"etag-4-64"' },
						completed: false,
					},
				},
			}),
		) as UploadState;
		saveState(v1);

		await uploadRole(api, v1, "source", roleFile, multipart);
		expect(fake.calls.start).toBe(0);
		expect(fake.calls.put.sort((a, b) => a - b)).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
		expect(fake.calls.complete).toEqual([r2UploadId]);
		expect(up.completed).toEqual(bytes);
		expect(
			fake.requests.some((r) => r.path === `/api/uploads/${r2UploadId}/parts` && r.method === "GET"),
		).toBe(true);
		expect(loadState("s1")?.uploads.source?.completed).toBe(true);
	});

	test("a state that lost its upload record adopts the server's upload in progress", async () => {
		// E.g. the v1 CLI ran against v2, got a 404 on its v1 path and dropped the record.
		const up = fake.seedUpload("v1", "source", "r2-upload-xyz", bytes, [1, 2, 3, 16], "C0040.MP4");
		await uploadRole(api, state, "source", roleFile, multipart);
		expect(fake.calls.start).toBe(0);
		expect(fake.calls.put.sort((a, b) => a - b)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
		expect(up.completed).toEqual(bytes);
		expect(loadState("s1")?.uploads.source).toMatchObject({
			uploadId: "r2-upload-xyz",
			partSizeBytes: 64,
			completed: true,
		});
	});

	test("an upload that finished but wasn't recorded is marked done without sending anything", async () => {
		state.uploads.source = {
			...roleFile,
			contentType: "video/mp4",
			key: "k",
			uploadId: "finished-elsewhere",
			partSizeBytes: 64,
			partCount: 16,
			etags: {},
			completed: false,
		};
		fake.db.videos.set(
			"v1",
			makeVideo({ source: makeFile("source", { filename: "C0040.MP4", sizeBytes: 1000 }) }),
		);
		await uploadRole(api, state, "source", roleFile, multipart);
		expect(fake.calls.put).toEqual([]);
		expect(fake.calls.start).toBe(0);
		expect(loadState("s1")?.uploads.source?.completed).toBe(true);
	});

	test("a different file already on the video is an error, not an overwrite", async () => {
		fake.db.videos.set(
			"v1",
			makeVideo({ source: makeFile("source", { filename: "Other.MP4", sizeBytes: 5 }) }),
		);
		await expect(uploadRole(api, state, "source", roleFile, multipart)).rejects.toThrow(
			"different source file",
		);
	});

	test("a changed file restarts its upload", async () => {
		state.uploads.source = {
			...roleFile,
			mtimeMs: 0,
			contentType: "video/mp4",
			key: "k",
			uploadId: "old",
			partSizeBytes: 64,
			partCount: 16,
			etags: { "1": '"x"' },
			completed: false,
		};
		await uploadRole(api, state, "source", roleFile, multipart);
		expect(fake.calls.start).toBe(1);
		expect(fake.calls.put).toHaveLength(16);
		expect(fake.uploadFor("v1", "source")?.completed).toEqual(bytes);
	});

	test("an upload the server no longer has starts again", async () => {
		state.uploads.source = {
			...roleFile,
			contentType: "video/mp4",
			key: "k",
			uploadId: "expired",
			partSizeBytes: 64,
			partCount: 16,
			etags: { "1": '"x"' },
			completed: false,
		};
		await uploadRole(api, state, "source", roleFile, multipart);
		expect(fake.calls.start).toBe(1);
		expect(fake.uploadFor("v1", "source")?.completed).toEqual(bytes);
	});

	test("a small file goes in one PUT with its SHA-256", async () => {
		await uploadRole(api, state, "source", roleFile);
		expect(fake.calls.start).toBe(0);
		expect(fake.calls.filePuts).toEqual([
			{ videoId: "v1", role: "source", bytes: 1000, sha256: await sha256Hex(Bun.file(file)) },
		]);
		expect(fake.db.stored.get("v1/source")).toEqual(bytes);
		expect(loadState("s1")?.uploads.source).toMatchObject({ method: "put", completed: true });
		const put = fake.requests.find((r) => r.method === "PUT");
		expect(put?.search).toContain("filename=C0040.MP4");
		expect(put?.headers.get("content-length")).toBe("1000");
		expect(put?.headers.has("idempotency-key")).toBe(false);
	});

	test("a PUT whose response was lost is not sent twice", async () => {
		fake.respondOnce("PUT /api/videos/v1/files/source", fake.apiError(502, "bad_gateway"));
		// The first attempt "landed": the retry sees file_exists and takes it as done.
		fake.respondOnce("PUT /api/videos/v1/files/source", fake.apiError(409, "file_exists"));
		await uploadRole(api, state, "source", roleFile);
		expect(loadState("s1")?.uploads.source?.completed).toBe(true);
	}, 15_000);

	const startBody = {
		filename: "C0040.MP4",
		contentType: "video/mp4",
		sizeBytes: 1000,
		partSizeBytes: 5 * MiB,
	};

	test("the start request carries the file's size when known, and only then", async () => {
		await uploadRole(api, state, "source", { ...roleFile, size: { width: 3840, height: 2160 } }, multipart);
		expect(fake.calls.startBodies).toEqual([{ ...startBody, width: 3840, height: 2160 }]);

		fake.calls.startBodies = [];
		await uploadRole(api, state, "proxy", { ...roleFile, size: null }, multipart);
		expect(fake.calls.startBodies).toEqual([startBody]);
	});

	test("a size the server wouldn't accept is left out rather than failing the upload", async () => {
		await uploadRole(api, state, "source", { ...roleFile, size: { width: 20_000, height: 2160 } }, multipart);
		expect(fake.calls.startBodies).toEqual([startBody]);
		expect(fake.uploadFor("v1", "source")?.completed).toEqual(bytes);
	});

	const camera = {
		source: "sony_xml" as const,
		clipName: "C0040",
		reel: "C0040",
		startTimecode: "00:18:40:00",
		timecodeRate: 24,
		dropFrame: false,
		cameraModel: "ILME-FX3A",
	};

	test("camera metadata goes with the start and the completion of a multipart upload", async () => {
		await uploadRole(api, state, "source", { ...roleFile, camera }, multipart);
		expect(fake.calls.startBodies[0]?.camera).toEqual(camera);
		expect(fake.calls.completeBodies[0]).toMatchObject({ camera, sha256: fileSha });
		expect(fake.calls.filePatches).toEqual([]);
	});

	test("a single PUT sends its camera metadata after, as a PATCH; a refusal only warns", async () => {
		await uploadRole(api, state, "source", { ...roleFile, camera });
		expect(fake.calls.filePuts).toHaveLength(1);
		expect(fake.calls.filePatches).toEqual([{ videoId: "v1", role: "source", body: { camera } }]);

		fake.db.videos.set(
			"v1",
			makeVideo({
				status: "uploading",
				source: makeFile("source", MISSING),
				proxy: makeFile("proxy", MISSING),
			}),
		);
		state.uploads = {};
		fake.respondOnce("PATCH /api/videos/v1/files/source", fake.apiError(403, "insufficient_scope"));
		await uploadRole(api, state, "source", { ...roleFile, camera });
		expect(loadState("s1")?.uploads.source?.completed).toBe(true);
	});

	test("a camera field the API would refuse is left out rather than failing the upload", async () => {
		await uploadRole(
			api,
			state,
			"source",
			{ ...roleFile, camera: { ...camera, startTimecode: "bad" } },
			multipart,
		);
		expect(fake.calls.startBodies[0]?.camera).toBeUndefined();
		expect(fake.uploadFor("v1", "source")?.completed).toEqual(bytes);
	});

	test("a resumed upload doesn't start again, so the size isn't re-sent", async () => {
		const { upload: started } = await api.startUpload("v1", "source", {
			filename: "C0040.MP4",
			contentType: "video/mp4",
			sizeBytes: 1000,
		});
		state.uploads.source = {
			...roleFile,
			contentType: "video/mp4",
			key: started.key,
			uploadId: started.uploadId,
			partSizeBytes: 64,
			partCount: 16,
			etags: {},
			completed: false,
		};
		saveState(state);
		fake.calls.startBodies = [];
		await uploadRole(api, state, "source", { ...roleFile, size: { width: 1920, height: 1080 } }, multipart);
		expect(fake.calls.startBodies).toEqual([]);
		expect(fake.uploads.get(started.uploadId)?.completed).toEqual(bytes);
	});
});

describe("uploadRole with the part size the CLI chooses", () => {
	const dir = mkdtempSync(join(tmpdir(), "kinema-upload-parts-"));
	const file = join(dir, "C0040_review.mp4");
	const size = 2 * 8 * MiB + 12_345; // a small review copy: 4 parts of 5 MiB
	const bytes = new Uint8Array(size).map((_, i) => (i * 13) % 251);
	writeFileSync(file, bytes);
	const fake = fakeServer({ clientPartSize: true });
	const api = new KinemaApi(fake.origin, noAuth);
	afterAll(() => fake.server.stop(true));

	test("a small review copy goes up as parallel 5 MiB parts, hashed once", async () => {
		process.env.KINEMA_HOME = mkdtempSync(join(tmpdir(), "kinema-home-"));
		fake.db.videos.set(
			"v1",
			makeVideo({
				status: "uploading",
				source: makeFile("source", MISSING),
				proxy: makeFile("proxy", MISSING),
			}),
		);
		const state: UploadState = {
			version: 1,
			id: "s2",
			server: fake.origin,
			projectId: "p1",
			kind: "raw",
			title: "C0040",
			resolutionTier: "1080p",
			versionOf: null,
			videoId: "v1",
			source: { path: file, sizeBytes: size, mtimeMs: 1 },
			withProxy: true,
			lut: null,
			uploads: {},
			createdAt: 1,
			updatedAt: 1,
		};
		await uploadRole(api, state, "proxy", {
			path: file,
			filename: "C0040_review.mp4",
			sizeBytes: size,
			mtimeMs: 1,
		});
		expect(fake.calls.filePuts).toEqual([]); // more than one part: not a single PUT
		expect(fake.calls.startBodies[0]?.partSizeBytes).toBe(5 * MiB);
		expect(new Set(fake.calls.put)).toEqual(new Set([1, 2, 3, 4]));
		expect(fake.uploadFor("v1", "proxy")?.completed).toEqual(bytes);
		expect(fake.calls.completeBodies[0]?.sha256).toBe(
			new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
		);
		expect(loadState("s2")?.uploads.proxy).toMatchObject({
			partSizeBytes: 5 * MiB,
			partCount: 4,
			completed: true,
		});
	});
});

describe("putMaxBytes", () => {
	test("defaults to the server's single-PUT limit and can only be lowered", () => {
		const limit = putMaxBytes({});
		expect(limit).toBe(100 * MiB);
		expect(putMaxBytes({ KINEMA_UPLOAD_PUT_MAX_BYTES: "0" })).toBe(0);
		expect(putMaxBytes({ KINEMA_UPLOAD_PUT_MAX_BYTES: String(MiB) })).toBe(MiB);
		expect(putMaxBytes({ KINEMA_UPLOAD_PUT_MAX_BYTES: String(10 * limit) })).toBe(limit);
		expect(putMaxBytes({ KINEMA_UPLOAD_PUT_MAX_BYTES: "-1" })).toBe(limit);
		expect(putMaxBytes({ KINEMA_UPLOAD_PUT_MAX_BYTES: "lots" })).toBe(limit);
	});
});
