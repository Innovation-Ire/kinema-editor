import { type ReactNode, useState } from "react";
import {
	ArrowRightIcon,
	ArrowsExpandIcon,
	ArrowsReduceIcon,
	ClosedCaptionsIcon,
	ColumnsIcon,
	DownloadIcon,
	FilmStripIcon,
	FolderIcon,
	HouseIcon,
	LinkIcon,
	PictureInPictureIcon,
	PlusIcon,
	RowsIcon,
	ScissorsIcon,
	SortIcon,
	SpeakerSlashIcon,
	SquaresFourIcon,
	TagIcon,
	TrashIcon,
	UploadIcon,
	UserIcon,
} from "#/components/icons/icons.tsx";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { SheetDialog } from "#/components/kit/sheet-dialog.tsx";
import { StatusPill } from "#/components/kit/status.tsx";
import { ToggleChip } from "#/components/kit/toggle-chip.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { FilterBar } from "#/components/molecules/filter-bar.tsx";
import { FloatingActionBar } from "#/components/molecules/floating-action-bar.tsx";
import { PageBody } from "#/components/molecules/page-body.tsx";
import { PageHeader } from "#/components/molecules/page-header.tsx";
import { PageToolbar } from "#/components/molecules/page-toolbar.tsx";
import { PropertyList } from "#/components/molecules/property-list.tsx";
import { ShortcutSheet } from "#/components/molecules/shortcut-sheet.tsx";
import { SidebarSection } from "#/components/molecules/sidebar-section.tsx";
import {
	type SortKey,
	SortMenu,
	useViewPreference,
	type ViewMode,
	ViewToggle,
} from "#/components/molecules/view-controls.tsx";
import { SIDEBAR_GLYPH, SIDEBAR_ROW, SIDEBAR_ROW_ACTIVE } from "#/components/shell/sidebar-chrome.ts";
import { Button } from "#/components/ui/button.tsx";
import { CopyButton } from "#/components/ui/copy-button.tsx";
import { cn } from "#/lib/utils.ts";
import { Row, Specimen } from "./specimen.tsx";

/* Stream A's specimens: the page scaffolding (header, toolbar, body, the
   floating bar), the detail and view molecules, the sidebar section, the
   shortcut sheet, the dialog widths and the icons added for the redesign. */
export function SpecimensA() {
	return (
		<>
			<PageAnatomySpecimen />
			<PageHeaderSpecimen />
			<ViewControlsSpecimen />
			<DetailsSpecimen />
			<SidebarSectionSpecimen />
			<DialogWidthSpecimen />
			<IconSpecimen />
		</>
	);
}

/* A stand-in for the shell's panel: the same face and the frame marker
   PageBody and FloatingActionBar look for. */
function PanelFrame({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div
			data-page-frame
			className={cn(
				"relative flex h-96 min-w-0 flex-col overflow-clip rounded-2xl bg-card hairline ring-panel-hairline shadow-(--shadow-page-panel)",
				className,
			)}
		>
			{children}
		</div>
	);
}

const SEGMENTS = [
	["all", "All", 7],
	["cuts", "Cuts", 4],
	["raw", "Raw", 3],
] as const;

const CLIPS = [
	"A001_C003.mov",
	"A001_C004.mov",
	"A002_C001.mov",
	"B001_C010.mov",
	"B001_C011.mov",
	"B002_C002.mov",
];

function PageAnatomySpecimen() {
	const [segment, setSegment] = useState<string>("all");
	const [sort, setSort] = useViewPreference<SortKey>("kitchen.sort", "newest", [
		"newest",
		"oldest",
		"name",
		"length",
		"size",
	]);
	const [view, setView] = useViewPreference<ViewMode>("kitchen.view", "grid", ["grid", "list"]);
	const [selected, setSelected] = useState(2);
	return (
		<Specimen
			title="Page anatomy"
			description="PageHeader (48), the optional PageToolbar (40), then PageBody, the page’s one scroller. Scroll the body: the hairline under the pinned bars fades in. The selection bar sits bottom centre of the panel."
		>
			<PanelFrame>
				<PageHeader
					crumbs={[
						{ label: "Bench", to: "/kitchen" },
						{ label: "Seed", to: "/kitchen" },
					]}
					title="Launch film"
					onRename={() => undefined}
					actions={
						<Button variant="primary" size="sm">
							<UploadIcon />
							Upload
						</Button>
					}
					menu={[
						{ label: "New folder", icon: <PlusIcon />, shortcut: "Shift+N" },
						"rename",
						{ label: "Move to…", icon: <ArrowRightIcon /> },
						{ label: "Copy link", icon: <LinkIcon /> },
						{ kind: "separator" },
						{ label: "Delete folder", icon: <TrashIcon />, tone: "destructive" },
					]}
				/>
				<PageToolbar
					start={SEGMENTS.map(([value, label, count]) => (
						<ToggleChip
							key={value}
							pressed={segment === value}
							count={count}
							onClick={() => setSegment(value)}
						>
							{label}
						</ToggleChip>
					))}
					end={
						<>
							<SortMenu value={sort} onChange={setSort} />
							<ViewToggle value={view} onChange={setView} />
						</>
					}
				/>
				<PageBody width="fluid">
					<ul className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3">
						{[...CLIPS, ...CLIPS.map((clip) => clip.replace("_C", "_D"))].map((clip) => (
							<li
								key={clip}
								className="flex aspect-video items-end rounded-lg bg-inset p-2 text-mini text-muted-foreground"
							>
								{clip}
							</li>
						))}
					</ul>
				</PageBody>
				<FloatingActionBar
					count={selected}
					onClear={() => setSelected(0)}
					actions={
						<>
							<Button variant="ghost" size="sm">
								<ArrowRightIcon />
								Move
							</Button>
							<Button variant="destructive" size="sm">
								<TrashIcon />
								Delete
							</Button>
						</>
					}
				/>
			</PanelFrame>
			{selected === 0 ? (
				<Row>
					<Button variant="secondary" size="sm" onClick={() => setSelected(2)}>
						Select two again
					</Button>
				</Row>
			) : null}
		</Specimen>
	);
}

