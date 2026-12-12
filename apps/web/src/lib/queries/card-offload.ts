import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import {
	type CardOffloadBridge,
	desktopBridge,
	type OffloadJob,
	type OffloadStartOptions,
	type OffloadState,
} from "#/lib/queries/local.ts";

/* Card offload through `window.kinemaDesktop.cardOffload` (apps/desktop/BRIDGE.md):
   Kinema Desktop notices a camera card, asks where to copy it, copies and
   verifies every file, then uploads the clips from the verified copy. The
   member is optional, so an older desktop build (or a browser) leaves every
   hook here idle. */

const OFFLOAD_KEY = ["local", "offload"] as const;

/** The card offload bridge, or null outside a Kinema Desktop that has it. */
export function cardOffloadBridge(): CardOffloadBridge | null {
	return desktopBridge()?.cardOffload ?? null;
}

/** Cards waiting for an answer, jobs and the last choices, kept current by onState. */
export function useOffloadState() {
	const bridge = cardOffloadBridge();
	const queryClient = useQueryClient();
	useEffect(() => {
		if (!bridge) return;
		return bridge.onState((state) => queryClient.setQueryData<OffloadState>(OFFLOAD_KEY, state));
	}, [bridge, queryClient]);
	return useQuery({
		queryKey: OFFLOAD_KEY,
		queryFn: () => (bridge ? bridge.state() : Promise.resolve(null)),
		enabled: bridge !== null,
		/* onState pushes every change; a refetch would only race it. */
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: false,
	});
}

/* IPC rejections arrive as "Error invoking remote method 'kinema:v1:…': Error: …". */
export function offloadErrorMessage(error: unknown) {
	const text = error instanceof Error ? error.message : String(error);
	return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

function toastOffloadError(title: string, error: unknown) {
	toast.error(title, { description: offloadErrorMessage(error) });
}

function requireBridge(): CardOffloadBridge {
	const bridge = cardOffloadBridge();
	if (!bridge) throw new Error("This version of Kinema Desktop can’t offload cards.");
	return bridge;
}

/** A bridge call whose result comes back through onState; refetches once in case the push was missed. */
function useOffloadAction<A>(
	errorTitle: string,
	run: (bridge: CardOffloadBridge, arg: A) => Promise<unknown>,
) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (arg: A) => run(requireBridge(), arg),
		onError: (error) => toastOffloadError(errorTitle, error),
		onSettled: () => void queryClient.invalidateQueries({ queryKey: OFFLOAD_KEY }),
	});
}

export function useStartOffload() {
	return useOffloadAction<OffloadStartOptions>(
		"Couldn’t start the offload",
		(bridge, options): Promise<OffloadJob> => bridge.start(options),
	);
}

export function useDismissCard() {
	return useOffloadAction<string>("Couldn’t dismiss the card", (bridge, cardId) => bridge.dismiss(cardId));
}

export function useCancelOffload() {
	return useOffloadAction<string>("Couldn’t stop the offload", (bridge, jobId) => bridge.cancel(jobId));
}

export function useResumeOffload() {
	return useOffloadAction<string>("Couldn’t resume the offload", (bridge, jobId) => bridge.resume(jobId));
}

export function useRetryOffloadUploads() {
	return useOffloadAction<string>("Couldn’t retry the uploads", (bridge, jobId) =>
		bridge.retryUploads(jobId),
	);
}

export function useEjectCard() {
	return useOffloadAction<string>("Couldn’t eject the card", (bridge, jobId) => bridge.eject(jobId));
}

export function useForgetOffload() {
	return useOffloadAction<string>("Couldn’t remove the offload", (bridge, jobId) => bridge.forget(jobId));
}

/** The native folder picker; resolves to null when cancelled. */
export function useChooseOffloadDestination() {
	return useMutation({
		mutationFn: () => requireBridge().chooseDestination(),
		onError: (error) => toastOffloadError("Couldn’t choose the folder", error),
	});
}
