# Architecture

## Default: standalone local host

The normal setup/dev/build/start commands use `apps/host`, not a Cloudflare Worker.
The React client is built with `vite.editor.config.ts` into `dist/editor-client`;
the Node host is bundled into `dist/host/main.mjs` with PostgreSQL migrations.
The host serves the client and authenticated APIs from one origin.

```text
Browser or Electron Host / Connect
               | same-origin HTTP, authenticated media ranges and live events
         Node host (apps/host)
          |          |             |
     PostgreSQL   local files   FFmpeg / ffprobe
```

With no `DATABASE_URL`, normal launch owns a private persistent PostgreSQL
cluster under `KINEMA_DATA_DIR` (default `.kinema`), starts it and migrates it.
An explicit external URL bypasses private server management, but still runs
application migrations. PostgreSQL is reused across restarts; existing data is
never reset. Installed native tools are prerequisites, not implicit downloads.

`apps/host/src/legacy` adapts retained review handlers to local storage and
authentication. Shared review contracts remain in `shared/`; editor contracts
are in `shared/editor`, and PostgreSQL migrations in `apps/host/migrations`.
Local media processing, playback, review and export do not use Mux or Cloudflare.
Online model requests and optional Drive imports are separate connectors; their
absence does not prevent the local core from starting. See
[hosting](docs/editor-hosting.md) for setup, persistence and security boundaries.

The default desktop shell hosts this same service or connects to an existing
HTTPS host. Its older review shell is retained only through
`KINEMA_DESKTOP_LEGACY=1`; its SQLite database and discovery token are not the
standalone editor database or authentication mechanism. Native packaging remains
a separate acceptance gate, not a consequence of a passing web build.

## Retained legacy cloud architecture

The following describes the opt-in Worker/review implementation, not the normal
local launch. D1, R2, Mux, Workers AI and Vectorize references below belong to
that legacy deployment; local host behavior is described above.

Kinema is one Cloudflare Worker that serves a React app and an HTTP API, plus
three clients that talk to that API: the browser, a CLI and a desktop app.
This page is the map. Each directory's own comments and READMEs go deeper.

```
   Browser              CLI              Desktop             Agents (MCP)
       │                 │                  │                     │
       └──────── HTTPS: /api/*, /mcp, WebSockets, presigned R2 URLs ┘
                                   │
                    Cloudflare Worker (apps/worker/)
          ┌────────────┬──────────┼───────────┬──────────────┐
          D1           R2      Durable       Queues       Containers
     (Drizzle)    (originals,  Objects     (webhooks,     (QC: ffmpeg,
                review copies) (rooms)    imports, QC,     apps/qc-runner/)
                                         index, storage)
          │                                   │
       Vectorize + Workers AI            Mux (encode, play,
        (search index)                   webhooks back in)
```

## Directories

| Path | What lives there |
|---|---|
| `shared/` | The contract every side imports: core entities and common responses (`contract.ts`), scopes and event types (`api.ts`), the operation registry (`operations.ts`, one file per area in `operations/`), and resource-specific schemas (`schemas/`). |
| `apps/worker/` | The Worker. `app.ts` mounts one Hono router per area from `api/`; `index.ts` adds the cron, queue and Durable Object entry points. |
| `apps/web/` | The React app lives in `src/`, with TanStack Router in `src/routes/` and Query in `src/lib/queries/`. Vite serves static assets from `public/` and uses the root `index.html` entry. `/kitchen` renders every primitive and molecule. |
| `apps/cli/` | The `kinema` CLI (Bun). Typed against `shared/`, so it can't drift from the API. |
| `apps/desktop/` | Kinema Desktop (Electron): the web app plus a local host that runs the same `apps/worker/app.ts` against local shims for D1, R2, queues and Mux. |
| `apps/qc-runner/` | The container image the quality checks run in: ffmpeg plus a small Bun server. |
| `migrations/` | D1 migrations, in order. The schema they build is `apps/worker/db/schema.ts` and `apps/worker/db/schema/`. |
| `scripts/` | Self-host setup, doc generation, design-system lints and backfills. |
| `docs/` | The deploy guide, the video provider notes, the design principles, and the generated API reference and agent guide. |

## The operation registry

