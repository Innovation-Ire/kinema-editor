// Agent docs served at /llms.txt (a short index) and /docs.md (the guide:
// concepts, conventions, recipes and errors, then a reference generated from
// the operation registry). docs/api.md in the repo is this same document,
// regenerated with `bun scripts/gen-docs.ts`.
import type { z } from "zod";
import { EVENT_TYPES, MAX_BATCH_REQUESTS, SCOPE_PRESETS, SCOPES, type Scope } from "#shared/api.ts";
import {
	ERROR_CODE_LIST,
	ERROR_CODES,
	MAX_FILE_SIZE_BYTES,
	MAX_PUT_UPLOAD_BYTES,
	PART_SIZE_BYTES,
} from "#shared/contract.ts";
import { acceptsIdempotencyKey, OPERATIONS, type Operation, toolName } from "#shared/operations.ts";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "#shared/query.ts";
import { ATTACHMENT_RECIPES } from "../api/attachments-docs.ts";
import { SELECT_GUIDE } from "../api/selects-docs.ts";
import { CONFORM_RECIPES } from "../conform/recipes.ts";
import { MEDIA_INDEX_RECIPES } from "../media/index/recipes.ts";
import { SOCIAL_RECIPES } from "../notify/recipes.ts";
import { QC_RECIPES } from "../qc/recipes.ts";
import { STORAGE_RECIPES } from "../storage/recipes.ts";
import { AGENT_TOOLS } from "./agent-tools.ts";
import { requestJsonSchema } from "./openapi.ts";
import { apiBaseUrl, mcpUrl, type Site } from "./site.ts";

const OPS = OPERATIONS as readonly Operation[];

const SCOPE_NOTES: Record<Scope, string> = {
	"team:read": "the team, its counts and members",
	"team:write": "rename the team (admins)",
	"members:write": "change roles and remove members (admins)",
	"folders:read": "list, read and walk folders; search",
	"folders:write": "create, rename and move folders",
	"folders:delete": "delete folders and everything in them",
	"videos:read": "read videos, versions, variants, links, files, upload progress",
	"videos:write": "create videos, versions and variants; rename, pick, move, link, set review status",
	"videos:delete": "delete videos and whole stacks",
	"uploads:write": "upload files (multipart, single PUT, import from a URL)",
	"media:read": "playback tokens, frames, storyboards, transcripts, shots, and visual and spoken search",
	"media:download": "signed download URLs for the original and the review copy",
	"media:process": "re-encode (4K) and re-index for search; costs money",
	"comments:read": "read comments anywhere in the team",
	"comments:write": "post, reply, edit your own comments and drawings",
	"comments:resolve": "resolve and reopen threads",
	"comments:delete": "delete your own comments (any, for admins)",
	"events:read": "poll and stream the event log",
	"webhooks:manage": "outgoing webhook subscriptions and their deliveries",
	"keys:manage": "create, narrow, rotate and revoke API keys (never beyond your own)",
	"audit:read": "the audit log (admins)",
	"selects:read": "selects (named ranges of videos), stringouts and their OTIO/EDL/CSV exports",
	"selects:write": "mark and edit selects; create, edit and reorder stringouts",
	"selects:delete": "delete selects and stringouts",
	"collections:read": "collections and their videos (always through your own visibility)",
	"collections:write": "create, edit and delete collections; add and remove videos",
	"views:write": "record watch progress (seen-by) and mark videos watched",
	"notifications:read": "your notifications inbox and notification settings",
	"notifications:write": "mark notifications read, change your notification settings",
	"qc:run": "re-run a video's quality checks (costs container time); reading QC results needs videos:read",
	"qc:manage": "change the team's QC profile, the thresholds (admins)",
	"storage:manage": "storage classes, lifecycle policy, checksum verification (admins)",
	"media:export": "export clips: a Mux MP4 of a range, or the original's range with an ffmpeg command",
	"timeline:write": "link a cut to its raw clips from an OTIO or EDL timeline",
};

export const mcpSetup = (site: Site) =>
	`claude mcp add --transport http kinema ${mcpUrl(site)} --header "Authorization: Bearer $KINEMA_API_KEY"`;

export const mcpJsonConfig = (site: Site) =>
	JSON.stringify(
		{
			mcpServers: {
				kinema: {
					type: "http",
					url: mcpUrl(site),
					// The client expands the variable; this is not a JS template.
					// biome-ignore lint/suspicious/noTemplateCurlyInString: literal ${VAR} for MCP client configs
					headers: { Authorization: "Bearer ${KINEMA_API_KEY}" },
				},
			},
		},
		null,
		2,
	);

const SCOPE_LIST = SCOPES.map((s) => `- \`${s}\`: ${SCOPE_NOTES[s]}`).join("\n");
const PRESET_LIST = Object.entries(SCOPE_PRESETS)
	.map(([name, scopes]) => `- \`${name}\`: ${name === "full" ? "every scope" : scopes.join(", ")}`)
	.join("\n");
const MIB = 1024 * 1024;

// ---------------------------------------------------------------------------
// The guide: hand-written. Concepts first, then conventions, then recipes.

