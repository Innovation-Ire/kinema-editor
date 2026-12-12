// QC measuring and judging (shared/qc.ts) against REAL ffmpeg 9.1 output:
// apps/worker/qc/fixtures/ holds ffprobe JSON and ffmpeg stderr captured with the
// exact commands the container and the CLI run (apps/qc-runner/capture-fixtures.ts
// regenerates them). Then the threshold logic, case by case.
import { describe, expect, it } from "vitest";
import {
	buildAnalysisArgs,
	buildProbeArgs,
	DEFAULT_QC_PROFILE,
	detectParams,
	judgeQc,
	parseAnalysis,
	parseProbe,
	QC_CHECK_IDS,
	type QcCheckId,
	type QcContext,
	type QcMeasurements,
	type QcProfile,
	signQcCallback,
	verifyQcCallback,
} from "#shared/qc.ts";
import blackProbe from "../qc/fixtures/black.probe.json?raw";
import blackErr from "../qc/fixtures/black.stderr.txt?raw";
import flashProbe from "../qc/fixtures/flash.probe.json?raw";
import flashErr from "../qc/fixtures/flash.stderr.txt?raw";
import frozenProbe from "../qc/fixtures/frozen.probe.json?raw";
import frozenErr from "../qc/fixtures/frozen.stderr.txt?raw";
import hdrProbe from "../qc/fixtures/hdr.probe.json?raw";
import hdrErr from "../qc/fixtures/hdr.stderr.txt?raw";
import loudProbe from "../qc/fixtures/loud.probe.json?raw";
import loudErr from "../qc/fixtures/loud.stderr.txt?raw";
import nominalProbe from "../qc/fixtures/nominal.probe.json?raw";
import nominalErr from "../qc/fixtures/nominal.stderr.txt?raw";
import untaggedProbe from "../qc/fixtures/untagged.probe.json?raw";
import untaggedErr from "../qc/fixtures/untagged.stderr.txt?raw";

const FIXTURES = {
	loud: [loudProbe, loudErr],
	nominal: [nominalProbe, nominalErr],
	black: [blackProbe, blackErr],
	frozen: [frozenProbe, frozenErr],
	untagged: [untaggedProbe, untaggedErr],
	flash: [flashProbe, flashErr],
	hdr: [hdrProbe, hdrErr],
} as const;
type Fixture = keyof typeof FIXTURES;

const CUT: QcContext = { kind: "cut", previousVersion: null, variants: [] };
const params = detectParams(DEFAULT_QC_PROFILE);

function measure(name: Fixture): QcMeasurements {
	const [probeJson, stderr] = FIXTURES[name];
	const probe = parseProbe(JSON.parse(probeJson));
	return {
		probe,
		analysis: parseAnalysis(stderr, probe, QC_CHECK_IDS, params),
		ffmpegVersion: "ffmpeg version 9.1",
	};
}

function check(
	name: Fixture | QcMeasurements,
	id: QcCheckId,
	profile: QcProfile = DEFAULT_QC_PROFILE,
	ctx = CUT,
) {
	const m = typeof name === "string" ? measure(name) : name;
	const found = judgeQc(m, profile, ctx).checks.find((c) => c.id === id);
	if (!found) throw new Error(`no ${id} check`);
	return found;
}

describe("parsing real ffprobe output", () => {
	it("reads streams, fps, colour tags and channels", () => {
		const hdr = parseProbe(JSON.parse(hdrProbe));
		expect(hdr.video).toMatchObject({
			width: 1920,
			height: 1080,
			fps: 29.97,
			frameRate: "30000/1001",
			fieldOrder: "progressive",
			colour: { primaries: "bt2020", transfer: "smpte2084", matrix: "bt2020nc", range: "pc" },
		});
		expect(hdr.audio).toEqual([{ index: 1, codec: "aac", channels: 6, layout: "5.1", sampleRate: 48000 }]);
		expect(hdr.durationSeconds).toBeCloseTo(3, 1);

		const untagged = parseProbe(JSON.parse(untaggedProbe));
		expect(untagged.video?.colour).toEqual({ primaries: null, transfer: null, matrix: null, range: null });
		expect(untagged.audio[0]).toMatchObject({ channels: 1, layout: "mono", sampleRate: 44100 });

		const flash = parseProbe(JSON.parse(flashProbe));
		expect(flash.audio).toEqual([]);
		expect(flash.container).toContain("mp4");
	});
});

