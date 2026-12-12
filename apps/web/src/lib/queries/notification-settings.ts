import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import { api } from "#/lib/api.ts";
import type { NotificationSettings, updateNotificationSettingsBody } from "#shared/operations/social.ts";

/* Your notification settings (GET/PATCH /api/me/notification-settings):
   per type, record it in the inbox and show a system notification, plus
   the desktop master switch. A change flips in the cache at once and goes
   back if the request fails; the response is the full settings. */

export type NotificationSettingsPatch = z.input<typeof updateNotificationSettingsBody>;

const PATH = "/api/me/notification-settings";
export const NOTIFICATION_SETTINGS_KEY = ["notification-settings"] as const;

export function notificationSettingsQueryOptions() {
	return queryOptions({
		queryKey: NOTIFICATION_SETTINGS_KEY,
		queryFn: ({ signal }) => api<{ settings: NotificationSettings }>(PATH, { signal }),
	});
}

export function useNotificationSettings() {
	return useQuery(notificationSettingsQueryOptions());
}

function applyPatch(settings: NotificationSettings, patch: NotificationSettingsPatch): NotificationSettings {
	const types = { ...settings.types };
	for (const [type, change] of Object.entries(patch.types ?? {})) {
		const key = type as keyof NotificationSettings["types"];
		if (change) types[key] = { ...types[key], ...change };
	}
	return { ...settings, desktop: patch.desktop ?? settings.desktop, types };
}

export function useUpdateNotificationSettings() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (patch: NotificationSettingsPatch) =>
			api<{ settings: NotificationSettings }>(PATH, { method: "PATCH", body: patch }),
		onMutate: async (patch) => {
			await queryClient.cancelQueries({ queryKey: NOTIFICATION_SETTINGS_KEY });
			const previous = queryClient.getQueryData<{ settings: NotificationSettings }>(
				NOTIFICATION_SETTINGS_KEY,
			);
			if (previous)
				queryClient.setQueryData(NOTIFICATION_SETTINGS_KEY, {
					settings: applyPatch(previous.settings, patch),
				});
			return { previous };
		},
		onError: (_error, _patch, context) => {
			if (context?.previous) queryClient.setQueryData(NOTIFICATION_SETTINGS_KEY, context.previous);
		},
		onSuccess: (data) => queryClient.setQueryData(NOTIFICATION_SETTINGS_KEY, data),
	});
}
