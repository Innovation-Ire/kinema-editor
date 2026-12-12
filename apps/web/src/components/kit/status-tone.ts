/* Status is shown only when it's worth a glance (Paper redesigns: "status
   only when abnormal"). Every tone resolves through the --status-* tokens so
   the dot, the pill wash and the pill ink stay one hue per state in both
   themes. The tone is published as two local custom properties: --tone, the
   bare hue for dots, icons and washes, and --tone-ink, the -ink token that
   words and numbers use (bare light hues fail 4.5:1 as text). */
export type StatusTone = "ok" | "warn" | "error" | "neutral" | "info";

export const STATUS_TONE_CLASS: Record<StatusTone, string> = {
	ok: "[--tone:var(--status-ready)] [--tone-ink:var(--status-ready-ink)]",
	warn: "[--tone:var(--status-waiting)] [--tone-ink:var(--status-waiting-ink)]",
	error: "[--tone:var(--status-failed)] [--tone-ink:var(--status-failed-ink)]",
	neutral: "[--tone:var(--status-archived)] [--tone-ink:var(--status-archived-ink)]",
	info: "[--tone:var(--info)] [--tone-ink:var(--info-ink)]",
};

/* Readable ink for a tone's words and numbers. A caller that sets only
   --tone by hand falls back to the hue pulled toward the foreground. */
export const TONE_INK_CLASS =
	"text-[color:var(--tone-ink,color-mix(in_oklab,var(--tone)_55%,var(--foreground)))]";