const INTRO = (site: Site) => `## What Kinema is

Kinema is a video review app. People upload edits and camera footage, watch them, and leave notes pinned to moments in the video. Everything the web app can do, an API key can do, limited by the key's scopes and constraints.

- Base URL: \`${apiBaseUrl(site)}\` (JSON over HTTPS; no Cloudflare Access on this host)
- MCP server: \`${mcpUrl(site)}\` (Streamable HTTP, stateless; the same key)
- OpenAPI 3.1: \`${site.apiOrigin}/openapi.json\` (request and response schemas, examples)
- This guide: \`${site.apiOrigin}/docs.md\`; short index: \`${site.apiOrigin}/llms.txt\``;

const CONCEPTS = `## Concepts

- **Team.** Everyone belongs to one team, and the API is scoped to it: there are no team ids in paths (\`GET /team\`, \`GET /team/members\`). Members are \`admin\`, \`member\` (can upload and edit) or \`viewer\` (can watch and comment).
- **Folders.** Nested folders hold videos. \`parentId\` is the folder above (null at the top level). \`GET /folders?parent=root\` lists the top, \`?ancestor=<id>\` everything below a folder at any depth, and \`GET /folders/:id/tree\` a whole subtree with its videos in one call.
- **Cuts and raw clips.** Every video has a \`kind\`: \`cut\` is an edit that gets reviewed; \`raw\` is camera footage. A cut can be **linked** to the raw clips it was edited from.
- **Stacks, versions and variants.** A cut's history is a **stack** (\`stackId\`).
  - A **version** is a revision over time: v1, then v2 after feedback, then v3. \`versionNumber\` counts them. Create one with \`POST /videos/:id/versions\`.
  - A **variant** is an alternative made side by side within one version: "v3 warm grade" and "v3 steel grade", or a 30 s and a 15 s cut. Variants of a version share its \`versionNumber\` and differ by \`variant\` (a label, unique within the version; null for the only or unnamed one). Create one with \`POST /videos/:id/variants\`; choose between them with \`PATCH /videos/:id { "picked": true }\`.
  - The stack's **head** (\`isHead: true\`) is the current cut: the picked variant of the highest version, or, if none is picked, its newest variant. Lists show heads only unless you ask for more (\`latestOnly=false\`, \`stack=<id>\`), and \`GET /videos/:id/versions\` shows the whole stack grouped by version with variants nested.
  - Every version and variant is its own video, with its own \`id\`, files and comments. Comments stay where they were made.
- **Original and review copy.** A video has up to two files: the \`source\` (the original, possibly tens of gigabytes) and the \`proxy\` (a smaller 1080p review copy). Paths that take a \`:role\` use these words. Whichever is ready first is encoded for playback.
- **Status.** \`status\` is the file pipeline: \`uploading\` → \`processing\` → \`ready\` (or \`failed\`). Frames, transcripts and playback need \`ready\`. \`workflowStatus\` is the human review state: \`review\` (awaiting feedback), \`rework\` (changes requested), \`done\` (approved).
- **Comments.** A top-level comment is a note at \`timestampSeconds\`, or about a stretch with \`range: { start, end }\`. It can carry a drawing on the frame (\`annotation\`: shapes in 0..1 picture coordinates, see shared/annotations.ts). Replies have \`parentId\` and form a thread; resolving the top-level comment closes the thread. \`author.via\` names the API key when a key posted it. \`timecode\` is the same time as text (\`HH:MM:SS:FF\` with frames when the frame rate is known).
- **Units.** Video times are **seconds** (decimals allowed). Record times (\`createdAt\`, \`expiresAt\`, \`updatedAfter\`) are **epoch milliseconds**. Sizes are **bytes**. Ids are opaque strings.`;

const AUTH = (site: Site) => `## Authentication and scopes

Send \`Authorization: Bearer knm_…\` (your API key) on every request. Create a key in the web app (${site.appOrigin}, developer settings) or with \`POST /keys\` from an existing key. A key acts as the user who created it and can do the intersection of:

1. its **scopes** (each operation needs at most one; the reference lists it, and some writes need a second one for particular fields, e.g. \`resolved\` needs \`comments:resolve\`),
2. that user's **current role** (a viewer's key can't write, whatever its scopes say), and
3. its **constraints**: \`folderIds\` (only those folders and below), \`videoKinds\` (only cuts or only raw), \`allowedIps\` (CIDRs), \`rateLimitPerMinute\`. A constrained key sees a smaller team: lists, search, expansions, trees, events and counts all leave out what it can't see, and a path to something outside is \`404\`, as if it didn't exist.

\`GET /whoami\` needs no scope and returns \`effectiveScopes\` (what this key can actually do right now), its \`constraints\` and the team. Check it before planning work.

${SCOPE_LIST}

Presets (shorthand when creating a key):

${PRESET_LIST}`;

