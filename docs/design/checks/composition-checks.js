// Composition checks for docs/design/principles.md. Paste into a page or
// run with `agent-browser eval "$(cat docs/design/checks/composition-checks.js)"`.
// Returns a JSON string: { url, viewport, failures: [...], facts: {...} }.
// It reads the DOM only; it never clicks, plays or changes anything.
(() => {
	const visible = (el) => {
		const r = el.getBoundingClientRect();
		const s = getComputedStyle(el);
		return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
	};
	const inDialog = (el) => el.closest('[role="dialog"],[role="alertdialog"]') !== null;
	const failures = [];
	const facts = {};

	// 1. One primary action per view (outside dialogs).
	const primaries = [...document.querySelectorAll(".surface-button-primary")].filter(
		(el) => visible(el) && !inDialog(el) && !el.disabled,
	);
	facts.primaryKeys = primaries.map((el) => el.getAttribute("aria-label") || el.textContent.trim());
	if (primaries.length > 1) failures.push(`principle 1: ${primaries.length} primary keys visible`);

	// 2. Name once: the h1 / last crumb text appears once among headings and titles.
	const title = document.querySelector("h1, [data-page-title]");
	if (title) {
		const text = title.textContent.trim();
		const rect = title.getBoundingClientRect();
		facts.title = text;
		facts.titleWidth = Math.round(rect.width);
		if (rect.width < 1) failures.push(`principle 14: page title “${text}” has zero width`);
		const repeats = [
			...document.querySelectorAll("h1,h2,h3,[data-slot=breadcrumb] a,[data-slot=breadcrumb] span"),
		].filter((el) => visible(el) && el !== title && el.textContent.trim() === text);
		if (repeats.length > 0) failures.push(`principle 2: title “${text}” repeated ${repeats.length}×`);
	}

	// 3. One control per job on a player page: one seek slider, no Mux chrome.
	const sliders = [...document.querySelectorAll('[role="slider"]')].filter(visible);
	const mux = document.querySelector("mux-player");
	if (mux) {
		// Mux Player hides all of its chrome only when --controls is none.
		const muxChromeShown = getComputedStyle(mux).getPropertyValue("--controls").trim() !== "none";
		facts.muxChrome = muxChromeShown;
		if (muxChromeShown) failures.push("principle 3: Mux's own control bar is rendered");
		const seek = sliders.filter((el) =>
			/seek|timeline|playhead|position/i.test(el.getAttribute("aria-label") || ""),
		);
		facts.seekSliders = seek.length;
		if (seek.length !== 1) failures.push(`principle 3: ${seek.length} labelled seek sliders (want 1)`);
		const clocks = [...document.querySelectorAll("[data-playhead-timecode]")].filter(visible);
		facts.clocks = clocks.length;
		if (clocks.length !== 1)
			failures.push(`principle 3: ${clocks.length} playhead clocks marked [data-playhead-timecode] (want 1)`);
	}

	// 3. Page-level jobs that must have one visible control each (row
	// actions in lists are exempt by construction: they're named per row).
	// The sidebar is global chrome, so its keys don't count against a page's.
	const keys = [...document.querySelectorAll("button, a[role=button], a[href]")].filter(
		(el) => visible(el) && !inDialog(el) && !el.closest("[aria-label=Sidebar]"),
	);
	const JOBS = {
		Upload: /^upload\b/i,
		Download: /^download\b/i,
		Comment: /^comment(\b|$)(?! actions)/i,
		"Play/pause": /^(play|pause)\b/i,
		"Full screen": /full ?screen/i,
		"New folder": /^new folder$/i,
		Mute: /^(mute|unmute)\b/i,
	};
	const dupes = [];
	for (const [job, re] of Object.entries(JOBS)) {
		const hits = keys.filter((el) => re.test((el.getAttribute("aria-label") || el.textContent).trim()));
		if (hits.length > 1) dupes.push(`${job} ×${hits.length}`);
	}
	facts.duplicateKeys = dupes;
	if (dupes.length) failures.push(`principle 3: duplicate keys: ${dupes.join(", ")}`);

	// 14. No horizontal overflow; tap targets on phones.
	const vw = window.innerWidth;
	const sw = document.scrollingElement.scrollWidth;
	facts.viewport = `${vw}×${window.innerHeight}`;
	if (sw > vw) failures.push(`principle 14: page is ${sw}px wide in a ${vw}px viewport`);
	const overflowing = [...document.querySelectorAll("body *")].filter((el) => {
		if (!visible(el)) return false;
		const r = el.getBoundingClientRect();
		return (
			r.right > vw + 1 &&
			getComputedStyle(el).position !== "fixed" &&
			!el.closest("[data-scroll-x],[style*=overflow]")
		);
	});
	if (overflowing.length)
		facts.offscreenElements = overflowing.slice(0, 5).map((el) => el.textContent.trim().slice(0, 40));
	if (vw < 768) {
		const small = keys.filter((el) => {
			const r = el.getBoundingClientRect();
			return r.width < 40 && r.height < 40 && !el.closest("[data-touch-exempt]");
		});
		facts.smallTapTargets = small.length;
	}

	// 4. Anatomy: a 48px header at the top of the panel.
	const main = document.getElementById("main-content");
	const header = main?.querySelector("[data-page-header]");
	facts.pageHeader = header ? Math.round(header.getBoundingClientRect().height) : null;
	if (main && !header) failures.push("principle 4: no [data-page-header] in the panel");
	else if (header && Math.round(header.getBoundingClientRect().height) !== 48)
		failures.push(`principle 4: header is ${Math.round(header.getBoundingClientRect().height)}px (want 48)`);

	return JSON.stringify({ url: location.pathname, failures, facts }, null, 1);
})();
