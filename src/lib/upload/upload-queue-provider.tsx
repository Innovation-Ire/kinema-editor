// Mount once, high in the tree (the team shell). The queue itself is module
// state (queue-store.ts) and keeps running between pages; this binds the
// query client so finished uploads refresh their folder. The queue shows in
// the sidebar's UploadStatus row (molecules/upload-status.tsx).
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";
import { bindUploadQueryClient } from "#/lib/upload/queue-store.ts";

export function UploadQueueProvider({ children }: { children: ReactNode }) {
	const client = useQueryClient();
	useEffect(() => bindUploadQueryClient(client), [client]);
	return children;
}