const CONVENTIONS = `## Conventions

- **JSON in, JSON out.** Single resources come wrapped by name (\`{ "video": … }\`). Creates return \`201\` with the new resource; accepted background work (imports) returns \`202\`. Every write returns the resource as it now is, never just \`{ "ok": true }\`. \`PATCH\` changes only the fields you send; leaving a field out keeps it.
- **Lists** are \`{ "data": [...], "nextCursor": "..." | null }\`. \`limit\` is 1 to ${MAX_PAGE_SIZE} (default ${DEFAULT_PAGE_SIZE}); pass \`nextCursor\` back as \`cursor\` for the next page; \`null\` means you have everything. Cursors are opaque. Most lists also take \`sort\` and filters (see each operation). Lists nested inside a resource by \`expand\` are \`{ "data": [...], "truncated": bool }\` with fixed caps; page the matching list endpoint when \`truncated\` is true.
- **expand.** \`?expand=folder,versions\` inlines related objects so one call answers the question. Allowed values are listed per operation; an unknown one is \`400 invalid_expand\`. Expansions obey the key's constraints like everything else.
- **Get many.** \`GET /videos?ids=a,b,c\` returns up to 100 videos in one call; ids you can't see are simply absent.
- **Etags and If-Match.** Resources carry an \`etag\` (also the \`ETag\` header on reads). Send it back as \`If-Match\` on a \`PATCH\` and the write only happens if nobody changed the resource since you read it; otherwise \`412 precondition_failed\` with \`details.etag\` (the current one). Re-read, re-apply your change, retry.
- **Idempotency.** \`POST\`, \`PATCH\` and \`PUT\` accept an \`Idempotency-Key\` header (any unique string, e.g. a UUID; the file \`PUT\` excepted). Retrying with the same key within 24 hours returns the original response instead of writing twice; the same key with a different request is \`409 idempotency_conflict\`. Use one whenever a retry could double-post.
- **Dry runs.** Destructive operations take \`?dryRun=true\` and return exactly what they would remove (ids, counts, bytes) without changing anything. Do this before deleting a folder or a stack.
- **Bulk and batch.** \`POST /comments/bulk\` creates, resolves, reopens and deletes many comments, and \`POST /videos/bulk-update\` changes many videos; both are all-or-nothing. \`POST /batch\` runs up to ${MAX_BATCH_REQUESTS} arbitrary API requests in order in one round trip; each runs through the same auth, scopes, constraints, audit and idempotency as on its own, and gets its own status. Use bulk endpoints for many of the same change, batch for a few different ones.
- **Rate limits.** 300 requests per minute per key by default (a key's own limit can be lower; at most 600). Over the limit: \`429 rate_limited\` with \`Retry-After\` in seconds. A batch counts each sub-request. Through MCP, each tool call is one or more API requests.
- **Request ids.** Every response has a \`Kinema-Request-Id\` header, also in every error body as \`requestId\`. Quote it when something looks wrong.
- **Signed URLs.** Frame, storyboard, download and upload-part URLs are signed and short-lived (\`expiresAt\`, or 1 hour). Fetch them promptly; request fresh ones rather than storing them. Never send your API key to them.`;

