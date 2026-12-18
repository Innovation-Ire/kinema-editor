# Legacy Cloudflare deployment (opt-in)

For normal local setup, use the [README](../README.md) and
[standalone hosting guide](editor-hosting.md). `pnpm run setup`, `pnpm dev`,
`pnpm build` and `pnpm start` now target the local app. This document is only
for the retained cloud deployment and its paid external services. Do not run
these provisioning commands for a local installation.

In this legacy deployment Kinema is one Cloudflare Worker: the SPA's static assets plus a Hono API, a
D1 database, an R2 bucket, two Durable Objects, queues and a QC container.
People sign in with Kinema's own email and password, or through Cloudflare
Access ("Sign-in" below), and a video provider (Mux; see
`docs/video-providers.md`) handles encoding and playback.

## Quick start: `pnpm run cloud:setup`

Install Node.js 22.12 or newer and pnpm 10. Setup uses the Wrangler version
installed by pnpm. From the repo root, run

```sh
pnpm install --frozen-lockfile
pnpm run cloud:setup        # not `pnpm setup`: that is pnpm's own command
```

Enable **Workers Paid** and R2, then open Workers & Pages in Cloudflare
to register a workers.dev subdomain. In the Mux dashboard, select the
environment for this deployment and go to Settings → Access Tokens →
Generate new token. Choose Mux Video Read and Write plus System Write
so setup can create the signing key and webhook. Copy the token ID and
secret when shown. Setup prompts for them before creating resources,
then asks for R2 credentials once the bucket exists.
Built-in sign-in needs no identity provider. Setup asks a few questions
(`pnpm run cloud:setup --help` lists the flags; `--yes` never asks and reads the
credentials from the environment, see below) and ends by printing the URL to
open `/setup` and the one-time setup token.

Each step skips what already exists, so setup is safe to re-run, and a
re-run is also how you deploy a new release. In order:

1. **Preflight.** Checks `wrangler whoami` (runs `wrangler login` if you
   aren't logged in), picks the account (`--account`, `CLOUDFLARE_ACCOUNT_ID`,
   or asks), and looks for Workers Paid. Wrangler's login can't read billing,
   so usually it can only warn.
2. **Names.** `--name` (default `kinema`) names the Worker, the D1 database,
   the R2 bucket, the queues (`<name>-webhooks`, `<name>-index` and their
   `-dlq` dead-letter queues) and the Vectorize index (`<name>-media`).
   Setup won't take over a Worker this checkout didn't set up unless you
   pass `--force` or say yes when asked.
3. **Credentials.** A Mux access token (Mux Video Read + Write, plus System
   Write so setup can create the webhook and signing key). Secrets already on the Worker are kept;
   `--replace-secrets` overwrites them.
