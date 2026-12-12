import { useState } from "react";
import { toast } from "sonner";
import { ArrowCounterClockwiseIcon } from "#/components/icons/icons.tsx";
import { CardList, CardRow } from "#/components/kit/card-list.tsx";
import { ConfirmDialog } from "#/components/kit/confirm-dialog.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { PageError } from "#/components/shell/route-states.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "#/components/ui/input-group.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { isStaleWrite } from "#/lib/api.ts";
import { toastApiError } from "#/lib/api-errors.ts";
import { type QcProfileResponse, useQcProfile, useUpdateQcProfile } from "#/lib/queries/qc-profile.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import type { UpdateQcProfileBody } from "#shared/operations/qc.ts";
import {
	QC_LOUDNESS_PRESETS,
	type QcCheckId,
	type QcLoudnessProfile,
	type QcRawMode,
	type QcVerdict,
} from "#shared/qc.ts";
import { AdminOnlyPanel, SettingsPage } from "./settings-page.tsx";
import { Section } from "./settings-section.tsx";

/* Settings → Quality checks (admins): the thresholds every QC run is
   judged against. Each change saves at once, guarded by the profile's
   etag, so a change made meanwhile by another admin is never overwritten:
   the page reloads it and says so. */

type Preset = QcLoudnessProfile["preset"];

const PRESET_OPTIONS: { value: Preset; label: string }[] = [
	{ value: "web", label: "Web" },
	{ value: "broadcast", label: "Broadcast" },
	{ value: "custom", label: "Custom" },
];

const PRESET_HINT: Record<Preset, string> = {
	web: `Streaming and social: ${QC_LOUDNESS_PRESETS.web.integratedLufs} LUFS, true peak at most ${QC_LOUDNESS_PRESETS.web.truePeakMaxDbtp} dBTP.`,
	broadcast: `EBU R128: ${QC_LOUDNESS_PRESETS.broadcast.integratedLufs} LUFS ±${QC_LOUDNESS_PRESETS.broadcast.toleranceLu} LU, true peak a hard ${QC_LOUDNESS_PRESETS.broadcast.truePeakMaxDbtp} dBTP.`,
	custom: "Your own numbers, below.",
};

const VERDICT_OPTIONS: { value: QcVerdict; label: string }[] = [
	{ value: "warn", label: "Warn" },
	{ value: "fail", label: "Fail" },
];

const RAW_MODE_LABEL: Record<QcRawMode, string> = {
	judge: "Judge like cuts",
	warn_only: "Never fail",
	report: "Report only",
};

const CHECK_LABEL: Record<QcCheckId, string> = {
	loudness: "Loudness",
	colour: "Colour tags",
	black: "Black frames",
	freeze: "Frozen frames",
	flash: "Flash frames",
	format: "Format",
	duration: "Duration",
};

export function QcPage({ teamSlug }: { teamSlug: string }) {
	const isAdmin = useWhoAmI().data?.user.role === "admin";
	const profile = useQcProfile({ enabled: isAdmin });
	const update = useUpdateQcProfile();
	const [confirmReset, setConfirmReset] = useState(false);
	const data = profile.data;

	const patch = (body: UpdateQcProfileBody, done?: string) => {
		if (!data) return;
		update.mutate(
			{ body, etag: data.etag },
			{
				onSuccess: () => {
					if (done) toast.success(done);
				},
				onError: (error) =>
					isStaleWrite(error)
						? toast.error("Someone else changed the profile", {
								description: "It’s reloaded with their change. Make yours again.",
							})
						: toastApiError("Couldn’t save the threshold", error),
			},
		);
	};

	return (
		<SettingsPage
			section="qc"
			teamSlug={teamSlug}
			menu={
				isAdmin && data && !data.isDefault
					? [
							{
								label: "Reset to defaults",
								icon: <ArrowCounterClockwiseIcon />,
								onSelect: () => setConfirmReset(true),
							},
						]
					: undefined
			}
			description="The thresholds every quality check is judged against. Changes apply to checks that finish from now on; re-run a video’s checks to judge it again."
		>
			{!isAdmin ? (
				<AdminOnlyPanel what="the quality-check thresholds" />
			) : profile.isPending ? (
				<ProfileSkeleton />
			) : profile.isError ? (
				<PageError
					error={profile.error}
					retrying={profile.isFetching}
					onRetry={() => void profile.refetch()}
				/>
			) : (
				<ProfileForm data={profile.data} patch={patch} />
			)}
			<ConfirmDialog
				open={confirmReset}
				onOpenChange={setConfirmReset}
				tone="neutral"
				title="Reset every threshold?"
				description="The profile goes back to Kinema’s defaults: web loudness, Rec.709 colour and the standard picture limits."
				confirmLabel="Reset thresholds"
				onConfirm={() => {
					setConfirmReset(false);
					patch({ reset: true }, "Thresholds reset to the defaults");
				}}
			/>
		</SettingsPage>
	);
}