const RECIPES = (site: Site) => `## Recipes

Ids in these examples are illustrative; real ids are opaque strings. \`…\` marks fields left out for brevity.

### 1. Get your bearings

\`\`\`http
GET /api/whoami
→ 200 { "user": { "id": "u_ada", "name": "Ada Lovelace", "role": "member", … },
        "team": { "id": "t_acme", "name": "Acme", "slug": "acme" },
        "via": "api_key", "effectiveScopes": ["team:read", "folders:read", "videos:read", "comments:read", …],
        "constraints": { "folderIds": null, "videoKinds": null, "allowedIps": null, "rateLimitPerMinute": null }, … }

GET /api/videos?sort=recent&limit=5&expand=folder
→ 200 { "data": [ { "id": "v_launch3", "kind": "cut", "title": "Launch film", "status": "ready",
          "workflowStatus": "review", "stackId": "v_launch1", "versionNumber": 3, "variant": null, "isHead": true,
          "unresolvedCommentCount": 2, "folder": { "id": "f_launch", "name": "Launch", "path": [{ "id": "f_launch", "name": "Launch" }] }, … } ],
        "nextCursor": "eyJvIjo1fQ" }
\`\`\`

Over MCP, \`kinema_overview\` does both plus the team, members and top-level folders.

### 2. Find a cut and read its open notes

\`\`\`http
GET /api/search?q=launch&types=videos
→ 200 { "data": [ { "type": "video", "id": "v_launch3", "title": "Launch film", "snippet": null, "t": null,
          "path": [{ "id": "f_launch", "name": "Launch" }], "video": { "id": "v_launch3", … } } ], "nextCursor": null }

GET /api/comments?video=v_launch3&status=open&topLevel=true&expand=replies&sort=time
→ 200 { "data": [ { "id": "c_logo", "videoId": "v_launch3", "parentId": null, "text": "Logo too small",
          "timestampSeconds": 12.5, "timecode": "00:00:12:12", "resolved": false,
          "author": { "name": "Grace Hopper", "via": null, … },
          "replies": { "data": [ { "id": "c_agree", "parentId": "c_logo", "text": "Agreed", … } ], "truncated": false }, … } ],
        "nextCursor": null }
\`\`\`

Search also matches comment text and spoken words in transcripts (\`types=comments,transcripts\`), each hit with \`t\`, the second to jump to. Over MCP: \`find\`, then \`review_summary\`.

### 3. Reply, leave a note about a stretch with a drawing, resolve

\`\`\`http
POST /api/comments
Idempotency-Key: 6c1e9a40-…
{ "videoId": "v_launch3", "parentId": "c_logo", "text": "Fixed in v4: the logo is 20% larger." }
→ 201 { "comment": { "id": "c_reply", "parentId": "c_logo", "timestampSeconds": 12.5, … } }

POST /api/comments
{ "videoId": "v_launch3", "text": "Music swells too early here.", "range": { "start": 41.2, "end": 44 },
  "annotation": { "v": 1, "shapes": [ { "type": "rect", "color": "red", "width": 0.004, "x": 0.1, "y": 0.6, "w": 0.3, "h": 0.2 } ] } }
→ 201 { "comment": { "id": "c_music", "timestampSeconds": 41.2, "range": { "start": 41.2, "end": 44 },
          "annotation": { "v": 1, "shapes": [ … ] }, "author": { "via": { "keyId": "k_agent", "keyName": "Review bot" }, … }, … } }

PATCH /api/comments/c_logo
If-Match: "1765300000000"
{ "resolved": true }
→ 200 { "comment": { "id": "c_logo", "resolved": true, "etag": "1765300100000", … } }
\`\`\`

\`timecode: "00:00:41:05"\` works instead of \`timestampSeconds\`. Resolve the top-level comment, not a reply: it closes the thread (needs \`comments:resolve\`; \`{ "resolved": false }\` reopens). To approve the whole cut: \`PATCH /api/videos/v_launch3 { "workflowStatus": "done" }\`.

### 4. Publish a new version, then try two variants of it

\`\`\`http
POST /api/videos/v_launch3/versions
Idempotency-Key: 0b7d…
{ "title": "Launch film" }
→ 201 { "video": { "id": "v_launch4", "stackId": "v_launch1", "versionNumber": 4, "variant": null,
          "isHead": true, "status": "uploading", … } }

PATCH /api/videos/v_launch4
{ "variant": "Warm grade" }
→ 200 { "video": { "id": "v_launch4", "variant": "Warm grade", … } }

POST /api/videos/v_launch4/variants
{ "variant": "Steel grade" }
→ 201 { "video": { "id": "v_steel", "versionNumber": 4, "variant": "Steel grade", "isHead": true, … } }

PATCH /api/videos/v_launch4
{ "picked": true }
→ 200 { "video": { "id": "v_launch4", "picked": true, "isHead": true, … } }

GET /api/videos/v_launch4/versions
→ 200 { "data": [ { "versionNumber": 1, "pickedId": null, "variants": [ … ] }, …,
          { "versionNumber": 4, "pickedId": "v_launch4", "variants": [ { "id": "v_launch4", "variant": "Warm grade", … },
                                                                       { "id": "v_steel", "variant": "Steel grade", … } ] } ],
        "nextCursor": null }
\`\`\`

Upload each new video's file (recipes 5 to 7). Only cuts have versions. A new version or variant starts with the same linked raw clips. Two variants of one version can't share a label (\`409 variant_exists\`). \`PATCH /api/videos/:id/versions { "order": [...] }\` renumbers versions if they were made out of order.

### 5. Upload a small file in one request (up to ${MAX_PUT_UPLOAD_BYTES / MIB} MiB)

\`\`\`http
POST /api/videos
{ "folderId": "f_launch", "kind": "raw", "title": "A001_C003" }
→ 201 { "video": { "id": "v_a001", "status": "uploading", … } }

PUT /api/videos/v_a001/files/source?filename=A001_C003.mov
Content-Type: video/quicktime
Content-Length: 52428800
<the file's bytes>
→ 200 { "video": { "id": "v_a001", "status": "processing", "source": { "status": "ready", "method": "put", … }, … } }
\`\`\`

\`?sha256=<hex>\` makes storage verify the bytes. Larger files are \`413 payload_too_large\`: use multipart (recipe 7).

### 6. Import a file from a URL

\`\`\`http
POST /api/videos/v_a001/files/source/import
{ "url": "https://cdn.example.com/rushes/A001_C003.mov", "sizeBytes": 3000000000 }
→ 202 { "video": { "id": "v_a001", "source": { "status": "uploading", "method": "import",
          "importUrl": "https://cdn.example.com/rushes/A001_C003.mov", "uploadedBytes": 0, … }, … } }

GET /api/videos/v_a001/files
→ 200 { "data": [ { "role": "source", "status": "uploading", "uploadedBytes": 1073741824, "uploadedFraction": 0.36, … }, … ],
        "nextCursor": null }
\`\`\`

Kinema fetches the file itself (public https only; private and internal addresses are refused, including after redirects), up to ${MAX_FILE_SIZE_BYTES / 1024 ** 3} GiB. Poll \`files\` for progress or wait for the \`video.upload.completed\` event; a failed import sets the file's \`error\`.

### 7. Upload a large file in parts

The easy way is the \`kinema\` CLI on the machine that has the file: it makes a review copy, uploads in parallel, retries and resumes.

\`\`\`sh
KINEMA_API_KEY=knm_… kinema upload ./A001_C003.mov --folder f_launch --kind raw --server ${site.apiOrigin}
\`\`\`

The API flow (bytes go straight to storage, never through the API):

\`\`\`http
POST /api/videos/v_a001/files/source/uploads
{ "filename": "A001_C003.mov", "contentType": "video/quicktime", "sizeBytes": 150000000 }
→ 201 { "upload": { "uploadId": "up_7f3", "videoId": "v_a001", "role": "source", "partSizeBytes": ${PART_SIZE_BYTES}, "partCount": 3, … } }

POST /api/uploads/up_7f3/parts
{ "partNumbers": [1, 2, 3] }
→ 200 { "parts": [ { "partNumber": 1, "url": "https://…", "expiresAt": … }, … ] }

PUT <url for part n>     (bytes (n-1)*partSizeBytes … n*partSizeBytes-1; no Authorization header)
→ 200, header ETag: "abc…"

POST /api/uploads/up_7f3/complete
{ "parts": [ { "partNumber": 1, "etag": "\\"abc…\\"" }, { "partNumber": 2, "etag": "…" }, { "partNumber": 3, "etag": "…" } ] }
→ 200 { "video": { "id": "v_a001", "status": "processing", … } }
\`\`\`

Every part is exactly \`partSizeBytes\` except the last. The start body may choose \`partSizeBytes\` (5 MiB to 5 GiB, at most 10,000 parts; default ${PART_SIZE_BYTES / 1024 ** 2} MiB): small parts PUT on several connections at once fill a link that one connection can't. Sign at most 100 parts per call; part URLs expire after 1 hour. To resume, \`GET /api/uploads/up_7f3/parts\` lists what storage already has (needs only \`videos:read\`); sign and PUT the rest.

### 8. Watch a video

\`\`\`http
GET /api/videos/v_launch3/frames?count=8&width=640
→ 200 { "frames": [ { "url": "https://image.mux.com/…", "timeSeconds": 0, "expiresAt": 1765400000000 }, … ] }

GET /api/videos/v_launch3/frames?t=12.5,41.2&width=640
→ 200 { "frames": [ { "timeSeconds": 12.5, … }, { "timeSeconds": 41.2, … } ] }

GET /api/videos/v_launch3/transcript?from=10&to=20
→ 200 { "status": "ready", "language": "en", "cues": [ { "start": 11.9, "end": 14.2, "text": "Meet the team." } ], "text": "Meet the team." }
\`\`\`

The video must be \`ready\` (else \`409 not_ready\`). A transcript is \`preparing\` for a while after upload and \`unavailable\` without speech; \`format=vtt|srt|text\` returns subtitles or plain text. Over MCP, \`watch_video\` returns metadata, frames (as images too) and the transcript in one call; \`comment_context\` shows the frame at one comment, with the reviewer's drawing.

### 9. Many changes in one call

\`\`\`http
POST /api/comments/bulk
{ "resolve": ["c_logo", "c_music"], "create": [ { "videoId": "v_launch4", "text": "Logo fixed", "timestampSeconds": 12.5 } ] }
→ 200 { "dryRun": false, "created": [ { "id": "c_new", … } ], "resolved": [ { "id": "c_logo", … }, { "id": "c_music", … } ], "reopened": [], "deleted": [] }

POST /api/videos/bulk-update
{ "ids": ["v_a001", "v_a002"], "patch": { "folderId": "f_day1" } }
→ 200 { "data": [ { "id": "v_a001", "folderId": "f_day1", … }, { "id": "v_a002", … } ], "nextCursor": null }

POST /api/batch
{ "requests": [ { "method": "PATCH", "path": "/videos/v_launch4", "body": { "workflowStatus": "review" } },
                { "method": "POST", "path": "/comments", "body": { "videoId": "v_launch4", "text": "Ready for another look" } } ] }
→ 200 { "results": [ { "status": 200, "skipped": false, "etag": "1765…", "body": { "video": { … } } },
                     { "status": 201, "skipped": false, "etag": null, "body": { "comment": { … } } } ] }
\`\`\`

Bulk endpoints validate everything first and change nothing if any item fails. A batch runs its requests in order and reports each one; with \`"stopOnError": true\` the rest are \`skipped\` after the first failure.

### 10. Change things safely

\`\`\`http
GET /api/folders/f_launch
→ 200 { "folder": { "id": "f_launch", "name": "Launch", "etag": "1765300000000", … } }

PATCH /api/folders/f_launch
If-Match: "1765300000000"
{ "name": "Launch 2026" }
→ 412 { "error": { "code": "precondition_failed", "message": "…", "hint": "…", "details": { "etag": "1765300200000" }, … } }

DELETE /api/folders/f_launch?dryRun=true
→ 200 { "id": "f_launch", "dryRun": true, "deleted": false,
        "removes": { "folders": 3, "videos": 12, "comments": 40, "files": 24, "bytes": 81604378624 }, … }
\`\`\`

On \`412\`, someone changed it since you read it: read again, re-apply your change, retry with the new etag.

### 11. A review queue across the team

\`\`\`http
GET /api/comments?status=open&ancestor=f_launch&mentions=me&sort=-created
→ 200 { "data": [ { "id": "c_q", "text": "@Ada can you check the grade?", "videoId": "v_launch3", "folderId": "f_launch", … } ],
        "nextCursor": null }
\`\`\`

Filters combine: \`video\`, \`stack\`, \`folder\`, \`ancestor\`, \`status\`, \`author\`, \`mentions\`, \`after\`, \`q\`.

### 12. React to changes

Poll the event log with a cursor (long-poll up to 25 seconds):

\`\`\`http
GET /api/events?types=comment.created,video.ready&wait=25
→ 200 { "data": [ { "id": 1041, "type": "video.ready", "videoId": "v_a001", "folderId": "f_launch", "data": { "video": { … } }, … } ],
        "nextCursor": "1041" }

GET /api/events?cursor=1041&types=comment.created,video.ready&wait=25
\`\`\`

Or subscribe a URL:

\`\`\`http
POST /api/webhooks
{ "url": "https://example.com/kinema", "eventTypes": ["comment.created"], "folderIds": ["f_launch"] }
→ 201 { "webhook": { "id": "w_1", … }, "secret": "…" }   (the secret is shown once)
\`\`\`

Each delivery is a \`POST\` of one event as JSON with \`Kinema-Signature: t=<unix seconds>,v1=<hex>\`, where \`v1\` is HMAC-SHA256 of \`"<t>.<raw body>"\` with the secret. Verify it and reject old timestamps. Failed deliveries retry with backoff; a subscription failing for 3 days is disabled (re-enable with \`PATCH { "enabled": true }\`). \`POST /webhooks/:id/test\` sends a test event (recorded with \`test: true\`). You only receive events your key's scopes and folders allow.

Event types: ${EVENT_TYPES.map((t) => `\`${t}\``).join(", ")}.`;

/** Error codes: one row per code, each with an anchor that error bodies link to (`docs`). */
function errorsSection(site: Site): string {
	const rows = ERROR_CODE_LIST.map((code) => {
		const { status, hint } = ERROR_CODES[code];
		return `| ${status} | <a id="error-${code.replaceAll("_", "-")}"></a>\`${code}\` | ${hint} |`;
	});
	return `## Errors and how to recover

Every error is:

\`\`\`json
{ "error": { "code": "insufficient_scope", "message": "This API key lacks the comments:resolve scope.",
             "hint": "…", "docs": "${site.apiOrigin}/docs.md#error-insufficient-scope",
             "details": { "missingScopes": ["comments:resolve"] }, "requestId": "req_…" } }
\`\`\`

Branch on \`code\` (the list below is closed: no other codes are returned), follow \`hint\`, show \`message\`. \`details\` carries structured extras where noted (\`missingScopes\`, the current \`etag\`, the failing field). 5xx errors are safe to retry with backoff, with the same \`Idempotency-Key\`. Over MCP, an error comes back as a tool result with \`isError: true\` and text \`"<status> <code>: <message> Hint: <hint>"\`.

| Status | code | What to do |
| --- | --- | --- |
${rows.join("\n")}`;
}

