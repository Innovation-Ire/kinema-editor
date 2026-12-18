import { lookup as dnsLookup } from "node:dns";
import { request } from "node:https";
import { isIP } from "node:net";
import { checkWebhookUrl } from "../../../worker/events/url-safety.ts";
import { MusicError, publicUrl } from "./openverse.ts";

// Pin a validated IPv4 DNS answer to the actual connection; URL-only checks cannot stop DNS rebinding.
export function publicLookup(resolve: typeof dnsLookup = dnsLookup): typeof dnsLookup {
	return ((
		hostname: string,
		_options: unknown,
		callback: (error: Error | null, address?: string, family?: number) => void,
	) => {
		resolve(hostname, { all: true, family: 4 }, (error, addresses) => {
			if (error) return callback(error);
			const first = addresses[0];
			if (
				!first ||
				addresses.some(({ address }) => isIP(address) !== 4 || !checkWebhookUrl(`https://${address}/`).ok)
			)
				return callback(
					new MusicError("invalid_music_url", "Music host resolved to a non-public address.", 400),
				);
			callback(null, first.address, 4);
		});
	}) as typeof dnsLookup;
}
export type AudioResponse = {
	status: number;
	headers: Headers;
	body: AsyncIterable<Uint8Array>;
	cancel(): void;
};
export type AudioRequest = (url: string, signal: AbortSignal) => Promise<AudioResponse>;
export const requestPublicAudio: AudioRequest = async (raw, signal) => {
	const url = new URL(publicUrl(raw));
	if (isIP(url.hostname.replace(/^\[|\]$/g, "")))
		throw new MusicError("invalid_music_url", "Music downloads require a public DNS hostname.", 400);
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const req = request(
			url.href,
			{
				method: "GET",
				lookup: publicLookup(),
				family: 4,
				agent: false,
				signal,
				headers: {
					accept: "audio/*,application/octet-stream",
					"accept-encoding": "identity",
					"user-agent": "Kinema-Music/1.0",
				},
			},
			(res) => {
				const headers = new Headers();
				for (const [name, value] of Object.entries(res.headers)) {
					if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
				}
				resolve({ status: res.statusCode ?? 502, headers, body: res, cancel: () => res.destroy() });
			},
		);
		req.on("error", reject);
		req.end();
	});
};
