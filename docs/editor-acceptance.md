# Kinema Editor acceptance ledger

> Historical integration evidence: checkpoints, PR state, runtime blockers and
> test counts below describe the revisions/dates recorded, not current branch
> or CI status. The normal local startup now uses automatic private PostgreSQL;
> no manual database creation or cloud setup is required. Use the
> [README](../README.md) and [hosting guide](editor-hosting.md) for current commands.
> Fresh bootstrap/restart and browser proof for later changes must be recorded
> separately; earlier passing checks do not certify them.


Requirements: [implementation specification](editor-implementation.md) and
[product plan](standalone-editor.md). Status is deliberately separate from code
existence. Unit fixtures do not establish native application, real-account,
real-database, or provider interoperability proof.

## Evidence states

- **Pending**: not yet implemented or verified.
- **Implemented / unit verified**: executable code and a named passing check;
  external integration gates remain separate.
- **Verified**: the stated acceptance flow ran on the actual target.
- **Blocked**: exact missing prerequisite and attempted check are recorded.
- **Later**: explicitly outside first release in the supplied plan.

## Host and persistence

- H01 Implemented / bundled build verified; current-backend browser and Mac gates pending — one shared Node host on Mac/Linux, static React assets, no Cloudflare/Mux/model dependency at boot.
- H02 Implemented / PostgreSQL and watcher lifecycle verified; packaged restart pending — PostgreSQL application/auth/media/index/object metadata, versioned migrations; no hidden SQLite storage on standalone path.
- H03 Implemented / handler component verified; integrated legacy browser proof pending — existing review handlers/features preserved; cloud-only indexing, publishing, billing and container actions disabled.
- H04 Implemented / PostgreSQL component verified — transaction audit of legacy D1 batching, deterministic ordering and serialized stack allocation.
- H05 Implemented / boundary tests verified; packaged Mac lifecycle pending — Mac host/join modes, bundled database/media runtime, first launch/upgrades/sleep/quit/recovery; joining starts no database.
- H06 Implemented / installer syntax verified; actual service install and backup restore pending — restricted Linux service, persistent directories/roots, restart policy, health, backup and verified restore.
- H07 Implemented / component verified — localhost default, explicit HTTPS origin, reverse-proxy streaming/ranges/uploads/WebSockets.
- H08 Implemented / component verified — per-device sessions, owner/project roles, revocation on HTTP and live streams, CSRF/origin/CSP/HSTS/rate limits.
- H09 Implemented / cache and boundary tests verified; integrated live review pending — host/identity partitioned caches, independent playheads, persisted event replay, remote bridge isolation.
- H10 Pending — second computer signs in, host restart preserves project, revoked device loses requests and live updates.
- H11 Pending — clean installation and documented recoverable existing-library migration/transfer constraints.

## Media

- M01 Implemented / filesystem, PostgreSQL and watcher lifecycle verified — approved-root indexing, realpath containment, stable IDs and distinct original/proxy/preview/export roles.
- M02 Implemented / real HTTP, native probe and PostgreSQL verified; browser pause/resume pending — resumable Mac-to-Linux upload, size/type/signature/checksum checks, atomic verified promotion.
- M03 Implemented / native HTTP component verified; current browser playback pending — authenticated browser playback, seek/ranges, thumbnails/captions/scrubbing without Mux or Electron scheme.
- M04 Implemented / filesystem component verified — missing/changed media detection and fingerprint-verified relink; same filename cannot replace original.
- M05 Pending — Linux playback/seek on both clients after restart and disconnected-drive recovery.

## Immutable editing

- E01 Implemented / component verified — folder sequences, immutable parented revisions, occurrence IDs, fingerprints, private candidate and published head.
- E02 Implemented / component verified — integer rational source/timeline/sample clocks, exclusive boundaries, embedded/drop-frame timecode, VFR rejection or mapping.
- E03 Implemented / component verified — primary picture, linked audio and independent audio with explicit gaps and gains.
- E04 Implemented / component verified — insert/split/trim/move/remove/gain/restore, explicit ripple choice, linked synchronization, bounds/overlap/effect validation.
- E05 Implemented / component verified — selects/stringouts snapshot, not live references; originals never modified.
- E06 Pending — A–B–A, distinct trims, gap and music; reopen/shorten/undo preserves first A and sources.

## Requests, conversations and recovery

- J01 Implemented / component verified — discussion never invokes inference; Ask read-only; explicit owner Request edit queues durable work.
- J02 Implemented / component verified — request saves requester/revision/range/comment/video/idempotency/follow-up and returns immediately.
- J03 Implemented / component verified — original-video parent reply, non-login Kinema Agent identity, separate result links/comparison, no recursive triggers.
- J04 Implemented / component verified — one edit per sequence, questions concurrent, clarification releases queue, stable-occurrence stale mapping or clarification.
- J05 Implemented / component verified — permissions checked enqueue/tool/publish; cancellation and revoked requester prevent publication.
- J06 Implemented / component verified — lease claims/fencing/restart recovery, bounded concurrency, duplicate submission/reply/publication prevention.
- J07 Implemented / component verified — validated artifact and cut version/source links/head/reply/event committed atomically; replay after notification loss.
- J08 Pending — interrupt render and publication, concurrent clients, stale edits, fixed-revision export; old cut stays playable on failures.

