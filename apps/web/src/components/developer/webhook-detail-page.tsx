import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import {
	ArrowsClockwiseIcon,
	PaperPlaneTiltIcon,
	TrashIcon,
	WebhookIcon,
} from "#/components/icons/icons.tsx";
import { CardList } from "#/components/kit/card-list.tsx";
import { ConfirmDialog, ConfirmSubject } from "#/components/kit/confirm-dialog.tsx";
import { LoadMoreSentinel } from "#/components/kit/load-more-sentinel.tsx";
import { KitTag } from "#/components/kit/section-header.tsx";
import { SettingStatus } from "#/components/kit/setting-status.tsx";
import { EmptyPanel } from "#/components/molecules/empty-panel.tsx";
import { PropertyList } from "#/components/molecules/property-list.tsx";
import { RowDetail, SettingsListRow } from "#/components/settings/settings-list-row.tsx";
import { SettingsPage } from "#/components/settings/settings-page.tsx";
import { Section } from "#/components/settings/settings-section.tsx";
import { settingsSectionPath } from "#/components/settings/settings-sections.tsx";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { CopyButton } from "#/components/ui/copy-button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import {
	useDeleteWebhook,
	useRotateWebhookSecret,
	useTestWebhook,
	useUpdateWebhook,
	useWebhookDeliveries,
	useWebhooks,
} from "#/lib/queries/webhooks.ts";
import { useShortcuts } from "#/lib/shortcuts.ts";
import type { Webhook, WebhookDelivery, WebhookSecretResponse } from "#shared/api.ts";
import { eventDescription } from "./events.ts";
import { useFolderDetails } from "./folder-picker.tsx";
import { fullDateTime, relativeTime, shortDate } from "./format.ts";
import { DeliveryGlyph, deliveryLabel, WebhookSecretDialog, webhookTitle } from "./webhooks-page.tsx";

/* One webhook (Settings / Webhooks / its endpoint): the endpoint and
   whether it's on, the events it gets, and its recent deliveries, each
   expanding to its details. Send test event is the header's key; rotating
   the secret and deleting live in ⋯. The list is the only read the API
   has, so the webhook comes from it. */

export function WebhookDetailPage({ teamSlug, webhookId }: { teamSlug: string; webhookId: string }) {
	const webhooks = useWebhooks();
	const webhook = webhooks.data?.data.find((entry) => entry.id === webhookId) ?? null;
	const crumbs = [{ label: "Webhooks", to: settingsSectionPath(teamSlug, "webhooks") }];
	if (!webhook) {
		return (
			<SettingsPage
				section="webhooks"
				teamSlug={teamSlug}
				crumbs={crumbs}
				title={webhooks.isPending ? undefined : "Webhook"}
			>
				{webhooks.isPending ? (
					<div className="flex flex-col gap-2">
						<Skeleton className="h-8 w-full" />
						<Skeleton className="h-8 w-full" />
						<Skeleton className="h-8 w-2/3" />
					</div>
				) : webhooks.isError ? (
					<PageError
						error={webhooks.error}
						retrying={webhooks.isFetching}
						onRetry={() => void webhooks.refetch()}
					/>
				) : (
					<EmptyPanel
						icon={<WebhookIcon />}
						title="Webhook not found"
						description="It was deleted, or it belongs to someone else."
					/>
				)}
			</SettingsPage>
		);
	}
	return <WebhookDetail key={webhook.id} webhook={webhook} teamSlug={teamSlug} crumbs={crumbs} />;
}

