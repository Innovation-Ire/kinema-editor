/*
 * Icon comparison page: every icons.tsx export (Phosphor, the shipping set)
 * beside the Nucleo glyph it replaced, rendered with react-dom/server from
 * the real components. Exports drawn on Phosphor's grid (phosphor-drawn.tsx)
 * are marked, with the Phosphor fallback they replace greyed beside them and
 * the Phosphor icons they sit among.
 *
 *   bun scripts/icon-compare.tsx <nucleo.json> [out.html]
 *
 * Nucleo is licensed and no longer in the repo, so its markup comes from a
 * local snapshot (`{ [export]: { fill, regular, bold } }`, each an <svg> with
 * width and height "__S__") taken before the switch; rows it lacks show none.
 * The page reads ?filter=all|used|drawn, ?weight=fill|regular|bold,
 * ?theme=light|dark, ?q= and ?names=a,b (exact names without "Icon") on load.
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import * as Ph from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Icons from "../apps/web/src/components/icons/icons.tsx";

type Weight = "fill" | "regular" | "bold";

const ROOT = join(import.meta.dir, "..");
const ICON_DIR = join(ROOT, "apps/web/src/components/icons");
const SNAPSHOT = process.argv[2];
const OUT = process.argv[3] ?? join(ROOT, "icon-compare.html");
const WEIGHTS: Weight[] = ["fill", "regular", "bold"];
if (!SNAPSHOT) throw new Error("usage: bun scripts/icon-compare.tsx <nucleo.json> [out.html]");
const nucleo = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Record<string, Record<Weight, string>>;

/* For each drawn export: the Phosphor icon it fell back to before it was
   drawn, and the Phosphor icons it sits among in the app. */
const DRAWN: Record<string, { was?: string; mirrored?: boolean; beside: string[] }> = {
	BrainSparkleIcon: { was: "Brain", beside: ["Brain", "Sparkle", "Robot"] },
	ClonePlusIcon: { was: "Copy", beside: ["Copy", "FilePlus", "Plus"] },
	FilePenIcon: { was: "NotePencil", beside: ["File", "FilePlus", "PencilSimple"] },
	GitPullRequestClosedIcon: { was: "GitPullRequest", beside: ["GitPullRequest", "GitMerge", "GitBranch"] },
	LaptopBaseIcon: { was: "Laptop", beside: ["Laptop", "Desktop", "DeviceMobile"] },
	LayoutBottomIcon: { was: "SquareSplitVertical", beside: ["SidebarSimple", "Columns", "Rows"] },
	LayoutMoveToRightIcon: {
		was: "SidebarSimple",
		mirrored: true,
		beside: ["SidebarSimple", "SignOut", "ArrowRight"],
	},
	LineIcon: { beside: ["Cursor", "ArrowUpRight", "Square", "Circle"] },
	PhoneMessageIcon: { was: "DeviceMobileSpeaker", beside: ["Phone", "ChatCircle", "DeviceMobile"] },
	RoboticArmIcon: { was: "Robot", beside: ["Robot", "Wrench", "Cpu"] },
	StopwatchBoltIcon: { was: "Timer", beside: ["Timer", "Lightning", "Gauge"] },
};

