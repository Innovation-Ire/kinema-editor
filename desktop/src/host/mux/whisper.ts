// Auto-generated captions with openai-whisper's CLI, standing in for Mux's
// generated_vod text tracks. Whisper decodes audio by running `ffmpeg` from
// PATH, so the tool's directory goes first on the child's PATH.
import type { ChildProcess } from "node:child_process";
import { readdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { runTool, vttTimestamp } from "./media.ts";

/** Preferred cached models, fastest good-enough first; any other cached model beats a download. */
const MODEL_PREFERENCE = [
	"turbo",
	"large-v3-turbo",
	"small",
	"small.en",
	"base",
	"base.en",
	"medium",
	"medium.en",
	"large-v3",
	"large-v2",
	"large",
	"tiny",
	"tiny.en",
];

/** A model already in ~/.cache/whisper (never triggers a download), else "base". */
export function pickWhisperModel(cacheDir = join(homedir(), ".cache", "whisper")): string {
	let cached: string[];
	try {
		cached = readdirSync(cacheDir)
			.filter((f) => f.endsWith(".pt"))
			.map((f) => f.slice(0, -3));
	} catch {
		return "base";
	}
	return MODEL_PREFERENCE.find((m) => cached.includes(m)) ?? cached.sort()[0] ?? "base";
}

export type Cue = { start: number; end: number; text: string };

export type WhisperResult = { language: string | null; cues: Cue[] };

type WhisperJson = { language?: unknown; segments?: { start?: unknown; end?: unknown; text?: unknown }[] };

export function parseWhisperJson(json: WhisperJson): WhisperResult {
	const cues: Cue[] = [];
	for (const s of Array.isArray(json.segments) ? json.segments : []) {
		const text = typeof s.text === "string" ? s.text.replace(/\s+/g, " ").trim() : "";
		if (typeof s.start !== "number" || typeof s.end !== "number" || !text) continue;
		cues.push({ start: s.start, end: Math.max(s.start, s.end), text });
	}
	return { language: typeof json.language === "string" && json.language ? json.language : null, cues };
}

export function cuesToVtt(cues: readonly Cue[]): string {
	const body = cues.map((c) => `${vttTimestamp(c.start)} --> ${vttTimestamp(c.end)}\n${c.text}`);
	return `WEBVTT\n\n${body.join("\n\n")}${body.length ? "\n" : ""}`;
}

export function cuesToText(cues: readonly Cue[]): string {
	return cues.map((c) => c.text).join("\n") + (cues.length ? "\n" : "");
}

export async function transcribe(opts: {
	whisper: string;
	ffmpeg: string;
	input: string;
	/** An empty scratch directory for whisper's output files. */
	outDir: string;
	model: string;
	children?: Set<ChildProcess>;
}): Promise<WhisperResult> {
	const path = [dirname(opts.ffmpeg), process.env.PATH ?? ""].filter(Boolean).join(delimiter);
	const result = await runTool(
		opts.whisper,
		[
			opts.input,
			"--model",
			opts.model,
			"--output_format",
			"all",
			"--output_dir",
			opts.outDir,
			"--fp16",
			"False",
			"--verbose",
			"False",
		],
		{ env: { ...process.env, PATH: path }, captureStdout: false, children: opts.children },
	);
	if (result.code !== 0) {
		throw new Error(
			`whisper exited with ${result.code}: ${result.stderr.trim().split("\n").slice(-3).join(" ")}`,
		);
	}
	const json = (await readdir(opts.outDir)).find((f) => f.endsWith(".json"));
	if (!json) throw new Error("whisper wrote no JSON output.");
	return parseWhisperJson(JSON.parse(await readFile(join(opts.outDir, json), "utf8")) as WhisperJson);
}
