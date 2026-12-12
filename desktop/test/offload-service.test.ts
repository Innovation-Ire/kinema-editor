import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { UploadFailure, type UploadRunner } from "../src/main/offload/cli-upload.ts";
import { readManifest } from "../src/main/offload/manifest.ts";
import { type Notice, OffloadService } from "../src/main/offload/service.ts";
import type { OffloadState } from "../src/shared/bridge.ts";
import { addSonyClip, makeSonyCard, tempDir } from "./offload-fixtures.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(
	opts: {
		upload?: UploadRunner;
		lookup?: (s: string, shas: string[]) => Promise<Map<string, string> | null>;
	} = {},
) {
	const base = tempDir();
	dirs.push(base);
	const volumes = join(base, "Volumes");
	const destDrive = join(volumes, "Shuttle");
	mkdirSync(destDrive, { recursive: true });
	const notices: Notice[] = [];
	const ejected: string[] = [];
	const uploads: string[] = [];
	let last: OffloadState | null = null;
	const make = () =>
		new OffloadService({
			dataDir: join(base, "userData", "offload"),
			server: "https://kinema-api.example",
			volumesRoot: volumes,
			upload:
				opts.upload ??
				(async (req) => {
					uploads.push(req.path);
					return { videoId: `vid_${uploads.length}` };
				}),
			lookup: opts.lookup ?? (async () => new Map()),
			notify: (n) => notices.push(n),
			eject: async (mountPath) => {
				ejected.push(mountPath);
			},
			onChange: (s) => {
				last = s;
			},
			log: () => undefined,
			copy: { chunkBytes: 64 * 1024, freeBytes: async () => 1e12 },
		});
	return { base, volumes, destDrive, notices, ejected, uploads, make, last: () => last };
}