## Model connection and autonomous choices

- A01 Implemented / component verified — official host ChatGPT OAuth, protected credentials outside PostgreSQL/logs/clients, stable host identity and background consent.
- A02 Blocked — real owner account required for catalog plus completed GPT-6.3 Astra High turn; no model or API-key fallback.
- A03 Implemented / component verified — renewal/revocation/exhaustion/reconnect, bounded usage, request preserved without duplicate work.
- A04 Backend implemented / agent target-range wiring in progress; actual speech inference pending — local still/transcript/audio evidence, narrow permission-checked project tools, no shell/model FFmpeg/arbitrary URLs.
- A05 Pending — local and linked autonomous brief assembly, named/locked choices honored, genuine inspected evidence and alternatives.
- A06 Implemented / component verified — selected shot/range/reason provenance; ambiguous/insufficient evidence asks instead of guessing.
- A07 Documented / provider limitation remains — transferred Linux ChatGPT session attribution/revocation limitations disclosed separately from Kinema device revocation.

## Drive

- D01 Implemented / route component verified; live OAuth and browser controls pending — owner link/refresh/pause/disconnect, offline read-only OAuth, scope disclosure, subfolder and quota/storage policies.
- D02 Blocked — live Google account required to prove existing and newly uploaded child access and distribution verification obligations.
- D03 Implemented / component verified — paginated direct-child traversal, ancestry/grant/project/download check before every read, shortcuts/trash excluded.
- D04 Implemented / component verified — connection/file/version identity, separate discovery/inspection/download, complete-scan disappearance rules.
- D05 Implemented / component verified — bounded inspection/bytes/model/disk, resume version before/after, checksums/signature/probe, dedup and atomic promotion.
- D06 Implemented / component verified — revocation cancels reads/transfers, bounded outage retry, imported originals pinned for restore/offline export.
- D07 Pending — opaque matching shot + named decoy + outside-root shot, continuous interview audio, exact inspected range, one download/reply after retry.
- D08 Pending — new upload/general brief/moved file/revocation/disk exhaustion/malicious shortcut/disconnected Drive export.

## Rendering and interchange

- R01 Implemented / component verified — bounded validated FFmpeg compile from saved revision, software encoding, progress/cancel, immutable outputs.
- R02 Implemented / component verified — probe/decode dimensions/duration/audio/sync/cut-boundary validation before atomic promotion/publication.
- X01 Implemented / integrated native runner verified; browser/native handoff pending — selected-revision MP4 and editable OTIO use identical timing, independent of newer revisions/final render existence.
- X02 Implemented / component verified — OTIO tracks/gaps/audio/repeated occurrences/timecode/mixed rates, independently parsed frame comparison.
- X03 Implemented / component verified — portable full originals copied once, collision-safe escaped relative paths and relink manifest, checksums and unused handles.
- X04 Implemented / component verified — preflight missing/changed/VFR/unsupported/gain/markers, explicit loss choices, per-original download rights and full-source consent/bytes.
- X05 Implemented / authenticated artifact and shared-path cancellation tests verified; expiry lifecycle pending — authenticated artifact streaming, cancellation/expiry cleanup; imported originals remain pinned.
- X06 Blocked — native Resolve on Mac required: moved Linux package, Drive offline, relink/extend/reorder/music-only change/save with recorded version.
- X07 Later — FCPXML, legacy FCP7 XML and CMX sequence writers; existing review marker exports remain supported separately.
- X08 Not offered / OTIOZ and other-editor claims remain gated — OTIOZ not offered until actual Resolve OTIOZ workflow verified; other-editor compatibility claimed only with native evidence.

## Baseline and verification record

Source baseline: main including the supplied plans. Initially tooling was absent.
Owner-approved pnpm 10.16.0 and Bun 1.3.8 are now installed using the existing
platform Node runtime. Frozen dependency install completed; skipped dependency
lifecycle scripts have not been enabled. Root baseline typecheck failed because the generated TanStack route tree was absent;
standalone build generation is being integrated (not waived). CLI baseline found
a portable SHA-256 digest that consumed the resumable state. Fixed finalization
to operate on a checkpoint copy; `bun test apps/cli/lib/fast-sha256.test.ts`
passes all five tests, including repeated digest and resumed updates across
padding boundaries. `bun test apps/cli` passes (180 pass, two skipped).

