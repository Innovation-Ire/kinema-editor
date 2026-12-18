# Building Kinema Editor on Kinema

[Product plan](standalone-editor.md) · [Current architecture](../ARCHITECTURE.md) · Baseline `usehoplite/kinema` at `b09c795`

> Historical baseline specification: the requirements below are preserved.
> Descriptions of the old development command refer to the baseline, not today's
> default local startup. Use the [README](../README.md) and
> [hosting guide](editor-hosting.md) for current commands, and the
> [acceptance ledger](editor-acceptance.md) for implementation evidence.

This is a build specification. The paths in the tables point to existing code. New operations, tables and packages below are proposals. No standalone server, editing runtime or new export format has shipped.

**The first release is complete when one owner can let the agent choose local or linked Google Drive footage, direct an edit in Kinema, revise it from another device and finish it in Resolve.** Closing the requesting client must leave the host working. The same saved revision must produce a watchable MP4 and an editable sequence. No external editing app is required to make or render the cut in Kinema.

## What changes in the architecture

Keep the React review interface, Hono routes, operation registry, source metadata, version stacks and threaded discussion. Add one project service that owns edit decisions. The Mac app can start that service or join an existing one. Linux runs it without Electron. A browser joins over HTTPS.

```mermaid
flowchart TD
    Mac[Mac app] --> Host[Kinema host on Mac or Linux]
    Web[Web browser] --> Host
    Host --> DB[(PostgreSQL)]
    Host --> Media[Originals and derived files on disk]
    Host --> Agent[Agent requests and project tools]
    Agent --> Search[Search and inspect authorized footage]
    Search --> Drive[Linked Google Drive folder]
    Search --> Media
    Agent --> Model[Hosted model via owner sign-in]
    Agent --> Sequence[Immutable sequence revision]
    Sequence --> Render[FFmpeg preview and MP4]
    Sequence --> Export[Editable timeline and media references]
    Render --> Review[Kinema cut version and thread reply]
    Export --> NLE[Resolve or compatible editor]
```

**Design constraint.** Save the edit decisions before rendering. If the agent only delivers an MP4, Kinema cannot recover the source takes, unused frames or separately adjustable audio. The preview, final render and timeline writers must all read the same revision.

## 1. Extract the host and package the clients

| Start from | Work to do |
| --- | --- |
| [Desktop host](../apps/desktop/src/host/host.ts), [Electron launcher](../apps/desktop/src/main/host-process.ts), [local server](../apps/desktop/src/host/server.ts) | Extract service startup, media roots, jobs and shutdown into a headless Node entry point. Keep Electron window control, file selection and IPC in the Mac shell. Replace the single-user desktop bootstrap on the remote path with authenticated Kinema sessions. |
| [Worker app](../apps/worker/app.ts), [worker entry](../apps/worker/index.ts), [local bindings](../apps/desktop/src/host/env.ts) | Mount the existing Hono handlers. Supply durable jobs, event delivery and rate limits on the host. Inventory queue consumers, cron sweeps and Cloudflare imports before enabling routes. Disable unsupported indexing, cloud publishing, R2 billing and container actions in standalone mode. |
| [Vite build](../vite.config.ts), [Wrangler bindings](../wrangler.jsonc), [desktop origins](../apps/desktop/src/shared/origins.ts) | Build and serve the React assets without a running Vite server or remote bindings. Keep the Cloudflare deployment separate. The current development command attempts a remote Vectorize connection and can fail when `kinema-media` is absent. |
| [Sign-in](../apps/worker/signin/), [desktop window](../apps/desktop/src/main/window.ts), [local queries](../apps/web/src/lib/queries/local.ts) | Add **Host on this Mac** and **Connect to server**. Use one session per device. Partition client caches by host and identity. Keep remote content isolated from the privileged desktop bridge. Never send local agent bearer keys to a browser. |
| [Rooms](../apps/worker/rooms/), [browser subscriptions](../apps/web/src/lib/realtime/) | Preserve independent playback positions. Notify clients about comments, job state and new versions. Recover missed changes from persisted events after reconnecting. |

