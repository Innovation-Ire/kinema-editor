import { useRef, useState } from "react";
import {
	canPickDirectory,
	type DownloadProgress,
	downloadProxies,
	pickDirectory,
	proxyScript,
	readyProxies,
	saveText,
	writeTextFile,
} from "#/components/folders/conform-download.ts";
import { SegmentedControl, type SegmentedOption } from "#/components/kit/segmented-control.tsx";
import { SheetDialog, SheetDialogField } from "#/components/kit/sheet-dialog.tsx";
import { PropertyList } from "#/components/molecules/property-list.tsx";
import { Button } from "#/components/ui/button.tsx";
import { CopyButton } from "#/components/ui/copy-button.tsx";
import { Progress } from "#/components/ui/progress.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { formatBytes } from "#/components/video/format.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	type ConformKind,
	fetchConformFile,
	useConformMap,
	usePrepareProxies,
} from "#/lib/queries/conform.ts";
import type { ConformFormat } from "#shared/operations/conform.ts";

/* "Download proxies + conform map" for a folder (the header's ⋯). Shows how
   many clips have a proxy ready, lets a member ask Mux for MP4 proxies of the
   rest, then saves the proxies (named like the originals, in the folder
   layout) and the conform map into a folder the editor picks. Browsers that
   can't write into a folder get the map and a curl script instead. The CLI
   line does the same from a terminal. */

const KIND_OPTIONS: readonly SegmentedOption<ConformKind>[] = [
	{ value: "raw", label: "Raw clips" },
	{ value: "cut", label: "Cuts" },
	{ value: "all", label: "Both" },
];

const FORMAT_OPTIONS: readonly SegmentedOption<ConformFormat>[] = [
	{ value: "ale", label: "Avid ALE" },
	{ value: "csv", label: "CSV" },
	{ value: "json", label: "JSON" },
];

