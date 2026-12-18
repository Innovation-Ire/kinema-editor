# kinema for agents

`kinema` drives Kinema (a video review app) from a shell, over API v2.
Install it with `pnpm cli:install` (to `~/.local/bin/kinema`), or run
`bun apps/cli/kinema.ts` from the repo. `kinema help --json` returns the whole
command catalog; `kinema help <command>` has examples; `kinema help recipes`
has the workflows below.

## Server scope

The default app/service now runs locally without Mux or Cloudflare; see the
[root README](../../README.md). The command and API-key workflows below describe
a compatible legacy review server, not guaranteed standalone editor support.
The standalone browser authenticates with device sessions. Do not substitute a
setup token or device cookie for `KINEMA_API_KEY`, or assume its routes expose
the complete legacy API/MCP interface.

Select the intended compatible server explicitly with `--server` or
`KINEMA_SERVER`; a binary's compiled-in cloud origin is not the local host.
`--local` / `KINEMA_LOCAL=1` uses the older desktop review shell's discovery file,
not standalone editor authentication. Cloudflare Access is legacy opt-in only.
Do not upload local footage to a cloud service merely to make it reviewable.

## Auth

For a compatible review server, use an API key: `export KINEMA_API_KEY=knm_…`. The
server defaults to the deployment's API host, built into the binary
(`apps/cli/build.ts`: `KINEMA_API_SERVER`, else `API_ORIGIN` in `wrangler.deploy.jsonc`). A key stored with
`kinema login --key` (stdin or a hidden prompt, kept in the macOS Keychain)
works too; the env var wins. Never put a key in a command argument.

`kinema whoami --json` shows who you are and what the key may do: `user`,
`team`, `effectiveScopes` (the key's scopes limited by its user's role) and
`constraints` (folders, video kinds, IPs, rate limit). Check it before a long
job. The team is implicit; `--team` is ignored.

## JSON mode

Add `--json` to any command:

- stdout holds exactly one JSON document (`events tail`: one event per line,
  NDJSON). Logs and progress go to stderr.
- Errors are JSON on stdout too: `{"error": {"code", "message", "hint",
  "status", "exitCode", "requestId"?, "scope"?, "etag"?,
  "retryAfterSeconds"?}}`. Act on `hint`; quote `requestId` when reporting a
  server problem.
- Shapes are the API's own (`shared/contract.ts`, `shared/api.ts`): lists are
  `{data, nextCursor}` (`ls`, `find`, `comments`, `versions`, `link`, `keys
  list`, `webhooks list`); `ls <folder>` is `{folder}` with `path`,
  `children` and `videos` inline (`{data, truncated}`); `video` is `{video}`
  with `folder`, `versions` and `links`; edits return the resource
  (`{video}`, `{comment}`, `{folder}`); `rm` is `{type, ...DeleteResult}`;
  `upload`, `resume` and `status` are `{uploads: [...]}`.

Lists print one page. `--limit 1..200`, `--cursor <nextCursor>`, or `--all`
to read every page.

Exit codes:

