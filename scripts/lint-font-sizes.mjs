import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const MANIFEST_PATH = fileURLToPath(new URL("./font-size-exceptions.json", import.meta.url));
const SOURCE_PREFIX = "apps/web/src/";
/* The type system's own definitions: the scale tokens and the @font-face
   declarations (whose weight ranges are the variable fonts' axes). */
const CENTRAL_SCALE_FILES = new Set(["apps/web/src/styles/tokens.css", "apps/web/src/styles/fonts.css"]);
/* Kinema's type system.
   The type scale is eight roles (see docs/design/typography.md): text-micro, mini,
   small, regular, large, title3, title2, title1 in class names, and
   var(--type-<role>) in CSS. Weights are 400, 500 and 600 only. Anything
   else is a finding unless an exception group in font-size-exceptions.json
   owns the file. */
const RAW_CLASS =
	/\b(?:[a-z][\w-]*:)*text-(?:xs|sm|base|lg|xl|[2-9]xl|\[(?:\d+(?:\.\d+)?)(?:px|rem|em)\]|\[length:[^\]]*\]|\(length:[^\s"'`]*\))(?![\w-])/g;
const LEGACY_CLASS =
	/\b(?:[a-z][\w-]*:)*text-(?:meta|body|title|(?:kit|viz|mobile|automation)-[a-z]+)(?![\w-])/g;
const WEIGHT_CLASS =
	/\b(?:[a-z][\w-]*:)*font-(?:thin|extralight|light|bold|extrabold|black|\[\d+\])(?![\w-])/g;
const RAW_SIZE = /^(?:\d+(?:\.\d+)?)(?:px|rem|em)?$/;
const ROLE_SIZE = /^(?:var\(--type-(?:micro|mini|small|regular|large|title[123])\)|inherit)$/;
const ALLOWED_WEIGHT = /^(?:400|500|600|normal|inherit)$/;
const CLASS_RULES = [
	["tailwind-class", RAW_CLASS],
	["legacy-scale", LEGACY_CLASS],
	["font-weight", WEIGHT_CLASS],
];

function trackedSourceFiles() {
	return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
		cwd: ROOT,
		encoding: "utf8",
	})
		.split("\0")
		.filter(
			(file) =>
				file.startsWith(SOURCE_PREFIX) &&
				/\.(?:css|tsx?)$/.test(file) &&
				!/(?:^|\/)__tests__(?:\/|$)|\.test\.[^.]+$/.test(file) &&
				!CENTRAL_SCALE_FILES.has(file),
		)
		.sort();
}

function normalize(value) {
	return value.replace(/\s+/g, " ").trim();
}

