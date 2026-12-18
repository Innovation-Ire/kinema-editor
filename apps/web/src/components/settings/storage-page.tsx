import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { fullDateTime } from "#/components/developer/format.ts";
import { CodeBlock } from "#/components/developer/secret-reveal.tsx";
import { InfoIcon } from "#/components/icons/icons.tsx";
import { CardBanner, CardList, CardListFooter, CardRow } from "#/components/kit/card-list.tsx";
import { KitTag } from "#/components/kit/section-header.tsx";
import { PageError } from "#/components/shell/route-states.tsx";
import { StorageBreakdown, StorageOverview } from "#/components/storage/storage-dashboard.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { editorApi } from "#/lib/queries/editor.ts";
import {
	type StoragePolicyResult,
	useSaveStoragePolicy,
	useStoragePolicy,
	useStoragePolicyDryRun,
} from "#/lib/queries/storage-policy.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { formatBytes } from "#/lib/upload/format.ts";
import type { VideoKind } from "#shared/contract.ts";
import type { LifecycleRule, StoragePolicy } from "#shared/schemas/storage.ts";
import { AdminOnlyPanel, SettingsPage } from "./settings-page.tsx";
import { Section } from "./settings-section.tsx";

/* Settings → Storage (admins): the lifecycle policy that moves older
   footage to Infrequent Access, and the bucket rules it writes. Changing a
   period is a draft: the rules section previews what saving would write
   (a dry run that saves nothing) until Save. */

type Draft = Record<VideoKind, number | null>;

const KINDS: { kind: VideoKind; label: string; id: string }[] = [
	{ kind: "raw", label: "Raw clips", id: "raw-to-ia" },
	{ kind: "cut", label: "Cuts", id: "cuts-to-ia" },
];

const PERIODS = [7, 14, 30, 60, 90, 180, 365];
const NEVER = "never";

function draftOf(policy: StoragePolicy): Draft {
	const days = (kind: VideoKind) => {
		const rule = policy.rules.find((entry) => entry.kind === kind);
		return rule?.enabled ? rule.infrequentAccessAfterDays : null;
	};
	return { raw: days("raw"), cut: days("cut") };
}

function policyOf(draft: Draft, base: StoragePolicy): StoragePolicy {
	return {
		rules: KINDS.flatMap(({ kind, id }) => {
			const days = draft[kind];
			if (days === null) return [];
			const existing = base.rules.find((rule) => rule.kind === kind);
			return [{ id: existing?.id ?? id, kind, infrequentAccessAfterDays: days, enabled: true }];
		}),
	};
}

const sameDraft = (a: Draft, b: Draft) => a.raw === b.raw && a.cut === b.cut;
const dayLabel = (days: number) => (days === 365 ? "1 year" : days === 1 ? "1 day" : `${days} days`);

const categories = { media: "Media", renders: "Renders and exports", attachments: "Attachments" };
type Usage = { kind: keyof typeof categories; files: number; bytes: number };

function LocalStorageUsage() {
	const report = useQuery({
		queryKey: ["editor", "storage"],
		queryFn: ({ signal }) => editorApi<{ usage: Usage[] }>("/storage", { signal }),
	});
	if (report.isPending) return <Skeleton className="h-32 w-full" />;
	if (report.isError)
		return (
			<PageError error={report.error} retrying={report.isFetching} onRetry={() => void report.refetch()} />
		);
	const { usage } = report.data;
	return (
		<Section title="Local files" action={formatBytes(usage.reduce((total, row) => total + row.bytes, 0))}>
			<CardList>
				{Object.entries(categories).map(([kind, label]) => {
					const row = usage.find((item) => item.kind === kind);
					const count = row?.files ?? 0;
					return (
						<CardRow
							key={kind}
							label={label}
							hint={count === 1 ? "1 file" : `${count.toLocaleString()} files`}
						>
							{formatBytes(row?.bytes ?? 0)}
						</CardRow>
					);
				})}
			</CardList>
		</Section>
	);
}

