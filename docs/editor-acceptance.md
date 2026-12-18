# Kinema Editor acceptance ledger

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

- H01 Pending — one shared Node host on Mac/Linux, static React assets, no Cloudflare/Mux/model dependency at boot.
- H02 Pending — PostgreSQL application/auth/media/index/object metadata, versioned migrations; no hidden SQLite storage on standalone path.
- H03 Pending — existing review handlers/features preserved; cloud-only indexing, publishing, billing and container actions disabled.
- H04 Pending — transaction audit of legacy D1 batching, deterministic ordering and serialized stack allocation.
- H05 Pending — Mac host/join modes, bundled database/media runtime, first launch/upgrades/sleep/quit/recovery; joining starts no database.
- H06 Pending — restricted Linux service, persistent directories/roots, restart policy, health, backup and verified restore.
- H07 Pending — localhost default, explicit HTTPS origin, reverse-proxy streaming/ranges/uploads/WebSockets.
- H08 Pending — per-device sessions, owner/project roles, revocation on HTTP and live streams, CSRF/origin/CSP/HSTS/rate limits.
- H09 Pending — host/identity partitioned caches, independent playheads, persisted event replay, remote bridge isolation.
- H10 Pending — second computer signs in, host restart preserves project, revoked device loses requests and live updates.
- H11 Pending — clean installation and documented recoverable existing-library migration/transfer constraints.

## Media

- M01 Pending — approved-root indexing, realpath containment, stable IDs and distinct original/proxy/preview/export roles.
- M02 Pending — resumable Mac-to-Linux upload, size/type/signature/checksum checks, atomic verified promotion.
- M03 Pending — authenticated browser playback, seek/ranges, thumbnails/captions/scrubbing without Mux or Electron scheme.
- M04 Pending — missing/changed media detection and fingerprint-verified relink; same filename cannot replace original.
- M05 Pending — Linux playback/seek on both clients after restart and disconnected-drive recovery.

## Immutable editing

- E01 Pending — folder sequences, immutable parented revisions, occurrence IDs, fingerprints, private candidate and published head.
- E02 Pending — integer rational source/timeline/sample clocks, exclusive boundaries, embedded/drop-frame timecode, VFR rejection or mapping.
- E03 Pending — primary picture, linked audio and independent audio with explicit gaps and gains.
- E04 Pending — insert/split/trim/move/remove/gain/restore, explicit ripple choice, linked synchronization, bounds/overlap/effect validation.
- E05 Pending — selects/stringouts snapshot, not live references; originals never modified.
- E06 Pending — A–B–A, distinct trims, gap and music; reopen/shorten/undo preserves first A and sources.

## Requests, conversations and recovery

- J01 Pending — discussion never invokes inference; Ask read-only; explicit owner Request edit queues durable work.
- J02 Pending — request saves requester/revision/range/comment/video/idempotency/follow-up and returns immediately.
- J03 Pending — original-video parent reply, non-login Kinema Agent identity, separate result links/comparison, no recursive triggers.
- J04 Pending — one edit per sequence, questions concurrent, clarification releases queue, stable-occurrence stale mapping or clarification.
- J05 Pending — permissions checked enqueue/tool/publish; cancellation and revoked requester prevent publication.
- J06 Pending — lease claims/fencing/restart recovery, bounded concurrency, duplicate submission/reply/publication prevention.
- J07 Pending — validated artifact and cut version/source links/head/reply/event committed atomically; replay after notification loss.
- J08 Pending — interrupt render and publication, concurrent clients, stale edits, fixed-revision export; old cut stays playable on failures.

## Model connection and autonomous choices

- A01 Pending — official host ChatGPT OAuth, protected credentials outside PostgreSQL/logs/clients, stable host identity and background consent.
- A02 Blocked — real owner account required for catalog plus completed GPT-6.3 Astra High turn; no model or API-key fallback.
- A03 Pending — renewal/revocation/exhaustion/reconnect, bounded usage, request preserved without duplicate work.
- A04 Pending — local still/transcript/audio evidence, narrow permission-checked project tools, no shell/model FFmpeg/arbitrary URLs.
- A05 Pending — local and linked autonomous brief assembly, named/locked choices honored, genuine inspected evidence and alternatives.
- A06 Pending — selected shot/range/reason provenance; ambiguous/insufficient evidence asks instead of guessing.
- A07 Pending — transferred Linux ChatGPT session attribution/revocation limitations disclosed separately from Kinema device revocation.

## Drive

- D01 Pending — owner link/refresh/pause/disconnect, offline read-only OAuth, scope disclosure, subfolder and quota/storage policies.
- D02 Blocked — live Google account required to prove existing and newly uploaded child access and distribution verification obligations.
- D03 Pending — paginated direct-child traversal, ancestry/grant/project/download check before every read, shortcuts/trash excluded.
- D04 Pending — connection/file/version identity, separate discovery/inspection/download, complete-scan disappearance rules.
- D05 Pending — bounded inspection/bytes/model/disk, resume version before/after, checksums/signature/probe, dedup and atomic promotion.
- D06 Pending — revocation cancels reads/transfers, bounded outage retry, imported originals pinned for restore/offline export.
- D07 Pending — opaque matching shot + named decoy + outside-root shot, continuous interview audio, exact inspected range, one download/reply after retry.
- D08 Pending — new upload/general brief/moved file/revocation/disk exhaustion/malicious shortcut/disconnected Drive export.

## Rendering and interchange

- R01 Pending — bounded validated FFmpeg compile from saved revision, software encoding, progress/cancel, immutable outputs.
- R02 Pending — probe/decode dimensions/duration/audio/sync/cut-boundary validation before atomic promotion/publication.
- X01 Pending — selected-revision MP4 and editable OTIO use identical timing, independent of newer revisions/final render existence.
- X02 Pending — OTIO tracks/gaps/audio/repeated occurrences/timecode/mixed rates, independently parsed frame comparison.
- X03 Pending — portable full originals copied once, collision-safe escaped relative paths and relink manifest, checksums and unused handles.
- X04 Pending — preflight missing/changed/VFR/unsupported/gain/markers, explicit loss choices, per-original download rights and full-source consent/bytes.
- X05 Pending — authenticated artifact streaming, cancellation/expiry cleanup; imported originals remain pinned.
- X06 Blocked — native Resolve on Mac required: moved Linux package, Drive offline, relink/extend/reorder/music-only change/save with recorded version.
- X07 Later — FCPXML, legacy FCP7 XML and CMX sequence writers; existing review marker exports remain supported separately.
- X08 Pending — OTIOZ not offered until actual Resolve OTIOZ workflow verified; other-editor compatibility claimed only with native evidence.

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
