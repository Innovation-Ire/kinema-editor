// Storage rates: what Cloudflare R2 and Mux charge, in one place. The
// storage dashboard (apps/worker/api/storage.ts) multiplies by these, GET /storage
// returns them and the agent guide quotes them (apps/worker/storage/recipes.ts).
// Also R2's single-copy size limit, which decides how a class move copies
// (apps/worker/storage/jobs.ts).
//
// R2 (Cloudflare R2 pricing, checked 2026-12-10): Standard
// is $0.015/GB-month for existing pay-as-you-go accounts until 2027-03-15 and
// $0.0185 after (accounts subscribing from 2027-01-01 pay $0.0185 from the
// start). Infrequent Access is $0.01/GB-month plus $0.01/GB retrieved, with a
// 30-day minimum. GB = 10^9 bytes. Mux (mux.com/docs/pricing.txt, checked
// 2026-12-09): basic-quality storage is
// $0.003 a minute-month at 1080p and $0.0096 at 4K (before the discounts for
// footage nobody played); encoding is free.

export const STORAGE_RATES = {
	currency: "USD",
	checkedAt: "2026-12-10",
	r2: {
		standardPerGbMonth: 0.015,
		/** The R2 price change: Standard costs this from `standardChangeAt`. */
		standardPerGbMonthAfterChange: 0.0185,
		standardChangeAt: Date.UTC(2027, 2, 15),
		infrequentAccessPerGbMonth: 0.01,
		infrequentAccessRetrievalPerGb: 0.01,
		infrequentAccessMinimumDays: 30,
	},
	mux: { storagePerMinuteMonth: { "1080p": 0.003, "2160p": 0.0096 } },
} as const;

export const GB = 1_000_000_000;

/** The Standard rate in force at `now`. */
export function r2StandardRate(now: number): number {
	return now >= STORAGE_RATES.r2.standardChangeAt
		? STORAGE_RATES.r2.standardPerGbMonthAfterChange
		: STORAGE_RATES.r2.standardPerGbMonth;
}

/** Monthly R2 cost of bytes per class, rounded to cents. */
export function r2MonthlyCost(standardBytes: number, iaBytes: number, standardRate: number): number {
	const cost =
		(standardBytes / GB) * standardRate + (iaBytes / GB) * STORAGE_RATES.r2.infrequentAccessPerGbMonth;
	return Math.round(cost * 100) / 100;
}

/** Objects above this need a multipart copy (UploadPartCopy) to change class: S3's single-copy limit. */
export const SINGLE_COPY_MAX_BYTES = 5 * 1024 ** 3;