On Mac, package the UI, host, PostgreSQL runtime and required media tools together. Define first launch, upgrades, sleep, quit and recovery. Closing a window may leave hosting active. Quitting the host must say that remote sessions will disconnect. Joining an existing host starts no local database. On Linux, supply a service installation with a restricted OS user, persistent data directory, configured media roots, database connection, restart policy, health check and backup instructions. Verify software encoding without Apple hardware.

Default to local access. For remote access configure a trusted HTTPS origin through a reverse proxy or tunnel. Support streaming responses, byte ranges, uploads and WebSocket upgrades. Enforce secure sessions, CSRF tokens, origin checks, CSP, HSTS and rate limits. Keep PostgreSQL, owner filesystem controls and model credentials private. A project URL grants no access on its own.

**Exit check.** Start both host types without Cloudflare, Mux or model credentials. Sign in from a second computer, restart the host and reopen the same project. Verify that revoking one device blocks further requests and live updates from it.

## 2. Port persistence and media ingestion

Use PostgreSQL across both hosts. The application uses a PostgreSQL driver. Use `psql` for operating and inspecting the database. Keep media bytes on disk.

| Current dependency | Required migration |
| --- | --- |
| [Drizzle client](../apps/worker/db/client.ts), [schema](../apps/worker/db/schema.ts), [auth adapter](../apps/worker/signin/better-auth.ts), [migration config](../drizzle.config.ts) | Create a PostgreSQL schema and migration history. Port the auth tables, IDs, JSON fields, booleans, timestamps, large byte counts, indexes and uniqueness constraints. Keep the existing D1 migrations intact. |
| [Batch reads](../apps/worker/db/wave.ts), [stack selection](../apps/worker/api/video-store.ts), [version writes](../apps/worker/api/versions.ts) | Replace D1 batch semantics with explicit transactions where writes must be atomic. Audit SQLite-specific SQL such as `rowid` ordering and JSON functions. Add a deterministic tie breaker and serialize version allocation per stack. |
| [Desktop database](../apps/desktop/src/host/d1.ts), [object metadata](../apps/desktop/src/host/r2-store.ts), [media assets](../apps/desktop/src/host/mux/store.ts), [file index](../apps/desktop/src/host/watcher/index-store.ts) | Move all four stores to PostgreSQL. Reuse file streaming, probing and change detection. Avoid a hidden SQLite dependency in upload resume or playback. |

Start with a clean installation. Before importing an existing library, back up database and media together. Preserve video, stack, comment and file identities. Check file counts, hashes, reply parents and source availability before switching over. Keep the old library recoverable. A remote bucket import needs a separate media transfer. The code review did not establish that an existing library needs migrating.

Reuse the [watcher](../apps/desktop/src/host/watcher/), [media probe](../apps/desktop/src/host/mux/media.ts), [streaming code](../apps/desktop/src/host/mux/stream.ts) and [camera metadata](../shared/camera.ts). Index in place under approved host roots. For a Mac sending footage to Linux, support resumable transfer with size, type, signature and checksum validation. Resolve symlinks before checking root containment. Use stable media IDs and distinguish originals, proxies, previews and exports. Detect changed or missing media and require verified relinking before rendering from originals.

Replace assumptions in [provider selection](../apps/worker/video/select.ts), [playback sessions](../apps/worker/api/playback.ts) and the [player](../apps/web/src/components/molecules/player/player-surface.tsx) with authenticated host URLs for playback, thumbnails, captions and scrubbing. Serve browser-compatible streams and seekable MP4. Remove reliance on Electron-only URLs and external Mux hosts from this path.

**Exit check.** A Linux-hosted clip plays and seeks on both clients after restart. A disconnected drive reports missing footage. Reconnecting the correct file restores playback. A different file with the same name cannot silently replace it.

## 3. Make the sequence the source of truth