4. **Resources.** The D1 database; the R2 bucket with its CORS rule (the
   app's origin may `GET`, `PUT` and `HEAD`, `ETag` is exposed) and lifecycle
   rules (abort incomplete multipart uploads after 7 days, move `raw/` to
   Infrequent Access after 30); the four queues; the Vectorize index (768
   dimensions, cosine, metadata indexes on `kind`, `folderId`, `videoId`
   and `source`).
5. **`wrangler.deploy.jsonc`.** The Worker name, account, D1 id, renamed
   bindings, the quality-check container, an optional custom domain, and
   the vars `APP_ORIGIN`, `API_ORIGIN` and `AUTH_MODE=builtin`. Setup never
   overwrites a file it didn't write (unless `--force`), and on a re-run it
   keeps keys it doesn't manage, such as `placement`.
6. **Mux.** Creates a URL signing key and a webhook pointing at
   `https://<name>.<subdomain>.workers.dev/webhooks/mux`, and stores their
   secrets. Mux returns a webhook's signing secret only when it is created.
   Without System Write, setup asks for both or prints the manual step.
7. **Deploy.** `pnpm cloud:db:migrate:remote`, `pnpm run cloud:build`, `wrangler deploy`.
8. **Secrets.** Sets the missing ones with `wrangler secret bulk`: the R2
   credentials, `R2_ENDPOINT`, `R2_BUCKET_NAME`, the Mux token, signing key
   and webhook secret, and a generated `SETUP_TOKEN`.
9. **Check.** Reads `/auth/config`, then prints the `/setup` URL and the
   setup token. The token is shown once. A re-run keeps it;
   `--rotate-setup-token` makes a new one, which signs everyone out.

**R2 credentials** are the one input setup can't create. They are an R2 API
token, and Wrangler's login isn't allowed to create API tokens. In the
dashboard: R2 Object Storage → Overview → Account Details → API Tokens →
Manage → Create Account API token, permission **Object Read & Write**,
limited to the bucket. Copy the Access Key ID and the Secret Access Key.
Setup asks for them after it has created the bucket, and checks them with a
signed list request. If the check fails, fix the token permissions or keys
and re-run setup with the same deployment name.

With `--yes`, setup reads `MUX_TOKEN_ID`, `MUX_TOKEN_SECRET`,
`R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` from the environment, plus
`MUX_SIGNING_KEY` and `MUX_PRIVATE_KEY` to use an existing signing key. It
doesn't load `.env.local`.

**Custom domain:** the app starts on workers.dev. Re-run with
`--domain kinema.example.com` (a hostname on a zone in the same account) to
add it as a custom domain, point `APP_ORIGIN` and `API_ORIGIN` at it, and
allow it in the bucket's CORS rule. The Mux webhook stays on workers.dev.

**Quality checks** run ffmpeg in a Cloudflare Container, and a container
needs an image. `wrangler deploy` builds `apps/qc-runner/Dockerfile` only with
Docker running locally; Cloudflare doesn't build it for you. `--qc` picks
one of:

- `off` (the default): no container and no `QC_CONTAINER` binding. Uploads
  and imports skip automatic QC. A manual run returns HTTP 503
  `qc_not_configured` until a runner is available.
- `image --qc-image <ref>`: a prebuilt qc-runner image from Docker Hub
  (public images need no registry setup) or your account's
  `registry.cloudflare.com`. No Docker on the machine running setup. To make
  one on any machine with Docker:
  ```sh
  docker build --platform linux/amd64 -f apps/qc-runner/Dockerfile -t kinema-qc-runner:1 .
  pnpm exec wrangler containers push kinema-qc-runner:1
  pnpm run cloud:setup --qc image --qc-image registry.cloudflare.com/<account id>/kinema-qc-runner:1
  ```
- `dockerfile`: builds `apps/qc-runner/Dockerfile` during the deploy, as
  `wrangler.jsonc` does. Needs Docker running.

Docker Hub images work only with the containers' `default` scheduling
policy, which `wrangler.jsonc` uses and Wrangler now reports as deprecated.
The `durable_object` policy takes only digest-pinned images from your own
account's `registry.cloudflare.com`.

**Removing a deployment:** a Worker that consumes queues can't be deleted
until its consumers are removed, so, with `N` the deployment name:

```sh
pnpm exec wrangler queues consumer remove N-webhooks N
pnpm exec wrangler queues consumer remove N-index N
pnpm exec wrangler delete N --force
pnpm exec wrangler containers list          # then: wrangler containers delete <id> for N-qccontainer
for q in N-webhooks N-index N-webhooks-dlq N-index-dlq; do pnpm exec wrangler queues delete $q; done
pnpm exec wrangler vectorize delete N-media --force
pnpm exec wrangler d1 delete N --skip-confirmation
pnpm exec wrangler r2 bucket delete N       # must be empty
```

and delete the webhook and signing key in the Mux dashboard.

The sections below are the manual steps setup automates, kept as reference.

## Configuration

- `wrangler.jsonc` is deployment-neutral: bindings, crons, limits and
  default vars, with no hostnames, database ids or placement.
- `wrangler.deploy.jsonc` (git-ignored) holds one deployment's own settings:
  `routes`, the D1 `database_id`, `placement` and vars such as `API_ORIGIN`
  and `APP_ORIGIN`. Start from `wrangler.deploy.example.jsonc`. When it
  exists, `vite.config.ts` merges it over `wrangler.jsonc` and `pnpm run cloud:build`
  writes the result to `dist/kinema/wrangler.json`, which `wrangler deploy`
  uses (through `.wrangler/deploy/config.json`). Top-level keys replace
  `wrangler.jsonc`'s, `vars` are merged, and `d1_databases` entries are
  matched by `binding`.
- Secrets are set with `wrangler secret put`. `.env.example` lists every var
  and secret; for local dev copy it to `.env.local`.

Check what a build will deploy before deploying:

```sh
pnpm cloud:build && jq '{routes, workers_dev, placement, vars, d1_databases}' dist/kinema/wrangler.json
```

## One-time setup

1. **Workers Paid** on the account (Workers & Pages → Plans). The free plan's
   10 ms CPU limit is too low for the API and Durable Objects.
2. **D1 and R2:** create the `kinema` database and the `kinema` bucket
   (`pnpm exec wrangler d1 create kinema`, `pnpm exec wrangler r2 bucket create kinema`),
   put the database id in `wrangler.deploy.jsonc`, and apply migrations:
   ```sh
   pnpm cloud:db:migrate:remote
   ```
3. **R2 CORS:** add the web app's origin to the bucket's CORS rule next to
   `http://localhost:5296`. The rule allows `GET`, `PUT` and `HEAD`, all
   headers, exposes `ETag`, and has a max age of 3600.
4. **R2 lifecycle:**
   - Abort incomplete multipart uploads after 7 days (this is the default).
   - Move `raw/` to Infrequent Access after 30 days.
5. **Hostnames:** list the web app and the API host as custom domains in
   `routes` in `wrangler.deploy.jsonc`, and set `APP_ORIGIN` and `API_ORIGIN`
   to match. Zone-level redirect rules must exclude them, because they run
   before Workers. Without `API_ORIGIN`/`APP_ORIGIN` the Worker prints the
   origin of the request it is serving, and quality checks can't post their
   results (set `API_ORIGIN` or `QC_CALLBACK_ORIGIN`).
6. **Sign-in:** set the `SETUP_TOKEN` secret for built-in sign-in (the
   default), or set up Cloudflare Access instead. See "Sign-in" below; with
   built-in sign-in, skip the rest of this step.

   **Cloudflare Access** (Zero Trust), only for `AUTH_MODE=access`:
   - An identity provider (Settings → Authentication).
   - Application: self-hosted, on the web app's hostname. Leave the API host
     outside Access: it takes API keys only.
   - The provider's webhook goes to `https://<worker>.<subdomain>.workers.dev/webhooks/mux`,
     outside Access, so no bypass application is needed. The Worker checks
     the signature, and `/api` there returns 401 without an Access JWT.
   - Set `ACCESS_TEAM_DOMAIN` to the team domain
     (`https://<team>.cloudflareaccess.com`) and `ACCESS_AUD` to the
     application's **AUD tag**.
7. **Secrets** (names in `.env.example`), from `.env.local`:
   ```sh
   for k in R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_ENDPOINT R2_BUCKET_NAME \
            MUX_TOKEN_ID MUX_TOKEN_SECRET MUX_SIGNING_KEY MUX_PRIVATE_KEY \
            SETUP_TOKEN; do
     grep -E "^$k=" .env.local | cut -d= -f2- | sed -E 's/[[:space:]]+#.*$//' | tr -d '"' \
       | pnpm exec wrangler secret put "$k"
   done
   ```
   With Cloudflare Access, add `ACCESS_TEAM_DOMAIN ACCESS_AUD ADMIN_EMAILS`
   to the list. Never set `DEV_ACCESS_EMAIL` in production. (The Worker only
   honours it on `localhost`, but don't rely on that.)
8. **Deploy** (below).
9. **Mux webhook:** create one pointing at `/webhooks/mux` on the workers.dev
   hostname (Mux dashboard, or `POST /system/v1/webhooks`). The signing
   secret is shown once; store it as the `MUX_WEBHOOK_SECRET` secret.

The team created on first sign-in is named by `DEFAULT_TEAM_NAME` and
`DEFAULT_TEAM_SLUG` (default Kinema / kinema). They are read only while the
database has no team; changing them later renames nothing.

## Sign-in

`AUTH_MODE` picks how people sign in to the web app. Unset, it is `access`
when `ACCESS_AUD` is set and `builtin` otherwise. API keys work the same way
in both modes, and `GET /auth/config` (no sign-in needed) tells the web app
and the CLI which mode a deployment uses.

API keys are Better Auth's API-key plugin in both modes, stored in the
`apikeys` table (migration 0014). In Access mode Better Auth runs for keys
only; its sign-in endpoints stay off. Keys are managed through
`/api/keys`; the plugin's own `/auth/api-key/*` endpoints are not exposed.
Migrations 0014-0016 copied every unexpired key from the old `api_keys`
table and then dropped it, so existing `knm_<id>_<secret>` keys keep working
and nobody has to re-issue one. New keys look like `knm_` and 64 letters.

### Built-in sign-in (default)

Email and password, with invite links. It runs on
[Better Auth](https://www.better-auth.com) inside the Worker, with its tables
in D1 (migration 0013). Nothing else to set up: no identity provider, no
email service.

1. Set a setup token, 32 or more random characters:
   ```sh
   openssl rand -base64 32 | pnpm exec wrangler secret put SETUP_TOKEN
   ```
   Keep the value: you type it once, below.
2. Deploy, open the web app and follow **Set up Kinema**: the setup token,
   your email, name and a password. That account is the first admin. Setup
   works once; D1 records the claim, so it stays closed even if the secret is
   later changed or every user removed. Without `SETUP_TOKEN` the page says
   how to set it.
3. Invite people from **Settings → Members → Invite people**. A link works
   once, for 7 days, with the role you pick and, optionally, only for one
   email address. Kinema sends no email: copy the link and send it yourself.
   Admins can revoke pending links and remove members (which signs them out
   and revokes their API keys).

Leave `SETUP_TOKEN` set after setup: it also signs the session cookies,
unless you set `BETTER_AUTH_SECRET` (32+ random characters) for that.
Changing whichever one signs cookies signs everyone out.

Sessions last 30 days from last use. Anyone can sign out, sign out
everywhere, or change their password (Settings → General), which signs out
their other sessions. Sign-in attempts are rate limited per email and per IP
with the `API_KEY_LIMITER` binding. There is no password reset by email: an
admin removes the member and sends a new invite link, which keeps their
account and sets a new password.

For legacy Worker development (`pnpm cloud:dev`), put `AUTH_MODE=builtin` and `SETUP_TOKEN=…` in `.env.local` and
apply migrations with `pnpm cloud:db:migrate:local`.

### Cloudflare Access

Set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` (One-time setup, step 6) and
Access signs people in with your identity provider; the first sign-in
creates the user, and `ADMIN_EMAILS` become admins. Kinema then has no
sign-in page, password or invite links of its own.

Switching an Access deployment to built-in sign-in: set `AUTH_MODE=builtin`
and `SETUP_TOKEN`, remove the Access application, and claim setup with an
admin's email. Their existing user (and everything they made) becomes the
first admin account. Invite everyone else with links pinned to their email
addresses: each keeps their existing user. (An unpinned link can't take over
an existing user.)

## Every release

From a clean checkout, with the deployment's `wrangler.deploy.jsonc` copied
into the repo root:

```sh
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm test
pnpm cloud:build            # merges wrangler.deploy.jsonc into dist/kinema/wrangler.json
pnpm cloud:db:migrate:remote      # only when migrations/ changed
pnpm exec wrangler deploy   # deploys dist/kinema/wrangler.json
```

`pnpm run cloud:deploy` builds and deploys in one go (plain `pnpm deploy` is
pnpm's own command). Always build before `wrangler deploy`: without a build
there is no `dist/` and no redirect, and wrangler would read `wrangler.jsonc`
without the deployment's settings.

Migrations must be additive and safe to run while the old version is still
serving: add columns or tables first, deploy, and remove anything only in a
later release.

## Mac uploader

```sh
brew install cloudflared ffmpeg
export KINEMA_SERVER=https://<web app hostname>
bun apps/cli/kinema.ts login
bun apps/cli/kinema.ts upload /Volumes/…/C0143.MP4 --folder <folderId>
```

With an API key the CLI talks to the API host instead: `--server`,
`KINEMA_SERVER`, or the default built in with `KINEMA_API_SERVER=… bun apps/cli/build.ts`.
See `apps/cli/README.md`.

## Desktop app

The desktop app wraps one hosted deployment. Build it with
`KINEMA_DESKTOP_APP_ORIGIN`, `KINEMA_DESKTOP_API_ORIGIN`,
`KINEMA_DESKTOP_ACCESS_ORIGIN` (the Access team domain) and
`KINEMA_DESKTOP_TEAM_SLUG` set (`apps/desktop/src/shared/origins.ts`). Unset, it
wraps the hosted deployment it was written for.
