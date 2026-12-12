// Generated captions for the Mux emulator (emulator.ts): one whisper at a
// time, queued on a chain, writing each text track's .vtt and .txt into
// cache/transcripts (stream.ts serves them). The emulator owns the state;
// these functions get it through TranscriptsContext.
import type { ChildProcess } from "node:child_process";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ToolPaths } from "../types.ts";
import { type Log, randomId } from "./common.ts";
import type { AssetRecord, AssetStore } from "./store.ts";
import { cuesToText, cuesToVtt, pickWhisperModel, transcribe } from "./whisper.ts";

export type TranscriptsContext = {
	tools: ToolPaths;
	cache: { transcripts: string; tmp: string };
	store: AssetStore;
	/** The queue, and the run in progress (deleting its asset or close() kills it). */
	whisper: { chain: Promise<void>; run: { assetId: string; children: Set<ChildProcess> } | null };
	closed(): boolean;
	log: Log;
	update(id: string, patch: (record: AssetRecord) => AssetRecord): AssetRecord | null;
};

export function enqueueTranscript(ctx: TranscriptsContext, assetId: string, trackId: string): void {
	ctx.whisper.chain = ctx.whisper.chain
		.then(() => runTranscript(ctx, assetId, trackId))
		.catch((error: unknown) => ctx.log("error", "mux emulator transcript failed", { assetId, error }));
}

async function runTranscript(ctx: TranscriptsContext, assetId: string, trackId: string): Promise<void> {
	const asset = ctx.store.get(assetId);
	const track = asset?.tracks.find((t) => t.id === trackId);
	if (ctx.closed() || !asset || track?.status !== "preparing") return;
	const setStatus = (status: string, languageCode?: string | null) =>
		ctx.update(assetId, (a) => ({
			...a,
			tracks: a.tracks.map((t) =>
				t.id === trackId ? { ...t, status, languageCode: languageCode ?? t.languageCode } : t,
			),
		}));
	const { whisper, ffmpeg } = ctx.tools;
	if (!whisper || !ffmpeg || !asset.inputPath) {
		setStatus("errored");
		return;
	}
	const outDir = join(ctx.cache.tmp, `whisper-${trackId}`);
	const children = new Set<ChildProcess>();
	ctx.whisper.run = { assetId, children };
	const started = Date.now();
	try {
		await rm(outDir, { recursive: true, force: true });
		await mkdir(outDir, { recursive: true });
		const model = pickWhisperModel();
		const result = await transcribe({ whisper, ffmpeg, input: asset.inputPath, outDir, model, children });
		if (!ctx.store.get(assetId)) return;
		const dir = join(ctx.cache.transcripts, assetId);
		await mkdir(dir, { recursive: true });
		await writeAtomic(join(dir, `${trackId}.vtt`), cuesToVtt(result.cues));
		await writeAtomic(join(dir, `${trackId}.txt`), cuesToText(result.cues));
		setStatus("ready", result.language);
		ctx.log("info", "mux emulator transcript ready", { assetId, model, ms: Date.now() - started });
	} catch (error) {
		// Killed by close(): stay `preparing` so the next start picks it up again.
		if (ctx.closed() || !ctx.store.get(assetId)) return;
		ctx.log("warn", "mux emulator whisper failed", { assetId, error });
		setStatus("errored");
	} finally {
		ctx.whisper.run = null;
		await rm(outDir, { recursive: true, force: true }).catch(() => {});
	}
}

async function writeAtomic(path: string, content: string): Promise<void> {
	const tmp = join(dirname(path), `.tmp-${randomId(8)}-${basename(path)}`);
	const handle = await open(tmp, "w");
	try {
		await handle.writeFile(content);
	} finally {
		await handle.close();
	}
	await rename(tmp, path);
}
