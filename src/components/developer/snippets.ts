import { API_BASE_URL, MCP_URL } from "./format.ts";

export type Snippet = { id: string; label: string; code: string };

/* Ready-to-paste setup for a new key: the environment variable, a first
   request, Claude Code, and any other MCP client. */
export function keySnippets(secret: string): Snippet[] {
	return [
		{ id: "env", label: "Environment variable", code: `export KINEMA_API_KEY=${secret}` },
		{
			id: "curl",
			label: "First request",
			code: `curl ${API_BASE_URL}/whoami \\\n  -H "Authorization: Bearer ${secret}"`,
		},
		{ id: "claude", label: "Claude Code", code: claudeCodeCommand(secret) },
		{ id: "mcp", label: "MCP config", code: mcpJsonConfig(secret) },
	];
}

export function claudeCodeCommand(secret: string) {
	return `claude mcp add --transport http kinema ${MCP_URL} --header "Authorization: Bearer ${secret}"`;
}

export function mcpJsonConfig(secret: string) {
	return JSON.stringify(
		{
			mcpServers: {
				kinema: { type: "http", url: MCP_URL, headers: { Authorization: `Bearer ${secret}` } },
			},
		},
		null,
		2,
	);
}

/* Checking a delivery's Kinema-Signature header in Node: an HMAC-SHA256
   of "<t>.<raw body>" with the signing secret, compared in constant time,
   with a five-minute window against replays. */
export const WEBHOOK_VERIFY_SNIPPET = `import crypto from "node:crypto";

// rawBody: the request body exactly as received (a string, not parsed JSON).
// header: the Kinema-Signature header, "t=<unix seconds>,v1=<hex>".
export function verifyKinemaSignature(rawBody, header, secret) {
  const parts = Object.fromEntries(
    header.split(",").map((part) => {
      const at = part.indexOf("=");
      return [part.slice(0, at), part.slice(at + 1)];
    }),
  );
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(\`\${t}.\${rawBody}\`)
    .digest();
  const given = Buffer.from(parts.v1 ?? "", "hex");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// verifyKinemaSignature(body, req.headers["kinema-signature"], process.env.KINEMA_WEBHOOK_SECRET)`;
