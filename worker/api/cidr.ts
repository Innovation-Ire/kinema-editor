// IPv4/IPv6 addresses and CIDR ranges, for an API key's `allowedIps`.
// IPv4-mapped IPv6 addresses (::ffff:1.2.3.4) are treated as IPv4, so a key
// limited to 1.2.3.0/24 accepts them however the edge reports the address.

export type IpAddress = { family: 4 | 6; bytes: Uint8Array };
export type Cidr = { family: 4 | 6; bytes: Uint8Array; prefix: number };

function parseIpv4(value: string): Uint8Array | null {
	const parts = value.split(".");
	if (parts.length !== 4) return null;
	const bytes = new Uint8Array(4);
	for (let i = 0; i < 4; i++) {
		const part = parts[i] ?? "";
		if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0"))) return null;
		const n = Number(part);
		if (n > 255) return null;
		bytes[i] = n;
	}
	return bytes;
}

function parseIpv6(value: string): Uint8Array | null {
	if (value.includes("%")) return null; // zone ids never come from the edge
	const halves = value.split("::");
	if (halves.length > 2) return null;
	const words = (half: string): number[] | null => {
		if (half === "") return [];
		const out: number[] = [];
		const groups = half.split(":");
		for (let i = 0; i < groups.length; i++) {
			const group = groups[i] ?? "";
			if (i === groups.length - 1 && group.includes(".")) {
				const v4 = parseIpv4(group);
				if (!v4) return null;
				out.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
				continue;
			}
			if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
			out.push(Number.parseInt(group, 16));
		}
		return out;
	};
	const head = words(halves[0] ?? "");
	const tail = halves.length === 2 ? words(halves[1] ?? "") : [];
	if (!head || !tail) return null;
	let all: number[];
	if (halves.length === 2) {
		const missing = 8 - head.length - tail.length;
		if (missing < 1) return null;
		all = [...head, ...new Array<number>(missing).fill(0), ...tail];
	} else {
		all = head;
	}
	if (all.length !== 8) return null;
	const bytes = new Uint8Array(16);
	all.forEach((word, i) => {
		bytes[i * 2] = word >> 8;
		bytes[i * 2 + 1] = word & 0xff;
	});
	return bytes;
}

function isV4Mapped(bytes: Uint8Array): boolean {
	for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
	return bytes[10] === 0xff && bytes[11] === 0xff;
}

/** Parses an IPv4 or IPv6 address; null if it isn't one. */
export function parseIp(value: string): IpAddress | null {
	const trimmed = value.trim();
	if (trimmed.includes(":")) {
		const bytes = parseIpv6(trimmed);
		if (!bytes) return null;
		return isV4Mapped(bytes) ? { family: 4, bytes: bytes.slice(12) } : { family: 6, bytes };
	}
	const bytes = parseIpv4(trimmed);
	return bytes ? { family: 4, bytes } : null;
}

/** "10.0.0.0/8", "2001:db8::/32", or a bare address (a single host). Null if invalid. */
export function parseCidr(value: string): Cidr | null {
	const [address = "", prefixText, extra] = value.trim().split("/");
	if (extra !== undefined) return null;
	const trimmedAddress = address.trim();
	const isMapped = trimmedAddress.includes(":") && parseIp(trimmedAddress)?.family === 4;
	const ip = parseIp(trimmedAddress);
	if (!ip) return null;
	const max = ip.family === 4 ? 32 : 128;
	let prefix = max;
	if (prefixText !== undefined) {
		if (!/^\d{1,3}$/.test(prefixText)) return null;
		prefix = Number(prefixText);
		// A mapped address with an IPv6 prefix (::ffff:10.0.0.0/104) becomes the IPv4 prefix.
		if (isMapped) {
			if (prefix < 96 || prefix > 128) return null;
			prefix -= 96;
		}
		if (prefix > max) return null;
	}
	return { family: ip.family, bytes: ip.bytes, prefix };
}

function prefixMatches(a: Uint8Array, b: Uint8Array, prefix: number): boolean {
	const fullBytes = Math.floor(prefix / 8);
	for (let i = 0; i < fullBytes; i++) if (a[i] !== b[i]) return false;
	const rest = prefix % 8;
	if (rest === 0) return true;
	const mask = (0xff << (8 - rest)) & 0xff;
	return ((a[fullBytes] ?? 0) & mask) === ((b[fullBytes] ?? 0) & mask);
}

export function ipInCidr(ip: IpAddress, cidr: Cidr): boolean {
	return ip.family === cidr.family && prefixMatches(ip.bytes, cidr.bytes, cidr.prefix);
}

/** True when the address string is inside any of the CIDR strings. Invalid entries match nothing. */
export function ipAllowed(address: string, cidrs: readonly string[]): boolean {
	const ip = parseIp(address);
	if (!ip) return false;
	return cidrs.some((entry) => {
		const cidr = parseCidr(entry);
		return cidr !== null && ipInCidr(ip, cidr);
	});
}

/** Is every address in `inner` also in `outer`? */
export function cidrWithin(inner: Cidr, outer: Cidr): boolean {
	return (
		inner.family === outer.family &&
		inner.prefix >= outer.prefix &&
		prefixMatches(inner.bytes, outer.bytes, outer.prefix)
	);
}
