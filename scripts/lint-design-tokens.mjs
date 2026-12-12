/*
 * Design-token drift gate for Kinema's apps/web/src/ (the
 * contract is the token set in apps/web/src/styles/tokens.css).
 *
 * Counts hand-written values that bypass the design tokens, per file and per
 * kind, and compares them with scripts/design-token-baseline.json. It is a
 * ratchet: a file may not gain drift of any kind, a file missing from the
 * baseline may not have any, and a count that drops must be locked in with
 * `--update` (which can only lower counts). Never raise a baseline to pass.
 *
 * Kinds:
 *   radius    rounded-[…] / rounded-<side>-[…], CSS border-*radius literals
 *   spacing   px/rem arbitrary values on padding, margin, gap, space-*,
 *             inset/top/right/bottom/left/start/end and scroll-m/p utilities;
 *             CSS padding/margin/gap/inset declarations with px/rem literals.
 *             Width, height and size are component geometry (popover widths,
 *             icon boxes, avatars), not rhythm, so they are out of scope.
 *             em values are font-relative optical offsets and are allowed.
 *   duration  duration-N / duration-[…] / duration-(…) off the token set
 *             (0, 100, 150, 200, 300, 450 ms or var(--duration-*)); CSS
 *             transition/animation durations off that set
 *   easing    ease-[…] that is not var(--ease-*), any literal
 *             cubic-bezier(<numbers>), and Motion `ease: [a, b, c, d]` arrays
 *   shadow    shadow-[…] / inset-shadow-[…] / drop-shadow-[…] that is not a
 *             bare var(--…) token, raw `boxShadow` styles, raw CSS box-shadow
 *   color     #hex, rgb(a)(), hsl(a)(), oklch(), oklab(), lab(), lch(), hwb()
 *             literals in class names, style strings and CSS declarations
 *   leading   leading-[…] that is not inherit or a bare var(--…); CSS
 *             line-height and `lineHeight` style literals (the text-<role>
 *             leading is the token)
 *   tracking  tracking-[…] that is not inherit or a bare var(--…); CSS
 *             letter-spacing and `letterSpacing` style literals (the
 *             text-<role> tracking is the token). Named tracking-wide and
 *             tracking-wider stay legal for uppercase labels.
 *   punctuation  straight ' and " and a typed ... in user-visible copy: JSX
 *             text, UI props (title, label, aria-label, …), toast() and
 *             other message calls, and copy-named keys, consts and
 *             functions. Typographic ’ ‘ “ ” … are the token
 *             (docs/design/typography.md, "Punctuation"). Code-like strings,
 *             <code>/<pre>/<kbd> text, compared or matched strings,
 *             selectors, class names, model-facing prompts and the public
 *             marketing, legal and blog pages are exempt.
 *   voice     uncontracted "could not" in the same copy positions: the
 *             house voice is contracted ("Couldn’t load keys."). Emphatic
 *             "do not" and "cannot" warnings are judged by hand, not here.
 *
 * Scope: src .ts/.tsx/.css, minus tests. (Other codebases also carve out their
 * art-directed marketing surfaces; Kinema has none, so ART_DIRECTED_GROUPS
 * is empty and only tests are excluded.) In the global sheets
 * (styles.css and styles/*.css), custom property declarations are token
 * definitions and are not scanned; their rule declarations are.
 *
 * Usage:
 *   node scripts/lint-design-tokens.mjs                 check against baseline
 *   node scripts/lint-design-tokens.mjs --update        lower baseline counts
 *   node scripts/lint-design-tokens.mjs --print-counts  current counts as JSON
 *   node scripts/lint-design-tokens.mjs --list [file]   every finding
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BASELINE_PATH = fileURLToPath(new URL("./design-token-baseline.json", import.meta.url));
const FONT_SIZE_MANIFEST = fileURLToPath(new URL("./font-size-exceptions.json", import.meta.url));
const SOURCE_PREFIX = "apps/web/src/";
const TOKEN_FILE = "apps/web/src/styles/tokens.css";
/* The global design-system sheets (styles.css and the styles/ files it
   imports): their custom-property declarations are token definitions,
   including recipe-local ones like `--tw-shadow` and the @theme eases. */
const TOKEN_SHEETS = "apps/web/src/styles/";
const isTokenSheet = (file) => file === "apps/web/src/styles.css" || file.startsWith(TOKEN_SHEETS);
const KINDS = [
	"radius",
	"spacing",
	"duration",
	"easing",
	"shadow",
	"color",
	"leading",
	"tracking",
	"punctuation",
	"voice",
];

/* Art-directed surfaces: the same reviewed groups lint:font-sizes carves
   out, plus the folders and routes those surfaces live in so a new file
   there is covered too. */
const ART_DIRECTED_GROUPS = new Set([]);
const EXCLUDED_PATHS = [/(?:^|\/)__tests__\/|\.test\.[^.]+$/];

const DURATION_TOKENS = new Set([0, 100, 150, 200, 300, 450]);
const SIDE = "(?:-(?:t|r|b|l|s|e|tl|tr|br|bl|ss|se|es|ee))?";
const SPACING_PREFIX =
	"(?:p[xytrblse]?|m[xytrblse]?|gap(?:-[xy])?|space-[xy]|inset(?:-[xyse])?|top|right|bottom|left|start|end|scroll-[mp][xytrblse]?)";
