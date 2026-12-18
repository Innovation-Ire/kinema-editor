import assert from "node:assert/strict";
import type { lookup } from "node:dns";
import { test } from "node:test";
import { publicLookup, requestPublicAudio } from "./transport.ts";

function resolved(addresses: string[]) {
	const resolver = ((
		_host: string,
		options: unknown,
		callback: (error: null, entries: { address: string; family: number }[]) => void,
	) => {
		assert.deepEqual(options, { all: true, family: 4 });
		callback(
			null,
			addresses.map((address) => ({ address, family: 4 })),
		);
	}) as typeof lookup;
	return new Promise<string>((resolve, reject) => {
		publicLookup(resolver)("audio.example.org", { family: 4 }, (error, address, family) => {
			if (error) reject(error);
			else {
				assert.equal(family, 4);
				resolve(address);
			}
		});
	});
}
test("DNS lookup pins a checked public address and rejects all mixed/private answers", async () => {
	assert.equal(await resolved(["93.184.215.14", "1.1.1.1"]), "93.184.215.14");
	for (const addresses of [
		[],
		["127.0.0.1"],
		["10.0.0.1"],
		["169.254.169.254"],
		["100.64.0.1"],
		["192.168.0.1"],
		["93.184.215.14", "172.16.0.1"],
	])
		await assert.rejects(resolved(addresses), { code: "invalid_music_url" });
});
test("raw IPs, credentials, nonstandard ports, private and HTTP targets are refused before networking", async () => {
	for (const url of [
		"https://1.1.1.1/a",
		"https://[::1]/a",
		"https://127.0.0.1/a",
		"https://foo.local/a",
		"http://audio.example.org/a",
		"https://u:p@audio.example.org/a",
		"https://audio.example.org:9000/a",
	])
		await assert.rejects(requestPublicAudio(url, new AbortController().signal), {
			code: "invalid_music_url",
		});
});
