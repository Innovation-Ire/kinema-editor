// <copy root>/kinema-offload.json: what an offload copied, each file's size,
// time and SHA-256, and whether its copy was read back and matched. It is the
// record a resumed offload continues from, and it is written for people too:
// it stays with the copy after Kinema forgets the job.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomically } from "../atomic-file.ts";

export const MANIFEST_NAME = "kinema-offload.json";

export type ManifestFileStatus = "pending" | "copied" | "verified" | "mismatch";

export type ManifestFile = {
	/** Relative to the card root (and to the copy root), forward slashes. */
	path: string;
	sizeBytes: number;
	mtimeMs: number;
	/** A clip that uploads to Kinema (the rest are copied only). */
	clip: boolean;
	status: ManifestFileStatus;
	/** SHA-256 of the bytes read from the card while copying. */
	sha256: string | null;
	copiedAt: number | null;
	/** SHA-256 of the copy, read back from the destination. */
	verifiedSha256: string | null;
	verifiedAt: number | null;
};

export type ManifestState = "copying" | "verifying" | "verified" | "failed";

export type OffloadManifest = {
	version: 1;
	kind: "kinema-offload";
	card: {
		id: string;
		name: string;
		volumeName: string;
		layout: { id: string; name: string };
		/** Where the card was mounted when the copy was made. */
		sourceRoot: string;
	};
	hashAlgorithm: "sha256";
	state: ManifestState;
	createdAt: number;
	updatedAt: number;
	totals: { files: number; bytes: number; verified: number; mismatched: number };
	files: ManifestFile[];
};

export const manifestPath = (copyRoot: string) => join(copyRoot, MANIFEST_NAME);

export function withTotals(manifest: OffloadManifest): OffloadManifest {
	manifest.totals = {
		files: manifest.files.length,
		bytes: manifest.files.reduce((sum, f) => sum + f.sizeBytes, 0),
		verified: manifest.files.filter((f) => f.status === "verified").length,
		mismatched: manifest.files.filter((f) => f.status === "mismatch").length,
	};
	return manifest;
}

export async function writeManifest(copyRoot: string, manifest: OffloadManifest, now = Date.now()) {
	manifest.updatedAt = now;
	await writeFileAtomically(manifestPath(copyRoot), `${JSON.stringify(withTotals(manifest), null, "\t")}\n`);
}

/** The manifest at a copy root; null when there is none. A file that isn't one throws. */
export async function readManifest(copyRoot: string): Promise<OffloadManifest | null> {
	let text: string;
	try {
		text = await readFile(manifestPath(copyRoot), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	const parsed = JSON.parse(text) as Partial<OffloadManifest>;
	if (parsed.kind !== "kinema-offload" || parsed.version !== 1 || !Array.isArray(parsed.files)) {
		throw new Error(`${manifestPath(copyRoot)} is not a Kinema offload manifest`);
	}
	return parsed as OffloadManifest;
}