| Code | Meaning | What to do |
|---|---|---|
| 0 | ok | |
| 1 | other error (network, 5xx, rate limit after retries) | retry later; `retryAfterSeconds` says when |
| 2 | usage, or input the server rejected | fix the arguments (`kinema help <command>`) |
| 3 | auth: no/bad/expired/revoked key, `insufficient_scope` (see `error.scope`), `outside_key_constraints`, `ip_not_allowed`, role | follow `hint`; don't retry unchanged |
| 4 | not found (also: outside the key's folders) | check the id (`kinema find`) |
| 5 | conflict; `precondition_failed` when `--if-match` was stale (`error.etag` is the current one) | re-read, decide, retry with the new etag |

429s and 5xx are retried automatically, honouring `Retry-After` up to 60 s.
Every POST, PATCH and PUT carries an `Idempotency-Key`, kept across retries,
so a retry never writes twice. Edits (`status-set`, `resolve`, `reopen`,
`pick`, `variant rename`, `mv`) take `--if-match <etag>`: read the thing,
decide, write only if nobody changed it meanwhile.

Times (`--at`, `--to`, `--in`, `--out`): seconds `83.5`, `m:ss` `1:23.5`,
`mm:ss:ff` `1:23:12` (frames at the video's frame rate), `hh:mm:ss:ff`
`1:01:23:12` or `hh:mm:ss.mmm` `00:01:23.500`. Three parts are always
`mm:ss:ff`, as the app shows them. Comment times
come back as `timestampSeconds`, and `range: {start, end}` for range notes.

## Versions and variants

A cut's versions form a stack (`stackId`). Each version can have variants
(`"Steel blue"`, `"Warm"`): alternative renders of the same version, one of
them `picked`. The stack's `isHead` video is the picked (else newest) variant
of its newest version. `kinema versions <id>` shows the lot.

## Recipes

Publish a new version of a cut, or a variant of one:

```sh
kinema upload cut_v4.mov --version-of vid_cut --json   # v4, same folder and title
kinema upload cut_v4_warm.mov --variant-of vid_v4 --variant "Warm" --json
kinema versions vid_cut --json | jq '.data[] | {versionNumber, pickedId, variants: [.variants[] | {id, variant}]}'
kinema pick vid_warm --json
kinema variant rename vid_warm "Warm grade" --json
```

Find a cut, read the open notes, reply at a note's time with a drawing,
resolve it:

```sh
id=$(kinema find "launch cut" --types videos --kind cut --json | jq -r '.data[0].id')
kinema comments "$id" --open --json | jq -r '.data[] | select(.parentId==null) | "\(.id) \(.timestampSeconds) \(.text)"'
kinema comment "$id" --reply-to cmt_123 "Fixed in v3" --json   # --at defaults to the note's time
kinema comment "$id" --at 0:12 --to 0:18 --annotation box.json "This span: tighten" --json
kinema resolve cmt_123 --json
kinema status-set "$id" rework --json
```

A drawing (`--annotation`, or `-` for stdin) is JSON checked against
`shared/annotations.ts` before it is sent: coordinates 0..1 across the
picture, e.g. `{"v":1,"shapes":[{"type":"rect","color":"red","width":0.004,"x":0.1,"y":0.1,"w":0.3,"h":0.2}]}`.
Shapes: `pen`, `arrow`, `line`, `rect`, `ellipse`, `text`, `highlight`.

Everything that needs you, across the team:

```sh
kinema comments --open --mentions-me --json
kinema comments --open --folder fld_123 --all --json      # that folder and below
kinema comments --stack vid_cut --json                     # every version of a cut
```

Look at a moment without downloading the video:

```sh
kinema frame "$id" --at 1:23 --out shot.jpg --json
kinema frames "$id" --count 12 --out sheet/ --json
kinema transcript "$id" --format text
```

Upload a folder of clips (review copies first, originals after; resumable):

```sh
folder=$(kinema mkdir "Day 2" --parent fld_123 --json | jq -r .folder.id)
kinema upload ~/Footage/Day2/*.MP4 --folder "$folder" --json   # {uploads: [{file, videoId, done, ...}]}
kinema resume --json                                           # after an interruption
kinema link add vid_cut $(kinema ls "$folder" --all --json | jq -r '.folder.videos.data[].id')
```

`upload` reads camera metadata from Sony's XML sidecar (`C0040M01.XML`)
and ffprobe's tags (a `tmcd` or Sony `rtmd` timecode, make/model, clip id,
UMID) and sends it as the files' `camera` (start timecode, rate, drop frame,
camera, reel, UMID), which conform maps and timeline imports match on; the
log prints one `camera <file>  TC …` line. Originals and review copies go up
in 5 to 32 MiB parts, 8 at a time, and the SHA-256 computed while reading
them is sent when each completes (`video.source.sha256`). To fill in footage
uploaded before that, `bun scripts/backfill-camera-metadata.ts --manifest
<file>` or `--root <dir> --folder <id>` (dry run unless `--apply`).

Small files and files already online:

```sh
kinema put still.mov --folder "$folder" --json          # up to 100 MiB, one request
kinema import "https://dl.example.com/A001.mov?sig=..." --folder "$folder" --json
```

Quality checks (loudness, colour tags, black, frozen and flash frames,
format, duration), each failing moment with a `startSeconds` to comment on:

```sh
kinema qc final_v4.mov --json            # local, before uploading; exit 1 on fail
kinema qc "$id" --json | jq '.report.checks[] | select(.status=="fail" or .status=="warn")'
kinema qc "$id" --run                    # new server run; then wait for video.qc.completed
```

`upload` runs the local check on a cut's original first and prints the
summary; it never blocks (`--no-qc` skips it).

Wait until a video is playable:

```sh
kinema events tail --types video.ready,video.failed --video "$vid" --count 1 --json
```