Kinema calls a library folder a project in its database. Keep that mapping. A folder can contain several editable sequences. Use [selects and stringouts](../apps/worker/db/schema/selects.ts) as starting material. Snapshot the chosen ranges so editing or deleting a select later cannot rewrite an existing sequence.

| Proposed record | Minimum information and rules |
| --- | --- |
| Sequence | Folder, name, output dimensions, rational frame rate, start timecode, audio sample rate, associated cut stack and current revision ID. |
| Revision | Immutable ID, parent, author, request ID, ordered tracks and clip placements, edit operations and resulting review video ID. Keep the candidate private until validated. |
| Clip placement | Stable occurrence ID, media ID and fingerprint, source stream, source in and exclusive out, timeline start and duration, track, linked audio group and gain. Repeated uses of one file have distinct occurrence IDs. |
| Conversation and request | Project chat or source comment ID, requester, action, original revision and range, target revision, follow-up request ID, idempotency key, state, timestamps and result. |
| Job and artifact | Request, revision, render or export profile, claimed worker, lease expiry, progress, attempt, cancellation, output reference, validation result and error. |

Support one primary picture track, linked source audio and an independent audio track in the first release. Define insert, split, trim, move, remove, adjust gain and restore operations. Make the choice between closing a gap and preserving it explicit. Keep audio synchronized when moving or trimming linked material. Reject out-of-range edits, invalid IDs, unintended overlaps and unsupported effects before starting a render.

Use integer positions and rational rates, with explicit conversion between source frames, timeline frames and audio samples. Read embedded source timecode separately from elapsed file time. Preserve drop-frame display metadata. For variable-frame-rate footage, retain a timestamp mapping to the original or flag the source as unsuitable for accurate interchange. Derive durations from boundaries to avoid accumulating rounding errors. Reuse [timecode utilities](../shared/timecode.ts).

**Exit check.** Assemble A–B–A with two different trims from A, leave a gap and add music spanning both cuts. Reopen, shorten the second A, undo and verify the first A and original files are unchanged.

## 4. Connect chat, comment threads and agent tools

Add an agent conversation beside the existing player and actions on [comment rows](../apps/web/src/components/molecules/review/comment-row.tsx). Reuse [video page state](../apps/web/src/components/video/video-page.tsx), [comment queries](../apps/web/src/lib/queries/comments.ts) and [thread handling](../apps/worker/api/comments.ts). Show the selected revision, range, active request, cancellation, resulting comparison and undo. Ordinary comments never start inference. **Ask** is read-only. **Request edit** allows the agent to execute a validated edit without a second approval.

Use [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) once on the owner's host. Verify account-specific [model access](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) with an actual turn before promising Astra High. Test renewal and revocation on Mac and [headless Linux](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms). Record explicit permission for background work. Keep the active session in protected host storage. A project URL, session cookie and model authorization each serve a separate purpose.

The host owns the conversation and tool loop. Reuse the inspection logic behind [watch_video and comment_context](../apps/worker/mcp/agent-tools.ts). Scope context to the requested media, conversation, revision, ranges, annotations and recent changes. Extract stills and audio measurements locally and use [local transcription](../apps/desktop/src/host/mux/whisper.ts) when installed. Follow the [plan input limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations). If evidence is insufficient, ask for a range or clarification. Avoid exposing a shell, unrestricted API access, filesystem paths or model-generated FFmpeg arguments.

Register new contracts through [shared operations](../shared/operations.ts), [authorization](../apps/worker/api/enforce.ts) and [Hono routes](../apps/worker/app.ts). Proposed operations are grouped below. Keep agent-only mutations internal to the trusted host. The registry also drives MCP, so review external tool exposure explicitly.

| Surface | Proposed behavior |
| --- | --- |
| Sequence | Create from media or a stringout, read revision history, compare, restore and resolve the current preview. |
| Conversation | Submit a question, edit or follow-up with the expected revision, optional comment ID, range and request key. Return a durable request ID immediately. |
| Jobs | Read status, cancel, retry and fetch authorized results from either client. A retry of the same submission returns the existing job. |
| Export | Select a revision, output format and media policy. Return compatibility warnings and size estimates before creating the artifact. |
| Internal agent tools | Inspect approved local and linked footage, select ranges, import verified originals, propose a bounded edit batch, validate, render and report. Check owner identity and permissions on every operation. |

