// The two Cloudflare services the media index uses, behind a small interface
// so tests can swap them for in-memory fakes (they must never call real
// Workers AI). Production builds them from env.AI and env.MEDIA_INDEX.
//
// Embeddings: @cf/google/embeddinggemma-2 (768-d, one space for text and
// images). Images go in as base64 data URIs inside `messages`, one
// conversation per image; text goes in `input`. Queries carry the prefix
// `task: search result | query: `, documents `title: none | text: `
// (https://developers.cloudflare.com/workers-ai/models/embeddinggemma-2/).
// Verified 2026-12-10: JPEG and WebP data URIs both work; ~265 tokens per
// image; vectors come back unit-length.

export const EMBEDDING_MODEL = "@cf/google/embeddinggemma-2";
export const EMBEDDING_DIMENSIONS = 768;

/** What a vector stands for: a sampled frame, a shot's contact sheet, or a transcript chunk. */
export type VectorKind = "frame" | "shot" | "speech";

export type VectorMetadata = {
	kind: VectorKind;
	folderId: string;
	videoId: string;
	/** Where the content came from: mux_thumbnail, mux_shot_preview or mux_captions. */
	source: string;
	/** Seconds into the video. Not indexed (no filtering on it). */
	t: number;
};

export type IndexVector = { id: string; values: number[]; metadata: VectorMetadata };

export type VectorQuery = {
	namespace: string;
	topK: number;
	filter?: Record<string, string | { $in: string[] } | { $eq: string }>;
};

export type VectorMatch = { id: string; score: number };

export type Image = { bytes: ArrayBuffer; mime: string };

export type MediaIndexDeps = {
	/** Embeds search queries (prefixed as queries). */
	embedQueries(texts: readonly string[]): Promise<number[][]>;
	/** Embeds documents, e.g. transcript chunks (prefixed as documents). */
	embedDocuments(texts: readonly string[]): Promise<number[][]>;
	embedImages(images: readonly Image[]): Promise<number[][]>;
	upsert(namespace: string, vectors: readonly IndexVector[]): Promise<void>;
	query(vector: readonly number[], query: VectorQuery): Promise<VectorMatch[]>;
	deleteByIds(ids: readonly string[]): Promise<void>;
};

/** Texts per embedding call; images per call (each ~50 KB of base64). */
const TEXT_BATCH = 50;
const IMAGE_BATCH = 8;
/** Vectorize takes up to 1000 vectors per upsert from a binding; ids per delete kept modest. */
const UPSERT_BATCH = 500;
const DELETE_BATCH = 500;

function base64(bytes: ArrayBuffer): string {
	const view = new Uint8Array(bytes);
	let binary = "";
	const step = 0x8000;
	for (let i = 0; i < view.length; i += step) {
		binary += String.fromCharCode(...view.subarray(i, i + step));
	}
	return btoa(binary);
}

function embeddings(output: Record<string, unknown>, expected: number): number[][] {
	const data = output.data;
	if (!Array.isArray(data) || data.length !== expected) {
		throw new Error(
			`Embedding call returned ${Array.isArray(data) ? data.length : "no"} vectors, expected ${expected}.`,
		);
	}
	return [...data]
		.sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0))
		.map((item) => {
			const vector = item?.embedding;
			if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
				throw new Error("Embedding call returned a malformed vector.");
			}
			return vector as number[];
		});
}

async function inBatches<T>(items: readonly T[], size: number, run: (part: T[]) => Promise<number[][]>) {
	const out: number[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(...(await run(items.slice(i, i + size))));
	return out;
}

/** The interface over env.AI and env.MEDIA_INDEX. */
export function depsFromEnv(env: Env): MediaIndexDeps {
	const run = (input: Record<string, unknown>) => env.AI.run(EMBEDDING_MODEL, input);
	const embedText = (texts: readonly string[]) =>
		inBatches(texts, TEXT_BATCH, async (part) => embeddings(await run({ input: part }), part.length));
	return {
		embedQueries: (texts) => embedText(texts.map((t) => `task: search result | query: ${t}`)),
		embedDocuments: (texts) => embedText(texts.map((t) => `title: none | text: ${t}`)),
		embedImages: (images) =>
			inBatches(images, IMAGE_BATCH, async (part) => {
				const messages = part.map((image) => [
					{
						role: "user",
						content: [
							{ type: "image_url", image_url: { url: `data:${image.mime};base64,${base64(image.bytes)}` } },
						],
					},
				]);
				return embeddings(await run({ messages }), part.length);
			}),
		upsert: async (namespace, vectors) => {
			for (let i = 0; i < vectors.length; i += UPSERT_BATCH) {
				await env.MEDIA_INDEX.upsert(
					vectors.slice(i, i + UPSERT_BATCH).map((v) => ({
						id: v.id,
						values: v.values,
						namespace,
						metadata: v.metadata,
					})),
				);
			}
		},
		query: async (vector, query) => {
			const result = await env.MEDIA_INDEX.query([...vector], {
				topK: query.topK,
				namespace: query.namespace,
				filter: query.filter,
				returnValues: false,
				returnMetadata: "none",
			});
			return result.matches.map((m) => ({ id: m.id, score: m.score }));
		},
		deleteByIds: async (ids) => {
			for (let i = 0; i < ids.length; i += DELETE_BATCH) {
				await env.MEDIA_INDEX.deleteByIds(ids.slice(i, i + DELETE_BATCH));
			}
		},
	};
}
