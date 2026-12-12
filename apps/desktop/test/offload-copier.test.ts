import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OffloadError, type OffloadPlan, PARTIAL_SUFFIX, runOffload } from "../src/main/offload/copier.ts";
import { scanCard } from "../src/main/offload/layouts.ts";
import { readManifest } from "../src/main/offload/manifest.ts";
import { makeSonyCard, tempDir } from "./offload-fixtures.ts";

const dirs: string[] = [];
const temp = () => {
	const d = tempDir();
	dirs.push(d);
	return d;
};
afterEach(() => {
	for (const d of dirs.splice(0)) {
		chmodSync(d, 0o700);
		rmSync(d, { recursive: true, force: true });
	}
});

const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function setup(clips = 3) {
	const base = temp();
	const card = join(base, "A042");
	makeSonyCard(card, { clips });
	const scan = await scanCard(card);
	if (!scan) throw new Error("no card");
	const plan: OffloadPlan = {
		sourceRoot: card,
		copyRoot: join(base, "dest", "A042_2026-12-10"),
		card: {
			id: "card_1",
			name: "A042_2026-12-10",
			volumeName: "A042",
			layout: scan.layout,
			sourceRoot: card,
		},
		files: scan.files,
		clips: new Set(scan.clips.map((c) => c.relPath)),
	};
	return { base, card, scan, plan };
}

const small = { chunkBytes: 64 * 1024, progressEveryMs: 0, freeBytes: async () => 1e12 };

describe("copy and verify", () => {
	it("copies every file with its folders and time, verifies each and writes the manifest", async () => {
		const { card, plan, scan } = await setup();
		const phases = new Set<string>();
		const manifest = await runOffload(plan, { ...small, onProgress: (e) => phases.add(e.phase) });
		expect(manifest.state).toBe("verified");
		expect([...phases]).toEqual(["copying", "verifying"]);
		for (const file of scan.files) {
			const copy = join(plan.copyRoot, file.relPath);
			const entry = manifest.files.find((f) => f.path === file.relPath);
			expect(entry?.status).toBe("verified");
			expect(entry?.sha256).toBe(sha(join(card, file.relPath)));
			expect(entry?.verifiedSha256).toBe(entry?.sha256);
			expect(statSync(copy).size).toBe(file.sizeBytes);
			expect(Math.trunc(statSync(copy).mtimeMs)).toBe(file.mtimeMs);
		}
		expect(manifest.files.filter((f) => f.clip).map((f) => f.path)).toEqual(scan.clips.map((c) => c.relPath));
		const onDisk = await readManifest(plan.copyRoot);
		expect(onDisk?.state).toBe("verified");
		expect(onDisk?.totals).toMatchObject({
			files: scan.files.length,
			verified: scan.files.length,
			mismatched: 0,
		});
		expect(existsSync(join(plan.copyRoot, ".Spotlight-V100"))).toBe(false);
	});

	it("reports a corrupted copy as a mismatch and never as verified", async () => {
		const { plan } = await setup();
		const victim = "PRIVATE/M4ROOT/CLIP/C0002.MP4";
		let corrupted = false;
		const manifest = await runOffload(plan, {
			...small,
			onManifest: (m) => {
				// Between the copy and the read-back: flip one byte of a copied clip.
				if (m.state === "verifying" && !corrupted) {
					corrupted = true;
					const path = join(plan.copyRoot, victim);
					const bytes = readFileSync(path);
					bytes[1000] = (bytes[1000] ?? 0) ^ 0xff;
					writeFileSync(path, bytes);
				}
			},
		});
		expect(manifest.state).toBe("failed");
		const bad = manifest.files.find((f) => f.path === victim);
		expect(bad?.status).toBe("mismatch");
		expect(bad?.verifiedSha256).not.toBe(bad?.sha256);
		expect(manifest.files.filter((f) => f.status === "verified")).toHaveLength(manifest.files.length - 1);
		expect((await readManifest(plan.copyRoot))?.totals.mismatched).toBe(1);

		// Resuming copies the mismatched file again from the card.
		const again = await runOffload(plan, small);
		expect(again.state).toBe("verified");
	});

	it("stops cleanly when the card is pulled mid-copy, then resumes without recopying finished files", async () => {
		const { base, card, plan } = await setup(4);
		const pulled = join(base, "pulled");
		let pulledAt = 0;
		const error = await runOffload(plan, {
			...small,
			onProgress: (e) => {
				if (!pulledAt && e.phase === "copying" && e.filesDone >= 2) {
					pulledAt = e.filesDone;
					renameSync(card, pulled); // the volume disappears
				}
			},
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(OffloadError);
		expect((error as OffloadError).code).toBe("card_removed");
		const saved = await readManifest(plan.copyRoot);
		const copied = saved?.files.filter((f) => f.status === "copied") ?? [];
		expect(copied.length).toBeGreaterThanOrEqual(2);
		expect(saved?.files.some((f) => f.status === "pending")).toBe(true);
		const partials = readdirSync(plan.copyRoot, { recursive: true }).filter((p) =>
			String(p).endsWith(PARTIAL_SUFFIX),
		);
		expect(partials).toEqual([]);

		// The card comes back: only what wasn't finished is copied.
		renameSync(pulled, card);
		const copiedBefore = new Map(copied.map((f) => [f.path, f.copiedAt]));
		const resumed = await runOffload(plan, small);
		expect(resumed.state).toBe("verified");
		for (const [path, copiedAt] of copiedBefore) {
			expect(resumed.files.find((f) => f.path === path)?.copiedAt).toBe(copiedAt);
		}
	});

	it("refuses to start when the destination doesn't have room", async () => {
		const { plan } = await setup();
		const error = (await runOffload(plan, { ...small, freeBytes: async () => 1000 }).catch(
			(e) => e,
		)) as OffloadError;
		expect(error.code).toBe("destination_full");
		expect(error.message).toMatch(/needs/);
		expect(existsSync(join(plan.copyRoot, "PRIVATE"))).toBe(false);
	});

	it("reports a destination it can't write to", async () => {
		const { base, plan } = await setup(1);
		const locked = join(base, "locked");
		const lockedPlan = { ...plan, copyRoot: join(locked, "A042") };
		await runOffload({ ...lockedPlan, files: [] }, small); // creates the folders
		chmodSync(lockedPlan.copyRoot, 0o500);
		const error = (await runOffload(lockedPlan, small).catch((e) => e)) as OffloadError;
		chmodSync(lockedPlan.copyRoot, 0o700);
		expect(error.code).toBe("permission_denied");
	});

	it("stops when cancelled and keeps what is done", async () => {
		const { plan } = await setup();
		const controller = new AbortController();
		const error = (await runOffload(plan, {
			...small,
			signal: controller.signal,
			onProgress: (e) => {
				if (e.filesDone >= 1) controller.abort();
			},
		}).catch((e) => e)) as OffloadError;
		expect(error.code).toBe("cancelled");
		const saved = await readManifest(plan.copyRoot);
		expect(saved?.files.filter((f) => f.status === "copied").length).toBeGreaterThanOrEqual(1);
		expect((await runOffload(plan, small)).state).toBe("verified");
	});

	it("won't mix two cards in one copy folder", async () => {
		const { plan } = await setup(1);
		await runOffload(plan, small);
		const other = { ...plan, card: { ...plan.card, volumeName: "B007" } };
		const error = (await runOffload(other, small).catch((e) => e)) as OffloadError;
		expect(error.message).toMatch(/already holds an offload of card A042/);
	});
});
