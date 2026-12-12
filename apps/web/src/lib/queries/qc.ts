import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "#/lib/api.ts";
import type { QcReport, QcRun } from "#shared/operations/qc.ts";

/* A video's quality checks (shared/operations/qc.ts): the latest completed
   report and the latest run in any state. QC takes minutes, so the query
   polls only while a run is queued or running. "Run again" (members)
   queues a new run; the poll brings the report when it lands. */

export type VideoQc = { report: QcReport | null; run: QcRun | null };

const qcPath = (videoId: string) => `/api/videos/${encodeURIComponent(videoId)}/qc`;
export const videoQcKey = (videoId: string) => ["qc", videoId] as const;

const POLL_MS = 5_000;

export function isQcRunning(qc: VideoQc | undefined) {
	return qc?.run?.status === "queued" || qc?.run?.status === "running";
}

export function useVideoQc(videoId: string, enabled = true) {
	return useQuery({
		queryKey: videoQcKey(videoId),
		queryFn: ({ signal }) => api<VideoQc>(qcPath(videoId), { signal }),
		enabled,
		refetchInterval: (query) => (isQcRunning(query.state.data) ? POLL_MS : false),
	});
}

export function useRunQc(videoId: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: () => api<{ run: QcRun }>(qcPath(videoId), { body: {} }),
		onSuccess: ({ run }) =>
			queryClient.setQueryData<VideoQc>(videoQcKey(videoId), (qc) => ({ report: qc?.report ?? null, run })),
	});
}
