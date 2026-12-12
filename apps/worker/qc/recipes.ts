// Agent-guide recipes for automatic quality checks, appended to the guide in
// apps/worker/mcp/docs.ts (and docs/agents.md).
import { DEFAULT_QC_PROFILE, QC_LOUDNESS_PRESETS } from "#shared/qc.ts";

const web = QC_LOUDNESS_PRESETS.web;
const broadcast = QC_LOUDNESS_PRESETS.broadcast;

export const QC_RECIPES = `## Recipes: quality checks (QC)

With a runner enabled, Kinema automatically checks uploads and imports in a container running ffmpeg over the whole file (the original when there is one, else the review copy). A run takes minutes; \`video.qc.completed\` says when it's done. Checks: loudness and true peak (web ${web.integratedLufs} LUFS / ${web.truePeakMaxDbtp} dBTP, broadcast ${broadcast.integratedLufs} LUFS), colour tags against Rec.709 SDR (untagged files warn), black frames, frozen frames, flash frames (a luma heuristic, not a photosensitivity test), resolution, frame rate and audio channels, and duration against the previous version and the other variants. Raw clips use a lighter profile: loudness and colour are reported, never judged.

### Is this cut technically OK?

\`\`\`http
GET /api/videos/v_launch3/qc
→ 200 { "report": { "summary": "fail", "counts": { "pass": 4, "warn": 1, "fail": 1 }, "role": "source",
          "checks": [
            { "id": "loudness", "status": "fail", "summary": "-9.6 LUFS integrated (target -14.0, +4.4 LU), true peak 0.3 dBTP (over -1.0).", … },
            { "id": "black", "status": "warn", "events": [ { "startSeconds": 41.208, "endSeconds": 41.25, "status": "warn", "note": "Single black frame." } ], … },
            … ] },
        "run": { "id": "qc_7c1e9a", "status": "completed", … } }
\`\`\`

\`events[].startSeconds\` are moments to seek to: pass one to \`GET /api/videos/:id/frames?t=41.208\` to look at it, or post a comment there (\`timestampSeconds\`). \`report\` is null until a run completes; \`run.status\` is queued, running, completed, failed or superseded.

If a manual run returns \`503 qc_not_configured\`, ask the admin to enable the QC runner. With QC off, uploads skip the checks.

### Everything failing QC in a folder

\`\`\`http
GET /api/qc?status=fail&ancestor=f_launch
GET /api/qc?check=loudness&kind=cut
→ 200 { "data": [ { "video": { "id": "v_launch3", "title": "Launch film", … },
                    "qc": { "summary": "fail", "failing": ["loudness"], "warning": ["black"], … } } ], "nextCursor": null }
\`\`\`

### Change the thresholds, then re-check

\`\`\`http
GET /api/qc/profile                      → 200 { "profile": { "loudness": { "preset": "${DEFAULT_QC_PROFILE.loudness.preset}", … }, … }, "etag": "0", … }
PATCH /api/qc/profile                    (admins; scope qc:manage; If-Match: "0")
{ "loudness": { "preset": "broadcast" } }
POST /api/videos/v_launch3/qc            (scope qc:run) → 202 { "run": { "status": "queued", … } }
\`\`\`

Then wait for \`video.qc.completed\` (\`GET /api/events?types=video.qc.completed&wait=25\`). Each run costs container time, so re-run after a profile change or a fix, not in a loop.`;
