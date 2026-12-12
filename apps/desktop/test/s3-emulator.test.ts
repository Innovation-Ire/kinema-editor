import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AwsClient } from "aws4fetch";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { R2Store } from "../src/host/r2-store.ts";
import type { R2ObjectBodyShim } from "../src/host/r2-types.ts";
import { createS3Handler } from "../src/host/s3-emulator.ts";

// Mirrors apps/worker/storage/r2.ts: path-style URLs, aws4fetch with service s3 / region auto.
const ENDPOINT = "http://127.0.0.1:8787/_s3";
const BUCKET = "kinema-media";
const ORIGIN = "https://kinema.example.com";

let dir: string;
let store: R2Store;
let handler: (request: Request) => Promise<Response>;
const aws = new AwsClient({
	accessKeyId: "AKLOCAL",
	secretAccessKey: "local-secret",
	service: "s3",
	region: "auto",
});

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "kinema-s3-"));
	store = new R2Store(join(dir, "store"));
	handler = createS3Handler({
		store,
		bucket: BUCKET,
		accessKeyId: "AKLOCAL",
		secretAccessKey: "local-secret",
		basePath: "/_s3",
		allowedOrigins: [ORIGIN],
	});
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

function objectUrl(key: string, query?: Record<string, string>): URL {
	const path = key.split("/").map(encodeURIComponent).join("/");
	const url = new URL(`${ENDPOINT}/${encodeURIComponent(BUCKET)}/${path}`);
	for (const [name, value] of Object.entries(query ?? {})) url.searchParams.set(name, value);
	return url;
}

async function send(url: URL, init: RequestInit & { aws?: Record<string, unknown> } = {}): Promise<Response> {
	return await handler(await aws.sign(url.toString(), init));
}

async function presign(method: string, url: URL, expires = 3600, datetime?: string): Promise<string> {
	url.searchParams.set("X-Amz-Expires", String(expires));
	const signed = await aws.sign(url.toString(), { method, aws: { signQuery: true, datetime } });
	return signed.url;
}

const xmlText = (xml: string, tag: string) =>
	new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1] ?? null;
const bytes = (n: number, seed = 0) => Uint8Array.from({ length: n }, (_, i) => (i + seed) % 251);

