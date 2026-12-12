import { type FormEvent, type KeyboardEvent, useState } from "react";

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
import { Label } from "#/components/ui/label.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import { useCreateWebhook } from "#/lib/queries/webhooks.ts";
import { EVENT_TYPES, type EventType, type WebhookSecretResponse } from "#shared/api.ts";
import { Disclosure } from "./disclosure.tsx";
import { EVENT_GROUPS, eventDescription, eventsInGroup, eventsSummary } from "./events.ts";
import { FolderPicker } from "./folder-picker.tsx";
import { SecretReveal } from "./secret-reveal.tsx";
import { WEBHOOK_VERIFY_SNIPPET } from "./snippets.ts";

/* Add a webhook (md): where to send events, which ones (all, or a
   checklist folded away) and from which folders. Then, in the same dialog,
   the signing secret, once, with Done as the only way out. */

function urlError(value: string) {
	const text = value.trim();
	if (text === "") return null;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return "Enter a full address, like https://example.com/kinema.";
	}
	if (url.protocol !== "https:") return "Webhooks are sent over HTTPS only.";
	return null;
}

export function WebhookDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [session, setSession] = useState(0);
	const [wasOpen, setWasOpen] = useState(open);
	if (open !== wasOpen) {
		setWasOpen(open);
		if (open) setSession((count) => count + 1);
	}
	return <WebhookForm key={session} open={open} onOpenChange={onOpenChange} />;
}

