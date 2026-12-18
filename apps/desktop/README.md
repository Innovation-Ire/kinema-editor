# Kinema Desktop

## Default standalone editor

The default shell offers **Host on this Mac** or **Connect to server**. Hosting
starts the standalone Node service with private PostgreSQL and local media tools;
connecting uses an existing HTTPS host and starts no database. It does not need
Mux or Cloudflare. Online model and Google Drive connections are optional and
remain online-only. See [hosting](../../docs/editor-hosting.md) for the shell
contract, isolation, recovery and native runtime layout.

For a source-checkout browser session, follow the [root README](../../README.md):
`pnpm run setup`, then `pnpm dev`, or `pnpm build` followed by `pnpm start`.
Normal host startup creates/starts/migrates private PostgreSQL automatically
using installed tools; no manual database creation is required.

The Electron shell requires complete architecture-matched runtime resources in
`dist`, not merely server tools on PATH. A web/host build does not produce those
resources. Mac packaging, runtime acquisition, signing and distribution remain
separate approval/acceptance gates; the historical build commands below do not
prove a ready-to-install standalone release. No native action is implied here.

## Retained legacy review shell

The following describes `KINEMA_DESKTOP_LEGACY=1` (also retained for hidden
benchmarks), not the default standalone editor. Its SQLite storage, discovery
file and privileged local bridge are separate from standalone PostgreSQL and
device sessions. Cloud-related options below apply only to this legacy path.

Kinema Desktop is Kinema for macOS: the website, with everything it can do,
plus a local scratch space. The window loads the configured web app (`KINEMA_DESKTOP_APP_ORIGIN`, apps/desktop/.env).

Alongside it, the real Kinema Worker runs on this Mac. That is the same Hono
app, database schema, API, CLI surface and MCP server, backed by local
storage. Project folders opened as workspaces are reviewed in place.

When an agent edits video locally, it opens its renders here. The human
previews, compares, comments and draws, and the agent reads it all back
through the local API.

- For agents: [AGENTS.md](AGENTS.md).
- For the web client's `window.kinemaDesktop`: [BRIDGE.md](BRIDGE.md).

## Develop

Use Node.js 22.17 or newer for Electron Forge 8.
If you already have a desktop checkout, move your local `desktop/.env`
to `apps/desktop/.env` before building. Run these commands from the repo root.

```sh
pnpm --dir apps/desktop install
pnpm --dir apps/desktop start            # electron-forge start (Vite builds, then Electron)
pnpm --dir apps/desktop exec tsc --noEmit
pnpm --dir apps/desktop test             # vitest: shims, tokens, IPC, watcher, Mux emulator, …
pnpm --dir apps/desktop smoke            # e2e: electron . (muted) + a fixture web client
pnpm --dir apps/desktop smoke --packaged # e2e against out/Kinema-darwin-arm64 (pnpm package first)
pnpm exec biome check apps/desktop       # from the repo root
```

These environment variables are for development and tests:

