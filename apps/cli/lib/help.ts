// `kinema help`, `kinema help <command>` and `kinema help recipes`: one entry
// per command, also printed as JSON (`kinema help --json`) for agents that
// want the catalog.

import { SCOPE_PRESETS } from "#shared/api.ts";
import { MAX_PUT_UPLOAD_BYTES, WORKFLOW_STATUSES } from "#shared/contract.ts";
import { API_SERVER } from "./api.ts";
import { CONFORM_HELP } from "./commands/conform.ts";

export type CommandHelp = {
	name: string;
	group: "auth" | "browse" | "review" | "organise" | "edit" | "media" | "upload" | "automation";
	summary: string;
	usage: string[];
	options?: [string, string][];
	examples: string[];
};

const presets = Object.keys(SCOPE_PRESETS).join("|");
const putLimit = `${Math.round(MAX_PUT_UPLOAD_BYTES / 1024 ** 2)} MiB`;
const LIST_OPTIONS: [string, string][] = [
	["--limit <n>", "page size, 1 to 200 (default 50)"],
	["--cursor <c>", "the page after this one (nextCursor)"],
	["--all", "every page"],
];
const IF_MATCH: [string, string] = [
	"--if-match <etag>",
	"only if unchanged since you read it (412, exit 5, otherwise)",
];

