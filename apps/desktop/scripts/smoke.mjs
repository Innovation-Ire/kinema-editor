#!/usr/bin/env node
// End-to-end smoke for Kinema Desktop. Launches the app (`electron .`, or the
// packaged app with --packaged) MUTED (--mute-audio, and every media element
// the fixture page makes is `muted`), opens a scratch workspace holding an
// H.264 render and a generated ProRes raw, then drives the local API the way
// an agent does: list videos, comment with an annotation, fetch a frame,
// present. In `electron .` mode a fixture page stands in for the web client
// (KINEMA_DESKTOP_DEV_APP_URL) and exercises window.kinemaDesktop.
//
//   node scripts/smoke.mjs [--packaged] [--clip /path/to/h264.mp4] [--keep]
//   (without --clip it makes a 30 s H.264 test pattern with ffmpeg)
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = resolve(here, "..");
const args = process.argv.slice(2);
const packaged = args.includes("--packaged");
const keep = args.includes("--keep");
const clipArg = args.includes("--clip") ? args[args.indexOf("--clip") + 1] : undefined;
const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p)) ?? "ffmpeg";

const scratch = join(process.env.KINEMA_SMOKE_DIR ?? tmpdir(), `kinema-smoke-${process.pid}`);
const workspace = join(scratch, "project");
const results = [];
const started = Date.now();

function step(name, detail) {
	const ms = Date.now() - started;
	results.push({ name, ms, detail });
	process.stdout.write(
		`ok  ${String(ms).padStart(6)}ms  ${name}${detail ? `  ${JSON.stringify(detail)}` : ""}\n`,
	);
}
function fail(message, extra) {
	process.stderr.write(`FAIL ${message}${extra ? ` ${JSON.stringify(extra)}` : ""}\n`);
	cleanup(1);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, timeoutMs = 60_000, everyMs = 250) {
	const end = Date.now() + timeoutMs;
	let last;
	while (Date.now() < end) {
		try {
			last = await fn();
			if (last) return last;
		} catch (error) {
			last = String(error);
		}
		await sleep(everyMs);
	}
	fail(`timed out waiting for ${what}`, last);
}

// ---------------------------------------------------------------------------
// 1. Scratch workspace: output/final_1.mp4 (H.264) and raws/A001_C001.mov (ProRes 422 HQ + PCM).