function WebhookDetail({
	webhook,
	teamSlug,
	crumbs,
}: {
	webhook: Webhook;
	teamSlug: string;
	crumbs: { label: string; to: string }[];
}) {
	const navigate = useNavigate();
	const update = useUpdateWebhook();
	const rotate = useRotateWebhookSecret();
	const remove = useDeleteWebhook();
	const test = useTestWebhook();
	const [confirm, setConfirm] = useState<"rotate" | "delete" | null>(null);
	const [rotated, setRotated] = useState<WebhookSecretResponse | null>(null);
	const { details } = useFolderDetails(webhook.folderIds ?? []);
	const title = webhookTitle(webhook);
	const folderNames =
		webhook.folderIds === null
			? "All folders"
			: webhook.folderIds.map((id) => details.get(id)?.name ?? "…").join(", ");
	const sendTest = () => {
		if (test.isPending) return;
		test.mutate(
			{ webhookId: webhook.id },
			{ onSuccess: () => toast.success("Test event sent", { description: webhook.url }) },
		);
	};

	useShortcuts([{ id: "webhook.test", label: "Send test event", keys: "T", group: "Page", run: sendTest }]);

	return (
		<SettingsPage
			section="webhooks"
			teamSlug={teamSlug}
			crumbs={crumbs}
			title={title}
			description={webhook.description || undefined}
			actions={
				<KeyTooltip label="Send test event" shortcut="T">
					<Button
						variant="secondary"
						size="sm"
						disabled={test.isPending}
						aria-busy={test.isPending || undefined}
						onClick={sendTest}
					>
						<PaperPlaneTiltIcon />
						<span className="max-md:hidden">Send test event</span>
						<span className="md:hidden">Test</span>
					</Button>
				</KeyTooltip>
			}
			menu={[
				{
					label: "Rotate signing secret",
					icon: <ArrowsClockwiseIcon />,
					onSelect: () => setConfirm("rotate"),
				},
				{ kind: "separator" },
				{
					label: "Delete webhook",
					icon: <TrashIcon />,
					tone: "destructive",
					onSelect: () => setConfirm("delete"),
				},
			]}
		>
			<Section title="Endpoint">
				{webhook.disabledReason && !webhook.enabled ? (
					<SettingStatus tone="warning" className="pt-0">
						{webhook.disabledReason}
					</SettingStatus>
				) : null}
				<PropertyList
					items={[
						{
							label: "URL",
							value: webhook.url,
							mono: true,
							action: (
								<CopyButton
									value={webhook.url}
									variant="ghost"
									size="xs"
									aria-label="Copy endpoint URL"
									className="max-md:h-10"
								/>
							),
						},
						{
							label: "Sending",
							value: webhook.enabled ? "On" : "Off",
							action: (
								<span className="flex w-7 justify-end max-md:w-10">
									<Switch
										checked={webhook.enabled}
										aria-label="Send events to this endpoint"
										onCheckedChange={(enabled) => update.mutate({ webhookId: webhook.id, body: { enabled } })}
									/>
								</span>
							),
						},
						{ label: "Folders", value: folderNames },
						{
							label: "Created",
							value: `${shortDate(webhook.createdAt, Date.now())} by ${webhook.owner.name || webhook.owner.email}${webhook.createdByKeyId ? " through the API" : ""}`,
						},
						{ label: "Signature", value: "Kinema-Signature header", mono: true },
					]}
				/>
			</Section>

			<Section title="Events">
				{webhook.eventTypes === null ? (
					<p className="text-small text-muted-foreground">Every event the owner can see.</p>
				) : (
					<ul className="flex flex-col gap-1">
						{webhook.eventTypes.map((type) => (
							<li key={type} className="flex h-8 min-w-0 items-center justify-between gap-3">
								<span className="min-w-0 truncate text-small text-foreground">{eventDescription(type)}</span>
								<span className="shrink-0 font-mono text-mini text-muted-foreground">{type}</span>
							</li>
						))}
					</ul>
				)}
			</Section>

			<Section
				title="Recent deliveries"
				description="Failed deliveries are retried with backoff for 24 hours."
			>
				<Deliveries webhookId={webhook.id} />
			</Section>

			<ConfirmDialog
				open={confirm === "rotate"}
				onOpenChange={(open) => setConfirm(open ? "rotate" : null)}
				tone="neutral"
				title="Rotate the signing secret?"
				description="Deliveries are signed with the new secret from now on. Update your endpoint’s check before the next event arrives."
				subject={<ConfirmSubject icon={<WebhookIcon />} title={title} meta={webhook.url} />}
				confirmLabel="Rotate secret"
				pending={rotate.isPending}
				onConfirm={() =>
					rotate.mutate(
						{ webhookId: webhook.id },
						{
							onSuccess: (result) => {
								setConfirm(null);
								setRotated(result);
							},
						},
					)
				}
			/>
			<ConfirmDialog
				open={confirm === "delete"}
				onOpenChange={(open) => setConfirm(open ? "delete" : null)}
				title="Delete this webhook?"
				description="Kinema stops sending events to it, and retries in flight are dropped. This can’t be undone."
				subject={<ConfirmSubject icon={<WebhookIcon />} title={title} meta={webhook.url} />}
				confirmLabel="Delete webhook"
				onConfirm={() => {
					setConfirm(null);
					remove.mutate(
						{ webhookId: webhook.id },
						{ onSuccess: () => toast.success("Webhook deleted", { description: webhook.url }) },
					);
					void navigate({ to: settingsSectionPath(teamSlug, "webhooks") });
				}}
			/>
			<WebhookSecretDialog result={rotated} onDone={() => setRotated(null)} />
		</SettingsPage>
	);
}