| Variable | Effect |
|---|---|
| `KINEMA_DESKTOP_DEV_APP_URL` | Loads another web client in the window, for example a separately running legacy web client, and treats it as a Kinema origin. Packaged builds ignore it, except in fully satisfied bench-hidden mode (the bench runs only the packaged app). |
| `KINEMA_DESKTOP_USER_DATA` | Uses a separate profile, with its own lock, cookies and local data. |
| `KINEMA_LOCAL_JSON` | Uses another path in place of `~/.kinema/local.json`. |
| `KINEMA_DESKTOP_MUTE=1` or `--mute-audio` | Plays no audio at all. Agents and tests must use this. |
| `KINEMA_DESKTOP_BENCH_HIDDEN=1` | Bench-hidden mode, for the bench only: the window is never shown or focused (it renders offscreen), there is no Dock icon, audio is muted and `kinema://` is not claimed. The app refuses to start without `KINEMA_DESKTOP_USER_DATA` and `KINEMA_LOCAL_JSON` (not the defaults) and `-ApplePersistenceIgnoreState YES`. Any value other than `1` or `0` is refused. |
| `KINEMA_DESKTOP_CARD_OFFLOAD=0` | No card detection or notifications (queued offload uploads still continue). Tests and smoke runs use this. |
| `KINEMA_DESKTOP_BENCH_OFFLOAD_VOLUMES` | Bench-hidden mode only: card detection watches this absolute folder (a scratch `hdiutil attach -nobrowse -mountroot`) instead of /Volumes, still with no notifications. A path in /Volumes is ignored. |
| `KINEMA_DESKTOP_BENCH_OFFLOAD_SERVER` | With the variable above: offloaded clips upload to this loopback server (`http://127.0.0.1:<port>`, e.g. the app's own host with `KINEMA_DESKTOP_PORT`) instead of the cloud. Any other URL turns card offload under test off. |
| `KINEMA_LOCAL_EMAIL` | Sets the local user (default `<you>@kinema.local`, who is also the admin). |
| `KINEMA_FFMPEG`, `KINEMA_FFPROBE`, `KINEMA_WHISPER`, `KINEMA_CLI` | Tool paths. By default the app searches PATH, `/opt/homebrew/bin`, `/usr/local/bin` and `~/.local/bin`. |
| `QC_RUNNER_URL` | An external qc-runner for QC runs. |
| `KINEMA_DESKTOP_UPDATE_URL` (build time) | A Squirrel.Mac JSON feed. With none set, there are no updates. |

## Historical legacy build and install (not standalone acceptance)

```sh
pnpm --dir apps/desktop make   # → apps/desktop/out/make/Kinema.dmg (+ zip), arm64
```

The build is ad-hoc signed and not notarised. To install, open the DMG and
drag Kinema to Applications. Then clear the quarantine flag once, or
Gatekeeper reports the app as damaged:

```sh
xattr -dr com.apple.quarantine /Applications/Kinema.app
```

A build made on this Mac and copied straight to /Applications has no
quarantine flag. A DMG that came through a browser, AirDrop or Slack does.

Auto-update stays off until builds are signed with a Developer ID, because
Squirrel.Mac rejects ad-hoc signatures.

Runtime dependencies:
- **`ffmpeg` and `ffprobe`:** probing, frames and review copies. Required for local media.
- **`whisper`** (openai-whisper): local transcripts. Optional.
- **`kinema`:** the CLI, used for Publish. Optional.

## Architecture

```
┌ main (src/main) ─────────────────────────────────────────────┐
│ window: KINEMA_DESKTOP_APP_ORIGIN in persist:kinema,          │
│   navigation locked to Kinema + Access sign-in, else browser  │
│ kinema-local://  media/<token>  api/… (nonce) mux/…           │
│ IPC kinema:v1:* (sender = main frame, Kinema origin)          │
│ workspaces.json · media tokens · local.json · kinema:// links │
└──────────────┬──────────────────────────────▲─────────────────┘
               │ utilityProcess (host-protocol.ts)
┌ host (src/host) ─────────────────────────────────────────────┐
│ 127.0.0.1:<random>  /api/local/* · /mcp (+local tools)        │
│   → apps/worker/index.ts (the real Worker, bundled unchanged) │
│ env from wrangler.jsonc:                                       │
│   D1 → node:sqlite · R2 → filesystem store + S3 endpoint       │
│   DOs → in-process + ws · Queues → in-process · cron          │
│   fetch(api|image|stream.mux.com) → local Mux emulator         │
│ workspace watcher → POST /videos + linked uploads (no copies)  │
└───────────────────────────────────────────────────────────────┘
```

- **Window.** It runs the live site in its own partition and is sandboxed
  (contextIsolation on). Cloudflare Access sign-in with an email code works in
  the window, and the cookie persists in `persist:kinema`.
  - Google sign-in through Access is blocked in embedded browsers. Supporting
    it later means the usual pattern: sign in in the system browser, then
    return through a `kinema://` deep link.
  - ⌘W closes the window and the app keeps serving agents. ⌘Q quits.
  - There is one instance at a time. Window position and the last path are
    restored at launch.
- **Local host.** `src/host/host.ts` imports `apps/worker/index.ts` unchanged, and
  Vite bundles it with `../worker` and `../../shared`. The bindings come from
  `wrangler.jsonc` at build time, so a new binding added there shows up
  locally (unknown kinds are "unavailable").
  - **Keys.** Each launch creates two API keys for the local user. "Kinema
    Desktop" stays in main and is used by the window. "Local agents" goes to
    `~/.kinema/local.json`. The previous launch's keys are revoked.
  - **Storage.** Data is kept under `~/Library/Application Support/Kinema/local`:
    `kinema.sqlite`, the `r2/` object store, the `mux/` emulator database and
    cache, the `index/` workspace index, and `secrets.json` (0600: S3 keys, the
    Mux signing key and the webhook secret).
- **Uploads without copies.** The watcher creates the video and starts a
  normal multipart upload, then links the file into the R2 store as a
  reference instead of uploading its parts. Completing the upload creates an
  R2 object that reads the original file.
- **Mux emulator.** It handles `api.mux.com`, `image.mux.com` and
  `stream.mux.com` in process:
  - assets are probed with ffprobe;
  - frames, thumbnails and storyboards are cut by ffmpeg from the original;
  - playback tokens are verified with the local key;
  - signed webhooks go back into the Worker.
  - **Playback:** Chromium-playable files play directly over
    `kinema-local://media/<token>`. Anything else gets a VideoToolbox HLS
    review copy, or a stream copy when only the container or the audio is the
    problem.
- **Card offload** (`src/main/offload/`). The main process watches `/Volumes`
  (`fs.watch` plus a 4 s poll) for camera cards. Layouts are pluggable
  (`layouts.ts`); Sony XAVC is the first. A card whose clips were all
  offloaded and verified before is not offered again.
  - **Always ask.** A detected card gets a notification ("Card A042 detected:
    37 clips, 412 GB") and a prompt in the window: destination, cloud folder
    and card name, each remembering the last answer. Nothing copies until the
    owner confirms. With the app closed, nothing happens.
  - **Copy.** Every file on the card except macOS's volume metadata streams
    through SHA-256 into `<destination>/<card name>/`, keeping the card's
    folders and file times. `<card name>/kinema-offload.json` lists every
    file, its size, hash and verification, and is rewritten after each file,
    so a pulled card, a full or disconnected drive, or a quit resumes at the
    first unfinished file.
  - **Verify.** Every copy is read back and hashed again. Only when all match
    is the card "safe to eject" (`diskutil eject` from the prompt's job view).
    A mismatch is reported per file and never called safe.
  - **Upload.** Then each clip uploads from the verified copy, one at a time,
    with the user's `kinema` CLI (`kinema upload <copy> --kind raw --project
    <folder> --server <cloud API>`), the same pipeline as Publish: resumable
    multipart, camera metadata from the M01.XML sidecar, a review copy. The
    queue is in `userData/offload/uploads.json` and survives quits and sleep.
    Before a job's clips upload, their SHA-256s from the offload manifest are
    looked up with `GET /api/files?sha256=…&role=source` (`kinema api`, 50
    per call): a clip the cloud already holds as a ready original is skipped.
    An older server or a failed lookup means every clip uploads.
  - Off in bench-hidden mode and with `KINEMA_DESKTOP_CARD_OFFLOAD=0`.
    `bun apps/desktop/scripts/offload-disk-image.ts` runs it end to end on an
    invisible disk image (`hdiutil attach -nobrowse`), no app launched.
- **Workspace rules.** `.kinema/workspace.json` (created with defaults, the
  only file written into a workspace) maps `raws/` to raw clips and `output/`
  to cuts. A trailing number in the stem is the version (`final_3`,
  `teaser_v2`), and a suffix after it is a variant (`final_3_steel_blue` →
  "Steel blue"). `naming.variantNames` overrides labels and
  `naming.pattern` replaces the rule. A file is indexed once its size has
  been stable for `stabilityMs` (2 s).