function PageHeaderSpecimen() {
	const [name, setName] = useState("Launch film 30s");
	return (
		<Specimen
			title="PageHeader"
			description="Ancestors as crumbs, the name once as the last one. More than three ancestors collapse into …. Double-click the title or press F2 to rename. Status chips, at most two keys, then ⋯. Below md: ☰ or ‹, the title, ⋯, and the chips on a row underneath."
		>
			<Row label="Deep path, accessory and status">
				<div className="w-full overflow-clip rounded-xl bg-card hairline ring-panel-hairline">
					<PageHeader
						crumbs={[
							{ label: "Clients", to: "/kitchen" },
							{ label: "Northwind", to: "/kitchen" },
							{ label: "Spring", to: "/kitchen" },
							{ label: "Launch", to: "/kitchen" },
							{ label: "Cuts", to: "/kitchen" },
						]}
						title={name}
						onRename={(next) => setName(next)}
						renameLabel="Video title"
						titleAccessory={<StatusPill tone="neutral">v3</StatusPill>}
						status={<StatusPill tone="warn">Needs review</StatusPill>}
						actions={
							<Button variant="ghost" size="icon-sm" aria-label="Download">
								<DownloadIcon />
							</Button>
						}
						menu={[{ label: "Copy link", icon: <LinkIcon /> }, "rename"]}
					/>
				</div>
			</Row>
			<Row label="Top level, loading">
				<div className="w-full overflow-clip rounded-xl bg-card hairline ring-panel-hairline">
					<PageHeader title={undefined} phoneBack={false} />
				</div>
			</Row>
		</Specimen>
	);
}

function ViewControlsSpecimen() {
	const [sort, setSort] = useState<SortKey>("newest");
	const [view, setView] = useState<ViewMode>("grid");
	const [preset, setPreset] = useState("mine");
	const [filters, setFilters] = useState(["Status: Needs review", "Kind: Cut"]);
	const [sheetOpen, setSheetOpen] = useState(false);
	return (
		<Specimen
			title="View controls, filters and shortcuts"
			description="SortMenu and ViewToggle remember their choice per page kind. FilterBar is chips plus Filter. ? opens the shortcut sheet anywhere in the app."
		>
			<Row label="SortMenu · ViewToggle">
				<SortMenu value={sort} onChange={setSort} />
				<ViewToggle value={view} onChange={setView} />
			</Row>
			<Row label="FilterBar">
				{/* FilterBar lives in a PageToolbar, which scrolls it sideways. */}
				<div data-scroll-x className="w-full overflow-x-auto [scrollbar-width:none]">
					<FilterBar
						fields={[
							{ id: "status", label: "Review status", icon: <TagIcon /> },
							{ id: "kind", label: "Kind", icon: <FilmStripIcon /> },
							{ id: "uploader", label: "Uploaded by", icon: <UserIcon /> },
						]}
						onAddFilter={(field) => setFilters((current) => [...current, `${field}: any`])}
					>
						{["mine", "recent"].map((value) => (
							<ToggleChip key={value} pressed={preset === value} onClick={() => setPreset(value)}>
								{value === "mine" ? "Mine" : "This week"}
							</ToggleChip>
						))}
						{filters.map((filter) => (
							<RemovableChip
								key={filter}
								removeLabel={`Remove ${filter}`}
								onRemove={() => setFilters((current) => current.filter((entry) => entry !== filter))}
							>
								{filter}
							</RemovableChip>
						))}
					</FilterBar>
				</div>
			</Row>
			<Row label="ShortcutSheet">
				<Button variant="secondary" size="sm" onClick={() => setSheetOpen(true)}>
					Keyboard shortcuts
				</Button>
				<ShortcutSheet open={sheetOpen} onOpenChange={setSheetOpen} />
			</Row>
		</Specimen>
	);
}