Owner-approved native verification tools are installed without privileged
services or package install scripts: PostgreSQL 15.18 is running in an isolated
loopback test cluster; FFmpeg/ffprobe 5.1.9 and OpenTimelineIO 0.18.1 import
were verified. `scripts/editor/native-tools.sh` records exact package pins,
authenticated Apt downloads, extraction and PyPI wheel SHA-256 verification.
Real PostgreSQL repository/security tests pass; media/runner integration remains in progress.
No live ChatGPT, Drive or native Resolve proof has run.


## Integration checkpoint (2026-12-18)

Integrated source components through `94ba71e`; host composition and routes are
still in progress. No release-level acceptance is claimed from these components.

- `HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test bun test apps/host/src/db apps/host/src/security`
  passes against PostgreSQL 15.18. Evidence: `.hoplite/artifacts/postgres-test.log`.
  Covers lease fencing, concurrent/idempotent claims, transaction rollback,
  publication atomicity, same-video reply parents, reconnect and device sessions.
- `HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test bun test apps/host/src/app.test.ts`
  passes against the real HTTP router and PostgreSQL. Evidence:
  `.hoplite/artifacts/routes-test.log`. Covers owner bootstrap, two device cookies,
  CSRF denial, project/sequence creation, ordinary discussion deduplication with
  zero inference jobs, and revoking only device A's HTTP and active SSE stream
  while device B remains authorized. This is not a second physical computer test.
- Shared sequence core reports independent OpenTimelineIO 0.18.1 parsing of the
  actual writer output: mixed rates, repeated occurrences, separate audio/gaps
  and source timecode. Render frame comparison and native Resolve remain pending.
- Strict standalone TypeScript currently fails on unchecked database rows and
  cross-component imports; fixes are active, not waived. Evidence:
  `.hoplite/artifacts/host-typecheck.log`.
- Host startup, connected UI, real agent requests, actual render publication,
  complete legacy review-route portability and packaged platform checks are not
  yet accepted. All pending requirement rows above retain their release meaning.

## Composition milestone (2026-12-18, after `17fc7d2`)

Component verification is not the complete exit check. The statuses above describe
implemented components; the live-account, two-physical-client, Mac packaging and
Resolve gates remain pending/blocked exactly as listed.

- `pnpm editor:typecheck` passes with strict indexed-access checks. The older
  `host-typecheck.log` is retained as failure history; it is no longer current.
- `pnpm editor:build` passes for both standalone client and bundled Node host,
  including PostgreSQL migrations. Evidence: `.hoplite/artifacts/editor-build.log`.
- `pnpm check` passes: generated route types, repository lint/design checks and
  existing Worker suites. Evidence: `.hoplite/artifacts/repository-check.log`.
  This proves the existing cloud behavior remains intact, not that every existing
  handler has been ported to PostgreSQL.
- `HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test
  HOST_TEST_MIGRATIONS=$PWD/apps/host/migrations
  KINEMA_TEST_FFMPEG=$PWD/.hoplite/native/bin/ffmpeg
  KINEMA_TEST_FFPROBE=$PWD/.hoplite/native/bin/ffprobe
  bun test apps/host/src shared/editor` passes, including native FFmpeg and
  PostgreSQL suites. Evidence: `.hoplite/artifacts/host-tests-current.log`.
  An earlier invocation omitted native-test environment variables and failed;
  it was corrected without disabling those tests.
- The actual Node bundle boots on loopback without cloud/model credentials.
  Computer verified synthetic owner sign-in, creating a persisted project and
  displaying the current device in `/editor`. Private recording retained in the
  task; this is only the shell/device milestone, not media/editing UI acceptance.
- `scripts/editor/preview.sh` uses a dedicated local PostgreSQL schema and
  synthetic preview identity, separate from test schemas and user deployments.
  Desktop startup initially failed because Node was absent from the login PATH;
  linking the already provisioned runtime into the user PATH repaired it. No new
  runtime was downloaded for that repair.
- Host-only operation contracts explicitly disable MCP exposure; contract and
  existing registry tests pass. Full route/schema parity is still being integrated.
- Publication remains blocked by the brokered Git helper's missing `gh` executable.
  The owner has not approved its installation; no alternate credential was used.


## Current integration evidence (2026-12-18, `5a02eb7`)

Exact tested source revision: `5a02eb78e409b0bfed857e41e9960f7e69bceef4`.
This checkpoint is **not release acceptance**. Subsequent source changes must
be checked again and recorded separately. No PR has been published from this
workspace; external publication state is unverified while GitHub CLI is absent.

### Reproducible native command

