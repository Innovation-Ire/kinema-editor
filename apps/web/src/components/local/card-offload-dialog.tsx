// The card offload prompt (Kinema Desktop): a camera card was mounted, and
// nothing copies until the user answers. Every time, it asks where the copy
// goes (a drive or folder, the last one first), which cloud folder the clips
// upload to (the last one first) and what to call the card (the volume name
// plus the date). Confirming starts copy → verify → upload in the desktop app;
// "Not now" forgets the prompt until the card is mounted again.
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { FolderIcon, FolderOpenIcon } from "#/components/icons/icons.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	PickerCommand,
} from "#/components/ui/command.tsx";
import { Input } from "#/components/ui/input.tsx";
import { RadioGroup, RadioGroupItem } from "#/components/ui/radio-group.tsx";
import { fetchAll, queryString } from "#/lib/api.ts";
import {
	useChooseOffloadDestination,
	useDismissCard,
	useOffloadState,
	useStartOffload,
} from "#/lib/queries/card-offload.ts";
import type { DetectedCard, OffloadFolder, OffloadState } from "#/lib/queries/local.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import { cn } from "#/lib/utils.ts";
import type { FolderExpanded } from "#shared/contract.ts";

/** Asks about the first card waiting for an answer; renders nothing otherwise. */
export function CardOffloadPrompt() {
	const offload = useOffloadState();
	const state = offload.data;
	const card = state?.cards[0];
	if (!state || !card) return null;
	/* Keyed by card, so a second card starts from its own defaults. */
	return <CardOffloadDialog key={card.id} card={card} state={state} />;
}

export function clipSummary(card: Pick<DetectedCard, "clipCount" | "totalBytes">) {
	return `${card.clipCount} ${card.clipCount === 1 ? "clip" : "clips"}, ${formatBytes(card.totalBytes)}`;
}

function CardOffloadDialog({ card, state }: { card: DetectedCard; state: OffloadState }) {
	const start = useStartOffload();
	const dismiss = useDismissCard();
	const choose = useChooseOffloadDestination();
	const [destination, setDestination] = useState<string | null>(
		card.resumable?.destination ?? state.prefs.destination ?? state.destinations[0]?.path ?? null,
	);
	/* A folder picked with the native picker that isn't one of the offered drives. */
	const [picked, setPicked] = useState<string | null>(null);
	const [folder, setFolder] = useState<OffloadFolder | null>(state.prefs.folder);
	const [name, setName] = useState(card.resumable?.cardName ?? card.defaultName);

	const choices = [...state.destinations];
	for (const path of [picked, destination]) {
		if (path && !choices.some((choice) => choice.path === path)) {
			choices.push({
				path,
				label: path.split("/").filter(Boolean).pop() ?? path,
				freeBytes: null,
				kind: "last",
			});
		}
	}
	const chosen = choices.find((choice) => choice.path === destination) ?? null;
	const cardName = name.trim();
	const resuming =
		card.resumable !== null &&
		card.resumable.destination === destination &&
		card.resumable.cardName === cardName;
	const tooSmall = !resuming && chosen?.freeBytes != null && chosen.freeBytes < card.totalBytes;

	const chooseFolder = () =>
		choose.mutate(undefined, {
			onSuccess: (path) => {
				if (!path) return;
				setPicked(path);
				setDestination(path);
			},
		});

	return (
		<SheetDialog
			open
			width="lg"
			onOpenChange={(open) => {
				if (!open) dismiss.mutate(card.id);
			}}
			title={`Card ${card.volumeName} detected`}
			description={`${clipSummary(card)} · ${card.layout.name}`}
			cancelLabel="Not now"
			confirmLabel={
				resuming ? "Resume offload" : `Copy ${card.clipCount} ${card.clipCount === 1 ? "clip" : "clips"}`
			}
			confirmDisabled={!destination || !folder || cardName.length === 0}
			pending={start.isPending}
			onConfirm={() => {
				if (!destination || !folder || !cardName) return;
				start.mutate({ cardId: card.id, destination, cardName, folder });
			}}
			footerHint="Clips upload once every copy is verified. You can eject the card then."
		>
			<SheetDialogField
				label="Copy to"
				hint={
					tooSmall && chosen?.freeBytes != null
						? `Only ${formatBytes(chosen.freeBytes)} free there; this card needs ${formatBytes(card.totalBytes)}.`
						: destination
							? `The copy goes in ${destination.replace(/\/+$/, "")}/${cardName || "…"}/`
							: undefined
				}
			>
				<div className="flex flex-col gap-2">
					{choices.length > 0 ? (
						<RadioGroup<string>
							value={destination ?? undefined}
							onValueChange={(value) => setDestination(value)}
							aria-label="Copy to"
							className="gap-1"
						>
							{choices.map((choice) => {
								const short = choice.freeBytes != null && !resuming && choice.freeBytes < card.totalBytes;
								return (
									// biome-ignore lint/a11y/noLabelWithoutControl: RadioGroupItem (Base UI) renders its native input inside this label
									<label
										key={choice.path}
										className="flex cursor-pointer items-center gap-3 rounded-md px-2 py-2 hover:bg-state-hover"
									>
										<RadioGroupItem value={choice.path} />
										<span className="flex min-w-0 flex-1 flex-col">
											<span className="truncate text-regular text-foreground">
												{choice.label}
												{choice.kind === "last" && choice.path === state.prefs.destination ? (
													<span className="text-muted-foreground"> · last used</span>
												) : null}
											</span>
											<span className="truncate text-mini text-muted-foreground">{choice.path}</span>
										</span>
										{choice.freeBytes != null ? (
											<span
												className={cn(
													"shrink-0 text-mini tabular-nums",
													short ? "text-destructive-ink" : "text-muted-foreground",
												)}
											>
												{formatBytes(choice.freeBytes)} free
											</span>
										) : null}
									</label>
								);
							})}
						</RadioGroup>
					) : null}
					<Button
						type="button"
						variant="secondary"
						size="sm"
						className="self-start"
						disabled={choose.isPending}
						onClick={chooseFolder}
					>
						<FolderOpenIcon />
						Choose folder…
					</Button>
				</div>
			</SheetDialogField>
			<SheetDialogField label="Upload to" hint="A folder in Kinema. Clips upload with camera metadata.">
				{(id) => <CloudFolderPicker id={id} folder={folder} onChange={setFolder} />}
			</SheetDialogField>
			<SheetDialogField
				label="Card name"
				hint="The copy’s folder name. Defaults to the card and today’s date."
			>
				{(id) => (
					<Input
						id={id}
						value={name}
						autoComplete="off"
						spellCheck={false}
						maxLength={100}
						onChange={(event) => setName(event.target.value)}
					/>
				)}
			</SheetDialogField>
		</SheetDialog>
	);
}

