import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { R2Store } from "../src/host/r2-store.ts";
import { type R2ObjectBodyShim, R2StoreError } from "../src/host/r2-types.ts";

// The Worker's check in apps/worker/storage/r2.ts (isChecksumMismatch).
const isChecksumMismatch = (message: string) =>
	/\b10037\b/.test(message) || /checksum you specified did not match/i.test(message);

let dir: string;
let store: R2Store;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "kinema-r2-"));
	store = new R2Store(join(dir, "store"));
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);
const md5 = (data: Uint8Array | string) => createHash("md5").update(data).digest("hex");
const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

async function bodyBytes(object: unknown): Promise<Uint8Array> {
	return new Uint8Array(await (object as R2ObjectBodyShim).arrayBuffer());
}

function blobFiles(): string[] {
	return readdirSync(join(dir, "store", "blobs"));
}

describe("put / get / head / delete", () => {
	it("round-trips an object with metadata", async () => {
		const put = await store.binding.put("a/b.json", JSON.stringify({ hello: "world" }), {
			httpMetadata: { contentType: "application/json", cacheControl: "no-store" },
			customMetadata: { owner: "me" },
		});
		expect(put?.etag).toBe(md5(JSON.stringify({ hello: "world" })));
		expect(put?.httpEtag).toBe(`"${put?.etag}"`);

		const got = (await store.binding.get("a/b.json")) as R2ObjectBodyShim;
		expect(got.key).toBe("a/b.json");
		expect(got.size).toBe(17);
		expect(got.uploaded).toBeInstanceOf(Date);
		expect(got.storageClass).toBe("Standard");
		expect(got.httpMetadata.contentType).toBe("application/json");
		expect(got.customMetadata).toEqual({ owner: "me" });
		expect(got.bodyUsed).toBe(false);
		expect(await got.json()).toEqual({ hello: "world" });
		expect(got.bodyUsed).toBe(true);

		const headers = new Headers();
		got.writeHttpMetadata(headers);
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.get("cache-control")).toBe("no-store");

		const head = await store.binding.head("a/b.json");
		expect(head?.etag).toBe(put?.etag);
		expect(head && "body" in head).toBe(false);

		expect(store.locate("a/b.json")).toMatchObject({ key: "a/b.json", size: 17, reference: false });
		expect(readFileSync(store.locate("a/b.json")?.path as string, "utf8")).toBe('{"hello":"world"}');
	});

	it("returns null for missing keys and deletes owned blobs", async () => {
		expect(await store.binding.get("missing")).toBeNull();
		expect(await store.binding.head("missing")).toBeNull();
		await store.binding.put("x", "1");
		await store.binding.put("y", new Uint8Array([1, 2, 3]));
		expect(blobFiles()).toHaveLength(2);
		await store.binding.delete(["x", "y", "never"]);
		expect(await store.binding.get("x")).toBeNull();
		expect(blobFiles()).toHaveLength(0);
	});

	it("overwrites replace the blob and drop the old one", async () => {
		await store.binding.put("k", "first");
		await store.binding.put("k", "second");
		expect(blobFiles()).toHaveLength(1);
		expect(await ((await store.binding.get("k")) as R2ObjectBodyShim).text()).toBe("second");
	});

	it("streams a ReadableStream body and accepts Blob, ArrayBuffer and null", async () => {
		const data = bytes(3 * 1024 * 1024 + 7);
		await store.binding.put("stream", streamOf(data.subarray(0, 1000), data.subarray(1000)));
		expect(Buffer.from(await bodyBytes(await store.binding.get("stream"))).equals(data)).toBe(true);
		await store.binding.put("blob", new Blob(["blob!"]));
		expect(await ((await store.binding.get("blob")) as R2ObjectBodyShim).text()).toBe("blob!");
		await store.binding.put("ab", new Uint8Array([9, 8]).buffer);
		expect(await bodyBytes(await store.binding.get("ab"))).toEqual(new Uint8Array([9, 8]));
		await store.binding.put("empty", null);
		expect((await store.binding.head("empty"))?.size).toBe(0);
	});

	it("an erroring body stores nothing", async () => {
		const failing = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([1]));
				controller.error(new Error("length mismatch"));
			},
		});
		await expect(store.binding.put("bad", failing)).rejects.toThrow("length mismatch");
		expect(await store.binding.head("bad")).toBeNull();
		expect(blobFiles()).toHaveLength(0);
		expect(readdirSync(join(dir, "store", "tmp"))).toHaveLength(0);
	});

	it("honours onlyIf on get and put", async () => {
		const put = await store.binding.put("c", "v1");
		const failed = await store.binding.get("c", { onlyIf: { etagMatches: "nope" } });
		expect(failed).not.toBeNull();
		expect(failed && "body" in failed).toBe(false);
		const ok = await store.binding.get("c", { onlyIf: { etagMatches: `"${put?.etag}"` } });
		expect(ok && "body" in ok).toBe(true);
		const notModified = await store.binding.get("c", {
			onlyIf: new Headers({ "if-none-match": `"${put?.etag}"` }),
		});
		expect(notModified && "body" in notModified).toBe(false);
		expect(await store.binding.put("c", "v2", { onlyIf: { etagMatches: "other" } })).toBeNull();
		expect(await store.binding.put("c", "v2", { onlyIf: { etagDoesNotMatch: "other" } })).not.toBeNull();
	});
});