const GROUPS: [string, string[]][] = [
	[
		"Playback and video",
		[
			"Play",
			"Pause",
			"PlayCircle",
			"PauseCircle",
			"Square",
			"SpeakerHigh",
			"SpeakerLow",
			"SpeakerSlash",
			"ClosedCaptions",
			"PictureInPicture",
			"FilmStrip",
			"VideoCamera",
			"Microphone",
			"ArrowsExpand",
			"ArrowsReduce",
			"StopwatchBolt",
			"Gauge",
		],
	],
	[
		"Review and drawing tools",
		[
			"Cursor",
			"Line",
			"Pencil",
			"PencilSimple",
			"NotePencil",
			"PaintBrush",
			"Scissors",
			"TextAa",
			"Chat",
			"ChatCircle",
			"ChatCircleDots",
			"ChatCircleText",
			"Chats",
			"ChatTeardropText",
			"Msg",
			"ThumbsUp",
			"ThumbsDown",
			"Smiley",
			"At",
			"Tag",
			"Flag",
			"Star",
			"MagicWand",
			"Sparkle",
			"Target",
			"ArrowUUpLeft",
			"ArrowClockwise",
			"ArrowCounterClockwise",
			"Eye",
			"EyeSlash",
			"PushPin",
			"PushPinSlash",
			"PaperPlaneTilt",
			"PaperPlaneRight",
			"Paperclip",
			"Hash",
			"SquareXmark",
		],
	],
	[
		"Navigation",
		[
			"ArrowUp",
			"ArrowDown",
			"ArrowLeft",
			"ArrowRight",
			"ArrowUpRight",
			"ArrowLineUp",
			"ArrowsLeftRight",
			"CaretUp",
			"CaretDown",
			"CaretLeft",
			"CaretRight",
			"ChevronExpandY",
			"Menu",
			"House",
			"SidebarSimple",
			"LayoutBottom",
			"LayoutRight",
			"LayoutMoveToRight",
			"Columns",
			"Rows",
			"SquaresFour",
			"AppWindow",
			"Browser",
			"DotsThree",
			"DotsThreeVertical",
			"DotsSixVertical",
			"MagnifyingGlass",
			"OpenExternal",
			"SignOut",
			"Sort",
			"Filter",
			"FilterLines",
			"ListBullets",
			"ListChecks",
			"ListDashes",
			"SlidersHorizontal",
			"SlidersVertical",
			"Check",
			"X",
			"Plus",
			"Minus",
			"Compass",
		],
	],
	[
		"Files",
		[
			"File",
			"FileContent",
			"FileImage",
			"FilePen",
			"FilePlus",
			"SearchContent",
			"Folder",
			"FolderOpen",
			"Folders",
			"Archive",
			"Download",
			"Upload",
			"Copy",
			"ClonePlus",
			"Trash",
			"Tray",
			"TrayArrowDown",
			"Note",
			"BookOpen",
			"Newspaper",
			"Stack",
			"HardDrives",
			"Cloud",
			"Link",
			"LinkBreak",
		],
	],
	[
		"People",
		[
			"User",
			"UserCircle",
			"UserCirclePlus",
			"UserPlus",
			"Users",
			"UsersThree",
			"IdBadge",
			"Crown",
			"Buildings",
			"EnvelopeSimple",
			"Bell",
		],
	],
	[
		"Status",
		[
			"Info",
			"Question",
			"Warning",
			"WarningCircle",
			"WarningOctagon",
			"CheckCircle",
			"XCircle",
			"MinusCircle",
			"Prohibit",
			"Circle",
			"CircleDashed",
			"CircleHalf",
			"CircleHalfTilt",
			"CellSignalFull",
			"CellSignalHigh",
			"CellSignalMedium",
			"CellSignalLow",
			"Pulse",
			"Clock",
			"ClockClockwise",
			"ClockCounterClockwise",
			"ArrowsClockwise",
			"ShieldCheck",
			"Lock",
			"Key",
			"Password",
		],
	],
	[
		"Dev and integrations",
		[
			"GitBranch",
			"GitCommit",
			"GitMerge",
			"GitPullRequest",
			"GitPullRequestClosed",
			"GitRepository",
			"CodeCompare",
			"BracketsCurly",
			"Terminal",
			"TerminalWindow",
			"WebhooksLogo",
			"Plug",
			"PlugsConnected",
			"Robot",
			"RoboticArm",
			"Brain",
			"BrainSparkle",
			"Bug",
			"Cpu",
			"Cube",
			"TreeStructure",
			"Wrench",
			"Gear",
			"Desktop",
			"Laptop",
			"LaptopBase",
			"DeviceMobile",
			"PhoneMessage",
			"Vibrate",
			"Keyboard",
		],
	],
];

/* ---- Read the code: exports, how each is drawn, aliases, app usage ---- */