function ProfileForm({
	data,
	patch,
}: {
	data: QcProfileResponse;
	patch: (body: UpdateQcProfileBody) => void;
}) {
	const { loudness, colour, black, freeze, flash, format, raw } = data.profile;
	return (
		<>
			<Section
				title="Loudness"
				description="Measured as integrated loudness and true peak over the whole programme."
			>
				<CardList>
					<CardRow label="Target" hint={PRESET_HINT[loudness.preset]}>
						<SegmentedControl<Preset>
							aria-label="Loudness target"
							stretch="mobile"
							value={loudness.preset}
							onValueChange={(preset) => patch({ loudness: { preset } })}
							options={PRESET_OPTIONS}
						/>
					</CardRow>
					<CardRow label="Integrated loudness" hint="The level a programme should average.">
						<NumberField
							label="Integrated loudness"
							unit="LUFS"
							value={loudness.integratedLufs}
							min={-70}
							max={0}
							step={0.5}
							onCommit={(integratedLufs) => patch({ loudness: { integratedLufs } })}
						/>
					</CardRow>
					<CardRow label="Pass within" hint="Closer to the target than this passes.">
						<NumberField
							label="Pass within"
							unit="LU"
							value={loudness.toleranceLu}
							min={0}
							max={20}
							step={0.5}
							onCommit={(toleranceLu) => patch({ loudness: { toleranceLu } })}
						/>
					</CardRow>
					<CardRow label="Warn within" hint="Further off than this fails.">
						<NumberField
							label="Warn within"
							unit="LU"
							value={loudness.failToleranceLu}
							min={0}
							max={20}
							step={0.5}
							onCommit={(failToleranceLu) => patch({ loudness: { failToleranceLu } })}
						/>
					</CardRow>
					<CardRow label="True peak" hint="The highest allowed peak.">
						<NumberField
							label="True peak maximum"
							unit="dBTP"
							value={loudness.truePeakMaxDbtp}
							min={-20}
							max={3}
							step={0.5}
							onCommit={(truePeakMaxDbtp) => patch({ loudness: { truePeakMaxDbtp } })}
						/>
					</CardRow>
					<CardRow label="A peak over the maximum">
						<VerdictControl
							label="A true peak over the maximum"
							value={loudness.truePeakOver}
							onChange={(truePeakOver) => patch({ loudness: { truePeakOver } })}
						/>
					</CardRow>
				</CardList>
			</Section>

			<Section
				title="Picture"
				description={`Colour is expected tagged ${colour.primaries} / ${colour.transfer} / ${colour.matrix}, ${colour.range === "tv" ? "limited" : "full"} range.`}
			>
				<CardList>
					<CardRow label="Untagged colour" hint="A file with no colour tags.">
						<VerdictControl
							label="Untagged colour"
							value={colour.untagged}
							onChange={(untagged) => patch({ colour: { untagged } })}
						/>
					</CardRow>
					<CardRow label="Other colour tags" hint="Tagged as something else, like BT.2020 or PQ.">
						<VerdictControl
							label="Other colour tags"
							value={colour.mismatch}
							onChange={(mismatch) => patch({ colour: { mismatch } })}
						/>
					</CardRow>
					<CardRow label="Black frames" hint="Any black in the programme warns; a run this long fails.">
						<NumberField
							label="Black frames fail after"
							unit="s"
							value={black.failSeconds}
							min={0}
							max={3600}
							step={0.5}
							onCommit={(failSeconds) => patch({ black: { failSeconds } })}
						/>
					</CardRow>
					<CardRow label="Frozen frames" hint="Shorter holds warn; a hold this long fails.">
						<NumberField
							label="Frozen frames fail after"
							unit="s"
							value={freeze.failSeconds}
							min={0}
							max={3600}
							step={0.5}
							onCommit={(failSeconds) => patch({ freeze: { failSeconds } })}
						/>
					</CardRow>
					<CardRow
						label="Flash frames"
						hint="Single stray frames. A heuristic, not a photosensitivity test."
						className="max-md:flex-row max-md:flex-nowrap"
					>
						<Switch
							checked={flash.enabled}
							aria-label="Check for flash frames"
							onCheckedChange={(enabled) => patch({ flash: { enabled } })}
						/>
					</CardRow>
				</CardList>
			</Section>

			<Section title="Format">
				<CardList>
					<CardRow
						label="Require audio"
						hint="A cut without an audio track warns."
						className="max-md:flex-row max-md:flex-nowrap"
					>
						<Switch
							checked={format.requireAudio}
							aria-label="Require audio"
							onCheckedChange={(requireAudio) => patch({ format: { requireAudio } })}
						/>
					</CardRow>
					<CardRow
						label="Interlaced video"
						hint="Interlaced video warns."
						className="max-md:flex-row max-md:flex-nowrap"
					>
						<Switch
							checked={format.warnInterlaced}
							aria-label="Warn on interlaced video"
							onCheckedChange={(warnInterlaced) => patch({ format: { warnInterlaced } })}
						/>
					</CardRow>
				</CardList>
			</Section>

			<Section
				title="Raw clips"
				description="Camera originals get a lighter touch: each check judges, never fails, or only reports."
			>
				<CardList>
					{(Object.keys(CHECK_LABEL) as QcCheckId[]).map((check) => (
						<CardRow key={check} label={CHECK_LABEL[check]} className="max-md:flex-row max-md:flex-nowrap">
							<Select<QcRawMode>
								value={raw[check]}
								onValueChange={(mode) => {
									if (mode) patch({ raw: { [check]: mode } });
								}}
							>
								<SelectTrigger
									size="sm"
									aria-label={`Raw clips: ${CHECK_LABEL[check]}`}
									className="w-40 max-md:h-10"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent align="end">
									{(Object.keys(RAW_MODE_LABEL) as QcRawMode[]).map((mode) => (
										<SelectItem key={mode} value={mode}>
											{RAW_MODE_LABEL[mode]}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</CardRow>
					))}
				</CardList>
			</Section>
		</>
	);
}

function VerdictControl({
	label,
	value,
	onChange,
}: {
	label: string;
	value: QcVerdict;
	onChange: (value: QcVerdict) => void;
}) {
	return (
		<SegmentedControl<QcVerdict>
			aria-label={label}
			stretch="mobile"
			segmentWidth={60}
			/* Phones release the fixed width; keep each segment a 48px target. */
			className="max-md:*:data-[slot=segmented-control-item]:min-w-12"
			value={value}
			onValueChange={onChange}
			options={VERDICT_OPTIONS}
		/>
	);
}

/* A number that saves when you leave the field or press Enter; Esc puts
   the saved value back. Out-of-range or empty input reverts. */
function NumberField({
	label,
	unit,
	value,
	min,
	max,
	step,
	onCommit,
}: {
	label: string;
	unit: string;
	value: number;
	min: number;
	max: number;
	step: number;
	onCommit: (value: number) => void;
}) {
	const [draft, setDraft] = useState<string | null>(null);
	const commit = () => {
		if (draft === null) return;
		const next = Number(draft.replace("−", "-"));
		setDraft(null);
		if (draft.trim() === "" || !Number.isFinite(next) || next < min || next > max || next === value) return;
		onCommit(next);
	};
	return (
		<InputGroup size="sm" className="w-32 max-md:h-10 max-md:w-full">
			<InputGroupInput
				type="number"
				inputMode="decimal"
				aria-label={label}
				min={min}
				max={max}
				step={step}
				value={draft ?? String(value)}
				onChange={(event) => setDraft(event.target.value)}
				onBlur={commit}
				onKeyDown={(event) => {
					if (event.key === "Enter") commit();
					if (event.key === "Escape") setDraft(null);
				}}
				className="font-mono tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
			/>
			<InputGroupAddon>{unit}</InputGroupAddon>
		</InputGroup>
	);
}

function ProfileSkeleton() {
	return (
		<CardList aria-busy="true" aria-label="Loading the thresholds">
			{[0, 1, 2, 3].map((row) => (
				<div key={row} className="flex h-15 items-center justify-between gap-4 px-5 max-md:px-3.5">
					<div className="flex flex-col gap-2">
						<Skeleton className="h-3.5 w-32" />
						<Skeleton className="h-3 w-56 max-w-full" />
					</div>
					<Skeleton className="h-8 w-32 rounded-control-sm" />
				</div>
			))}
		</CardList>
	);
}
