import { useSyncExternalStore } from "react";
import type { VideoKind } from "#shared/contract.ts";

/* Settings → General → Upload defaults: what the upload dialog starts
   from when nothing
   else presets it. Per browser, in local storage: 1080p and cuts unless
   changed. The upload dialog reads useUploadDefaults(). */

export type UploadEncode = "1080p" | "4k";
export type UploadDefaults = { encode: UploadEncode; kind: VideoKind };

const STORAGE_KEY = "kinema:upload-defaults";
const FALLBACK: UploadDefaults = { encode: "1080p", kind: "cut" };
const listeners = new Set<() => void>();
let cached: { raw: string | null; value: UploadDefaults } | null = null;

function read(): UploadDefaults {
	let raw: string | null = null;
	try {
		raw = window.localStorage.getItem(STORAGE_KEY);
	} catch {
		return FALLBACK;
	}
	if (cached && cached.raw === raw) return cached.value;
	let value = FALLBACK;
	try {
		const parsed = raw ? (JSON.parse(raw) as Partial<UploadDefaults>) : {};
		value = {
			encode: parsed.encode === "4k" ? "4k" : "1080p",
			kind: parsed.kind === "raw" ? "raw" : "cut",
		};
	} catch {
		/* A hand-edited value: fall back. */
	}
	cached = { raw, value };
	return value;
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	window.addEventListener("storage", listener);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", listener);
	};
}

export function useUploadDefaults(): UploadDefaults {
	return useSyncExternalStore(subscribe, read, () => FALLBACK);
}

export function setUploadDefaults(next: Partial<UploadDefaults>) {
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...read(), ...next }));
	} catch {
		/* Private mode: nothing to keep. */
	}
	for (const listener of listeners) listener();
}
