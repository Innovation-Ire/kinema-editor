import { type FormEvent, type KeyboardEvent, type ReactNode, useState } from "react";
import { RemovableChip } from "#/components/kit/removable-chip.tsx";
import { SegmentedControl } from "#/components/kit/segmented-control.tsx";
import { SettingStatus } from "#/components/kit/setting-status.tsx";
import {
	SHEET_DIALOG_INPUT_CLASS,
	SheetDialogBody,
	SheetDialogContent,
	SheetDialogField,
	SheetDialogFooter,
	SheetDialogHeader,
} from "#/components/kit/sheet-dialog.tsx";
import {
	DIALOG_CANCEL_BUTTON_CLASS,
	DIALOG_PRIMARY_BUTTON_CLASS,
} from "#/components/kit/sheet-dialog-classes.ts";
import { Button } from "#/components/ui/button.tsx";
import { Checkbox } from "#/components/ui/checkbox.tsx";
import { Dialog } from "#/components/ui/dialog.tsx";
import { Input } from "#/components/ui/input.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "#/components/ui/input-group.tsx";
import { Label } from "#/components/ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "#/components/ui/select.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	type CreateApiKeyInput,
	type UpdateApiKeyInput,
	useCreateApiKey,
	useUpdateApiKey,
} from "#/lib/queries/keys.ts";
import { useWhoAmI } from "#/lib/queries/whoami.ts";
import { useMobileViewport } from "#/lib/use-mobile-viewport.ts";
import type { ApiKey, ApiKeyConstraints, ApiKeySecretResponse, Scope, ScopePreset } from "#shared/api.ts";
import { SCOPES } from "#shared/api.ts";
import type { User, VideoKind } from "#shared/contract.ts";
import { Disclosure } from "./disclosure.tsx";
import { FolderPicker } from "./folder-picker.tsx";
import {
	constraintParts,
	constraintsSummary,
	DEFAULT_RATE_LIMIT,
	isValidCidr,
	MAX_RATE_LIMIT,
} from "./format.ts";
import { ScopeChecklist } from "./scope-checklist.tsx";
import {
	matchingPreset,
	PRESET_HINT,
	PRESET_LABEL,
	PRESETS,
	presetScopes,
	ROLE_LABEL,
	roleAllows,
	scopeMinRole,
	scopesSummary,
	sortScopes,
} from "./scopes.ts";
import { SecretReveal } from "./secret-reveal.tsx";
import { keySnippets } from "./snippets.ts";

/* Create a key, or edit one. Creating is two steps in one dialog: the form (name,
   a preset, its lifetime; the scope checklist and the folder and IP limits
   folded away), then the one-time secret in place of the form, with Done
   as the only way out. Editing renames the key and may only narrow it:
   every control that would widen it is disabled and says why. The commit
   key is always in view: the body scrolls between a fixed header and
   footer, and ⌘↵ commits from anywhere in it. */

type Kinds = "both" | VideoKind;
type Expiry = "30" | "90" | "365" | "never";

type FormState = {
	name: string;
	scopes: Scope[];
	folderMode: "all" | "some";
	folderIds: string[];
	kinds: Kinds;
	ips: string[];
	rateLimit: string;
	expiry: Expiry;
	neverConfirmed: boolean;
};

const EXPIRY_OPTIONS: { value: Expiry; label: string }[] = [
	{ value: "30", label: "30 days" },
	{ value: "90", label: "90 days" },
	{ value: "365", label: "1 year" },
	{ value: "never", label: "Never" },
];

function kindsOf(constraints: ApiKeyConstraints): Kinds {
	const kinds = constraints.videoKinds;
	return kinds && kinds.length === 1 && kinds[0] ? kinds[0] : "both";
}

function initialState(key: ApiKey | null, defaultScopes: Scope[]): FormState {
	if (!key) {
		return {
			name: "",
			scopes: defaultScopes,
			folderMode: "all",
			folderIds: [],
			kinds: "both",
			ips: [],
			rateLimit: "",
			expiry: "90",
			neverConfirmed: false,
		};
	}
	return {
		name: key.name,
		scopes: sortScopes(key.scopes),
		folderMode: key.constraints.folderIds ? "some" : "all",
		folderIds: key.constraints.folderIds ?? [],
		kinds: kindsOf(key.constraints),
		ips: key.constraints.allowedIps ?? [],
		rateLimit: key.constraints.rateLimitPerMinute === null ? "" : String(key.constraints.rateLimitPerMinute),
		expiry: "90",
		neverConfirmed: false,
	};
}

