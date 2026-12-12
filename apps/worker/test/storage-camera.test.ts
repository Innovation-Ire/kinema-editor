// FX3 sidecars with synthetic identifiers and recording dates exercise
// Sony NonRealTimeMeta parsing, timecode maths, upload and PATCH metadata,
// and source timecode on comments.
import { env } from "cloudflare:test";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	decodeSonyLtc,
	parseSonyFps,
	parseSonyNonRealTimeMeta,
	sonyClipNameFromSidecar,
	sourceTimecodeAt,
	timecodeFramesAt,
} from "#shared/camera.ts";
import type { Comment, Upload, Video, VideoFile } from "#shared/contract.ts";
import { framesToTimecode, timecodeToFrames } from "#shared/timecode.ts";
import { getDb } from "../db/client.ts";
import { videoFiles } from "../db/schema.ts";
import { MEMBER, resetTables, seedFolder, seedVideo, setup } from "./api-helpers.ts";
import { FakeCloud, mediaApi } from "./media-fixtures.ts";

// C0013M01.XML for an ILME-FX3A (23.98p, S-Log3, 540 frames).
const C0013 = `<?xml version="1.0" encoding="UTF-8"?>
<NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.20" xmlns:lib="urn:schemas-professionalDisc:lib:ver.2.10" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" lastUpdate="2024-01-01T12:00:23-08:00">
	<TargetMaterial umidRef="060A2B340101010501010D431300000000000000000000000000000000000013"/>
	<Duration value="540"/>
	<LtcChangeTable tcFps="24" halfStep="false">
		<LtcChange frameCount="0" value="12410300" status="increment"/>
		<LtcChange frameCount="539" value="23030400" status="end"/>
	</LtcChangeTable>
	<CreationDate value="2024-01-01T12:00:00-08:00"/>
	<KlvPacketTable>
		<KlvPacket key="060E2B34010101050301020A02000000" frameCount="0" lengthValue="095F5265635374617274" status="spot"/>
	</KlvPacketTable>
	<VideoFormat>
		<VideoRecPort port="DIRECT"/>
		<VideoFrame videoCodec="AVC_3840_2160_H422IP@L51" captureFps="23.98p" formatFps="23.98p"/>
		<VideoLayout pixel="3840" numOfVerticalLine="2160" aspectRatio="16:9"/>
	</VideoFormat>
	<AudioFormat numOfChannel="2">
		<AudioRecPort port="DIRECT" audioCodec="LPCM16" trackDst="CH1"/>
		<AudioRecPort port="DIRECT" audioCodec="LPCM16" trackDst="CH2"/>
	</AudioFormat>
	<Device manufacturer="Sony" modelName="ILME-FX3A" serialNo="00000001"/>
	<Lens modelName="28-105mm F2.8 DG DN | Art 024"/>
	<RecordingMode type="normal" cacheRec="false"/>
	<AcquisitionRecord>
		<Group name="CameraUnitMetadataSet">
			<Item name="CaptureGammaEquation" value="s-log3-cine"/>
			<Item name="CaptureColorPrimaries" value="s-gamut3-cine"/>
			<Item name="CodingEquations" value="rec709"/>
		</Group>
		<ChangeTable name="ImagerControlInformation">
			<Event frameCount="0" status="start"/>
		</ChangeTable>
	</AcquisitionRecord>
	<RelevantFiles>
		<RelatedTo file="SL3SG3Ctos709.cube" rel="LUT"/>
	</RelevantFiles>
</NonRealTimeMeta>`;

// C0040M01.XML differs only in these lines (5112 frames from 00:18:40:00).
const C0040 = C0013.replace("2024-01-01T12:00:23-08:00", "2024-01-02T17:03:33-08:00")
	.replace(
		"060A2B340101010501010D431300000000000000000000000000000000000013",
		"060A2B340101010501010D431300000000000000000000000000000000000040",
	)
	.replace('<Duration value="540"/>', '<Duration value="5112"/>')
	.replace('frameCount="0" value="12410300"', 'frameCount="0" value="00401800"')
	.replace('frameCount="539" value="23030400"', 'frameCount="5111" value="23122200"')
	.replace("2024-01-01T12:00:00-08:00", "2024-01-02T17:00:00-08:00");

