import { useState } from "react";
import { FilterIcon, ListBulletsIcon } from "#/components/icons/icons.tsx";
import { CardList } from "#/components/kit/card-list.tsx";
import { LoadMoreSentinel } from "#/components/kit/load-more-sentinel.tsx";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { KitTag } from "#/components/kit/section-header.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { FilterBar, type FilterField } from "#/components/molecules/filter-bar.tsx";
import { PageToolbar } from "#/components/molecules/page-toolbar.tsx";
import { RowDetail, SettingsListRow } from "#/components/settings/settings-list-row.tsx";
import { AdminOnlyPanel, SettingsPage } from "#/components/settings/settings-page.tsx";
import { PageError } from "#/components/shell/route-states.tsx";
import { UserAvatar } from "#/components/shell/user-menu.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	CommandEmpty,
	CommandInput,
	CommandItem,
	CommandList,
	PickerCommand,
} from "#/components/ui/command.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Label } from "#/components/ui/label.tsx";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "#/components/ui/popover.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { Sheet, SheetContent, SheetHeader, useSheetDismissAbove } from "#/components/ui/sheet.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { type AuditFilters, useAuditLog } from "#/lib/queries/audit.ts";
import { useApiKeys } from "#/lib/queries/keys.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import type { AuditEntry } from "#shared/api.ts";
import type { User } from "#shared/contract.ts";
import { OPERATIONS } from "#shared/operations.ts";
import { fullDateTime, relativeTime } from "./format.ts";

/* Settings → Audit log (admins): every write, newest first: who made it
   (and through which key), the operation, its status and when. A row
   expands to the request, IP and user agent. The filters (key, person,
   operation, time, resource) sit in a toolbar under the header and live in
   the address, so a key's row links straight to its own history. On a
   phone they fold into one "Filters" key that opens a bottom sheet. */

const OPERATION_IDS = [...new Set(OPERATIONS.map((operation) => operation.id))].sort();

/* "Time": entries since this long ago (the address keeps the epoch). */
const PERIODS = [
	{ value: "1h", label: "Last hour", ms: 60 * 60_000 },
	{ value: "24h", label: "Last 24 hours", ms: 24 * 60 * 60_000 },
	{ value: "7d", label: "Last 7 days", ms: 7 * 24 * 60 * 60_000 },
	{ value: "30d", label: "Last 30 days", ms: 30 * 24 * 60 * 60_000 },
] as const;

type FieldId = "keyId" | "userId" | "operation" | "since" | "target";

const FIELDS: readonly (FilterField & { id: FieldId })[] = [
	{ id: "keyId", label: "Key" },
	{ id: "userId", label: "Person" },
	{ id: "operation", label: "Operation" },
	{ id: "since", label: "Time" },
	{ id: "target", label: "Resource" },
];

type Option = { value: string; label: string; mono?: boolean };

