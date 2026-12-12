// Backfill the media index (visual and spoken search, shots) for videos that
// were playable before it existed. For each ready video it asks Kinema to
// re-index (POST /api/videos/:id/index), which requests Mux shot detection
// for assets created without it, then samples frames, embeds them and the
// transcript. Videos already indexed at the current version are skipped.
//
//   bun scripts/backfill-index.ts                 # dry run against local dev
//   bun scripts/backfill-index.ts --apply         # queue them
//   bun scripts/backfill-index.ts --apply --server https://kinema-api.example.com --confirm-remote
//
// Auth: KINEMA_API_KEY (a key with videos:read, media:read and media:process),
// or --token <Access JWT> (from `cloudflared access token`); local dev needs
// neither. Cost: Mux shots are $0.001 per minute of footage (about $0.06 an
// hour); the embeddings are a fraction of a cent per hour.
import { parseArgs } from "node:util";
import type { ListResponse, Video } from "../shared/contract.ts";
import type { MediaIndex } from "../shared/operations/media-index.ts";

const { values } = parseArgs({
	options: {
		server: { type: "string", default: "http://localhost:5296" },
		token: { type: "string" },
		apply: { type: "boolean", default: false },
		"confirm-remote": { type: "boolean", default: false },
		"no-shots": { type: "boolean", default: false },
		folder: { type: "string" },
		limit: { type: "string" },
		rate: { type: "string", default: "2" },
	},
});

const server = values.server.replace(/\/$/, "");
const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(server);
if (!local && values.apply && !values["confirm-remote"]) {
	throw new Error(`${server} is not local: pass --confirm-remote to queue indexing there.`);
}
const perSecond = Math.max(0.1, Number(values.rate));
const maxVideos = values.limit ? Number(values.limit) : Number.POSITIVE_INFINITY;
const apiKey = process.env.KINEMA_API_KEY;

function log(line: string) {
	process.stdout.write(`${line}\n`);
}

async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
	const res = await fetch(`${server}/api${path}`, {
		method,
		headers: {
			...(body === undefined ? {} : { "content-type": "application/json" }),
			...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
			...(values.token ? { "cf-access-token": values.token } : {}),
			// The local dev bypass only trusts same-origin writes.
			...(local ? { origin: server } : {}),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok && res.status !== 409)
		throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
	return { status: res.status, body: JSON.parse(text) as T };
}

/** Every ready video (all versions and variants), page by page. */
async function* readyVideos(): AsyncGenerator<Video> {
	let cursor: string | null = null;
	do {
		const params = new URLSearchParams({ status: "ready", latestOnly: "false", limit: "100" });
		if (values.folder) params.set("ancestor", values.folder);
		if (cursor) params.set("cursor", cursor);
		const page: ListResponse<Video> = (await call<ListResponse<Video>>("GET", `/videos?${params}`)).body;
		yield* page.data;
		cursor = page.nextCursor;
	} while (cursor);
}

const done = (index: MediaIndex) =>
	(index.status === "ready" || index.status === "partial") &&
	index.indexVersion === index.currentIndexVersion &&
	index.steps.shots === "done";

let seen = 0;
let queued = 0;
let skipped = 0;
let minutes = 0;
log(`${values.apply ? "Backfilling" : "Dry run (pass --apply to queue)"} on ${server}`);
for await (const video of readyVideos()) {
	if (seen >= maxVideos) break;
	seen++;
	const { body } = await call<{ index: MediaIndex }>("GET", `/videos/${video.id}/index`);
	if (done(body.index)) {
		skipped++;
		continue;
	}
	minutes += (video.durationSeconds ?? 0) / 60;
	if (!values.apply) {
		log(`would index ${video.id}  ${body.index.status}  ${video.title}`);
		queued++;
		continue;
	}
	const res = await call<{ index: MediaIndex }>("POST", `/videos/${video.id}/index`, {
		requestShots: !values["no-shots"],
	});
	if (res.status === 409) {
		log(`not ready  ${video.id}  ${video.title}`);
		continue;
	}
	queued++;
	log(`queued ${video.id}  ${video.title}`);
	await new Promise((resolve) => setTimeout(resolve, 1000 / perSecond));
}
log(
	`${seen} ready videos: ${queued} ${values.apply ? "queued" : "to index"}, ${skipped} already indexed; ` +
		`${Math.round(minutes)} minutes of footage (Mux shots about $${(minutes * 0.001).toFixed(2)}).`,
);
