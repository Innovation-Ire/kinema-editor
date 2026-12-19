# Inline editor activity

Ask and edit submissions immediately create one durable Kinema Agent acknowledgement.
Requests from a review comment reply under its normalized top-level thread; composer
requests keep their acknowledgement in the project conversation. Finishing, failing,
or cancelling updates that same reply rather than appending a second final comment.
Ordinary discussion does not schedule work, and agent replies do not trigger requests.

Each reply is linked to its own persisted job, not the latest job on the sequence.
The existing activity endpoint reads durable request events with project authorization.
The UI polls active jobs, keeps terminal activity expandable, and refetches on reconnect.
Concurrent questions and completed runs retain separate activity after reload.

## Public boundary

Activity is a deliberately small host-authored vocabulary: preparing a response,
searching or inspecting footage, checking selected media, finding/importing music,
validating an edit, and request/publication stages. Each observed operation has a
unique call ID and running, success, error, or cancelled state. Writes revalidate the
lease, request identity, and project permission. Cancelled and superseded attempts
cannot append new progress; terminal projection closes any interrupted running calls.
Observed start and terminal updates retain their own timestamps. Publication completion
uses its atomic event time; snapshot-only interruption is a separate current state,
never a fabricated timestamped terminal update.

Only allowlisted labels and lifecycle metadata are returned. Raw arguments, results,
provider reasoning, prompts, credentials, paths, and transcript/media payloads are not
activity fields. “Preparing a response” is a public status, not extracted thinking.
Existing Ask restrictions, edit consent, and candidate validation/publication remain
in place.

## Verification and browser handoff

Focused tests cover idempotent acknowledgement/finalization, comment mapping,
cancellation fencing, operation lifecycles, concurrent isolation, project-access
revocation, safe serialization, and reply-to-job association. Native PostgreSQL tests
exercise restart and actual persisted reply updates; deterministic model fixtures are
synthetic evidence, not real-model quality evidence.

Run the repository's `pnpm editor:typecheck`, `pnpm typecheck`, `pnpm test`,
`pnpm build`, and `pnpm editor:test` with the documented native prerequisites.
Private PostgreSQL tests must run as a non-root user. Set `HOST_TEST_DATABASE_URL`
to a disposable PostgreSQL database and `KINEMA_TEST_BUILT_HOST=1` after the build
to include the built-host restart test. The approved native tool wrappers are
discovered under `.hoplite/native/bin`. No provider calls are required.

Current-app browser verification remains a separate gate. Use managed Preview with
`scripts/editor/preview.sh` and its disposable `editor_preview` schema; do not start
an unmanaged substitute when the lifecycle is unavailable. The existing seed creates
only a synthetic account, not a connected model or a populated editing sequence.
For offline behavior checks, use the existing runtime's injected runner agent and
scripted connector test doubles in an isolated fixture; never forge a production
connection or send paid inference for this verification.

Inspect both the editor conversation and published-video review thread: submit Ask
and edit requests; see the acknowledgement before completion; expand a tool during
its running and terminal states; reload; stop an active request; exercise a controlled
failure; and run two requests with distinct replies to check isolation. Revoke access
and confirm activity is no longer readable. Check long labels/narrow layouts and
keyboard expansion. Capture safe synthetic screenshots and a private walkthrough.
A successful build or API test does not satisfy this browser gate.

### Routes and fixture boundary

Start at `/editor` for local sign-in, then use
`/t/<teamSlug>/editor?sequence=<sequenceId>` for the request conversation and
`/t/<teamSlug>/v/<videoId>` for a published cut's review comments. These are route
templates, not a live preview URL. Inspect `[data-agent-job-id]`,
`[aria-label="Agent activity"]`, and `[data-tool-state]` within each originating
reply; expand with the keyboard as well as the pointer.

The offline integration fixtures are in `apps/host/src/runtime.test.ts` and
`apps/host/src/agent/service.test.ts`. They inject a scripted `AgentModel` into
`createAgentService` and execute it through `JobRunner`; the runtime also accepts
`start(agent)` for a disposable managed browser fixture. Use synthetic media and
a dedicated database schema, gate an operation until its running state is visible,
then release, reject, or cancel it. There is no checked-in populated browser fixture
or production "fake provider" switch. The seed alone cannot demonstrate live tool
execution; do not represent it as model verification.