For a thread request, write the agent reply using the original video's ID and the originating `parentId`. Store the new revision and seek target separately as a link. Kinema requires parent and reply to belong to the same video. A follow-up can target the new cut even though the thread belongs to the old one. If its range no longer maps unambiguously, ask which occurrence to change. Give the agent a recognizable, non-login identity and preserve the requesting owner separately for audit.

**Exit check.** Ask a question from one thread and request an edit from another. Close both clients. Reconnect from a second computer and verify one correct reply per request, one new cut, and no edit from the question or an agent's own reply.

## 5. Render, publish and recover

1. Claim the next eligible edit for a sequence in a short PostgreSQL transaction. Deduplicate client retries. Recheck permissions and the expected revision. Map stale ranges by occurrence ID and source frames or request clarification.
2. Find and import any needed footage within the project's sourcing permissions. Persist the candidate sequence. Resolve media IDs and verify their fingerprints. Compile bounded FFmpeg arguments from the sequence. Run outside a database transaction, with progress, cancellation, a concurrency limit and a temporary output.
3. Probe and decode the result. Check dimensions, expected duration, audio presence, sync and frames on both sides of cuts. Move a verified file into an immutable revision directory before publishing its reference.
4. Lock the sequence and confirm its head, authorization and cancellation state again. In one transaction insert the ready Kinema cut version, source links, updated stack head, revision pointer, result reply and durable event. Notify clients after commit. Never show an in-progress candidate as the latest playable cut.
5. On a crash, recover expired claims. Reuse verified artifacts when possible. Reconcile files left behind by a failed commit. If publication succeeded but notification failed, replay the event without reapplying the edit. Keep the prior version playable on failure. Restore creates a new revision.

**Exit check.** Interrupt rendering and publication separately. Resubmit a request and issue a conflicting edit from another device. Verify no duplicate replies, overwritten revisions or broken current previews. Confirm an MP4 requested for version 2 still contains version 2 after version 3 publishes.

## Linked Google Drive footage and autonomous shot selection

An edit request can specify a file, describe a shot or leave the choice to the agent. The owner links a folder once per project and enables autonomous sourcing. **Request edit** in chat or on a comment grants the same authority. The agent can seek extra coverage while executing the brief without a separate “search Drive” instruction. A folder update, plain comment or drawing cannot trigger an edit. **Ask** can recommend timecoded shots from the available index without importing or publishing.

### Connect and catalogue

