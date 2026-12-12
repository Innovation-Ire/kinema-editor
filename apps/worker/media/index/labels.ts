// Automatic tags: each frame (and shot contact sheet) is scored against a
// fixed list of labels embedded as queries, and keeps the labels that stand
// out for that image. Pure apart from the label embedding cache.
//
// Calibration (2026-12-10, embeddinggemma-2): text-image cosines sit in a
// narrow band (0.50-0.70) and every label scores high-ish on every image, so
// absolute thresholds don't work. What does: z-scores across the label list.
// A dusk frame of a man on a bench in front of a carousel ranked
// "a carousel" (z 2.0), "an amusement park" (1.9), "a wide establishing shot";
// an ffmpeg test pattern ranked "a computer screen" (2.9), "text or graphics".
// So a label is kept when its z-score is at least 1.5, at most 4 per image.
import type { MediaIndexDeps } from "./deps.ts";

export const LABELS = [
	"a carousel",
	"an amusement park",
	"a crowd of people",
	"one person",
	"two people talking",
	"a person speaking to the camera",
	"a close-up shot of a face",
	"hands",
	"a wide establishing shot",
	"an aerial view",
	"a city street",
	"a building",
	"an office",
	"a home interior",
	"a stage with lights",
	"a car",
	"a beach",
	"the sea",
	"mountains",
	"trees and nature",
	"snow",
	"rain",
	"fire",
	"food",
	"an animal",
	"a computer screen",
	"a phone screen",
	"text or graphics",
	"a logo",
	"a product on a table",
	"a photo taken at night",
	"a photo taken in daylight",
	"a sunset",
] as const;

export const MIN_LABEL_Z = 1.5;
export const MAX_LABELS_PER_IMAGE = 4;

let cache: { key: string; vectors: Promise<number[][]> } | null = null;

/** Label embeddings, once per isolate (and per label list). */
export function labelVectors(deps: MediaIndexDeps): Promise<number[][]> {
	const key = LABELS.join("|");
	if (cache?.key !== key) {
		const vectors = deps.embedQueries(LABELS);
		cache = { key, vectors };
		vectors.catch(() => {
			if (cache?.vectors === vectors) cache = null;
		});
	}
	return cache.vectors;
}

/** Forget the cached label vectors (tests swap embedding fakes). */
export function resetLabelCache(): void {
	cache = null;
}

export function cosine(a: readonly number[], b: readonly number[]): number {
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		const x = a[i] ?? 0;
		const y = b[i] ?? 0;
		dot += x * y;
		na += x * x;
		nb += y * y;
	}
	return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

export type LabelScore = { label: string; z: number };

/** The labels that stand out for one image vector, best first. */
export function tagImage(image: readonly number[], labels: readonly number[][]): LabelScore[] {
	const scores = labels.map((label) => cosine(image, label));
	if (scores.length < 2) return [];
	const mean = scores.reduce((s, v) => s + v, 0) / scores.length;
	const std = Math.sqrt(scores.reduce((s, v) => s + (v - mean) ** 2, 0) / scores.length);
	if (!(std > 1e-6)) return [];
	return scores
		.map((score, i) => ({ label: LABELS[i] ?? "", z: (score - mean) / std }))
		.filter((s) => s.label && s.z >= MIN_LABEL_Z)
		.sort((a, b) => b.z - a.z)
		.slice(0, MAX_LABELS_PER_IMAGE)
		.map((s) => ({ label: s.label, z: Math.round(s.z * 100) / 100 }));
}

/** Union of several images' labels, each at its best z, best first. */
export function mergeLabels(lists: readonly (readonly LabelScore[])[]): LabelScore[] {
	const best = new Map<string, number>();
	for (const list of lists) {
		for (const { label, z } of list)
			best.set(label, Math.max(best.get(label) ?? Number.NEGATIVE_INFINITY, z));
	}
	return [...best.entries()].map(([label, z]) => ({ label, z })).sort((a, b) => b.z - a.z);
}