```sh
export PATH="$PWD/.hoplite/runtime/codex/node/bin:$PWD/.hoplite/tooling/node_modules/.bin:$PWD/.hoplite/tooling/bun:$PWD/.hoplite/native/bin:$PATH"
export HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test
export HOST_TEST_MIGRATIONS="$PWD/apps/host/migrations"
export KINEMA_FFMPEG="$PWD/.hoplite/native/bin/ffmpeg"
export KINEMA_FFPROBE="$PWD/.hoplite/native/bin/ffprobe"
export KINEMA_TEST_FFMPEG="$KINEMA_FFMPEG"
export KINEMA_TEST_FFPROBE="$KINEMA_FFPROBE"
git rev-parse HEAD
pnpm editor:test
```

Fresh output in `.hoplite/artifacts/host-tests-integrated.log`: Node **54 passed,
0 failed, 0 skipped**; Bun **75 passed, 0 failed**. The log begins with the exact
revision above. Native coverage includes software mixed-rate A–B–gap–A render,
separate audio, original and rendered review byte ranges/thumbnails/downloads,
verified upload through real router/PostgreSQL/runner/render/publication,
edit/restore/export, Ask restrictions and export cancellation. Shared-path
regression proves cancelling queued/running exports and deleting their own
references does not remove another completed export or published revision;
PostgreSQL rejects deletion while an artifact still references the job.

The earlier `.hoplite/artifacts/host-tests-final.log` is retained as a diagnostic:
it had one skipped native-render test because only `KINEMA_FFMPEG/FFPROBE`
were set. The repository test entrypoint now maps both variable families and
also discovers already-installed approved workspace tools; environments without
native tools still explicitly skip optional native tests. No test was weakened.

Strict `pnpm editor:typecheck` and `pnpm editor:build` passed for this source
before commit. `.hoplite/artifacts/editor-build-final.log` records the client and
bundled host build. The Cloudflare-runtime guard remains enforced. The prior
build failed on `cloudflare:workers` through reused bootstrap; the fix injects
team defaults through the database context rather than aliasing the forbidden
runtime. Legacy migrations include PostgreSQL object metadata, multipart upload
state, file index, attachments, trash and membership handlers.

`pnpm check` passed with **54 files / 1014 tests** in
`.hoplite/artifacts/repository-check-final.log` before the final legacy/bootstrap
integration. It is regression evidence, **not a current candidate check**; rerun
is required after the active legacy/browser integration. Its prior import-order
failure in `scripts/editor/test.ts` was repaired without changing checks.

### Browser diagnostic and lifecycle blocker

Computer exercised `/editor`: uploaded synthetic `scene-a.mp4`, observed the
verified source catalogue, selected it, named a sequence, and created a published
initial cut. Playback then displayed **Preview unavailable**. The failure is
retained in the private walkthrough, not accepted as playback proof. The client
assets had been rebuilt but the listener still ran the old host bundle.

`ps -p 61481 -o pid,ppid,user,lstart,comm` identifies the host user process,
started at 11:30:35 UTC, parent shell 61479. Both output descriptors point to
`.hoplite/artifacts/editor-preview.log`. The parent command wrapper invokes
`hx-bg` and `scripts/editor/preview.sh`; no process was terminated. Calls to
`sandbox_control preview_start`, `preview_status` and `preview_stop` each returned
`mode: ports` plus the same listener inventory, not a managed lifecycle result.
The coordinator confirmed it also lacks a child-runtime restart control. Thus
current-backend browser playback/seek/edit/restore/export/review and UI stress
proof remain pending, rather than inferred from API tests or an older process.

### Remaining first-release gates

- Verify integrated local review playback and CSRF/event transport in the current
  browser backend. Watcher/maintenance composition has automated coverage;
  connected browser execution remains a separate gate.
- Re-run all checks against one final revision and obtain independent evaluator
  review after authorized source publication. The evaluator can fetch the published checkpoint; final integrated review remains pending.
- Exercise two clients, selective device revocation, reconnect, independent
  playheads, and the integrated upload/edit/comment/revision/export interfaces.
- Live owner ChatGPT model catalog and completed GPT-6.3 Astra High turn;
  actual Drive existing/new child access, opaque-shot choice and offline export.
  Mock HTTP tests do not establish any of these.
- Packaged Mac/Linux startup, restart, sleep/quit/upgrade and backup restore;
  actual moved-package Resolve import, relink, extended trim and audio-only edit.
- Headless transferred ChatGPT sessions do not provide host-specific plan usage
  attribution or host revocation of plan access. Kinema device-session revocation
  is separate and mandatory. No API-key/model/billing fallback is enabled.

Later-format status is unchanged: FCPXML/FCP7 XML/CMX sequence writers are later;
OTIOZ and other-editor compatibility are not advertised without native proof.

## Review-fix checkpoint (2026-12-18)

Published source checkpoint: `b8691d789f61193d6b2fa02b17cd5e841054265a`.
Its executable native suite completed with **66 Node tests passing, zero failures,
zero skipped**, followed by **79 Bun tests passing**. Command:
`HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test pnpm editor:test`.
Evidence: `.hoplite/artifacts/host-tests-candidate.log`, beginning with
“Acceptance prerequisites verified: PostgreSQL connection, FFmpeg and ffprobe.
Database/native tests enabled.”