const NTSC_24 = 24000 / 1001;

afterEach(() => vi.unstubAllGlobals());
beforeEach(async () => {
	await resetTables();
});

describe("Sony NonRealTimeMeta", () => {
	it("parses an FX3 sidecar", () => {
		const camera = parseSonyNonRealTimeMeta(C0013, "C0013M01.XML");
		expect(camera).toMatchObject({
			source: "sony_xml",
			clipName: "C0013",
			reel: "C0013",
			startTimecode: "00:03:41:12",
			timecodeRate: 24,
			dropFrame: false,
			durationFrames: 540,
			captureGamma: "s-log3-cine",
			captureGamut: "s-gamut3-cine",
			codingEquations: "rec709",
			cameraManufacturer: "Sony",
			cameraModel: "ILME-FX3A",
			cameraSerial: "00000001",
			lens: "28-105mm F2.8 DG DN | Art 024",
			videoCodec: "AVC_3840_2160_H422IP@L51",
			width: 3840,
			height: 2160,
			umid: "060A2B340101010501010D431300000000000000000000000000000000000013",
			lut: "SL3SG3Ctos709.cube",
		});
		expect(camera.frameRate).toBeCloseTo(NTSC_24, 9);
		expect(camera.recordedAt).toBe(Date.parse("2024-01-01T12:00:00-08:00"));
	});

	it("start timecode plus duration lands on the sidecar's end timecode", () => {
		for (const [xml, endLtc, lastFrame] of [
			[C0013, "23030400", 539],
			[C0040, "23122200", 5111],
		] as const) {
			const camera = parseSonyNonRealTimeMeta(xml);
			const rate = { timecodeRate: 24, dropFrame: false };
			const start = timecodeToFrames(camera.startTimecode ?? "", rate) ?? Number.NaN;
			expect(framesToTimecode(start + lastFrame, rate)).toBe(decodeSonyLtc(endLtc, 24)?.timecode);
			// The same through seconds at 23.976: the last frame's time.
			expect(sourceTimecodeAt(camera, lastFrame / NTSC_24, null)).toBe(decodeSonyLtc(endLtc, 24)?.timecode);
		}
		expect(parseSonyNonRealTimeMeta(C0040).startTimecode).toBe("00:18:40:00");
	});

	it("rejects other XML and reads clip names and rates", () => {
		expect(() => parseSonyNonRealTimeMeta("<FCPXML/>")).toThrow(/NonRealTimeMeta/);
		expect(sonyClipNameFromSidecar("/Volumes/A/C0013M01.XML")).toBe("C0013");
		expect(sonyClipNameFromSidecar("notes.xml")).toBeNull();
		expect(parseSonyFps("23.98p")).toBeCloseTo(NTSC_24, 9);
		expect(parseSonyFps("59.94i")).toBeCloseTo(60000 / 1001, 9);
		expect(parseSonyFps("25p")).toBe(25);
	});
});

describe("timecode", () => {
	it("decodes Sony LTC including the drop-frame flag", () => {
		expect(decodeSonyLtc("12410300", 24)).toEqual({ timecode: "00:03:41:12", dropFrame: false });
		// 0x40 in the frames byte is the drop-frame flag (29.97 DF).
		expect(decodeSonyLtc("42000110", 30)).toEqual({ timecode: "10:01:00;02", dropFrame: true });
	});

	it("round-trips drop-frame timecode at 29.97 and 59.94", () => {
		for (const fps of [30, 60]) {
			const rate = { timecodeRate: fps, dropFrame: true };
			for (let f = 0; f < fps * 60 * 30; f += 7) {
				expect(timecodeToFrames(framesToTimecode(f, rate), rate)).toBe(f);
			}
		}
		const df = { timecodeRate: 30, dropFrame: true };
		expect(framesToTimecode(1800, df)).toBe("00:01:00;02");
		expect(framesToTimecode(17982, df)).toBe("00:10:00;00");
		expect(timecodeToFrames("00:01:00;00", df)).toBeNull();
	});

	it("maps seconds to timecode frames at the file's rate", () => {
		expect(timecodeFramesAt(1, NTSC_24, 24)).toBe(23);
		expect(timecodeFramesAt(1001 / 1000, NTSC_24, 24)).toBe(24);
		// 50p recorded with 25 fps timecode: two video frames per timecode frame.
		expect(timecodeFramesAt(1, 50, 25)).toBe(25);
		expect(sourceTimecodeAt(null, 3, 24)).toBeNull();
	});
});