describe("sha256 / md5", () => {
	it("stores nothing on a sha256 mismatch and throws the Worker-recognised error", async () => {
		const error = await store.binding
			.put("sum", "hello", { sha256: sha256("goodbye") })
			.then(() => null)
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(R2StoreError);
		expect((error as R2StoreError).code).toBe("BadDigest");
		expect((error as Error).message).toContain("(10037)");
		expect((error as Error).message).toContain(
			"The SHA-256 checksum you specified did not match what we received",
		);
		expect(isChecksumMismatch((error as Error).message)).toBe(true);
		expect(await store.binding.head("sum")).toBeNull();
		expect(blobFiles()).toHaveLength(0);
	});

	it("accepts a matching sha256 (hex or ArrayBuffer) and md5", async () => {
		await store.binding.put("a", "hello", { sha256: sha256("hello") });
		const raw = createHash("sha256").update("hi").digest();
		await store.binding.put("b", "hi", {
			sha256: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
		});
		await store.binding.put("c", "md", { md5: md5("md") });
		await expect(store.binding.put("d", "md", { md5: md5("other") })).rejects.toThrow(/10037/);
		expect((await store.binding.list()).objects.map((o) => o.key)).toEqual(["a", "b", "c"]);
	});
});

describe("ranges", () => {
	const data = bytes(1000);

	async function check(key: string) {
		const slice = async (range: Parameters<typeof store.binding.get>[1]) => {
			const object = (await store.binding.get(key, range)) as R2ObjectBodyShim;
			return { range: object.range, data: await bodyBytes(object) };
		};
		expect(await slice({ range: { offset: 10, length: 5 } })).toEqual({
			range: { offset: 10, length: 5 },
			data: data.subarray(10, 15),
		});
		expect((await slice({ range: { offset: 990 } })).data).toEqual(data.subarray(990));
		expect((await slice({ range: { offset: 995, length: 100 } })).data).toEqual(data.subarray(995));
		expect((await slice({ range: { length: 3 } })).data).toEqual(data.subarray(0, 3));
		expect(await slice({ range: { suffix: 4 } })).toEqual({
			range: { offset: 996, length: 4 },
			data: data.subarray(996),
		});
		expect((await slice({ range: { suffix: 5000 } })).data).toEqual(data);
		expect((await slice({ range: new Headers({ range: "bytes=100-199" }) })).data).toEqual(
			data.subarray(100, 200),
		);
		expect((await slice({ range: new Headers({ range: "bytes=-10" }) })).data).toEqual(data.subarray(990));
		expect((await slice({ range: new Headers({ range: "bytes=900-" }) })).data).toEqual(data.subarray(900));
		await expect(store.binding.get(key, { range: { offset: 1000 } })).rejects.toMatchObject({
			code: "InvalidRange",
		});
	}

	it("on owned blobs", async () => {
		await store.binding.put("owned", data);
		await check("owned");
	});

	it("on references", async () => {
		const file = join(dir, "ref.bin");
		writeFileSync(file, data);
		const location = await store.putReference("ref", file, { contentType: "video/mp4" });
		expect(location).toMatchObject({
			key: "ref",
			path: file,
			size: 1000,
			reference: true,
			contentType: "video/mp4",
		});
		expect(location.etag).toMatch(/^ref-[0-9a-f]{16}$/);
		await check("ref");
	});
});

