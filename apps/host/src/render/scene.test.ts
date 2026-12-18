import { expect, it } from "vitest";
import { SceneError, sceneSvg } from "./scene.ts";

it("replays isolated procedural geometry deterministically and advances local time", async () => {
	const code = `if (typeof process!=='undefined'||typeof require!=='undefined'||typeof fetch!=='undefined'||typeof Date!=='undefined'||typeof globalThis.prior!=='undefined') throw Error();
globalThis.prior=frame;
return [['mesh',[[0,0,0],[200,100,0],[100,200,100*t]],[[0,1,2]],'#ffaa22'],['circle',seconds*100,frames,fps*Math.random(),'#ffffff']]`;
	const first = await sceneSvg(code, 0, 25, 24);
	const last = await sceneSvg(code, 24, 25, 24);
	expect(first).toContain("<polygon");
	expect(first).not.toEqual(last);
	expect(last).toContain('cx="100"');
	expect(await sceneSvg(code, 0, 25, 24)).toEqual(first);
});
it("interrupts runaway programs, rejects markup and recovers for the next preview", async () => {
	for (const program of [
		"for(;;){}",
		"return process.env",
		'return [["path","<script/>","none"]]',
		'return "raw SVG"',
		"return Array(10000000).fill(1)",
	]) {
		await expect(sceneSvg(program, 0, 12, 24)).rejects.toBeInstanceOf(SceneError);
	}
	expect(await sceneSvg("return []", 0, 12, 24)).toBe("");
});
