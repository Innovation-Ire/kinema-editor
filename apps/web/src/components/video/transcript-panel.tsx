import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import {
	DotsThreeIcon,
	DownloadIcon,
	MagnifyingGlassIcon,
	PencilIcon,
	PlusIcon,
	UploadIcon,
} from "#/components/icons/icons.tsx";
import { type PlayerStore, usePlayerSelector } from "#/components/molecules/player/player-store.ts";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { api } from "#/lib/api.ts";
import { useTranscript } from "#/lib/queries/transcripts.ts";
import { parseVtt } from "#shared/captions.ts";
import type { TranscriptCue, TranscriptResponse } from "#shared/contract.ts";
import { formatTimecode } from "#shared/timecode.ts";

export type TranscriptDraft = { revision: string | null; language: string | null; cues: TranscriptCue[] };
export function TranscriptPanel({
	videoId,
	frameRate,
	withHours,
	store,
	canEdit,
	onSeek,
	draft,
	setDraft,
}: {
	videoId: string;
	frameRate: number | null;
	withHours: boolean;
	store: PlayerStore;
	canEdit: boolean;
	onSeek: (seconds: number) => void;
	draft: TranscriptDraft | null;
	setDraft: (value: TranscriptDraft | null) => void;
}) {
	const result = useTranscript(videoId);
	const client = useQueryClient();
	const input = useRef<HTMLInputElement>(null);
	const [editing, setEditing] = useState<number | null>(null);
	const [search, setSearch] = useState("");
	const source = result.data;
	const cues = draft?.cues ?? source?.cues ?? [];
	const active = usePlayerSelector(store, (state) =>
		cues.findIndex((cue) => cue.start <= state.currentTime && cue.end > state.currentTime),
	);
	const follow = useCallback((node: HTMLDivElement | null) => node?.scrollIntoView({ block: "nearest" }), []);
	const path = `/api/videos/${videoId}/transcript`;
	const save = useMutation({
		mutationFn: (body: TranscriptDraft) => api<TranscriptResponse>(path, { method: "PUT", body }),
		onSuccess: (data) => {
			for (const editedOnly of [false, true]) client.setQueryData(["transcript", videoId, editedOnly], data);
			setDraft(null);
			setEditing(null);
			toast.success("Transcript saved");
		},
		onError: (error) => toast.error(error.message),
	});
	function replace(next: TranscriptCue[]) {
		setDraft({
			revision: draft ? draft.revision : (source?.revision ?? null),
			language: draft ? draft.language : (source?.language ?? null),
			cues: next,
		});
	}
	function update(index: number, patch: Partial<TranscriptCue>) {
		replace(cues.map((cue, i) => (i === index ? { ...cue, ...patch } : cue)));
	}
	async function read(file: File) {
		try {
			const raw = await file.text();
			const parsed = parseVtt(raw, true);
			if (!parsed.length || parsed.length !== raw.split("-->").length - 1)
				throw new Error("Check the timestamps in the SRT or VTT file.");
			replace(parsed);
			setEditing(null);
			setSearch("");
		} catch (error) {
			toast.error(error instanceof Error ? error.message : "Couldn’t read captions");
		}
	}
	function add() {
		const start = Number(store.get().currentTime.toFixed(3));
		const next = cues.findIndex((c) => c.start > start);
		const index = next < 0 ? cues.length : next;
		const list = cues.slice();
		list.splice(index, 0, {
			start,
			end: Math.min(start + 2, cues[index]?.start ?? Infinity, store.get().duration || Infinity),
			text: "",
		});
		replace(list);
		setSearch("");
		setEditing(index);
	}
	const phrase = search.trim().toLowerCase();
	const matches = cues.flatMap((cue, index) =>
		!phrase || index === editing || `${cue.speaker ?? ""} ${cue.text}`.toLowerCase().includes(phrase)
			? [index]
			: [],
	);
	return (
		<div className="flex min-h-0 flex-1 flex-col text-small">
			<div className="flex shrink-0 flex-col gap-2 px-3 pt-3 pb-1">
				{draft ? (
					<div className="flex items-center gap-2">
						<span className="mr-auto text-mini text-muted-foreground">
							{draft.cues.length} cues · Unsaved
						</span>
						<Button
							size="xs"
							className="max-md:h-11"
							variant="ghost"
							disabled={save.isPending}
							onClick={() => {
								setDraft(null);
								setEditing(null);
							}}
						>
							Cancel
						</Button>
						<Button
							size="xs"
							className="max-md:h-11"
							variant="primary"
							disabled={!draft.cues.length || save.isPending}
							onClick={() => save.mutate(draft)}
						>
							Save
						</Button>
					</div>
				) : null}
				<div className="flex items-center gap-1">
					{cues.length > 0 ? (
						<div className="relative min-w-0 flex-1">
							<MagnifyingGlassIcon className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" />
							<Input
								type="search"
								className="pl-9 text-small max-md:h-11"
								aria-label="Search transcript"
								placeholder="Find words or speakers"
								value={search}
								onChange={(event) => setSearch(event.target.value)}
							/>
						</div>
					) : null}
					{canEdit ? (
						<Input
							type="file"
							className="hidden"
							ref={input}
							accept=".srt,.vtt"
							aria-label="Import captions"
							onChange={(event) => {
								const file = event.target.files?.[0];
								event.target.value = "";
								if (file) void read(file);
							}}
						/>
					) : null}
					{canEdit || (!draft && source?.status === "ready") ? (
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										size="icon"
										variant="ghost"
										className="max-md:size-11"
										aria-label="Transcript actions"
									/>
								}
							>
								<DotsThreeIcon className="size-4" />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								{canEdit && source ? (
									<DropdownMenuItem disabled={save.isPending} onClick={add}>
										<PlusIcon />
										Add cue at playhead
									</DropdownMenuItem>
								) : null}
								{canEdit && !draft ? (
									<DropdownMenuItem onClick={() => input.current?.click()}>
										<UploadIcon />
										Import SRT / VTT
									</DropdownMenuItem>
								) : null}
								{!draft && source?.status === "ready"
									? ["srt", "vtt"].map((format) => (
											<DropdownMenuItem
												key={format}
												render={
													<a href={`${path}?format=${format}`} download={`transcript.${format}`}>
														<DownloadIcon />
														Download {format.toUpperCase()}
													</a>
												}
											/>
										))
									: null}
							</DropdownMenuContent>
						</DropdownMenu>
					) : null}
				</div>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto p-2">
				{result.isError ? (
					<Button variant="secondary" size="sm" onClick={() => void result.refetch()}>
						Retry transcript
					</Button>
				) : null}
				{!cues.length && !result.isError ? (
					<p className="p-2 text-muted-foreground">
						{result.isPending
							? "Loading transcript…"
							: source?.status === "preparing"
								? "Generating captions…"
								: "No captions yet."}
					</p>
				) : null}
				{phrase && !matches.length ? (
					<p className="p-2 text-muted-foreground">No matching captions.</p>
				) : null}
				{matches.map((index) => {
					const cue = cues[index];
					if (!cue) return null;
					const current = index === active;
					return (
						<div
							key={index === editing ? `editing-${editing}` : `${cue.start}-${cue.end}-${index}`}
							ref={current && editing === null && !phrase ? follow : undefined}
							className="group/cue rounded-lg transition-colors duration-(--duration-fast) hover:bg-state-hover aria-current:bg-state-selected"
							aria-current={current ? "true" : undefined}
						>
							{index === editing ? (
								<fieldset disabled={save.isPending} className="flex flex-col gap-2 rounded-lg bg-inset p-2">
									<div className="flex gap-2">
										{(["start", "end"] as const).map((key) => (
											<label htmlFor={`cue-${key}`} key={key} className="min-w-0 flex-1 text-mini">
												{key === "start" ? "Start" : "End"} (s)
												<Input
													id={`cue-${key}`}
													type="number"
													visualSize="sm"
													min={0}
													step="0.001"
													defaultValue={cue[key]}
													onChange={(event) => update(index, { [key]: Number(event.target.value) })}
												/>
											</label>
										))}
									</div>
									<Input
										visualSize="sm"
										placeholder="Speaker"
										aria-label="Speaker"
										value={cue.speaker ?? ""}
										onChange={(event) => update(index, { speaker: event.target.value || undefined })}
									/>
									<Textarea
										aria-label="Cue text"
										value={cue.text}
										onChange={(event) => update(index, { text: event.target.value })}
									/>
									<div className="flex justify-between">
										<Button
											variant="ghost"
											size="xs"
											className="max-md:h-11"
											onClick={() => {
												replace(cues.filter((_, i) => i !== index));
												setEditing(null);
											}}
										>
											Remove cue
										</Button>
										<Button
											variant="secondary"
											size="xs"
											className="max-md:h-11"
											onClick={() => setEditing(null)}
										>
											Done
										</Button>
									</div>
								</fieldset>
							) : (
								<div className="flex items-start gap-1 px-3 py-2.5">
									<Button
										variant="text"
										size={null}
										className="min-w-0 flex-1 flex-col items-start gap-1 whitespace-normal text-left text-small leading-relaxed"
										onClick={() => onSeek(cue.start)}
									>
										<span className="flex max-w-full items-center gap-2 text-mini text-muted-foreground">
											<span className="font-mono tabular-nums">
												{formatTimecode(cue.start, frameRate, withHours)}
											</span>
											<span className="truncate font-medium text-foreground">{cue.speaker}</span>
										</span>
										<span className="break-words">{cue.text}</span>
									</Button>
									{canEdit ? (
										<Button
											size="icon-xs"
											variant="ghost"
											aria-label={`Edit cue ${index + 1}`}
											className="text-muted-foreground transition-opacity duration-(--duration-fast) group-focus-within/cue:opacity-100 group-hover/cue:opacity-100 max-md:size-11 pointer-fine:opacity-0"
											onClick={() => {
												setEditing(index);
												onSeek(cue.start);
											}}
										>
											<PencilIcon />
										</Button>
									) : null}
								</div>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}