/* Class rules run first and mask what they match, so a shadow's rgba() is
   one shadow finding, not also a colour finding. */
const CLASS_RULES = [
	{
		kind: "shadow",
		pattern: /(?<![\w-])(?:inset-|drop-)?shadow-\[([^\]\s]+)\]/g,
		allowed: /^var\(--[\w-]+\)$/,
	},
	{
		kind: "radius",
		pattern: new RegExp(`(?<![\\w-])rounded${SIDE}-\\[([^\\]\\s]+)\\]`, "g"),
		allowed: /^(?:inherit|var\(--[\w-]+\))$/,
	},
	{
		kind: "spacing",
		pattern: new RegExp(`(?<![\\w-])-?${SPACING_PREFIX}-\\[(-?\\d*\\.?\\d+(?:px|rem))\\](?![\\w-])`, "g"),
	},
	{
		kind: "duration",
		pattern: /(?<![\w-])duration-(\d+|\[[^\]\s]+\]|\([^)\s]+\))(?![\w-])/g,
		allowed: (value) =>
			/^\d+$/.test(value)
				? DURATION_TOKENS.has(Number(value))
				: /^(?:\[var\(--duration-[\w-]+\)\]|\(--duration-[\w-]+\))$/.test(value),
	},
	{
		kind: "easing",
		pattern: /(?<![\w-])ease-\[([^\]\s]+)\]/g,
		allowed: /^var\(--ease-[\w-]+\)$/,
	},
	{
		kind: "leading",
		pattern: /(?<![\w-])leading-\[([^\]\s]+)\]/g,
		allowed: /^(?:inherit|var\(--[\w-]+\))$/,
	},
	{
		kind: "tracking",
		pattern: /(?<![\w-])-?tracking-\[([^\]\s]+)\]/g,
		allowed: /^(?:inherit|var\(--[\w-]+\))$/,
	},
];
/* Typographic properties whose value must come from a token: CSS property
   or style key → drift kind. A bare keyword (normal, inherit) or 0 is not a
   literal. */
