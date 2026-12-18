# Graphics generation, no-key music and frame inspection

This change improves the existing host pipeline; it does not add artwork, a new model, a paid service, provider credentials, migrations, or installation steps.

## Graphics and titles

- Static and procedural text share XML-safe single-line validation (up to 512 characters). Copy is no longer trimmed or capped at 100 characters. Punctuation, combining characters, emoji joiners and intentional spaces survive unchanged; XML controls, unpaired surrogates and multiline text are rejected with actionable errors. SVG uses `xml:space="preserve"`; escaping does not rewrite the copy.
- Invalid layer intervals and rectangle/ellipse extents fail during preview validation, before render/export. Geometry retains the core validator's tolerance.
- The agent plans copy, hierarchy, safe margins and timing before writing layers, proofs early/middle/late frames, and reuses successful preview layers rather than resending them. Long copy must be explicitly split into lines, never silently shortened. This is a correctness/planning improvement, not a measured claim about creative quality or font availability.
- Built-in animation now appears at the actual preview time, including graphics over picture gaps. Preview and export use the same motion evaluator. Existing 0.25-second fades, eased 5% rise/slide, 8% push, quarter rotation and eased reveal durations are retained. One- and two-frame layers remain defined; end frames are exclusive.
- Export explicitly sets the graphic timebase and gates overlay visibility against timeline timestamps. The old FFmpeg overlay `n` gate suppressed intermediate frames in the existing multi-layer native fixture on FFmpeg 5.1.9. This is a separate export-timing correction, not an intentional motion redesign.

Actual shared text schema:

```ts
export const GraphicTextSchema = z
  .string()
  .max(512)
  .regex(/^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}\uFFFE\uFFFF]*$/u,
    "Use a single line of XML-safe text.");
```

Existing batched proof/reuse protocol (no new tool):

```json
{"action":"frame","frames":[48,60,71],"usePreview":true}
```

Then the existing proposal can reuse exactly those layers:

```json
{"action":"propose","batch":[{"type":"graphics","usePreview":true}],"selections":[],"explanation":"Proofed early, middle and late frames."}
```

An incomplete preview no longer replaces the last successful preview. These examples assume a prior successful layer preview and valid timeline positions.

## Music: integrated generation workflow and host API

The host now exposes anonymous **Openverse** discovery behind the existing project/session authorization. No Openverse key, registration or new setup is required. Search and import both require exact `cc0`, version `1.0`, and canonical `https://creativecommons.org/publicdomain/zero/1.0/` metadata. Other Creative Commons licenses and public-domain-mark records are not treated as CC0.

Do not call these tracks legally guaranteed “copyright-free.” Openverse aggregates metadata, not legal clearance. Verify the linked source, provider terms, third-party rights and suitability before publication. Music classification can also be wrong: results need at least 30 seconds and either provider music classification or music-related title/tags. Missing/null category is supported because real piano results often have no category; explicit sound-effect categories are rejected. This deliberately trades recall for fewer notes/SFX, without claiming perfect musical classification.

Public, unauthenticated upstream examples:

```sh
curl --get 'https://api.openverse.org/v1/audio/' \
  --data-urlencode 'q=piano' --data 'license=cc0' \
  --data 'page=1' --data 'page_size=20' --data 'mature=false'

curl 'https://api.openverse.org/v1/audio/<result-uuid>/'
```

Do not blindly add `category=music`: it excluded viable results in live probes. Search returns metadata only; no tracks are downloaded automatically. Live anonymous search in this workspace returned accepted CC0 piano candidates, but another environment returned HTTP403; availability is not guaranteed. The client returns `music_unavailable` on 403, without retrying under alternate identities.

Implemented application endpoints (use an existing authenticated Kinema session and normal same-origin/CSRF protections, not an Openverse credential):

```http
GET /api/editor/projects/<project-id>/music/search?q=piano&page=1
POST /api/editor/projects/<project-id>/music/imports
Content-Type: application/json

{"id":"<result-uuid>"}

GET /api/editor/projects/<project-id>/music/imports/<media-id>
```

Import fetches detail again, revalidates identity/license/classification, and only then downloads that result's URL into the existing content-addressed media importer. Clients cannot supply arbitrary download URLs. Imported media appears in the existing media library. The existing agent workflow can now discover candidates and import a selected result for an audio insert proposal; there is no new picker UI. Provenance is persisted atomically with the media record in existing metadata, keyed by catalogue ID, including creator/source/license URLs, metadata check time, classification, quality and provider-terms link. The original catalogue metadata and the imported media fingerprint remain inspectable. Deduplicated imports merge provenance without replacing the existing record; publication or late-authorization failure rolls back the database transaction rather than deleting potentially shared media. Failed imports may leave an unreferenced content-addressed file, but no newly selectable media row.