`events tail` reconnects with `Last-Event-ID` by itself; pass
`--after <eventId>` to replay from a known point, `--folder <id>` to watch a
folder and below. To check once instead, read
`kinema video "$vid" --json | jq -r .video.status` (`uploading`,
`processing`, `ready` or `failed`).

Pull selects from footage and hand an editor a stringout (`--in`/`--out`
take the same times as `--at`):

```sh
kinema find "Ryan at the carousel" --types frames,shots --kind raw --json \
  | jq -r '.data[] | "\(.videoId) \(.t) \(.end) \(.source) \(.score) \(.shotId)"'
sel=$(kinema selects add "$raw" --in 0:41.2 --out 0:58.9 --name "Carousel" --tag hero --json | jq -r .select.id)
so=$(kinema stringout new "Hero pulls" "$sel" --folder fld_123 --json | jq -r .stringout.id)
kinema stringout order "$so" sel_b "$sel"               # the complete new order
kinema stringout export "$so" --format edl -o pulls.edl # otio (default), edl, csv
kinema collection new "Raw to review" --smart '{"ancestor":"fld_123","kind":"raw","workflowStatus":"review"}' --json
kinema shots "$raw" --json; kinema shots tag sh_1 --video "$raw" --add hero --rm wide
kinema index "$raw" --json | jq .index.status             # --rebuild to queue a fresh index
```

Clips, timelines and the rest:

```sh
kinema clip "$id" --in 1:02 --out 1:10 -o pull.mp4                    # review MP4; waits, then saves
kinema clip "$raw" --in 600 --out 640 --source original -o take.mov   # the original's range, via ffmpeg
kinema timeline export vid_cut --format xmeml --status open -o notes.xml
kinema timeline import vid_cut edit.edl --dry-run --json | jq '.unmatched'
kinema inbox --json; kinema inbox --read n_1 n_2; kinema inbox --read-all
kinema react cmt_123 check; kinema react cmt_123 check --rm
kinema seen vid_cut --unseen --json
kinema storage --folder fld_123 --json | jq .storage.cost
kinema verify vid_raw --wait            # admins; exit 1 on a checksum mismatch
```

Shapes: `selects`, `stringout ls`, `collection ls|videos`, `shots`, `seen`
and `inbox` are lists (`inbox` adds `unreadCount`); writes return
`{select}`, `{stringout}`, `{collection}`, `{shot}`, `{index}`, `{job}`; `clip`
is `{clip}` (plus `path` and `bytes` once saved); `timeline import` is the
API's `{matched, unmatched, links, applied, warnings}`; exports with `-o` are
`{format, filename, path, bytes}`, without it `{format, filename, content}`.
In `clip` and `selects`, `--out` is the out point (`clip` saves to `-o`); in
`inbox`, `--all` means read ones too. `selects rm` needs `--yes` when the
select is in a stringout.

Delete carefully: `kinema rm <id> --dry-run` says what would go (folders,
videos, comments, files, bytes); `rm` without `--yes` does the same and exits
2. `--all-versions` deletes a video's whole stack.

Many small calls: `kinema batch requests.json` runs up to 50 API requests in
one round trip (each still counts toward the rate limit). The file is an
array of `{method, path, body?, ifMatch?, idempotencyKey?}` with paths
relative to `/api`; the exit code is the first failure's.

```sh
jq -n '[ "vid_1","vid_2" ][] | {method:"PATCH", path:"/videos/\(.)", body:{workflowStatus:"done"}}' | jq -s . | kinema batch - --json
```

Anything without a command:

```sh
kinema api GET /videos/vid_123/storyboard
kinema api PATCH /videos/vid_123 --data '{"title":"Final"}'
```

MCP instead of the shell: `kinema mcp-config` prints the `claude mcp add`
line (it reads `$KINEMA_API_KEY`; the secret is left out unless
`--include-secret`).

## Keys for other agents

Give each agent its own narrow key, and revoke it when the job is done:

```sh
kinema keys create --name review-bot --preset reviewer --folder fld_123 --expires-days 7 --json | jq -r .secret
kinema keys revoke <keyId>
```

Presets: `read-only`, `reviewer`, `uploader`, `editor`, `full`; or list
`--scopes`. Also `--kind cut|raw`, `--ip <cidr>`, `--rate-limit <per minute>`,
`--expires-days n|never`. A key can't create a key broader than itself.
