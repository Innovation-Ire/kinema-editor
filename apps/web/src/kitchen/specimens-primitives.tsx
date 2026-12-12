import { useState } from "react";
import { toast } from "sonner";
import {
	DotsThreeIcon,
	FolderIcon,
	GearIcon,
	HouseIcon,
	MagnifyingGlassIcon,
	PlusIcon,
	TrashIcon,
	UploadIcon,
	VideoCameraIcon,
} from "#/components/icons/icons.tsx";
import { ButtonGroup } from "#/components/kit/button-group.tsx";
import {
	CardBanner,
	CardGroupLabel,
	CardList,
	CardListFooter,
	CardRow,
	CardSection,
	IconTile,
} from "#/components/kit/card-list.tsx";
import { ConfirmDialog } from "#/components/kit/confirm-dialog.tsx";
import { DangerZone, DangerZoneRow } from "#/components/kit/danger-zone.tsx";
import { Meter, MeterLegend } from "#/components/kit/meter.tsx";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { SHEET_DIALOG_INPUT_CLASS, SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { StatusDot, StatusPill } from "#/components/kit/status.tsx";
import { TabBarItem } from "#/components/kit/tab-bar-item.tsx";
import { ToggleChip } from "#/components/kit/toggle-chip.tsx";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "#/components/ui/alert-dialog.tsx";
import { Avatar, AvatarFallback } from "#/components/ui/avatar.tsx";
import { Badge } from "#/components/ui/badge.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "#/components/ui/card.tsx";
import { Checkbox } from "#/components/ui/checkbox.tsx";
import {
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	CommandShortcut,
} from "#/components/ui/command.tsx";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "#/components/ui/context-menu.tsx";
import { CopyButton } from "#/components/ui/copy-button.tsx";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "#/components/ui/dialog.tsx";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { EmptyState } from "#/components/ui/empty.tsx";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "#/components/ui/field.tsx";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "#/components/ui/hover-card.tsx";
import { Input } from "#/components/ui/input.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "#/components/ui/input-group.tsx";
import { Kbd, ShortcutKeys } from "#/components/ui/kbd.tsx";
import { Label } from "#/components/ui/label.tsx";
import { LoadingState } from "#/components/ui/loading-state.tsx";
import { PendingIcon } from "#/components/ui/pending-icon.tsx";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import {
	Popover,
	PopoverContent,
	PopoverDescription,
	PopoverTitle,
	PopoverTrigger,
} from "#/components/ui/popover.tsx";
import { Progress } from "#/components/ui/progress.tsx";
import { RadioGroup, RadioGroupItem } from "#/components/ui/radio-group.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { Separator } from "#/components/ui/separator.tsx";
import { Sheet, SheetContent, SheetHeader, SheetTrigger } from "#/components/ui/sheet.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { Slider } from "#/components/ui/slider.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "#/components/ui/tabs.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { ToggleGroup, ToggleGroupItem } from "#/components/ui/toggle-group.tsx";
import { KeyTooltip, Tooltip, TooltipContent, TooltipTrigger } from "#/components/ui/tooltip.tsx";
import { Row, Specimen } from "./specimen.tsx";

/* The primitives' specimens (ui/ and kit/): type roles, colours, surfaces,
   keys, fields, choices, overlays, feedback and lists. */
export function PrimitiveSpecimens() {
	return (
		<>
			<TypeSpecimen />
			<ColourSpecimen />
			<SurfaceSpecimen />
			<ButtonSpecimen />
			<FormSpecimen />
			<ChoiceSpecimen />
			<OverlaySpecimen />
			<FeedbackSpecimen />
			<ListSpecimen />
		</>
	);
}

const TYPE_ROLES = [
	["text-micro", "Micro 11/16", "Timestamps, counts, keycaps, badges"],
	["text-mini", "Mini 12/16", "Second line of a row, captions, helper text"],
	["text-small", "Small 13/18", "Setting descriptions, banners, notices"],
	["text-regular", "Regular 14/20", "Row titles, buttons, inputs, body"],
	["text-large", "Large 16/22", "Section headings, empty-state titles"],
	["text-title3", "Title 3 18/24", "Dialog, sheet and panel titles"],
	["text-title2", "Title 2 22/28", "Inline figures: 1.2 TB this month"],
	["text-title1", "Title 1 26/32", "Page titles, one per view"],
] as const;

const COLOUR_ROLES = [
	["bg-background", "background"],
	["bg-card", "card"],
	["bg-card-panel", "card-panel"],
	["bg-popover", "popover"],
	["bg-muted", "muted"],
	["bg-accent", "accent"],
	["bg-secondary", "secondary"],
	["bg-primary", "primary"],
	["bg-inset", "inset"],
	["bg-tray", "tray"],
	["bg-border", "border"],
	["bg-destructive", "destructive"],
	["bg-brand", "brand"],
	["bg-info", "info"],
	["bg-state-hover", "state-hover"],
	["bg-state-selected", "state-selected"],
] as const;

const STATUS_COLOURS = [
	["bg-status-running", "running"],
	["bg-status-ready", "ready"],
	["bg-status-waiting", "waiting"],
	["bg-status-failed", "failed"],
	["bg-status-blocked", "blocked"],
	["bg-status-archived", "archived"],
	["bg-status-merged", "merged"],
	["bg-chart-1", "chart-1"],
	["bg-chart-2", "chart-2"],
	["bg-chart-3", "chart-3"],
	["bg-chart-4", "chart-4"],
	["bg-chart-5", "chart-5"],
] as const;

const INKS = [
	["text-foreground", "foreground"],
	["text-secondary-foreground", "secondary-foreground"],
	["text-muted-foreground", "muted-foreground"],
	["text-faint-foreground", "faint-foreground"],
	["text-destructive-ink", "destructive-ink"],
	["text-status-ready-ink", "status-ready-ink"],
	["text-status-waiting-ink", "status-waiting-ink"],
	["text-info-ink", "info-ink"],
] as const;

const SURFACES = [
	["surface-card", "surface-card"],
	["surface-well", "surface-well"],
	["surface-chip", "surface-chip"],
	["surface-button", "surface-button"],
	["surface-float", "surface-float"],
	["surface-field", "surface-field"],
] as const;

const ELEVATIONS = [
	["shadow-(--elevation-1)", "elevation-1"],
	["shadow-(--elevation-2)", "elevation-2"],
	["shadow-(--elevation-3)", "elevation-3"],
	["shadow-(--shadow-inset)", "shadow-inset"],
] as const;

const RADII = [
	["rounded-xs", "xs 4"],
	["rounded-sm", "sm 6"],
	["rounded-md", "md 8"],
	["rounded-control-sm", "control-sm 10"],
	["rounded-lg", "lg 12"],
	["rounded-control-lg", "control-lg 14"],
	["rounded-xl", "xl 18"],
	["rounded-2xl", "2xl 24"],
] as const;

const BUTTON_VARIANTS = ["primary", "secondary", "ghost", "destructive", "link", "text"] as const;
const BUTTON_SIZES = ["xs", "sm", "default", "lg"] as const;

function TypeSpecimen() {
	return (
		<Specimen
			title="Type roles"
			description="Eight roles, one job each. Emphasis comes from weight: 400, 500, 600."
		>
			<Card>
				<CardContent className="flex flex-col divide-y divide-border/40 px-5">
					{TYPE_ROLES.map(([role, name, job]) => (
						<div key={role} className="flex items-baseline gap-6 py-3 max-md:flex-col max-md:gap-1">
							{/* The role and its job share the fixed left column, so the
							    samples get the rest of the row and wrap rather than
							    truncate: every role shows its full sample. */}
							<div className="flex w-56 shrink-0 flex-col gap-0.5 max-md:w-auto">
								<span className="font-mono text-micro text-muted-foreground">{role}</span>
								<span className="text-mini text-muted-foreground">{job}</span>
							</div>
							<div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-6 gap-y-1">
								<span className={role}>{name}</span>
								<span className={`${role} font-medium`}>Medium</span>
								<span className={`${role} font-semibold`}>Semibold</span>
							</div>
						</div>
					))}
				</CardContent>
			</Card>
			<Row label="Mono and caps">
				<span className="font-mono text-micro text-muted-foreground uppercase tracking-caps">C0143.MP4</span>
				<span className="font-mono text-regular">00:12:04:17</span>
				<span className="text-regular tabular-nums">3840 × 2160 · 23.976 fps</span>
			</Row>
		</Specimen>
	);
}

function Swatch({ className, label }: { className: string; label: string }) {
	return (
		<div className="flex flex-col gap-1.5">
			<div className={`h-12 w-full rounded-md hairline ${className}`} />
			<span className="truncate font-mono text-micro text-muted-foreground">{label}</span>
		</div>
	);
}

function ColourSpecimen() {
	return (
		<Specimen title="Colours" description="Roles, never primitives. Each points at a ramp step per theme.">
			<div className="grid grid-cols-8 gap-3 max-md:grid-cols-4">
				{COLOUR_ROLES.map(([className, label]) => (
					<Swatch key={label} className={className} label={label} />
				))}
			</div>
			<div className="grid grid-cols-6 gap-3 max-md:grid-cols-4">
				{STATUS_COLOURS.map(([className, label]) => (
					<Swatch key={label} className={className} label={label} />
				))}
			</div>
			<div className="grid grid-cols-4 gap-x-6 gap-y-2 max-md:grid-cols-2">
				{INKS.map(([className, label]) => (
					<span key={label} className={`${className} text-regular font-medium`}>
						{label}
					</span>
				))}
			</div>
		</Specimen>
	);
}

function SurfaceSpecimen() {
	return (
		<Specimen title="Surfaces, elevation and radii">
			<div className="grid grid-cols-3 gap-4 max-md:grid-cols-2">
				{SURFACES.map(([className, label]) => (
					<div
						key={label}
						className={`${className} flex h-20 items-end rounded-lg p-3 font-mono text-micro text-muted-foreground`}
					>
						{label}
					</div>
				))}
			</div>
			<div className="grid grid-cols-3 gap-4 max-md:grid-cols-1">
				<Card>
					<CardHeader>
						<CardTitle>Card</CardTitle>
						<CardDescription>The default panel recipe.</CardDescription>
					</CardHeader>
				</Card>
				<Card variant="selected">
					<CardHeader>
						<CardTitle>Selected card</CardTitle>
						<CardDescription>The selected recipe.</CardDescription>
					</CardHeader>
				</Card>
				<div className="rounded-xl bg-popover p-5 shadow-(--elevation-2)">
					<span className="text-regular font-medium">Popover plate</span>
				</div>
			</div>
			<div className="grid grid-cols-4 gap-4 max-md:grid-cols-2">
				{ELEVATIONS.map(([className, label]) => (
					<div
						key={label}
						className={`${className} flex h-16 items-end rounded-lg bg-card-panel p-3 font-mono text-micro text-muted-foreground`}
					>
						{label}
					</div>
				))}
			</div>
			<div className="flex flex-wrap gap-4">
				{RADII.map(([className, label]) => (
					<div key={label} className="flex flex-col items-center gap-1.5">
						<div className={`${className} size-14 bg-secondary hairline`} />
						<span className="font-mono text-micro text-muted-foreground">{label}</span>
					</div>
				))}
			</div>
		</Specimen>
	);
}

function ButtonSpecimen() {
	const [pressed, setPressed] = useState(true);
	const [chips, setChips] = useState(["A-cam", "B-cam", "Drone"]);
	return (
		<Specimen title="Keys" description="Button variants and sizes, groups, chips and keycaps.">
			{BUTTON_VARIANTS.map((variant) => (
				<Row key={variant} label={variant}>
					{BUTTON_SIZES.map((size) => (
						<Button key={size} variant={variant} size={size}>
							{size === "xs" ? <PlusIcon /> : null}
							{variant === "destructive" ? "Delete" : "Upload"}
						</Button>
					))}
					<Button variant={variant} disabled>
						Disabled
					</Button>
				</Row>
			))}
			<Row label="Icon keys">
				<Button size="icon-xs" variant="ghost" aria-label="More">
					<DotsThreeIcon />
				</Button>
				<Button size="icon-sm" aria-label="Settings">
					<GearIcon />
				</Button>
				<Button size="icon" variant="primary" aria-label="Upload">
					<UploadIcon />
				</Button>
				<Button size="icon-lg" variant="ghost" aria-label="Search">
					<MagnifyingGlassIcon />
				</Button>
			</Row>
			<Row label="ButtonGroup, ToggleChip, RemovableChip, CopyButton">
				<ButtonGroup>
					<Button size="sm">Raw</Button>
					<Button size="sm">Cuts</Button>
					<Button size="sm">All</Button>
				</ButtonGroup>
				<ToggleChip pressed={pressed} onClick={() => setPressed((p) => !p)} count={12}>
					Needs review
				</ToggleChip>
				{chips.map((chip) => (
					<RemovableChip
						key={chip}
						removeLabel={`Remove ${chip}`}
						onRemove={() => setChips((all) => all.filter((c) => c !== chip))}
					>
						{chip}
					</RemovableChip>
				))}
				<CopyButton value="https://kinema.example/v/abc123" aria-label="Copy link" />
			</Row>
			<Row label="Kbd, ShortcutKeys, KeyTooltip">
				<Kbd>K</Kbd>
				<Kbd tone="filled">Esc</Kbd>
				<ShortcutKeys keys={["⌘", "K"]} />
				<ShortcutKeys sequence={["G", "P"]} size="sm" />
				<KeyTooltip label="Play or pause" shortcut="Space">
					<Button size="sm">Hover me</Button>
				</KeyTooltip>
			</Row>
		</Specimen>
	);
}

function FormSpecimen() {
	return (
		<Specimen title="Fields" description="Input, Textarea, InputGroup, Field, Select.">
			<FieldGroup className="max-w-md">
				<Field>
					<FieldLabel htmlFor="k-title">Title</FieldLabel>
					<Input id="k-title" placeholder="Carousel grade v3" />
					<FieldDescription>Shown on the review page.</FieldDescription>
				</Field>
				<Field data-invalid>
					<FieldLabel htmlFor="k-slug">Slug</FieldLabel>
					<Input id="k-slug" aria-invalid defaultValue="carousel grade" />
					<FieldError>Slugs can’t contain spaces.</FieldError>
				</Field>
				<Field>
					<FieldLabel htmlFor="k-search">Search</FieldLabel>
					<InputGroup>
						<InputGroupAddon>
							<MagnifyingGlassIcon />
						</InputGroupAddon>
						<InputGroupInput id="k-search" placeholder="Search footage…" />
					</InputGroup>
				</Field>
				<Field>
					<FieldLabel htmlFor="k-notes">Notes</FieldLabel>
					<Textarea id="k-notes" placeholder="Leave a note for the editor…" />
				</Field>
				<Field>
					<FieldLabel>Project</FieldLabel>
					<Select defaultValue="launch">
						<SelectTrigger>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="launch">Launch film</SelectItem>
							<SelectItem value="carousel">Carousel</SelectItem>
							<SelectItem value="interviews">Interviews</SelectItem>
						</SelectContent>
					</Select>
				</Field>
				<Field>
					<Label htmlFor="k-readonly">Read only</Label>
					<Input id="k-readonly" readOnly value="C0143.MP4" />
				</Field>
			</FieldGroup>
		</Specimen>
	);
}

function ChoiceSpecimen() {
	const [segment, setSegment] = useState<"raw" | "cuts">("raw");
	const [volume, setVolume] = useState(60);
	return (
		<Specimen
			title="Choices"
			description="Checkbox, Switch, RadioGroup, Slider, ToggleGroup, SegmentedControl, Tabs."
		>
			<Row>
				<Label className="flex items-center gap-2">
					<Checkbox defaultChecked /> Checked
				</Label>
				<Label className="flex items-center gap-2">
					<Checkbox /> Unchecked
				</Label>
				<Label className="flex items-center gap-2">
					<Checkbox indeterminate /> Mixed
				</Label>
				<Label className="flex items-center gap-2">
					<Switch defaultChecked /> On
				</Label>
				<Label className="flex items-center gap-2">
					<Switch size="sm" /> Small
				</Label>
			</Row>
			<RadioGroup defaultValue="standard" className="flex gap-4">
				<Label className="flex items-center gap-2">
					<RadioGroupItem value="standard" /> Standard
				</Label>
				<Label className="flex items-center gap-2">
					<RadioGroupItem value="infrequent" /> Infrequent access
				</Label>
			</RadioGroup>
			<div className="flex max-w-md flex-col gap-4">
				<Slider
					aria-label="Volume"
					value={volume}
					onValueChange={(value) => setVolume(Array.isArray(value) ? (value[0] ?? 0) : value)}
				/>
				<Slider aria-label="Brand slider" defaultValue={30} tone="brand" />
			</div>
			<Row>
				<ToggleGroup defaultValue={["grid"]}>
					<ToggleGroupItem value="grid">Grid</ToggleGroupItem>
					<ToggleGroupItem value="list">List</ToggleGroupItem>
					<ToggleGroupItem value="timeline">Timeline</ToggleGroupItem>
				</ToggleGroup>
				<SegmentedControl
					aria-label="Kind"
					value={segment}
					onValueChange={setSegment}
					options={[
						{ value: "raw", label: "Raw" },
						{ value: "cuts", label: "Cuts" },
					]}
				/>
				<SegmentedControl
					aria-label="Kind (small)"
					size="sm"
					value={segment}
					onValueChange={setSegment}
					options={[
						{ value: "raw", label: "Raw" },
						{ value: "cuts", label: "Cuts" },
					]}
				/>
			</Row>
			<Tabs defaultValue="comments" className="max-w-md">
				<TabsList>
					<TabsTrigger value="comments">Comments</TabsTrigger>
					<TabsTrigger value="versions">Versions</TabsTrigger>
					<TabsTrigger value="sources">Sources</TabsTrigger>
				</TabsList>
				<TabsContent value="comments" className="pt-3 text-small text-muted-foreground">
					Three open comments.
				</TabsContent>
				<TabsContent value="versions" className="pt-3 text-small text-muted-foreground">
					v1, v2 and v3.
				</TabsContent>
				<TabsContent value="sources" className="pt-3 text-small text-muted-foreground">
					Four raw clips.
				</TabsContent>
			</Tabs>
		</Specimen>
	);
}

function OverlaySpecimen() {
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [plainConfirmOpen, setPlainConfirmOpen] = useState(false);
	const [sheetDialogOpen, setSheetDialogOpen] = useState(false);
	const [commandOpen, setCommandOpen] = useState(false);
	const [sheetOpen, setSheetOpen] = useState(false);
	const [showComments, setShowComments] = useState(true);
	return (
		<Specimen title="Overlays" description="Dialogs, sheets, popovers, menus, tooltips and the palette.">
			<Row>
				<Dialog>
					<DialogTrigger render={<Button>Dialog</Button>} />
					<DialogContent>
						<DialogHeader>
							<DialogTitle>Rename video</DialogTitle>
							<DialogDescription>Everyone on the team sees the new name.</DialogDescription>
						</DialogHeader>
						<Input defaultValue="Carousel grade" />
						<DialogFooter>
							<Button variant="primary">Save</Button>
						</DialogFooter>
					</DialogContent>
				</Dialog>
				<AlertDialog>
					<AlertDialogTrigger render={<Button>Alert dialog</Button>} />
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>Discard upload?</AlertDialogTitle>
							<AlertDialogDescription>The parts sent so far are deleted.</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Keep uploading</AlertDialogCancel>
							<AlertDialogAction variant="destructive">Discard</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
				<Button onClick={() => setConfirmOpen(true)}>ConfirmDialog</Button>
				<ConfirmDialog
					open={confirmOpen}
					onOpenChange={setConfirmOpen}
					title="Delete “C0143.MP4”?"
					description="The original and its Mux asset are deleted. This can’t be undone."
					facts={[
						{ label: "Size", value: "88.4 GB" },
						{ label: "ID", value: "vid_01HZX", mono: true },
					]}
					confirmationText="C0143.MP4"
					confirmLabel="Delete clip"
					onConfirm={() => setConfirmOpen(false)}
				/>
				<Button onClick={() => setPlainConfirmOpen(true)}>ConfirmDialog, no body</Button>
				<ConfirmDialog
					open={plainConfirmOpen}
					onOpenChange={setPlainConfirmOpen}
					title="Delete 3 videos?"
					description="The original, review copy and comments are deleted. This can’t be undone."
					confirmLabel="Delete 3 videos"
					onConfirm={() => setPlainConfirmOpen(false)}
				/>
				<Button onClick={() => setSheetDialogOpen(true)}>SheetDialog</Button>
				<SheetDialog
					open={sheetDialogOpen}
					onOpenChange={setSheetDialogOpen}
					title="New project"
					description="Projects hold cuts and raw footage."
					confirmLabel="Create"
					onConfirm={() => setSheetDialogOpen(false)}
				>
					<SheetDialogField label="Name" htmlFor="k-project">
						<Input id="k-project" className={SHEET_DIALOG_INPUT_CLASS} placeholder="Launch film" />
					</SheetDialogField>
				</SheetDialog>
				<Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
					<SheetTrigger render={<Button>Sheet</Button>} />
					<SheetContent side="right">
						<SheetHeader title="Details" onClose={() => setSheetOpen(false)} />
						<div className="p-5 text-small text-muted-foreground">Side sheet content.</div>
					</SheetContent>
				</Sheet>
				<Button onClick={() => setCommandOpen(true)}>
					Command <ShortcutKeys keys={["⌘", "K"]} size="sm" />
				</Button>
				<CommandDialog open={commandOpen} onOpenChange={setCommandOpen}>
					<CommandInput placeholder="Search projects and videos…" />
					<CommandList>
						<CommandEmpty>No results.</CommandEmpty>
						<CommandGroup heading="Projects">
							<CommandItem onSelect={() => setCommandOpen(false)}>
								<FolderIcon /> Launch film
							</CommandItem>
							<CommandItem onSelect={() => setCommandOpen(false)}>
								<FolderIcon /> Carousel
							</CommandItem>
						</CommandGroup>
						<CommandGroup heading="Actions">
							<CommandItem onSelect={() => setCommandOpen(false)}>
								<UploadIcon /> Upload footage
								<CommandShortcut>U</CommandShortcut>
							</CommandItem>
						</CommandGroup>
					</CommandList>
				</CommandDialog>
			</Row>
			<Row>
				<Popover>
					<PopoverTrigger render={<Button>Popover</Button>} />
					<PopoverContent className="w-64">
						<PopoverTitle>Share timecode</PopoverTitle>
						<PopoverDescription>Links open the video at 00:12:04.</PopoverDescription>
					</PopoverContent>
				</Popover>
				<DropdownMenu>
					<DropdownMenuTrigger render={<Button>Dropdown menu</Button>} />
					<DropdownMenuContent>
						<DropdownMenuLabel>Video</DropdownMenuLabel>
						<DropdownMenuItem>
							<VideoCameraIcon /> Open
						</DropdownMenuItem>
						<DropdownMenuCheckboxItem checked={showComments} onCheckedChange={setShowComments}>
							Show comments
						</DropdownMenuCheckboxItem>
						<DropdownMenuSeparator />
						<DropdownMenuItem variant="destructive">
							<TrashIcon /> Delete
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				<ContextMenu>
					<ContextMenuTrigger className="flex h-9 items-center rounded-lg px-4 text-regular text-muted-foreground hairline">
						Right-click here
					</ContextMenuTrigger>
					<ContextMenuContent>
						<ContextMenuItem>Copy link</ContextMenuItem>
						<ContextMenuItem>Download original</ContextMenuItem>
						<ContextMenuSeparator />
						<ContextMenuItem variant="destructive">Delete</ContextMenuItem>
					</ContextMenuContent>
				</ContextMenu>
				<Tooltip>
					<TooltipTrigger render={<Button variant="ghost">Tooltip</Button>} />
					<TooltipContent>Plain tooltip</TooltipContent>
				</Tooltip>
				<HoverCard>
					<HoverCardTrigger render={<Button variant="ghost">Hover card</Button>} />
					<HoverCardContent className="w-64">
						<div className="flex flex-col gap-1">
							<span className="text-regular font-medium">C0143.MP4</span>
							<span className="text-mini text-muted-foreground">XAVC S-I · 50 min · 88.4 GB</span>
						</div>
					</HoverCardContent>
				</HoverCard>
			</Row>
		</Specimen>
	);
}

function FeedbackSpecimen() {
	const [pending, setPending] = useState(false);
	return (
		<Specimen
			title="Feedback"
			description="Badges, status, progress, meters, loading and empty states, toasts."
		>
			<Row label="Badge">
				<Badge>Default</Badge>
				<Badge variant="secondary">Secondary</Badge>
				<Badge variant="destructive">Destructive</Badge>
				<Badge variant="outline">Outline</Badge>
				<Badge size="sm">Small</Badge>
			</Row>
			<Row label="StatusDot and StatusPill">
				<StatusDot tone="ok" label="Ready" />
				<StatusDot tone="warn" label="Processing" />
				<StatusDot tone="error" label="Failed" />
				<StatusDot tone="info" label="Info" />
				<StatusDot tone="neutral" label="Archived" />
				<StatusPill tone="ok" dot>
					Ready
				</StatusPill>
				<StatusPill tone="warn">Processing</StatusPill>
				<StatusPill tone="error" size="sm">
					Failed
				</StatusPill>
				<StatusPill tone="info">Uploading</StatusPill>
			</Row>
			<Row label="PixelStatusGlyph">
				{(["working", "attention", "done", "failed", "idle"] as const).map((status) => (
					<span key={status} className="flex items-center gap-1.5 text-mini text-muted-foreground">
						<PixelStatusGlyph status={status} /> {status}
					</span>
				))}
			</Row>
			<div className="flex max-w-md flex-col gap-4">
				<Progress value={42} aria-label="Upload progress" />
				<Progress value={null} aria-label="Indeterminate" />
				<Meter value={1.2} max={2} secondary={0.3} label="Storage this month" />
				<MeterLegend
					items={[
						{ label: "1.2 TB stored", kind: "used" },
						{ label: "0.3 TB uploading", kind: "held" },
					]}
				/>
			</div>
			<Row label="Skeleton, LoadingState, PendingIcon">
				<Skeleton className="h-4 w-40" />
				<Skeleton variant="card" className="h-10 w-24" />
				<Button size="sm" onClick={() => setPending((p) => !p)}>
					<PendingIcon pending={pending} icon={<UploadIcon />} />
					{pending ? "Pending" : "Toggle pending"}
				</Button>
			</Row>
			<div className="h-32 rounded-xl hairline">
				<LoadingState showLabel label="Loading footage…" />
			</div>
			<EmptyState
				icon={<VideoCameraIcon />}
				title="No footage yet"
				description="Drop camera originals here or upload from the CLI."
				action={
					<Button variant="primary" size="sm">
						<UploadIcon /> Upload
					</Button>
				}
			/>
			<Row label="Toasts (need <Toaster /> mounted at the root)">
				<Button size="sm" onClick={() => toast.success("Upload finished")}>
					Success
				</Button>
				<Button size="sm" onClick={() => toast.error("Mux couldn’t read the file")}>
					Error
				</Button>
				<Button size="sm" onClick={() => toast("Comment added", { description: "At 00:12:04" })}>
					Default
				</Button>
				<Button size="sm" onClick={() => toast.loading("Encoding…")}>
					Loading
				</Button>
			</Row>
		</Specimen>
	);
}

function ListSpecimen() {
	const [notify, setNotify] = useState(true);
	const [tab, setTab] = useState("home");
	return (
		<Specimen title="Lists and settings" description="CardList, CardRow, DangerZone, avatars, tab bar.">
			<CardBanner tone="warn">Two uploads are still in progress.</CardBanner>
			<CardList>
				<CardRow label="Email me on new comments" hint="Only for videos you uploaded.">
					<Switch checked={notify} onCheckedChange={setNotify} />
				</CardRow>
				<CardRow label="Default storage class" hint="Raw clips move to infrequent access after 30 days.">
					<Select defaultValue="standard">
						<SelectTrigger size="sm" className="w-40">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="standard">Standard</SelectItem>
							<SelectItem value="infrequent">Infrequent</SelectItem>
						</SelectContent>
					</Select>
				</CardRow>
				<CardRow
					layout="table"
					leading={
						<IconTile>
							<VideoCameraIcon />
						</IconTile>
					}
					label="C0143.MP4"
					hint="88.4 GB · 50 min"
				>
					<Button size="sm" variant="ghost">
						Open
					</Button>
				</CardRow>
				<CardListFooter meta="3 rows" />
			</CardList>
			<CardSection label="Members">
				<CardGroupLabel>Admins</CardGroupLabel>
				<CardList>
					<CardRow
						layout="table"
						leading={
							<Avatar size={32}>
								<AvatarFallback>BR</AvatarFallback>
							</Avatar>
						}
						label="Sam"
						hint="Admin"
					/>
				</CardList>
			</CardSection>
			<Row label="Avatar">
				{([16, 20, 24, 32] as const).map((size) => (
					<Avatar key={size} size={size}>
						<AvatarFallback>KM</AvatarFallback>
					</Avatar>
				))}
			</Row>
			<Separator />
			<DangerZone description="These actions can’t be undone.">
				<DangerZoneRow
					title="Delete project"
					description="Deletes every cut and raw clip in it."
					action={<Button variant="destructive">Delete project</Button>}
				/>
			</DangerZone>
			<div className="flex max-w-sm rounded-xl bg-tray p-1 hairline">
				<TabBarItem active={tab === "home"} icon={HouseIcon} label="Home" onClick={() => setTab("home")} />
				<TabBarItem
					active={tab === "projects"}
					icon={FolderIcon}
					label="Projects"
					onClick={() => setTab("projects")}
				/>
				<TabBarItem
					active={tab === "settings"}
					icon={GearIcon}
					label="Settings"
					onClick={() => setTab("settings")}
				/>
			</div>
		</Specimen>
	);
}