export function StoragePage({ teamSlug }: { teamSlug: string }) {
	const isAdmin = useWhoAmI().data?.user.role === "admin";
	const local = isStandalone();
	const policy = useStoragePolicy({ enabled: isAdmin && !local });
	return (
		<SettingsPage
			section="storage"
			teamSlug={teamSlug}
			description={
				local
					? undefined
					: "Infrequent Access costs less to store, charges for reads and has a 30-day minimum."
			}
		>
			{!isAdmin ? (
				<AdminOnlyPanel what="where the team’s footage is stored" />
			) : local ? (
				<LocalStorageUsage />
			) : (
				<>
					{/* Usage above the policy, where the bytes are below it
					    (components/storage/storage-dashboard.tsx). */}
					<StorageOverview />
					{policy.isPending ? (
						<PolicySkeleton />
					) : policy.isError ? (
						<PageError
							error={policy.error}
							retrying={policy.isFetching}
							onRetry={() => void policy.refetch()}
						/>
					) : (
						<PolicyEditor key={policy.data.updatedAt ?? "unsaved"} result={policy.data} />
					)}
					<StorageBreakdown teamSlug={teamSlug} />
				</>
			)}
		</SettingsPage>
	);
}

function PolicyEditor({ result }: { result: StoragePolicyResult }) {
	const saved = draftOf(result.policy);
	const [draft, setDraft] = useState<Draft>(saved);
	const save = useSaveStoragePolicy();
	const dirty = !sameDraft(draft, saved);
	const preview = useStoragePolicyDryRun(dirty ? policyOf(draft, result.policy) : null);
	const suggested = draftOf(result.suggested);
	const unset = result.updatedAt === null && !dirty;

	const commit = () =>
		save.mutate(policyOf(draft, result.policy), {
			onSuccess: (next) =>
				toast.success("Storage policy saved", {
					description: next.lifecycle.applied
						? "The bucket has the new rules."
						: "Apply the rules below by hand.",
				}),
			onError: (error) => toastApiError("Couldn’t save the policy", error),
		});

	return (
		<>
			<Section
				title="Policy"
				description="Age counts from upload. Objects move one way: back to Standard is per file."
			>
				<CardList>
					{unset ? (
						<CardBanner tone="info" icon={<InfoIcon />}>
							No policy yet, so everything stays in Standard. Suggested: raw clips after{" "}
							{dayLabel(suggested.raw ?? 30)}, cuts after {dayLabel(suggested.cut ?? 90)}.{" "}
							<Button
								variant="link"
								size="inline"
								className="font-medium text-foreground"
								onClick={() => setDraft(suggested)}
							>
								Use suggested
							</Button>
						</CardBanner>
					) : null}
					{KINDS.map(({ kind, label }) => (
						<CardRow key={kind} label={label} hint="Move to Infrequent Access after">
							<PeriodSelect
								label={`${label}: move to Infrequent Access after`}
								value={draft[kind]}
								onChange={(days) => setDraft((current) => ({ ...current, [kind]: days }))}
							/>
						</CardRow>
					))}
					{dirty ? (
						<CardListFooter
							className="max-md:px-3.5"
							action={<span className="font-normal text-muted-foreground">Unsaved changes</span>}
							meta={
								<span className="flex items-center gap-toolbar">
									<Button variant="ghost" size="sm" disabled={save.isPending} onClick={() => setDraft(saved)}>
										Discard
									</Button>
									<Button
										variant="primary"
										size="sm"
										disabled={save.isPending}
										aria-busy={save.isPending || undefined}
										onClick={commit}
									>
										Save policy
									</Button>
								</span>
							}
						/>
					) : null}
				</CardList>
			</Section>
			<BucketRules
				result={dirty ? (preview.data ?? null) : result}
				preview={dirty}
				loading={dirty && preview.isPending}
			/>
		</>
	);
}