const TYPE_PROPERTIES = new Map([
	["line-height", "leading"],
	["lineHeight", "leading"],
	["letter-spacing", "tracking"],
	["letterSpacing", "tracking"],
]);
const isTypeLiteral = (value) => {
	const literal = value.replace(/var\(--[\w-]+\)/g, "").trim();
	return /\d/.test(literal) && literal !== "0";
};
const CUBIC_BEZIER = /cubic-bezier\(\s*-?[\d.]/g;
const COLOR_LITERAL =
	/(?<![\w&/#-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z])|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/g;
const VAR_ONLY_SHADOW = /^(?:none|inherit|initial|unset|var\(--[\w-]+\)(?:\s*,\s*var\(--[\w-]+\))*)$/;

/* ---- punctuation: straight quotes in user-visible copy ---------------- */

/* Public marketing, legal and blog surfaces (and code that matches browser
   or SDK error text) are not product UI copy. */
const PUNCTUATION_EXCLUDED_PATHS = [/\.gen\.ts$/];
/* Names that hold copy-shaped data rather than copy: clipboard payloads,
   search input, raw values and commands. */
const NOT_COPY = "(?!copy|clipboard|value|search|query|match|filter|raw|code|command|snippet)";
const COPY_SUFFIX =
	"(?:Label|Title|Description|Hint|Placeholder|Message|Tooltip|Caption|Heading|Copy|Subtitle|Detail|Helper|Text)";
/* JSX props that carry user-visible copy. */
const COPY_PROP = new RegExp(
	`^(?:title|subtitle|description|label|placeholder|alt|aria-label|aria-description|aria-roledescription|aria-valuetext|aria-placeholder|tooltip|hint|helper|message|detail|details|body|heading|caption|summary|eyebrow|lede|note|reason|text|content|children|empty|error|notice|warning|${NOT_COPY}[a-z][A-Za-z]*Error|${NOT_COPY}[a-z][A-Za-z]*${COPY_SUFFIX})$`,
);
/* JSX props that never hold copy, whatever their value looks like. */
const CODE_PROP =
	/^(?:data-.*|className|class|id|key|href|src|to|type|name|value|defaultValue|role|htmlFor|testId|style)$/;
/* Object keys that carry user-visible copy. */
const COPY_KEY = new RegExp(
	`^(?:title|subtitle|description|label|placeholder|message|detail|details|body|hint|helper|tooltip|caption|heading|summary|lede|eyebrow|alt|ariaLabel|aria-label|cta|note|error|${NOT_COPY}[a-z][A-Za-z]*${COPY_SUFFIX})$`,
);
/* Calls whose string arguments are shown to the user: toasts, confirm,
   message setters and callbacks, and fooError("…")-style message helpers. */
const COPY_CALL =
	/^(?:toast(?:\.(?:success|error|info|warning|message|loading|custom|promise))?|richToast|toastError|(?:window\.)?(?:confirm|alert)|(?:set|on)(?:[A-Z][A-Za-z]*)?(?:Error|Message|Notice|Status|Hint|Title|Label|Description|Copy|Feedback|Warning|Banner|Caption|Placeholder|Text)|(?!log|report|capture|track|console)[a-z][A-Za-z]*(?:Error|ErrorStatus|Description|Message|Notice))$/;
/* Consts and functions whose name says they hold or return copy. */
const COPY_CONST =
	/^(?:title|subtitle|description|detail|message|label|hint|placeholder|heading|caption|emptyText|[a-z][A-Za-z]*(?:Note|Subline|Warning|Error))$|(?:LABEL|TITLE|DESCRIPTION|COPY|MESSAGE|TEXT|HINT|PLACEHOLDER|TOOLTIP|CAPTION|HEADING|SUBTITLE|DETAIL|Label|Title|Description|Copy|Message|Hint|Placeholder|Tooltip|Caption|Heading|Subtitle|Detail)S?$/;
const COPY_FUNCTION =
	/(?:[a-z]Error|Warning|Attention|label|title|description|message|copy|hint|tooltip|caption|heading|subtitle|detail|helper|placeholder|summary|Label|Title|Description|Message|Copy|Hint|Tooltip|Caption|Heading|Subtitle|Detail|Helper|Placeholder|Summary|Text)$/;
const NOT_COPY_FUNCTION = /(?:Key|Id|Kind|Type|Class|ClassName|Url|Path)$/;
/* Text inside these elements is code, not prose. */
const CODE_ELEMENTS = new Set([
	"code",
	"pre",
	"kbd",
	"samp",
	"style",
	"script",
	"Code",
	"Kbd",
	"CodeBlock",
	"InlineCode",
]);
/* Copy-named keys inside these calls are network, storage or telemetry
   data, not UI. */
const DATA_CALL =
	/(?:fetch|api|Api|mutate|Mutation|mutation|request|Request|send|Send|insert|Insert|create|Create|update|Update|upsert|track|capture|posthog|log[A-Z]|logger|Sentry|setItem|stringify|post|put|patch|rpc|invoke|query|Query|zero|z\.)/;
/* Model-facing text (prompts, agent instructions) is never UI copy. */
const MODEL_FACING = /prompt|instruction|Prompt|Instruction/;
const CODE_LIKE =
	/`|=>|\$\{|\$\s|\\[nt]|::|\b[a-z]+\.[a-z]+\(|--[a-z]|\s-[a-zA-Z]\s|^(?!\w+\.\.\.$)[\w.:/@-]+$|[{}<>]|\b(?:git|npm|pnpm|npx|curl|echo|export|cd|gh)\s/;
const COPY_OPERATORS = new Set([
	ts.SyntaxKind.QuestionQuestionToken,
	ts.SyntaxKind.BarBarToken,
	ts.SyntaxKind.AmpersandAmpersandToken,
	ts.SyntaxKind.PlusToken,
]);

function nodeName(node) {
	const name = node?.name;
	if (!name) return null;
	if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
	if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
		return name.text;
	}
	return null;
}

function functionName(fn) {
	if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn)) {
		return nodeName(fn);
	}
	const parent = fn.parent;
	if (!parent) return null;
	if (
		ts.isVariableDeclaration(parent) ||
		ts.isPropertyAssignment(parent) ||
		ts.isPropertyDeclaration(parent) ||
		ts.isBindingElement(parent) ||
		ts.isParameter(parent)
	) {
		return nodeName(parent);
	}
	if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) {
		return parent.parent.name.getText();
	}
	if (
		ts.isCallExpression(parent) &&
		/^(?:useMemo|useCallback|memo)$/.test(parent.expression.getText()) &&
		ts.isVariableDeclaration(parent.parent)
	) {
		return nodeName(parent.parent);
	}
	return null;
}

function insideCodeElement(node, sourceFile) {
	for (let q = node; q && !ts.isSourceFile(q); q = q.parent) {
		if (ts.isJsxElement(q) && CODE_ELEMENTS.has(q.openingElement.tagName.getText(sourceFile))) {
			return true;
		}
	}
	return false;
}

/* Is this string literal (or template part) shown to the user as copy?
   Walks up through value-preserving wrappers (parens, ternary branches,
   ??, ||, &&, +, arrays, templates) to the position that consumes it. */
function isCopyPosition(node, sourceFile) {
	let child = node;
	if (ts.isTemplateHead(node)) child = node.parent;
	if (ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
		child = node.parent.parent;
	}
	let parent = child.parent;
	while (
		parent &&
		(ts.isParenthesizedExpression(parent) ||
			ts.isAsExpression(parent) ||
			ts.isSatisfiesExpression(parent) ||
			ts.isNonNullExpression(parent) ||
			ts.isArrayLiteralExpression(parent) ||
			ts.isTemplateSpan(parent) ||
			ts.isTemplateExpression(parent) ||
			(ts.isConditionalExpression(parent) && parent.condition !== child) ||
			(ts.isBinaryExpression(parent) && COPY_OPERATORS.has(parent.operatorToken.kind)))
	) {
		child = parent;
		parent = parent.parent;
	}
	/* Comparisons, switch cases, conditions and types match data. */
	if (
		!parent ||
		ts.isBinaryExpression(parent) ||
		ts.isConditionalExpression(parent) ||
		ts.isCaseClause(parent) ||
		ts.isTypeNode(parent)
	) {
		return false;
	}
	for (let q = parent; q && !ts.isSourceFile(q); q = q.parent) {
		const named =
			ts.isVariableDeclaration(q) ||
			ts.isPropertyAssignment(q) ||
			ts.isFunctionDeclaration(q) ||
			ts.isMethodDeclaration(q);
		const name = named ? nodeName(q) : null;
		/* PascalCase functions are React components, not prompt builders. */
		const component =
			(ts.isFunctionDeclaration(q) || ts.isVariableDeclaration(q)) && /^[A-Z][a-z]/.test(name ?? "");
		if (name && !component && MODEL_FACING.test(name)) return false;
	}
	if ((ts.isBindingElement(parent) || ts.isParameter(parent)) && parent.initializer === child) {
		return COPY_PROP.test(nodeName(parent) ?? "");
	}
	if (ts.isJsxAttribute(parent) || ts.isJsxExpression(parent)) {
		const owner = ts.isJsxAttribute(parent) ? parent : parent.parent;
		if (ts.isJsxAttribute(owner)) {
			const name = owner.name.getText(sourceFile);
			return !CODE_PROP.test(name) && COPY_PROP.test(name);
		}
		return (ts.isJsxElement(owner) || ts.isJsxFragment(owner)) && !insideCodeElement(owner, sourceFile);
	}
	if (ts.isCallExpression(parent)) {
		if (parent.expression === child) return false;
		return COPY_CALL.test(parent.expression.getText(sourceFile).replace(/\s+/g, ""));
	}
	if (ts.isPropertyAssignment(parent)) {
		if (parent.name === child || !COPY_KEY.test(nodeName(parent) ?? "")) {
			return false;
		}
		for (let q = parent.parent; q && !ts.isSourceFile(q); q = q.parent) {
			if (ts.isCallExpression(q) || ts.isNewExpression(q)) {
				const callee = q.expression.getText(sourceFile).replace(/\s+/g, "");
				if (COPY_CALL.test(callee)) break;
				if (DATA_CALL.test(callee)) return false;
			}
			if (
				ts.isFunctionLike(q) ||
				ts.isJsxAttribute(q) ||
				ts.isVariableDeclaration(q) ||
				ts.isReturnStatement(q)
			) {
				break;
			}
		}
		return true;
	}
	if (ts.isVariableDeclaration(parent)) {
		return COPY_CONST.test(nodeName(parent) ?? "");
	}
	if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) {
		let fn = parent;
		while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
		const name = fn ? functionName(fn) : null;
		return Boolean(name && COPY_FUNCTION.test(name) && !NOT_COPY_FUNCTION.test(name));
	}
	return false;
}

/* Straight marks in one run of copy. `raw` is source text: JS escapes in
   string literals, HTML entities in JSX text. Returns { value, offset }. */
function straightPunctuation(raw, { jsx, wholeLiteral }) {
	const units = [];
	for (let i = 0; i < raw.length; ) {
		const entity = jsx && /^&(?:apos|quot|#39|#34);/.exec(raw.slice(i));
		const escaped = !jsx && raw[i] === "\\" && i + 1 < raw.length;
		const length = entity ? entity[0].length : escaped ? 2 : 1;
		const source = raw.slice(i, i + length);
		let char = source;
		if (entity) char = /apos|39/.test(source) ? "'" : '"';
		else if (escaped) char = /['"]/.test(source[1]) ? source[1] : "\0";
		units.push({ char, offset: i, source });
		i += length;
	}
	const text = units.map(({ char }) => char).join("");
	if (jsx ? /`|=>|\$\{/.test(text) : CODE_LIKE.test(text)) return [];
	/* A rendered "" (an empty JSON string) is data, not a quotation. */
	if (wholeLiteral && /^\s*["']+\s*$/.test(text)) return [];
	const found = [];
	for (let k = 0; k < units.length; k++) {
		const { char, offset, source } = units[k];
		if (char === "'" || char === '"') {
			found.push({ value: source, offset });
		} else if (text.startsWith("...", k) && text[k - 1] !== "." && text[k + 3] !== ".") {
			found.push({ value: "...", offset });
			k += 2;
		}
	}
	return found;
}

function punctuationFindings(node, sourceFile) {
	if (ts.isJsxText(node)) {
		if (insideCodeElement(node.parent, sourceFile)) return [];
		const raw = sourceFile.text.slice(node.pos, node.end);
		/* Only a lone text child is a whole literal; `"{name}"` quotes. */
		const wholeLiteral = node.parent.children?.length === 1;
		return straightPunctuation(raw, { jsx: true, wholeLiteral }).map(({ value, offset }) => ({
			value,
			position: node.pos + offset,
		}));
	}
	const whole = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
	const head = ts.isTemplateHead(node) || ts.isTemplateMiddle(node);
	if (!whole && !head && !ts.isTemplateTail(node)) return [];
	/* Skip the opening quote, backtick or `}`, and the closing delimiter
	   (`${` for heads and middles). */
	const start = node.getStart(sourceFile) + 1;
	const raw = sourceFile.text.slice(start, node.end - (head ? 2 : 1));
	if (!/['"]|\.\.\./.test(raw) || !isCopyPosition(node, sourceFile)) {
		return [];
	}
	return straightPunctuation(raw, { jsx: false, wholeLiteral: whole }).map(({ value, offset }) => ({
		value,
		position: start + offset,
	}));
}

/* ---- voice: uncontracted "could not" in user-visible copy ------------- */

const UNCONTRACTED = /\b[Cc]ould\s+not\b/g;

function voiceFindings(node, sourceFile) {
	let start;
	let raw;
	if (ts.isJsxText(node)) {
		if (insideCodeElement(node.parent, sourceFile)) return [];
		start = node.pos;
		raw = sourceFile.text.slice(node.pos, node.end);
	} else {
		const head = ts.isTemplateHead(node) || ts.isTemplateMiddle(node);
		if (
			!head &&
			!ts.isTemplateTail(node) &&
			!ts.isStringLiteral(node) &&
			!ts.isNoSubstitutionTemplateLiteral(node)
		) {
			return [];
		}
		start = node.getStart(sourceFile) + 1;
		raw = sourceFile.text.slice(start, node.end - (head ? 2 : 1));
		if (!/[Cc]ould\s+not/.test(raw) || !isCopyPosition(node, sourceFile)) {
			return [];
		}
	}
	return [...raw.matchAll(UNCONTRACTED)].map((match) => ({
		value: match[0],
		position: start + (match.index ?? 0),
	}));
}

function isExcluded(file, artDirected) {
	return artDirected.has(file) || EXCLUDED_PATHS.some((re) => re.test(file));
}

function sourceFiles() {
	const manifest = JSON.parse(readFileSync(FONT_SIZE_MANIFEST, "utf8"));
	const artDirected = new Set(
		manifest.groups.filter((group) => ART_DIRECTED_GROUPS.has(group.id)).flatMap((group) => group.files),
	);
	return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
		cwd: ROOT,
		encoding: "utf8",
	})
		.split("\0")
		.filter(
			(file) =>
				file.startsWith(SOURCE_PREFIX) &&
				/\.(?:css|tsx?)$/.test(file) &&
				!isExcluded(file, artDirected) &&
				existsSync(`${ROOT}${file}`),
		)
		.sort();
}

function mask(text, start, end) {
	return text.slice(0, start) + " ".repeat(end - start) + text.slice(end);
}

/* Scan one run of text (a TS string or a CSS @apply list). Returns findings
   with offsets relative to the text. */
function scanText(text, { classes = true } = {}) {
	const found = [];
	let rest = text;
	if (classes) {
		for (const { kind, pattern, allowed } of CLASS_RULES) {
			for (const match of rest.matchAll(pattern)) {
				const value = match[1] ?? "";
				const ok = typeof allowed === "function" ? allowed(value) : allowed ? allowed.test(value) : false;
				const start = match.index ?? 0;
				rest = mask(rest, start, start + match[0].length);
				if (!ok) found.push({ kind, value: match[0], offset: start });
			}
		}
	}
	for (const match of rest.matchAll(CUBIC_BEZIER)) {
		found.push({ kind: "easing", value: match[0], offset: match.index ?? 0 });
	}
	for (const match of rest.matchAll(COLOR_LITERAL)) {
		found.push({ kind: "color", value: match[0], offset: match.index ?? 0 });
	}
	return found;
}

function propertyName(node) {
	const name = node.name;
	return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : null;
}

function scanTs(file, sourceText) {
	const sourceFile = ts.createSourceFile(
		file,
		sourceText,
		ts.ScriptTarget.Latest,
		true,
		file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
	);
	const findings = [];
	const consumed = new Set();
	const at = (position) => {
		const { line, character } = sourceFile.getLineAndCharacterOfPosition(position);
		return `${file}:${line + 1}:${character + 1}`;
	};
	const checkPunctuation = !PUNCTUATION_EXCLUDED_PATHS.some((re) => re.test(file));
	const visit = (node) => {
		if (checkPunctuation) {
			for (const { value, position } of punctuationFindings(node, sourceFile)) {
				findings.push({ kind: "punctuation", value, location: at(position) });
			}
			for (const { value, position } of voiceFindings(node, sourceFile)) {
				findings.push({ kind: "voice", value, location: at(position) });
			}
		}
		if (ts.isPropertyAssignment(node)) {
			const name = propertyName(node);
			const init = node.initializer;
			if (
				(name === "boxShadow" || name === "box-shadow") &&
				(ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init))
			) {
				consumed.add(init);
				if (!VAR_ONLY_SHADOW.test(init.text.trim())) {
					findings.push({
						kind: "shadow",
						value: init.text,
						location: at(init.getStart(sourceFile)),
					});
				}
			}
			const typeKind = TYPE_PROPERTIES.get(name);
			if (
				typeKind &&
				(ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init) || ts.isNumericLiteral(init)) &&
				isTypeLiteral(init.text)
			) {
				consumed.add(init);
				findings.push({
					kind: typeKind,
					value: `${name}: ${init.getText(sourceFile)}`,
					location: at(init.getStart(sourceFile)),
				});
			}
			if (
				name === "ease" &&
				ts.isArrayLiteralExpression(init) &&
				init.elements.length === 4 &&
				init.elements.every(
					(element) =>
						ts.isNumericLiteral(element) ||
						(ts.isPrefixUnaryExpression(element) && ts.isNumericLiteral(element.operand)),
				)
			) {
				findings.push({
					kind: "easing",
					value: init.getText(sourceFile),
					location: at(init.getStart(sourceFile)),
				});
			}
		}
		if (
			!consumed.has(node) &&
			(ts.isStringLiteral(node) ||
				ts.isNoSubstitutionTemplateLiteral(node) ||
				ts.isTemplateHead(node) ||
				ts.isTemplateMiddle(node) ||
				ts.isTemplateTail(node))
		) {
			/* +1 skips the opening quote, backtick, or `}` of the literal. */
			const base = node.getStart(sourceFile) + 1;
			for (const { kind, value, offset } of scanText(node.text)) {
				findings.push({ kind, value, location: at(base + offset) });
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	return findings;
}

function toMs(literal) {
	const match = /^(-?\d*\.?\d+)(ms|s)$/.exec(literal);
	if (!match) return null;
	return Number(match[1]) * (match[2] === "s" ? 1000 : 1);
}

/* Split on commas that are not inside parentheses. */
function topLevelSegments(value) {
	const segments = [];
	let depth = 0;
	let current = "";
	for (const char of value) {
		if (char === "(") depth += 1;
		if (char === ")") depth -= 1;
		if (char === "," && depth === 0) {
			segments.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	segments.push(current);
	return segments;
}

function scanCss(file, sourceText) {
	const text = sourceText.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
	const findings = [];
	const at = (offset) => {
		const before = text.slice(0, offset);
		const line = before.split("\n").length;
		return `${file}:${line}:${offset - before.lastIndexOf("\n")}`;
	};
	const push = (kind, value, offset) => findings.push({ kind, value: value.trim(), location: at(offset) });

	for (const match of text.matchAll(/@apply\s+([^;{}]+)/g)) {
		const base = (match.index ?? 0) + match[0].indexOf(match[1]);
		for (const { kind, value, offset } of scanText(match[1])) {
			push(kind, value, base + offset);
		}
	}

	const declaration = /(?<=[{;]\s*)(--[\w-]+|[a-z][\w-]*)\s*:\s*([^;{}]+)/g;
	for (const match of text.matchAll(declaration)) {
		const property = match[1];
		const value = match[2];
		const offset = match.index ?? 0;
		if (property === "apply") continue;
		/* Global-sheet custom properties are the token definitions. */
		if (isTokenSheet(file) && property.startsWith("--")) continue;
		let rest = value;

		if (/^border(?:-[a-z]+)*-radius$/.test(property)) {
			const literal = value.replace(/var\(--[\w-]+\)/g, "").trim();
			if (/\d/.test(literal) && literal !== "0") push("radius", value, offset);
		}
		if (
			/^(?:padding|margin|scroll-padding|scroll-margin)(?:-[a-z]+)*$|^(?:gap|row-gap|column-gap|inset(?:-[a-z]+)*|top|right|bottom|left)$/.test(
				property,
			) &&
			/(?<![\w.-])-?\d*\.?\d*[1-9]\d*(?:px|rem)\b/.test(value)
		) {
			push("spacing", value, offset);
		}
		if (/^(?:transition|animation)(?:-duration)?$/.test(property)) {
			const durationOnly = property.endsWith("-duration");
			for (const segment of topLevelSegments(value)) {
				const times = segment.match(/(?<![\w.-])-?\d*\.?\d+m?s\b/g) ?? [];
				const duration = durationOnly ? times : times.slice(0, 1);
				for (const time of duration) {
					const ms = toMs(time);
					if (ms !== null && !DURATION_TOKENS.has(ms)) {
						push("duration", `${property}: ${time}`, offset);
					}
				}
			}
		}
		const typeKind = TYPE_PROPERTIES.get(property);
		if (typeKind && isTypeLiteral(value)) {
			push(typeKind, `${property}: ${value}`, offset);
		}
		if (property === "box-shadow" && !VAR_ONLY_SHADOW.test(value.trim())) {
			push("shadow", value, offset);
			rest = "";
		}
		for (const { kind, value: found } of scanText(rest, { classes: false })) {
			push(kind, `${property}: ${found}`, offset);
		}
	}
	return findings;
}

function scanSource(file, sourceText) {
	return file.endsWith(".css") ? scanCss(file, sourceText) : scanTs(file, sourceText);
}

function verifyDetector() {
	const fixture = `
		// rounded-[3px] and #fff in a comment are not UI.
		const a = "rounded-[10px] rounded-tl-[5px] rounded-[inherit] rounded-md";
		const b = "gap-[8px] -mt-[2px] hover:px-[0.5rem] top-[0.45em] w-[200px] gap-2";
		const c = "duration-500 duration-150 duration-[420ms] duration-(--duration-fast)";
		const d = "ease-[cubic-bezier(0.2,0,0,1)] ease-settle ease-[var(--ease-out)]";
		const e = "shadow-[0_1px_2px_rgba(0,0,0,0.1)] shadow-[var(--shadow-chip)]";
		const f = "bg-[#ff3616] text-[rgba(0,0,0,0.5)] bg-black/40 href#abcdef";
		const g = { boxShadow: "0 0 0 1px #000", color: "oklch(50% 0 0)" };
		const h = { boxShadow: "var(--elevation-2)", ease: [0.32, 0.72, 0, 1] };
		const i = \`cubic-bezier(\${EASE.join(", ")}) cubic-bezier(0.1, 1, 0.3, 1)\`;
		const j = "leading-[130%] leading-none leading-[var(--type-mini-leading)] leading-[inherit] leading-6";
		const k = "tracking-[-0.02em] max-md:-tracking-[0.1px] tracking-[0.04em]! tracking-wide";
		const l = { lineHeight: 1, letterSpacing: "-0.01em", lineHeight: "var(--x)" };
	`;
	assert.deepEqual(
		scanSource("fixture.tsx", fixture).map(({ kind, value }) => [kind, value]),
		[
			["radius", "rounded-[10px]"],
			["radius", "rounded-tl-[5px]"],
			["spacing", "gap-[8px]"],
			["spacing", "-mt-[2px]"],
			["spacing", "px-[0.5rem]"],
			["duration", "duration-500"],
			["duration", "duration-[420ms]"],
			["easing", "ease-[cubic-bezier(0.2,0,0,1)]"],
			["shadow", "shadow-[0_1px_2px_rgba(0,0,0,0.1)]"],
			["color", "#ff3616"],
			["color", "rgba("],
			["shadow", "0 0 0 1px #000"],
			["color", "oklch("],
			["easing", "[0.32, 0.72, 0, 1]"],
			["easing", "cubic-bezier(0"],
			["leading", "leading-[130%]"],
			["tracking", "tracking-[-0.02em]"],
			["tracking", "-tracking-[0.1px]"],
			["tracking", "tracking-[0.04em]"],
			["leading", "lineHeight: 1"],
			["tracking", 'letterSpacing: "-0.01em"'],
		],
		"TS detector must find token bypasses in strings and styles, not comments",
	);
	assert.deepEqual(
		scanSource(
			"fixture.css",
			`/* border-radius: 3px */
			.a { border-radius: 10px; padding: 6px 0; margin: 0; top: 50%; }
			.b { transition: opacity 500ms var(--ease-out) 90ms, color 150ms; }
			.c { animation: spin 1s linear infinite; animation-duration: 0.2s; }
			.d { box-shadow: var(--shadow-chip); color: #fff; }
			.e { box-shadow: 0 1px rgba(0, 0, 0, 0.1); --local: #000; }
			.f { transition-timing-function: cubic-bezier(0.32, 0.72, 0, 1); }
			.g { @apply rounded-[6px] gap-[4px]; }
			.h { line-height: 1.4; letter-spacing: 0.06em; line-height: var(--type-micro-leading); }
			.i { letter-spacing: normal; line-height: 0; @apply leading-[14px] tracking-[0.1em]; }`,
		).map(({ kind, value }) => [kind, value]),
		[
			["radius", "rounded-[6px]"],
			["spacing", "gap-[4px]"],
			["leading", "leading-[14px]"],
			["tracking", "tracking-[0.1em]"],
			["radius", "10px"],
			["spacing", "6px 0"],
			["duration", "transition: 500ms"],
			["duration", "animation: 1s"],
			["color", "color: #fff"],
			["shadow", "0 1px rgba(0, 0, 0, 0.1)"],
			["color", "--local: #000"],
			["easing", "transition-timing-function: cubic-bezier(0"],
			["leading", "line-height: 1.4"],
			["tracking", "letter-spacing: 0.06em"],
		],
		"CSS detector must ignore comments and on-token values",
	);
	assert.deepEqual(
		scanSource(
			TOKEN_FILE,
			":root { --brand: #ff3616; --type-mini-tracking: 0em; --type-mini-leading: 16px; } .x { color: #fff; letter-spacing: -0.011em; }",
		).map(({ kind }) => kind),
		["color", "tracking"],
		"styles/tokens.css token definitions are not drift; its rules are",
	);
	const copy = `
		// Don't count comments.
		const a = <p title="Don't go" data-x="it's" className="content-['']">Can't "stop" &apos;now&apos; Loading...</p>;
		const b = <code>don't</code>;
		toast.error("Couldn't save");
		toast.error(\`\${name}'s draft\`);
		const c = { label: "What's new", id: "it's" };
		if (status === "can't") {}
		switch (x) { case "won't": break; }
		const reviewPrompt = { description: "Don't touch the model's text" };
		const placeholder = "Search...";
		const selector = "[role='button']";
		const hint = "git commit -m 'fix'";
		const d = <p>Don’t “stop” now…</p>;
		const e = <span>""</span>;
		const f = <span>"{name}"</span>;
		fetchDraft({ title: "Can't" });
		setError("Couldn't load");
		function deleteTitle() { return "Can't delete"; }
		function rowKey() { return "can't"; }
	`;
	assert.deepEqual(
		scanSource("fixture.tsx", copy)
			.filter(({ kind }) => kind === "punctuation")
			.map(({ value, location }) => [value, location.replace(/^[^:]+:/, "")]),
		[
			["'", "3:26"],
			["'", "3:75"],
			['"', "3:78"],
			['"', "3:83"],
			["&apos;", "3:85"],
			["&apos;", "3:94"],
			["...", "3:108"],
			["'", "5:22"],
			["'", "6:23"],
			["'", "7:27"],
			["...", "11:30"],
			['"', "16:19"],
			['"', "16:26"],
			["'", "18:19"],
			["'", "19:39"],
		],
		"punctuation detector must count straight marks in UI copy only, not code, data, comparisons, prompts or curly text",
	);
	const voice = `
		// Could not count comments.
		const a = <p title="Could not save">Could not load keys. Couldn’t load.</p>;
		const b = <code>could not</code>;
		toast.error(\`Library could not open \${name}\`);
		setError("Spend could not be loaded.");
		const c = { label: "Could not sync", id: "could not" };
		if (message === "Could not load") {}
		const reviewPrompt = { description: "Say you could not finish" };
		throw new Error("Could not load Stripe.js");
		const d = <p>Do not share this key. This cannot be undone.</p>;
	`;
	assert.deepEqual(
		scanSource("fixture.tsx", voice)
			.filter(({ kind }) => kind === "voice")
			.map(({ value, location }) => [value, location.replace(/^[^:]+:/, "")]),
		[
			["Could not", "3:23"],
			["Could not", "3:39"],
			["could not", "5:24"],
			["could not", "6:19"],
			["Could not", "7:23"],
		],
		"voice detector must count uncontracted could not in UI copy only, not code, data, comparisons, prompts or developer errors",
	);
}

function countFindings(findings) {
	const counts = {};
	for (const { file, kind } of findings) {
		counts[file] ??= {};
		counts[file][kind] = (counts[file][kind] ?? 0) + 1;
	}
	return Object.fromEntries(
		Object.keys(counts)
			.sort()
			.map((file) => [
				file,
				Object.fromEntries(
					KINDS.filter((kind) => counts[file][kind]).map((kind) => [kind, counts[file][kind]]),
				),
			]),
	);
}

function totals(files) {
	const sum = Object.fromEntries(KINDS.map((kind) => [kind, 0]));
	for (const counts of Object.values(files)) {
		for (const kind of KINDS) sum[kind] += counts[kind] ?? 0;
	}
	return sum;
}

function formatTotals(sum) {
	return KINDS.map((kind) => `${kind} ${sum[kind]}`).join(", ");
}

verifyDetector();

const findings = sourceFiles().flatMap((file) =>
	scanSource(file, readFileSync(`${ROOT}${file}`, "utf8")).map((finding) => ({
		...finding,
		file,
	})),
);
const actual = countFindings(findings);
const args = process.argv.slice(2);

if (args.includes("--print-counts")) {
	process.stdout.write(`${JSON.stringify({ totals: totals(actual), files: actual }, null, "\t")}\n`);
	process.exit(0);
}
if (args.includes("--list")) {
	const only = args[args.indexOf("--list") + 1];
	for (const finding of findings) {
		if (only && !finding.file.startsWith(only)) continue;
		process.stdout.write(`${finding.location} ${finding.kind} ${finding.value}\n`);
	}
	process.exit(0);
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
assert.equal(baseline.version, 1, "design-token baseline version must be 1");
const allowed = baseline.files;

const raised = [];
const lowered = [];
for (const file of new Set([...Object.keys(allowed), ...Object.keys(actual)])) {
	for (const kind of KINDS) {
		const limit = allowed[file]?.[kind] ?? 0;
		const count = actual[file]?.[kind] ?? 0;
		if (count > limit) raised.push({ file, kind, limit, count });
		if (count < limit) lowered.push({ file, kind, limit, count });
	}
}

function describeRaised() {
	const lines = [];
	for (const { file, kind, limit, count } of raised) {
		lines.push(`${file}: ${kind} ${count} > baseline ${limit}${limit === 0 ? " (new drift)" : ""}`);
		for (const finding of findings) {
			if (finding.file === file && finding.kind === kind) {
				lines.push(`    ${finding.location} ${finding.value}`);
			}
		}
	}
	return lines.join("\n");
}

if (args.includes("--update")) {
	if (raised.length > 0) {
		process.stderr.write(
			`lint:design-tokens --update refuses to raise a baseline. Use a token instead (docs/design/tokens.md):\n${describeRaised()}\n`,
		);
		process.exit(1);
	}
	const next = { ...baseline, files: actual };
	writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, "\t")}\n`);
	process.stdout.write(
		`lint:design-tokens: baseline lowered in ${lowered.length} place(s) (${formatTotals(totals(actual))})\n`,
	);
	process.exit(0);
}

if (raised.length > 0 || lowered.length > 0) {
	const sections = [];
	if (raised.length > 0) {
		sections.push(
			`Drift above baseline. Use a token (rounded-md, gap-2, duration-150, ease-settle, shadow-(--token), a colour role, a text-<role> for leading and tracking, typographic ’ “ ” …, a contracted “Couldn’t”) instead of a literal; never raise the baseline:\n${describeRaised()}`,
		);
	}
	if (lowered.length > 0) {
		sections.push(
			`Drift fell below baseline; lock it in with \`pnpm lint:design-tokens --update\`:\n${lowered
				.map(({ file, kind, limit, count }) => `${file}: ${kind} ${count} < baseline ${limit}`)
				.join("\n")}`,
		);
	}
	process.stderr.write(
		`lint:design-tokens: design-token ratchet failed (docs/design/tokens.md):\n${sections.join("\n\n")}\n`,
	);
	process.exit(1);
}

process.stdout.write(
	`lint:design-tokens: ok (${Object.keys(actual).length} files at or under baseline; ${formatTotals(totals(actual))})\n`,
);