function constraintsOf(state: FormState): ApiKeyConstraints {
	return {
		folderIds: state.folderMode === "some" ? state.folderIds : null,
		videoKinds: state.kinds === "both" ? null : [state.kinds],
		allowedIps: state.ips.length > 0 ? state.ips : null,
		rateLimitPerMinute: state.rateLimit.trim() === "" ? null : Number(state.rateLimit),
	};
}

const sameList = (a: readonly string[] | null, b: readonly string[] | null) =>
	a === b || (a !== null && b !== null && a.length === b.length && a.every((entry) => b.includes(entry)));

export function KeyDialog({
	open,
	onOpenChange,
	me,
	editing,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	me: User;
	/* The key being edited; null to create one. */
	editing: ApiKey | null;
}) {
	/* Remount the form for each opening, so it starts from the key (or
	   blank) every time. */
	const [session, setSession] = useState(0);
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) setSession((count) => count + 1);
	}
	return (
		<KeyDialogForm
			key={`${session}:${editing?.id ?? "new"}`}
			open={open}
			onOpenChange={onOpenChange}
			me={me}
			editing={editing}
		/>
	);
}

function KeyDialogForm({
	open,
	onOpenChange,
	me,
	editing,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	me: User;
	editing: ApiKey | null;
}) {
	const whoami = useWhoAmI();
	const isPhone = useMobileViewport();
	/* What this browser may grant: the server's word when it has answered,
	   otherwise what the role allows (shared/operations.ts minRole). */
	const allowed = new Set<Scope>(
		whoami.data?.effectiveScopes ?? SCOPES.filter((scope) => roleAllows(me.role, scope)),
	);
	const [state, setState] = useState(() => initialState(editing, presetScopes("read-only", allowed)));
	const [ipDraft, setIpDraft] = useState("");
	const [scopesOpen, setScopesOpen] = useState(editing !== null);
	const [limitsOpen, setLimitsOpen] = useState(
		editing !== null && constraintParts(editing.constraints).length > 0,
	);
	const [revealed, setRevealed] = useState<ApiKeySecretResponse | null>(null);
	const create = useCreateApiKey();
	const update = useUpdateApiKey();
	const pending = create.isPending || update.isPending;
	const patch = (next: Partial<FormState>) => setState((current) => ({ ...current, ...next }));

	const original = editing?.constraints ?? null;
	const blockedReason = (scope: Scope): string | null => {
		if (editing) return editing.scopes.includes(scope) ? null : "Not on this key. Keys can only narrow.";
		if (allowed.has(scope)) return null;
		const role = scopeMinRole(scope);
		return roleAllows(me.role, scope)
			? "Your account can’t grant this"
			: `Needs the ${ROLE_LABEL[role].toLowerCase()} role`;
	};

	/* Limits an edit may not loosen. */
	const rateMax = editing ? (original?.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT) : MAX_RATE_LIMIT;
	const lockFoldersOn = editing !== null && original?.folderIds !== null;
	const lockedKind = editing && original ? kindsOf(original) : "both";
	const lockIps = editing !== null && original?.allowedIps !== null;

	const name = state.name.trim();
	const rateText = state.rateLimit.trim();
	const rate = Number(rateText);
	const rateError =
		rateText === ""
			? editing && original?.rateLimitPerMinute !== null
				? "Keep a limit: removing it would raise the key to the default."
				: null
			: !Number.isInteger(rate) || rate < 1
				? "Use a whole number of requests, 1 or more."
				: rate > rateMax
					? editing
						? `At most ${rateMax}: an edit can’t raise the key’s limit.`
						: `At most ${MAX_RATE_LIMIT} requests a minute.`
					: null;
	const draft = ipDraft.trim();
	const draftError = draft !== "" && !isValidCidr(draft) ? "Not an IP address or CIDR range." : null;
	const folderError =
		state.folderMode === "some" && state.folderIds.length === 0 ? "Choose at least one folder." : null;
	const valid =
		name.length > 0 &&
		state.scopes.length > 0 &&
		!rateError &&
		!folderError &&
		draft === "" &&
		(editing !== null || state.expiry !== "never" || state.neverConfirmed);

	const addIp = () => {
		if (!draft || draftError || lockIps) return;
		if (!state.ips.includes(draft)) patch({ ips: [...state.ips, draft] });
		setIpDraft("");
	};

	const submit = () => {
		if (!valid || pending) return;
		const constraints = constraintsOf(state);
		if (!editing) {
			const body: CreateApiKeyInput = {
				name,
				scopes: state.scopes,
				constraints,
				expiresInDays: state.expiry === "never" ? null : Number(state.expiry),
			};
			create.mutate(body, {
				onSuccess: setRevealed,
				onError: (error) => toastApiError("Couldn’t create the key", error),
			});
			return;
		}
		const body: UpdateApiKeyInput = {};
		if (name !== editing.name) body.name = name;
		if (!sameList(state.scopes, editing.scopes)) body.scopes = state.scopes;
		/* Only the limits that changed: the Worker keeps the ones left out. */
		const changedLimits: NonNullable<UpdateApiKeyInput["constraints"]> = {};
		if (!sameList(constraints.folderIds, editing.constraints.folderIds))
			changedLimits.folderIds = constraints.folderIds;
		if (!sameList(constraints.videoKinds, editing.constraints.videoKinds))
			changedLimits.videoKinds = constraints.videoKinds;
		if (!sameList(constraints.allowedIps, editing.constraints.allowedIps))
			changedLimits.allowedIps = constraints.allowedIps;
		if (constraints.rateLimitPerMinute !== editing.constraints.rateLimitPerMinute)
			changedLimits.rateLimitPerMinute = constraints.rateLimitPerMinute;
		if (Object.keys(changedLimits).length > 0) body.constraints = changedLimits;
		if (Object.keys(body).length === 0) {
			onOpenChange(false);
			return;
		}
		update.mutate(
			{ keyId: editing.id, body },
			{
				onSuccess: () => onOpenChange(false),
				onError: (error) => toastApiError("Couldn’t save the key", error),
			},
		);
	};

	const preset = matchingPreset(state.scopes);
	const presetOfAllowed = PRESETS.find((entry) => {
		const scopes = presetScopes(entry, allowed);
		return scopes.length === state.scopes.length && scopes.every((scope) => state.scopes.includes(scope));
	});
	const activePreset = preset ?? presetOfAllowed ?? null;
	const scopeCount = state.scopes.length === 1 ? "1 scope" : `${state.scopes.length} scopes`;
	const folderFact =
		state.folderMode === "all"
			? "all folders"
			: state.folderIds.length === 1
				? "1 folder"
				: `${state.folderIds.length} folders`;
	const limitsSummary = constraintsSummary(constraintsOf(state));

	const onSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		submit();
	};
	/* ⌘↵ commits from any field (Enter alone adds an IP in that field). */
	const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
		if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			submit();
		}
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				/* Never drop a request in flight, or a secret not yet copied
				   (only Done closes the reveal). */
				if (!next && (pending || revealed)) return;
				onOpenChange(next);
			}}
		>
			<SheetDialogContent width="lg" className="max-md:h-[calc(100dvh-var(--spacing)*4)]">
				{revealed ? (
					<>
						<SheetDialogHeader
							title="Copy your new key"
							description={`${revealed.key.name} · ${scopesSummary(revealed.key.scopes)}`}
						/>
						<SheetDialogBody>
							<SecretReveal
								secret={revealed.secret}
								label="API key"
								warning="This is the only time it’s shown. If you lose it, rotate the key for a new one."
								snippets={keySnippets(revealed.secret)}
							/>
						</SheetDialogBody>
						<SheetDialogFooter hint="Closing this hides the secret for good">
							<Button
								type="button"
								variant="primary"
								size="sm"
								className={DIALOG_PRIMARY_BUTTON_CLASS}
								onClick={() => onOpenChange(false)}
							>
								Done
							</Button>
						</SheetDialogFooter>
					</>
				) : (
					<>
						<SheetDialogHeader
							title={editing ? "Edit key" : "Create API key"}
							description={
								editing
									? "Rename the key, or narrow what it can do. To give it more, create a new key."
									: "A key acts as you, limited to the scopes and folders you choose."
							}
						/>
						<form onSubmit={onSubmit} onKeyDown={onKeyDown} className="flex min-h-0 flex-1 flex-col">
							<SheetDialogBody className="gap-6">
								<SheetDialogField
									label="Name"
									hint="Say where it’s used, like “Render farm” or “Claude on my Mac”."
								>
									{(id) => (
										<Input
											id={id}
											value={state.name}
											maxLength={100}
											autoComplete="off"
											autoFocus
											placeholder="Render farm"
											onChange={(event) => patch({ name: event.target.value })}
											className={SHEET_DIALOG_INPUT_CLASS}
										/>
									)}
								</SheetDialogField>

								{editing ? null : (
									<div className="flex min-w-0 flex-col gap-2">
										<span className="text-regular font-medium text-foreground">Access</span>
										{isPhone ? (
											<Select<ScopePreset | "custom">
												value={activePreset ?? "custom"}
												onValueChange={(next) => {
													if (next && next !== "custom") patch({ scopes: presetScopes(next, allowed) });
													if (next === "custom") setScopesOpen(true);
												}}
											>
												<SelectTrigger aria-label="Access" className="h-12 w-full">
													<SelectValue />
												</SelectTrigger>
												<SelectContent>
													{PRESETS.map((entry) => (
														<SelectItem key={entry} value={entry}>
															{PRESET_LABEL[entry]}
														</SelectItem>
													))}
													<SelectItem value="custom">Custom</SelectItem>
												</SelectContent>
											</Select>
										) : (
											<SegmentedControl<ScopePreset>
												aria-label="Access"
												stretch="full"
												value={activePreset}
												onValueChange={(next) => patch({ scopes: presetScopes(next, allowed) })}
												options={PRESETS.map((entry) => ({ value: entry, label: PRESET_LABEL[entry] }))}
											/>
										)}
										<p className="text-mini text-muted-foreground">
											{activePreset ? PRESET_HINT[activePreset] : "Custom: the scopes you picked below."}
										</p>
									</div>
								)}

								<Disclosure
									label={editing ? "Scopes" : "Customise scopes"}
									summary={scopeCount}
									open={scopesOpen}
									onOpenChange={setScopesOpen}
								>
									<ScopeChecklist
										value={state.scopes}
										onChange={(scopes) => patch({ scopes })}
										blockedReason={blockedReason}
									/>
								</Disclosure>
								{state.scopes.length === 0 ? (
									<SettingStatus tone="warning" className="-mt-4 pt-0">
										Choose at least one scope.
									</SettingStatus>
								) : null}

								{editing ? null : (
									<div className="flex min-w-0 flex-col gap-2">
										<LimitRow label="Expires" hint="A key stops working on its own after this.">
											<SegmentedControl<Expiry>
												aria-label="Expires"
												stretch="mobile"
												value={state.expiry}
												onValueChange={(expiry) => patch({ expiry, neverConfirmed: false })}
												options={EXPIRY_OPTIONS}
											/>
										</LimitRow>
										{state.expiry === "never" ? (
											<div className="flex flex-col gap-2 rounded-lg bg-status-waiting/8 px-3.5 py-3 inset-ring inset-ring-status-waiting/20">
												<SettingStatus tone="warning" className="pt-0">
													A key that never expires works until someone revokes it, even if it leaks.
												</SettingStatus>
												<Label className="gap-2 font-normal max-md:min-h-10">
													<Checkbox
														checked={state.neverConfirmed}
														onCheckedChange={(neverConfirmed) => patch({ neverConfirmed })}
													/>
													<span className="text-regular">I’ll revoke it when it’s no longer needed</span>
												</Label>
											</div>
										) : null}
									</div>
								)}

								<Disclosure
									label="Folder and IP limits"
									summary={limitsSummary}
									open={limitsOpen}
									onOpenChange={setLimitsOpen}
								>
									<LimitRow
										label="Folders"
										hint={
											lockFoldersOn
												? "Only folders inside the key’s current ones."
												: "A folder includes everything inside it."
										}
									>
										<SegmentedControl
											aria-label="Folders"
											stretch="mobile"
											value={state.folderMode}
											onValueChange={(folderMode) => patch({ folderMode })}
											options={[
												{ value: "all", label: "All folders", disabled: lockFoldersOn },
												{ value: "some", label: "Only some" },
											]}
										/>
									</LimitRow>
									{state.folderMode === "some" ? (
										<>
											<FolderPicker
												value={state.folderIds}
												onChange={(folderIds) => patch({ folderIds })}
												limitTo={lockFoldersOn ? (original?.folderIds ?? null) : null}
											/>
											{folderError ? <SettingStatus tone="warning">{folderError}</SettingStatus> : null}
										</>
									) : null}

									<LimitRow label="Video kinds">
										<SegmentedControl<Kinds>
											aria-label="Video kinds"
											stretch="mobile"
											value={state.kinds}
											onValueChange={(kinds) => patch({ kinds })}
											options={[
												{ value: "both", label: "Both", disabled: lockedKind !== "both" },
												{ value: "cut", label: "Cuts", disabled: lockedKind === "raw" },
												{ value: "raw", label: "Raw footage", disabled: lockedKind === "cut" },
											]}
										/>
									</LimitRow>

									<div className="flex flex-col gap-2">
										<LimitRow
											label="IP allowlist"
											hint={
												lockIps
													? "Remove ranges to narrow the key. Adding one would widen it."
													: state.ips.length === 0
														? "Empty allows requests from anywhere."
														: "Only requests from these addresses."
											}
										/>
										{lockIps ? null : (
											<div className="flex items-start gap-2">
												<div className="flex min-w-0 flex-1 flex-col gap-1">
													<Input
														value={ipDraft}
														aria-label="IP address or CIDR range"
														aria-invalid={draftError ? true : undefined}
														placeholder="203.0.113.0/24"
														autoComplete="off"
														spellCheck={false}
														onChange={(event) => setIpDraft(event.target.value)}
														onKeyDown={(event) => {
															if (
																event.key !== "Enter" ||
																event.metaKey ||
																event.ctrlKey ||
																event.nativeEvent.isComposing
															)
																return;
															event.preventDefault();
															addIp();
														}}
														className={`${SHEET_DIALOG_INPUT_CLASS} font-mono`}
													/>
													{draftError ? (
														<span className="text-mini text-destructive-ink">{draftError}</span>
													) : draft ? (
														<span className="text-mini text-muted-foreground">Press Add to include it.</span>
													) : null}
												</div>
												<Button
													type="button"
													size="sm"
													variant="secondary"
													disabled={!draft || draftError !== null || state.ips.length >= 50}
													onClick={addIp}
													className="mt-0.5 max-md:mt-0 max-md:h-12"
												>
													Add
												</Button>
											</div>
										)}
										{state.ips.length > 0 ? (
											<ul aria-label="Allowed IP ranges" className="flex flex-wrap gap-1.5">
												{state.ips.map((ip) => (
													<RemovableChip
														key={ip}
														render={<li />}
														className="font-mono"
														removeLabel={`Remove ${ip}`}
														disabled={lockIps && state.ips.length === 1}
														onRemove={() => patch({ ips: state.ips.filter((entry) => entry !== ip) })}
													>
														{ip}
													</RemovableChip>
												))}
											</ul>
										) : null}
									</div>

									<div className="flex flex-col gap-1">
										<LimitRow
											label="Rate limit"
											hint={
												editing
													? original?.rateLimitPerMinute === null
														? `Up to the default, ${DEFAULT_RATE_LIMIT} a minute. Empty keeps the default.`
														: `Up to ${rateMax} a minute.`
													: `Empty uses the default, ${DEFAULT_RATE_LIMIT} a minute.`
											}
										>
											<InputGroup className="w-44 max-md:h-12 max-md:w-full">
												<InputGroupInput
													type="number"
													inputMode="numeric"
													min={1}
													max={rateMax}
													aria-label="Requests per minute"
													aria-invalid={rateError ? true : undefined}
													placeholder={String(editing ? rateMax : DEFAULT_RATE_LIMIT)}
													value={state.rateLimit}
													onChange={(event) => patch({ rateLimit: event.target.value })}
													className="font-mono tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
												/>
												<InputGroupAddon>per minute</InputGroupAddon>
											</InputGroup>
										</LimitRow>
										{rateError ? <span className="text-mini text-destructive-ink">{rateError}</span> : null}
									</div>
								</Disclosure>
							</SheetDialogBody>
							<SheetDialogFooter hint={`${scopeCount} · ${folderFact}`}>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									disabled={pending}
									onClick={() => onOpenChange(false)}
									className={DIALOG_CANCEL_BUTTON_CLASS}
								>
									Cancel
								</Button>
								<Button
									type="submit"
									variant="primary"
									size="sm"
									disabled={!valid || pending}
									aria-busy={pending || undefined}
									className={DIALOG_PRIMARY_BUTTON_CLASS}
								>
									{editing ? "Save" : "Create key"}
								</Button>
							</SheetDialogFooter>
						</form>
					</>
				)}
			</SheetDialogContent>
		</Dialog>
	);
}

/* A limit's name and hint, with its control at the right (below on phones). */
function LimitRow({ label, hint, children }: { label: string; hint?: ReactNode; children?: ReactNode }) {
	return (
		<div className="flex min-w-0 items-center justify-between gap-4 max-md:flex-col max-md:items-stretch max-md:gap-2">
			<div className="flex min-w-0 flex-col gap-0.5">
				<span className="text-regular font-medium text-foreground">{label}</span>
				{hint ? <span className="text-mini text-muted-foreground">{hint}</span> : null}
			</div>
			{children ? <div className="flex shrink-0 max-md:[&>*]:w-full">{children}</div> : null}
		</div>
	);
}
