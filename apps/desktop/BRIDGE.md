# `window.kinemaDesktop` v1

The contract between Kinema Desktop and the Kinema web client. The window
loads the live site, the configured web app (`KINEMA_DESKTOP_APP_ORIGIN`, apps/desktop/.env). On that origin, and on
the API host (`KINEMA_DESKTOP_API_ORIGIN`), the preload adds `window.kinemaDesktop`. The
web client should check for it and show its Local section only when it is
there:

```ts
const desktop = (window as { kinemaDesktop?: KinemaDesktopBridge }).kinemaDesktop;
if (desktop?.version === 1) { /* show Local */ }
```

The types are in `apps/desktop/src/shared/bridge.ts`; copy them into the web
client. Desktop never imports the web client, and the web client never imports
desktop.

## The model

A **workspace** is a project folder on this Mac, such as an edit project. The
app indexes these folders in place and never copies them:

- `raws/*` become raw clips;
- `output/final_N.*` become versions of a cut;
- a suffixed render such as `final_3_steel_blue.mp4` becomes a variant
  ("Steel blue") of version 3.

The only file the app writes into a workspace is `.kinema/workspace.json`,
which holds the folder rules and naming overrides.

All of this lives in the **local Kinema**. That is the real Kinema API (the
Worker), running on this Mac with its own database, so local videos, comments,
annotations, versions and variants behave exactly as they do in the cloud.
Local ids are not cloud ids; a local video reaches the cloud only through
`publish`.

## Members

| Member | Returns | Notes |
|---|---|---|
| `version` | `1` | Bumped only on a breaking change. |
| `openWorkspace()` | `LocalWorkspace \| null` | Shows the native folder picker. `null` if cancelled. |
| `listWorkspaces()` | `LocalWorkspace[]` | Each has `id`, `root`, `name`, `folderId` (its folder in the local Kinema) and `folders[]` (`{path, kind, folderId}`), plus counts and any config error. |
| `closeWorkspace(id)` | `void` | Stops watching and revokes its media URLs. Videos and comments stay in the local Kinema. |
| `onWorkspacesChanged(cb)` | unsubscribe fn | Called after indexing changes (new render, file removed). |
| `localApi(path, init?)` | `LocalApiResponse` | The local Kinema API as the signed-in desktop user. `path` is relative to `/api` (a leading `/api/` is tolerated): `localApi("/videos?folderId=…")`, `localApi("/comments", {method: "POST", body: JSON.stringify(…)})`. Every endpoint in docs/api.md works here, plus `/local/*` below. |
| `mediaUrl({workspaceId, path})` | `string` | A `kinema-local://media/<token>` URL for a file in a workspace (`path` is relative to the root). It supports Range requests and can be used as `<video src>`. Paths outside the workspace are refused. |
| `revealInFinder(fileRef \| absolutePath)` | `void` | Shows the file in Finder. Only works for files inside an open workspace. |
| `onPresenter(cb)` | unsubscribe fn | An agent asked to show something (see Presenter). Subscribing also delivers the last event that arrived while no page was listening. |
| `publish(localVideoId, {folderId, versionOf?, variant?})` | `{cloudVideoId, server, upload}` | Uploads the local file to the cloud Kinema with the user's `kinema` CLI and its Keychain key. Use `versionOf` to publish as a new version of that cloud video, and `variant` to set the label. Rejects with `"cli_missing: …"`, `"not_signed_in: …"` and similar errors. |

| `cardOffload?` | `CardOffloadBridge` | Optional: only builds with card offload have it (the bridge stays version 1). See "Card offload" below. |

`localApi` resolves to a Response-like object, because a real `Response` can't
cross the context bridge:
`{ok, status, statusText, headers, text(), json(), arrayBuffer(), stream(onChunk, onEnd) → stop}`.
Use `stream` for `GET /events/stream` (SSE): it calls `onChunk` with each text
chunk as it arrives.

### Local-only endpoints (through `localApi`, and on the loopback API)

- `GET /local/workspaces`; `POST /local/workspaces {path}` (opens a folder without the picker); `DELETE /local/workspaces/:id`
- `GET /local/files?path=/abs/file`: the local video for a file (`videoId`, `stack`, `version`, `variant`, `missing`).
- `GET /local/videos/:id` returns `{ video: { videoId, local, playback } }`.
  - `local` is the file record, or `null` if the video has no file.
  - `playback` is `{mode: "direct"|"hls", url, mimeType}`, and is only filled in for the window.
  - Set `playback.url` as the `src` of a plain `<video>`. It is either the file itself (H.264, HEVC, VP9 or AV1 with web audio) or a local HLS review copy (ProRes, DNxHD, PCM audio and so on). Chromium 150 plays HLS natively, so no hls.js is needed.
  - The HLS copy is an event playlist that grows as it transcodes, at about 5x realtime. You can't seek past the transcoded point until it catches up.