function rawClassOccurrences(file, sourceFile) {
	const occurrences = [];
	const visit = (node) => {
		if (
			ts.isStringLiteral(node) ||
			ts.isNoSubstitutionTemplateLiteral(node) ||
			ts.isTemplateHead(node) ||
			ts.isTemplateMiddle(node) ||
			ts.isTemplateTail(node)
		) {
			const context = normalize(node.getText(sourceFile));
			for (const [kind, pattern] of CLASS_RULES) {
				for (const match of node.text.matchAll(pattern)) {
					const position = node.getStart(sourceFile) + (match.index ?? 0);
					const { line, character } = sourceFile.getLineAndCharacterOfPosition(position);
					occurrences.push({
						file,
						kind,
						value: match[0],
						context,
						location: `${file}:${line + 1}:${character + 1}`,
					});
				}
			}
		}

		if (ts.isPropertyAssignment(node)) {
			const name = node.name;
			const isFontSize =
				(ts.isIdentifier(name) && name.text === "fontSize") ||
				(ts.isStringLiteral(name) && name.text === "fontSize");
			if (isFontSize) {
				const initializer = node.initializer;
				const rawValue = ts.isNumericLiteral(initializer)
					? initializer.text
					: ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)
						? initializer.text
						: null;
				if (rawValue !== null && RAW_SIZE.test(rawValue)) {
					const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
					occurrences.push({
						file,
						kind: "fontSize-property",
						value: rawValue,
						context: normalize(node.getText(sourceFile)),
						location: `${file}:${line + 1}:${character + 1}`,
					});
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return occurrences;
}

function cssOccurrences(file, sourceText) {
	const occurrences = [];
	const withoutComments = sourceText.replace(/\/\*[\s\S]*?\*\//g, (comment) =>
		comment.replace(/[^\n]/g, " "),
	);
	const pattern = /font-(size|weight)\s*:\s*([^;}]+)/g;
	for (const match of withoutComments.matchAll(pattern)) {
		const value = normalize(match[2] ?? "");
		const allowed = match[1] === "size" ? ROLE_SIZE : ALLOWED_WEIGHT;
		if (allowed.test(value)) continue;
		const offset = match.index ?? 0;
		const before = sourceText.slice(0, offset);
		const line = before.split("\n").length;
		const lineStart = before.lastIndexOf("\n") + 1;
		occurrences.push({
			file,
			kind: match[1] === "size" ? "css-declaration" : "css-weight",
			value,
			context: normalize(match[0]),
			location: `${file}:${line}:${offset - lineStart + 1}`,
		});
	}
	return occurrences;
}

function scanSource(file, sourceText) {
	if (file.endsWith(".css")) return cssOccurrences(file, sourceText);
	const sourceFile = ts.createSourceFile(
		file,
		sourceText,
		ts.ScriptTarget.Latest,
		true,
		file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	return rawClassOccurrences(file, sourceFile);
}

function addFingerprints(occurrences) {
	const duplicateCounts = new Map();
	return occurrences.map((occurrence) => {
		const identity = [occurrence.file, occurrence.kind, occurrence.value, occurrence.context].join("\0");
		const ordinal = (duplicateCounts.get(identity) ?? 0) + 1;
		duplicateCounts.set(identity, ordinal);
		return {
			...occurrence,
			fingerprint: createHash("sha256").update(`${identity}\0${ordinal}`).digest("hex"),
		};
	});
}

function verifyDetector() {
	const fixture = `
		// text-xl and fontSize: 88 are comments, not UI.
		type Label = "text-sm";
		const classes = "sm:text-2xl text-[10.5px] text-left text-micro";
		const legacy = "text-kit-hint md:text-body text-[length:calc(1em*0.9)]";
		const weights = "font-bold font-[350] font-medium";
		const style = { fontSize: 11, other: "fontSize: 17" };
		const semantic = { fontSize: "var(--type-micro)" };
	`;
	const findings = scanSource("fixture.tsx", fixture);
	assert.deepEqual(
		findings.map(({ kind, value }) => [kind, value]),
		[
			["tailwind-class", "text-sm"],
			["tailwind-class", "sm:text-2xl"],
			["tailwind-class", "text-[10.5px]"],
			["tailwind-class", "text-[length:calc(1em*0.9)]"],
			["legacy-scale", "text-kit-hint"],
			["legacy-scale", "md:text-body"],
			["font-weight", "font-bold"],
			["font-weight", "font-[350]"],
			["fontSize-property", "11"],
		],
		"detector must inspect string and style nodes while ignoring comments",
	);
	assert.deepEqual(
		scanSource(
			"fixture.css",
			"/* font-size: 80px */ .x { font-size: 11.5px; } .y { font-size: calc(var(--type-regular) * 2); font-weight: 700; } .z { font-size: var(--type-mini); font-weight: 500; }",
		).map(({ kind, value }) => [kind, value]),
		[
			["css-declaration", "11.5px"],
			["css-declaration", "calc(var(--type-regular) * 2)"],
			["css-weight", "700"],
		],
		"CSS detector must ignore comments and allow only role sizes and 400/500/600",
	);
}

verifyDetector();

const findings = addFingerprints(
	trackedSourceFiles().flatMap((file) =>
		scanSource(file, readFileSync(fileURLToPath(new URL(file, `file://${ROOT}`)), "utf8")),
	),
);
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
assert.equal(manifest.version, 1, "font-size exception manifest version must be 1");

const groupByFile = new Map();
for (const group of manifest.groups) {
	assert.match(group.id, /^[a-z][a-z0-9-]+$/, `invalid group id: ${group.id}`);
	assert.ok(group.rationale, `${group.id} must document a rationale`);
	assert.ok(group.owner, `${group.id} must document an owner`);
	assert.ok(group.designSource, `${group.id} must document its design source`);
	assert.match(group.reviewAfter, /^\d{4}-\d{2}-\d{2}$/, `${group.id} needs reviewAfter`);
	assert.ok(
		Date.parse(`${group.reviewAfter}T23:59:59Z`) >= Date.now(),
		`${group.id} expired on ${group.reviewAfter}`,
	);
	for (const file of group.files) {
		assert.ok(!groupByFile.has(file), `${file} belongs to multiple exception groups`);
		groupByFile.set(file, group);
	}
}

const unclassified = findings.filter(({ file }) => !groupByFile.has(file));
const grouped = new Map(manifest.groups.map((group) => [group.id, []]));
for (const finding of findings) {
	const group = groupByFile.get(finding.file);
	if (group) grouped.get(group.id).push(finding);
}

function digest(entries) {
	return createHash("sha256")
		.update(
			entries
				.map(({ fingerprint }) => fingerprint)
				.sort()
				.join("\n"),
		)
		.digest("hex");
}

if (process.argv.includes("--print-inventory")) {
	process.stdout.write(
		`${JSON.stringify(
			Object.fromEntries(
				manifest.groups.map((group) => {
					const entries = grouped.get(group.id);
					return [group.id, { count: entries.length, sha256: digest(entries) }];
				}),
			),
			null,
			2,
		)}\n`,
	);
	process.exit(unclassified.length === 0 ? 0 : 1);
}

const errors = [];
for (const finding of unclassified) {
	errors.push(`${finding.location} raw ${finding.kind} ${finding.value}`);
}
for (const group of manifest.groups) {
	const entries = grouped.get(group.id);
	const actualDigest = digest(entries);
	if (entries.length !== group.count || actualDigest !== group.sha256) {
		errors.push(
			`${group.id}: exception inventory drifted (expected ${group.count}/${group.sha256}, got ${entries.length}/${actualDigest})`,
		);
		for (const entry of entries) {
			errors.push(`  ${entry.location} ${entry.value} ${entry.fingerprint}`);
		}
	}
}

if (errors.length > 0) {
	process.stderr.write(
		`lint:font-sizes: type scale contract failed (docs/design/typography.md):\n${errors.join("\n")}\n`,
	);
	process.exit(1);
}

process.stdout.write(
	`lint:font-sizes: ok (${findings.length} exact art-directed exceptions across ${manifest.groups.length} reviewed groups)\n`,
);