Executed database/native cases include HTTP discussion/idempotency and selective
SSE revocation; actual PostgreSQL catalogue query pagination/project isolation;
watcher registration/change/relink lifecycle; preserved review timeline/conform
maps; and integrated verified upload, native edit/render/publication, restore,
export, Ask and cancellation. Approved indexed originals now pass portable export
without weakening containment or fingerprint checks. Missing unrelated roots are
ignored only for ENOENT.

Source fixes close the omitted legacy timeline/conform routers, fixed catalogue
candidate windows, and missing normalized request origins. Search offers literal
case-insensitive filename filtering plus paginated wildcard browsing, not a
semantic index; content selection must use inspected stills/transcripts and must
not treat a filename as evidence. Targeted inspection backend is integrated;
agent use of the new range API is still in progress at this checkpoint.

Failures retained:
- The resumed run first set only KINEMA_TEST_DATABASE_URL and skipped database
  cases. `host-tests-reviewfix.log` is **not native acceptance evidence**.
  The entrypoint now normalizes both names and defaults to strict acceptance:
  absent PostgreSQL URL, failed connection or missing/unexecutable media tools
  fails before tests. Explicit `pnpm editor:test --unit-only` permits optional
  component skips and labels its result non-acceptance.
- The watcher fixture omitted the host owner and failed with 409 owner_required.
  The corrected owner fixture asserts indexing errors before counts; native
  integrated rerun passes.
- Host typecheck exposed the test fixture's accidental dependency on Cloudflare's
  augmented ProcessEnv globals. Follow-up `4cfc650` makes host configuration
  accept its real string environment contract; strict typecheck now passes
  (`host-typecheck-corrected.log`).
- Root lint initially scanned agent worktrees; ignoring agent-local .context
  and applying repository formatting/direct imports yields successful lint
  (`lint-candidate.log`), with existing nonfatal warnings.

Bundled host and standalone client build succeeds
(`editor-build-candidate.log`). Root check rerun remains in progress.
Independent OpenTimelineIO 0.18.1 parsed actual writer output from
`shared/editor/test-fixtures.ts`: repeated A, mixed source rates, separate
audio/music, interior and trailing picture gaps, full-original handles and
nonzero timecode. Evidence: `otio-independent-candidate.log` and
`otio-candidate.json`. The first diagnostic assertion incorrectly expected only
the interior gap; inspection confirmed the deliberate trailing gap to the
music endpoint, and the final comparison checks both exact positions.
This is parser proof, not Resolve/native import proof.

Mac packaging remains **incomplete**: the staging gate requires a complete,
relocatable PostgreSQL/FFmpeg runtime tree, not merely a system FFmpeg binary.
No such Mac tree is supplied or verified. CI package preparation fails closed
without it; official supply-chain/version/license research is ongoing.
Configured local speech extraction requires an existing OpenAI Whisper
CLI-compatible executable and model; only fixture subprocess behavior has run,
not real speech recognition. Nothing downloads tools/models implicitly.

The current-backend browser lifecycle blocker above remains; no managed process
was killed or replaced. Live ChatGPT/Drive, packaged Mac/Linux, actual backup
restore, multi-physical-client and native Resolve gates remain unverified.

## Targeted inspection checkpoint (2026-12-18)

At source `0c6903f98e9b9b149d05db285f6a0e2551e528ff`, bounded agent
inspection accepts paired source-frame ranges and adjacent samples, converts
ranges to the media service's second clock, and clips transcript cues back to
source-frame evidence. A separate importer port prevents staging storage from
replacing indexed-source resolution. Connector composition and the real watched
source regression are still pending at this checkpoint, so this is not closure
of the evaluator's watched-original finding.

Exact commands and completed results at this source:
- `pnpm editor:typecheck`: exit 0 (`host-typecheck-latest.log`).
- `HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test pnpm editor:test`:
  exit 0; PostgreSQL/FFmpeg/ffprobe prerequisites confirmed, 66 Node tests,
  zero failures/skips, followed by 82 Bun tests (`host-tests-latest.log`).
- `pnpm lint`: exit 0, existing warnings retained (`lint-latest.log`).
- `pnpm editor:build`: exit 0, standalone client and bundled host
  (`editor-build-latest.log`).

Logs are under `.hoplite/artifacts/`. These checkpoint results do not certify
later commits. The earlier root-check log `repository-check-integrated-fixed.log`
completed with 57 test files/1028 tests passing; the new current-source root check
is still running. Brokered GitHub CLI reads now succeed: branch PR discovery
returned an empty list, so no PR existed at this check.

