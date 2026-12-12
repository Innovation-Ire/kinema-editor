#!/usr/bin/env bun
// Card offload against a real mounted volume, without the app and without
// anything on screen: builds a small exFAT disk image with a Sony XAVC card
// layout (tiny random clips + M01.XML sidecars), attaches it with
// `hdiutil attach -nobrowse -noautoopen -mountroot <scratch>` (invisible to
// Finder, not under /Volumes, so neither a running Kinema nor this script
// looks at any other drive), and runs the real OffloadService on it:
//
//   1. detect → prompt state → start → copy → verify → "safe to eject" → the
//      upload queue (a fake uploader: no network) → `diskutil eject`;
//   2. card pulled mid-copy (`hdiutil detach -force`) → paused, card_removed →
//      attached again → offered as resumable → resume → verified.
//
// Every image is detached and every temporary file removed at the end.
//
//   bun apps/desktop/scripts/offload-disk-image.ts [--keep]
//
// Writes only under $TMPDIR/kinema-card-offload/ (or $KINEMA_OFFLOAD_SCRATCH).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManifest } from "../src/main/offload/manifest.ts";
import { OffloadService } from "../src/main/offload/service.ts";
import { makeSonyCard } from "../test/offload-fixtures.ts";

const scratch = process.env.KINEMA_OFFLOAD_SCRATCH ?? join(tmpdir(), "kinema-card-offload");
const keep = process.argv.includes("--keep");
const mountRoot = join(scratch, "mnt");
const attached: string[] = [];

function sh(cmd: string, args: string[]): string {
	return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function check(ok: unknown, what: string): void {
	if (!ok) throw new Error(`FAILED: ${what}`);
	process.stdout.write(`ok   ${what}\n`);
}

function makeImage(name: string, clips: number, clipBytes: number): string {
	const src = join(scratch, `src-${name}`);
	rmSync(src, { recursive: true, force: true });
	makeSonyCard(src, { clips, clipBytes });
	const image = join(scratch, `${name}.dmg`);
	rmSync(image, { force: true });
	sh("hdiutil", [
		"create",
		"-quiet",
		"-srcfolder",
		src,
		"-volname",
		name,
		"-fs",
		"ExFAT",
		"-format",
		"UDRW",
		image,
	]);
	rmSync(src, { recursive: true, force: true });
	return image;
}

function attach(image: string): string {
	const out = sh("hdiutil", [
		"attach",
		"-nobrowse",
		"-noautoopen",
		"-noverify",
		"-mountroot",
		mountRoot,
		image,
	]);
	const line = out
		.trim()
		.split("\n")
		.find((l) => l.includes(mountRoot));
	const mount = line?.slice(line.indexOf(mountRoot)).trim();
	if (!mount) throw new Error(`hdiutil attach gave no mount point:\n${out}`);
	attached.push(mount);
	return mount;
}

function detach(mount: string, force = false): void {
	sh("hdiutil", ["detach", "-quiet", ...(force ? ["-force"] : []), mount]);
	attached.splice(attached.indexOf(mount), 1);
}

async function until(what: string, test: () => boolean, ms = 20_000): Promise<void> {
	const end = Date.now() + ms;
	while (!test()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 10));
	}
}

function service(dataDir: string, dest: string, uploads: string[]) {
	return new OffloadService({
		dataDir,
		server: "https://kinema-api.invalid",
		volumesRoot: mountRoot,
		upload: async (req) => {
			uploads.push(req.path);
			if (!req.path.startsWith(dest)) throw new Error(`uploaded from ${req.path}, not the copy`);
			return { videoId: `vid_${uploads.length}` };
		},
		lookup: async () => null,
		notify: (n) => process.stdout.write(`note ${n.title}: ${n.body}\n`),
		eject: async (mount) => {
			sh("diskutil", ["eject", mount]);
			attached.splice(attached.indexOf(mount), 1);
		},
		onChange: () => undefined,
		log: (level, message) => process.stdout.write(`log  ${level} ${message}\n`),
		copy: { chunkBytes: 1024 * 1024 },
	});
}