describe("references", () => {
	it("delete and overwrite drop only the mapping", async () => {
		const file = join(dir, "clip.mov");
		writeFileSync(file, "movie bytes");
		await store.putReference("ref", file);
		expect(await ((await store.binding.get("ref")) as R2ObjectBodyShim).text()).toBe("movie bytes");
		await store.binding.put("ref", "replacement");
		expect(readFileSync(file, "utf8")).toBe("movie bytes");
		expect(store.locate("ref")?.reference).toBe(false);

		await store.putReference("ref", file);
		expect(blobFiles()).toHaveLength(0);
		await store.binding.delete("ref");
		expect(existsSync(file)).toBe(true);
		expect(await store.binding.head("ref")).toBeNull();
	});

	it("refreshes size and etag when the file changes", async () => {
		const file = join(dir, "grow.bin");
		writeFileSync(file, "abc");
		const first = await store.putReference("g", file);
		writeFileSync(file, "abcdef");
		const head = await store.binding.head("g");
		expect(head?.size).toBe(6);
		expect(head?.etag).not.toBe(first.etag);
	});
});

describe("list", () => {
	beforeEach(async () => {
		for (const key of ["a/1", "a/2", "a/sub/x", "a/sub/y", "b/1", "c", "transcripts/v1/a.json"]) {
			await store.binding.put(key, key, { httpMetadata: { contentType: "text/plain" } });
		}
	});

	it("lists by prefix in lexicographic order", async () => {
		const page = await store.binding.list({ prefix: "a/" });
		expect(page.objects.map((o) => o.key)).toEqual(["a/1", "a/2", "a/sub/x", "a/sub/y"]);
		expect(page.truncated).toBe(false);
		expect(page.cursor).toBeUndefined();
		expect(page.objects[0]?.httpMetadata).toEqual({});
		const withMeta = await store.binding.list({ prefix: "a/", include: ["httpMetadata"] });
		expect(withMeta.objects[0]?.httpMetadata.contentType).toBe("text/plain");
	});

	it("groups by delimiter", async () => {
		const root = await store.binding.list({ delimiter: "/" });
		expect(root.objects.map((o) => o.key)).toEqual(["c"]);
		expect(root.delimitedPrefixes).toEqual(["a/", "b/", "transcripts/"]);
		const a = await store.binding.list({ prefix: "a/", delimiter: "/" });
		expect(a.objects.map((o) => o.key)).toEqual(["a/1", "a/2"]);
		expect(a.delimitedPrefixes).toEqual(["a/sub/"]);
	});

	it("pages with an opaque cursor", async () => {
		const keys: string[] = [];
		let cursor: string | undefined;
		let pages = 0;
		do {
			const page = await store.binding.list({ limit: 2, cursor });
			keys.push(...page.objects.map((o) => o.key));
			cursor = page.truncated ? page.cursor : undefined;
			pages++;
		} while (cursor);
		expect(keys).toEqual(["a/1", "a/2", "a/sub/x", "a/sub/y", "b/1", "c", "transcripts/v1/a.json"]);
		expect(pages).toBe(4);

		const first = await store.binding.list({ limit: 2, delimiter: "/" });
		expect([...first.objects.map((o) => o.key), ...first.delimitedPrefixes]).toEqual(["a/", "b/"]);
		const second = await store.binding.list({ limit: 2, delimiter: "/", cursor: first.cursor });
		expect(second.objects.map((o) => o.key)).toEqual(["c"]);
		expect(second.delimitedPrefixes).toEqual(["transcripts/"]);
		expect(second.truncated).toBe(false);

		expect((await store.binding.list({ startAfter: "b/1" })).objects.map((o) => o.key)).toEqual([
			"c",
			"transcripts/v1/a.json",
		]);
	});
});