For example, use the existing agent composer with an explicit brief such as **“Find CC0 piano music and add a quiet background track, preserving dialogue.”** In Ask mode the agent can return metadata candidates but cannot import or change the timeline. In edit mode it uses these bounded actions (not manual curl):

```json
{"action":"music_search","query":"piano","page":1}
{"action":"music_import","id":"<uuid-returned-by-this-run>"}
```

The import returns the actual asset ID, fingerprint, audio stream, frame rate, duration and provenance for the existing validated proposal path. Import itself does not alter the timeline. Only audio placement may use music metadata rather than fabricated footage still/transcript evidence. Project media authorization, durable edit/background consent, cancellation and the existing request budgets remain in force; search/import share HTTP cache, concurrency and cooldown state. A missing/negated music brief or a locked-choice request cannot silently broaden into music import. Provider failures are returned to the model for an honest limitation response, not identity or rate-limit evasion.

Observed Freesound URLs are compressed `previews/*-hq.mp3`, **not original masters**. Responses/provenance identify preview quality; unknown sources are never labeled originals. We do not call Freesound's credentialed API. Its [API overview](https://freesound.org/docs/api/overview.html), [API terms](https://freesound.org/docs/api/terms_of_use.html) and [website terms](https://freesound.org/help/tos_web/) do not establish blanket commercial-service permission for this Openverse-mediated route. CC0 item metadata is not a substitute for assessing applicable provider terms for a distribution/use.

Operational bounds already implemented:

- Metadata: 8-second total deadline, 1 MiB response, at most two requests, one retry only for 502/503/504, five-minute/32-entry search cache; at most 20 records and 20 pages. No bulk harvesting.
- 429 / 503 with Retry-After: cooldown, no immediate retry. 403: graceful unavailability. No registration, credential fallback or limit evasion.
- Import: two active jobs, 60-second total deadline, 100 MiB declared/streamed cap, at most three redirects, cancellation/staging cleanup, fresh authorization and existing media signature/probe validation.
- Download transport: HTTPS/public-host checks on every hop, no URL credentials, validated DNS answers pinned to the actual IPv4 connection, no raw-IP targets or private/reserved ranges. IPv6-only sources currently fail closed.