describe("parsing real ffmpeg analysis output", () => {
	it("reads ebur128's integrated loudness, LRA and true peak", () => {
		expect(measure("loud").analysis.loudness).toEqual({
			integratedLufs: -5.8,
			loudnessRangeLu: expect.any(Number),
			truePeakDbtp: -1,
			streamIndex: 1,
		});
		expect(measure("nominal").analysis.loudness).toMatchObject({ integratedLufs: -14.2, truePeakDbtp: -4 });
	});

	it("reads blackdetect runs, single frames included (d=0)", () => {
		expect(measure("black").analysis.black).toEqual([
			{ startSeconds: 2, endSeconds: 3.042, durationSeconds: 1.042 },
			{ startSeconds: 5.5, endSeconds: 5.542, durationSeconds: 0.042 },
		]);
		expect(measure("nominal").analysis.black).toEqual([]);
	});

	it("reads freezedetect holds", () => {
		expect(measure("frozen").analysis.freeze).toEqual([
			{ startSeconds: 2, endSeconds: 5, durationSeconds: 3 },
		]);
		expect(measure("nominal").analysis.freeze).toEqual([]);
	});

	it("finds single-frame luma jumps in signalstats YAVG", () => {
		const { flashes, framesAnalysed } = measure("flash").analysis;
		expect(framesAnalysed).toBe(120);
		expect(flashes?.map((f) => [f.frame, f.timeSeconds])).toEqual([
			[30, 1.25],
			[90, 3.75],
		]);
		expect(flashes?.[0]?.luma).toBeGreaterThan(200);
		expect(measure("nominal").analysis.flashes).toEqual([]);
	});

	it("leaves out what wasn't measured: no audio means no loudness", () => {
		const m = measure("flash");
		expect(m.analysis.loudness).toBeNull();
		expect(check(m, "loudness").status).toBe("skipped");
	});

	it("builds the commands the fixtures came from", () => {
		const probe = parseProbe(JSON.parse(loudProbe));
		const args = buildAnalysisArgs("https://r2.example/k.mov?X-Amz-Signature=s", probe, QC_CHECK_IDS, params);
		expect(args).toContain("-filter_complex");
		const graph = args?.[args.indexOf("-filter_complex") + 1];
		expect(graph).toBe(
			"[0:0]scale=w=480:h=-2:flags=fast_bilinear,format=yuv420p,blackdetect=d=0:pic_th=0.98:pix_th=0.1,freezedetect=n=-60dB:d=2,signalstats,metadata=mode=print:key=lavfi.signalstats.YAVG[qcv];[0:1]ebur128=peak=true:framelog=quiet[qca]",
		);
		expect(args).toContain("-reconnect");
		expect(buildProbeArgs("local.mov")).not.toContain("-reconnect");
		// Loudness only, no video filters.
		const audioOnly = buildAnalysisArgs("a.wav", probe, ["loudness"], params);
		expect(audioOnly?.join(" ")).not.toContain("blackdetect");
		expect(buildAnalysisArgs("x", { ...probe, audio: [] }, ["loudness"], params)).toBeNull();
	});
});