export const COMMANDS: CommandHelp[] = [
	{
		name: "login",
		group: "auth",
		summary: "Store an API key (Keychain), or sign in with Cloudflare Access (Access servers only)",
		usage: ["kinema login --key [--server <url>]", "kinema login [--server <url>]"],
		options: [
			["--key", "read an API key from stdin, or prompt for it without echo; checked, then stored"],
			["--server <url>", `with --key, default ${API_SERVER}`],
		],
		examples: ["pbpaste | kinema login --key", "kinema login --key        # prompts, no echo"],
	},
	{
		name: "logout",
		group: "auth",
		summary: "Remove the stored API key",
		usage: ["kinema logout [--server <url>]"],
		examples: ["kinema logout"],
	},
	{
		name: "whoami",
		group: "auth",
		summary: "Show the user, the team, the key, its effective scopes and constraints",
		usage: ["kinema whoami"],
		examples: ["kinema whoami --json | jq .effectiveScopes"],
	},
	{
		name: "ls",
		group: "browse",
		summary: "List top-level folders, or a folder's subfolders and videos",
		usage: ["kinema ls [folderId] [--all]"],
		options: [...LIST_OPTIONS, ["", "with a folder: --all reads subfolders and videos past the inline cap"]],
		examples: ["kinema ls", "kinema ls fld_123 --json | jq '.folder.videos.data[].id'"],
	},
	{
		name: "find",
		group: "browse",
		summary: "Search folders, videos, comments, transcripts, and what's in the picture or said",
		usage: ["kinema find <query> [--types a,b] [--folder <id>] [--kind cut|raw]"],
		options: [
			["--types", "folders,videos,comments,transcripts (default: all)"],
			["", "frames (in the picture), speech (said, by meaning), shots (tags, people): timed hits"],
			["", "a timed hit prints: video  t–end  source  score  title  shot"],
			["--folder <id>", "only inside this folder (and below)"],
			...LIST_OPTIONS,
		],
		examples: [
			"kinema find \"launch cut\" --types videos --json | jq -r '.data[].id'",
			'kinema find "night shots of the carousel" --types frames,shots --kind raw',
		],
	},
	{
		name: "video",
		group: "browse",
		summary: "Show a video: status, files, versions and variants, linked clips, etag",
		usage: ["kinema video <videoId>"],
		examples: ["kinema video vid_123", "kinema video vid_123 --json | jq .video.status"],
	},
	{
		name: "versions",
		group: "browse",
		summary: "List a stack's versions, each with its variants (picked and head marked)",
		usage: ["kinema versions <videoId>"],
		examples: ["kinema versions vid_123", "kinema versions vid_123 --json | jq '.data[-1].pickedId'"],
	},
	{
		name: "comments",
		group: "review",
		summary: "List a video's comments, or comments across the team",
		usage: [
			"kinema comments <videoId> [--open]",
			"kinema comments [--open] [--mentions-me] [--folder <id>] [--stack <videoId>]",
		],
		options: [
			["--open", "only unresolved threads"],
			["--mentions-me", "only comments that @mention you"],
			["--folder <id>", "only on videos in this folder (and below)"],
			["--stack <id>", "only on this stack (every version and variant)"],
			...LIST_OPTIONS,
		],
		examples: ["kinema comments vid_123 --open", "kinema comments --open --mentions-me --json"],
	},
	{
		name: "comment",
		group: "review",
		summary: "Comment at a time or over a range, optionally with a drawing, or reply",
		usage: [
			'kinema comment <videoId> --at <time> [--to <time>] [--annotation file.json] "text"',
			'kinema comment <videoId> --reply-to <commentId> [--at <time>] "text"',
		],
		options: [
			[
				"--at <time>",
				"seconds (83.5), m:ss (1:23.5), mm:ss:ff (1:23:12, frames), hh:mm:ss:ff or hh:mm:ss.mmm",
			],
			["--to <time>", "end of a range comment (--at is the start)"],
			["--annotation <f>", "a drawing (JSON, shared/annotations.ts; - for stdin), checked before sending"],
			["--reply-to <id>", "reply to a comment; --at defaults to its time"],
			['"-"', "as the text: read it from stdin"],
		],
		examples: [
			'kinema comment vid_123 --at 1:23.5 "Hold this shot a beat longer"',
			'kinema comment vid_123 --at 0:12 --to 0:18 "Too long; trim to 4 s"',
			'kinema comment vid_123 --reply-to cmt_9 --at 0:42 --annotation box.json "Fixed here"',
		],
	},
	{
		name: "resolve",
		group: "review",
		summary: "Resolve a comment",
		usage: ["kinema resolve <commentId> [--if-match <etag>]"],
		options: [IF_MATCH],
		examples: ["kinema resolve cmt_9"],
	},
	{
		name: "reopen",
		group: "review",
		summary: "Reopen a resolved comment",
		usage: ["kinema reopen <commentId> [--if-match <etag>]"],
		examples: ["kinema reopen cmt_9"],
	},
	{
		name: "status-set",
		group: "review",
		summary: "Set a video's review status",
		usage: [`kinema status-set <videoId> <${WORKFLOW_STATUSES.join("|")}> [--if-match <etag>]`],
		options: [IF_MATCH],
		examples: ["kinema status-set vid_123 done"],
	},
	{
		name: "pick",
		group: "review",
		summary: "Pick a variant: it becomes its version's choice (and the stack's head if newest)",
		usage: ["kinema pick <videoId> [--if-match <etag>]"],
		options: [IF_MATCH],
		examples: ["kinema pick vid_steel"],
	},
	{
		name: "variant",
		group: "organise",
		summary: "Rename a variant",
		usage: ['kinema variant rename <videoId> "<name>" [--if-match <etag>]'],
		options: [IF_MATCH],
		examples: ['kinema variant rename vid_steel "Steel grey"'],
	},
	{
		name: "mkdir",
		group: "organise",
		summary: "Create a folder",
		usage: ["kinema mkdir <name> [--parent <folderId>]"],
		examples: ['kinema mkdir "Day 2 selects" --parent fld_123'],
	},
	{
		name: "mv",
		group: "organise",
		summary: "Move a video (with its whole stack) or a folder (--to root for the top level)",
		usage: ["kinema mv <videoId|folderId> --to <folderId|root> [--if-match <etag>]"],
		options: [IF_MATCH],
		examples: ["kinema mv vid_123 --to fld_456"],
	},
	{
		name: "rm",
		group: "organise",
		summary: "Delete a video (or its whole stack), or a folder and everything in it",
		usage: ["kinema rm <videoId|folderId> --dry-run", "kinema rm <videoId|folderId> [--all-versions] --yes"],
		options: [
			["--dry-run", "say what would be deleted, delete nothing"],
			["--yes, -y", "required to delete (without it, rm is a dry run that exits 2)"],
			["--all-versions", "a video's every version and variant"],
		],
		examples: ["kinema rm fld_123 --dry-run", "kinema rm vid_123 --all-versions --yes"],
	},
	{
		name: "link",
		group: "organise",
		summary: "Link raw clips to the cut edited from them",
		usage: [
			"kinema link add <cutId> <rawId...>",
			"kinema link rm <cutId> <rawId...>",
			"kinema link set <cutId> [rawId...]",
		],
		options: [["set", "exactly these links (none clears them); `link <cutId> <rawId...>` is add"]],
		examples: ["kinema link add vid_cut vid_raw1 vid_raw2", "kinema link rm vid_cut vid_raw2"],
	},
	{
		name: "storage",
		group: "organise",
		summary: "Storage used, by class, kind and folder, and its monthly cost",
		usage: ["kinema storage [--folder <id>]"],
		options: [["--folder <id>", "that folder and everything below it (default: the whole team)"]],
		examples: ["kinema storage", "kinema storage --folder fld_123 --json | jq .storage.cost"],
	},
	{
		name: "verify",
		group: "organise",
		summary: "Re-hash a stored file and compare it with its SHA-256 (admins)",
		usage: ["kinema verify <videoId> [--role source|proxy] [--wait]"],
		options: [
			["--role", "source (the original, default) or proxy"],
			["--wait", "wait for the job; exits 1 on a mismatch or a failed job"],
		],
		examples: ["kinema verify vid_123 --wait"],
	},
	{
		name: "selects",
		group: "edit",
		summary: "Named ranges of a video (subclips): list, add, delete, tag",
		usage: [
			"kinema selects [ls] [--video <id>] [--stack <id>] [--folder <id>] [--tag a,b] [--kind cut|raw] [--color c] [--search text] [--mine] [--sort s]",
			"kinema selects add <videoId> --in <time> --out <time> [--name n] [--tag a,b] [--color c] [--note text]",
			"kinema selects rm <selectId> [--dry-run] [--yes]",
			"kinema selects tag <selectId> [tag...] [--add a,b] [--rm c]",
		],
		options: [
			["--in, --out", "seconds, m:ss, mm:ss:ff (frames), hh:mm:ss:ff or hh:mm:ss.mmm"],
			["--folder <id>", "ls: selects on videos in this folder and below"],
			["--tag", "ls: any of these tags; add: the select's tags"],
			["--color", "red, orange, yellow, green, cyan, blue, purple or pink"],
			["--sort", "-created (default), created, time (playback order) or name"],
			["rm", "--yes when the select is in stringouts (their items go with it)"],
			["tag", "adds and removes tags; conditional on the select as read (exit 5 if it changed)"],
			...LIST_OPTIONS,
		],
		examples: [
			'kinema selects add vid_raw --in 0:12 --out 0:17.5 --name "Hero line" --tag hero --color green',
			"kinema selects --tag hero --folder fld_day1 --sort time --json | jq -r '.data[].id'",
			"kinema selects tag sel_1 approved --rm maybe",
		],
	},
	{
		name: "stringout",
		group: "edit",
		summary: "Ordered lists of selects, exported as OTIO, EDL or CSV for an NLE",
		usage: [
			"kinema stringout [ls] [--folder <id>] [--search text] [--mine] [--sort s]",
			"kinema stringout show <stringoutId>",
			'kinema stringout new "<name>" [selectId...] [--folder <id>] [--description text]',
			"kinema stringout add <stringoutId> <selectId...> [--at <position>]",
			"kinema stringout order <stringoutId> <selectId...>",
			"kinema stringout export <stringoutId> [--format otio|edl|csv] [-o file]",
		],
		options: [
			["--at", "add: insert before this position (0 = the start); default: the end"],
			["order", "the complete new order (left-out selects are removed); conditional on the read"],
			["export", "to -o, else to stdout; with --json and no -o: {format, filename, content}"],
			...LIST_OPTIONS,
		],
		examples: [
			'kinema stringout new "Interview pulls" sel_1 sel_2 --folder fld_123',
			"kinema stringout order so_1 sel_2 sel_1",
			"kinema stringout export so_1 --format edl -o pulls.edl",
		],
	},
	{
		name: "collection",
		group: "edit",
		summary: "Saved groups of videos: manual lists, or smart (a stored video query, live)",
		usage: [
			"kinema collection [ls] [--folder <id>] [--kind manual|smart] [--search text] [--mine]",
			"kinema collection new \"<name>\" --smart '<filter json>' [--folder <id>] [--description text]",
			'kinema collection new "<name>" --manual [videoId...] [--folder <id>]',
			"kinema collection add|rm <collectionId> <videoId...>",
			"kinema collection videos <collectionId>",
		],
		options: [
			[
				"--smart",
				"GET /videos parameters as JSON: folder, ancestor, kind, status, workflowStatus, q, linkedTo, ...",
			],
			["add, rm", "manual collections only"],
			...LIST_OPTIONS,
		],
		examples: [
			'kinema collection new "Day 1 raw in review" --smart \'{"ancestor":"fld_day1","kind":"raw","workflowStatus":"review"}\'',
			"kinema collection videos col_1 --all --json | jq -r '.data[].id'",
		],
	},
	{
		name: "timeline",
		group: "edit",
		summary: "Comments out as NLE markers; an edit's OTIO or EDL in, linking the raw clips it used",
		usage: [
			"kinema timeline export <videoId> [--format otio|edl|fcpxml|xmeml|csv] [--status all|open|resolved] [-o file]",
			"kinema timeline import <cutId> <file.otio|file.edl> [--mode replace|add] [--dry-run] [--format otio|edl]",
		],
		options: [
			["--format", "export: xmeml is what Premiere imports with markers; fcpxml suits FCP and Resolve"],
			["--status", "export: which comments become markers (default all)"],
			[
				"--mode",
				"import: replace (default) makes the cut's links exactly the matched clips; add keeps others",
			],
			["--dry-run", "import: match, change nothing"],
		],
		examples: [
			"kinema timeline export vid_cut --format xmeml --status open -o notes.xml",
			"kinema timeline import vid_cut edit.edl --dry-run",
		],
	},
	{
		name: "inbox",
		group: "review",
		summary: "Your notifications: mentions, replies, new versions, QC failures",
		usage: [
			"kinema inbox [--all] [--types mention,reply,...] [--limit n] [--cursor c]",
			"kinema inbox --read <notificationId...>",
			"kinema inbox --read-all",
		],
		options: [
			["--all", "read ones too (default: unread only); pages with --limit/--cursor"],
			["--types", "mention, reply, comment_on_upload, new_version, comment_resolved, qc_failed"],
			["--read, --read-all", "mark these, or everything, read"],
		],
		examples: ["kinema inbox", "kinema inbox --json | jq -r '.data[].id' | xargs kinema inbox --read"],
	},
	{
		name: "react",
		group: "review",
		summary: "React to a comment with an emoji, or take the reaction back",
		usage: ["kinema react <commentId> <emoji> [--rm]"],
		options: [["<emoji>", "an emoji, or thumbsup, thumbsdown, heart, joy, tada, eyes, check, fire, pray"]],
		examples: ["kinema react cmt_123 👍", "kinema react cmt_123 eyes --rm"],
	},
	{
		name: "seen",
		group: "review",
		summary: "Who watched a video, how much and which parts",
		usage: ["kinema seen <videoId> [--unseen]"],
		options: [["--unseen", "the team members who haven't started it"], ...LIST_OPTIONS],
		examples: ["kinema seen vid_cut", "kinema seen vid_cut --unseen --json | jq -r '.data[].user.email'"],
	},
	{
		name: "frame",
		group: "media",
		summary: "Get the frame at a time (a signed image URL), optionally saving it",
		usage: ["kinema frame <videoId> --at <time> [--out file.jpg] [--width px]"],
		examples: ["kinema frame vid_123 --at 1:23 --out shot.jpg"],
	},
	{
		name: "frames",
		group: "media",
		summary: "Get evenly spaced frames (a contact sheet), optionally saving them",
		usage: ["kinema frames <videoId> [--count 12] [--out dir/] [--width px]"],
		examples: ["kinema frames vid_123 --count 24 --out frames/"],
	},
	{
		name: "transcript",
		group: "media",
		summary: "Print the spoken-word transcript",
		usage: ["kinema transcript <videoId> [--format text|vtt|json]"],
		examples: ["kinema transcript vid_123 --format vtt > vid_123.vtt"],
	},
	{
		name: "download",
		group: "media",
		summary: "Download the original or the review copy; a rerun resumes",
		usage: ["kinema download <videoId> [--role source|proxy] [--out path]"],
		options: [
			["--role", "source (the original) or proxy (review copy); default: the original if it is there"],
			["--out", "file or directory; default: the file's name in the current directory"],
		],
		examples: ["kinema download vid_123 --role proxy --out ~/Downloads/"],
	},
	{
		name: "clip",
		group: "media",
		summary: "Export a time range as a file: a review MP4, or the original's range (via ffmpeg)",
		usage: [
			"kinema clip <videoId> --in <time> --out <time> [--source review|original] [-o file] [--wait]",
			"kinema clip rm <clipId> [--dry-run]",
		],
		options: [
			["--in, --out", "the range: seconds, m:ss, mm:ss:ff, hh:mm:ss:ff or hh:mm:ss.mmm; at least 0.5 s"],
			["--source", "review (default: Mux cuts an MP4, ready in about a minute) or original"],
			["-o, --output", "save it here (file or directory; default: the clip's name); implies --wait"],
			["--wait", "wait until it is ready, then save it; without -o or --wait it only prints the clip"],
			["", "original ranges are copied with the local ffmpeg (stream copy, no re-encode)"],
		],
		examples: [
			"kinema clip vid_123 --in 1:02 --out 1:10 -o pull.mp4",
			"kinema clip vid_raw --in 600 --out 640 --source original --wait --json",
			"kinema clip rm clp_51aa",
		],
	},
	CONFORM_HELP,
	{
		name: "shots",
		group: "media",
		summary: "List a video's shots with their tags and people; read or tag one shot",
		usage: [
			"kinema shots <videoId>",
			"kinema shots show <shotId>",
			"kinema shots tag <shotId> [--add a,b] [--rm c] [--add-people x] [--rm-people y]",
		],
		options: [
			["--add, --rm", "tags to add and remove (repeatable, comma-separated); the rest stay"],
			["--add-people, --rm-people", "people to tag and untag, the same way"],
			IF_MATCH,
			...LIST_OPTIONS,
		],
		examples: [
			"kinema shots vid_123",
			"kinema shots show sh_9f2c",
			"kinema shots tag sh_9f2c --add hero --rm wide",
			"kinema shots tag sh_9f2c --add-people Ryan",
		],
	},
	{
		name: "index",
		group: "media",
		summary: "Show a video's search index (shots, frames, transcript), or rebuild it",
		usage: ["kinema index <videoId> [--rebuild]"],
		options: [["--rebuild", "queue a fresh index (and Mux shot detection if it never had it)"]],
		examples: ["kinema index vid_123", "kinema index vid_123 --rebuild --json | jq .index.status"],
	},
	{
		name: "upload",
		group: "upload",
		summary: "Upload footage: a review copy first, then the original, resumably",
		usage: [
			"kinema upload <file...> --folder <folderId> [options]",
			'kinema upload <file> --version-of <videoId> [--variant "<name>"]',
			'kinema upload <file> --variant-of <videoId> --variant "<name>"',
		],
		options: [
			["--folder <id>", "folder to upload into (--project still works, with a warning)"],
			["--kind raw|cut", "default raw"],
			[
				"--tier 1080p|2160p",
				"Mux encode tier; default 1080p for raw, 2160p for cuts; a version keeps its stack's",
			],
			["--title <text>", "default: the file name, or the base video's title (single file only)"],
			["--version-of <id>", "a new version of this cut, in its folder"],
			["--variant-of <id>", "another variant of this cut's version (needs --variant)"],
			["--variant <name>", 'the variant\'s name, e.g. "Steel blue"'],
			["--lut <file.cube>", "LUT for the review copy of log footage instead of the default"],
			["--force-lut", "apply --lut even when the clip isn't detected as log (no camera sidecar)"],
			["--no-lut", "apply no LUT, not even the default"],
			["--no-proxy", "skip the review copy and upload only the original"],
			["--no-qc", "skip the advisory QC pre-flight run on a cut's original before it uploads"],
			[
				"",
				"files up to 5 MiB go in one request; bigger ones in resumable 5-32 MiB parts, 8 at a time, SHA-256 hashed as they are read",
			],
			[
				"",
				"sends camera metadata: start timecode, rate, make/model/serial, reel, UMID (Sony XML sidecar + ffprobe tags)",
			],
		],
		examples: [
			"kinema upload ~/Footage/Day2/*.MP4 --folder fld_123",
			"kinema upload cut_v3.mov --version-of vid_9",
			'kinema upload cut_v3_steel.mov --variant-of vid_v3 --variant "Steel blue"',
		],
	},
	{
		name: "put",
		group: "upload",
		summary: `Upload a small file (up to ${putLimit}) as it is, in one request`,
		usage: [
			"kinema put <file> --video <videoId> [--role source|proxy]",
			"kinema put <file> --folder <id> [--kind raw|cut] [--title t] | --version-of <id> | --variant-of <id> --variant <name>",
		],
		options: [
			["--video <id>", "into this existing video (default role: source)"],
			["", "no review copy and nothing to resume; Kinema checks the SHA-256"],
			["", "camera metadata (as upload) follows as a PATCH, which needs videos:write"],
		],
		examples: ["kinema put still.mov --folder fld_123", "kinema put grade.mp4 --video vid_9 --role proxy"],
	},
	{
		name: "import",
		group: "upload",
		summary: "Have Kinema fetch a file from an https URL (server-side)",
		usage: [
			"kinema import <url> --folder <id> [--kind raw|cut] [--title t]",
			"kinema import <url> --video <videoId> [--role source|proxy]",
		],
		options: [
			["--sha256 <hex>", "Kinema fails the import if the bytes differ"],
			["", "the title defaults to the URL's file name; follow progress with kinema events tail"],
		],
		examples: [
			'kinema import "https://dl.example.com/A001.mov?sig=..." --folder fld_123',
			"kinema import https://example.com/v3.mp4 --version-of vid_9",
		],
	},
	{
		name: "qc",
		group: "media",
		summary: "Quality checks: locally on a file (advisory), or the server's report for a video",
		usage: ["kinema qc <file> [--kind cut|raw]", "kinema qc <videoId> [--run [--role source|proxy]]"],
		options: [
			[
				"<file>",
				"the server's checks and judging, run with the local ffmpeg; the team's profile when signed in",
			],
			["<videoId>", "the latest server report and run"],
			["--run", "queue a new server run (costs container time); wait for video.qc.completed"],
			["", "on a file, exits 1 when the summary is fail"],
		],
		examples: [
			"kinema qc final_v4.mov",
			"kinema qc vid_123 --json | jq '.report.checks[] | select(.status != \"pass\")'",
		],
	},
	{
		name: "resume",
		group: "upload",
		summary: "Continue unfinished uploads (also ones the v0.2 CLI started)",
		usage: ["kinema resume [file...] [--force-lut [--lut <file.cube>]] [--server <url>] [--no-qc]"],
		options: [
			["--force-lut", "for the named files: apply their LUT to the review copy even without log detection"],
			["--server <url>", "continue on another host of the same Kinema (e.g. the API host with a key)"],
		],
		examples: [
			"kinema resume",
			"kinema resume C0143.MP4 C0147.MP4 --force-lut --lut ~/.kinema/luts/SL3SG3Ctos709.cube",
		],
	},
	{
		name: "status",
		group: "upload",
		summary: "Show saved uploads and their progress",
		usage: ["kinema status"],
		examples: ["kinema status --json"],
	},
	{
		name: "lut",
		group: "upload",
		summary: "Show or set the default LUT for log footage",
		usage: ["kinema lut [set <file.cube>]"],
		examples: ["kinema lut set SL3SG3Ctos709.cube"],
	},
	{
		name: "events",
		group: "automation",
		summary: "Follow the live event stream (reconnects and resumes on its own)",
		usage: [
			"kinema events tail [--types a,b] [--after <eventId>] [--video <id>] [--folder <id>] [--count n]",
		],
		options: [
			["--types", "event types, e.g. video.ready,comment.created"],
			["--after", "start after this event id or nextCursor (replay what you missed)"],
			["--video", "only events about this video"],
			["--folder", "only events in this folder (and below)"],
			["--count", "exit after this many events"],
		],
		examples: [
			"kinema events tail --types comment.created --json",
			"kinema events tail --types video.ready --video vid_123 --count 1 --json",
		],
	},
	{
		name: "keys",
		group: "automation",
		summary: "List, create, rotate and revoke API keys (secrets are shown once)",
		usage: [
			"kinema keys list [--all]",
			`kinema keys create --name <name> (--preset ${presets} | --scopes a,b) [--folder <id>]... [--kind cut|raw] [--ip <cidr>]... [--rate-limit n] [--expires-days n|never]`,
			"kinema keys rotate <keyId>",
			"kinema keys revoke <keyId>",
		],
		examples: [
			"kinema keys create --name review-bot --preset reviewer --folder fld_123 --expires-days 30",
			"kinema keys create --name ci --scopes videos:read,uploads:write,videos:write --json | jq -r .secret",
		],
	},
	{
		name: "webhooks",
		group: "automation",
		summary: "Manage outgoing webhooks (the signing secret is shown once)",
		usage: [
			"kinema webhooks list [--all]",
			"kinema webhooks create --url https://... [--types a,b] [--folder <id>]... [--description text]",
			"kinema webhooks delete <webhookId>",
			"kinema webhooks test <webhookId>",
		],
		examples: ["kinema webhooks create --url https://example.com/hooks/kinema --types video.ready"],
	},
	{
		name: "api",
		group: "automation",
		summary: "Call any API endpoint and print the JSON (paths are relative to /api)",
		usage: ["kinema api <METHOD> <path> [--data <json>|@file|@-]"],
		examples: [
			"kinema api GET /videos/vid_123/storyboard",
			'kinema api PATCH /videos/vid_123 --data \'{"title":"Final"}\'',
		],
	},
	{
		name: "batch",
		group: "automation",
		summary: "Run up to 50 API requests in one round trip (each still counts toward the rate limit)",
		usage: ["kinema batch <file.json|-> [--stop-on-error]"],
		options: [
			[
				"file",
				'an array of {method, path, body?, ifMatch?, idempotencyKey?}, or {"requests": [...], "stopOnError": true}',
			],
			["--stop-on-error", "skip the rest after the first failure"],
			["", "exits with the first failure's code; every result is printed either way"],
		],
		examples: [
			'echo \'[{"method":"PATCH","path":"/videos/vid_1","body":{"workflowStatus":"done"}}]\' | kinema batch -',
		],
	},
	{
		name: "version",
		group: "automation",
		summary: "Print the CLI version and build (also --version)",
		usage: ["kinema version", "kinema --version"],
		examples: ["kinema version --json"],
	},
	{
		name: "mcp-config",
		group: "automation",
		summary: "Print the Claude Code command and JSON config for Kinema's MCP server",
		usage: ["kinema mcp-config [--include-secret]"],
		options: [["--include-secret", "embed the current key instead of $KINEMA_API_KEY"]],
		examples: ["kinema mcp-config"],
	},
];

