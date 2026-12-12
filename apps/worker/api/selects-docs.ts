// Agent guide text for selects, stringouts and collections: concepts and
// recipes, joined into the guide by apps/worker/mcp/docs.ts (served at /docs.md,
// written to docs/agents.md by `bun scripts/gen-docs.ts`).
import {
	DEFAULT_TIMELINE_RATE,
	MAX_BULK_SELECTS,
	MAX_COLLECTION_VIDEOS,
	MAX_STRINGOUT_ITEMS,
	SELECT_COLORS,
} from "#shared/schemas/selects.ts";

export const SELECT_GUIDE = `## Selects, stringouts and collections

- **Selects.** A select is a named range of one video (a subclip): \`{ videoId, start, end, name, note, tags, color }\`, mostly on raw clips, but cuts work too. \`start\` and \`end\` are seconds from the start of the file (send timecodes if you like: \`"00:00:12:12"\` at the video's frame rate, or \`"00:00:12.500"\`), with \`0 <= start < end <= durationSeconds\`. Responses echo \`startTimecode\`, \`endTimecode\` and \`durationSeconds\`. Tags are free-form (\`hero\`, \`broll\`); \`color\` is one of ${SELECT_COLORS.map((c) => `\`${c}\``).join(", ")}. A select made with an API key carries \`createdBy.via\`. \`GET /selects\` is team-wide with filters (\`video\`, \`stack\`, \`folder\`, \`ancestor\`, \`tag\`, \`q\`, \`createdBy\`, \`kind\`, \`color\`), and \`POST /selects/bulk\` makes up to ${MAX_BULK_SELECTS} at once, all or nothing.
- **Stringouts.** A stringout is an ordered list of selects from any videos (up to ${MAX_STRINGOUT_ITEMS} items; a select may appear more than once, each place with its own \`note\`): the first assembly of an edit. \`PUT /stringouts/:id/items\` replaces the order (send \`If-Match\`), \`POST /stringouts/:id/items\` appends or inserts (\`at\`). \`GET /stringouts/:id/timeline?format=otio|edl|csv\` exports it for an NLE. Deleting a select takes it out of every stringout.
- **Collections.** A saved group of videos. **Manual**: a list you \`add\` to and \`remove\` from (up to ${MAX_COLLECTION_VIDEOS}). **Smart**: \`filter\` is a stored \`GET /videos\` query (the same parameters, minus \`limit\`, \`cursor\` and \`expand\`), validated against that operation and run live on every read, so new matching footage appears by itself. \`GET /collections/:id/videos\` pages through either.
- **Who sees what.** A select is visible when its video is. Stringouts and collections are filed in a folder (\`folderId\`) or at team level (null); a folder-limited key sees only those inside its folders and must file new ones there. Inside them, items and members on videos outside the key's folders or kinds are left out and counted (\`hiddenItemCount\`, \`hiddenVideoCount\`), never shown, in lists, exports, batch and events alike; a smart collection is evaluated as the reader, so sharing one never shows anyone more than \`GET /videos\` would. Scopes: \`selects:read|write|delete\` (stringouts too) and \`collections:read|write\`; reading a collection's videos also needs \`videos:read\`.

### Mark selects from a transcript search, then build a stringout

\`\`\`http
GET /api/search?q=built%20it%20for%20editors&types=transcripts&ancestor=f_launch
→ 200 { "data": [ { "type": "transcript", "id": "v_raw_a001", "title": "A001_C014", "t": 12.5,
                    "snippet": "…and we built it for editors, not…", "path": [ … ] }, … ], "nextCursor": null }

GET /api/videos/v_raw_a001/transcript?from=10&to=25
→ 200 { "status": "ready", "cues": [ { "start": 12.5, "end": 18.25, "text": "And we built it for editors, not for robots." }, … ], … }

POST /api/selects/bulk
{ "create": [
    { "videoId": "v_raw_a001", "start": 12.5, "end": 18.25, "name": "We built it for editors", "tags": ["interview", "hero"], "color": "green" },
    { "videoId": "v_raw_a002", "start": 41, "end": 45.5, "name": "Wide reveal of the studio", "tags": ["broll"], "color": "blue" } ] }
→ 200 { "dryRun": false, "created": [ { "id": "s_hero_line", "startTimecode": "00:00:12:12", "endTimecode": "00:00:18:06", … },
                                      { "id": "s_wide_reveal", … } ] }

POST /api/stringouts
{ "name": "Launch: interview pulls", "folderId": "f_launch",
  "items": [ { "selectId": "s_wide_reveal", "note": "Open on the wide" }, { "selectId": "s_hero_line" } ] }
→ 201 { "stringout": { "id": "so_launch_pulls", "items": [ { "position": 0, "selectId": "s_wide_reveal", "select": { … } }, … ],
                       "itemCount": 2, "hiddenItemCount": 0, "durationSeconds": 10.25, "etag": "1765000000000", … } }

PUT /api/stringouts/so_launch_pulls/items
If-Match: "1765000000000"
{ "items": [ { "selectId": "s_hero_line" }, { "selectId": "s_wide_reveal", "note": "Close on the wide" } ] }
→ 200 { "stringout": { … } }
\`\`\`

Transcript hits give where a line starts (\`t\`); the transcript cues around it give where it ends. Use \`?dryRun=true\` on the bulk call to check every range first. Later, \`GET /selects?createdBy=me&tag=hero\` finds what you marked, and \`POST /stringouts/:id/items\` with \`at\` inserts more in place. Over MCP: \`selects_bulk\`, \`stringouts_create\`, \`stringouts_set_items\`.

### Export a stringout to an NLE (OTIO, EDL, CSV)

\`\`\`http
GET /api/stringouts/so_launch_pulls/timeline?format=otio
→ 200 { "OTIO_SCHEMA": "Timeline.1", "name": "Launch: interview pulls",
        "global_start_time": { "OTIO_SCHEMA": "RationalTime.1", "rate": 24, "value": 86400 },
        "tracks": { "OTIO_SCHEMA": "Stack.1", "children": [ { "OTIO_SCHEMA": "Track.1", "kind": "Video", "children": [
          { "OTIO_SCHEMA": "Clip.2", "name": "Wide reveal of the studio",
            "source_range": { "OTIO_SCHEMA": "TimeRange.1",
                              "start_time": { "OTIO_SCHEMA": "RationalTime.1", "rate": 24, "value": 984 },
                              "duration": { "OTIO_SCHEMA": "RationalTime.1", "rate": 24, "value": 108 } },
            "media_references": { "DEFAULT_MEDIA": { "OTIO_SCHEMA": "ExternalReference.1", "target_url": "A002_C003.mov", … } },
            "active_media_reference_key": "DEFAULT_MEDIA", "markers": [ { "OTIO_SCHEMA": "Marker.2", "color": "BLUE", … } ], … },
          … ] } ] }, "metadata": { "kinema": { "stringoutId": "so_launch_pulls", "rate": 24, "hiddenItemCount": 0, … } } }

GET /api/stringouts/so_launch_pulls/timeline?format=edl
→ 200 (text/plain)
TITLE: Launch: interview pulls
FCM: NON-DROP FRAME

001  A002_C003 AA/V  C        00:00:41:00 00:00:45:12 01:00:00:00 01:00:04:12
* FROM CLIP NAME: A002_C003.mov
* COMMENT: Wide reveal of the studio | Open on the wide

002  A001_C014 AA/V  C        00:00:12:12 00:00:18:06 01:00:04:12 01:00:10:06
* FROM CLIP NAME: A001_C014.mov
* COMMENT: We built it for editors
\`\`\`

Save the OTIO body as \`pulls.otio\` and import it in DaVinci Resolve (File › Import › Timeline), or convert it with OpenTimelineIO's \`otioconvert\` (e.g. to FCP XML for Premiere). Clips point at the original file names; relink to your local media by name. Rules worth knowing:

- **Frame rates.** OTIO clips use their own video's frame rate. The timeline rate (the EDL and CSV timecodes, OTIO's \`global_start_time\`) is \`rate=\` if you give it, else the most common frame rate among the items' videos, else ${DEFAULT_TIMELINE_RATE}; clips whose video has no known frame rate use it and are marked \`metadata.kinema.frameRateAssumed: true\`. Times snap to the nearest frame; a clip is at least one frame.
- **Timecode.** Non-drop-frame. Record starts at \`01:00:00:00\` (\`startTimecode=\` changes it). Source timecode counts from \`00:00:00:00\` at the start of the file: Kinema doesn't read embedded camera timecode, so relink by file name, not by timecode.
- **EDL reels** are the original file name's stem with anything but letters, digits, \`_\` and \`-\` turned into \`_\`, at most 32 characters (strict CMX3600 allows 8, which would merge camera file names); \`FROM CLIP NAME\` keeps the full name.
- **CSV** has one row per item: ids, names, notes, tags, file and reel, seconds, frame rate, and source and record timecodes.
- Items on videos your key can't see are left out; the \`Kinema-Hidden-Items\` header (and OTIO metadata) says how many.`;
