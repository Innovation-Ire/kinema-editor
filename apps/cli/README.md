# kinema (CLI)

Kinema from the shell, over API v2: browse and search folders, read and post
review comments at timecodes (ranges and drawings too), set review status,
publish versions and variants of cuts, organise, pull frames, transcripts and
files, follow live events, manage API keys and webhooks, batch API calls, and
upload footage from a Mac (a review copy first, then the original,
resumably). Every command has `--json` for scripts and agents; see
[AGENTS.md](AGENTS.md).


## Local and legacy servers

The default app/service runs locally without Mux or Cloudflare; start it using
[the root README](../../README.md). The standalone browser uses device sessions; do not assume that the legacy
CLI API-key/MCP surface is implemented by every local host route. The CLI
commands below target a compatible review API. Always select that server
explicitly with `--server`; do not assume a binary's compiled-in server is local. `--local` discovery reads the older desktop
review shell's `local.json`; it is not the standalone editor's device session.
Cloudflare Access, cloud publishing and provider-specific operations described
below are optional legacy integrations, not requirements for local use. Online
model/Drive behavior belongs to the host connectors, not an offline CLI fallback.

## Install

Download the [latest CLI release](https://github.com/usehoplite/kinema/releases/latest) for macOS or Linux.
Choose `arm64` for Apple silicon or ARM Linux, and `x64` for Intel Macs or x86-64 Linux.
Verify the archive against `SHA256SUMS`, extract it, and put `kinema` on your PATH.
On Linux, use `kinema upload --no-proxy` to upload originals. Local proxy encoding requires macOS VideoToolbox.

To build from source on Apple silicon:

```sh
pnpm cli:install      # builds dist/cli/kinema and copies it to ~/.local/bin/kinema
kinema --version
```

`pnpm cli:build` only builds `dist/cli/kinema`: one self-contained arm64 macOS
executable (`bun build --compile`, Bun runtime included) that runs from any
directory. It ignores `.env` and `bunfig.toml` in the directory it runs in.
If `~/.local/bin` is not on your PATH, the install prints the line to add.
From a checkout you can also run `pnpm kinema <command>` or
`bun apps/cli/kinema.ts <command>`.

Uploading needs `ffmpeg`/`ffprobe` (`brew install ffmpeg`) for the review
copy. Optional legacy Cloudflare Access sign-in needs `cloudflared` (`brew install
cloudflared`); API keys need nothing extra.

## Sign-in

Credentials, in priority order:

1. `KINEMA_API_KEY` in the environment;
2. a key stored by `kinema login --key`, in the macOS Keychain (service
   `kinema`, account = the server; elsewhere `~/.kinema/credentials.json`,
   mode 600);
3. Cloudflare Access through `cloudflared` (below).

With an API key the server defaults to the public API host built into the
binary (`KINEMA_API_SERVER` or the deployment's `API_ORIGIN` at build time; no
Access), and requests carry
`Authorization: Bearer knm_…`. `--server` or `KINEMA_SERVER`
picks another one.

```sh
pbpaste | kinema login --key     # or run it bare: it prompts without echo
kinema whoami                    # user, team, key, effective scopes and limits
kinema logout                    # removes the stored key
```

The key is read from stdin or a hidden prompt, never from an argument, so it
stays out of shell history; it is checked against the server before it is
stored, and handed to `security` on stdin, so it never appears in `ps`.
Create keys in the web app or with `kinema keys create` (below).

Cloudflare Access: `kinema login --server <url>` saves the server to
`~/.kinema/config.json` and runs `cloudflared access login <server>`, which
signs you in through the browser and stores a token. Each run reads the token
with `cloudflared access token -app=<server>` and sends it as the
`cf-access-token` header. If the token expires mid-run, the CLI opens the
browser to sign in again (when run from a terminal). A `localhost` server gets
no token; the Worker uses its dev identity. Run from a checkout with nothing
configured, the CLI talks to `http://localhost:5296`; the installed binary
instead says it isn't signed in.

A server with Kinema's own sign-in (`AUTH_MODE=builtin`, the self-hosting
default; see docs/deploy.md) has no Access: create a key in the web app
(Settings → API keys) and store it with
`kinema login --key --server <url>`. The CLI asks the server's
`GET /auth/config` which mode it runs, so `kinema login --server <url>` and
an expired session say that instead of reaching for `cloudflared`.

