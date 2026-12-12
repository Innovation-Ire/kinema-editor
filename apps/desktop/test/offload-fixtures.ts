// Fake camera cards for the card offload tests: a Sony XAVC layout with tiny
// random clips, M01.XML sidecars, the camera's index files and the metadata
// macOS writes onto every volume.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function tempDir(prefix = "kinema-offload-"): string {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

const sidecar = (clip: string) => `<?xml version="1.0" encoding="UTF-8"?>
<NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.20" lastUpdate="2026-12-10T10:00:00+00:00">
	<Duration value="48"/>
	<LtcChangeTable tcFps="24" halfStep="false">
		<LtcChange frameCount="0" value="00001001" status="increment"/>
	</LtcChangeTable>
	<CreationDate value="2026-12-10T10:00:00+00:00"/>
	<VideoFormat><VideoFrame videoCodec="AVC_3840_2160_HP@L51" captureFps="23.98p" formatFps="23.98p"/></VideoFormat>
	<Device manufacturer="Sony" modelName="ILME-FX3" serialNo="0000001"/>
	<TargetMaterial umidRef="060A2B340101010501010D4313000000${clip}"/>
</NonRealTimeMeta>
`;

function put(root: string, rel: string, data: Buffer | string, mtimeMs = Date.parse("2026-12-10T10:00:00Z")) {
	const path = join(root, rel);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data);
	utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

/** A Sony card at `root` with `clips` clips of `clipBytes` random bytes each. */
export function makeSonyCard(
	root: string,
	{ clips = 3, clipBytes = 300_000, cfexpress = false } = {},
): string[] {
	// SD cards keep M4ROOT under PRIVATE; CFexpress Type A cards keep it at the root.
	const m4 = cfexpress ? "M4ROOT" : "PRIVATE/M4ROOT";
	const names: string[] = [];
	for (let i = 1; i <= clips; i++) {
		const stem = `C${String(i).padStart(4, "0")}`;
		names.push(`${m4}/CLIP/${stem}.MP4`);
		put(root, `${m4}/CLIP/${stem}.MP4`, randomBytes(clipBytes + i));
		put(root, `${m4}/CLIP/${stem}M01.XML`, sidecar(stem));
		put(root, `${m4}/THMBNL/${stem}T01.JPG`, randomBytes(2_000));
	}
	put(root, `${m4}/MEDIAPRO.XML`, "<MediaProfile/>");
	put(root, `${m4}/STATUS.BIN`, randomBytes(64));
	if (cfexpress) put(root, "PRIVATE/DATABASE/DBINFO.BIN", randomBytes(64));
	// What macOS adds; never copied.
	put(root, ".Spotlight-V100/Store-V2/x", "spotlight");
	put(root, ".fseventsd/fseventsd-uuid", "x");
	put(root, "._PRIVATE", "appledouble");
	put(root, `${m4}/CLIP/._C0001.MP4`, "appledouble");
	return names;
}

/** Adds one more clip (as if the card went back in the camera). */
export function addSonyClip(root: string, index: number, clipBytes = 200_000): string {
	const stem = `C${String(index).padStart(4, "0")}`;
	put(root, `PRIVATE/M4ROOT/CLIP/${stem}.MP4`, randomBytes(clipBytes));
	put(root, `PRIVATE/M4ROOT/CLIP/${stem}M01.XML`, sidecar(stem));
	return `PRIVATE/M4ROOT/CLIP/${stem}.MP4`;
}