export function AuditPage({
	teamSlug,
	me,
	members,
	filters,
	onFiltersChange,
}: {
	teamSlug: string;
	me: User;
	members: User[];
	filters: AuditFilters;
	onFiltersChange: (filters: AuditFilters) => void;
}) {
	const isAdmin = me.role === "admin";
	const keys = useApiKeys({ enabled: isAdmin });
	const isPhone = useMobileViewport();
	/* The period last picked here; a `since` from a shared link shows as its date. */
	const [period, setPeriod] = useState<string | null>(null);
	/* A field just picked from Filter, waiting for its value. */
	const [pending, setPending] = useState<FieldId | null>(null);

	const options: Record<Exclude<FieldId, "target">, Option[]> = {
		keyId: [
			...(filters.keyId && !keys.data?.data.some((key) => key.id === filters.keyId)
				? [{ value: filters.keyId, label: filters.keyId, mono: true }]
				: []),
			...(keys.data?.data ?? []).map((key) => ({ value: key.id, label: key.name })),
		],
		userId: members.map((member) => ({ value: member.id, label: member.name || member.email })),
		operation: OPERATION_IDS.map((id) => ({ value: id, label: id, mono: true })),
		since: PERIODS.map((entry) => ({ value: entry.value, label: entry.label })),
	};

	const valueLabel = (field: FieldId): string | undefined => {
		if (field === "target") return filters.target;
		if (field === "since") {
			if (filters.since === undefined) return undefined;
			return PERIODS.find((entry) => entry.value === period)?.label ?? `Since ${fullDateTime(filters.since)}`;
		}
		const value = filters[field];
		if (value === undefined) return undefined;
		return options[field].find((option) => option.value === value)?.label ?? value;
	};

	const setField = (field: FieldId, value: string | undefined) => {
		setPending(null);
		if (field === "since") {
			const choice = PERIODS.find((entry) => entry.value === value);
			setPeriod(choice?.value ?? null);
			onFiltersChange({ ...filters, since: choice ? Date.now() - choice.ms : undefined, until: undefined });
			return;
		}
		onFiltersChange({ ...filters, [field]: value || undefined });
	};

	const applied = FIELDS.filter((field) => valueLabel(field.id) !== undefined);
	const clear = () => {
		setPeriod(null);
		setPending(null);
		onFiltersChange({});
	};

	const toolbar = !isAdmin ? undefined : isPhone ? (
		<PhoneFilters
			applied={applied.length}
			options={options}
			filters={filters}
			period={filters.since === undefined ? null : (period ?? "custom")}
			valueLabel={valueLabel}
			onChange={setField}
			onClear={clear}
		/>
	) : (
		<PageToolbar
			label="Filters"
			start={
				<FilterBar
					fields={FIELDS.filter((field) => valueLabel(field.id) === undefined && field.id !== pending)}
					onAddFilter={(id) => setPending(id as FieldId)}
				>
					{FIELDS.map((field) => {
						const label = valueLabel(field.id);
						if (label === undefined && field.id !== pending) return null;
						return (
							<FilterChip
								key={field.id}
								field={field}
								label={label}
								options={field.id === "target" ? null : options[field.id]}
								text={field.id === "target" ? (filters.target ?? "") : ""}
								onChange={(value) => setField(field.id, value)}
								onDismissEmpty={() => setPending(null)}
							/>
						);
					})}
				</FilterBar>
			}
			end={
				applied.length > 0 ? (
					<Button variant="ghost" size="xs" className="text-muted-foreground" onClick={clear}>
						Clear
					</Button>
				) : undefined
			}
		/>
	);

	return (
		<SettingsPage
			section="audit"
			teamSlug={teamSlug}
			toolbar={toolbar}
			description={
				isAdmin ? "Every change made in Kinema: by whom, through which key, and from where." : undefined
			}
		>
			{isAdmin ? (
				<AuditLog filters={filters} filtered={applied.length > 0} onClear={clear} />
			) : (
				<AdminOnlyPanel what="who changed what" />
			)}
		</SettingsPage>
	);
}

/* An applied filter: "Key: Render farm" opens its value picker, × removes
   it. A field just added opens its picker at once, and goes away if the
   picker closes without a value. */
function FilterChip({
	field,
	label,
	options,
	text,
	onChange,
	onDismissEmpty,
}: {
	field: FilterField;
	label: string | undefined;
	/* null: a free-text field (Resource). */
	options: readonly Option[] | null;
	text: string;
	onChange: (value: string | undefined) => void;
	onDismissEmpty: () => void;
}) {
	const [open, setOpen] = useState(label === undefined);
	const [draft, setDraft] = useState(text);
	return (
		<RemovableChip
			removeLabel={`Remove the ${field.label.toLowerCase()} filter`}
			onRemove={() => onChange(undefined)}
		>
			<Popover
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					if (!next && label === undefined) onDismissEmpty();
				}}
			>
				<PopoverTrigger render={<Button variant="text" size="inline" className="max-w-56 font-normal" />}>
					<span className="text-muted-foreground">{field.label}:</span>
					<span className="min-w-0 truncate">{label ?? "…"}</span>
				</PopoverTrigger>
				<PopoverContent align="start" motion="menu" className="w-64 p-0">
					{options ? (
						<PickerCommand>
							<CommandInput placeholder={`${field.label}…`} />
							<CommandList>
								<CommandEmpty>Nothing matches</CommandEmpty>
								{options.map((option) => (
									<CommandItem
										key={option.value}
										value={option.label}
										onSelect={() => {
											setOpen(false);
											onChange(option.value);
										}}
									>
										<span className={option.mono ? "truncate font-mono text-mini" : "truncate"}>
											{option.label}
										</span>
									</CommandItem>
								))}
							</CommandList>
						</PickerCommand>
					) : (
						<form
							className="flex flex-col gap-2 p-2"
							onSubmit={(event) => {
								event.preventDefault();
								setOpen(false);
								const value = draft.trim();
								if (value) onChange(value);
								else if (label === undefined) onDismissEmpty();
								else onChange(undefined);
							}}
						>
							<Input
								autoFocus
								visualSize="sm"
								aria-label="Resource id"
								placeholder="Resource id"
								value={draft}
								onChange={(event) => setDraft(event.target.value)}
								className="font-mono"
							/>
							<span className="px-1 text-mini text-muted-foreground">
								An id from a request’s path. Enter applies it.
							</span>
						</form>
					)}
				</PopoverContent>
			</Popover>
		</RemovableChip>
	);
}

