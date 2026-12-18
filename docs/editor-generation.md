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

## Music: implemented host API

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

Import fetches detail again, revalidates identity/license/classification, and only then downloads that result's URL into the existing content-addressed media importer. Clients cannot supply arbitrary download URLs. Imported media appears in the existing media library; there is no new music-picker UI or autonomous agent sourcing action. Provenance is persisted in existing media metadata, keyed by catalogue ID, including creator/source/license URLs, metadata check time, classification, quality and provider-terms link. The original catalogue metadata and the imported media fingerprint remain inspectable.

Observed Freesound URLs are compressed `previews/*-hq.mp3`, **not original masters**. Responses/provenance identify preview quality; unknown sources are never labeled originals. We do not call Freesound's credentialed API. Its [API overview](https://freesound.org/docs/api/overview.html), [API terms](https://freesound.org/docs/api/terms_of_use.html) and [website terms](https://freesound.org/help/tos_web/) do not establish blanket commercial-service permission for this Openverse-mediated route. CC0 item metadata is not a substitute for assessing applicable provider terms for a distribution/use.

Operational bounds already implemented:

- Metadata: 8-second total deadline, 1 MiB response, at most two requests, one retry only for 502/503/504, five-minute/32-entry search cache; at most 20 records and 20 pages. No bulk harvesting.
- 429 / 503 with Retry-After: cooldown, no immediate retry. 403: graceful unavailability. No registration, credential fallback or limit evasion.
- Import: two active jobs, 60-second total deadline, 100 MiB declared/streamed cap, at most three redirects, cancellation/staging cleanup, fresh authorization and existing media signature/probe validation.
- Download transport: HTTPS/public-host checks on every hop, no URL credentials, validated DNS answers pinned to the actual IPv4 connection, no raw-IP targets or private/reserved ranges. IPv6-only sources currently fail closed.

Provider choice: [Openverse API](https://api.openverse.org/v1/) documents anonymous access subject to limits; follow its [terms](https://docs.openverse.org/terms_of_service.html). [Jamendo](https://developer.jamendo.com/v3.0/authentication) requires a registered client ID; [Free Music Archive](https://freemusicarchive.org/app-developers/) says its API is shut down. Neither meets this task's no-registration API requirement.

## Harness latency and recommendations

The existing model already supported 32-frame overviews and 12-frame proofs, but frame extraction was sequential. It now uses two workers, preserves requested ordering and duplicate positions, deduplicates only within that batch, stops queued work on failure/cancellation, and drains in-flight work before returning. Existing durable authorization/background-consent checks still run per operation. It reuses the existing fingerprint/time/width thumbnail cache rather than introducing a stale cross-revision cache.

Actual call site/configuration:

```ts
export const FRAME_CONCURRENCY = 2;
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

## Verification and limits

Focused tests cover exact copy/escaping, invalid geometry/timing, preview/export motion and exclusive boundaries, gap frames, frame order/dedup/failure/cancellation, strict CC0, fresh import metadata, SSRF, 403/429, download limits and persistent-provenance route behavior. The native fixture includes existing multi-layer ordering/transparency, independent audio, repeated source clips, picture gaps and procedural output.

Commands:

```sh
pnpm editor:typecheck
pnpm check
pnpm editor:test --unit-only
KINEMA_TEST_FFMPEG=<approved-ffmpeg> KINEMA_TEST_FFPROBE=<approved-ffprobe> \
  node --experimental-transform-types --test apps/host/src/render/native.test.ts
```

`--unit-only` explicitly permits database-dependent skips and is not full native/database acceptance. Native FFmpeg was supplied separately; actual provider audio downloads and PostgreSQL provenance persistence were not exercised live. Music route/import tests use bounded injected fixtures.

Managed browser verification remains pending: `sandbox_control preview_status` returned `mode:ports, ports:[]` without managed lifecycle. The pre-existing backend was neither killed nor presented as the new candidate. No new music UI was introduced. Review the integrated application's graphics preview over normal footage and picture gaps once a current managed preview is available.