describe("judging the real files with the default (web) profile", () => {
	it("gives each file the expected badge", () => {
		const summary = (name: Fixture) => judgeQc(measure(name), DEFAULT_QC_PROFILE, CUT).summary;
		expect(summary("nominal")).toBe("pass");
		expect(summary("loud")).toBe("fail");
	});

	it("loudness: -14.2 passes, -5.8 fails, quiet fails", () => {
		expect(check("nominal", "loudness").status).toBe("pass");
		expect(check("loud", "loudness")).toMatchObject({ status: "fail", measured: { integratedLufs: -5.8 } });
		expect(check("black", "loudness").status).toBe("fail"); // -41 LUFS
	});

	it("colour: Rec.709 passes, untagged and partly tagged warn, HDR mismatches", () => {
		expect(check("nominal", "colour").status).toBe("pass");
		expect(check("untagged", "colour")).toMatchObject({ status: "warn", measured: { untagged: true } });
		expect(check("black", "colour").summary).toBe("Untagged primaries, transfer.");
		const hdr = check("hdr", "colour");
		expect(hdr.status).toBe("warn");
		expect(hdr.summary).toContain("transfer smpte2084 (expected bt709)");
		const strict = {
			...DEFAULT_QC_PROFILE,
			colour: { ...DEFAULT_QC_PROFILE.colour, mismatch: "fail" as const },
		};
		expect(check("hdr", "colour", strict).status).toBe("fail");
	});

	it("black: both runs warn with seekable timestamps; a 1 s fail limit fails the long one", () => {
		const black = check("black", "black");
		expect(black.status).toBe("warn");
		expect(black.events.map((e) => [e.startSeconds, e.status, e.note])).toEqual([
			[2, "warn", "Black for 1.04 s."],
			[5.5, "warn", "Single black frame."],
		]);
		const strict = { ...DEFAULT_QC_PROFILE, black: { ...DEFAULT_QC_PROFILE.black, failSeconds: 1 } };
		expect(check("black", "black", strict).status).toBe("fail");
	});

	it("freeze: a 3 s hold warns, fails at a 3 s limit, and black holds aren't double-counted", () => {
		expect(check("frozen", "freeze")).toMatchObject({
			status: "warn",
			events: [{ startSeconds: 2, endSeconds: 5, durationSeconds: 3, status: "warn" }],
		});
		const strict = { ...DEFAULT_QC_PROFILE, freeze: { ...DEFAULT_QC_PROFILE.freeze, failSeconds: 3 } };
		expect(check("frozen", "freeze", strict).status).toBe("fail");
		// The black file's 1 s black is also a still picture; only the black check reports it.
		expect(check("black", "freeze").status).toBe("pass");
	});

	it("flash: a labelled heuristic that warns, never fails", () => {
		const flash = check("flash", "flash");
		expect(flash).toMatchObject({ status: "warn", heuristic: true, eventCount: 2 });
		expect(flash.summary).toContain("not a photosensitivity test");
		// The black file's single black frame is a luma jump too, but it's reported once, as black.
		expect(measure("black").analysis.flashes?.map((f) => f.frame)).toEqual([132]);
		expect(check("black", "flash").status).toBe("pass");
		const off = { ...DEFAULT_QC_PROFILE, flash: { enabled: false, lumaJump: 0.2 } };
		expect(check("flash", "flash", off).status).toBe("skipped");
	});

	it("format: reports size, fps and audio; flags unexpected ones", () => {
		expect(check("hdr", "format")).toMatchObject({
			status: "pass",
			summary: "1920x1080, 29.97 fps, 5.1 audio.",
		});
		expect(check("flash", "format").summary).toBe("Unexpected no audio stream.");
		const uhdOnly = {
			...DEFAULT_QC_PROFILE,
			format: { ...DEFAULT_QC_PROFILE.format, resolutions: ["3840x2160"], audioChannels: [2] },
		};
		const strict = check("untagged", "format", uhdOnly);
		expect(strict.status).toBe("warn");
		expect(strict.summary).toBe("Unexpected resolution 1280x720, 1 audio channels.");
	});
});

