import { afterEach, describe, expect, it, vi } from "vitest";
import {
	abortMultipart,
	attachmentDisposition,
	buildCompleteMultipartXml,
	completeMultipart,
	listUploadedParts,
	objectUrl,
	parseInitiateMultipartUpload,
	parseListParts,
	presignGet,
	R2Error,
	signUploadParts,
	startMultipart,
	xmlText,
} from "../storage/r2.ts";
import { BUCKET, FakeCloud, makeEnv, R2_HOST } from "./media-fixtures.ts";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("XML parsing", () => {
	it("reads the UploadId from InitiateMultipartUploadResult", () => {
		const xml = `<?xml version="1.0" encoding="UTF-8"?>
<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>kinema</Bucket><Key>raw/v1/source/C0143.MP4</Key>
  <UploadId>AAbbCC+/=~id</UploadId>
</InitiateMultipartUploadResult>`;
		expect(parseInitiateMultipartUpload(xml)).toBe("AAbbCC+/=~id");
		expect(() => parseInitiateMultipartUpload("<InitiateMultipartUploadResult/>")).toThrow(R2Error);
	});

	it("parses ListParts parts, decoding quoted ETags, and pagination fields", () => {
		const xml = `<ListPartsResult>
  <IsTruncated>true</IsTruncated><NextPartNumberMarker>2</NextPartNumberMarker>
  <Part><PartNumber>1</PartNumber><LastModified>x</LastModified><ETag>&quot;abc&quot;</ETag><Size>67108864</Size></Part>
  <Part><PartNumber>2</PartNumber><ETag>"def"</ETag><Size>5</Size></Part>
  <Part><PartNumber>bad</PartNumber><ETag>"x"</ETag><Size>1</Size></Part>
</ListPartsResult>`;
		expect(parseListParts(xml)).toEqual({
			parts: [
				{ partNumber: 1, etag: '"abc"', sizeBytes: 67108864 },
				{ partNumber: 2, etag: '"def"', sizeBytes: 5 },
			],
			isTruncated: true,
			nextPartNumberMarker: "2",
		});
		expect(parseListParts("<ListPartsResult><IsTruncated>false</IsTruncated></ListPartsResult>")).toEqual({
			parts: [],
			isTruncated: false,
			nextPartNumberMarker: null,
		});
	});

	it("decodes entities and reads attributes-bearing tags", () => {
		expect(
			xmlText(
				`<Error><Code a="1">NoSuchUpload</Code><Message>a &amp; b &#x41;&#66;</Message></Error>`,
				"Code",
			),
		).toBe("NoSuchUpload");
		expect(xmlText("<Message>a &amp; b &#x41;&#66;</Message>", "Message")).toBe("a & b AB");
		expect(xmlText("<A>1</A>", "B")).toBeNull();
	});

	it("builds CompleteMultipartUpload sorted, with ETags quoted exactly once", () => {
		const xml = buildCompleteMultipartXml([
			{ partNumber: 2, etag: "def" },
			{ partNumber: 1, etag: '"abc"' },
		]);
		expect(xml).toBe(
			'<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Part><PartNumber>1</PartNumber><ETag>"abc"</ETag></Part><Part><PartNumber>2</PartNumber><ETag>"def"</ETag></Part></CompleteMultipartUpload>',
		);
	});
});

describe("presigned URLs", () => {
	it("builds path-style object URLs with encoded key segments", () => {
		const url = objectUrl(makeEnv({ R2_ENDPOINT: `https://${R2_HOST}/` }), "raw/v1/source/My Clip #1.mov");
		expect(url.toString()).toBe(`https://${R2_HOST}/${BUCKET}/raw/v1/source/My%20Clip%20%231.mov`);
	});

	it("signs UploadPart PUT URLs in the query string", async () => {
		const env = makeEnv();
		const [part] = await signUploadParts(env, "raw/v1/source/C0143.MP4", "up/1+2", [7], 3600);
		expect(part?.partNumber).toBe(7);
		const url = new URL(part?.url ?? "");
		expect(url.host).toBe(R2_HOST);
		expect(url.pathname).toBe(`/${BUCKET}/raw/v1/source/C0143.MP4`);
		expect(url.searchParams.get("partNumber")).toBe("7");
		expect(url.searchParams.get("uploadId")).toBe("up/1+2");
		expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
		expect(url.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
		expect(url.searchParams.get("X-Amz-Credential")).toMatch(/^AKIDTEST\/\d{8}\/auto\/s3\/aws4_request$/);
		expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
		expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
	});

	it("signs GETs with an attachment filename", async () => {
		const url = new URL(
			await presignGet(makeEnv(), "raw/v1/source/C0143.MP4", {
				expiresInSeconds: 600,
				downloadFilename: 'Café "take" 2.mp4',
			}),
		);
		expect(url.searchParams.get("X-Amz-Expires")).toBe("600");
		expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
		expect(url.searchParams.get("response-content-disposition")).toBe(
			attachmentDisposition('Café "take" 2.mp4'),
		);
		expect(attachmentDisposition('Café "take" 2.mp4')).toBe(
			`attachment; filename="Caf_ _take_ 2.mp4"; filename*=UTF-8''Caf%C3%A9%20%22take%22%202.mp4`,
		);
	});
});

describe("multipart calls against a fake R2", () => {
	it("starts, lists across pages, completes and aborts", async () => {
		const cloud = new FakeCloud();
		cloud.install();
		cloud.listPageSize = 2;
		const env = makeEnv();

		const { uploadId } = await startMultipart(env, "raw/v1/source/a.mp4", "video/mp4");
		const create = cloud.r2Requests[0];
		expect(create?.method).toBe("POST");
		expect(create?.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\//);
		expect(create?.headers.get("content-type")).toBe("video/mp4");

		const signed = await signUploadParts(env, "raw/v1/source/a.mp4", uploadId, [1, 2, 3]);
		const etags = [];
		for (const p of signed) etags.push({ partNumber: p.partNumber, etag: await cloud.putPart(p.url, 10) });

		const listed = await listUploadedParts(env, "raw/v1/source/a.mp4", uploadId);
		expect(listed.map((p) => p.partNumber)).toEqual([1, 2, 3]);
		expect(listed.map((p) => p.etag)).toEqual(etags.map((e) => e.etag));
		const listCalls = cloud.r2Requests.filter((r) => r.method === "GET");
		expect(listCalls).toHaveLength(2);
		expect(new URL(listCalls[1]?.url ?? "").searchParams.get("part-number-marker")).toBe("2");

		await expect(
			completeMultipart(env, "raw/v1/source/a.mp4", uploadId, [{ partNumber: 1, etag: '"wrong"' }]),
		).rejects.toMatchObject({ code: "InvalidPart" });
		await completeMultipart(env, "raw/v1/source/a.mp4", uploadId, etags);
		expect(cloud.objects.has("raw/v1/source/a.mp4")).toBe(true);

		const second = await startMultipart(env, "raw/v1/source/b.mp4", "video/mp4");
		await abortMultipart(env, "raw/v1/source/b.mp4", second.uploadId);
		expect(cloud.aborted).toEqual([second.uploadId]);
		// Already gone: still fine.
		await abortMultipart(env, "raw/v1/source/b.mp4", second.uploadId);
	});
});