Preview status still returns `mode:ports`, not lifecycle management. PID 61481
remains `node dist/host/main.mjs`, started at 11:30:35, parent 61479 (`sh`, parent 2),
from the previously recorded hx-bg launcher. It predates current bundles and was
not terminated or replaced. Current-backend browser acceptance remains pending.

Watched-original integration now composes the indexed resolver separately from
the staging-only importer (`7721481`). The real PostgreSQL/FFmpeg regression
indexes an original in place, inspects its JPEG frames, validates its trim, and
rejects a forged record outside approved roots. A scripted visual evaluator gates
the proposal on decoded blue pixels, not its opaque filename; this is not live
model-quality or autonomous multi-candidate selection proof. The first integrated
run exposed an outdated array-shaped catalogue fixture; matching the current
paginated `{items}` contract fixes it. The focused native rerun passes with no
skips (`watched-focused.log`); full final-candidate checks follow separately.

## Published candidate 8391656

Exact source `83916569527b79968b96ada5ad69571c299536cc` passed
`pnpm editor:typecheck`, strict `HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test pnpm editor:test`
(67 Node tests, zero failed/skipped; 83 Bun tests), `pnpm lint`, and
`pnpm editor:build`. Evidence: `final-source.txt`, `final-typecheck.log`,
`final-native.log`, `final-lint.log`, `final-build.log` under `.hoplite/artifacts`.
The misleading-decoy/content-swap test holds filenames fixed and changes
inspected transcripts; its simulated model changes selection accordingly. This
is fixture evidence, not a completed Astra account turn. The independent review
requested an additional production connector-composition regression because the
native fixture directly constructed the agent; that test is being extended.

Draft PR 2 is published, with review-loop auto-fix enabled and auto-merge disabled.
GitHub CLI creation succeeded; subsequent PR view calls returned exit 4 with
`gh auth login` guidance even after supported credential rotation. No alternate
credentials were used. Remote checks therefore remain unverified, not green.

A disposable PostgreSQL 15.18 dump/restore and complete-media archive rehearsal
was reported by the media verifier at source 0c6903f. Database/media identities,
fingerprints and permissions survived, and ffprobe decoded restored frames. It
also demonstrated that absolute database paths still pointed at the removed
source tree after relocation. Hosting instructions now require an isolated
namespace retaining original absolute paths, not an unsupported directory-only
move. This is database/media recovery evidence, not installed systemd/HTTPS,
credential rotation or post-restore authenticated playback acceptance.

The `8391656` root check completed successfully: `pnpm check`, 57 test files /
1028 tests, exit 0 (`final-check.log`). The production-composition test now calls
`createConnectorRuntime` rather than constructing the agent directly, retaining
real watched-source reads and outside-root rejection. Focused native proof at
`9a7e864`: 1 passed, zero skipped (`composition-focused.log`). Its author also
reported mutation proof: reverting composition to the staging resolver fails
with `outside_root`; this is reported separately from the parent rerun.

Supported read-only GitHub checks confirm PR 2 open/draft and Actions enabled,
with the CI workflow active. The repository workflow triggers every pull request
without draft/path filters, yet branch run-list is empty and PR checks returns
“no checks reported”. This remains an unexplained remote execution gate, not
passing CI; no Actions settings or paid dispatch were changed.

Mac runtime supply research now prefers PostgreSQL **15.18** over 17.12 to match
the tested major. Proposed official source archive:
`https://ftp.postgresql.org/pub/source/v15.18/postgresql-15.18.tar.bz2`, SHA-256
`11df0df97fe3ea4ba9a791faaf39cee1d2fe571e78885b5b55d8517d27c323b4`.
The existing Debian-binary approval does **not** authorize source acquisition,
Mac compilation/execution or redistribution. No new source download occurred.
The Mac launcher uses a private owner-only Unix socket, `listen_addresses=''`
and rejected TCP authentication; omitting PostgreSQL SSL is appropriate only for
that private runtime, not an arbitrary remote database. Other-major clusters
remain blocked by `PG_VERSION` until a separately validated migration. FFmpeg
source/dependency/license closure and both-architecture packaging proof remain
incomplete; no unrelated major upgrade is assumed.

## Integrated recovery milestone

Source `3707518` adds executable application-level restore acceptance and requires
PostgreSQL dump/restore tools in the canonical native entrypoint, avoiding a new
silent skip. `pnpm editor:typecheck` and
`HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test pnpm editor:test`
pass: 68 Node tests, zero failed/skipped, and 83 Bun tests. Logs:
`integrated-source.txt`, `integrated-typecheck.log`, `integrated-native.log`.
`pnpm lint` and `pnpm editor:build` also pass (`integrated-lint.log`,
`integrated-build.log`); root check is recorded separately when complete.

