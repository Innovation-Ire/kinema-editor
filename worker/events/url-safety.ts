// SSRF guard for webhook URLs, by hostname rules only.
//
// Limitation: Workers can't resolve DNS before fetch(), so a public hostname
// that resolves (or is later rebound) to a private address passes this check.
// That residual risk is small on Workers: subrequests leave from Cloudflare's
// edge, which can't reach a private network, RFC 1918 or loopback ranges.
// Deliveries also refuse redirects (redirect: "manual"), so an allowed host
// can't bounce the POST somewhere else.

export type UrlCheck = { ok: true; url: string } | { ok: false; reason: string };

/** TLDs and suffixes that never point at the public internet. */
const BLOCKED_SUFFIXES = [
	"localhost",
	"local",
	"localdomain",
	"internal",
	"intranet",
	"lan",
	"home",
	"corp",
	"home.arpa",
	"test",
	"invalid",
	"example",
	"onion",
	// Wildcard DNS services that map names to any IP (127.0.0.1.nip.io).
	"nip.io",
	"sslip.io",
	"xip.io",
	"localtest.me",
	"lvh.me",
	"vcap.me",
];

function hasBlockedSuffix(host: string): boolean {
	return BLOCKED_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function parseIpv4(host: string): number[] | null {
	const parts = host.split(".");
	if (parts.length !== 4) return null;
	const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
	return octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255) ? octets : null;
}

/** Private, loopback, link-local, shared, reserved, documentation and multicast IPv4 ranges. */
export function isNonPublicIpv4(octets: readonly number[]): boolean {
	const [a = 0, b = 0, c = 0] = octets;
	return (
		a === 0 || // "this network"
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) || // CGNAT
		(a === 169 && b === 254) || // link-local, cloud metadata
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 0 && (c === 0 || c === 2)) ||
		(a === 192 && b === 88 && c === 99) || // 6to4 relay
		(a === 192 && b === 168) ||
		(a === 198 && (b === 18 || b === 19)) || // benchmarking
		(a === 198 && b === 51 && c === 100) ||
		(a === 203 && b === 0 && c === 113) ||
		a >= 224 // multicast, reserved, broadcast
	);
}

/** "[2001:db8::1]" -> eight 16-bit groups, or null if not an IPv6 literal. */
function parseIpv6(host: string): number[] | null {
	if (!host.startsWith("[") || !host.endsWith("]")) return null;
	let text = host.slice(1, -1).toLowerCase();
	const zone = text.indexOf("%");
	if (zone !== -1) text = text.slice(0, zone);
	// A trailing dotted IPv4 (::ffff:1.2.3.4) becomes two groups.
	const v4Match = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
	if (v4Match) {
		const v4 = parseIpv4(v4Match[2] ?? "");
		if (!v4) return null;
		const [a = 0, b = 0, c = 0, d = 0] = v4;
		text = `${v4Match[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = 8 - head.length - tail.length;
	if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
	const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail].map((g) =>
		/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN,
	);
	return groups.length === 8 && groups.every((g) => Number.isInteger(g)) ? groups : null;
}

export function isNonPublicIpv6(groups: readonly number[]): boolean {
	const [g0 = 0, g1 = 0, , , , g5 = 0, g6 = 0, g7 = 0] = groups;
	const allZeroUntil = (n: number) => groups.slice(0, n).every((g) => g === 0);
	if (allZeroUntil(7) && (g7 === 0 || g7 === 1)) return true; // :: and ::1
	const embeddedV4 = [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
	if (allZeroUntil(5) && g5 === 0xffff) return isNonPublicIpv4(embeddedV4); // IPv4-mapped
	if (allZeroUntil(6)) return isNonPublicIpv4(embeddedV4); // IPv4-compatible (deprecated)
	if (g0 === 0x64 && g1 === 0xff9b) return isNonPublicIpv4(embeddedV4); // NAT64
	if ((g0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
	if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
	if ((g0 & 0xffc0) === 0xfec0) return true; // site-local (deprecated)
	if ((g0 & 0xff00) === 0xff00) return true; // multicast
	if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
	if (g0 === 0x2002) return true; // 6to4 can embed any IPv4
	return false;
}

/**
 * Accepts only https URLs to public hosts. `selfHost` (the Worker's own
 * hostname) is refused too, so a webhook can't call Kinema itself.
 */
export function checkWebhookUrl(raw: string, selfHost?: string): UrlCheck {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { ok: false, reason: "The URL is not valid." };
	}
	if (url.protocol !== "https:") return { ok: false, reason: "Webhook URLs must use https." };
	if (url.username || url.password) return { ok: false, reason: "Webhook URLs can't contain credentials." };
	// WHATWG parsing already lowercases and normalizes 0x7f.1, 2130706433 etc. to dotted IPv4.
	const host = url.hostname.replace(/\.$/, "");
	if (!host) return { ok: false, reason: "The URL has no host." };

	const v4 = parseIpv4(host);
	if (v4) {
		return isNonPublicIpv4(v4)
			? { ok: false, reason: "Webhook URLs can't point at private, loopback or link-local addresses." }
			: { ok: true, url: url.toString() };
	}
	if (host.startsWith("[")) {
		const v6 = parseIpv6(host);
		if (!v6 || isNonPublicIpv6(v6)) {
			return { ok: false, reason: "Webhook URLs can't point at private, loopback or link-local addresses." };
		}
		return { ok: true, url: url.toString() };
	}
	if (!host.includes(".")) return { ok: false, reason: "Webhook URLs need a fully qualified host name." };
	if (hasBlockedSuffix(host)) return { ok: false, reason: "Webhook URLs must point at a public host." };
	if (selfHost && host === selfHost.toLowerCase().replace(/\.$/, "")) {
		return { ok: false, reason: "Webhook URLs can't point at Kinema itself." };
	}
	return { ok: true, url: url.toString() };
}