const FORMAT_HINT: Record<ConformFormat, string> = {
	ale: "Avid, Resolve and Premiere import it: clip names, reels, source timecode and checksums.",
	csv: "Every field and link, for a spreadsheet or a script.",
	json: "The full map, as the API returns it.",
};

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export function ConformDialog({
	folderId,
	folderName,
	canEdit,
	onClose,
}: {
	folderId: string;
	folderName: string;
	canEdit: boolean;
	onClose: () => void;
}) {
	const [kind, setKind] = useState<ConformKind>("raw");
	const [format, setFormat] = useState<ConformFormat>("ale");
	const [progress, setProgress] = useState<DownloadProgress | null>(null);
	const [running, setRunning] = useState(false);
	const abort = useRef<AbortController | null>(null);
	const map = useConformMap(folderId, kind);
	const prepare = usePrepareProxies(folderId);
	const pickable = canPickDirectory();

	const summary = map.data?.summary;
	const ready = map.data ? readyProxies(map.data.data) : [];
	const withoutProxy = (summary?.proxiesMissing ?? 0) + (summary?.proxiesUnavailable ?? 0);
	const cliCommand = `kinema conform ${folderId}${kind === "raw" ? "" : ` --kind ${kind}`} --format ${format} -o ./${folderName.replace(/[^\w.-]+/g, "_")}`;

	const start = async () => {
		if (!map.data) return;
		const controller = new AbortController();
		abort.current = controller;
		setRunning(true);
		try {
			const file = await fetchConformFile(folderId, kind, format, controller.signal);
			const filename =
				format === "json"
					? file.filename.replace(/^conform\.json$/, `${folderName}_conform.json`)
					: file.filename;
			if (pickable) {
				const root = await pickDirectory();
				await writeTextFile(root, filename, file.text);
				await downloadProxies(root, map.data.data, setProgress, controller.signal);
			} else {
				saveText(filename, file.text);
				saveText(`${filename.replace(/\.[^.]+$/, "")}_proxies.sh`, proxyScript(map.data.data, folderName));
			}
			onClose();
		} catch (error) {
			/* Closing the folder picker, or Cancel, ends it quietly. */
			if (!(error instanceof DOMException && error.name === "AbortError")) {
				toastApiError("Couldn’t download the proxies", error);
			}
		} finally {
			setRunning(false);
			abort.current = null;
		}
	};

	const close = () => {
		abort.current?.abort();
		onClose();
	};

	return (
		<SheetDialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
			title="Download proxies + conform map"
			description="Small copies for offline editing, named like the originals, and a map that relinks the edit to them."
			confirmLabel={pickable ? "Choose folder and download" : "Download map and script"}
			confirmDisabled={!map.data || summary?.clips === 0 || running}
			pending={running}
			onConfirm={() => void start()}
			footerHint={
				pickable
					? undefined
					: "This browser can’t save into a folder, so you get the map and a script that downloads the proxies."
			}
		>
			<SheetDialogField label="Footage">
				<SegmentedControl<ConformKind>
					aria-label="Footage"
					value={kind}
					onValueChange={setKind}
					options={KIND_OPTIONS}
					stretch="full"
					disabled={running}
				/>
			</SheetDialogField>
			<SheetDialogField label="Conform map" hint={FORMAT_HINT[format]}>
				<SegmentedControl<ConformFormat>
					aria-label="Conform map"
					value={format}
					onValueChange={setFormat}
					options={FORMAT_OPTIONS}
					stretch="full"
					disabled={running}
				/>
			</SheetDialogField>

			{map.isPending ? (
				<div className="flex flex-col gap-1">
					<Skeleton className="h-8" />
					<Skeleton className="h-8" />
					<Skeleton className="h-8" />
				</div>
			) : map.error ? (
				<div className="flex items-center justify-between gap-3">
					<p className="text-small text-destructive-ink">Couldn’t read this folder’s clips.</p>
					<Button variant="secondary" size="xs" onClick={() => void map.refetch()}>
						Retry
					</Button>
				</div>
			) : summary && summary.clips === 0 ? (
				<p className="text-small text-muted-foreground">
					{kind === "cut" ? "No cuts in this folder." : "No raw clips in this folder or below it."}
				</p>
			) : summary ? (
				<PropertyList
					items={[
						{ label: "Clips", value: summary.clips.toLocaleString() },
						{
							label: "Proxies ready",
							value:
								ready.length > 0
									? `${ready.length.toLocaleString()} · ${formatBytes(summary.proxyBytes)}`
									: "None",
						},
						...(summary.proxiesPreparing > 0
							? [{ label: "Preparing", value: plural(summary.proxiesPreparing, "clip") }]
							: []),
						...(withoutProxy > 0
							? [
									{
										label: "Without a proxy",
										value: plural(withoutProxy, "clip"),
										action:
											canEdit && (summary.proxiesMissing ?? 0) > 0 ? (
												<Button
													variant="ghost"
													size="xs"
													disabled={prepare.isPending || running}
													aria-busy={prepare.isPending || undefined}
													onClick={() =>
														prepare.mutate(undefined, {
															onError: (error) => toastApiError("Couldn’t ask for proxies", error),
														})
													}
												>
													Make MP4 proxies
												</Button>
											) : undefined,
									},
								]
							: []),
					]}
				/>
			) : null}
			{(summary?.proxiesMissing ?? 0) > 0 && canEdit && !running ? (
				<p className="text-mini text-muted-foreground">
					MP4 proxies are cut from the review encode at 720p. Mux charges to make and keep them, and they
					start at timecode 00:00:00:00, so relink them by file name.
				</p>
			) : null}

			{progress ? (
				<div className="flex flex-col gap-2" aria-live="polite">
					<Progress
						value={progress.totalBytes > 0 ? progress.bytes : progress.done}
						max={progress.totalBytes > 0 ? progress.totalBytes : Math.max(1, progress.total)}
						aria-label="Download progress"
					/>
					<p className="text-small text-muted-foreground tabular-nums">
						{progress.done.toLocaleString()} of {plural(progress.total, "proxy", "proxies")} ·{" "}
						{formatBytes(progress.bytes)} of {formatBytes(progress.totalBytes)}
					</p>
				</div>
			) : null}

			<PropertyList
				items={[
					{
						label: "From a terminal",
						value: cliCommand,
						mono: true,
						action: (
							<CopyButton
								value={cliCommand}
								variant="ghost"
								size="xs"
								aria-label="Copy the CLI command"
								className="max-md:h-10"
							/>
						),
					},
				]}
			/>
		</SheetDialog>
	);
}