const MCP_SECTION = (site: Site) => `## MCP

Add the server to Claude Code:

\`\`\`sh
${mcpSetup(site)}
\`\`\`

Or in any client's JSON config:

\`\`\`json
${mcpJsonConfig(site)}
\`\`\`

\`tools/list\` shows only what your key's effective scopes allow, and stays small (a few thousand tokens) however many operations the API has: the composite tools below, which answer common questions in one call, plus two generic tools. \`api\` calls any operation by its id (\`{"op": "comments.create", "args": {"videoId": "…", "text": "…", "timestampSeconds": 12}}\`): its description lists every operation your key can use as \`id(required, optional?)\` with a one-line summary (small enums inline: \`format?:json|csv|ale\`); \`args\` holds the path, query and body fields in one object; writes take \`idempotencyKey\` and \`PATCH\` operations \`ifMatch\` next to \`args\`. It returns the API's JSON as text without its null fields (a missing field is null; the last page of a list has no \`nextCursor\`), and errors as tool errors. \`api_schema\` returns the full description and JSON Schema of the args of up to 10 operations, for enums, units and defaults; large nested objects (a drawing, camera metadata) are listed by their field names unless you pass \`full: true\`. Through \`api\`, \`search.query\` defaults to \`view=compact\`. File bytes never pass through MCP: a file up to ${MAX_PUT_UPLOAD_BYTES / MIB} MiB goes up in one HTTP \`PUT /api/videos/:videoId/files/source\` with your key (recipe 5), larger ones in parts (recipe 7).

Prefer one typed tool per operation? Connect to \`${mcpUrl(site)}?tools=ops\`: the same server also lists a tool per operation, named after its id with dots as underscores (\`videos_get\`, \`comments_bulk\`), with output schemas. That list is around 40–70k tokens for a broad key. There is also a \`review_cut\` prompt and a \`kinema://docs\` resource with this guide.

| To | Use |
| --- | --- |
| get your bearings | \`kinema_overview\` |
| find a folder, video, comment or spoken line | \`find\` |
| see and hear a video | \`watch_video\` (then \`api\` \`media.frames\` with \`t\` for specific moments) |
| read a cut's feedback | \`review_summary\` |
| act on one comment | \`comment_context\` (thread, frame, drawing, transcript), then \`api\` \`comments.create\` (reply with \`parentId\`) or \`comments.update\` (\`resolved\`) |
| resolve or post many notes | \`api\` \`comments.bulk\` |
| set the review state | \`api\` \`videos.update\` with \`workflowStatus\` |
| new version or variant | \`api\` \`versions.create\`, \`variants.create\`, then \`videos.update\` with \`picked\` |
| upload a local file | \`upload_instructions\`, then the CLI or the listed calls |
| bring in a file from a URL | \`api\` \`files.import\`, then \`wait_for_video_ready\` |
| wait for processing | \`wait_for_video_ready\` |
| follow changes over time | \`api\` \`events.list\` with \`cursor\` = the last \`nextCursor\` |
| any other operation | \`api\` (and \`api_schema\` for its fields) |`;

