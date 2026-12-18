import assert from "node:assert/strict";
import { test } from "node:test";
import type { SequenceDocument } from "../../../../shared/editor/schema.ts";
import { applyGraphicMotion } from "./motion.ts";

type Layer = NonNullable<SequenceDocument["graphics"]>[number];
const render = (motion: Layer["motion"], local: number, duration = 24, fps = 24) =>
	applyGraphicMotion(
		"art",
		{ motion, startFrame: 7, endFrame: 7 + duration, elements: [] },
		320,
		180,
		7 + local,
		fps,
	);

test("built-in trajectories retain baseline frame counts, easing, direction and readable holds", () => {
	assert.equal(render("fade", 0), '<g opacity="0" transform="translate(0 0)">art</g>');
	assert.equal(render("fade", 3), '<g opacity="0.5" transform="translate(0 0)">art</g>');
	assert.equal(render("fade", 6), '<g opacity="1" transform="translate(0 0)">art</g>');
	assert.equal(render("fade", 23), `<g opacity="${1 / 6}" transform="translate(0 0)">art</g>`);
	assert.match(render("slide", 3), /translate\(-4 0\)/);
	assert.match(render("rise", 3), /translate\(0 2.25\)/);
	for (const frame of [0, 12, 23]) {
		assert.ok(render("drift", frame).includes(`scale(${1 / (1 - (0.08 * (frame + 1)) / 23)})`));
		const angle = Number(render("orbit", frame).match(/rotate\(([\d.]+) 160 90\)/)?.[1]);
		assert.ok(Math.abs(angle - (90 * frame) / 23) < 1e-10);
	}
	assert.ok(render("reveal", 6).includes(`x2="${320 * 1.005 * 0.75}"`));
	assert.equal(render("reveal", 12), "art");
	for (const motion of ["still", "fade", "rise", "slide", "drift", "reveal", "orbit"] as const) {
		assert.equal(render(motion, -1), "");
		assert.equal(render(motion, 24), "");
		assert.equal(render(motion, 0, 1, 30000 / 1001), "art");
		assert.ok(!render(motion, 0, 2, 30000 / 1001).includes("NaN"));
		assert.ok(!render(motion, 1, 2, 30000 / 1001).includes("Infinity"));
		assert.equal(render(motion, 2, 2, 30000 / 1001), "");
	}
});