function DetailsSpecimen() {
	return (
		<Specimen
			title="PropertyList and EmptyPanel"
			description="Key-value details with no borders; the empty state of a page’s main region."
		>
			<Row label="PropertyList">
				<div className="w-full max-w-md">
					<PropertyList
						items={[
							{ label: "File", value: "A001_C003_0412XY.mov", mono: true },
							{ label: "Duration", value: "00:01:12:04", mono: true },
							{ label: "Resolution", value: "3840 × 2160" },
							{
								label: "Video id",
								value: "vid_8c1f2a",
								mono: true,
								action: <CopyButton value="vid_8c1f2a" aria-label="Copy video id" />,
							},
						]}
					/>
				</div>
			</Row>
			<Row label="EmptyPanel (drop target, one quiet action)">
				<div className="w-full">
					<EmptyPanel
						drop
						description="Or use Upload. Raw clips and cuts both go here."
						action={
							<Button variant="ghost" size="sm">
								<PlusIcon />
								New folder
							</Button>
						}
					/>
				</div>
			</Row>
		</Specimen>
	);
}

function SidebarSectionSpecimen() {
	return (
		<Specimen
			title="SidebarSection"
			description="A collapsible group of sidebar rows. The heading folds it; + shows on hover."
		>
			<div className="flex w-62 flex-col gap-px rounded-2xl bg-sidebar p-2 text-sidebar-foreground">
				<div className={cn(SIDEBAR_ROW, "w-full")}>
					<HouseIcon className={SIDEBAR_GLYPH} />
					Home
				</div>
				<SidebarSection id="kitchen" title="Folders" add={{ label: "New folder", onClick: () => undefined }}>
					{["Bench", "Launch film", "Day 1"].map((name, index) => (
						<div key={name} className={cn(SIDEBAR_ROW, "w-full", index === 1 && SIDEBAR_ROW_ACTIVE)}>
							<FolderIcon className={SIDEBAR_GLYPH} />
							{name}
						</div>
					))}
				</SidebarSection>
			</div>
		</Specimen>
	);
}

function DialogWidthSpecimen() {
	const [open, setOpen] = useState<"sm" | "md" | "lg" | null>(null);
	return (
		<Specimen
			title="Dialog widths"
			description="sm 400 for confirms, md 520 for forms, lg 720 for pickers and long forms. The body scrolls between a header and footer that stay put; the footer’s hairline shows while the body overflows."
		>
			<Row>
				{(["sm", "md", "lg"] as const).map((width) => (
					<Button key={width} variant="secondary" size="sm" onClick={() => setOpen(width)}>
						{width}
					</Button>
				))}
			</Row>
			<SheetDialog
				open={open !== null}
				onOpenChange={(next) => {
					if (!next) setOpen(null);
				}}
				width={open ?? "md"}
				title={`A ${open ?? "md"} dialog`}
				description="The body below is long enough to scroll."
				confirmLabel="Done"
				onConfirm={() => setOpen(null)}
				footerHint="12 clips · 4.2 GB"
			>
				{Array.from({ length: open === "sm" ? 2 : 14 }, (_, index) => index + 1).map((paragraph) => (
					<p key={paragraph} className="text-regular text-muted-foreground">
						Paragraph {paragraph}. Footage stays where it was shot; this text only fills the body.
					</p>
				))}
			</SheetDialog>
		</Specimen>
	);
}

const NEW_ICONS = [
	["SpeakerSlashIcon", SpeakerSlashIcon],
	["ClosedCaptionsIcon", ClosedCaptionsIcon],
	["PictureInPictureIcon", PictureInPictureIcon],
	["ArrowsExpandIcon", ArrowsExpandIcon],
	["ArrowsReduceIcon", ArrowsReduceIcon],
	["FilmStripIcon", FilmStripIcon],
	["ScissorsIcon", ScissorsIcon],
	["ColumnsIcon", ColumnsIcon],
	["SquaresFourIcon", SquaresFourIcon],
	["RowsIcon", RowsIcon],
	["SortIcon", SortIcon],
] as const;

function IconSpecimen() {
	return (
		<Specimen
			title="Icons for the redesign"
			description="Phosphor, the regular outline at rest and the filled glyph for active states. Fullscreen and exit pair ArrowsExpand with ArrowsReduce (corners in)."
		>
			<Row label="Outline · fill">
				{NEW_ICONS.map(([name, Icon]) => (
					<span key={name} title={name} className="flex items-center gap-1.5 text-foreground">
						<Icon weight="regular" className="size-4" />
						<Icon weight="fill" className="size-4" />
						<span className="text-micro text-muted-foreground">{name.replace(/Icon$/, "")}</span>
					</span>
				))}
			</Row>
		</Specimen>
	);
}