## Commands

`kinema help` lists them all; `kinema help <command>` shows options and
examples.

```sh
kinema ls [folderId]                         kinema find <query> [--types videos,comments]
kinema video <videoId>                       kinema versions <videoId>
kinema comments <videoId> [--open]
kinema comments [--open] [--mentions-me] [--folder <id>] [--stack <videoId>]
kinema comment <videoId> --at <time> [--to <time>] [--annotation file.json] "text"
kinema comment <videoId> --reply-to <commentId> "text"
kinema resolve <commentId>                   kinema reopen <commentId>
kinema status-set <videoId> review|rework|done
kinema pick <videoId>                        kinema variant rename <videoId> "<name>"
kinema mkdir <name> [--parent <folderId>]    kinema mv <id> --to <folderId|root>
kinema rm <id> --dry-run                     kinema rm <id> [--all-versions] --yes
kinema link add|rm|set <cutId> <rawId...>
kinema frame <videoId> --at <time> [--out file.jpg]
kinema frames <videoId> [--count 12] [--out dir/]
kinema transcript <videoId> [--format text|vtt|json]
kinema download <videoId> [--role source|proxy] [--out path]
kinema qc <file> [--kind cut|raw]           kinema qc <videoId> [--run]
kinema events tail [--types a,b] [--after <id>] [--video <id>] [--folder <id>] [--count n]
kinema keys list|create|rotate|revoke        kinema webhooks list|create|delete|test
kinema api <METHOD> <path> [--data json|@file|@-]
kinema batch <file.json|-> [--stop-on-error]
kinema mcp-config [--include-secret]         kinema version
kinema upload <file...> --folder <folderId> [options]
kinema upload <file> --version-of <videoId> [--variant "<name>"]
kinema upload <file> --variant-of <videoId> --variant "<name>"
kinema put <file> (--video <id> | --folder <id> ...)
kinema import <https-url> (--folder <id> ... | --video <id>)
kinema resume [file...] [--force-lut [--lut f]] [--server <url>]
kinema status                                kinema lut [set <file.cube>]
kinema find <query> --types frames,speech,shots    # timed hits: video t–end source score
kinema selects [ls] [--video|--stack|--folder <id>] [--tag a,b] [--color c] [--mine]
kinema selects add <videoId> --in <time> --out <time> [--name n] [--tag a,b] [--color c] [--note t]
kinema selects rm <selectId> [--yes]         kinema selects tag <selectId> [tag...] [--rm t]
kinema stringout [ls]|show|new|add|order ... kinema stringout export <id> --format otio|edl|csv [-o f]
kinema collection [ls]|videos <id>           kinema collection add|rm <id> <videoId...>
kinema collection new "<name>" --smart '<GET /videos query as JSON>' | --manual [videoId...]
kinema shots <videoId>                       kinema shots tag <shotId> --video <id> --add a --rm b
kinema index <videoId> [--rebuild]
kinema clip <videoId> --in <t> --out <t> [--source review|original] [-o file] [--wait]
kinema timeline export <videoId> --format otio|edl|fcpxml|xmeml|csv [--status open] [-o file]
kinema timeline import <cutId> <file.otio|.edl> [--mode add|replace] [--dry-run]
kinema inbox [--all] | --read <id...> | --read-all
kinema react <commentId> <emoji> [--rm]      kinema seen <videoId> [--unseen]
kinema storage [--folder <id>]               kinema verify <videoId> [--role source|proxy] [--wait]
```

`kinema help recipes` prints worked examples: publish a new version or a
variant, reply to notes at a timestamp with a drawing, wait for
`video.ready`, pull selects into a stringout for an editor, send notes to an
NLE and link a cut from its edit, catch up on the inbox, smart collections and
storage cost.