describe("card offload service", () => {
	it("asks first, then copies, verifies, reports safe to eject and uploads from the copy", async () => {
		const t = setup();
		const service = t.make();
		await service.load();
		const card = join(t.volumes, "A042");
		makeSonyCard(card, { clips: 3 });
		await service.checkVolumes();

		// Detected: a prompt and a notification, and nothing copied yet.
		const state = service.state();
		expect(state.cards).toHaveLength(1);
		const detected = state.cards[0];
		expect(detected).toMatchObject({
			volumeName: "A042",
			clipCount: 3,
			layout: { id: "sony-xavc" },
			resumable: null,
		});
		expect(detected?.defaultName).toMatch(/^A042_\d{4}-\d{2}-\d{2}$/);
		expect(t.notices[0]?.title).toBe("Card A042 detected");
		expect(t.notices[0]?.body).toMatch(/^3 clips, /);
		expect(state.destinations.map((d) => d.label)).toEqual(["Shuttle"]);
		expect(existsSync(join(t.destDrive, "A042_x"))).toBe(false);

		const job = await service.start({
			cardId: detected?.id ?? "",
			destination: t.destDrive,
			cardName: "A042_x",
			folder: { id: "fld_1", name: "Shoot day 1" },
		});
		expect(job.phase).toBe("copying");
		expect(job.safeToEject).toBe(false);
		await service.settled();

		const done = service.state().jobs[0];
		expect(done).toMatchObject({ phase: "verified", safeToEject: true, mismatches: [], problem: null });
		expect(done?.uploads).toMatchObject({ total: 3, done: 3, skipped: 0, failed: 0, started: true });
		expect(t.uploads.every((p) => p.startsWith(join(t.destDrive, "A042_x")))).toBe(true);
		expect((await readManifest(job.copyRoot))?.state).toBe("verified");
		expect(t.notices.some((n) => n.title === "Card A042 is safe to eject")).toBe(true);
		expect(service.state().prefs).toEqual({
			destination: t.destDrive,
			folder: { id: "fld_1", name: "Shoot day 1" },
		});

		await service.eject(job.id);
		expect(t.ejected).toEqual([card]);
	});

	it("doesn't offer a card again when it has nothing new, and does when it has new clips", async () => {
		const t = setup();
		const service = t.make();
		await service.load();
		const card = join(t.volumes, "A042");
		makeSonyCard(card, { clips: 2 });
		await service.checkVolumes();
		const id = service.state().cards[0]?.id ?? "";
		await service.start({
			cardId: id,
			destination: t.destDrive,
			cardName: "A042",
			folder: { id: "fld_1", name: "F" },
		});
		await service.settled();

		// Unmount and mount again: already offloaded, no prompt.
		const away = join(t.base, "away");
		renameSync(card, away);
		await service.checkVolumes();
		renameSync(away, card);
		await service.checkVolumes();
		expect(service.state().cards).toEqual([]);

		// The card went back in the camera: one more clip, so it is offered again.
		renameSync(card, away);
		await service.checkVolumes();
		addSonyClip(away, 3);
		renameSync(away, card);
		await service.checkVolumes();
		expect(service.state().cards).toHaveLength(1);
	});

	it("refuses unsafe answers: no folder, a destination on the card, ejecting before verification", async () => {
		const t = setup();
		const service = t.make();
		await service.load();
		const card = join(t.volumes, "A042");
		makeSonyCard(card, { clips: 1 });
		await service.checkVolumes();
		const id = service.state().cards[0]?.id ?? "";
		const base = {
			cardId: id,
			destination: t.destDrive,
			cardName: "A042",
			folder: { id: "fld_1", name: "F" },
		};
		await expect(service.start({ ...base, folder: { id: "../x", name: "F" } })).rejects.toThrow(
			/Kinema folder/,
		);
		await expect(service.start({ ...base, destination: card })).rejects.toThrow(/on the card/);
		await expect(service.start({ ...base, destination: "relative/path" })).rejects.toThrow(/destination/);
		await expect(service.start({ ...base, cardName: "  " })).rejects.toThrow(/name/);
		await expect(service.start({ ...base, cardId: "card_nope" })).rejects.toThrow(/no longer waiting/);
		await expect(service.eject("off_nope")).rejects.toThrow(/No such offload/);
	});

	it("pauses when the card is pulled and offers to resume when it comes back", async () => {
		const t = setup();
		const service = t.make();
		await service.load();
		const card = join(t.volumes, "A042");
		makeSonyCard(card, { clips: 4, clipBytes: 2_000_000 });
		await service.checkVolumes();
		const id = service.state().cards[0]?.id ?? "";
		const away = join(t.base, "away");
		const job = await service.start({
			cardId: id,
			destination: t.destDrive,
			cardName: "A042",
			folder: { id: "fld_1", name: "F" },
		});
		// Pull the card as soon as the first file has been copied.
		for (let i = 0; i < 400; i++) {
			const j = service.state().jobs[0];
			if ((j?.copy.filesDone ?? 0) >= 1) break;
			await new Promise((r) => setTimeout(r, 5));
		}
		renameSync(card, away);
		await service.settled();
		await service.checkVolumes();
		const paused = service.state().jobs[0];
		expect(paused?.phase).toBe("paused");
		expect(paused?.problem?.code).toBe("card_removed");
		expect(paused?.safeToEject).toBe(false);
		expect(paused?.uploads.started).toBe(false);
		expect(t.uploads).toEqual([]);

		renameSync(away, card);
		await service.checkVolumes();
		const offered = service.state().cards[0];
		expect(offered?.resumable).toEqual({ jobId: job.id, destination: t.destDrive, cardName: "A042" });
		await service.start({
			cardId: offered?.id ?? "",
			destination: t.destDrive,
			cardName: "A042",
			folder: { id: "fld_1", name: "F" },
		});
		await service.settled();
		expect(service.state().jobs).toHaveLength(1);
		expect(service.state().jobs[0]).toMatchObject({ phase: "verified", safeToEject: true });
	});

	it("doesn't look at mounted drives when it isn't watching", async () => {
		const t = setup();
		makeSonyCard(join(t.volumes, "A042"), { clips: 1 });
		const service = t.make();
		await service.load();
		service.activate({ watch: false });
		await new Promise((r) => setTimeout(r, 50));
		expect(service.state()).toMatchObject({ cards: [], destinations: [] });
		expect(t.notices).toEqual([]);
		service.stop();
	});

	it("keeps jobs and the upload queue across a restart", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const t = setup({
			upload: (_req, _progress, signal) =>
				new Promise((resolve, reject) => {
					signal.addEventListener("abort", () => reject(new UploadFailure("paused", "retry")));
					void gate.then(() => resolve({ videoId: "v" }));
				}),
		});
		const first = t.make();
		await first.load();
		makeSonyCard(join(t.volumes, "A042"), { clips: 2 });
		await first.checkVolumes();
		const id = first.state().cards[0]?.id ?? "";
		await first.start({
			cardId: id,
			destination: t.destDrive,
			cardName: "A042",
			folder: { id: "fld_1", name: "F" },
		});
		for (let i = 0; i < 400 && first.state().jobs[0]?.phase !== "verified"; i++) {
			await new Promise((r) => setTimeout(r, 5));
		}
		first.stop(); // quit with uploads pending
		await first.settled();
		release();

		const second = t.make();
		await second.load();
		const job = second.state().jobs[0];
		expect(job).toMatchObject({ phase: "verified", cardName: "A042" });
		expect(job?.uploads.total).toBe(2);
		expect(job?.uploads.items.every((i) => i.status === "queued" || i.status === "done")).toBe(true);
		second.activate({ watch: false });
		await second.settled();
		expect(second.state().jobs[0]?.uploads.done).toBe(2);
	});
});
