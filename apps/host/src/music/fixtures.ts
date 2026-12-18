// Synthetic metadata and audio headers for injected-network tests; no third-party media.
export const musicFixture = {
	id: "b9f19ca2-78ad-4c62-b4af-221d58a61ac5",
	title: "Test music",
	creator: "Fixture creator",
	creator_url: "https://audio.example.org/creator",
	url: "https://audio.example.org/test.mp3",
	foreign_landing_url: "https://audio.example.org/test",
	license: "cc0",
	license_version: "1.0",
	license_url: "https://creativecommons.org/publicdomain/zero/1.0/",
	provider: "fixture",
	source: "fixture",
	category: "music",
	filetype: "mp3",
	duration: 60_000,
	mature: false,
};
export const audioFixture = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(64)]);