- `POST /local/present {videoId | path, t?, range?, compareWith?, showCommentId?}`: what agents call.
- `GET /local/status`

### Thumbnails, frames, storyboards, transcripts

Use the usual endpoints, for example `GET /videos/:id/frames` or
`GET /videos/:id/storyboard`. For the window, their Mux URLs come back
rewritten to `kinema-local://mux/…`, so `<img src>` and storyboard VTTs work
unchanged.

Mux Player can't load local streams, because it builds `stream.mux.com` URLs
itself. Use `/local/videos/:id` playback for local videos.

## Presenter

An agent calls `POST /api/local/present` (or the MCP tool `local_present`).
The app focuses the window and sends every page subscribed with `onPresenter`
a `PresenterEvent`:

```ts
{ type: "present", videoId, t: number | null, range: {start, end} | null,
  compareWith: string | null, showCommentId: string | null,
  workspaceId: string | null, requestedAt: number }
```

Expected handling:

1. Open the local video `videoId`.
2. Seek to `t`.
3. If `range` is set, loop or highlight it.
4. If `compareWith` is set, open compare against that video.
5. If `showCommentId` is set, open that comment's thread.

The agent learns whether anyone was listening (`delivered`, `listeners`).
`kinema://video/<id>` and `kinema://open?path=…` arrive the same way.

## Card offload

When a camera card is mounted (today: Sony XAVC, `PRIVATE/M4ROOT/CLIP/*.MP4` on SD
or `M4ROOT/CLIP/*.MP4` on CFexpress Type A, with `*M01.XML` sidecars), Kinema
Desktop posts a notification and adds it to `cardOffload.state().cards`. The web client shows a prompt for it every time;
nothing copies until `start`:

```ts
const offload = window.kinemaDesktop?.cardOffload; // absent in older builds
offload?.onState((state) => …);                    // cards, jobs, prefs, destinations
await offload.start({ cardId, destination: "/Volumes/Shuttle", cardName: "A042_2026-12-10",
                      folder: { id: cloudFolderId, name } });
```

| Member | Notes |
|---|---|
| `state()`, `onState(cb)` | `{cards, jobs, prefs, destinations}`. `prefs` holds the last destination and cloud folder. |
| `chooseDestination()` | The native folder picker; `null` if cancelled. |
| `start(options)` | Copies to `<destination>/<cardName>/`, verifies, then uploads the clips to the **cloud** folder `folder.id`. Starting with a card's `resumable` destination and name resumes that offload. |
| `dismiss(cardId)` | "Not now": the card isn't offered again until it is mounted again. |
| `cancel(jobId)`, `resume(jobId)` | Stop and continue the copy. `resume` needs the card mounted. |
| `retryUploads(jobId)` | Failed or blocked uploads go back to the queue. |
| `eject(jobId)` | `diskutil eject`; refused unless `job.safeToEject`. |
| `forget(jobId)` | Removes a finished job from the list; the copy and its manifest stay. |

`job.safeToEject` is true only when every file was copied and its copy read
back with the same SHA-256. Show "Safe to eject" only then; show
`job.mismatches` and `job.problem` as they are.

## Security model (what the web client can rely on)

- **Where the bridge exists.** The bridge is only added on the Kinema origins.
  Every IPC call is checked in main: it must come from the window's main frame,
  in the `persist:kinema` session, on a Kinema origin. Subframes and other
  origins are refused.
- **API access.** `localApi` goes through `kinema-local://api`. That route needs
  a per-launch nonce that only the preload knows, and main adds the window's
  local API key. Neither the key nor the nonce is visible to page JS. A plain
  `fetch("kinema-local://api/…")` from the page gets a 403.
- **Media URLs.** Media URLs are capability tokens: 256-bit random, one file
  each, checked against the workspace on every read (symlink swaps are
  refused), and revoked when the workspace closes. Guessing one gives a 404.
- **Navigation.** The window only navigates to Kinema and its Cloudflare
  Access sign-in pages. Everything else opens in the system browser.