Times for `--at`, `--to`, `--in` and `--out`, and timecodes the API accepts:
seconds (`83.5`), `m:ss` (`1:23.5`), `mm:ss:ff` (`1:23:12`, frames at the
video's frame rate), `hh:mm:ss:ff` (`1:01:23:12`) or `hh:mm:ss.mmm`
(`00:01:23.500`). Three parts are always `mm:ss:ff`, as the app shows them.

In `clip` and `selects`, `--out` is the out point, so `clip` saves to
`-o`/`--output`. `clip` without `-o` or `--wait` only prints the clip; with
either it waits for a review MP4 and downloads it, or copies an original's
range with the local `ffmpeg` (stream copy). `timeline export` and `stringout
export` write `-o <file>` or stdout. In `inbox`, `--all` means read ones too
(page with `--limit`/`--cursor`). `shots tag` needs `--video`: the API has no
lookup of one shot by id. `selects tag`, `shots tag` and `stringout order`
are conditional on what they read (exit 5 if it changed meanwhile).

`download` writes `<file>.part` and renames it when complete; running it again
resumes with an HTTP Range request. `events tail` follows
`/api/events/stream` (server-sent events) and reconnects with `Last-Event-ID`.
`keys create` and `webhooks create` print their secret once. `mcp-config`
prints the `claude mcp add` line and an `.mcp.json` entry for the MCP server
at `/mcp`, referring to `$KINEMA_API_KEY` unless `--include-secret`.

Global flags: `--json`, `--server <url>`. `--team` is accepted and ignored
(API v2 has one team per caller). List commands (`ls`, `find`, `comments`,
`keys list`, `webhooks list`) print one page (`{ "data": [...], "nextCursor"
}` in JSON); `--limit 1..200`, `--cursor <nextCursor>`, or `--all` for every
page.

Writes: every POST, PATCH and PUT carries an `Idempotency-Key`, kept across
the CLI's own retries, so a retry never writes twice. Edits take `--if-match
<etag>` (the `etag` of `kinema video --json` or a comment) and fail with exit
5 and the current etag if the thing changed since you read it. Errors print
the server's `hint` and `requestId`.

Exit codes: 0 ok, 1 other error, 2 usage (or input the server rejected), 3
auth (not signed in, bad/expired/revoked key, missing scope, outside the key's
limits, role), 4 not found, 5 conflict (including a stale `--if-match`).

## Uploading

```sh
kinema upload <file...> --folder <folderId> [options]
kinema upload <file> --version-of <videoId> [--variant "<name>"]
kinema upload <file> --variant-of <videoId> --variant "<name>"
kinema resume [file...] [--force-lut [--lut <file.cube>]] [--server <url>]
kinema status
kinema lut [set <file.cube>]
```

Upload options:

| Flag | Default | |
|---|---|---|
| `--folder <id>` | required for a new video | Folder to upload into (`--project` still works and warns) |
| `--kind raw\|cut` | `raw` | |
| `--tier 1080p\|2160p` | `1080p` for raw, `2160p` for cuts; a version or variant keeps its stack's | Mux `max_resolution_tier` |
| `--title <text>` | file name; for a version or variant, the base video's title | Single file only |
| `--version-of <videoId>` | | A new version of that cut, in its folder |
| `--variant-of <videoId>` | | Another variant of that cut's version (needs `--variant`) |
| `--variant <name>` | | The variant's name, e.g. `"Steel blue"` |
| `--lut <file.cube>` | the default LUT | Applied to the review copy of log footage |
| `--force-lut` | | Apply `--lut` even when the clip isn't detected as log (no camera sidecar) |
| `--no-lut` | | No LUT, not even the default |
| `--no-proxy` | | Upload only the original |
| `--no-qc` | | Skip the QC pre-flight |
| `--server <url>` | see Sign-in | |

Uploads work with either kind of sign-in (an API key needs `uploads:write`
and `videos:write`). With several files, the review copies of all of them go
first, then the originals. The whole run is wrapped in `caffeinate -i` so the
Mac does not idle-sleep.

Files that fit in one 5 MiB part go in one request (`PUT
/videos/:id/files/:role`, with their SHA-256, which Kinema checks); anything
bigger, review copies included, goes in resumable multipart parts sent 8 at
a time (see Resuming), with the SHA-256 computed while the parts are read and
sent when the upload completes. `kinema put <file>` (up to 100 MiB) does just
the single request, with no review copy and no state file.

Camera metadata goes with both files of a clip (`camera` on the upload's
start and completion; after a single PUT, `PATCH /videos/:id/files/:role`,
which needs `videos:write`), so a conform map has the source timecode as soon
as the review copy is up. It comes from Sony's sidecar (`C0040M01.XML`:
`LtcChangeTable` start timecode and rate, `Device` make/model/serial, lens,
`TargetMaterial` UMID, duration, gamma/gamut) and from ffprobe's tags, which
fill what the sidecar lacks or stand in for it: the `timecode` tag of a
`tmcd` track (QuickTime, ProRes, Blackmagic Camera) or of Sony's `rtmd`
stream (`;` before the frames means drop frame), the frame rate,
`com.apple.quicktime.make`/`model`, `com.apple.proapps.clipID`, `reel_name`
and an MXF `material_package_umid`. Reel and clip name are the camera's clip
name (the file name without extension). The upload log shows what it found,
e.g. `camera C0040.MP4  TC 00:18:40:00 @ 24, Sony ILME-FX3A, #00000001, reel
C0040, UMID (C0040M01.XML + ffprobe)`. A file with neither (a re-muxed copy,
most exports) is sent without. Footage uploaded before this:
`scripts/backfill-camera-metadata.ts`. `kinema import <url>`
has Kinema fetch a file from an https URL itself; follow it with `kinema
events tail --types video.ready,video.failed --video <id> --count 1`.

Before a cut's original goes up, the CLI runs the server's quality checks on
it locally (`apps/cli/lib/qc.ts`: same ffmpeg commands and judging as the QC
container, with the team's profile from `GET /qc/profile`) and prints the
summary: loudness and true peak, colour tags, black, frozen and flash frames,
format, duration. It is advisory and never blocks the upload; `--no-qc`
skips it. `kinema qc <file>` runs it on its own; `kinema qc <videoId>` shows
the server's report.

The video is created with an `Idempotency-Key` saved in the state file first,
so a run that dies between creating the video and saving its id gets the same
video back next time rather than a duplicate.

## Review copy

`ffmpeg -hwaccel videotoolbox`, scaled to 1080p (never upscaled), `yuv420p`,
`h264_videotoolbox` High at 6.5 Mbps with a 7.8 Mbps one-second cap, 2-second
GOPs and no B-frames (closed GOPs), BT.709 limited range, AAC 192k stereo,
`+faststart`, and the camera's start timecode as a `tmcd` track (`-timecode`),
so the copy relinks to the original by timecode. That is inside Mux's standard input for 1080p (8-bit 4:2:0,
closed GOP, at most 8 Mbps average, keyframes at most 20 s apart), so Mux
processes it quickly.

Log footage is detected from ffprobe's `color_transfer` or Sony's sidecar
(`C0040M01.XML`, `CaptureGammaEquation`, e.g. `s-log3-cine`). The LUT for its
review copy, applied in RGB after the resize:

1. `--lut <file.cube>` if given (`--no-lut` applies none);
2. for an S-Gamut3 clip (sidecar `CaptureColorPrimaries` is `s-gamut3`, not
   `s-gamut3-cine`), `~/.kinema/luts/SL3SG3tos709.cube` if it is there;
3. otherwise the default LUT.

Without any, the CLI warns that the copy will look flat and names the LUT the
camera suggests. Footage that is not log never gets a LUT.

Set the default once per Mac with Sony's s709 LUTs: `kinema lut set` copies
the cube into `~/.kinema/luts/` and records it in `~/.kinema/config.json`;
`kinema lut` shows it. FX3 footage is S-Log3/S-Gamut3.Cine, so:

```sh
kinema lut set SL3SG3tos709.cube     # optional: installs the S-Gamut3 LUT for step 2
kinema lut set SL3SG3Ctos709.cube    # the default (set last)
```

Copies are cached in `~/Library/Caches/kinema/`, keyed by the source's path,
size and mtime, the LUT (path, size and mtime) and the settings version, so a
copy with the default LUT, another LUT or `--no-lut` is each made separately. A copy is deleted once both
files of its video are uploaded.

Measured on an M4 Pro: `C0040.MP4` (6.3 GB, 3.5 min, 4K H.264 4:2:2 10-bit
S-Log3) to a 148 MB copy at 5.6 Mbps in 60 s (3.6x realtime); 66 s with a LUT.

## Resuming

State lives in `~/.kinema/uploads/<id>.json`, one file per source file (keyed
by path, size and mtime), rewritten after every part: video id, and for each
of `proxy` and `source` the multipart `key`, `uploadId` (R2's multipart upload
id, which API v2 addresses as `/uploads/:uploadId`), part size and ETags, and
the SHA-256 checkpoint (`hash`: the hash state after parts 1..`through`; then
`sha256`). The format is the 0.2 CLI's plus optional fields, so `kinema
resume` continues uploads that the 0.2 CLI started (those complete without a
`sha256`: hashing the parts already sent would mean reading them again), and
older CLIs ignore the new fields. `kinema resume`, or running the same `upload` again,
continues from there. On resume the CLI asks the server for its parts (`GET
/uploads/:uploadId/parts`) and trusts that list: parts the server has but the
state missed are kept, parts it lacks or holds with the wrong size are
uploaded again. A state that lost its upload record picks up the upload the
server still has in progress (`GET /videos/:id/files`) instead of starting a
new one. If the server no longer has the upload (it fails uploads with no
activity for 24 hours), or the review copy was rebuilt, that file starts over;
if the server already has the finished file, it is marked done. If the
original changed, the CLI stops and asks you to remove the state file.

The CLI picks the part size and sends it as `partSizeBytes` when the upload
starts: the file's size / 1000, rounded up to a MiB, between 8 and 32 MiB (a
148 MB review copy is 18 parts, the 6.3 GB `C0040.MP4` 753, a 60 GB clip
1,789 of 32 MiB); a file of fewer than 8 such parts is split 8 ways instead,
down to R2's 5 MiB minimum (a 20 MB review copy is 4 parts), so every
connection gets a part; never more than 10,000 parts; a server that predates
`partSizeBytes` answers with its own 64 MiB and the CLI follows that. One
connection gets a small share of a busy link, so parts go up 8 at a time
(measured on a link shared with a 300 GB upload: one stream 2.8 Mbps, eight
10–13 Mbps). One reader takes the parts
in order, hashes each and hands it to a free slot, so the file is read once
and at most 9 parts are in memory (288 MiB at 32 MiB parts); a retry re-sends
the bytes it holds. Part URLs are signed in batches of 50, with up to 8
attempts per part and exponential backoff. A URL is re-signed after 20
minutes or on a 403. On resume, parts past the hash checkpoint that already
reached the server (a crash between a part landing and the state being
saved: at most 8) are read again to hash, not sent.

## Development

```sh
bun test apps/cli
pnpm exec tsc -p tsconfig.node.json --noEmit
pnpm exec biome check apps/cli
```

Tests run against an in-memory fake of the Worker (`apps/cli/test/fake-server.ts`);
the end-to-end tests (`apps/cli/kinema.test.ts`) run the CLI as a subprocess
against it. `KINEMA_HOME` and `KINEMA_CACHE` override `~/.kinema` and the
proxy cache; `KINEMA_KEYSTORE=file` uses the credentials file instead of the
Keychain. Bump `VERSION` in `apps/cli/lib/version.ts` with user-visible changes.
