# Local agent API

Run `pnpm editor:build` after installing the dependencies in the [README](../README.md). Finish owner setup once in the normal app. Stop that process before starting the same private database in control mode.

```sh
pnpm control start
```

This runs the host and job worker in the foreground on macOS or Linux. An agent can spawn `node scripts/editor/control.ts start` as a child, poll `node scripts/editor/control.ts status` for readiness, and send SIGTERM to that child to stop. Use the same working directory and KINEMA_DATA_DIR throughout. Normal startup leaves control disabled.

Only enable this for trusted local software. Processes running as the same OS user can read and modify editor data, access connected media and submit model work. The private socket lives at `.kinema/control.sock` with mode 0600. The host holds a one-day device session in memory, checks its authorization for every call and revokes it on shutdown. To revoke it immediately, use Settings → General → Signed-in devices → Local agent API. Restart in control mode to issue a fresh session. Remote databases and public listeners are unsupported.

## Hand a first cut to Kinema Agent

Connect ChatGPT in Settings → Connections and allow background processing. Upload footage into a project, then give Kinema Agent a brief.

```sh
pnpm -s control cut PROJECT 'Launch' 'Make a 45-second launch film with the countdown and score.' ./launch.mp4 launch-v1
```

This creates an empty 1080p24 sequence, queues a durable agent job, waits for publication and downloads the rendered MP4. Reuse the key to resume waiting after a client interruption. The destination must be new. For asynchronous control, POST `{"name":"Launch","brief":"Make a launch film","idempotencyKey":"launch-v1"}` to `/projects/PROJECT/sequences` and keep the returned sequence id and job.id. Poll the job for artifactUrl. An edit that needs clarification may have no published version.

The job captures the project's ready local originals at submission (up to 80). Kinema sends the connected model filenames, sampled frames and audio waveform images. Raw media stays local. Audio-only files over ten minutes are skipped. The model sees up to three frames per video and does not listen to sound. Identify soundtrack files and key audio cues in the brief. The agent decides shot selection, order, trims, timing, audio placement and gain. Kinema checks source fingerprints, inspected ranges, track conflicts and duration before rendering. Kinema records model usage without imposing per-edit or daily token quotas, turn counts or a job-wide model timeout. The connected provider’s usage and context limits still apply. Kinema stops repeated actions that make no progress.

## Edit from video comments

On a published standalone cut, the owner can select **Request edit** under an existing comment. Kinema seeks to its timecode and copies the text into an editable draft. Submit the draft to run it. For a new request, choose **Request edit** above the comment field at the playhead or with a range selected. **Ask** sends a question. **Comment** leaves an ordinary note. The agent replies in the original thread. **Open latest cut** takes you to the result.

Open **Activity** to follow the current stage, elapsed time, tool calls and results. Choose **Stop** to cancel. Earlier jobs show only the stages recorded at the time. The activity API excludes private model reasoning, prompts and footage.

A timecoded request includes the source frame and current graphic layout. The agent can inspect other frames, preview a design, adjust timing, mix audio and composite editable graphics. First cuts also support graphics. Use **Editor → New edit** with a sequence name and brief to start from all ready local files.

A `graphics` operation replaces the full list of up to 12 layers, ordered back to front. Each layer has `startFrame`, exclusive `endFrame`, `motion` (still, fade, rise, slide, reveal, orbit or drift) and up to 32 text, rectangle, line or ellipse elements. Positions use fractions of the frame from the top left. Text uses a baseline. A solid rectangle behind text can cover an existing title. MP4 includes the rendered graphics. OTIO keeps them in Kinema metadata.

For original motion design, request a custom scene in Comments. The agent can write JavaScript into a layer’s `program`, preview it at multiple frames, revise individual layers and save the exact preview. Programs use `motion: "still"` and can use an empty `elements` array. The program supplies the animation. Built-in motion effects apply at export and appear at rest in previews.

Each frame runs in a fresh QuickJS WebAssembly context without host APIs, file access or networking. The function body receives local `frame`, total `frames`, `fps`, `seconds` and normalized `t` from 0 to 1. Randomness resets each frame. Return an array of commands on a transparent 1920 × 1080 canvas. Kinema validates the geometry and rasterizes it locally. Programs have per-frame memory and execution safeguards.

