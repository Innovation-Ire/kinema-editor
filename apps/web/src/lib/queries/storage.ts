import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, fetchAll, queryString } from "#/lib/api.ts";
import type { FileRole, StorageClass, VideoExpanded, VideoFile } from "#shared/contract.ts";
import type { StorageJob, StorageReport } from "#shared/schemas/storage.ts";

/* The storage dashboard (Settings → Storage; shared/schemas/storage.ts):
   - the team's report (GET /api/storage) and a folder's subtree
     (GET /api/folders/:id/storage), for the totals and the folder rows;
   - every stored file, largest first: the API lists videos, not files, so
     this reads every version and variant (latestOnly=false) and ranks
     their originals and review copies by size;
   - per-file moves between Standard and Infrequent Access (PATCH
     /videos/:id/files/:role) and checksum verification (POST …/verify).
     Both may answer with a job; useStorageJob polls it until it finishes
     and then refreshes the report and the files. */

export const STORAGE_KEY = ["storage"] as const;

export function storageReportQueryOptions(folderId: string | null) {
	return queryOptions({
		queryKey: [...STORAGE_KEY, "report", folderId] as const,
		queryFn: async ({ signal }) =>
			(
				await api<{ storage: StorageReport }>(
					folderId === null ? "/api/storage" : `/api/folders/${encodeURIComponent(folderId)}/storage`,
					{ signal },
				)
			).storage,
		staleTime: 30_000,
	});
}

export function useStorageReport(folderId: string | null, options?: { enabled?: boolean }) {
	return useQuery({ ...storageReportQueryOptions(folderId), enabled: options?.enabled ?? true });
}

export type StoredFile = { video: VideoExpanded; role: FileRole; file: VideoFile; sizeBytes: number };

export function storedFilesQueryOptions() {
	return queryOptions({
		queryKey: [...STORAGE_KEY, "files"] as const,
		queryFn: async ({ signal }): Promise<StoredFile[]> => {
			const videos = await fetchAll<VideoExpanded>(
				`/api/videos${queryString({ latestOnly: false, expand: "folder" })}`,
				{ signal },
			);
			const files: StoredFile[] = [];
			for (const video of videos) {
				for (const file of [video.source, video.proxy]) {
					if (file.status === "ready" && file.sizeBytes)
						files.push({ video, role: file.role, file, sizeBytes: file.sizeBytes });
				}
			}
			return files.sort((a, b) => b.sizeBytes - a.sizeBytes);
		},
		staleTime: 30_000,
	});
}

export function useStoredFiles(options?: { enabled?: boolean }) {
	return useQuery({ ...storedFilesQueryOptions(), enabled: options?.enabled ?? true });
}

const filePath = (videoId: string, role: FileRole) =>
	`/api/videos/${encodeURIComponent(videoId)}/files/${role}`;

function useRefreshStorage() {
	const queryClient = useQueryClient();
	return () => {
		void queryClient.invalidateQueries({ queryKey: [...STORAGE_KEY, "report"] });
		void queryClient.invalidateQueries({ queryKey: [...STORAGE_KEY, "files"] });
	};
}

/* Move one file between classes. Small files move at once (job null);
   large ones come back with a job. */
export function useMoveFile() {
	const refresh = useRefreshStorage();
	return useMutation({
		mutationFn: ({
			videoId,
			role,
			storageClass,
		}: {
			videoId: string;
			role: FileRole;
			storageClass: StorageClass;
		}) =>
			api<{ file: VideoFile; job: StorageJob | null }>(filePath(videoId, role), {
				method: "PATCH",
				body: { storageClass },
			}),
		onSuccess: ({ job }) => {
			if (!job) refresh();
		},
	});
}

export function useVerifyFile() {
	return useMutation({
		mutationFn: ({ videoId, role }: { videoId: string; role: FileRole }) =>
			api<{ job: StorageJob }>(`${filePath(videoId, role)}/verify`, { method: "POST" }),
	});
}

const POLL_MS = 2000;
const finished = (job: StorageJob | undefined) => job?.status === "succeeded" || job?.status === "failed";

/* A job's progress, every 2 s until it ends; then the report and the
   files refresh once. */
export function useStorageJob(jobId: string | null) {
	const refresh = useRefreshStorage();
	return useQuery({
		queryKey: [...STORAGE_KEY, "job", jobId] as const,
		queryFn: async ({ signal }) => {
			const { job } = await api<{ job: StorageJob }>(`/api/storage/jobs/${encodeURIComponent(jobId ?? "")}`, {
				signal,
			});
			if (finished(job)) refresh();
			return job;
		},
		enabled: jobId !== null,
		refetchInterval: (query) => (finished(query.state.data) ? false : POLL_MS),
	});
}