async function happyPath(): Promise<void> {
	process.stdout.write("\n# detect, copy, verify, safe to eject, upload, eject\n");
	const dest = join(scratch, "dest");
	const uploads: string[] = [];
	const s = service(join(scratch, "data-1"), dest, uploads);
	await s.load();
	const mount = attach(makeImage("A042", 3, 2_000_000));
	await s.checkVolumes();
	const card = s.state().cards[0];
	check(card?.volumeName === "A042" && card.clipCount === 3, "the card is detected with 3 clips");
	check(!existsSync(dest), "nothing is copied before the user confirms");
	mkdirSync(dest, { recursive: true });
	const job = await s.start({
		cardId: card?.id ?? "",
		destination: dest,
		cardName: card?.defaultName ?? "A042",
		folder: { id: "fld_test", name: "Test" },
	});
	await s.settled();
	const done = s.state().jobs[0];
	check(done?.phase === "verified" && done.safeToEject, "verified and safe to eject");
	const manifest = await readManifest(job.copyRoot);
	check(
		manifest?.state === "verified" &&
			manifest.files.every((f) => f.status === "verified" && f.sha256 === f.verifiedSha256),
		`manifest lists ${manifest?.files.length} verified files`,
	);
	check(
		!readdirSync(job.copyRoot, { recursive: true }).some((p) => String(p).includes(".fseventsd")),
		"macOS volume metadata is not copied",
	);
	check(uploads.length === 3 && done?.uploads.done === 3, "3 clips uploaded from the copy");
	await s.eject(job.id);
	check(!existsSync(mount), "diskutil ejected the card");
	s.stop();
}

async function pulledMidCopy(): Promise<void> {
	process.stdout.write("\n# card pulled mid-copy, then resumed\n");
	const dest = join(scratch, "dest-2");
	mkdirSync(dest, { recursive: true });
	const uploads: string[] = [];
	const s = service(join(scratch, "data-2"), dest, uploads);
	await s.load();
	const image = makeImage("B007", 6, 12_000_000);
	const mount = attach(image);
	await s.checkVolumes();
	const card = s.state().cards[0];
	const job = await s.start({
		cardId: card?.id ?? "",
		destination: dest,
		cardName: "B007",
		folder: { id: "fld_test", name: "Test" },
	});
	await until("the first copied file", () => (s.state().jobs[0]?.copy.filesDone ?? 0) >= 1);
	detach(mount, true);
	await s.settled();
	await s.checkVolumes();
	const paused = s.state().jobs[0];
	check(
		paused?.phase === "paused" && paused.problem?.code === "card_removed",
		`paused: ${paused?.problem?.message}`,
	);
	check(!paused?.safeToEject && uploads.length === 0, "not safe to eject, nothing uploaded");

	attach(image);
	await s.checkVolumes();
	const offered = s.state().cards[0];
	check(offered?.resumable?.jobId === job.id, "the card is offered again as resumable");
	await s.start({
		cardId: offered?.id ?? "",
		destination: dest,
		cardName: "B007",
		folder: { id: "fld_test", name: "Test" },
	});
	await s.settled();
	const resumed = s.state().jobs[0];
	check(resumed?.phase === "verified" && resumed.safeToEject, "resumed and verified");
	check(uploads.length === 6, "6 clips uploaded after verification");
	s.stop();
}

try {
	rmSync(scratch, { recursive: true, force: true });
	mkdirSync(mountRoot, { recursive: true });
	await happyPath();
	await pulledMidCopy();
	process.stdout.write("\nall checks passed\n");
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
} finally {
	for (const mount of [...attached]) {
		try {
			detach(mount, true);
		} catch (error) {
			process.stderr.write(`couldn't detach ${mount}: ${error}\n`);
		}
	}
	if (!keep) rmSync(scratch, { recursive: true, force: true });
}
