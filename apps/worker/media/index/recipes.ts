// Agent-guide concepts and recipes for the media index (visual and spoken
// search, shots), appended to the guide in apps/worker/mcp/docs.ts (and docs/agents.md).
import { MAX_SHOT_TAGS } from "#shared/operations/media-index.ts";

export const MEDIA_INDEX_RECIPES = `## Recipes: find footage by what's in it

Every playable video is indexed automatically, in the background, within minutes of becoming ready:

- **Shots.** Mux detects the cuts in the picture. Each shot is a span (\`start\` to \`end\`, seconds) with a still, a contact sheet (\`previewUrl\`, one tile per second), \`autoTags\` (what the picture shows, from a fixed vocabulary: "a carousel", "a photo taken at night", "a crowd of people", …) and the \`tags\` and \`people\` you set. Clips without detected shots are still indexed, by evenly spaced frames.
- **Frames.** Stills sampled through each shot are embedded, so \`types=frames\` matches a description of the picture ("night shots of the carousel"), not words in a title.
- **Speech.** The transcript is embedded in 30-second chunks, so \`types=speech\` finds what is said by meaning ("talks about the budget") where \`types=transcripts\` finds exact words.

\`GET /api/videos/:id/index\` says how far a video's index is: \`status\` (not_indexed, queued, running, ready, partial when Mux gave up on a step, failed), each step, and counts. \`video.indexed\` fires when it becomes searchable. Media search types are opt-in (name them in \`types\`) and need media:read; a hit is a time range in one clip, best first, with \`videoId\`, \`t\` to \`end\`, \`score\`, \`source\` (visual, speech, tag or person) and a signed \`thumbnailUrl\` (6 hours). Hits obey the key's folders and kinds like every other search result.

### Find night shots of the carousel

\`\`\`http
GET /api/search?q=night%20shots%20of%20the%20carousel&types=frames,shots&ancestor=f_shoot
→ 200 { "data": [
    { "type": "frame", "id": "v_c0143", "videoId": "v_c0143", "title": "C0143", "t": 12.4, "end": 31.9, "score": 0.68,
      "source": "visual", "thumbnailUrl": "https://image.mux.com/…", "shotId": "sh_9f2", "snippet": "a carousel, a photo taken at night", … },
    { "type": "shot", "videoId": "v_c0151", "t": 0, "end": 8.2, "score": 0.62, "source": "tag", "snippet": "a photo taken at night", … } ],
  "nextCursor": null }
\`\`\`

Open the moment with \`GET /api/videos/v_c0143/frames?t=12.4\` (or play from \`t\`), and leave a note there with \`timestampSeconds\`. Scores are comparable within one type, not across types. Phrase visual queries as a description of the picture; nothing comes back when nothing is a good match.

### Tag people on shots, then search them

\`\`\`http
GET /api/videos/v_c0143/shots
→ 200 { "data": [ { "id": "sh_9f2", "index": 0, "start": 0, "end": 31.9, "thumbnailUrl": "…", "previewUrl": "…",
                    "tags": [], "people": [], "autoTags": ["a carousel", "a photo taken at night"], "etag": "…" }, … ], … }

PATCH /api/shots/sh_9f2
If-Match: "…"
{ "people": ["Ryan", "Maya"], "tags": ["hero"] }
→ 200 { "shot": { "id": "sh_9f2", "people": ["Ryan", "Maya"], "tags": ["hero"], … } }

GET /api/search?q=ryan&types=shots
→ 200 { "data": [ { "type": "shot", "videoId": "v_c0143", "shotId": "sh_9f2", "t": 0, "end": 31.9, "score": 1, "source": "person", … } ], … }
\`\`\`

\`tags\` and \`people\` replace what was there (up to ${MAX_SHOT_TAGS} each; repeats differing only in case are dropped); send an empty list to clear one. Shot search matches any part of a tag or name ("ryan" finds "Ryan Gosling"). Tags and people survive re-indexing: when Mux's shots change, each new shot inherits from the old shot it overlaps most. Changes fire \`video.shot.updated\`.

### Re-index a video

\`POST /api/videos/:id/index\` (media:process, members) re-runs everything and answers \`202\` with the index status; poll \`GET /api/videos/:id/index\` or wait for \`video.indexed\`. \`{ "requestShots": true }\` (the default) asks Mux to detect shots on videos uploaded before shot detection was on. A video that isn't playable yet is \`409 not_ready\`; it is indexed by itself when it becomes ready.`;
