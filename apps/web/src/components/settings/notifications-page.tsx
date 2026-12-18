import { CardLane, CardList, CardListHeader, CardRow } from "#/components/kit/card-list.tsx";
import { PageError } from "#/components/shell/route-states.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { toastApiError } from "#/lib/api-errors.ts";
import {
	type NotificationSettingsPatch,
	useNotificationSettings,
	useUpdateNotificationSettings,
} from "#/lib/queries/notification-settings.ts";
import { isStandalone } from "#/lib/standalone.ts";
import { NOTIFICATION_TYPES, type NotificationType } from "#shared/operations/social.ts";
import { SettingsPage } from "./settings-page.tsx";
import { Section } from "./settings-section.tsx";

/* Settings → Notifications: per kind of event, whether it reaches your
   inbox and whether it also shows as a desktop notification, under one
   desktop switch. Changes save as you make them. */

const labels: Record<NotificationType, string> = {
	mention: "Mentions",
	reply: "Replies",
	comment_on_upload: "Comments on your uploads",
	new_version: "New versions of videos you commented on",
	comment_resolved: "Resolved comments",
	qc_failed: "Failed quality checks",
};

/* Lanes wide enough for a 44px touch target round each switch. */
const LANE = 64;

export function NotificationsPage({ teamSlug }: { teamSlug: string }) {
	const query = useNotificationSettings();
	const update = useUpdateNotificationSettings();
	const settings = query.data?.settings;
	const save = (patch: NotificationSettingsPatch) =>
		update.mutate(patch, { onError: (error) => toastApiError("Couldn’t save the setting", error) });

	return (
		<SettingsPage section="notifications" teamSlug={teamSlug}>
			{query.isError ? (
				<PageError error={query.error} retrying={query.isFetching} onRetry={() => void query.refetch()} />
			) : (
				<>
					<Section title="Desktop">
						<CardList>
							<CardRow label="Desktop notifications" className="max-md:flex-row max-md:flex-nowrap">
								{settings ? (
									<Switch
										checked={settings.desktop}
										aria-label="Desktop notifications"
										onCheckedChange={(desktop) => save({ desktop })}
									/>
								) : (
									<Skeleton className="h-5 w-9 rounded-full" />
								)}
							</CardRow>
						</CardList>
					</Section>
					<Section title="Events" description="Desktop requires Inbox.">
						<CardList aria-label="Events">
							<CardListHeader>
								<CardLane grow>Event</CardLane>
								<CardLane width={LANE} align="center">
									Inbox
								</CardLane>
								<CardLane width={LANE} align="center">
									Desktop
								</CardLane>
							</CardListHeader>
							{NOTIFICATION_TYPES.map((type) => {
								if (type === "qc_failed" && isStandalone()) return null;
								const value = settings?.types[type];
								return (
									<CardRow
										key={type}
										layout="table"
										label={labels[type]}
										className="h-auto min-h-14 py-2.5 max-md:pl-3.5"
									>
										<CardLane width={LANE} align="center">
											{value ? (
												<Switch
													checked={value.inbox}
													aria-label={`${labels[type]} in the inbox`}
													onCheckedChange={(inbox) => save({ types: { [type]: { inbox } } })}
												/>
											) : (
												<Skeleton className="h-5 w-9 rounded-full" />
											)}
										</CardLane>
										<CardLane width={LANE} align="center">
											{value && settings ? (
												<Switch
													checked={value.inbox && settings.desktop && value.desktop}
													disabled={!value.inbox || !settings.desktop}
													aria-label={`${labels[type]} as a desktop notification`}
													onCheckedChange={(desktop) => save({ types: { [type]: { desktop } } })}
												/>
											) : (
												<Skeleton className="h-5 w-9 rounded-full" />
											)}
										</CardLane>
									</CardRow>
								);
							})}
						</CardList>
					</Section>
				</>
			)}
		</SettingsPage>
	);
}
