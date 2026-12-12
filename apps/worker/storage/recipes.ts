// Agent-guide recipes for storage, clip export and timeline interchange,
// appended to the guide in apps/worker/mcp/docs.ts (and docs/agents.md).
import { DEFAULT_STORAGE_POLICY, MIN_CLIP_SECONDS } from "#shared/schemas/storage.ts";
import { STORAGE_RATES } from "#shared/storage-rates.ts";

const raw = DEFAULT_STORAGE_POLICY.rules.find((r) => r.kind === "raw")?.infrequentAccessAfterDays;
const cuts = DEFAULT_STORAGE_POLICY.rules.find((r) => r.kind === "cut")?.infrequentAccessAfterDays;

export const STORAGE_RECIPES = `## Recipes: storage, clips and timelines

Files live in R2 in one of two classes: Standard ($${STORAGE_RATES.r2.standardPerGbMonth}/GB-month, $${STORAGE_RATES.r2.standardPerGbMonthAfterChange} from 2027-03-15) and Infrequent Access ($${STORAGE_RATES.r2.infrequentAccessPerGbMonth}/GB-month plus $${STORAGE_RATES.r2.infrequentAccessRetrievalPerGb}/GB read, 30-day minimum). \`GET /api/storage\` (or \`/api/folders/:id/storage\` for a subtree) totals bytes by class, kind, role and top folder, with monthly cost at those rates and the Mux minutes. Admins move a file with \`PATCH /api/videos/:id/files/:role { "storageClass": "InfrequentAccess" }\` (scope \`storage:manage\`; files over 1 GiB move as a job, \`GET /api/storage/jobs/:storageJobId\`), and set the bucket's lifecycle with \`PUT /api/storage/policy\` (suggested: raw after ${raw} days, cuts after ${cuts}; try \`?dryRun=true\` first). \`POST /api/videos/:id/files/:role/verify\` re-hashes the stored bytes; a mismatch with the uploaded \`sha256\` emits \`file.checksum.mismatch\`.

### Export v3's notes as Premiere markers

\`\`\`http
GET /api/videos/v_launch3/timeline?format=xmeml&status=open      (scope comments:read)
→ 200 Launch_v3.xml (application/xml): one sequence marker per open note, red, with the author and replies in the comment
\`\`\`

In Premiere: File → Import the .xml; the sequence opens with the notes in the Markers panel. Range notes become markers with a duration; the markers sit at the camera's source timecode when the file has one. Premiere 25.6 and later also import \`format=otio\`; Final Cut takes \`fcpxml\` (notes become to-do markers, resolved ones ticked); Resolve imports \`otio\`; Avid reads the \`edl\` locators (\`* LOC:\`); \`csv\` is for spreadsheets.

### Publish a render and link the raws it uses

Upload the render as a new version (\`POST /api/videos/v_cut/versions\`, then the upload calls), export the edit's timeline from the NLE as OTIO (or a CMX3600 EDL), then:

\`\`\`http
POST /api/videos/v_cut/timeline?dryRun=true                     (scope timeline:write)
{ "format": "otio", "content": { "OTIO_SCHEMA": "Timeline.1", … } }
→ 200 { "matched": [ { "clip": { "name": "C0013", "sourceIn": "00:03:44:00", … }, "video": { "id": "v_c0013", … },
                      "matchedBy": "clip_name_timecode", "sourceInSeconds": 3.504, "sourceOutSeconds": 11.011 } ],
        "unmatched": [ { "clip": { "name": "GFX_title", … }, "reason": "no_candidate", "candidateIds": [] } ],
        "links": [ … ], "applied": false, "warnings": [] }
\`\`\`

Clips match raw videos by UMID, then by clip name or file name with the source timecode inside the raw's timecode (camera metadata from the upload: \`camera.startTimecode\`), then by name alone. Repeat without \`dryRun\` to replace the cut's links (\`"mode": "add"\` keeps the existing ones); it emits \`video.updated\`. Graphics and other clips with no raw come back in \`unmatched\`; \`ambiguous\` lists the candidates (the same clip name on two cards).

### Pull a 40-second section of a 90 GB original

Don't download the file. Ask for a clip of the original (scope \`media:export\`):

\`\`\`http
POST /api/videos/v_c0040/clips
{ "start": 600, "end": 640, "source": "original" }
→ 201 { "clip": { "status": "ready", "url": "https://…r2.cloudflarestorage.com/…/C0040.MP4?X-Amz-…", "expiresAt": …,
                  "sourceTimecode": { "start": "00:28:40:00", "end": "00:29:20:00" },
                  "original": { "byteRange": { "start": 28111594300, "end": 29582451999 }, "allIntra": true,
                                "ffmpeg": "ffmpeg -ss 600 -to 640 -i '<url>' -map 0:v -map '0:a?' -c copy 'C0040_600-640.mp4'", … } } }
\`\`\`

Run \`original.ffmpeg\`: ffmpeg seeks with the file's index and range-reads about \`byteRange\` (plus the index), not 90 GB. The URL lasts an hour; \`GET /api/clips/:clipId\` signs a fresh one. For a shareable review-quality MP4 instead, use \`"source": "review"\` (at least ${MIN_CLIP_SECONDS} s): Mux cuts it from the review encode, the clip is \`preparing\` for a minute or so, then \`clip.ready\` fires and \`GET /api/clips/:clipId\` returns a signed MP4 URL. Review clips are deleted after 7 days.`;
