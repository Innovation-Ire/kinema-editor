// Agent-guide recipe for offline editing (proxies + conform map), appended to
// the guide in apps/worker/mcp/docs.ts (and docs/agents.md).
import {
	CONFORM_URL_TTL_SECONDS,
	MAX_CONFORM_CLIPS,
	MAX_PREPARE_PROXIES,
} from "#shared/operations/conform.ts";

export const CONFORM_RECIPES = `## Recipes: offline editing with proxies

### Pull a folder's proxies and a conform map, then relink to the originals

An editor (or an agent preparing a drive) cuts from small proxies and conforms back to the camera originals by file name and source timecode.

\`\`\`http
GET /api/folders/f_shoot/conform                                   (scope media:download)
→ 200 { "folder": { "id": "f_shoot", "name": "Shoot" },
        "summary": { "clips": 214, "proxiesReady": 190, "proxiesMissing": 24, … },
        "data": [ { "videoId": "v_c0040", "folderPath": "Day 1/A cam", "reel": "C0040", "clipName": "C0040",
                    "startTimecode": "00:18:40:00", "endTimecode": "00:22:13:00", "timecodeRate": 24, "frameRate": 23.976,
                    "durationFrames": 5112, "width": 3840, "height": 2160, "codec": "AVC_3840_2160_H422IP@L51",
                    "original": { "filename": "C0040.MP4", "sha256": "…", "verification": "match", "url": null, … },
                    "proxy": { "status": "ready", "source": "file", "filename": "C0040.mov", "url": "https://…", … } }, … ],
        "nextCursor": null }
\`\`\`

1. Download each \`proxy.url\` to \`<folderPath>/<proxy.filename>\` (URLs last ${CONFORM_URL_TTL_SECONDS / 3600} hours; read the map again for fresh ones). The proxy is named like the original (C0040.MP4 → C0040.mov), which is what relinking matches.
2. Clips with \`proxy.status: "missing"\` have no proxy file. \`POST /api/conform/proxies { "folderId": "f_shoot" }\` (scope \`media:process\`; it costs Mux preparation and storage) asks Mux for a 720p MP4 of each one's review encode, ${MAX_PREPARE_PROXIES} clips per call (\`remaining\` says how many are left). They read \`preparing\`, then \`ready\` within minutes; read the map again.
3. Save the map next to the proxies: \`?format=ale\` (Avid Log Exchange: Name, Tape, Start/End source timecode, Source File, camera, SHA-256), \`?format=csv\` (every field and URL) or the JSON.
4. Conform. **Premiere**: Attach Proxies (or Link Media) to the originals by file name; untick Media Start for Mux renditions. **Resolve**: Link Proxy Media, or relink by file name; Conform Lock matches reel + timecode from the ALE. **Avid**: import the ALE, then relink by Tape and timecode. \`original.sha256\` checks the originals on the drive.

Proxy files uploaded from the camera keep its timecode; Mux renditions start at 00:00:00:00. Stamp the camera's timecode on a rendition with \`ffmpeg -i C0041.mp4 -c copy -timecode 00:22:20:00 C0041_tc.mp4\` (the CLI's \`kinema conform --timecode\` does this for every rendition). For a cut's raw clips, or a search's hits, use \`POST /api/conform { "videoIds": [...] }\`; \`originals=true\` also signs the originals (each can be many GB). Maps hold up to ${MAX_CONFORM_CLIPS} clips per page (\`nextCursor\`, or the \`Kinema-Next-Cursor\` header for csv and ale).`;
