# Standalone editor integration handoff

Status: incomplete; draft PR 2, branch `hoplite/hermion-0a3af7ea`. No merge,
deployment, paid dispatch or Actions-setting changes are authorized.

## Published and verified checkpoint

Executable candidate: `394e836f0528c82868f039844d20f95f49aa2cc2`.
Published evidence checkpoint: `d1db413fb5b8b2131ac5bcf9542021211e8ea597`.
Subsequent handoff/supply documentation does not alter executable source.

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
same-path/same-host-identity with fresh authentication and media range reads;
it does not seed edit revisions/comments/jobs or exercise network/system service.

## Remaining implementation deliverables

Mac source acquisition/build/relocation automation and verified runtime supply
are incomplete. `docs/editor-runtime-supply.md` records candidate inputs,
dependency/license boundaries and the required build/provenance contract.
`scripts/editor/stage-tools.ts` and
`apps/desktop/scripts/prepare-package.mjs` implement supplied-runtime staging,
architecture/layout checks and a file-hash manifest, not source builds. They must
not be described as delivered Mac packaging. Exact GPG/keyring/pkg-config supply,
minimum deployment target and source/GPL redistribution authorization remain
unresolved. No sources were downloaded or executed for this proposal.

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
