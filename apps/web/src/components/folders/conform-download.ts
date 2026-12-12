import type { ConformClip } from "#shared/operations/conform.ts";

/* Saving a folder's proxies for offline editing. Where the browser can write
   into a folder (the File System Access API: Chrome, Edge and the desktop
   app), proxies stream straight from storage into the chosen folder, laid
   out like the Kinema folders, next to the conform map. Elsewhere the map
   and a download script (curl, resumable) are saved instead. */

type DirectoryPickerWindow = Window & {
	showDirectoryPicker?: (options?: {
		id?: string;
		mode?: "read" | "readwrite";
	}) => Promise<FileSystemDirectoryHandle>;
};

export function canPickDirectory(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof (window as DirectoryPickerWindow).showDirectoryPicker === "function"
	);
}

export async function pickDirectory(): Promise<FileSystemDirectoryHandle> {
	const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
	if (!picker) throw new Error("This browser can't save into a folder.");
	return await picker({ id: "kinema-conform", mode: "readwrite" });
}

/** Folder names from the map's folderPath, made safe for a file system. */
function segments(folderPath: string): string[] {
	return folderPath
		.split("/")
		.map((s) => s.replace(/[\\:*?"<>|]/g, "_").trim())
		.filter((s) => s && s !== "." && s !== "..");
}

const safeName = (name: string) => name.replace(/[\\/:*?"<>|]/g, "_");

async function directoryFor(root: FileSystemDirectoryHandle, folderPath: string) {
	let dir = root;
	for (const name of segments(folderPath)) dir = await dir.getDirectoryHandle(name, { create: true });
	return dir;
}

export async function writeTextFile(root: FileSystemDirectoryHandle, filename: string, text: string) {
	const handle = await root.getFileHandle(safeName(filename), { create: true });
	const writable = await handle.createWritable();
	await writable.write(text);
	await writable.close();
}

export type DownloadProgress = { done: number; total: number; bytes: number; totalBytes: number };

/** Clips whose proxy can be downloaded now. */
export function readyProxies(clips: readonly ConformClip[]): ConformClip[] {
	return clips.filter((c) => c.proxy.status === "ready" && c.proxy.url && c.proxy.filename);
}

/**
 * Downloads every ready proxy into `root` (two at a time), skipping files
 * already there at the same size, so a second run resumes. Reports bytes as
 * they arrive.
 */
export async function downloadProxies(
	root: FileSystemDirectoryHandle,
	clips: readonly ConformClip[],
	onProgress: (progress: DownloadProgress) => void,
	signal: AbortSignal,
): Promise<void> {
	const queue = readyProxies(clips);
	const totalBytes = queue.reduce((n, c) => n + (c.proxy.sizeBytes ?? 0), 0);
	const progress: DownloadProgress = { done: 0, total: queue.length, bytes: 0, totalBytes };
	onProgress({ ...progress });
	let next = 0;
	const lane = async () => {
		while (next < queue.length) {
			signal.throwIfAborted();
			const clip = queue[next++] as ConformClip;
			const dir = await directoryFor(root, clip.folderPath);
			const name = safeName(clip.proxy.filename as string);
			const existing = await dir
				.getFileHandle(name)
				.then((h) => h.getFile())
				.catch(() => null);
			if (existing && clip.proxy.sizeBytes !== null && existing.size === clip.proxy.sizeBytes) {
				progress.bytes += existing.size;
			} else {
				const res = await fetch(clip.proxy.url as string, { signal });
				if (!res.ok || !res.body) throw new Error(`${name}: download failed (${res.status}).`);
				const handle = await dir.getFileHandle(name, { create: true });
				const writable = await handle.createWritable();
				const counter = new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, controller) {
						progress.bytes += chunk.byteLength;
						onProgress({ ...progress });
						controller.enqueue(chunk);
					},
				});
				await res.body.pipeThrough(counter).pipeTo(writable, { signal });
			}
			progress.done += 1;
			onProgress({ ...progress });
		}
	};
	await Promise.all([lane(), lane()]);
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** A POSIX shell script that downloads every ready proxy with curl (resumable with -C -). */
export function proxyScript(clips: readonly ConformClip[], folderName: string): string {
	const ready = readyProxies(clips);
	const expires = ready.find((c) => c.proxy.expiresAt)?.proxy.expiresAt;
	const lines = [
		"#!/bin/sh",
		`# Proxies for ${folderName.replace(/\n/g, " ")} from Kinema.`,
		expires ? `# The links stop working at ${new Date(expires).toISOString()}.` : "",
		"set -e",
	];
	for (const dir of new Set(ready.map((c) => segments(c.folderPath).join("/")).filter(Boolean))) {
		lines.push(`mkdir -p ${shellQuote(dir)}`);
	}
	for (const clip of ready) {
		const path = [...segments(clip.folderPath), safeName(clip.proxy.filename as string)].join("/");
		lines.push(`curl -fL -C - -o ${shellQuote(path)} ${shellQuote(clip.proxy.url as string)}`);
	}
	return `${lines.filter((l) => l !== "").join("\n")}\n`;
}

/** Saves text as a file through the browser's download. */
export function saveText(filename: string, text: string, type = "text/plain") {
	const url = URL.createObjectURL(new Blob([text], { type }));
	const link = document.createElement("a");
	link.href = url;
	link.download = filename;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
