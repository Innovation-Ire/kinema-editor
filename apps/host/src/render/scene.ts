import variant from "@jitl/quickjs-singlefile-cjs-release-sync";
import {
	DefaultIntrinsics,
	newQuickJSWASMModuleFromVariant,
	shouldInterruptAfterDeadline,
} from "quickjs-emscripten-core";
import { drawScene } from "./drawing.ts";

export class SceneError extends Error {}

let engine: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;
export async function sceneSvg(program: string, frame: number, frames: number, fps: number) {
	if (
		!Number.isSafeInteger(frame) ||
		frame < 0 ||
		!Number.isSafeInteger(frames) ||
		frame >= frames ||
		!Number.isFinite(fps) ||
		fps <= 0 ||
		program.length > 32000
	)
		throw new SceneError("Invalid program or frame range");
	engine ??= newQuickJSWASMModuleFromVariant(variant);
	const vm = (await engine).newContext({
		intrinsics: {
			...DefaultIntrinsics,
			Date: false,
			Proxy: false,
			Promise: false,
			TypedArrays: false,
			RegExp: false,
		},
	});
	try {
		vm.runtime.setMemoryLimit(12 * 1024 * 1024);
		vm.runtime.setMaxStackSize(256 * 1024);
		vm.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 150));
		const result = vm.evalCode(
			`"use strict";
 delete globalThis.eval;
 delete globalThis.Function;
 let seed=1;
 Math.random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
 JSON.stringify((function(frame,frames,fps,t,seconds){
 ${program}
 })(${frame},${frames},${fps},${frame / Math.max(1, frames - 1)},${frame / fps}));`,
			"animation.js",
			{ type: "global" },
		);
		if (result.error) {
			result.error.dispose();
			throw new SceneError(
				`Animation failed at frame ${frame}. Check JavaScript syntax, variables, memory and loop termination.`,
			);
		}
		try {
			if (vm.typeof(result.value) !== "string") throw new SceneError("Return an array of drawing commands.");
			const json = vm.getString(result.value);
			if (json.length > 512000) throw new SceneError("Simplify this frame's geometry.");
			try {
				return drawScene(JSON.parse(json));
			} catch (error) {
				throw new SceneError(
					`Frame ${frame}: ${error instanceof Error ? error.message.slice(0, 200) : "Invalid drawing"}`,
				);
			}
		} finally {
			result.value.dispose();
		}
	} finally {
		vm.dispose();
	}
}
