// JSON with comments and trailing commas (wrangler.jsonc). Strips `//` and
// `/* */` comments outside strings, and trailing commas, then JSON.parse.
export function parseJsonc(text: string): unknown {
	let out = "";
	let i = 0;
	let inString = false;
	while (i < text.length) {
		const ch = text[i] as string;
		const next = text[i + 1];
		if (inString) {
			out += ch;
			if (ch === "\\") {
				out += next ?? "";
				i += 2;
				continue;
			}
			if (ch === '"') inString = false;
			i++;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			i++;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
			i += 2;
			continue;
		}
		if (ch === ",") {
			// A trailing comma: the next significant character closes the object or array.
			let j = i + 1;
			for (;;) {
				while (j < text.length && /\s/.test(text[j] as string)) j++;
				if (text[j] === "/" && text[j + 1] === "/") {
					while (j < text.length && text[j] !== "\n") j++;
				} else if (text[j] === "/" && text[j + 1] === "*") {
					j += 2;
					while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) j++;
					j += 2;
				} else break;
			}
			if (text[j] === "}" || text[j] === "]") {
				i++;
				continue;
			}
		}
		out += ch;
		i++;
	}
	return JSON.parse(out);
}