describe("camera metadata through the API", () => {
	const api = mediaApi();

	async function context() {
		const cloud = new FakeCloud();
		cloud.install();
		const { team } = await setup();
		const folderId = await seedFolder(team.id, "Shoot");
		return { cloud, folderId };
	}

	it("is accepted on upload start and complete, and shown on the file", async () => {
		const { cloud, folderId } = await context();
		const videoId = await seedVideo(folderId, { kind: "raw", status: "uploading" });
		const camera = parseSonyNonRealTimeMeta(C0013, "C0013M01.XML");
		const { upload } = await api.json<{ upload: Upload }>(
			`/api/videos/${videoId}/files/source/uploads`,
			{
				method: "POST",
				as: MEMBER,
				body: { filename: "C0013.MP4", contentType: "video/mp4", sizeBytes: 100, camera },
			},
			201,
		);
		const row = await getDb(env)
			.select()
			.from(videoFiles)
			.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, "source")))
			.get();
		expect(row?.camera).toMatchObject({ startTimecode: "00:03:41:12", cameraModel: "ILME-FX3A" });

		const base = `/api/uploads/${encodeURIComponent(upload.uploadId)}`;
		const { parts } = await api.json<{ parts: { partNumber: number; url: string }[] }>(`${base}/parts`, {
			method: "POST",
			as: MEMBER,
			body: { partNumbers: [1] },
		});
		const etag = await cloud.putPart(parts[0]?.url ?? "", 100);
		// complete can carry (or correct) the metadata.
		const { video } = await api.json<{ video: Video }>(`${base}/complete`, {
			method: "POST",
			as: MEMBER,
			body: { parts: [{ partNumber: 1, etag }], camera: { ...camera, reel: "A001" } },
		});
		expect(video.source).toMatchObject({
			status: "ready",
			storageClass: "Standard",
			camera: { reel: "A001", startTimecode: "00:03:41:12", timecodeRate: 24 },
		});
	});

	it("PATCH sets camera metadata; comments get source timecode", async () => {
		const { folderId } = await context();
		const videoId = await seedVideo(folderId, { kind: "raw", frameRate: NTSC_24 });
		await getDb(env)
			.update(videoFiles)
			.set({ status: "ready", key: `raw/${videoId}/source/C0013.MP4`, sizeBytes: 10 })
			.where(and(eq(videoFiles.videoId, videoId), eq(videoFiles.role, "source")));
		const camera = parseSonyNonRealTimeMeta(C0013, "C0013M01.XML");

		const viewerTry = await api.call(`/api/videos/${videoId}/files/source`, {
			method: "PATCH",
			as: "viewer@example.com",
			body: { camera },
		});
		expect(viewerTry.status).toBe(403);

		const { file } = await api.json<{ file: VideoFile }>(`/api/videos/${videoId}/files/source`, {
			method: "PATCH",
			as: MEMBER,
			body: { camera },
		});
		expect(file.camera).toMatchObject({ startTimecode: "00:03:41:12" });

		const { comment } = await api.json<{ comment: Comment }>(
			"/api/comments",
			{ method: "POST", as: MEMBER, body: { videoId, text: "Soft focus", timestampSeconds: 10 } },
			201,
		);
		// 10 s at 23.976 is frame 239 → 00:03:41:12 + 239 frames = 00:03:51:11.
		expect(comment.sourceTimecode).toBe("00:03:51:11");

		// Clearing it.
		const cleared = await api.json<{ file: VideoFile }>(`/api/videos/${videoId}/files/source`, {
			method: "PATCH",
			as: MEMBER,
			body: { camera: null },
		});
		expect(cleared.file.camera).toBeNull();
	});
});
