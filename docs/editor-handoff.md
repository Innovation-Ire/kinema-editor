# Standalone editor integration handoff

> Historical integration evidence: checkpoints, PR state, runtime blockers and
> test counts below describe the revisions/dates recorded, not current branch
> or CI status. The normal local startup now uses automatic private PostgreSQL;
> no manual database creation or cloud setup is required. Use the
> [README](../README.md) and [hosting guide](editor-hosting.md) for current commands.
> Fresh bootstrap/restart and browser proof for later changes must be recorded
> separately; earlier passing checks do not certify them.


Historical checkpoint status: incomplete; then-draft PR 2, branch `hoplite/hermion-0a3af7ea`. No merge,
deployment, paid dispatch or Actions-setting changes are authorized.

## Published and verified checkpoint

Executable candidate: `394e836f0528c82868f039844d20f95f49aa2cc2`.
Published evidence checkpoint: `d1db413fb5b8b2131ac5bcf9542021211e8ea597`.
These checks predate the offline PostgreSQL packaging recipe below; they are
not attributed to the new packaging source.

All commands below exited 0 on the executable candidate; complete local logs
are retained under `.hoplite/artifacts/`:

- `pnpm editor:typecheck`: `current-editor-typecheck.log`.
- `HOST_TEST_DATABASE_URL=postgres://hoplite@127.0.0.1:55432/kinema_test pnpm editor:test`:
  `current-editor-test.log`; 68 Node tests, zero failures/skips, 83 Bun tests.
- `pnpm lint`: `current-lint.log`; 119 warnings remain, no errors.
- `pnpm editor:build`: `current-editor-build.log`.
- `pnpm check`: `current-check.log`; 57 files, 1028 tests pass.
- Source identity: `current-source.txt`.

Independent reviewer confirmed the production connector-composition regression
and actual-host recovery fixture in source, not by executing tests. Recovery is
same-path/same-host-identity with fresh authentication and media range reads.
The expanded recovery milestone below additionally seeds edit revisions, review
threads and durable jobs; network/system service recovery remains unverified.

## Remaining implementation deliverables

Offline PostgreSQL build/relocation automation is now authored and fixture-tested,
not natively executed. Verified runtime supply and complete Mac packaging remain
incomplete. `docs/editor-runtime-supply.md` records candidate inputs,
dependency/license boundaries and the required build/provenance contract.
`scripts/editor/stage-tools.ts` and
`apps/desktop/scripts/prepare-package.mjs` implement supplied-runtime staging,
architecture/layout checks and a file-hash manifest, not source builds. They must
not be described as delivered Mac packaging. Exact GPG/keyring/pkg-config supply,
and source/GPL redistribution authorization remain unresolved. The shared runtime
configuration now pins the minimum deployment target to macOS 12.0. No sources were downloaded or executed for this proposal.

## Remaining acceptance gates

Current-backend browser playback/seek/upload/edit/render/restore/export/review
proof remains pending; the existing stale preview listener was preserved under
the coordinator's explicit lifecycle restriction. Actual Astra account entitlement
and completed turn, actual speech inference, Drive existing/new-child access,
packaged Mac/Linux lifecycle, physical multi-client isolation/revocation, broader
service recovery and native Resolve import remain unverified. Scripted provider
fixtures and OTIO parsing do not close these gates.

Supported GitHub reads reported an active unconditional PR workflow but no branch
runs/checks. `gh pr checks` returned “no checks reported”; no green CI is claimed.
The linked review loop was confirmed enabled with auto-merge disabled. Full
requirement-level status and diagnostic history remain in
`docs/editor-acceptance.md`; this handoff does not supersede that ledger.

## Incremental offline PostgreSQL implementation

The follow-up to `f9d63ae` adds the offline recipe and fixture tests in
`scripts/editor/postgres-runtime.ts` / `postgres-runtime.test.ts`, shared desktop
runtime targets and Forge minimum-version integration. Default planning is safe
without a source archive; native execution is separately gated. See the supply
document for invocation and output layout. Fixture tests, scoped strict typecheck
and Biome pass; desktop typecheck passes and its suite retains explicitly skipped
native cases. Exact commands/logs are in the acceptance ledger's offline recipe
milestone. No real Mac source build, relocation, signing or smoke was performed.

Execution-gate review follow-up: `--execute` additionally requires the local pinned
Electron XML plist via `--electron-info`; only planning retains the configured
fallback. Eight fixture tests pass, including rejection before work/native actions.
Native execution remains unverified and approval-gated.

## Offline FFmpeg follow-up

After `82fb10d`, the FFmpeg runtime module provides local input integrity checks
and a pure command plan for the documented 5.1.9/x264 candidate chain. It has no
native executor and does not change staging gates. See the supply document for
its required tool/evidence manifest and the acceptance ledger for focused checks.
Supplied tool hashes are inventory, not authorization or upstream authenticity.
Exact GPG/keyring/pkg-config/toolchain approval, real signature/upstream matching,
native builds and GPL redistribution/corresponding-source closure remain pending.

## Authenticated pipeline authoring follow-up

After `25eb362`, FFmpeg CLI execution is wired to an approval-gated orchestration
module, with a deliberately absent repository trust policy. It therefore remains
unusable for production native execution until independently approved anchors
are committed; a supplied manifest cannot authorize itself. Fresh-directory,
authenticated-command ordering, prefix isolation, binary audits and codec-smoke
interpretation now have offline fixture coverage. Combined Node fixtures, scoped
strict TypeScript/Biome and diff checks pass; exact external anchors and canonical
SDK/path limitations are documented in the supply contract. No native actions ran.

## Expanded recovery follow-up

The follow-up to `a1e30ed` extends same-path disposable recovery to immutable edit
revisions, review thread origins and durable cancelled/queued jobs. Supported
runtime close/recreation preserves state and authentication identity; starting its
workers resumes the queued restore without duplicating its request or reviving the
cancelled job. Original and rendered hashes, device revocation, fresh login, CSRF,
full/ranged reads and ffprobe checks pass. Focused recovery/runtime native tests,
host strict TypeScript, scoped Biome and diff checks pass; logs are
`recovery-expanded-native.log` and `recovery-expanded-typecheck.log`. This is not
HTTP/process/installed-service or browser recovery. The supply document separately
records read-only GPG/keyring/pkgconf candidates and a bounded acquisition proposal;
no native Mac execution or distribution approval is implied.
