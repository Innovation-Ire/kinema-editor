// Regenerates the real-ffmpeg fixtures the QC tests parse
// (apps/worker/qc/fixtures/): makes small test files with ffmpeg's lavfi sources
// (a loud one, a nominal one, black frames, a frozen hold, an untagged one, a
// flash-frame one, an HDR-tagged 5.1 one), then runs the exact ffprobe and
// ffmpeg commands from shared/qc.ts on each and saves their output.
//
//   bun apps/qc-runner/capture-fixtures.ts
//
// Needs ffmpeg/ffprobe on PATH; the fixtures were captured with ffmpeg 9.1,
// the version pinned in apps/qc-runner/Dockerfile.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildAnalysisArgs,
	buildProbeArgs,
	DEFAULT_QC_PROFILE,
	detectParams,
	parseProbe,
	QC_CHECK_IDS,
} from "../../shared/qc.ts";

const OUT = new URL("../worker/qc/fixtures/", import.meta.url).pathname;
const work = mkdtempSync(join(tmpdir(), "kinema-qc-"));

const testsrc = (size: string, rate: string, seconds: number) => [
	"-f",
	"lavfi",
	"-i",
	`testsrc2=size=${size}:rate=${rate}:duration=${seconds}`,
];
const noise = (color: string, amplitude: number, seconds: number, extra = "") => [
	"-f",
	"lavfi",
	"-i",
	`anoisesrc=color=${color}:sample_rate=48000:duration=${seconds}:amplitude=${amplitude}${extra}`,
];
const h264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p"];
const aac = ["-c:a", "aac", "-b:a", "192k"];
const tags709 = [
	"-bsf:v",
	"h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0",
];
/** Range and matrix only: x264 writes those but not primaries/transfer from these flags. */
const partial709 = [
	"-color_primaries",
	"bt709",
	"-color_trc",
	"bt709",
	"-colorspace",
	"bt709",
	"-color_range",
	"tv",
];

const FILES: Record<string, string[]> = {
	// Hot white noise: about -6 LUFS, true peak near -2 dBTP.
	loud: [
		...testsrc("640x360", "24", 6),
		...noise("white", 0.7, 6, ",aformat=channel_layouts=stereo"),
		"-map",
		"0:v",
		"-map",
		"1:a",
		...h264,
		...tags709,
		...aac,
		"-shortest",
	],
	// Pink noise normalised to about -14 LUFS, fully tagged Rec.709.
	nominal: [
		...testsrc("640x360", "24", 6),
		...noise("pink", 0.2, 6, ",aformat=channel_layouts=stereo,loudnorm=I=-14:TP=-2:LRA=7"),
		"-map",
		"0:v",
		"-map",
		"1:a",
		...h264,
		...tags709,
		...aac,
		"-ar",
		"48000",
		"-shortest",
	],
	// 1 s of black at 2 s and a single black frame (frame 132, 5.5 s).
	black: [
		...testsrc("640x360", "24", 7),
		...noise("pink", 0.05, 7, ",aformat=channel_layouts=stereo"),
		"-filter_complex",
		"[0:v]drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,2,3)+eq(n,132)'[v]",
		"-map",
		"[v]",
		"-map",
		"1:a",
		...h264,
		...partial709,
		...aac,
		"-shortest",
	],
	// Frame 48 held until frame 119 (2 s to 5 s).
	frozen: [
		...testsrc("640x360", "24", 7),
		...noise("pink", 0.05, 7, ",aformat=channel_layouts=stereo"),
		"-filter_complex",
		"[0:v]split[a][b];[a][b]freezeframes=first=48:last=119:replace=48[v]",
		"-map",
		"[v]",
		"-map",
		"1:a",
		...h264,
		...partial709,
		...aac,
		"-shortest",
	],
	// No colour tags at all, 25 fps 720p, mono 44.1 kHz.
	untagged: [
		...testsrc("1280x720", "25", 5),
		"-f",
		"lavfi",
		"-i",
		"sine=frequency=440:sample_rate=44100:duration=5,volume=0.1",
		"-map",
		"0:v",
		"-map",
		"1:a",
		...h264,
		...aac,
		"-shortest",
	],
	// Dark grey with single white frames at frames 30 and 90; no audio.
	flash: [
		"-f",
		"lavfi",
		"-i",
		"color=c=0x202020:size=640x360:rate=24:duration=5",
		"-filter_complex",
		"[0:v]drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='eq(n,30)+eq(n,90)'[v]",
		"-map",
		"[v]",
		...h264,
		...partial709,
		"-an",
	],
	// BT.2020 PQ full range, 29.97 fps, 5.1.
	hdr: [
		...testsrc("1920x1080", "30000/1001", 3),
		...noise("pink", 0.2, 3),
		"-filter_complex",
		"[1:a]pan=5.1|FL=c0|FR=c0|FC=c0|LFE=c0|BL=c0|BR=c0[a]",
		"-map",
		"0:v",
		"-map",
		"[a]",
		...h264,
		"-bsf:v",
		"h264_metadata=colour_primaries=9:transfer_characteristics=16:matrix_coefficients=9:video_full_range_flag=1",
		"-c:a",
		"aac",
		"-shortest",
	],
};

function run(cmd: string[], cwd: string): { stdout: string; stderr: string } {
	const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
	if (proc.exitCode !== 0)
		throw new Error(`${cmd.slice(0, 2).join(" ")} failed: ${proc.stderr.toString().slice(-500)}`);
	return { stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

try {
	const params = detectParams(DEFAULT_QC_PROFILE);
	writeFileSync(
		join(OUT, "ffmpeg-version.txt"),
		`${run(["ffmpeg", "-version"], work).stdout.split("\n")[0]}\n`,
	);
	for (const [name, args] of Object.entries(FILES)) {
		const file = `${name}.mp4`;
		run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", ...args, file], work);
		const probeJson = run(["ffprobe", ...buildProbeArgs(file)], work).stdout;
		const analysis = buildAnalysisArgs(file, parseProbe(JSON.parse(probeJson)), QC_CHECK_IDS, params);
		if (!analysis) throw new Error(`${name}: nothing to analyse`);
		const { stderr } = run(["ffmpeg", ...analysis], work);
		writeFileSync(join(OUT, `${name}.probe.json`), probeJson);
		writeFileSync(join(OUT, `${name}.stderr.txt`), stderr);
		process.stdout.write(`${name}: ${stderr.split("\n").length} lines of ffmpeg output\n`);
	}
} finally {
	rmSync(work, { recursive: true, force: true });
}