/** The hand-written guide, with this deployment's addresses. */
export const guide = (site: Site) =>
	[
		INTRO(site),
		CONCEPTS,
		AUTH(site),
		CONVENTIONS,
		RECIPES(site),
		ATTACHMENT_RECIPES,
		SELECT_GUIDE,
		SOCIAL_RECIPES,
		QC_RECIPES,
		STORAGE_RECIPES,
		CONFORM_RECIPES,
		MEDIA_INDEX_RECIPES,
		errorsSection(site),
		MCP_SECTION(site),
	].join("\n\n");

// ---------------------------------------------------------------------------
// Generated reference

/** "- `name` (query, integer, optional): description" for each field of an object schema. */
function fieldLines(schema: z.ZodType | undefined, location: string): string[] {
	if (!schema) return [];
	const json = requestJsonSchema(schema) as {
		properties?: Record<string, Record<string, unknown>>;
		required?: string[];
	};
	if (!json.properties) return [`- ${location}: ${schemaType(json)}`];
	const required = new Set(json.required ?? []);
	return Object.entries(json.properties).map(([name, field]) => {
		const type = schemaType(field);
		const flag = location === "path" || required.has(name) ? "required" : "optional";
		const description = typeof field.description === "string" ? `: ${field.description}` : "";
		const fallback =
			field.default !== undefined && !description.includes("Default")
				? ` Default ${JSON.stringify(field.default)}.`
				: "";
		return `- \`${name}\` (${location}, ${type}, ${flag})${description}${fallback}`;
	});
}