const iconsSource = readFileSync(join(ICON_DIR, "icons.tsx"), "utf8");
const aliases = new Map<string, string>();
for (const match of iconsSource.matchAll(/^export const (\w+Icon) = (\w+Icon);$/gm)) {
	aliases.set(match[1] as string, match[2] as string);
}
const definitions = new Map<string, { drawn: boolean; line: boolean }>();
for (const match of iconsSource.matchAll(
	/^export const (\w+Icon) = \/\* @__PURE__ \*\/ icon\((\w+)(.*)\);$/gm,
)) {
	definitions.set(match[1] as string, {
		drawn: (match[2] as string).endsWith("Glyph"),
		line: (match[3] as string).includes("line: true"),
	});
}
const canonical = [...definitions.keys()];
const unknown = Object.keys(DRAWN).filter((name) => !definitions.get(name)?.drawn);
if (unknown.length) throw new Error(`DRAWN lists exports icons.tsx doesn't draw: ${unknown.join(", ")}`);
const undescribed = canonical.filter((name) => definitions.get(name)?.drawn && !DRAWN[name]);
if (undescribed.length) throw new Error(`drawn exports missing from DRAWN: ${undescribed.join(", ")}`);

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) return path === ICON_DIR ? [] : sourceFiles(path);
		return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
	});
}

/* An icon is used when any src file outside components/icons names it (or an
   alias of it). Its app size is the most common explicit size on its JSX
   tags (`size={n}`, `size-n`, `size-[npx]`); a tag without one, or a
   reference passed as a component, renders at 16px (size-4 slots, 1em at
   the 16px base font). */
const usedBy = new Map<string, Set<string>>();
const sizeVotes = new Map<string, Map<number, number>>();
for (const file of sourceFiles(join(ROOT, "apps/web/src"))) {
	const text = readFileSync(file, "utf8");
	for (const match of text.matchAll(/\b([A-Z]\w*Icon)\b/g)) {
		const name = aliases.get(match[1] as string) ?? (match[1] as string);
		if (!definitions.has(name)) continue;
		if (!usedBy.has(name)) usedBy.set(name, new Set());
		usedBy.get(name)?.add(relative(ROOT, file));
	}
	for (const match of text.matchAll(/<([A-Z]\w*Icon)\b([^>]*?)\/?>/g)) {
		const name = aliases.get(match[1] as string) ?? (match[1] as string);
		if (!definitions.has(name)) continue;
		const attrs = match[2] as string;
		const prop = attrs.match(/\bsize=\{(\d+)\}/);
		const cls = attrs.match(/\bsize-(\d+(?:\.\d+)?)(?![\w.-])/);
		const arb = attrs.match(/\bsize-\[(\d+)px\]/);
		const px = prop ? Number(prop[1]) : cls ? Number(cls[1]) * 4 : arb ? Number(arb[1]) : 16;
		const votes = sizeVotes.get(name) ?? new Map<number, number>();
		votes.set(px, (votes.get(px) ?? 0) + 1);
		sizeVotes.set(name, votes);
	}
}
function appSize(name: string) {
	const votes = sizeVotes.get(name);
	if (!votes) return 16;
	return [...votes.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 16;
}

/* ---- Render ---- */

type Render = (size: number, weight: Weight) => string;
type AnyIcon = (props: { size: number; weight: Weight; mirrored?: boolean }) => ReactNode;

function exportRender(name: string): Render {
	const Icon = (Icons as unknown as Record<string, AnyIcon>)[name];
	if (!Icon) throw new Error(`icons.tsx has no ${name}`);
	return (size, weight) => renderToStaticMarkup(<Icon size={size} weight={weight} />);
}

/* A Phosphor package icon as icons.tsx would draw it as a plain twin. */
function packageRender(short: string, mirrored = false): Render {
	const Icon = (Ph as unknown as Record<string, AnyIcon>)[`${short}Icon`];
	if (!Icon) throw new Error(`@phosphor-icons/react has no ${short}Icon`);
	return (size, weight) => renderToStaticMarkup(<Icon size={size} weight={weight} mirrored={mirrored} />);
}

function nucleoRender(name: string): Render | null {
	const markup = nucleo[name];
	if (!markup) return null;
	return (size, weight) => markup[weight].split('"__S__"').join(`"${size}"`);
}

/* Every static render of a component reuses its useId ids (masks), so give
   each copy on the page its own. */
let copies = 0;
function uniqueIds(svg: string) {
	const ids = [...svg.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1] as string);
	if (!ids.length) return svg;
	const suffix = `-c${++copies}`;
	return ids.reduce(
		(out, id) =>
			out.split(`id="${id}"`).join(`id="${id}${suffix}"`).split(`#${id})`).join(`#${id}${suffix})`),
		svg,
	);
}