Every API endpoint is declared once in `shared/operations/*.ts`: its path,
method, scopes, request and response schemas, the events it emits, an example
and a description. That one entry drives:

- **enforcement**: scope and key-constraint checks (`apps/worker/api/enforce.ts`);
- **the audit log**: operation names;
- **the MCP server**: `/mcp` exposes operations as tools (`apps/worker/mcp/`);
- **the docs**: `/openapi.json`, `/llms.txt`, `/docs.md`, and the checked-in
  `docs/api.md` and `docs/agents.md` (`bun scripts/gen-docs.ts`).

A Hono route with no registry entry fails `apps/worker/test/registry.test.ts`, and
an API key calling it gets 403. To add an endpoint, add the entry first, then
the route.

## A request, end to end

1. **Auth** (`apps/worker/auth.ts`). A request carries an API key
   (`Authorization: Bearer knm_…`), a Better Auth session cookie (built-in
   sign-in, `apps/worker/signin/`), or a Cloudflare Access JWT (`AUTH_MODE=access`).
   API keys are stored by Better Auth's API-key plugin and checked with a
   single D1 read.
2. **Hot routes fold auth into the route's reads** (`apps/worker/api/prefetch.ts`):
   the key lookup and the route's first queries go to D1 as one batch, so the
   most common reads cost one database round trip.
3. **The route** reads and writes D1 through Drizzle, often batching related
   queries into one trip (`apps/worker/db/wave.ts`).
4. **Side effects** are events (`apps/worker/events/emit.ts`): they go to the event
   log (`GET /api/events`, server-sent events), to webhooks through a queue,
   and to the live rooms.

Every response carries `Server-Timing`, so the cost of each step is visible
from the client.

## Video lifecycle

1. **Upload.** Clients upload straight to R2 with presigned multipart URLs
   (`apps/worker/storage/r2.ts`); the Worker never proxies the bytes. The CLI and
   the desktop app make a review copy locally first, so review can start
   before a large original finishes.
2. **Encode.** The Worker asks Mux to pull the review copy from R2. Mux
   reports back through a signed webhook (`apps/worker/mux/webhook-verify.ts`); a
   cron job reconciles anything a webhook missed (`apps/worker/cron.ts`).
3. **Play.** The browser plays through Mux with short-lived signed tokens
   (`apps/worker/mux/tokens.ts`).
4. **Index and check.** Once a video is playable it's queued for the search
   index (frames, speech and shots into Vectorize, `apps/worker/media/index/`) and
   for quality checks when a runner is configured (`apps/worker/qc/`).
5. **Store.** Originals can move between R2 storage classes
   (`apps/worker/storage/tiering.ts`), and their SHA-256 can be re-verified.

## Realtime

Two Durable Objects (`apps/worker/rooms/`): `VideoRoom`, one per video, holds who
is watching and where their playhead is; `TeamRoom`, one per team, pushes
change signals to dashboards. Both use hibernating WebSockets, so idle rooms
cost nothing. The web app subscribes in `apps/web/src/lib/realtime/` and refetches
what changed.

## Kinema Desktop

`apps/desktop/src/main/` is the Electron main process: windows, the local file
watcher, card offload and auto-update. `apps/desktop/src/host/` runs the Worker's
own Hono app in a utility process, with local stand-ins for D1 (SQLite), R2
(files on disk), queues and Mux (an emulator that plays local files). That's
how the desktop app reviews local footage with the same API and UI as the
server. `apps/desktop/BRIDGE.md` documents what the web app can call through
`window.kinemaDesktop`.

## Conventions

- **Types flow from `shared/`.** Define core entities and common responses in
  `shared/contract.ts`. Group resource-specific schemas in
  `shared/schemas/<area>.ts`, as selects and storage do. Infer TypeScript
  types from those Zod schemas and use them across clients and the Worker.
- **One way to do each thing in the UI.** Pages compose `components/ui` and
  `components/kit`; `pnpm lint:ui-primitives` rejects raw `<button>` and
  `<input>` in feature code. Design tokens, type roles and their lints are in
  `apps/web/src/styles/` and `docs/design/principles.md`.
- **Comments explain why.** A file's header says what it owns and what it
  deliberately doesn't do.
- **Files adapted from [lawn](https://github.com/pingdotgg/lawn) (MIT)** say so
  at the top.
