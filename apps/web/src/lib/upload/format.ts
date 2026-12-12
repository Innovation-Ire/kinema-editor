// Human-readable sizes, rates and remaining times for upload UI.

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Decimal units (1 GB = 10^9 bytes), the way Finder and camera cards report size. */
export function formatBytes(bytes: number) {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const exponent = Math.min(BYTE_UNITS.length - 1, Math.floor(Math.log10(bytes) / 3));
	const value = bytes / 1000 ** exponent;
	const digits = exponent === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
	return `${value.toFixed(digits)} ${BYTE_UNITS[exponent]}`;
}

/** Network rates read in bits, like the speed test that measured the line. */
export function formatBitrate(bytesPerSecond: number) {
	const bits = bytesPerSecond * 8;
	if (bits >= 1e9) return `${(bits / 1e9).toFixed(1)} Gbps`;
	if (bits >= 1e6) return `${(bits / 1e6).toFixed(bits >= 1e8 ? 0 : 1)} Mbps`;
	return `${Math.max(0, Math.round(bits / 1e3))} kbps`;
}

export function formatEta(seconds: number | null) {
	if (seconds === null || !Number.isFinite(seconds)) return null;
	if (seconds < 60) return "under a minute left";
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min left`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours} h left` : `${hours} h ${rest} min left`;
}