Provider choice: [Openverse API](https://api.openverse.org/v1/) documents anonymous access subject to limits; follow its [terms](https://docs.openverse.org/terms_of_service.html). [Jamendo](https://developer.jamendo.com/v3.0/authentication) requires a registered client ID; [Free Music Archive](https://freemusicarchive.org/app-developers/) says its API is shut down. Neither meets this task's no-registration API requirement.

## Harness latency and recommendations

The existing model already supported 32-frame overviews and 12-frame proofs, but frame extraction was sequential. It now uses two workers, preserves requested ordering and duplicate positions, deduplicates only within that batch, stops queued work on failure/cancellation, and drains in-flight work before returning. Existing durable authorization/background-consent checks still run per operation. It reuses the existing fingerprint/time/width thumbnail cache rather than introducing a stale cross-revision cache.

Current configuration (`agent/frames.ts`):

```ts
export const FRAME_CONCURRENCY = 2;
```

Current batched-proof call site (`agent/loop.ts`):

```ts
const previews = await inspectFrames(frames, (frame) => readFrame(frame, action.layers), signal);
for (const preview of previews) showFrame(preview);
```

Reproduce the controlled before/after benchmark:

```sh
node --experimental-transform-types scripts/editor/benchmark-frames.ts
```

Five alternating trials, injected 20 ms I/O per read, medians from this workspace:

| Fixture | Sequential | Bounded | Frame-port calls before → after |
| --- | ---: | ---: | ---: |
| 32-frame overview | 654.9 ms | 327.3 ms | 32 → 32 |
| 12-frame proof | 245.0 ms | 122.4 ms | 12 → 12 |
| 12 inputs / 3 unique frames | 244.6 ms | 40.8 ms | 12 → 3 |

These are **synthetic I/O measurements**, not live model/end-to-end latency, throughput guarantees or creative-quality scores. Model turns are unchanged; no paid model was called. Recommendations: keep overviews batched, proof only meaningful checkpoints, reuse/patch successful preview layers, retain bounded concurrency, and measure real media/decode latency before raising worker counts. Do not trade away authorization or validation to reduce latency.

## Export cost and compatibility

Canonical SVG motion moves built-in animation work from FFmpeg filters into per-frame rasterization. Static layers still produce one PNG; a 24-frame animated layer produces 24 PNG names, with identical rasterized frames hard-linked. This improves proof/export correctness but increases temporary-file and rasterization work. Do not describe it as a universal export speedup.

A local timing harness reused the existing native fixture (four-second timeline, 24 fps, existing graphics only), running baseline and candidate in alternating order three times at 320×180 and 1920×1080. FFmpeg was **5.1.9**; total time includes graphics generation plus encoding, not just the moved work. The 1080p median paired candidate/baseline ratios were:

| Existing fixture layer | Initial run | Final drift-compatible run |
| --- | ---: | ---: |
| Still | 1.05× | 1.34× |
| Drift | 1.21× | 0.89× |
| Fade | 1.05× | 0.94× |
| Reveal | 0.49× | 0.39× |
| Orbit | 0.93× | 0.83× |

These are **provisional shared-host measurements**, not acceptance thresholds or performance guarantees. The initial run overlapped broad test suites; the repeat ran after those suites, with a focused authentication test and brief compatibility probe overlapping. Static export follows the same path yet varied materially, so the data cannot establish a reliable percentage improvement or exclude regressions (the initial drift median was 21% slower). No observed pair exceeded 1.47×, but that does not bound other media, durations or resolutions. Measure representative longer exports in an isolated environment before raising limits or claiming speed improvements.

Compatibility was checked separately against the baseline FFmpeg filters on the same fixture at early/middle/late frames. Drift retains FFmpeg perspective's one-based frame counter; orbit direction, fade holds and reveal timing are protected by trajectory tests. Pixel identity is not promised because SVG and FFmpeg have different resampling/alpha rounding. The original baseline native fixture failed its unchanged brightness assertion on FFmpeg 5.1.9; the new timestamp gate passes it. That timing fix must not be conflated with the motion-cost comparison.

## Verification and limits

The final root `pnpm check` passed all type/lint gates and 1,036 tests across 58 files. An earlier run hit the existing authentication limiter test across a wall-clock minute boundary (expected 429, received 401); the focused auth rerun and full rerun passed without auth changes. Host typecheck and scoped Biome also passed.

Focused tests cover exact copy/escaping, invalid geometry/timing, preview/export motion and exclusive boundaries, gap frames, frame order/dedup/failure/cancellation, strict CC0, fresh import metadata, SSRF, 403/429, download limits and persistent-provenance route behavior. The native fixture includes existing multi-layer ordering/transparency, independent audio, repeated source clips, picture gaps and procedural output.

Commands:

```sh
pnpm editor:typecheck
pnpm check
pnpm editor:test --unit-only
HOST_TEST_DATABASE_URL=<disposable-postgres-url> \
  node --experimental-transform-types --test apps/host/src/db/media.test.ts
KINEMA_TEST_FFMPEG=<approved-ffmpeg> KINEMA_TEST_FFPROBE=<approved-ffprobe> \
  node --experimental-transform-types --test apps/host/src/render/native.test.ts
```

`--unit-only` explicitly permits database-dependent skips and is not full native/database acceptance. Native FFmpeg was supplied separately. An independent evaluator successfully exercised the guarded importer plus FFprobe against one live anonymous CC0 Freesound preview at the initial candidate: 2,476,924 bytes, 110.811429 seconds, audio detected, preview-hq disclosed, provenance callback invoked and temporary files removed. That used injected repository/provenance storage; it does **not** establish final agent end-to-end operation or legal clearance. Separately, the corrected candidate passed the existing PostgreSQL media integration test against disposable PostgreSQL **15.18**, including atomic provenance merge-on-dedup, late-authorization transaction rollback, and real-importer failure under a PostgreSQL trigger rejecting provenance writes for both new and deduplicated content. Existing row counts, provenance and shared bytes remain unchanged on failure. The server was stopped after verification. Music HTTP/agent regression tests still use bounded injected fixtures; a full browser-to-provider-to-PostgreSQL flow has not been exercised.

Managed browser verification remains pending: the latest `sandbox_control preview_start` returned `mode:ports` with only temporary test-runner listeners, not a managed application lifecycle or preview reference. The pre-existing backend was neither killed nor presented as the new candidate. No new music UI was introduced. Review the integrated application's graphics preview over normal footage and picture gaps once a current managed preview is available.