const GROUPS: [CommandHelp["group"], string][] = [
	["auth", "Sign-in"],
	["browse", "Browse"],
	["review", "Review"],
	["organise", "Organise"],
	["edit", "Selects and edit"],
	["media", "Media"],
	["upload", "Upload"],
	["automation", "Automation"],
];

export const GLOBAL_OPTIONS: [string, string][] = [
	["--json", "machine output: JSON on stdout only, logs on stderr"],
	["--server <url>", `default: $KINEMA_SERVER; with an API key ${API_SERVER}`],
	["--local", "Kinema Desktop's local API on this Mac (~/.kinema/local.json), also KINEMA_LOCAL=1"],
	["--limit, --cursor, --all", "paging for list commands (ls, find, comments, selects, keys, ...)"],
	["-h, --help", "help for a command"],
	["-v, --version", "the CLI version"],
];

function rows(pairs: [string, string][], indent = "  "): string {
	const width = Math.max(...pairs.map(([left]) => left.length));
	return pairs.map(([left, right]) => `${indent}${left.padEnd(width)}  ${right}`).join("\n");
}

export function overview(): string {
	const sections = GROUPS.map(([group, title]) => {
		const commands = COMMANDS.filter((c) => c.group === group);
		return `${title}:\n${rows(commands.map((c) => [c.name, c.summary]))}`;
	});
	return [
		"kinema: Kinema from the shell (review, footage, automation)",
		"",
		"Usage: kinema <command> [args] [--json]",
		"",
		...sections.flatMap((s) => [s, ""]),
		`Options:\n${rows(GLOBAL_OPTIONS)}`,
		"",
		"Auth: KINEMA_API_KEY, else the key stored by kinema login --key, else Cloudflare Access (a server with Kinema's own sign-in takes keys only).",
		"Exit codes: 0 ok, 1 error, 2 usage, 3 auth, 4 not found, 5 conflict (incl. a stale --if-match).",
		"More: kinema help <command>; kinema help recipes; apps/cli/AGENTS.md",
		"",
	].join("\n");
}