function attachmentDisposition(filename: string): string {
	const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

describe("S3 multipart", () => {
	it("create, presigned part PUTs from the browser, list, complete", async () => {
		const key = "videos/abc/original file (1).mov";
		const created = await send(objectUrl(key, { uploads: "" }), {
			method: "POST",
			headers: { "Content-Type": "video/quicktime" },
		});
		expect(created.status).toBe(200);
		const uploadId = xmlText(await created.text(), "UploadId") as string;
		expect(uploadId).toMatch(/^[A-Za-z0-9_-]{20,}$/);

		const p1 = bytes(6000, 1);
		const p2 = bytes(10, 2);
		const etags: string[] = [];
		for (const [n, body] of [
			[1, p1],
			[2, p2],
		] as const) {
			const url = await presign("PUT", objectUrl(key, { partNumber: String(n), uploadId }));
			// The browser adds Content-Type and Origin, neither of which was signed.
			const res = await handler(
				new Request(url, {
					method: "PUT",
					body: new Blob([body]).stream(),
					duplex: "half",
					headers: { Origin: ORIGIN, "Content-Type": "application/octet-stream" },
				} as RequestInit),
			);
			expect(res.status).toBe(200);
			expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
			expect(res.headers.get("access-control-expose-headers")).toContain("ETag");
			const etag = res.headers.get("etag") as string;
			expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
			etags.push(etag);
		}

		const listed = await send(objectUrl(key, { uploadId, "max-parts": "1" }));
		const page1 = await listed.text();
		expect(xmlText(page1, "IsTruncated")).toBe("true");
		expect(xmlText(page1, "NextPartNumberMarker")).toBe("1");
		expect(xmlText(page1, "Size")).toBe("6000");
		const page2 = await (
			await send(objectUrl(key, { uploadId, "max-parts": "1", "part-number-marker": "1" }))
		).text();
		expect(xmlText(page2, "PartNumber")).toBe("2");
		expect(xmlText(page2, "IsTruncated")).toBe("false");
		expect(xmlText(page2, "ETag")).toBe(etags[1]?.replaceAll('"', "&quot;"));

		const xml =
			'<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
			etags.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${etag}</ETag></Part>`).join("") +
			"</CompleteMultipartUpload>";
		const completed = await send(objectUrl(key, { uploadId }), {
			method: "POST",
			headers: { "Content-Type": "application/xml" },
			body: xml,
		});
		expect(completed.status).toBe(200);
		expect(xmlText(await completed.text(), "ETag")).toMatch(/^&quot;[0-9a-f]{32}-2&quot;$/);

		const object = (await store.binding.get(key)) as R2ObjectBodyShim;
		expect(object.httpMetadata.contentType).toBe("video/quicktime");
		expect(new Uint8Array(await object.arrayBuffer())).toEqual(new Uint8Array(Buffer.concat([p1, p2])));
	});

	it("complete with a wrong ETag is InvalidPart; abort is 204 then NoSuchUpload", async () => {
		const key = "k";
		const uploadId = store.createMultipart(key);
		await store.uploadPart(uploadId, 1, "abc");
		const bad = await send(objectUrl(key, { uploadId }), {
			method: "POST",
			body: `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>"${"0".repeat(32)}"</ETag></Part></CompleteMultipartUpload>`,
		});
		expect(bad.status).toBe(400);
		expect(xmlText(await bad.text(), "Code")).toBe("InvalidPart");

		expect((await send(objectUrl(key, { uploadId }), { method: "DELETE" })).status).toBe(204);
		const again = await send(objectUrl(key, { uploadId }), { method: "DELETE" });
		expect(again.status).toBe(404);
		expect(xmlText(await again.text(), "Code")).toBe("NoSuchUpload");
		const list = await send(objectUrl(key, { uploadId }));
		expect(xmlText(await list.text(), "Code")).toBe("NoSuchUpload");
	});

	it("binding and S3 share the uploadId namespace", async () => {
		const upload = await store.binding.createMultipartUpload("shared");
		const part = await upload.uploadPart(1, "from the binding");
		const listed = await (await send(objectUrl("shared", { uploadId: upload.uploadId }))).text();
		expect(xmlText(listed, "ETag")).toBe(`&quot;${part.etag}&quot;`);
	});

	it("lists synthesized parts of a linked upload and completes it into a reference", async () => {
		const file = join(dir, "clip.mp4");
		const data = bytes(2600);
		writeFileSync(file, data);
		const key = "videos/linked/original";
		const created = await send(objectUrl(key, { uploads: "" }), {
			method: "POST",
			headers: { "Content-Type": "video/mp4" },
		});
		const uploadId = xmlText(await created.text(), "UploadId") as string;
		store.linkMultipart(uploadId, { path: file, sizeBytes: data.length, partSizeBytes: 1000 });
		const listed = await (await send(objectUrl(key, { uploadId }))).text();
		const parts = [...listed.matchAll(/<Part>([\s\S]*?)<\/Part>/g)].map((m) => ({
			n: Number(xmlText(m[1] ?? "", "PartNumber")),
			etag: (xmlText(m[1] ?? "", "ETag") ?? "").replaceAll("&quot;", '"'),
			size: Number(xmlText(m[1] ?? "", "Size")),
		}));
		expect(parts.map((p) => p.size)).toEqual([1000, 1000, 600]);
		const xml = `<CompleteMultipartUpload>${parts.map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${p.etag}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
		expect((await send(objectUrl(key, { uploadId }), { method: "POST", body: xml })).status).toBe(200);
		expect(store.locate(key)).toMatchObject({ reference: true, path: file, size: 2600 });
	});
});

describe("objects", () => {
	it("PUT, GET, HEAD, DELETE with header signing", async () => {
		const key = "notes/hello world.txt";
		const put = await send(objectUrl(key), {
			method: "PUT",
			headers: { "Content-Type": "text/plain", "x-amz-meta-owner": "me" },
			body: "hello there",
		});
		expect(put.status).toBe(200);
		const etag = put.headers.get("etag");

		const get = await send(objectUrl(key));
		expect(get.status).toBe(200);
		expect(get.headers.get("etag")).toBe(etag);
		expect(get.headers.get("content-type")).toBe("text/plain");
		expect(get.headers.get("content-length")).toBe("11");
		expect(get.headers.get("accept-ranges")).toBe("bytes");
		expect(get.headers.get("x-amz-meta-owner")).toBe("me");
		expect(get.headers.get("last-modified")).toMatch(/GMT$/);
		expect(await get.text()).toBe("hello there");

		const head = await send(objectUrl(key), { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-length")).toBe("11");
		expect(await head.text()).toBe("");

		expect((await send(objectUrl(key), { method: "DELETE" })).status).toBe(204);
		const missing = await send(objectUrl(key));
		expect(missing.status).toBe(404);
		expect(xmlText(await missing.text(), "Code")).toBe("NoSuchKey");
		expect((await send(objectUrl(key), { method: "HEAD" })).status).toBe(404);
	});

	it("presigned GET honours Range and response-content-disposition", async () => {
		const data = bytes(1000);
		await store.binding.put("videos/v/original", data, { httpMetadata: { contentType: "video/mp4" } });
		const disposition = attachmentDisposition("Café cut (final)'s.mp4");
		const url = await presign(
			"GET",
			objectUrl("videos/v/original", { "response-content-disposition": disposition }),
		);

		const full = await handler(new Request(url));
		expect(full.status).toBe(200);
		expect(full.headers.get("content-disposition")).toBe(disposition);
		expect(full.headers.get("content-type")).toBe("video/mp4");
		expect(new Uint8Array(await full.arrayBuffer())).toEqual(data);

		const ranged = await handler(new Request(url, { headers: { Range: "bytes=100-199" } }));
		expect(ranged.status).toBe(206);
		expect(ranged.headers.get("content-range")).toBe("bytes 100-199/1000");
		expect(ranged.headers.get("content-length")).toBe("100");
		expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(data.subarray(100, 200));

		const suffix = await handler(new Request(url, { headers: { Range: "bytes=-10" } }));
		expect(suffix.headers.get("content-range")).toBe("bytes 990-999/1000");
		const open = await handler(new Request(url, { headers: { Range: "bytes=995-5000" } }));
		expect(open.headers.get("content-range")).toBe("bytes 995-999/1000");

		const unsatisfiable = await handler(new Request(url, { headers: { Range: "bytes=1000-" } }));
		expect(unsatisfiable.status).toBe(416);
		expect(unsatisfiable.headers.get("content-range")).toBe("bytes */1000");
	});

	it("serves references through presigned GET with ranges", async () => {
		const file = join(dir, "ref.mov");
		writeFileSync(file, "0123456789");
		await store.putReference("ref", file, { contentType: "video/quicktime" });
		const url = await presign("GET", objectUrl("ref"));
		const res = await handler(new Request(url, { headers: { Range: "bytes=2-4" } }));
		expect(res.status).toBe(206);
		expect(await res.text()).toBe("234");
	});

	it("verifies a signed payload hash", async () => {
		const body = "payload";
		const { createHash } = await import("node:crypto");
		const good = createHash("sha256").update(body).digest("hex");
		const ok = await send(objectUrl("hashed"), {
			method: "PUT",
			headers: { "X-Amz-Content-Sha256": good },
			body,
		});
		expect(ok.status).toBe(200);
		const wrong = createHash("sha256").update("other").digest("hex");
		const bad = await send(objectUrl("hashed2"), {
			method: "PUT",
			headers: { "X-Amz-Content-Sha256": wrong },
			body,
		});
		expect(bad.status).toBe(400);
		expect(xmlText(await bad.text(), "Code")).toBe("XAmzContentSHA256Mismatch");
		expect(await store.binding.head("hashed2")).toBeNull();
	});
});

describe("authentication", () => {
	it("refuses unsigned, tampered, wrong-key and expired requests", async () => {
		await store.binding.put("secret", "data");
		const unsigned = await handler(new Request(objectUrl("secret")));
		expect(unsigned.status).toBe(403);
		expect(xmlText(await unsigned.text(), "Code")).toBe("AccessDenied");

		const url = await presign("GET", objectUrl("secret"));
		const tamperedPath = url.replace("/secret?", "/secreT?");
		const r1 = await handler(new Request(tamperedPath));
		expect(r1.status).toBe(403);
		expect(xmlText(await r1.text(), "Code")).toBe("SignatureDoesNotMatch");

		const tamperedQuery = new URL(url);
		tamperedQuery.searchParams.set("response-content-type", "text/html");
		expect((await handler(new Request(tamperedQuery))).status).toBe(403);

		const tamperedSig = new URL(url);
		const sig = tamperedSig.searchParams.get("X-Amz-Signature") as string;
		tamperedSig.searchParams.set("X-Amz-Signature", (sig[0] === "a" ? "b" : "a") + sig.slice(1));
		expect((await handler(new Request(tamperedSig))).status).toBe(403);

		const otherHost = url.replace("127.0.0.1:8787", "localhost:8787");
		expect((await handler(new Request(otherHost))).status).toBe(403);

		const expired = await presign("GET", objectUrl("secret"), 60, "20200101T000000Z");
		const r2 = await handler(new Request(expired));
		expect(r2.status).toBe(403);
		expect(await r2.text()).toContain("Request has expired");

		const wrongKey = new AwsClient({
			accessKeyId: "AKLOCAL",
			secretAccessKey: "nope",
			service: "s3",
			region: "auto",
		});
		const r3 = await handler(await wrongKey.sign(objectUrl("secret").toString()));
		expect(r3.status).toBe(403);
		expect(xmlText(await r3.text(), "Code")).toBe("SignatureDoesNotMatch");

		const otherId = new AwsClient({
			accessKeyId: "AKOTHER",
			secretAccessKey: "local-secret",
			service: "s3",
			region: "auto",
		});
		const r4 = await handler(await otherId.sign(objectUrl("secret").toString()));
		expect(xmlText(await r4.text(), "Code")).toBe("InvalidAccessKeyId");

		const stale = await handler(
			await aws.sign(objectUrl("secret").toString(), { aws: { datetime: "20200101T000000Z" } }),
		);
		expect(stale.status).toBe(403);
		expect(xmlText(await stale.text(), "Code")).toBe("RequestTimeTooSkewed");

		const headerTampered = await aws.sign(objectUrl("secret").toString(), { method: "GET" });
		const forged = new Request(objectUrl("secret").toString(), {
			method: "DELETE",
			headers: headerTampered.headers,
		});
		expect((await handler(forged)).status).toBe(403);
		expect(await store.binding.head("secret")).not.toBeNull();
	});

	it("refuses a presigned part PUT for another part number", async () => {
		const uploadId = store.createMultipart("k");
		const url = new URL(await presign("PUT", objectUrl("k", { partNumber: "1", uploadId })));
		url.searchParams.set("partNumber", "2");
		const res = await handler(new Request(url, { method: "PUT", body: "x" }));
		expect(res.status).toBe(403);
		expect(store.listParts(uploadId)).toEqual([]);
	});
});

describe("CORS", () => {
	it("answers preflights for allowed origins only", async () => {
		const ok = await handler(
			new Request(objectUrl("k", { partNumber: "1", uploadId: "x" }), {
				method: "OPTIONS",
				headers: {
					Origin: ORIGIN,
					"Access-Control-Request-Method": "PUT",
					"Access-Control-Request-Headers": "content-type",
					"Access-Control-Request-Private-Network": "true",
				},
			}),
		);
		expect(ok.status).toBe(204);
		expect(ok.headers.get("access-control-allow-origin")).toBe(ORIGIN);
		expect(ok.headers.get("access-control-allow-methods")).toContain("PUT");
		expect(ok.headers.get("access-control-allow-headers")).toBe("content-type");
		expect(ok.headers.get("access-control-allow-private-network")).toBe("true");

		const denied = await handler(
			new Request(objectUrl("k"), {
				method: "OPTIONS",
				headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "PUT" },
			}),
		);
		expect(denied.status).toBe(403);
		expect(denied.headers.get("access-control-allow-origin")).toBeNull();

		await store.binding.put("k", "v");
		const url = await presign("GET", objectUrl("k"));
		const foreign = await handler(new Request(url, { headers: { Origin: "https://evil.example" } }));
		expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
	});
});
