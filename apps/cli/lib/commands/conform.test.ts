import { describe, expect, it } from "bun:test";
import { joinPages } from "./conform.ts";

describe("joinPages", () => {
	it("keeps one CSV header", () => {
		const a = '"video_id","title"\r\n"v1","A"\r\n';
		const b = '"video_id","title"\r\n"v2","B"\r\n';
		expect(joinPages("csv", [a, b])).toBe('"video_id","title"\r\n"v1","A"\r\n"v2","B"\r\n');
	});

	it("keeps one ALE heading and column line", () => {
		const head = "Heading\nFIELD_DELIM\tTABS\nFPS\t25\n\nColumn\nName\tTracks\n\nData\n";
		expect(joinPages("ale", [`${head}C1\tVA1A2\n`, `${head}C2\tVA1A2\n`])).toBe(
			`${head}C1\tVA1A2\nC2\tVA1A2\n`,
		);
	});
});