function WebhookForm({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
	const [url, setUrl] = useState("");
	const [description, setDescription] = useState("");
	const [eventMode, setEventMode] = useState<"all" | "some">("all");
	const [events, setEvents] = useState<EventType[]>([]);
	const [folderMode, setFolderMode] = useState<"all" | "some">("all");
	const [folderIds, setFolderIds] = useState<string[]>([]);
	const [touched, setTouched] = useState(false);
	const [revealed, setRevealed] = useState<WebhookSecretResponse | null>(null);
	const create = useCreateWebhook();

	const urlProblem = urlError(url);
	const valid =
		url.trim() !== "" &&
		urlProblem === null &&
		(eventMode === "all" || events.length > 0) &&
		(folderMode === "all" || folderIds.length > 0);

	const toggleEvent = (type: EventType, checked: boolean) => {
		const next = new Set(events);
		if (checked) next.add(type);
		else next.delete(type);
		setEvents(EVENT_TYPES.filter((entry) => next.has(entry)));
	};

	const submit = () => {
		if (!valid || create.isPending) return;
		create.mutate(
			{
				url: url.trim(),
				description: description.trim() || undefined,
				eventTypes: eventMode === "all" ? null : events,
				folderIds: folderMode === "all" ? null : folderIds,
			},
			{
				onSuccess: setRevealed,
				onError: (error) => toastApiError("Couldn’t add the webhook", error),
			},
		);
	};
	const onSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		submit();
	};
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
				if (!next && (create.isPending || revealed)) return;
				onOpenChange(next);
			}}
		>
			<SheetDialogContent width="md">
				{revealed ? (
					<>
						<SheetDialogHeader title="Copy the signing secret" description={revealed.webhook.url} />
						<SheetDialogBody>
							<SecretReveal
								secret={revealed.secret}
								label="signing secret"
								warning="This is the only time it’s shown. Use it to check each delivery’s Kinema-Signature header."
								snippets={[{ id: "verify", label: "Verify a delivery (Node)", code: WEBHOOK_VERIFY_SNIPPET }]}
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
							title="Add webhook"
							description="Kinema POSTs each event to your endpoint as JSON, signed so you can check it came from us."
						/>
						<form onSubmit={onSubmit} onKeyDown={onKeyDown} className="flex min-h-0 flex-1 flex-col">
							<SheetDialogBody className="gap-6">
								<SheetDialogField
									label="Endpoint URL"
									hint={
										touched && urlProblem
											? undefined
											: "HTTPS only. Failed deliveries are retried for 24 hours."
									}
								>
									{(id) => (
										<>
											<Input
												id={id}
												type="url"
												inputMode="url"
												value={url}
												placeholder="https://example.com/kinema"
												autoComplete="off"
												autoFocus
												spellCheck={false}
												aria-invalid={touched && urlProblem ? true : undefined}
												onChange={(event) => setUrl(event.target.value)}
												onBlur={() => setTouched(true)}
												className={`${SHEET_DIALOG_INPUT_CLASS} font-mono`}
											/>
											{touched && urlProblem ? (
												<span className="text-mini text-destructive-ink">{urlProblem}</span>
											) : null}
										</>
									)}
								</SheetDialogField>
								<SheetDialogField
									label="Description"
									trailing={description.length > 400 ? `${description.length}/500` : undefined}
								>
									{(id) => (
										<Input
											id={id}
											value={description}
											maxLength={500}
											placeholder="Optional, like “Post new cuts to Slack”"
											onChange={(event) => setDescription(event.target.value)}
											className={SHEET_DIALOG_INPUT_CLASS}
										/>
									)}
								</SheetDialogField>

								<Disclosure
									label="Events"
									summary={eventMode === "all" ? "All events" : eventsSummary(events)}
									open={eventMode === "some"}
									onOpenChange={(next) => setEventMode(next ? "some" : "all")}
								>
									<div className="grid gap-x-6 gap-y-4 rounded-xl bg-card px-4 py-3.5 inset-ring inset-ring-border/40 md:grid-cols-2">
										{EVENT_GROUPS.map(({ group, label }) => (
											<fieldset key={group} className="flex min-w-0 flex-col gap-2">
												<legend className="mb-1 text-mini font-medium text-muted-foreground">{label}</legend>
												{eventsInGroup(group).map((type) => (
													<Label key={type} className="items-start gap-2.5 font-normal">
														<Checkbox
															checked={events.includes(type)}
															onCheckedChange={(checked) => toggleEvent(type, checked)}
															className="mt-0.5"
														/>
														<span className="flex min-w-0 flex-col gap-0.5">
															<span className="text-regular">{eventDescription(type)}</span>
															<span className="font-mono text-mini text-muted-foreground">{type}</span>
														</span>
													</Label>
												))}
											</fieldset>
										))}
									</div>
									{events.length === 0 ? (
										<SettingStatus tone="note" className="pt-0">
											Pick the events to send, or fold this away to send them all.
										</SettingStatus>
									) : null}
								</Disclosure>

								<div className="flex flex-col gap-3">
									<div className="flex items-center justify-between gap-4 max-md:flex-col max-md:items-stretch max-md:gap-2">
										<div className="flex min-w-0 flex-col gap-0.5">
											<span className="text-regular font-medium text-foreground">Folders</span>
											<span className="text-mini text-muted-foreground">
												A folder includes everything inside it.
											</span>
										</div>
										<SegmentedControl
											aria-label="Folders"
											stretch="mobile"
											value={folderMode}
											onValueChange={setFolderMode}
											options={[
												{ value: "all", label: "All folders" },
												{ value: "some", label: "Only some" },
											]}
										/>
									</div>
									{folderMode === "some" ? <FolderPicker value={folderIds} onChange={setFolderIds} /> : null}
									{folderMode === "some" && folderIds.length === 0 ? (
										<SettingStatus tone="warning">Choose at least one folder.</SettingStatus>
									) : null}
								</div>
							</SheetDialogBody>
							<SheetDialogFooter
								hint={`${eventMode === "all" ? "All events" : eventsSummary(events)} · ${folderMode === "all" ? "all folders" : folderIds.length === 1 ? "1 folder" : `${folderIds.length} folders`}`}
							>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									disabled={create.isPending}
									onClick={() => onOpenChange(false)}
									className={DIALOG_CANCEL_BUTTON_CLASS}
								>
									Cancel
								</Button>
								<Button
									type="submit"
									variant="primary"
									size="sm"
									disabled={!valid || create.isPending}
									aria-busy={create.isPending || undefined}
									className={DIALOG_PRIMARY_BUTTON_CLASS}
								>
									Add webhook
								</Button>
							</SheetDialogFooter>
						</form>
					</>
				)}
			</SheetDialogContent>
		</Dialog>
	);
}