function Deliveries({ webhookId }: { webhookId: string }) {
	const deliveries = useWebhookDeliveries(webhookId);
	const [open, setOpen] = useState<string | null>(null);
	if (deliveries.isPending) {
		return (
			<CardList aria-busy="true" aria-label="Loading deliveries">
				{[0, 1, 2].map((row) => (
					<div key={row} className="flex h-13 items-center gap-3 px-4 max-md:px-3.5">
						<Skeleton className="size-3 rounded-xs" />
						<div className="flex min-w-0 flex-1 flex-col gap-2">
							<Skeleton className="h-3.5 w-44" />
							<Skeleton className="h-3 w-24" />
						</div>
						<Skeleton className="h-3 w-14" />
					</div>
				))}
			</CardList>
		);
	}
	if (deliveries.isError) {
		return (
			<PageError
				error={deliveries.error}
				retrying={deliveries.isFetching}
				onRetry={() => void deliveries.refetch()}
			/>
		);
	}
	const now = deliveries.dataUpdatedAt;
	const list = deliveries.data.pages.flatMap((page) => page.data);
	return (
		<CardList
			aria-label="Recent deliveries"
			empty="No deliveries yet. Send a test event to check your endpoint."
		>
			{list.map((delivery) => (
				<DeliveryRow
					key={delivery.id}
					delivery={delivery}
					now={now}
					expanded={open === delivery.id}
					onExpandedChange={(next) => setOpen(next ? delivery.id : null)}
				/>
			))}
			{deliveries.hasNextPage && !deliveries.isFetchingNextPage ? (
				<LoadMoreSentinel onReach={() => void deliveries.fetchNextPage()} />
			) : null}
		</CardList>
	);
}

function DeliveryRow({
	delivery,
	now,
	expanded,
	onExpandedChange,
}: {
	delivery: WebhookDelivery;
	now: number;
	expanded: boolean;
	onExpandedChange: (expanded: boolean) => void;
}) {
	const meta = [
		deliveryLabel(delivery.status),
		delivery.attempt > 1 ? `attempt ${delivery.attempt}` : null,
		delivery.durationMs === null ? null : `${delivery.durationMs} ms`,
		delivery.nextAttemptAt ? `retrying ${relativeTime(delivery.nextAttemptAt, now)}` : null,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<SettingsListRow
			leading={<DeliveryGlyph status={delivery.status} />}
			title={<span className="font-mono text-small">{delivery.eventType}</span>}
			titleAccessory={delivery.test ? <KitTag>Test</KitTag> : null}
			meta={meta}
			aside={<span title={fullDateTime(delivery.createdAt)}>{relativeTime(delivery.createdAt, now)}</span>}
			expanded={expanded}
			onExpandedChange={onExpandedChange}
			detail={
				<RowDetail
					items={[
						{ label: "Sent", value: fullDateTime(delivery.createdAt) },
						{ label: "Status", value: delivery.status ?? "no response" },
						{ label: "Attempt", value: delivery.attempt },
						{ label: "Duration", value: delivery.durationMs === null ? "—" : `${delivery.durationMs} ms` },
						...(delivery.error ? [{ label: "Error", value: delivery.error }] : []),
						...(delivery.nextAttemptAt
							? [{ label: "Next attempt", value: fullDateTime(delivery.nextAttemptAt) }]
							: []),
						{ label: "Event", value: delivery.test ? "test" : delivery.eventId },
						{ label: "Delivery", value: delivery.id },
					]}
				/>
			}
		/>
	);
}
