import { useState } from "react";

import { PlusIcon } from "#/components/icons/icons.tsx";
import { CardList } from "#/components/kit/card-list.tsx";
import { StatusPill } from "#/components/kit/status.tsx";
import { SettingsListRow } from "#/components/settings/settings-list-row.tsx";
import { SettingsPage } from "#/components/settings/settings-page.tsx";
import { Section } from "#/components/settings/settings-section.tsx";
import { settingsSectionPath } from "#/components/settings/settings-sections.tsx";
import { PageError } from "#/components/shell/route-states.tsx";
import { Button } from "#/components/ui/button.tsx";
import { PixelStatusGlyph } from "#/components/ui/pixel-status-glyph.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { KeyTooltip } from "#/components/ui/tooltip.tsx";
import { useWebhooks } from "#/lib/queries/webhooks.ts";
import { useShortcuts } from "#/lib/shortcuts.ts";
import type { Webhook, WebhookSecretResponse } from "#shared/api.ts";
import type { User } from "#shared/contract.ts";
import { eventsSummary, foldersSummary } from "./events.ts";
import { fullDateTime, relativeTime } from "./format.ts";
import { SecretRevealDialog } from "./secret-reveal.tsx";
import { WEBHOOK_VERIFY_SNIPPET } from "./snippets.ts";
import { WebhookDialog } from "./webhook-dialog.tsx";

/* Settings → Webhooks: where Kinema sends events, and how each endpoint's
   last delivery went. Add is the header's key; a row opens the webhook's
   page (its settings and deliveries). */

export function deliveryLabel(status: number | null) {
	return status === null ? "No response" : String(status);
}

/* A delivery's state as the pixel glyph, delivered or failed, with its
   word for screen readers. */
export function DeliveryGlyph({ status }: { status: number | null }) {
	const ok = status !== null && status >= 200 && status < 300;
	return (
		<>
			<PixelStatusGlyph
				status={ok ? "done" : "failed"}
				className={ok ? "text-status-ready-ink" : "text-status-failed-ink"}
			/>
			<span className="sr-only">{ok ? "Delivered" : "Failed"}</span>
		</>
	);
}

export function webhookTitle(webhook: Webhook) {
	try {
		const url = new URL(webhook.url);
		return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
	} catch {
		return webhook.url;
	}
}

/* The signing secret after a rotation (creating reveals it in its dialog). */
export function WebhookSecretDialog({
	result,
	onDone,
}: {
	result: WebhookSecretResponse | null;
	onDone: () => void;
}) {
	return (
		<SecretRevealDialog
			secret={result?.secret ?? null}
			title="New signing secret"
			description={result ? result.webhook.url : undefined}
			label="signing secret"
			warning="Copy the new signing secret now. This is the only time it’s shown, and deliveries are signed with it from now on."
			snippets={[{ id: "verify", label: "Verify a delivery (Node)", code: WEBHOOK_VERIFY_SNIPPET }]}
			onDone={onDone}
		/>
	);
}

export function WebhooksPage({ teamSlug, me }: { teamSlug: string; me: User }) {
	const webhooks = useWebhooks();
	const [createOpen, setCreateOpen] = useState(false);
	const now = webhooks.dataUpdatedAt || Date.now();
	const list = webhooks.data?.data ?? [];

	useShortcuts([
		{ id: "webhooks.add", label: "Add webhook", keys: "C", group: "Page", run: () => setCreateOpen(true) },
	]);

	return (
		<SettingsPage
			section="webhooks"
			teamSlug={teamSlug}
			actions={
				<KeyTooltip label="Add webhook" shortcut="C">
					<Button variant="secondary" size="sm" onClick={() => setCreateOpen(true)}>
						<PlusIcon />
						Add webhook
					</Button>
				</KeyTooltip>
			}
			description={
				me.role === "admin"
					? "Kinema POSTs events to these endpoints as they happen, signed with each webhook’s secret. As an admin you see everyone’s."
					: "Kinema POSTs events to these endpoints as they happen, signed with each webhook’s secret."
			}
		>
			{webhooks.isPending ? (
				<Section title="Endpoints">
					<CardList aria-busy="true" aria-label="Loading webhooks">
						{[0, 1].map((row) => (
							<div key={row} className="flex h-13 items-center gap-4 px-4 max-md:px-3.5">
								<div className="flex min-w-0 flex-1 flex-col gap-2">
									<Skeleton className="h-3.5 w-56 max-w-full" />
									<Skeleton className="h-3 w-40" />
								</div>
								<Skeleton className="h-3 w-16" />
							</div>
						))}
					</CardList>
				</Section>
			) : webhooks.isError ? (
				<PageError
					error={webhooks.error}
					retrying={webhooks.isFetching}
					onRetry={() => void webhooks.refetch()}
				/>
			) : (
				<Section title="Endpoints">
					<CardList
						aria-label="Webhooks"
						empty="No webhooks yet. Add one to hear about uploads, finished encodes and comments as they happen."
					>
						{list.map((webhook) => (
							<SettingsListRow
								key={webhook.id}
								to={`${settingsSectionPath(teamSlug, "webhooks")}/${encodeURIComponent(webhook.id)}`}
								muted={!webhook.enabled}
								title={<span className="font-mono text-small">{webhookTitle(webhook)}</span>}
								titleAccessory={
									webhook.enabled ? null : (
										<StatusPill tone={webhook.disabledReason ? "warn" : "neutral"} size="sm">
											{webhook.disabledReason ? "Paused" : "Off"}
										</StatusPill>
									)
								}
								meta={[
									webhook.description,
									eventsSummary(webhook.eventTypes),
									foldersSummary(webhook.folderIds),
								]
									.filter(Boolean)
									.join(" · ")}
								aside={
									webhook.lastDeliveryAt === null ? (
										<span className="text-faint-foreground">No deliveries</span>
									) : (
										<span className="flex items-center gap-1.5" title={fullDateTime(webhook.lastDeliveryAt)}>
											<DeliveryGlyph status={webhook.lastDeliveryStatus} />
											<span className="font-mono">{deliveryLabel(webhook.lastDeliveryStatus)}</span>
											<span>· {relativeTime(webhook.lastDeliveryAt, now)}</span>
										</span>
									)
								}
							/>
						))}
					</CardList>
				</Section>
			)}
			<WebhookDialog open={createOpen} onOpenChange={setCreateOpen} />
		</SettingsPage>
	);
}