if (clipArg && !existsSync(clipArg)) fail(`no clip at ${clipArg}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(join(workspace, "raws"), { recursive: true });
mkdirSync(join(workspace, "output"), { recursive: true });
if (clipArg) {
	copyFileSync(clipArg, join(workspace, "output", "final_1.mp4"));
} else {
	// No --clip: a 30 s H.264 + AAC test pattern.
	const h264 = spawnSync(
		ffmpeg,
		[
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=size=1920x1080:rate=24:duration=30",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:duration=30",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-c:a",
			"aac",
			"-movflags",
			"+faststart",
			join(workspace, "output", "final_1.mp4"),
		],
		{ encoding: "utf8" },
	);
	if (h264.status !== 0) fail("ffmpeg couldn't make the H.264 clip", h264.stderr);
}
const prores = spawnSync(
	ffmpeg,
	[
		"-hide_banner",
		"-loglevel",
		"error",
		"-y",
		"-f",
		"lavfi",
		"-i",
		"testsrc2=size=1920x1080:rate=24:duration=4",
		"-f",
		"lavfi",
		"-i",
		"sine=frequency=440:duration=4",
		"-c:v",
		"prores_ks",
		"-profile:v",
		"3",
		"-c:a",
		"pcm_s16le",
		join(workspace, "raws", "A001_C001.mov"),
	],
	{ encoding: "utf8" },
);
if (prores.status !== 0) fail("ffmpeg couldn't make the ProRes clip", prores.stderr);
step("workspace ready", {
	final_1: statSync(join(workspace, "output", "final_1.mp4")).size,
	prores: statSync(join(workspace, "raws", "A001_C001.mov")).size,
});

// ---------------------------------------------------------------------------
// 2. Fixture web client (electron . only): exercises the bridge, reports back.

const FIXTURE_HTML = `<!doctype html><meta charset="utf-8"><title>Kinema smoke fixture</title>
<body style="background:#111;color:#ddd;font:13px system-ui">
<pre id="log"></pre>
<script>
const log = (m) => { document.getElementById("log").textContent += m + "\\n"; };
const send = (body) => fetch("/report", { method: "POST", body: JSON.stringify(body) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function main() {
	const d = window.kinemaDesktop;
	if (!d) return send({ type: "bridge", error: "no window.kinemaDesktop" });
	d.onPresenter((event) => { log("present " + event.videoId); send({ type: "presenter", event }); });
	// Page scripts can't reach the local API without the bridge.
	const direct = await fetch("kinema-local://api/whoami").then((r) => r.status, (e) => "error");
	const forgedMedia = await fetch("kinema-local://media/not-a-token").then((r) => r.status, (e) => "error");
	const who = await d.localApi("/whoami");
	const whoJson = await who.json();
	let workspaces = [];
	for (let i = 0; i < 120 && !workspaces.some((w) => w.videoCount >= 2); i++) { workspaces = await d.listWorkspaces(); await sleep(500); }
	const ws = workspaces[0];
	let traversal = "allowed";
	try { await d.mediaUrl({ workspaceId: ws.id, path: "../../../etc/hosts" }); } catch { traversal = "refused"; }
	const mediaUrl = await d.mediaUrl({ workspaceId: ws.id, path: "output/final_1.mp4" });
	const ranged = await fetch(mediaUrl, { headers: { Range: "bytes=0-1023" } });
	await send({ type: "bridge", version: d.version, directApiStatus: direct, forgedMediaStatus: forgedMedia,
		localApiStatus: who.status, localApiVia: whoJson.key && whoJson.key.name, workspaces: workspaces.length,
		videoCount: ws.videoCount, traversal, rangeStatus: ranged.status, contentRange: ranged.headers.get("content-range") });
	// Play both through /api/local/videos/:id: direct H.264 and the ProRes HLS review copy. Muted.
	const page = await (await d.localApi("/videos?folderId=" + ws.folders.find((f) => f.kind === "raw").folderId)).json();
	const cuts = await (await d.localApi("/videos?folderId=" + ws.folders.find((f) => f.kind === "cut").folderId)).json();
	const out = {};
	for (const v of [...cuts.data, ...page.data]) {
		for (let i = 0; i < 240; i++) {
			const cur = await (await d.localApi("/videos/" + v.id)).json();
			if (cur.video.status === "ready") break;
			await sleep(500);
		}
		const info = await (await d.localApi("/local/videos/" + v.id)).json();
		const pb = info.video.playback;
		if (!pb) { out[v.title] = "no playback"; continue; }
		const el = document.createElement("video");
		el.muted = true; el.volume = 0; el.preload = "auto";
		document.body.appendChild(el);
		const loaded = new Promise((res) => { el.onloadedmetadata = () => res("loaded"); el.onerror = () => res("error " + (el.error && el.error.code)); setTimeout(() => res("timeout"), 20000); });
		el.src = pb.url;
		const result = await loaded;
		const frames = await (await d.localApi("/videos/" + v.id + "/frames?t=1&width=320")).json();
		const img = new Image();
		const imgLoaded = new Promise((res) => { img.onload = () => res(img.naturalWidth); img.onerror = () => res("error"); });
		img.src = frames.frames[0].url;
		const frameWidth = await imgLoaded;
		out[v.title] = { frameScheme: frames.frames[0].url.split("/").slice(0, 3).join("/"), frameWidth, mode: pb.mode, scheme: pb.url.split("/").slice(0, 3).join("/"), result, duration: el.duration, canPlayHls: el.canPlayType("application/vnd.apple.mpegurl") };
		el.removeAttribute("src"); el.load(); el.remove();
	}
	await send({ type: "playback", ...out });
}
main().catch((e) => send({ type: "bridge", error: String(e && e.stack || e) }));
</script>`;

const fixtureReports = [];
const fixture = createServer((req, res) => {
	if (req.method === "POST" && req.url === "/report") {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => {
			fixtureReports.push(JSON.parse(body));
			res.writeHead(204).end();
		});
		return;
	}
	res.writeHead(200, { "content-type": "text/html" });
	res.end(FIXTURE_HTML);
});
await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/`;
const report = (type) => fixtureReports.find((r) => r.type === type);

// ---------------------------------------------------------------------------
// 3. Launch, muted.

const localJson = join(scratch, "local.json");
const env = {
	...process.env,
	KINEMA_DESKTOP_USER_DATA: join(scratch, "userData"),
	KINEMA_LOCAL_JSON: localJson,
	KINEMA_DESKTOP_MUTE: "1",
	// A camera card in the reader must not post notifications during a smoke run.
	KINEMA_DESKTOP_CARD_OFFLOAD: "0",
	KINEMA_LOCAL_EMAIL: "smoke@kinema.local",
	...(packaged ? {} : { KINEMA_DESKTOP_DEV_APP_URL: fixtureUrl }),
};
delete env.ELECTRON_RUN_AS_NODE;
const bin = packaged
	? join(appDir, "out", "Kinema-darwin-arm64", "Kinema.app", "Contents", "MacOS", "Kinema")
	: join(appDir, "node_modules", ".bin", "electron");
const appArgs = packaged ? ["--mute-audio"] : [".", "--mute-audio"];
if (!existsSync(bin)) fail(`no app at ${bin}; run pnpm package first`);
const app = spawn(bin, appArgs, { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] });
let appLog = "";
app.stdout.on("data", (d) => {
	appLog += d;
});
app.stderr.on("data", (d) => {
	appLog += d;
});
let exited = false;
app.on("exit", () => {
	exited = true;
});

function cleanup(code) {
	if (!exited) app.kill("SIGTERM");
	fixture.close();
	if (code !== 0) process.stderr.write(`--- app log (tail) ---\n${appLog.slice(-6000)}\n`);
	if (!keep && code === 0) rmSync(scratch, { recursive: true, force: true });
	process.exit(code);
}
process.on("SIGINT", () => cleanup(130));

const local = await until(
	"local.json",
	() => existsSync(localJson) && JSON.parse(readFileSync(localJson, "utf8")),
	30_000,
);
const mode = statSync(localJson).mode & 0o777;
if (mode !== 0o600) fail(`local.json mode is ${mode.toString(8)}`);
step("local.json written", { url: local.url, mode: mode.toString(8), pid: local.pid });

const api = async (method, path, body) => {
	const res = await fetch(`${local.url}/api${path}`, {
		method,
		headers: { authorization: `Bearer ${local.token}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	let data = text;
	try {
		data = JSON.parse(text);
	} catch {}
	return { status: res.status, data };
};
const expectStatus = (res, status, what) => {
	if (res.status !== status) fail(`${what}: HTTP ${res.status}`, res.data);
	return res.data;
};

const unauth = await fetch(`${local.url}/api/videos`);
if (unauth.status !== 401) fail(`no token should be 401, got ${unauth.status}`);
const who = expectStatus(await api("GET", "/whoami"), 200, "whoami");
step("local API answers with the agent key", {
	email: who.user.email,
	key: who.key?.name,
	unauthenticated: 401,
});

// ---------------------------------------------------------------------------
// 4. Open the workspace and wait for both files to be indexed and ready.

const opened = expectStatus(
	await api("POST", "/local/workspaces", { path: workspace }),
	201,
	"open workspace",
);
step("workspace opened", { id: opened.workspace.id, folders: opened.workspace.folders.map((f) => f.path) });

const indexed = async (rel) =>
	(
		await until(
			`${rel} indexed`,
			async () => {
				const res = await api("GET", `/local/files?path=${encodeURIComponent(join(workspace, rel))}`);
				return res.status === 200 && res.data.video;
			},
			90_000,
		)
	).videoId;
const cutId = await indexed("output/final_1.mp4");
const rawId = await indexed("raws/A001_C001.mov");
step("files indexed in place", { cutId, rawId });

const ready = async (id) =>
	until(
		`${id} ready`,
		async () => {
			const res = await api("GET", `/videos/${id}`);
			return res.data?.video?.status === "ready" && res.data.video;
		},
		120_000,
		500,
	);
const cut = await ready(cutId);
const raw = await ready(rawId);
step("both videos ready", {
	cut: { title: cut.title, kind: cut.kind, duration: cut.durationSeconds },
	raw: { title: raw.title, kind: raw.kind, duration: raw.durationSeconds },
});

const list = expectStatus(await api("GET", `/videos?folderId=${cut.folderId}`), 200, "list videos");
step("list videos", { folder: cut.folderId, count: list.data.length, titles: list.data.map((v) => v.title) });

// ---------------------------------------------------------------------------
// 5. Comment with an annotation, read it back.

const annotation = {
	v: 1,
	shapes: [{ type: "rect", color: "red", width: 0.004, x: 0.1, y: 0.1, w: 0.3, h: 0.2 }],
};
const posted = expectStatus(
	await api("POST", "/comments", {
		videoId: cutId,
		timestampSeconds: 3.5,
		text: "Smoke: lift the shadows here.",
		annotation,
	}),
	201,
	"post comment",
);
const thread = expectStatus(await api("GET", `/comments?videoId=${cutId}`), 200, "list comments");
const back = thread.data.find((c) => c.id === posted.comment.id);
if (!back?.annotation?.shapes?.length) fail("comment came back without its annotation", back);
step("comment with annotation", {
	id: posted.comment.id,
	via: back.author?.via?.name ?? back.author?.via ?? null,
});

// ---------------------------------------------------------------------------
// 6. A frame of each (the ProRes one goes through ffmpeg too).

for (const [label, id] of [
	["cut", cutId],
	["prores raw", rawId],
]) {
	const frames = expectStatus(await api("GET", `/videos/${id}/frames?t=2&width=640`), 200, `${label} frames`);
	const url = frames.frames[0]?.url;
	if (!url?.startsWith(`${local.url}/_mux/image/`)) fail(`${label} frame URL isn't local`, url);
	const img = await fetch(url);
	const bytes = Buffer.from(await img.arrayBuffer());
	if (img.status !== 200 || bytes[0] !== 0xff || bytes[1] !== 0xd8)
		fail(`${label} frame isn't a JPEG`, { status: img.status });
	step(`${label} frame`, { bytes: bytes.length, type: img.headers.get("content-type") });
}

// ---------------------------------------------------------------------------
// 7. Present, over HTTP and over MCP.

const presented = expectStatus(
	await api("POST", "/local/present", { videoId: cutId, t: 3.5, showCommentId: posted.comment.id }),
	200,
	"present",
);
step("POST /api/local/present", { delivered: presented.delivered, listeners: presented.listeners });

const mcp = await fetch(local.mcpUrl, {
	method: "POST",
	headers: {
		authorization: `Bearer ${local.token}`,
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	},
	body: JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "local_present", arguments: { path: join(workspace, "raws", "A001_C001.mov"), t: 1 } },
	}),
});
const mcpBody = await mcp.json();
if (mcpBody.result?.isError) fail("MCP local_present failed", mcpBody.result);
step("MCP local_present", {
	videoId: mcpBody.result?.structuredContent?.event?.videoId,
	delivered: mcpBody.result?.structuredContent?.delivered,
});

// ---------------------------------------------------------------------------
// 8. The bridge, through the fixture web client (electron . only).

if (!packaged) {
	const bridge = await until("fixture bridge report", () => report("bridge"), 60_000);
	if (
		bridge.error ||
		bridge.directApiStatus !== 403 ||
		bridge.localApiStatus !== 200 ||
		bridge.forgedMediaStatus !== 404 ||
		bridge.traversal !== "refused" ||
		bridge.rangeStatus !== 206
	) {
		fail("bridge check failed", bridge);
	}
	step("window.kinemaDesktop", bridge);
	const presentedEvents = fixtureReports.filter((r) => r.type === "presenter");
	if (!presentedEvents.some((e) => e.event.videoId === cutId))
		fail("the page never got the presenter event", presentedEvents);
	step("onPresenter delivered", {
		events: presentedEvents.map((e) => ({ videoId: e.event.videoId, t: e.event.t })),
	});
	// Deep links reach the running app as a second instance (single-instance lock).
	const presentCount = () => fixtureReports.filter((r) => r.type === "presenter").length;
	const before = presentCount();
	spawn(bin, [...appArgs, `kinema://video/${rawId}`], { cwd: appDir, env, stdio: "ignore" });
	await until("kinema://video presented", () =>
		fixtureReports
			.slice(before)
			.some((r) => r.type === "presenter" && r.event.videoId === rawId && r.event.t === null),
	);
	const openLink = `kinema://open?path=${encodeURIComponent(join(workspace, "output", "final_1.mp4"))}`;
	const beforeOpen = presentCount();
	spawn(bin, [...appArgs, openLink], { cwd: appDir, env, stdio: "ignore" });
	await until("kinema://open presented", () =>
		fixtureReports
			.slice(beforeOpen)
			.some((r) => r.type === "presenter" && r.event.videoId === cutId && r.event.t === null),
	);
	step("deep links", {
		video: `kinema://video/${rawId.slice(0, 8)}…`,
		open: "kinema://open?path=…/output/final_1.mp4",
	});

	const playback = await until("fixture playback report", () => report("playback"), 90_000);
	const played = Object.entries(playback).filter(([k]) => k !== "type");
	if (playback.error || played.length < 2 || played.some(([, v]) => v?.result !== "loaded"))
		fail("playback check failed", playback);
	step("local playback in the window", playback);
}

// ---------------------------------------------------------------------------
// 9. Quit: local.json goes away.

app.kill("SIGTERM");
await until("app exit", () => exited, 15_000);
if (existsSync(localJson)) fail("local.json left behind after quit");
step("quit removed local.json");
process.stdout.write(
	`\nsmoke passed in ${((Date.now() - started) / 1000).toFixed(1)}s (${packaged ? "packaged app" : "electron ."})\n`,
);
cleanup(0);