function glyphs(render: Render, size: number, big = true) {
	return WEIGHTS.map((weight) => {
		const svg = render(size, weight);
		return `<span class="wt wt-${weight}"><span class="g g-app" title="${size}px">${uniqueIds(svg)}</span>${
			big ? `<span class="g g-big" title="${size}px glyph at 48px">${uniqueIds(svg)}</span>` : ""
		}</span>`;
	}).join("");
}

const groupOf = new Map<string, string>();
for (const [group, names] of GROUPS) for (const short of names) groupOf.set(`${short}Icon`, group);
const groupNames = [...GROUPS.map(([group]) => group), "Other"];

const counts = { matched: 0, drawn: 0, usedMatched: 0, usedDrawn: 0, line: 0 };

function row(name: string) {
	const size = appSize(name);
	const used = usedBy.has(name);
	const definition = definitions.get(name);
	const drawn = definition?.drawn ?? false;
	const meta = DRAWN[name];
	if (drawn) {
		counts.drawn++;
		if (used) counts.usedDrawn++;
	} else {
		counts.matched++;
		if (used) counts.usedMatched++;
	}
	if (definition?.line) counts.line++;
	const nucleoGlyph = nucleoRender(name);
	const nucleoCell = `<td class="cell">${nucleoGlyph ? glyphs(nucleoGlyph, size) : `<span class="none">none (new)</span>`}</td>`;
	const was =
		drawn && meta?.was
			? `<span class="old" title="Phosphor fallback it replaces: ${meta.was}"><span class="old-label">was</span>${glyphs(packageRender(meta.was, meta.mirrored), size)}</span>`
			: "";
	const beside = meta
		? `<span class="beside" title="Phosphor icons it sits among: ${meta.beside.join(", ")}"><span class="old-label">beside</span>${meta.beside
				.map((short) => glyphs(packageRender(short), size, false))
				.join("")}${glyphs(exportRender(name), size, false)}</span>`
		: "";
	const badge = drawn ? `<span class="badge">drawn</span>` : "";
	const line = definition?.line
		? `<span class="note" title="Phosphor's fill boxes this glyph, so its filled default draws the bold stroke">bold at fill</span>`
		: "";
	const phosphorCell = `<td class="cell${drawn ? " is-drawn" : ""}">${badge}${line}<div class="glyphs">${glyphs(exportRender(name), size)}${was}${beside}</div></td>`;
	const files = usedBy.get(name);
	const usedTitle = files ? [...files].sort().join("\n") : "";
	return {
		group: groupOf.get(name) ?? "Other",
		html: `<tr class="row" data-name="${name.replace(/Icon$/, "").toLowerCase()}" data-used="${used}" data-drawn="${drawn}"><th scope="row"><div class="name">${name.replace(/Icon$/, "")}</div><div class="meta">${size}px${used ? ` · <span class="used" title="${usedTitle}">used in ${files?.size} file${files?.size === 1 ? "" : "s"}</span>` : ""}</div></th>${nucleoCell}${phosphorCell}</tr>`,
	};
}

const rows = canonical
	.slice()
	.sort((a, b) => a.localeCompare(b))
	.map((name) => ({ name, ...row(name) }));
const usedCount = rows.filter((r) => usedBy.has(r.name)).length;
const nucleoCount = rows.filter((r) => nucleo[r.name]).length;

const body = groupNames
	.map((group) => {
		const members = rows.filter((r) => r.group === group);
		if (!members.length) return "";
		return `<tbody class="group"><tr class="group-head"><th colspan="3">${group} <span class="group-count"></span></th></tr>${members.map((r) => r.html).join("")}</tbody>`;
	})
	.join("");

