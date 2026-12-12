import { useEffect, useSyncExternalStore } from "react";

/* Theme store and DOM sync (lib/theme.tsx, theme-store.ts, theme-dom.ts and
   theme-palettes.ts, folded into one module. Kinema is a video tool, so it
   defaults to dark; light is the `.dark` class coming off <html>. The head
   script in index.html applies the stored choice before React boots. */

/* Dark palettes: each is the dark theme on its own ramp (`.dark.<palette>`
   in styles/tokens.css), so it resolves to dark wherever a light/dark answer
   is needed, and its class rides beside `.dark` on the document. */
export const DARK_PALETTES = ["midnight", "cocoa", "charcoal", "navy", "contrast"] as const;

export type DarkPalette = (typeof DARK_PALETTES)[number];

export type Theme = "light" | "dark" | "system" | DarkPalette;
type Resolved = "light" | "dark";

export const DARK_PALETTE_LABELS: Record<DarkPalette, string> = {
	midnight: "Midnight",
	cocoa: "Cocoa",
	charcoal: "Charcoal",
	navy: "Navy",
	contrast: "High contrast",
};

export const THEME_STORAGE_KEY = "kinema:theme";
const DARK_CHOICE_KEY = "kinema:dark-theme";
export const DEFAULT_THEME: Theme = "dark";

export function isDarkPalette(value: string): value is DarkPalette {
	return (DARK_PALETTES as readonly string[]).includes(value);
}

function isTheme(value: string): value is Theme {
	return value === "light" || value === "dark" || value === "system" || isDarkPalette(value);
}

function readStored(key: string): string | null {
	if (typeof window === "undefined") return null;
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function resolve(t: Theme): Resolved {
	if (t !== "system") return isDarkPalette(t) ? "dark" : t;
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "dark";
	return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/* A switch would fire every colour, background and filter transition at
   once and smear. Turn transitions off, flip the class, flush styles so the
   new colours commit with transitions off, then restore them after the next
   paint. */
function applyTheme(resolved: Resolved, palette: DarkPalette | null) {
	if (typeof document === "undefined") return;
	const root = document.documentElement;
	const dark = resolved === "dark";
	const active = dark ? palette : null;
	if (
		root.classList.contains("dark") === dark &&
		DARK_PALETTES.every((p) => root.classList.contains(p) === (p === active))
	) {
		root.style.colorScheme = resolved;
		return;
	}
	const style = document.createElement("style");
	style.textContent = "*,*::before,*::after{transition:none!important}";
	document.head.append(style);
	root.classList.toggle("dark", dark);
	for (const p of DARK_PALETTES) root.classList.toggle(p, p === active);
	root.style.colorScheme = resolved;
	void root.offsetHeight;
	requestAnimationFrame(() => {
		requestAnimationFrame(() => style.remove());
	});
}

type ThemeState = { theme: Theme; resolvedTheme: Resolved; darkChoice: Theme };

const storedTheme = readStored(THEME_STORAGE_KEY);
const initialTheme: Theme = storedTheme !== null && isTheme(storedTheme) ? storedTheme : DEFAULT_THEME;
const storedDark = readStored(DARK_CHOICE_KEY);
let state: ThemeState = {
	theme: initialTheme,
	resolvedTheme: resolve(initialTheme),
	darkChoice: isDarkPalette(initialTheme)
		? initialTheme
		: storedDark !== null && isDarkPalette(storedDark)
			? storedDark
			: "dark",
};
const listeners = new Set<() => void>();

function publish(next: Partial<ThemeState>) {
	state = { ...state, ...next };
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function readState() {
	return state;
}

export function setTheme(t: Theme) {
	try {
		localStorage.setItem(THEME_STORAGE_KEY, t);
		if (t === "dark" || isDarkPalette(t)) localStorage.setItem(DARK_CHOICE_KEY, t);
	} catch {
		/* Storage can be disabled in privacy modes; keep the in-memory theme. */
	}
	const resolvedTheme = resolve(t);
	applyTheme(resolvedTheme, isDarkPalette(t) ? t : null);
	publish({
		theme: t,
		resolvedTheme,
		...(t === "dark" || isDarkPalette(t) ? { darkChoice: t } : {}),
	});
}

/** Follows the OS appearance while the choice is `system`. Mount once near
 *  the root; `useTheme` works without it (the store is module-level). */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
	const { theme } = useSyncExternalStore(subscribe, readState, readState);

	useEffect(() => {
		if (theme !== "system") return;
		const mq = window.matchMedia("(prefers-color-scheme: dark)");
		const onChange = () => {
			const resolvedTheme = resolve("system");
			applyTheme(resolvedTheme, null);
			publish({ resolvedTheme });
		};
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, [theme]);

	return children;
}

export function useTheme() {
	const { theme, resolvedTheme, darkChoice } = useSyncExternalStore(subscribe, readState, readState);
	const toggle = () => setTheme(resolvedTheme === "dark" ? "light" : darkChoice);
	return { theme, resolvedTheme, setTheme, toggle };
}
