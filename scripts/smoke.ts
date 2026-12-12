// End-to-end smoke test against a running Kinema (local `pnpm dev` by default).
// Uses REAL R2 and Mux: creates a folder + video, uploads a small file as the
// review copy, waits for Mux, checks signed playback + download, then deletes
// everything it created.
//
//   bun scripts/smoke.ts <small.mp4> [--server http://localhost:5296] [--keep]
//
// Against production, pass `--token <Access JWT>` (from `cloudflared access token`).
// Only these fields are read from the API; everything comes from shared/contract.ts.

import { parseArgs } from "node:util";
import type { WhoAmIResponse } from "../shared/api.ts";
import type {
	DownloadResponse,
	Folder,
	ListResponse,
	PlaybackSession,
	Upload,
	Video,
} from "../shared/contract.ts";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		server: { type: "string", default: "http://localhost:5296" },
		token: { type: "string" },
		keep: { type: "boolean", default: false },
		"cron-url": { type: "string" },
	},
});
const filePath = positionals[0];
if (!filePath) throw new Error("usage: bun scripts/smoke.ts <small.mp4>");
const server = values.server.replace(/\/$/, "");
const file = Bun.file(filePath);

function log(step: string, detail = "") {
	process.stdout.write(`${new Date().toISOString().slice(11, 19)}  ${step}${detail ? `  ${detail}` : ""}\n`);
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
	const res = await fetch(`${server}${path}`, {
		method,
		headers: {
			...(body === undefined ? {} : { "content-type": "application/json" }),
			...(values.token ? { "cf-access-token": values.token } : {}),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 500)}`);
	return JSON.parse(text) as T;
}

const me = await call<WhoAmIResponse>("GET", "/api/whoami");
log("signed in", `${me.user.email} (${me.user.role}), team ${me.team.slug}`);

const { folder } = await call<{ folder: Folder }>("POST", "/api/folders", {
	name: `Smoke ${new Date().toISOString()}`,
});
log("created folder", folder.id);

let videoId: string | undefined;
try {
	const { video } = await call<{ video: Video }>("POST", "/api/videos", {
		folderId: folder.id,
		kind: "cut",
		title: "Smoke test",
		resolutionTier: "1080p",
	});
	videoId = video.id;
	log("created video", `${video.id} status=${video.status}`);

	// Upload as the review copy (proxy).
	const { upload: started } = await call<{ upload: Upload }>(
		"POST",
		`/api/videos/${video.id}/files/proxy/uploads`,
		{
			filename: filePath.split("/").pop(),
			contentType: "video/mp4",
			sizeBytes: file.size,
		},
	);
	log("started upload", `${started.partCount} part(s) of ${started.partSizeBytes} bytes`);

	const partNumbers = Array.from({ length: started.partCount }, (_, i) => i + 1);
	const { parts: signed } = await call<{ parts: { partNumber: number; url: string }[] }>(
		"POST",
		`/api/uploads/${started.uploadId}/parts`,
		{ partNumbers },
	);
	const etags: { partNumber: number; etag: string }[] = [];
	for (const part of signed) {
		const start = (part.partNumber - 1) * started.partSizeBytes;
		const res = await fetch(part.url, {
			method: "PUT",
			body: file.slice(start, Math.min(start + started.partSizeBytes, file.size)),
		});
		const etag = res.headers.get("etag");
		if (!res.ok || !etag) throw new Error(`PUT part ${part.partNumber} -> ${res.status} ${await res.text()}`);
		etags.push({ partNumber: part.partNumber, etag });
	}
	log("uploaded parts to R2", `${etags.length} part(s), presigned UploadPart OK`);

	const listed = await call<ListResponse<unknown>>("GET", `/api/uploads/${started.uploadId}/parts`);
	log("listed parts", `${listed.data.length} part(s)`);

	const completed = await call<{ video: Video }>("POST", `/api/uploads/${started.uploadId}/complete`, {
		parts: etags,
	});
	log("completed upload", `status=${completed.video.status} proxy=${completed.video.proxy.status}`);

	// Wait for Mux. Locally the webhook can't reach us, so poke the cron.
	const deadline = Date.now() + 10 * 60_000;
	let current = completed.video;
	while (current.status === "processing" && Date.now() < deadline) {
		await Bun.sleep(10_000);
		if (values["cron-url"]) await fetch(values["cron-url"]).catch(() => undefined);
		current = (await call<{ video: Video }>("GET", `/api/videos/${video.id}`)).video;
		log("waiting for Mux", `status=${current.status}`);
	}
	if (current.status !== "ready")
		throw new Error(`video not ready: ${current.status} ${current.errorMessage ?? ""}`);
	log("Mux ready", `${current.durationSeconds}s ${current.width}x${current.height} ${current.codec ?? ""}`);

	const session = await call<PlaybackSession>("GET", `/api/videos/${video.id}/playback?maxResolution=1080p`);
	const manifest = await fetch(
		`https://stream.mux.com/${session.playbackId}.m3u8?token=${session.playbackToken}`,
	);
	log("signed playback manifest", `HTTP ${manifest.status}`);
	if (!manifest.ok) throw new Error(`Mux rejected playback token: ${await manifest.text()}`);
	const thumb = await fetch(
		`https://image.mux.com/${session.playbackId}/thumbnail.webp?token=${session.thumbnailToken}`,
	);
	log("signed thumbnail", `HTTP ${thumb.status}`);
	if (!thumb.ok) throw new Error("Mux rejected thumbnail token");

	const download = await call<DownloadResponse>("GET", `/api/videos/${video.id}/files/proxy/download`);
	// Presigned for GET, so probe with a 1-byte ranged GET (HEAD would need its own signature).
	const probe = await fetch(download.url, { headers: { range: "bytes=0-0" } });
	log("download URL", `HTTP ${probe.status} ${probe.headers.get("content-disposition") ?? ""}`);
	if (probe.status !== 206 && probe.status !== 200) throw new Error("download URL failed");

	log("PASS");
} finally {
	if (!values.keep) {
		await call("DELETE", `/api/folders/${folder.id}`).catch((e) => log("cleanup failed", String(e)));
		log("deleted folder (and video, R2 objects, Mux asset)", videoId ?? "");
	}
}
