import { useQuery } from "@tanstack/react-query";
import { api } from "#/lib/api.ts";
import type { TranscriptResponse } from "#shared/contract.ts";
export function useTranscript(id: string, editedOnly = false) {
	return useQuery({
		queryKey: ["transcript", id, editedOnly],
		queryFn: ({ signal }) =>
			api<TranscriptResponse>(`/api/videos/${id}/transcript${editedOnly ? "?edited=1" : ""}`, { signal }),
		refetchInterval: (query) => (query.state.data?.status === "preparing" ? 30000 : false),
	});
}