describe("thresholds", () => {
	const base = measure("nominal");
	const withLoudness = (integratedLufs: number, truePeakDbtp: number): QcMeasurements => ({
		...base,
		analysis: {
			...base.analysis,
			loudness: { integratedLufs, truePeakDbtp, loudnessRangeLu: 4, streamIndex: 1 },
		},
	});
	const broadcast: QcProfile = {
		...DEFAULT_QC_PROFILE,
		loudness: {
			preset: "broadcast",
			integratedLufs: -23,
			toleranceLu: 0.5,
			failToleranceLu: 1,
			truePeakMaxDbtp: -1,
			truePeakOver: "fail",
		},
	};

	it("web: ±1 LU passes, ±2 warns, beyond fails; a hot true peak warns", () => {
		expect(check(withLoudness(-14.9, -2), "loudness").status).toBe("pass");
		expect(check(withLoudness(-15.5, -2), "loudness").status).toBe("warn");
		expect(check(withLoudness(-16.5, -2), "loudness").status).toBe("fail");
		expect(check(withLoudness(-14, -0.5), "loudness").status).toBe("warn");
	});

	it("broadcast: -23 ±0.5, and a true peak over -1 dBTP fails", () => {
		expect(check(withLoudness(-23.4, -3), "loudness", broadcast).status).toBe("pass");
		expect(check(withLoudness(-22.2, -3), "loudness", broadcast).status).toBe("warn");
		expect(check(withLoudness(-14, -3), "loudness", broadcast).status).toBe("fail");
		expect(check(withLoudness(-23, -0.2), "loudness", broadcast)).toMatchObject({
			status: "fail",
			summary: "-23.0 LUFS integrated (target -23.0, +0.0 LU), true peak -0.2 dBTP (over -1.0).",
		});
	});

	it("silence warns instead of failing on -inf", () => {
		const silent: QcMeasurements = {
			...base,
			analysis: {
				...base.analysis,
				loudness: { integratedLufs: null, truePeakDbtp: null, loudnessRangeLu: null, streamIndex: 1 },
			},
		};
		expect(check(silent, "loudness")).toMatchObject({ status: "warn", summary: "The audio is silent." });
	});

	it("black and freeze touching the head or tail are reported, not judged", () => {
		const edges: QcMeasurements = {
			...base,
			analysis: {
				...base.analysis,
				black: [
					{ startSeconds: 0, endSeconds: 0.5, durationSeconds: 0.5 },
					{ startSeconds: 5.6, endSeconds: 6, durationSeconds: 0.4 },
				],
				freeze: [{ startSeconds: 3, endSeconds: 6, durationSeconds: 3 }],
			},
		};
		expect(check(edges, "black")).toMatchObject({
			status: "pass",
			summary: "Black only at the head or tail.",
		});
		expect(check(edges, "black").events.every((e) => e.status === "info")).toBe(true);
		expect(check(edges, "freeze").status).toBe("pass");
	});

	it("duration: reports the delta to the previous version, warns past the limit, checks variants", () => {
		const ctx: QcContext = {
			kind: "cut",
			previousVersion: { videoId: "v1", versionNumber: 2, durationSeconds: 4.5 },
			variants: [{ videoId: "v_warm", variant: "warm", durationSeconds: 6 }],
		};
		const info = check(base, "duration", DEFAULT_QC_PROFILE, ctx);
		expect(info).toMatchObject({
			status: "pass",
			measured: { versionDeltaSeconds: 1.5, variantsMismatched: 0 },
		});
		expect(info.summary).toBe("6.00 s; +1.50 s vs v2; matches 1 other variant.");
		const strict = {
			...DEFAULT_QC_PROFILE,
			duration: { ...DEFAULT_QC_PROFILE.duration, versionDeltaWarnSeconds: 1 },
		};
		expect(check(base, "duration", strict, ctx).status).toBe("warn");
		const off: QcContext = {
			...ctx,
			variants: [{ videoId: "v_steel", variant: "steel", durationSeconds: 5.9 }],
		};
		expect(check(base, "duration", DEFAULT_QC_PROFILE, off)).toMatchObject({
			status: "warn",
			measured: { variantsMismatched: 1 },
		});
		// One frame (1/24 s) apart is within the default tolerance.
		const close: QcContext = {
			...ctx,
			variants: [{ videoId: "v_x", variant: "x", durationSeconds: 6 - 1 / 24 }],
		};
		expect(check(base, "duration", DEFAULT_QC_PROFILE, close).status).toBe("pass");
		expect(check(base, "duration").status).toBe("info");
	});

	it("raw clips: loudness and colour report only, freeze never fails, no-audio is fine", () => {
		const raw: QcContext = { kind: "raw", previousVersion: null, variants: [] };
		const loud = judgeQc(measure("loud"), DEFAULT_QC_PROFILE, raw);
		expect(loud.checks.find((c) => c.id === "loudness")?.status).toBe("info");
		expect(
			judgeQc(measure("untagged"), DEFAULT_QC_PROFILE, raw).checks.find((c) => c.id === "colour")?.status,
		).toBe("info");
		const strictFreeze = { ...DEFAULT_QC_PROFILE, freeze: { ...DEFAULT_QC_PROFILE.freeze, failSeconds: 1 } };
		expect(check("frozen", "freeze", strictFreeze, raw).status).toBe("warn");
		expect(check("flash", "format", DEFAULT_QC_PROFILE, raw).status).toBe("pass");
		// Black frames on raw clips are reported, never judged.
		expect(check("black", "black", DEFAULT_QC_PROFILE, raw).events.every((e) => e.status === "info")).toBe(
			true,
		);
		expect(loud.summary).toBe("pass");
	});

	it("the badge is the worst verdict; info and skipped don't count", () => {
		const j = judgeQc(measure("flash"), DEFAULT_QC_PROFILE, CUT);
		expect(j.summary).toBe("warn");
		expect(j.counts.fail).toBe(0);
		expect(j.counts.pass + j.counts.warn).toBe(
			j.checks.filter((c) => c.status === "pass" || c.status === "warn").length,
		);
	});
});

describe("callback signatures", () => {
	it("verifies its own signature and refuses tampering, other tokens and old timestamps", async () => {
		const token = "a".repeat(64);
		const body = JSON.stringify({ runId: "r1", ok: false, error: "x", elapsedMs: 1 });
		const now = 1_765_000_000;
		const header = await signQcCallback(token, body, now);
		expect(header).toMatch(/^t=1765000000,v1=[0-9a-f]{64}$/);
		expect(await verifyQcCallback(token, header, body, now + 10)).toBe(true);
		expect(await verifyQcCallback(token, header, `${body} `, now)).toBe(false);
		expect(await verifyQcCallback("b".repeat(64), header, body, now)).toBe(false);
		expect(await verifyQcCallback(token, header, body, now + 301)).toBe(false);
		expect(await verifyQcCallback(token, null, body, now)).toBe(false);
		expect(await verifyQcCallback(token, "t=1765000000,v1=zz", body, now)).toBe(false);
	});
});