| Command | Arguments in order |
| --- | --- |
| `rect` | x, y, width, height, fill, opacity |
| `circle` | x, y, radius, fill, opacity |
| `path` | SVG path data, fill, stroke, stroke width, opacity |
| `text` | text, x, baseline, size, fill, weight, anchor, letter spacing, opacity, font |
| `mesh` | vertices, faces, fill, opacity |

Paint accepts `#rrggbb`, `none` or `[x1,y1,x2,y2,color1,color2]`. Mesh vertices are [x,y,z] relative to frame center, with positive y down and positive z toward the camera at z = 1600. Faces contain zero-based vertex indices. The renderer projects, shades and depth-sorts each mesh. Use JavaScript to model the geometry and animate its vertices over time.

For API requests, GET `/projects/PROJECT/review?video=VIDEO` for the published revision and current video. POST to the sequence requests route with `reviewVideoId` and a frame range to create a note, or `origin` with the video, revision, comment and root comment IDs to use an existing thread. A retry with the same idempotency key reuses the request.

## Run an edit

Each CLI call prints JSON. Substitute actual IDs from the preceding response. Use a fresh idempotency key for each new action and reuse it only to retry that action. Source frames start at zero and end just before the out frame.

```sh
pnpm -s control status
pnpm -s control POST /projects '{"name":"Test shoot"}'
pnpm -s control upload PROJECT ./take.mp4
pnpm -s control POST /projects/PROJECT/sequences '{"name":"Opening","sourceRanges":[{"mediaId":"MEDIA","sourceInFrame":0,"sourceOutFrame":48}],"idempotencyKey":"opening-1"}'
pnpm -s control GET /sequences/SEQUENCE/jobs
pnpm -s control wait JOB
pnpm -s control GET /sequences/SEQUENCE/timeline
pnpm -s control ask SEQUENCE REVISION 'Which moments could make a stronger opening?' ask-1
pnpm -s control wait JOB
pnpm -s control edit SEQUENCE REVISION 'Shorten the opening shot by six frames.' trim-1
pnpm -s control wait JOB
pnpm -s control GET /sequences/SEQUENCE
pnpm -s control export SEQUENCE NEW_REVISION ./opening.mp4
```

Ask and edit use the connected ChatGPT account. Sign in and allow background processing in Settings → Connections first. The client verifies an untested model before submitting. Read the job state and sequence messages. A clarification or answer can leave the revision unchanged. Waiting times out after 900 seconds by default without cancelling the job. MP4 export checks preflight and refuses to overwrite an existing destination.

## Programmatic access

Import the named functions in [control.ts](../scripts/editor/control.ts) from Node 22.18 or later. The same HTTP routes work over the Unix socket. Send `X-Kinema-Control: 1` and omit Origin. The host supplies its internal session and CSRF proof. Browser requests still require normal authentication.

```sh
curl --unix-socket .kinema/control.sock -H 'X-Kinema-Control: 1' http://localhost/api/editor/projects
```

CLI paths omit `/api/editor`. Pass `-` as the POST body to read JSON from stdin. Use `download PATH FILE` for binary responses.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | /projects | List projects and sequences |
| GET | /projects/ID/media | List media, frame rates, fingerprints and streams |
| GET | /projects/ID/media/MEDIA/contact-sheet | Inspect a source |
| GET | /projects/ID/drive/files | List linked Drive files |
| GET | /sequences/ID | Read revisions, messages and jobs |
| GET | /sequences/ID/timeline?revision=REV | Read exact tracks, clip IDs, frame ranges and gains. Omit the query for the current cut |
| POST | /sequences/ID/edits | Submit expectedRevisionId, idempotencyKey and [operations](../shared/editor/schema.ts) |
| POST | /sequences/ID/sources | Append sourceRanges with expectedRevisionId and idempotencyKey |
| POST | /sequences/ID/requests | Submit ask, edit or discussion with text, expectedRevisionId and idempotencyKey |
| POST | /sequences/ID/restore | Restore revisionId with expectedRevisionId and idempotencyKey |
| GET | /jobs/ID | Inspect state and artifactUrl |
| GET | /jobs/ID/activity | Read the latest 200 steps and tool events |
| POST | /jobs/ID/cancel | Cancel a running job |
| POST | /jobs/ID/retry | Retry with a new idempotencyKey |
| POST | /sequences/ID/exports/preflight | Check revisionId and format (mp4, otio or portable) |
| POST | /sequences/ID/exports | Include preflightId, acceptedWarnings, fullOriginalConsent and idempotencyKey with the preflight inputs |