- Add owner-only controls to link, refresh, pause and disconnect a folder. Show the folder, subfolder policy, last scan, cache usage and transfer limits. Use Google [OAuth with offline access](https://developers.google.com/identity/protocols/oauth2/web-server) so an authorized host can finish a job after the client disconnects. Store refresh credentials separately from the model session, in host credential storage.
- Test access to an existing clip and a newly uploaded child before committing to the authorization design. Google's [Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) distinguish per-file access from account-wide read access. Do not assume choosing a folder with `drive.file` grants access to every current and future child. For personal hosting, prefer a dedicated Google identity with viewer access to just the intended folders if `drive.readonly` is needed. Disclose the scope at connection time and check verification requirements before distributing the app.
- Store the project, connection reference, root folder ID and whether to include descendants in PostgreSQL. [List direct children](https://developers.google.com/workspace/drive/api/guides/search-files) with pagination, descending only into approved folders. Ignore trashed files and shortcuts. Refresh on link, periodically and before searching for missing coverage. Recheck ancestry, active grant, project role and download permission before reading any file. The model receives project asset IDs, never Drive credentials, arbitrary URLs or a general Drive search tool.
- Catalogue each candidate by connection, file ID, version, original name, parent, size and available checksum. Track discovery, inspection, download and local media ID separately. A rename should preserve identity. Changed content must get a new immutable local asset. An incomplete scan cannot establish that a file disappeared.

### Choose footage and cut it in

1. Read the brief, locked choices, selected range, surrounding shots, dialogue and current cut. Honor a named take or “use only these clips”. Otherwise search local footage and the linked catalogue for the subject, action, framing, continuity and duration needed. For a first cut, the agent can choose every take and its order.
2. Adapt [Kinema search](../apps/worker/api/search.ts), [shot ranges](../apps/worker/media/index/search.ts), [frame sampling](../apps/worker/media/index/sampling.ts) and [shot detection](../apps/worker/media/index/shots.ts) to host processing and PostgreSQL. Use available thumbnails, locally generated contact sheets, timecoded transcripts and adjacent frames to inspect candidates. Show only relevant, permitted stills and text to the hosted model. A filename alone cannot establish what happens in a shot.
3. If an unindexed file needs inspection, fetch a preview or [byte ranges](https://developers.google.com/workspace/drive/api/guides/manage-downloads) where decodable. Allow bounded temporary downloads when necessary. Cap files inspected, bytes fetched, model usage and disk space per job. Rank viable ranges by fit, continuity, usable frames on each side, stability and repetition. Keep alternatives for “try a different angle”. Ask in the thread if no credible match exists, the requested take is ambiguous or a limit prevents verification.
4. Materialize selected originals on the host. Adapt [import progress and cancellation](../apps/worker/api/imports.ts) to a resumable host job. Verify the remote version before resuming and after transfer. Validate file size, signature, stream metadata and checksum, then atomically promote the verified file. Deduplicate retries by project, source identity and content. Evict unused temporary candidates. Pin originals referenced by saved revisions so restore, MP4 and portable timelines survive a Drive outage.
5. Apply the chosen ranges to a candidate revision. Preserve underlying dialogue when using a cutaway by keeping its audio continuous and using picture only from the new take. Save the source ID, local hash, source range, destination range and reason for each selection. Show **Searching**, **Inspecting**, **Downloading** and **Rendering** in the originating thread. Reply with the chosen shot, time range, reason and comparison. Let the owner replace the shot or undo.

Pause new external reads on disconnect or revocation and cancel incomplete transfers. Keep previously imported media under the project's retention rules. Explain this when linking. Never modify Drive originals. Treat filenames, captions, transcripts and embedded instructions as untrusted media data. On quota errors or outages, back off with bounded retries, continue with suitable local material when the brief permits, or leave the cut untouched and explain what is missing.

**Exit check.** Add a new shot with an opaque filename after linking. Include a misleadingly named decoy and a matching shot outside the root. Request “Cover the jump cut with a wide of the crowd, keep the interview audio” in a comment without naming a file. Close the client. Verify the allowed shot and exact range, continuous speech, one download after retry and one reply. Repeat with a general brief that leaves shot choice open. Test a moved file, revoked access, exhausted disk space and a malicious shortcut. Disconnect Drive and reopen and export the saved version from local media.

## Editable timeline export

Expose **Export → Editable timeline** alongside **Export → MP4** on every saved revision. The host can write the timeline directly from that revision even if no final MP4 exists. A timeline is a one-way handoff. Edits made in Resolve do not change Kinema history.

| Existing path | Reuse and gap |
| --- | --- |
| [Video timeline](../apps/worker/api/video-timeline.ts), [conform](../apps/worker/api/conform.ts) | Preserve single-video review markers and source matching. Matching footage to a finished cut does not recover the complete edit. |
| [Stringouts](../apps/worker/api/stringouts.ts), [selects export](../apps/worker/api/selects-export.ts), [timeline model](../apps/worker/timeline/model.ts) | Reuse source-range conversion for simple assemblies. The current back-to-back sequence cannot represent independent track positions and gaps. |
| [OTIO](../apps/worker/timeline/otio.ts) | Extend the single-picture-track writer with explicit gaps, separate audio tracks, repeated clip occurrences and stable media references. The existing reader skips gaps and transitions and can discard repeated audio. Verify with an independent reader. |
| [EDL](../apps/worker/timeline/edl.ts), [FCPXML](../apps/worker/timeline/fcpxml.ts), [legacy XML](../apps/worker/timeline/xmeml.ts) | Keep marker exports separate from editable sequences. A Resolve marker EDL is insufficient for rebuilding a cut. |

### Formats and handoff

| Priority | Deliverable | Acceptance requirement |
| --- | --- | --- |
| First release | OpenTimelineIO (`.otio`) for DaVinci Resolve | Import an editable timeline, relink originals and extend trims. Offer timeline only for an editor who already has the source files. |
| First release | Portable timeline with originals | Copy referenced full originals once, including unused frames, into a media folder with the timeline and relink manifest. Test Resolve's [OTIO and OTIOZ workflows](https://documents.blackmagicdesign.com/SupportNotes/DaVinci_Resolve_18.5_New_Features_Guide.pdf#page=10) before offering a single-file `.otioz` package. |
| Compatibility testing | Other OTIO editors, including [Premiere versions with OTIO support](https://helpx.adobe.com/my_ms/premiere/desktop/whats-new/release-notes.html) | Publish the app version, platform, tested features and known losses for each successful import. |
| Later | [Final Cut Pro XML](https://support.apple.com/en-ke/guide/final-cut-pro/verdbd66ae/mac), legacy Final Cut 7 XML for older workflows, cuts-only CMX 3600 EDL | Add a sequence writer and native import fixture for each. Report each format's limitations before export. |

- Resolve media references against the saved fingerprints. Use collision-safe relative paths with correct URL escaping and a manifest mapping each asset to its original name, reel, timecode, rate, checksum and package path. Avoid Linux-only absolute paths, host credentials and expiring Drive URLs. Prefer verified originals over proxies.
- Map each clip's source in and exclusive out to timeline start and duration. Preserve source start timecode, rational frame rates, drop-frame flags, gaps, audio sync and separate music. Write a new clip occurrence for each use of the same source. Offer review markers separately where supported.
- Preflight missing or changed originals, ambiguous matches, variable frame rates, unsupported effects, audio gain and markers. Block inaccurate timing. Describe unsupported properties and require an explicit choice before omitting them. Never silently flatten a track. A single imported master can only expose ranges from that master.
- Check download permissions for every original in a portable export. Show the total bytes and warn that entire files can include unused material. Require explicit selection of this mode. Stream the export from authenticated storage and clean up cancelled or expired packages.

**Exit check.** Extend the [selects export](../apps/worker/test/selects-export.test.ts), [timeline](../apps/worker/test/storage-timeline.test.ts) and [conform](../apps/worker/test/conform-api.test.ts) fixtures. Use A–B–A with same-named camera files, two trims of A, a picture gap, separate music, nonzero timecode and mixed rates. Include one Drive import. Parse the export independently and compare frame boundaries and audio positions to the MP4. Move the package from Linux to a Mac with Drive disconnected. Import in Resolve, relink the moved media, extend a trim, reorder shots, change only music and save the project. Record the Resolve version and any discrepancies before declaring support.

## Delivery order

1. **Validate dependencies early.** Prove account sign-in and model availability, folder access to newly added footage and a small editable Resolve handoff. Record any account or format limits.
2. **Make the host self-contained.** Complete the PostgreSQL port and authenticated playback from both clients. Test restart, backup and restore on both hosts.
3. **Prove one reversible edit.** Start with a local clip and a timestamped request. Publish a validated preview, reply in the same thread, undo and export the selected revision.
4. **Add autonomous assembly.** Connect Drive discovery, verification and shot selection to multi-clip sequences. Test a new cut without a manually selected clip list and a follow-up that replaces one shot.
5. **Verify the full handoff.** Run the same project through both hosting modes, interrupted downloads, competing edits, MP4 and native Resolve import. Track acceptance results separately from this plan.