/* Cloud folders, as the Publish dialog lists them: the top level until you
   type, then every match. */
function CloudFolderPicker({
	id,
	folder,
	onChange,
}: {
	id: string;
	folder: OffloadFolder | null;
	onChange: (folder: OffloadFolder) => void;
}) {
	const [query, setQuery] = useState("");
	const q = query.trim();
	const folders = useQuery({
		queryKey: ["publish-folders", q],
		queryFn: ({ signal }) =>
			fetchAll<FolderExpanded>(`/api/folders${queryString({ q: q || undefined, expand: "path" })}`, {
				signal,
				limit: 50,
			}),
		placeholderData: (previous) => previous,
		staleTime: 30_000,
	});
	const where = (entry: FolderExpanded) =>
		(entry.path ?? [])
			.slice(0, -1)
			.map((crumb) => crumb.name)
			.join(" / ");
	const listed = folders.data ?? [];
	/* The remembered folder stays visible even when the first page doesn't hold it. */
	const remembered = folder && !q && !listed.some((entry) => entry.id === folder.id) ? folder : null;

	return (
		<PickerCommand shouldFilter={false} className="-mx-1 rounded-lg" selectedValue={folder?.id ?? null}>
			<CommandInput id={id} placeholder="Find a folder…" value={query} onValueChange={setQuery} />
			<CommandList className="max-h-60">
				<CommandEmpty>{folders.isPending ? "Loading…" : "No folders match"}</CommandEmpty>
				{remembered || listed.length > 0 ? (
					<CommandGroup>
						{remembered ? (
							<CommandItem value={remembered.id} aria-selected onSelect={() => onChange(remembered)}>
								<FolderIcon />
								<span className="min-w-0 truncate">{remembered.name}</span>
								<span className="flex-1" />
								<span className="text-mini text-muted-foreground">Chosen</span>
							</CommandItem>
						) : null}
						{listed.map((entry) => (
							<CommandItem
								key={entry.id}
								value={entry.id}
								aria-selected={folder?.id === entry.id}
								onSelect={() => onChange({ id: entry.id, name: entry.name })}
							>
								<FolderIcon />
								<span className="min-w-0 truncate">{entry.name}</span>
								{where(entry) ? (
									<span className="min-w-0 flex-1 truncate text-mini text-muted-foreground">
										{where(entry)}
									</span>
								) : (
									<span className="flex-1" />
								)}
								{folder?.id === entry.id ? (
									<span className="text-mini text-muted-foreground">Chosen</span>
								) : null}
							</CommandItem>
						))}
					</CommandGroup>
				) : null}
			</CommandList>
		</PickerCommand>
	);
}