function schemaType(field: Record<string, unknown>): string {
	if (typeof field.$ref === "string") return field.$ref.split("/").pop() ?? "object";
	if (Array.isArray(field.enum)) return field.enum.map((v) => JSON.stringify(v)).join(" | ");
	if (field.const !== undefined) return JSON.stringify(field.const);
	if (Array.isArray(field.anyOf)) {
		return (field.anyOf as Record<string, unknown>[]).map(schemaType).join(" or ");
	}
	if (field.type === "array") {
		const items = (field.items ?? {}) as Record<string, unknown>;
		return `array of ${schemaType(items)}`;
	}
	return typeof field.type === "string" ? field.type : "object";
}

/** The response's name: its registered id, else a short outline of its fields. */
function responseName(schema: z.ZodType): string {
	const id = (schema.meta() as { id?: string } | undefined)?.id;
	if (id) return id;
	const json = requestJsonSchema(schema) as { properties?: Record<string, Record<string, unknown>> };
	if (json.properties) {
		return `{ ${Object.entries(json.properties)
			.map(([k, v]) => `${k}: ${schemaType(v)}`)
			.join(", ")} }`;
	}
	return schemaType(json as Record<string, unknown>);
}

const AREA_TITLES: Record<string, string> = {
	whoami: "Identity and team",
	team: "Identity and team",
	members: "Identity and team",
	invites: "Identity and team",
	folders: "Folders",
	trash: "Recently deleted",
	metadata: "Custom metadata",
	search: "Search",
	videos: "Videos",
	versions: "Versions and variants",
	variants: "Versions and variants",
	links: "Links between cuts and raw clips",
	files: "Files and uploads",
	uploads: "Files and uploads",
	media: "Media for agents (playback, frames, transcripts)",
	comments: "Comments",
	selects: "Selects and stringouts",
	stringouts: "Selects and stringouts",
	collections: "Collections",
	events: "Events",
	webhooks: "Webhooks",
	keys: "API keys",
	audit: "Audit log",
	batch: "Batch",
	rooms: "Realtime sockets (web app only)",
	qc: "Quality checks (QC)",
	shots: "Shots and the media index",
	views: "Seen-by (views)",
	reactions: "Reactions",
	notifications: "Notifications",
};

type Example = Operation["examples"][number];

function requestLine(op: Operation, example: Example): string {
	let path = op.path.replace(/:([A-Za-z]+)/g, (_, name: string) => example.params?.[name] ?? `:${name}`);
	if (example.query && Object.keys(example.query).length > 0) {
		path += `?${Object.entries(example.query)
			.map(([k, v]) => `${k}=${String(v)}`)
			.join("&")}`;
	}
	return `${op.method} /api${path}`;
}

function exampleBlock(op: Operation, example: Example): string {
	const lines = [requestLine(op, example)];
	for (const [name, value] of Object.entries(example.headers ?? {})) lines.push(`${name}: ${value}`);
	if (example.body !== undefined) lines.push(JSON.stringify(example.body, null, 2));
	lines.push(`→ ${example.response.status}`);
	lines.push(JSON.stringify(example.response.body, null, 2));
	return [example.title ? `*${example.title}*` : "", "```http", ...lines, "```"].filter(Boolean).join("\n");
}