const filters: [string, string][] = [
	["all", `All (${rows.length})`],
	["used", `Used in app (${usedCount})`],
	["drawn", `Drawn (${counts.drawn})`],
];

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kinema icons</title>
<style>
:root { --bg:#f6f6f5; --panel:#fff; --fg:#1b1b1a; --muted:#6c6c69; --line:#e3e3e0; --drawn:#2563eb; --drawn-bg:#eef3ff; --old:#a3a3a0; --note:#6d28d9; }
:root.dark { --bg:#141414; --panel:#1c1c1c; --fg:#ececea; --muted:#9a9a96; --line:#2c2c2c; --drawn:#7aa2ff; --drawn-bg:#1a2238; --old:#5f5f5c; --note:#c4b5fd; }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
header { position:sticky; top:0; z-index:2; background:var(--bg); border-bottom:1px solid var(--line); padding:12px 20px; }
h1 { font-size:16px; font-weight:600; margin:0 0 8px; }
.stats { display:flex; gap:24px; flex-wrap:wrap; margin-bottom:10px; }
.stat-name { font-weight:600; }
.stat .sub, .meta, .group-count { color:var(--muted); font-size:12px; }
.controls { display:flex; gap:16px; flex-wrap:wrap; align-items:center; }
.controls fieldset { border:0; padding:0; margin:0; display:flex; gap:10px; align-items:center; }
.controls legend { float:left; margin-right:6px; color:var(--muted); font-size:12px; }
.controls label { font-size:13px; cursor:pointer; white-space:nowrap; }
.controls input[type=search] { font:inherit; padding:4px 8px; border:1px solid var(--line); border-radius:6px; background:var(--panel); color:var(--fg); width:200px; }
.controls button { font:inherit; padding:4px 10px; border:1px solid var(--line); border-radius:6px; background:var(--panel); color:var(--fg); cursor:pointer; }
.legend-key { color:var(--muted); font-size:12px; }
main { padding:0 20px 40px; }
table { border-collapse:separate; border-spacing:0; width:100%; background:var(--panel); }
thead th { position:sticky; top:var(--head,120px); z-index:1; background:var(--panel); text-align:left; font-weight:600; padding:8px 10px; border-bottom:1px solid var(--line); }
.group-head th { text-align:left; padding:18px 10px 6px; font-weight:600; background:var(--bg); border-bottom:1px solid var(--line); }
tbody th[scope=row] { text-align:left; font-weight:500; padding:8px 10px; vertical-align:middle; width:190px; border-bottom:1px solid var(--line); }
.cell { position:relative; padding:8px 10px; border-bottom:1px solid var(--line); border-left:1px solid var(--line); vertical-align:middle; }
.cell:nth-child(2) { width:160px; }
.cell.is-drawn { background:var(--drawn-bg); box-shadow:inset 0 0 0 2px var(--drawn); }
.glyphs, .wt, .old, .beside { display:flex; align-items:center; gap:12px; }
.g { display:inline-flex; color:var(--fg); }
.g-big svg { width:48px; height:48px; }
.old, .beside { padding-left:12px; border-left:1px solid var(--line); }
.old .g { color:var(--old); }
.beside { gap:10px; }
.beside .wt { gap:10px; }
.old-label { font-size:11px; color:var(--muted); }
.badge { position:absolute; top:4px; right:6px; font-size:10px; font-weight:600; text-transform:uppercase; letter-spacing:.04em; color:#fff; background:var(--drawn); border-radius:3px; padding:1px 5px; }
.note { position:absolute; top:4px; right:6px; font-size:10px; color:var(--note); border:1px solid currentColor; border-radius:3px; padding:0 4px; cursor:help; }
.none { color:var(--muted); font-size:12px; }
.used { cursor:help; border-bottom:1px dotted var(--muted); }
body:not(.w-fill) .wt-fill, body:not(.w-regular) .wt-regular, body:not(.w-bold) .wt-bold { display:none; }
.hidden { display:none; }
</style>
</head>
<body class="w-fill">
<header>
<h1>Kinema icons: Phosphor (shipping) against Nucleo (replaced)</h1>
<div class="stats"><div class="stat"><div class="stat-name">Nucleo</div><div><b>${nucleoCount}</b> icons</div><div class="sub">snapshot before the switch</div></div><div class="stat"><div class="stat-name">Phosphor</div><div><b>${counts.matched}</b> matched · <b>${counts.drawn}</b> drawn · ${rows.length} exports</div><div class="sub">used in app (${usedCount}): ${counts.usedMatched} matched · ${counts.usedDrawn} drawn · ${counts.line} draw bold at fill</div></div></div>
<div class="controls">
<fieldset><legend>Show</legend>${filters.map(([value, label], index) => `<label><input type="radio" name="filter" value="${value}"${index === 0 ? " checked" : ""}> ${label}</label>`).join("")}</fieldset>
<fieldset><legend>Weight</legend>${WEIGHTS.map((weight) => `<label><input type="radio" name="weight" value="${weight}"${weight === "fill" ? " checked" : ""}> ${weight}${weight === "fill" ? " (app default)" : weight === "regular" ? " (menus)" : ""}</label>`).join("")}</fieldset>
<input type="search" id="q" placeholder="Search icons" aria-label="Search icons">
<button type="button" id="theme">Dark</button>
<span class="legend-key">Each cell: app size, then 48px. Blue cells are drawn on Phosphor's grid: "was" shows the Phosphor fallback they replace, "beside" the Phosphor icons they sit among, at app size.</span>
</div>
</header>
<main>
<table>
<thead><tr><th>Icon</th><th>Nucleo</th><th>Phosphor</th></tr></thead>
${body}
</table>
</main>
<script>
const params = new URLSearchParams(location.search);
const root = document.documentElement;
const q = document.getElementById("q");
const themeButton = document.getElementById("theme");
function setTheme(dark) { root.classList.toggle("dark", dark); themeButton.textContent = dark ? "Light" : "Dark"; }
function apply() {
  const filter = document.querySelector('input[name=filter]:checked').value;
  const term = q.value.trim().toLowerCase();
  const names = (params.get("names") || "").toLowerCase().split(",").filter(Boolean);
  for (const row of document.querySelectorAll("tr.row")) {
    const show = (filter === "all" || (filter === "used" && row.dataset.used === "true") || (filter === "drawn" && row.dataset.drawn === "true")) && (!term || row.dataset.name.includes(term)) && (!names.length || names.includes(row.dataset.name));
    row.classList.toggle("hidden", !show);
  }
  for (const group of document.querySelectorAll("tbody.group")) {
    const visible = group.querySelectorAll("tr.row:not(.hidden)").length;
    group.classList.toggle("hidden", visible === 0);
    group.querySelector(".group-count").textContent = visible;
  }
}
function setWeight(weight) { document.body.className = "w-" + weight; }
for (const input of document.querySelectorAll("input[name=filter]")) input.addEventListener("change", apply);
for (const input of document.querySelectorAll("input[name=weight]")) input.addEventListener("change", () => setWeight(input.value));
q.addEventListener("input", apply);
themeButton.addEventListener("click", () => setTheme(!root.classList.contains("dark")));
const initialFilter = document.querySelector('input[name=filter][value="' + (params.get("filter") || "all") + '"]');
if (initialFilter) initialFilter.checked = true;
const initialWeight = document.querySelector('input[name=weight][value="' + (params.get("weight") || "fill") + '"]');
if (initialWeight) { initialWeight.checked = true; setWeight(initialWeight.value); }
setTheme(params.get("theme") === "dark" || (!params.get("theme") && matchMedia("(prefers-color-scheme: dark)").matches));
q.value = params.get("q") || "";
const header = document.querySelector("header");
new ResizeObserver(() => root.style.setProperty("--head", header.offsetHeight + "px")).observe(header);
apply();
</script>
</body>
</html>
`;

writeFileSync(OUT, html);
process.stdout.write(
	`${OUT}: ${rows.length} exports, ${usedCount} used; Phosphor ${counts.matched} matched / ${counts.drawn} drawn; ${counts.line} bold at fill\n`,
);
