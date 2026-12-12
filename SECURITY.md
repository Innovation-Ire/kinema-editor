# Security

## Reporting a vulnerability

Please report security problems privately, through GitHub's **Report a
vulnerability** button on this repository's Security tab. Don't open a public
issue. Include what you found, how to reproduce it, and what an attacker
could do with it. You'll get an answer within a week.

Kinema is self-hosted, so a fix ships as a release; each deployment updates
by re-running `pnpm run setup` (see `docs/deploy.md`).

## How Kinema protects data

- **Sign-in.** Built-in sign-in is [Better Auth](https://www.better-auth.com):
  email and password (hashed with scrypt), invite links, and sessions in
  HMAC-signed cookies. A deployment can instead sit behind Cloudflare Access,
  whose JWTs are verified against Access's published keys (issuer, audience,
  RS256 only).
- **API keys** are random 43-character secrets. Only their SHA-256 hash is
  stored. Each key carries scopes, and can be limited to folders, video kinds,
  IP ranges and a rate. Every endpoint declares the scopes it needs in
  `shared/operations/`, and a route without a declaration refuses API keys.
- **Files** go straight between clients and R2 through short-lived presigned
  URLs. Playback uses short-lived signed Mux tokens.
- **Webhooks** Kinema sends are signed with HMAC-SHA256, and only go to public
  https URLs (`apps/worker/events/url-safety.ts`). Webhooks Kinema receives from Mux
  are verified the same way.
- **Audit log.** Every change (any non-GET API request, from a person or a key)
  is recorded with who made it, the path and the resource ids, never the body.

## Scope

In scope: the Worker (`apps/worker/`), the web app (`apps/web/src/`), the CLI (`apps/cli/`), the
desktop app (`apps/desktop/`), the QC runner (`apps/qc-runner/`) and the setup script.

Out of scope: misconfigurations of a particular deployment (for example a weak
`SETUP_TOKEN`), and vulnerabilities in Cloudflare, Mux or other dependencies
themselves. Report those upstream.
