#!/usr/bin/env node
/*
 * UI-primitive ratchet (Kinema's AGENTS.md rule on UI primitives, which Kinema
 * follows): feature code composes components/ui and
 * components/kit instead of hand-rolling controls. This
 * counts raw <button>, <input>, <select> and <textarea> JSX elements (and
 * their Motion twins, <m.button> / <motion.button>) per file
 * in src outside the primitives and compares the counts with
 * scripts/ui-primitive-baseline.json. A file not in the baseline may have
 * none; a count that drops must be locked in with `--update` (which can only
 * lower counts). Never raise a baseline to pass.
 *
 * An element that genuinely can't be a primitive carries a comment on the
 * line above (or inside its opening tag) starting `primitive-exception:` and
 * giving the reason; it is not counted.
 *
 * Scope: src .tsx, minus components/ui, components/kit and tests.
 *
 * Usage:
 *   node scripts/lint-ui-primitives.mjs            check against baseline
 *   node scripts/lint-ui-primitives.mjs --update   lower baseline counts
 *   node scripts/lint-ui-primitives.mjs --list     every finding
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BASELINE_PATH = fileURLToPath(new URL("./ui-primitive-baseline.json", import.meta.url));
const RAW = new Set(["button", "input", "select", "textarea"]);
const EXEMPT = /^apps\/web\/src\/components\/(?:ui|kit)\//;
const EXCEPTION = /primitive-exception:\s*\S/;

function sources() {
	return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
		cwd: ROOT,
		encoding: "utf8",
	})
		.split("\0")
		.filter(
			(file) =>
				file.startsWith("apps/web/src/") &&
				file.endsWith(".tsx") &&
				!EXEMPT.test(file) &&
				!/(?:^|\/)__tests__\/|\.test\.tsx$/.test(file),
		)
		.sort();
}

/* A raw intrinsic (`<button>`) or its Motion twin (`<m.button>`,
   `<motion.button>`): animating a control doesn't make it a primitive. */
function rawTagName(node) {
	if (!ts.isJsxOpeningElement(node) && !ts.isJsxSelfClosingElement(node)) {
		return null;
	}
	/* `render={<m.button … />}` hands a primitive its element (Base UI's
	   render prop): the primitive owns the control, so it isn't raw. */
	const element = ts.isJsxOpeningElement(node) ? node.parent : node;
	const holder = element.parent;
	if (
		holder &&
		ts.isJsxExpression(holder) &&
		holder.parent &&
		ts.isJsxAttribute(holder.parent) &&
		holder.parent.name.getText() === "render"
	) {
		return null;
	}
	const tag = node.tagName;
	if (ts.isIdentifier(tag) && RAW.has(tag.text)) return tag.text;
	if (
		ts.isPropertyAccessExpression(tag) &&
		ts.isIdentifier(tag.expression) &&
		["m", "motion"].includes(tag.expression.text) &&
		RAW.has(tag.name.text)
	) {
		return `${tag.expression.text}.${tag.name.text}`;
	}
	return null;
}

function findings(file) {
	const text = readFileSync(`${ROOT}${file}`, "utf8");
	const lines = text.split("\n");
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
	const out = [];
	const visit = (node) => {
		const name = rawTagName(node);
		if (name) {
			const start = source.getLineAndCharacterOfPosition(node.getStart());
			const tag = text.slice(node.getStart(), node.getEnd());
			const above = lines.slice(Math.max(0, start.line - 2), start.line);
			if (!EXCEPTION.test(tag) && !above.some((l) => EXCEPTION.test(l))) {
				out.push({ file, line: start.line + 1, tag: name });
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return out;
}

const all = sources().flatMap(findings);
const actual = {};
for (const { file } of all) actual[file] = (actual[file] ?? 0) + 1;
const args = process.argv.slice(2);

if (args.includes("--list")) {
	for (const f of all) process.stdout.write(`${f.file}:${f.line} <${f.tag}>\n`);
	process.exit(0);
}

let baseline = { version: 1, files: {} };
try {
	baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
} catch {
	/* No baseline yet: every raw element counts as new. */
}
const allowed = baseline.files;
const raised = Object.entries(actual).filter(([file, count]) => count > (allowed[file] ?? 0));
const lowered = Object.entries(allowed).filter(([file, limit]) => (actual[file] ?? 0) < limit);
const total = Object.values(actual).reduce((a, b) => a + b, 0);

if (args.includes("--update")) {
	if (raised.length) {
		process.stderr.write(
			`lint:ui-primitives --update refuses to raise a baseline. Compose components/ui or components/kit instead:\n${raised.map(([f, c]) => `${f}: ${c} > ${allowed[f] ?? 0}`).join("\n")}\n`,
		);
		process.exit(1);
	}
	const files = Object.fromEntries(Object.entries(actual).sort(([a], [b]) => a.localeCompare(b)));
	writeFileSync(BASELINE_PATH, `${JSON.stringify({ version: 1, files }, null, "\t")}\n`);
	process.stdout.write(
		`lint:ui-primitives: baseline set (${total} raw elements in ${Object.keys(files).length} files)\n`,
	);
	process.exit(0);
}

if (raised.length) {
	process.stderr.write(
		`lint:ui-primitives failed (ARCHITECTURE.md, "Conventions"): raw <button>/<input>/<select>/<textarea> above baseline. Compose components/ui or components/kit, or add a variant to the primitive; a genuine exception needs a "primitive-exception: <reason>" comment. Never raise the baseline:\n${raised
			.map(([file, count]) => {
				const where = all
					.filter((f) => f.file === file)
					.map((f) => `    ${f.file}:${f.line} <${f.tag}>`)
					.join("\n");
				return `${file}: ${count} > baseline ${allowed[file] ?? 0}${allowed[file] ? "" : " (new)"}\n${where}`;
			})
			.join("\n")}\n`,
	);
	process.exit(1);
}
if (lowered.length) {
	process.stderr.write(
		`lint:ui-primitives: counts fell below baseline; lock it in with \`pnpm lint:ui-primitives --update\`:\n${lowered.map(([f, l]) => `${f}: ${actual[f] ?? 0} < baseline ${l}`).join("\n")}\n`,
	);
	process.exit(1);
}
process.stdout.write(
	`lint:ui-primitives: ok (${total} raw elements in ${Object.keys(actual).length} files, at or under baseline)\n`,
);