describe("binding multipart", () => {
	it("creates, uploads, completes", async () => {
		const upload = await store.binding.createMultipartUpload("imports/v.mp4", {
			httpMetadata: { contentType: "video/mp4" },
		});
		const p1 = bytes(5000);
		const p2 = bytes(123);
		const parts = [await upload.uploadPart(1, p1), await upload.uploadPart(2, streamOf(p2))];
		expect(parts[0]).toEqual({ partNumber: 1, etag: md5(p1) });
		const object = await upload.complete(parts);
		const expectedEtag = `${md5(Buffer.concat([Buffer.from(md5(p1), "hex"), Buffer.from(md5(p2), "hex")]))}-2`;
		expect(object.etag).toBe(expectedEtag);
		expect(object.size).toBe(5123);
		expect(object.httpMetadata.contentType).toBe("video/mp4");
		expect(await bodyBytes(await store.binding.get("imports/v.mp4"))).toEqual(
			new Uint8Array(Buffer.concat([p1, p2])),
		);
		expect(store.multipartKey(upload.uploadId)).toBeNull();
		expect(readdirSync(join(dir, "store", "multipart"))).toEqual([]);
		await expect(upload.complete(parts)).rejects.toMatchObject({ code: "NoSuchUpload" });
	});

	it("resumes by uploadId and aborts", async () => {
		const upload = await store.binding.createMultipartUpload("k");
		await upload.uploadPart(1, "part one");
		const resumed = store.binding.resumeMultipartUpload("k", upload.uploadId);
		await resumed.uploadPart(2, "part two");
		expect(store.listParts(upload.uploadId).map((p) => p.partNumber)).toEqual([1, 2]);
		await resumed.abort();
		expect(() => store.listParts(upload.uploadId)).toThrow(R2StoreError);
		await expect(resumed.uploadPart(3, "x")).rejects.toMatchObject({ code: "NoSuchUpload" });
		expect(await store.binding.head("k")).toBeNull();
		await expect(store.binding.resumeMultipartUpload("other", upload.uploadId).abort()).rejects.toMatchObject(
			{
				code: "NoSuchUpload",
			},
		);
	});

	it("rejects wrong etags and out-of-order parts", async () => {
		const id = store.createMultipart("k");
		const a = await store.uploadPart(id, 1, "aaa");
		const b = await store.uploadPart(id, 2, "bbb");
		await expect(
			store.completeMultipart(id, [a, { partNumber: 2, etag: "0".repeat(32) }]),
		).rejects.toMatchObject({
			code: "InvalidPart",
		});
		await expect(store.completeMultipart(id, [b, a])).rejects.toMatchObject({ code: "InvalidPartOrder" });
		const done = await store.completeMultipart(id, [a, { partNumber: 2, etag: `"${b.etag}"` }]);
		expect(readFileSync(done.path, "utf8")).toBe("aaabbb");
		expect(() => store.abortMultipart(id)).toThrow(R2StoreError);
	});
});

describe("linkMultipart", () => {
	it("synthesizes parts and completes into a reference to the file", async () => {
		const file = join(dir, "big.mov");
		const size = 10_000 + 1234;
		const data = bytes(size);
		writeFileSync(file, data);
		const partSize = 2500;
		const id = store.createMultipart("videos/v/original", { contentType: "video/quicktime" });
		store.linkMultipart(id, { path: file, sizeBytes: size, partSizeBytes: partSize });

		const parts = store.listParts(id);
		expect(parts).toHaveLength(Math.ceil(size / partSize));
		for (const part of parts) {
			expect(part.size).toBe(Math.min(partSize, size - (part.partNumber - 1) * partSize));
			expect(part.etag).toMatch(/^[0-9a-f]{32}$/);
		}
		expect(store.listParts(id)).toEqual(parts);
		await expect(store.uploadPart(id, 1, "nope")).rejects.toMatchObject({ code: "InvalidArgument" });
		await expect(store.completeMultipart(id, parts.slice(1))).rejects.toMatchObject({ code: "InvalidPart" });

		const location = await store.completeMultipart(
			id,
			parts.map((p) => ({ partNumber: p.partNumber, etag: `"${p.etag}"` })),
		);
		expect(location).toMatchObject({ path: file, size, reference: true, contentType: "video/quicktime" });
		expect(blobFiles()).toHaveLength(0);
		expect(await bodyBytes(await store.binding.get("videos/v/original"))).toEqual(data);

		await store.binding.delete("videos/v/original");
		expect(readFileSync(file)).toEqual(Buffer.from(data));
	});
});

describe("persistence", () => {
	it("reopens the same directory and collects orphaned blobs", async () => {
		await store.binding.put("keep", "kept");
		store.close();
		writeFileSync(join(dir, "store", "blobs", "orphan"), "x");
		store = new R2Store(join(dir, "store"));
		expect(await ((await store.binding.get("keep")) as R2ObjectBodyShim).text()).toBe("kept");
		expect(blobFiles()).toHaveLength(1);
	});
});