/* Phones: one key under the header, "Filters (2)", opening a bottom sheet
   with a control per field. */
function PhoneFilters({
	applied,
	options,
	filters,
	period,
	valueLabel,
	onChange,
	onClear,
}: {
	applied: number;
	options: Record<Exclude<FieldId, "target">, Option[]>;
	filters: AuditFilters;
	period: string | null;
	valueLabel: (field: FieldId) => string | undefined;
	onChange: (field: FieldId, value: string | undefined) => void;
	onClear: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [target, setTarget] = useState(filters.target ?? "");
	useSheetDismissAbove("(min-width: 768px)", open, setOpen);
	const values: Record<Exclude<FieldId, "target">, string | null> = {
		keyId: filters.keyId ?? null,
		userId: filters.userId ?? null,
		operation: filters.operation ?? null,
		since: period,
	};
	return (
		<>
			<PageToolbar
				label="Filters"
				start={
					<Button variant="ghost" size="sm" className="-ml-2 h-10" onClick={() => setOpen(true)}>
						<FilterIcon />
						{applied > 0 ? `Filters (${applied})` : "Filters"}
					</Button>
				}
				end={
					applied > 0 ? (
						<Button variant="ghost" size="sm" className="h-10 text-muted-foreground" onClick={onClear}>
							Clear
						</Button>
					) : undefined
				}
			/>
			<Sheet open={open} onOpenChange={setOpen}>
				<SheetContent side="bottom">
					<SheetHeader title="Filters" onClose={() => setOpen(false)} />
					<div className="flex flex-col gap-4 overflow-y-auto overscroll-contain px-4 pt-2 pb-[max(env(safe-area-inset-bottom),20px)]">
						{FIELDS.filter((field) => field.id !== "target").map((field) => {
							const id = field.id as Exclude<FieldId, "target">;
							return (
								<div key={id} className="flex flex-col gap-2">
									<Label>{field.label}</Label>
									<Select<string | null>
										value={values[id]}
										onValueChange={(value) => onChange(id, value ?? undefined)}
									>
										<SelectTrigger aria-label={field.label} className="h-12 w-full">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value={null}>
												{id === "since" ? "Any time" : `Any ${field.label.toLowerCase()}`}
											</SelectItem>
											{id === "since" && period === "custom" ? (
												<SelectItem value="custom">{valueLabel("since")}</SelectItem>
											) : null}
											{options[id].map((option) => (
												<SelectItem key={option.value} value={option.value}>
													<span className={option.mono ? "font-mono text-mini" : undefined}>
														{option.label}
													</span>
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
							);
						})}
						<form
							className="flex flex-col gap-2"
							onSubmit={(event) => {
								event.preventDefault();
								onChange("target", target.trim() || undefined);
							}}
						>
							<Label htmlFor="audit-target">Resource</Label>
							<Input
								id="audit-target"
								placeholder="Resource id"
								value={target}
								onChange={(event) => setTarget(event.target.value)}
								onBlur={() => onChange("target", target.trim() || undefined)}
								className="h-12 font-mono"
							/>
						</form>
						<Button variant="secondary" className="h-12" onClick={() => setOpen(false)}>
							Show results
						</Button>
					</div>
				</SheetContent>
			</Sheet>
		</>
	);
}

function AuditLog({
	filters,
	filtered,
	onClear,
}: {
	filters: AuditFilters;
	filtered: boolean;
	onClear: () => void;
}) {
	const log = useAuditLog(filters);
	const [open, setOpen] = useState<number | null>(null);
	if (log.isPending) {
		return (
			<CardList aria-busy="true" aria-label="Loading the audit log">
				{[0, 1, 2, 3, 4].map((row) => (
					<div key={row} className="flex h-13 items-center gap-3 px-4 max-md:px-3.5">
						<Skeleton className="size-6 rounded-full" />
						<div className="flex min-w-0 flex-1 flex-col gap-2">
							<Skeleton className="h-3.5 w-32" />
							<Skeleton className="h-3 w-48 max-w-full" />
						</div>
						<Skeleton className="h-3 w-20" />
					</div>
				))}
			</CardList>
		);
	}
	if (log.isError)
		return <PageError error={log.error} retrying={log.isFetching} onRetry={() => void log.refetch()} />;
	const entries = log.data.pages.flatMap((page) => page.data);
	const now = log.dataUpdatedAt;
	if (entries.length === 0) {
		return filtered ? (
			<EmptyPanel
				icon={<ListBulletsIcon />}
				title="Nothing matches these filters"
				description="Try another key, person, operation, time or resource."
				action={
					<Button variant="secondary" size="sm" onClick={onClear}>
						Clear filters
					</Button>
				}
			/>
		) : (
			<EmptyPanel
				icon={<ListBulletsIcon />}
				title="Nothing logged yet"
				description="Changes show up here as soon as they’re made."
			/>
		);
	}
	return (
		<CardList aria-label="Audit log">
			{entries.map((entry) => (
				<AuditRow
					key={entry.id}
					entry={entry}
					now={now}
					expanded={open === entry.id}
					onExpandedChange={(next) => setOpen(next ? entry.id : null)}
				/>
			))}
			{log.hasNextPage && !log.isFetchingNextPage ? (
				<LoadMoreSentinel onReach={() => void log.fetchNextPage()} />
			) : null}
		</CardList>
	);
}

function AuditRow({
	entry,
	now,
	expanded,
	onExpandedChange,
}: {
	entry: AuditEntry;
	now: number;
	expanded: boolean;
	onExpandedChange: (expanded: boolean) => void;
}) {
	const who = entry.actor.user.name || entry.actor.user.email;
	const key = entry.actor.keyName ?? entry.actor.keyId;
	const glyph = entry.status >= 500 ? "failed" : entry.status >= 400 ? "attention" : "done";
	return (
		<SettingsListRow
			leading={<UserAvatar user={entry.actor.user} size={24} />}
			title={who}
			titleAccessory={key ? <KitTag className="normal-case first-letter:normal-case">{key}</KitTag> : null}
			meta={<span className="font-mono">{entry.operation}</span>}
			aside={
				<>
					<PixelStatusGlyph
						status={glyph}
						className={
							glyph === "done"
								? "text-status-ready-ink"
								: glyph === "failed"
									? "text-status-failed-ink"
									: "text-status-waiting-ink"
						}
					/>
					<span className="font-mono">{entry.status}</span>
					<span title={fullDateTime(entry.createdAt)}>· {relativeTime(entry.createdAt, now)}</span>
				</>
			}
			expanded={expanded}
			onExpandedChange={onExpandedChange}
			detail={
				<RowDetail
					items={[
						{ label: "Request", value: `${entry.method} ${entry.path}` },
						{ label: "When", value: fullDateTime(entry.createdAt) },
						{ label: "IP", value: entry.ip ?? "—" },
						...(entry.userAgent ? [{ label: "Agent", value: entry.userAgent }] : []),
						...(entry.actor.keyId ? [{ label: "Key", value: entry.actor.keyId }] : []),
						...(entry.targetIds.length > 0
							? [{ label: "Resources", value: entry.targetIds.join(", ") }]
							: []),
						...(entry.requestId ? [{ label: "Request id", value: entry.requestId }] : []),
					]}
				/>
			}
		/>
	);
}
