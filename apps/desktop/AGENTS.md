# Kinema Desktop for agents

The default desktop entry is the standalone editor: Host starts private
PostgreSQL plus the local service, and Connect uses an existing HTTPS host.
Neither requires Mux or Cloudflare. Normal source-checkout launch is documented
in the [root README](../../README.md); native package readiness is a separate
gate in [hosting](../../docs/editor-hosting.md). Model/Drive features still need
their online providers; no offline inference is implied.

## Legacy-only agent bridge

Everything below describes `KINEMA_DESKTOP_LEGACY=1`, not the standalone
editor. In particular, `~/.kinema/local.json`, `--local` discovery and the local
presentation bridge are legacy features, not standalone host credentials.
Do not publish to a cloud server merely to review local footage.

Kinema Desktop runs a full Kinema on this Mac for local renders. Use it to
show your work to the human and to read their feedback without uploading
anything. It is a review tool, not an editor:

- you render with ffmpeg or your usual tools;
- the app indexes the files in place;
- the human previews, compares, comments and draws on frames;
- you read all of it back through the same Kinema API, CLI and MCP you use for
  the cloud.

## Find it

While the app runs, `~/.kinema/local.json` (mode 0600) holds the local API's
address and token:

```json
{ "version": 1, "url": "http://127.0.0.1:53817", "port": 53817,
  "token": "knm_…", "mcpUrl": "http://127.0.0.1:53817/mcp",
  "pid": 4242, "instanceId": "…", "startedAt": "…", "appVersion": "0.1.0" }
```

- **No file:** the app isn't running. Ask the human to open Kinema.
- **`pid` not alive:** the file is stale (the app crashed). Ask them to reopen it.
- **The token rotates every launch.** Read the file each session; don't save the token.
- **The token works only on that loopback URL.** It is not a cloud key.

## Use it

**HTTP.** The API is the normal Kinema API (docs/api.md), at
`${url}/api/...` with `Authorization: Bearer ${token}`:

```sh
J=~/.kinema/local.json
curl -s "$(jq -r .url $J)/api/local/workspaces" -H "Authorization: Bearer $(jq -r .token $J)"
```

**CLI.** Add `--local` (or set `KINEMA_LOCAL=1` for a whole session). The CLI
reads the url and token from local.json on every run, so a relaunch's new
token just works:

```sh
kinema whoami --local          # server http://127.0.0.1:…, API key from local
kinema comments --open --local
```

If the app isn't running it fails with `desktop_not_running`. Older CLIs
(before 0.5.0) need both variables instead:
`KINEMA_SERVER=$(jq -r .url ~/.kinema/local.json)` and
`KINEMA_API_KEY=$(jq -r .token ~/.kinema/local.json)`.

**MCP.** Use `mcpUrl` with the same bearer token. This is the full Kinema MCP
server: `watch_video`, `review_summary`, `comment_context`, `find` and the
rest. It adds four local tools:

| Tool | What it does |
|---|---|
| `local_workspaces` | Open workspaces, with their folder ids and counts. |
| `local_open_workspace {path}` | Starts indexing a project folder. |
| `local_file {path}` | The video for a file, e.g. `/proj/output/final_3.mp4` → `videoId`, stack, version, variant. |
| `local_present {videoId \| path, t?, range?, compareWith?, showCommentId?}` | Shows it to the human in the window. |

Example client config: `{"type": "http", "url": "<mcpUrl>", "headers": {"Authorization": "Bearer <token>"}}`.

## The loop

1. **Open the project once:** `POST /api/local/workspaces {"path": "/abs/project"}`.
   It stays open across launches.
2. **Render as usual.** A file that stops growing (about 2 s) is indexed
   automatically:
   - `raws/A001_C003.mov` becomes a raw clip;
   - `output/final_4.mp4` becomes version 4 of the `final` stack;
   - `output/final_4_warm.mp4` becomes variant "Warm" of version 4;
   - version numbers come from the file name, and out-of-order renders are
     reordered;
   - a changed file at the same path becomes a new version, and the old one is
     kept as history.
3. **Find its video:** `GET /api/local/files?path=/abs/project/output/final_4.mp4`.
   This returns 404 `not_indexed` until the file is stable, so retry. Then wait
   for `status: "ready"` with `GET /api/videos/:id` (usually 1 to 2 s).
4. **Show it:**
   `POST /api/local/present {"videoId": "…", "t": 41.2, "compareWith": "<previous version id>"}`.
   The window comes to the front. Prefer this to `open`/QuickTime.
   - `delivered: false` means no page is listening yet. The event is kept and
     shown when the Kinema page subscribes.
5. **Read feedback:**
   - `GET /api/comments?videoId=…`, or MCP `review_summary` /
     `comment_context`. Drawings come back as `annotation`.
   - Comments you post carry `author.via` = "Local agents", so the human can
     tell your notes from their own.
   - To wait for new feedback, use `GET /api/events?wait=25` or
     `/api/events/stream`.
6. **Look at frames:** `GET /api/videos/:id/frames?t=12.5,40&width=1280`. This
   returns local JPEG URLs, which ffmpeg cuts from the original, ProRes
   included. You can also use MCP `watch_video`.

## Publishing to the cloud

Publishing runs the user's `kinema` CLI with their Keychain key: `kinema
upload <file> --kind cut …`. The app's button does this. You can do the same
with the CLI directly, against the cloud. To do that, unset `KINEMA_SERVER`
and `KINEMA_API_KEY`. Local ids don't exist in the cloud.

## What doesn't work locally

These features fail the way they do when the service is down:

- **Workers AI and Vectorize:** frame and speech search, and media indexing.
- **QC**, unless the app was started with `QC_RUNNER_URL` pointing at a
  qc-runner.
- **Transcripts** come from local Whisper (`whisper` on PATH) when it is
  installed. Otherwise they are "unavailable".