export const RECIPES: { title: string; steps: string[] }[] = [
	{
		title: "Publish a new version of a cut, or a variant of one",
		steps: [
			"kinema upload cut_v4.mov --version-of vid_cut          # v4 in the cut's folder, same title",
			'kinema upload cut_v4_warm.mov --variant-of vid_v4 --variant "Warm"',
			"kinema versions vid_cut                                 # v1..v4, variants nested",
			"kinema pick vid_warm                                    # the version's choice (and head)",
		],
	},
	{
		title: "Reply to notes at a timestamp, with a drawing",
		steps: [
			"kinema comments vid_cut --open --json | jq '.data[] | {id, timestampSeconds, text}'",
			'kinema comment vid_cut --reply-to cmt_9 "Trimmed in v4"',
			'kinema comment vid_cut --at 0:12 --to 0:18 --annotation box.json "This span, this corner"',
			"kinema resolve cmt_9",
		],
	},
	{
		title: "Wait for a video to be ready",
		steps: [
			"kinema events tail --types video.ready,video.failed --video vid_cut --count 1 --json",
			"kinema video vid_cut --json | jq -r .video.status       # ready | processing | failed",
		],
	},
	{
		title: "Everything that needs you, across the team",
		steps: ["kinema comments --open --mentions-me", "kinema comments --open --folder fld_123 --all --json"],
	},
	{
		title: "Pull selects from raw footage and hand the editor a stringout",
		steps: [
			'kinema find "Ryan at the carousel" --types frames,shots --kind raw     # video  t–end  source  score',
			'kinema selects add vid_raw --in 0:41.2 --out 0:58.9 --name "Carousel wide" --tag hero',
			"kinema selects --tag hero --folder fld_day1 --sort time --json | jq -r '.data[].id'",
			'kinema stringout new "Hero pulls" sel_1 sel_2 sel_3',
			"kinema stringout export so_1 --format edl -o hero_pulls.edl          # or otio, csv",
		],
	},
	{
		title: "Send notes to the NLE, and link a cut to its raw clips from the edit",
		steps: [
			"kinema timeline export vid_cut --format xmeml --status open -o notes.xml   # Premiere markers",
			"kinema timeline import vid_cut edit.edl --dry-run                           # what would match",
			"kinema timeline import vid_cut edit.edl",
			"kinema clip vid_raw --in 600 --out 640 --source original -o take.mov        # just that range",
		],
	},
	{
		title: "Catch up: inbox, react, check who has watched",
		steps: [
			"kinema inbox                                    # unread",
			"kinema react cmt_123 check",
			"kinema seen vid_cut --unseen                    # who still hasn't started it",
			"kinema inbox --read-all",
		],
	},
	{
		title: "A live smart collection, and what the footage costs to keep",
		steps: [
			'kinema collection new "Raw to review" --smart \'{"kind":"raw","workflowStatus":"review"}\'',
			"kinema collection videos col_1 --all --json | jq -r '.data[].id'",
			"kinema storage --folder fld_day1",
			"kinema verify vid_raw --wait                    # re-hash the original (admins)",
		],
	},
];

function recipesText(): string {
	return [
		"kinema recipes",
		"",
		...RECIPES.flatMap((r) => [`${r.title}:`, ...r.steps.map((s) => `  ${s}`), ""]),
	].join("\n");
}

export function commandHelp(name: string): string | null {
	if (name === "recipes") return recipesText();
	const c = COMMANDS.find((cmd) => cmd.name === name);
	if (!c) return null;
	return [
		`kinema ${c.name}: ${c.summary}`,
		"",
		"Usage:",
		...c.usage.map((u) => `  ${u}`),
		...(c.options ? ["", "Options:", rows(c.options)] : []),
		"",
		"Examples:",
		...c.examples.map((e) => `  ${e}`),
		"",
		"Add --json for machine output. kinema help lists every command.",
		"",
	].join("\n");
}