The restore fixture creates disposable databases/media, closes the source host,
dumps the database and archives state/originals, then removes the source database
and files. It restores at the same isolated absolute paths, constructs the actual
host runtime without a network listener, revokes copied device sessions (old
cookie receives 401), signs in afresh, reopens the project/catalogue, and verifies
full-original checksum plus authenticated original/playback byte ranges (206).
The restored source also passes ffprobe frame verification. No preview process,
system service or real library was touched. This closes the application-level
recovery subcase, not installed systemd/nginx, production ownership, encrypted
backups or native/browser service recovery.

The production connector-composition regression now runs in this native suite;
actual `createConnectorRuntime` preserves watched-source inspection and validation
while staging-only media and forged outside-root paths fail. The only subsequent
change in `ef65897` is the no-download source proposal in
`docs/editor-runtime-supply.md`; it does not deliver Mac packaging or grant
source/build/license approval.

## Published candidate verification — 394e836

Fresh checks on exact source `394e836f0528c82868f039844d20f95f49aa2cc2`
all exited 0: `pnpm editor:typecheck`,
`HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test pnpm editor:test`,
`pnpm lint`, `pnpm editor:build`, and `pnpm check`.
The native entrypoint verified PostgreSQL, dump/restore and FFmpeg prerequisites;
68 Node tests passed with zero failures/skips, followed by 83 passing Bun tests.
The root check passed 57 files / 1028 tests. Lint passed with existing warnings
(119), not a warning-free result. Evidence is retained under `.hoplite/artifacts/`:
`current-source.txt`, `current-editor-typecheck.log`, `current-editor-test.log`,
`current-lint.log`, `current-editor-build.log`, and `current-check.log`.
The native output explicitly includes authenticated isolated backup recovery and
watched-original inspection through production connector composition.

The remote branch and draft PR 2 were confirmed at that exact source, with no
review threads or checks reported. The CI workflow is active and branch run-list
is empty; `gh pr checks` says “no checks reported”. This is not green CI.
Intermittent CLI reads still returned authentication guidance; a subsequent
supported read succeeded without credential changes. No settings, paid dispatch,
merge or deployment were performed. Existing preview listener remains untouched;
current-backend browser verification and all external acceptance gates above
remain pending. This ledger-only follow-up does not change executable source.

## Offline PostgreSQL packaging recipe milestone

After documentation checkpoint `f9d63ae`, the branch adds
`scripts/editor/postgres-runtime.ts` and its fixture tests. It accepts only a
local pinned PostgreSQL 15.18 archive, defaults to a read-only plan, and gates
native execution on explicit acknowledgement plus matching Darwin architecture.
The authored path verifies archive checksum/members, builds with optional
libraries disabled and sanitized environment, moves the installation away from
its build prefix, rewrites/audits dylibs and deployment targets, ad-hoc signs,
and runs private-socket SQL plus uncompressed dump/restore with cleanup.
The desktop Forge minimum and CLI share `apps/desktop/runtime-targets.json`;
explicit deployment target must equal that policy, not merely exceed its floor.

Local verification: `pnpm editor:test:postgres-runtime` passes all seven fixture
checks (`pg-recipe-fixtures.log`); scoped TypeScript with `--strict` and
`--noUncheckedIndexedAccess` passes (`pg-recipe-typecheck.log`); scoped Biome and
`git diff --check` pass. `pnpm --dir apps/desktop typecheck` passes
(`pg-recipe-desktop-typecheck.log`). Desktop tests pass with 220 passed and nine
skipped (`pg-recipe-desktop-test.log`); native FFmpeg/Whisper-dependent cases are
not reclassified as passing. Desktop dependency installation used the frozen
lockfile with lifecycle scripts disabled; no Electron binary was downloaded.
All log paths are under `.hoplite/artifacts/`.

These are Linux fixture/configuration checks, not Mac execution evidence.
No upstream source archive was acquired or executed; actual compilation,
relocation, signing and relocated-cluster smoke remain unverified on both Mac
architectures and require approval. FFmpeg supply/license closure remains
separate. Full runtime checks at `394e836` above are not attributed to this new
packaging code. The application runtime itself is unchanged by this milestone.


Review follow-up to `1774592`: native CLI execution now requires `--electron-info`
from the local pinned Electron app before entering the execution path. Planning
alone may use the configured floor. A regression verifies that missing evidence
fails before work-directory creation or native actions; all eight fixtures pass
under `node --test scripts/editor/postgres-runtime.test.ts`. Scoped strict
TypeScript, Biome and diff checks pass. No native execution was performed.

Execution-evidence fixtures after `c023f10` also exercise malformed XML,
wrong Electron version, and an incompatible Electron minimum through `--execute`.
Valid pinned evidence advances only to the deliberately unset approval gate;
every case leaves the work directory absent. The same eight fixture tests,
scoped strict TypeScript and Biome pass; no native command is authorized or run.

## Offline FFmpeg supply-plan milestone