function PeriodSelect({
	label,
	value,
	onChange,
}: {
	label: string;
	value: number | null;
	onChange: (days: number | null) => void;
}) {
	const options =
		value === null || PERIODS.includes(value) ? PERIODS : [...PERIODS, value].sort((a, b) => a - b);
	return (
		<Select<string>
			value={value === null ? NEVER : String(value)}
			onValueChange={(next) => {
				if (next) onChange(next === NEVER ? null : Number(next));
			}}
		>
			<SelectTrigger size="sm" aria-label={label} className="w-32 max-md:h-10">
				<SelectValue />
			</SelectTrigger>
			<SelectContent align="end">
				{options.map((days) => (
					<SelectItem key={days} value={String(days)}>
						{dayLabel(days)}
					</SelectItem>
				))}
				<SelectItem value={NEVER}>Never</SelectItem>
			</SelectContent>
		</Select>
	);
}

/* The bucket's whole rule set: as saved, or (previewing a draft) what
   saving would write. */
function BucketRules({
	result,
	preview,
	loading,
}: {
	result: StoragePolicyResult | null;
	preview: boolean;
	loading: boolean;
}) {
	const lifecycle = result?.lifecycle;
	const description = preview
		? "What saving would write. Nothing is saved yet."
		: result?.appliedAt
			? `Written to the bucket ${fullDateTime(result.appliedAt)}.`
			: "Not written to the bucket yet.";
	return (
		<Section
			title={
				<span className="inline-flex items-center gap-2">
					Bucket rules
					{preview ? <KitTag>Preview</KitTag> : null}
				</span>
			}
			description={description}
		>
			<CardList aria-busy={loading || undefined} empty="No lifecycle rules">
				{loading || !lifecycle
					? [0, 1].map((row) => (
							<div key={row} className="flex h-15 flex-col justify-center gap-2 px-5 max-md:px-3.5">
								<Skeleton className="h-3.5 w-40" />
								<Skeleton className="h-3 w-64 max-w-full" />
							</div>
						))
					: lifecycle.rules.map((rule) => (
							<CardRow
								key={rule.id}
								label={<span className="font-mono text-small">{rule.id}</span>}
								hint={ruleSummary(rule)}
								muted={!rule.enabled}
							/>
						))}
			</CardList>
			{lifecycle && !loading ? (
				<>
					<p className="text-small text-pretty text-muted-foreground">{lifecycle.note}</p>
					{lifecycle.commands.length > 0 ? (
						<CodeBlock label="Apply by hand" code={lifecycle.commands.join("\n")} />
					) : null}
				</>
			) : null}
		</Section>
	);
}

function ruleSummary(rule: LifecycleRule) {
	const days = (seconds: number) => dayLabel(Math.round(seconds / 86_400));
	const scope = rule.conditions.prefix ? `${rule.conditions.prefix}…` : "Every object";
	const parts: string[] = [];
	for (const transition of rule.storageClassTransitions ?? [])
		parts.push(`to Infrequent Access after ${days(transition.condition.maxAge)}`);
	if (rule.abortMultipartUploadsTransition)
		parts.push(
			`unfinished uploads abort after ${days(rule.abortMultipartUploadsTransition.condition.maxAge)}`,
		);
	if (rule.deleteObjectsTransition) parts.push("deletes objects");
	return `${scope}: ${parts.join(", ") || "no actions"}${rule.enabled ? "" : " (off)"}`;
}

function PolicySkeleton() {
	return (
		<CardList aria-busy="true" aria-label="Loading the storage policy">
			{[0, 1].map((row) => (
				<div key={row} className="flex h-15 items-center justify-between gap-4 px-5 max-md:px-3.5">
					<div className="flex flex-col gap-2">
						<Skeleton className="h-3.5 w-28" />
						<Skeleton className="h-3 w-48" />
					</div>
					<Skeleton className="h-8 w-32 rounded-control-sm" />
				</div>
			))}
		</CardList>
	);
}
