import { useQuery } from "@tanstack/react-query";
import { api } from "#/lib/api.ts";
import type { DownloadResponse } from "#shared/contract.ts";
export function usePhoto(id: string, enabled: boolean) {
	return useQuery({
		queryKey: ["photo", id],
		enabled,
		staleTime: 45 * 60000,
		refetchInterval: 50 * 60000,
		queryFn: ({ signal }) =>
			api<DownloadResponse>(`/api/videos/${encodeURIComponent(id)}/files/source/download?inline=1`, {
				signal,
			}),
	});
}