After `82fb10d`, `scripts/editor/ffmpeg-runtime.ts` adds local candidate-archive
hash checks, explicit tool/evidence identity manifests, pure signature/descriptor
and Mach-O audit helpers, and dependency-minimal x264/FFmpeg build, relocation,
audit, signing and codec-smoke command construction. The CLI has no executor;
its optional verification reads/hashes files only. Package scripts expose the
plan and fixtures. No application runtime or staging/package gate changes.

Fixture coverage exercises malformed/missing identities, tampered bytes,
archive traversal/links, unsafe external dylibs/rpaths, signature-status
validation, descriptor binding, constrained build commands and CLI execution
rejection. All 17 combined FFmpeg/PostgreSQL Node fixtures pass (nine FFmpeg,
eight PostgreSQL); scoped strict TypeScript, Biome and diff checks pass. Logs:
`.hoplite/artifacts/ffmpeg-offline-fixtures.log` and
`.hoplite/artifacts/ffmpeg-offline-typecheck.log`. Native/build/signature execution
is not claimed.
The full runtime suite at `394e836` is not attributed to these packaging helpers.

Exact external gates remain: approve supplied GPG/keyring/pkg-config/toolchain
versions/hashes and transitive closure; independently verify FFmpeg signature,
Debian descriptor signer and x264 upstream commit; approve source/native/signing
execution and GPL corresponding-source/redistribution plan. No upstream sources
or native tools were downloaded or executed. These source changes do not finish
Mac packaging, live providers, browser or Resolve acceptance.

## Approval-gated FFmpeg pipeline integration

After `25eb362`, the branch adds `scripts/editor/ffmpeg-execution.ts`, its offline
fixture suite, and CLI integration. Default planning remains read-only. Execution
fails before work/tool invocation because `approvedPolicy` is intentionally null;
caller manifests and acknowledgment variables cannot create trust anchors.
The policy contract binds raw manifest bytes, independently approved Debian
signer, execution-tool closure, Electron plist and complete SDK file inventory.

The authored pipeline captures verification command status/authenticated Debian
plaintext, checks archive identity, creates fresh contained directories, validates
both archives before extraction, builds/relocates/isolates original prefixes,
audits executables, conditionally signs, and machine-checks probe/decode smoke
results before recording success. Fixture adapters assert ordering and rejection
of absent/untrusted policy, approval, architecture, manifest/evidence/SDK,
signatures, unsafe listings and bad smoke/decode results. No fixture invokes a
native verification/build/signing tool. The integrated CLI test also catches and
covers the dynamic-import/top-level-await cycle fixed during this checkpoint.

All 22 combined Node fixtures pass, scoped strict TypeScript and Biome pass, and
`git diff --check` passes. Logs: `.hoplite/artifacts/ffmpeg-execution-fixtures.log`
and `.hoplite/artifacts/ffmpeg-execution-typecheck.log`. These are fixture results,
not native acceptance. Exact missing signer/keyring/tool version/origin approval
and SDK policy inputs are itemized in `docs/editor-runtime-supply.md`; production
execution, source acquisition, native signing and GPL distribution remain blocked.

## Expanded persisted-state recovery acceptance

The follow-up to `a1e30ed` extends the existing disposable actual-host backup test,
without changing production behavior. Before backup it publishes an initial edit
and an appended revision, creates a discussion and reply tied to the original
revision, and persists cancelled and queued restore jobs. It closes the runtime,
dumps the database, archives media/state, deletes the source database/files and
restores into a fresh database at the same isolated absolute paths.

After `createRuntime` → `close` → `createRuntime`, the fixture compares immutable
revision rows, sequence identity/current revision, messages/comments and job
states, checks original/rendered hashes, revokes the copied device session through
the supported API, observes old-cookie 401, signs in with the same user identity,
and rejects an invalid CSRF token. Repeated request keys retain their existing
comment/job identities. `runtime.start()` resumes the queued restore, publishes
one further revision, and leaves the cancelled job cancelled. Authenticated full
and ranged media reads and ffprobe frame verification also pass.

Fresh scoped verification: with `.hoplite/native/bin` on PATH and
`HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test`,
`node --experimental-transform-types --test --test-concurrency=1 apps/host/src/backup.integration.test.ts apps/host/src/runtime.test.ts`
passes without failures/skips (`recovery-expanded-native.log`). Host strict
TypeScript passes (`recovery-expanded-typecheck.log`), as do scoped Biome and
`git diff --check`. An initial parent test invocation omitted native tools from
PATH, causing the adjacent runtime test to fail with `spawn ffmpeg ENOENT`;
the corrected invocation above passes. No production defect was found.

This proves in-process supported runtime recreation and worker resumption, not
HTTP listener/process restart, installed service, network/TLS, changed absolute
paths, browser playback, ownership/ACL or encrypted-backup recovery. No managed
preview listener, installed system service or real library was touched.