function operationEntry(op: Operation): string {
	const mcp = op.mcp === false ? "not over MCP" : `MCP \`api\` (\`${toolName(op.id)}\` with ?tools=ops)`;
	const scope = op.scope ? `scope \`${op.scope}\`` : "no scope needed";
	const role =
		op.minRole === "admin" ? "; admins only" : op.minRole === "member" ? "; members and admins" : "";
	const access =
		op.access === "refused"
			? "; refused to keys limited to folders or kinds"
			: op.access === "filtered"
				? "; results limited to what the key can see"
				: "";
	const fields = [
		...fieldLines(op.params, "path"),
		...fieldLines(op.query, "query"),
		...fieldLines(op.body, "body"),
	];
	const notes: string[] = [];
	if (op.rawBody) notes.push(`Body: ${op.rawBody.contentType}. ${op.rawBody.description}`);
	if (op.expand) notes.push(`expand: ${op.expand.map((e) => `\`${e}\``).join(", ")}.`);
	if (op.bodyScopes) {
		notes.push(
			`Field scopes: ${Object.entries(op.bodyScopes)
				.map(([field, s]) => `\`${field}\` needs \`${s}\``)
				.join(", ")}.`,
		);
	}
	const accepts = [
		acceptsIdempotencyKey(op) ? "`Idempotency-Key`" : null,
		op.ifMatch ? "`If-Match`" : null,
		op.dryRun ? "`?dryRun=true`" : null,
	].filter(Boolean);
	if (accepts.length > 0) notes.push(`Accepts ${accepts.join(", ")}.`);
	if (op.events.length > 0) notes.push(`Emits ${op.events.map((e) => `\`${e}\``).join(", ")}.`);
	if (op.errors && op.errors.length > 0) {
		notes.push(
			`Errors to expect: ${op.errors.map((e) => `[\`${e}\`](#error-${e.replaceAll("_", "-")})`).join(", ")}.`,
		);
	}
	if (op.alsoReturns) notes.push(`Also returns ${op.alsoReturns.map((t) => `\`${t}\``).join(", ")}.`);
	return [
		`### \`${op.method} /api${op.path}\``,
		"",
		`**${op.summary}.** ${op.description}`,
		"",
		`\`${op.id}\` · ${scope}${role}${access} · ${mcp} · ${op.status} \`${responseName(op.response)}\``,
		...(fields.length > 0 ? ["", ...fields] : []),
		...(notes.length > 0 ? ["", ...notes] : []),
		"",
		...op.examples.map((e) => exampleBlock(op, e)),
	].join("\n");
}

export function operationReference(): string {
	const sections = new Map<string, string[]>();
	for (const op of OPS) {
		const area = AREA_TITLES[op.id.split(".")[0] ?? ""] ?? "Other";
		sections.set(area, [...(sections.get(area) ?? []), operationEntry(op)]);
	}
	return [...sections.entries()].map(([area, ops]) => `## ${area}\n\n${ops.join("\n\n")}`).join("\n\n");
}

export function agentToolReference(): string {
	return [
		...AGENT_TOOLS.map((t) => {
			const needs = t.requires.length === 0 ? "no scope" : t.requires.map((s) => `\`${s}\``).join(", ");
			return `- \`${t.name}\` (needs ${needs}): ${t.description}`;
		}),
		"- `api` (each operation needs its own scope): call any operation by id with `{op, args}`; its description indexes the operations your key can use.",
		"- `api_schema` (no scope): the description and JSON Schema of the args of up to 10 operations.",
	].join("\n");
}

export function docsMarkdown(site: Site): string {
	return [
		"# Kinema API and MCP guide for agents",
		"",
		guide(site),
		"",
		"## Composite MCP tools",
		"",
		agentToolReference(),
		"",
		"# Operation reference",
		"",
		"Generated from the operation registry (shared/operations.ts), like the OpenAPI document: every operation there has the same `operationId`. Paths are relative to the host.",
		"",
		operationReference(),
		"",
	].join("\n");
}

export function llmsTxt(site: Site): string {
	const ops = OPS.map((op) => {
		const tool = op.mcp === false ? " Not over MCP." : "";
		return `- \`${op.id}\` \`${op.method} /api${op.path}\` (${op.scope ?? "no scope"}): ${op.summary}.${tool}`;
	}).join("\n");
	return `# Kinema

> A video review app: folders of cuts (edits under review, in stacks of versions and variants) and raw clips (camera footage), and comments pinned to timestamps. A JSON API and an MCP server, both authenticated with an API key (\`Authorization: Bearer knm_…\`).

- API base: ${apiBaseUrl(site)}
- MCP (Streamable HTTP): ${mcpUrl(site)}
- Times in videos are seconds; record times are epoch milliseconds; sizes are bytes.
- Lists are \`{ data, nextCursor }\`; pass nextCursor back as \`cursor\`. \`expand=\` inlines related objects. Creates return 201.
- Errors are \`{ "error": { "code", "message", "hint", "docs", "requestId" } }\` with a closed set of codes. Writes take \`Idempotency-Key\`; PATCH takes \`If-Match\`; deletes take \`dryRun=true\`. 429 means wait \`Retry-After\` seconds.
- Each operation needs at most one scope; \`GET /api/whoami\` lists your effective scopes.

## Docs

- [Agent guide](${site.apiOrigin}/docs.md): concepts (versions vs variants), auth, conventions, 12 recipes (orient, find and read notes, reply and resolve, versions and variants, PUT upload, import from URL, multipart upload, frames and transcript, bulk and batch, etags and dry runs, review queue, events and webhooks), errors and recovery, full reference with examples
- [OpenAPI 3.1](${site.apiOrigin}/openapi.json): every operation with request and response schemas, scopes and examples

## MCP setup

\`\`\`sh
${mcpSetup(site)}
\`\`\`

Start with \`kinema_overview\`. Composite tools: ${AGENT_TOOLS.map((t) => `\`${t.name}\``).join(", ")}. Call any operation below with the \`api\` tool (\`{op: "<id>", args}\`; \`api_schema\` for its fields), or connect to ${mcpUrl(site)}?tools=ops for one tool per operation, named after its id with dots as underscores.

## Operations

${ops}
`;
}
