# Standalone editor hosting

The editor shell is the default desktop entry. `KINEMA_DESKTOP_LEGACY=1` retains
the previous cloud/local review shell; hidden benchmark runs also retain that
path. These paths do not share database directories. The standalone host and
client builds are separate deliverables: a successful shell build does not prove
that the complete editor or a native Mac package works.

## Normal local launch (Mac or Linux source checkout)

Install Node 22.18+, pnpm 10, PostgreSQL server tools (`initdb`, `pg_ctl`,
`postgres`) and FFmpeg (`ffmpeg`, `ffprobe`) using an approved installation.
Run as a non-root user with those tools on PATH, or supply the absolute
`KINEMA_POSTGRES`, `KINEMA_INITDB`, `KINEMA_PG_CTL`, `KINEMA_FFMPEG` and
`KINEMA_FFPROBE` overrides. The app does not download native tools.

```sh
pnpm install --frozen-lockfile
pnpm run setup
pnpm dev
# Alternatively, build once and run the built app:
pnpm build
pnpm start
```

`pnpm setup` is pnpm's own command: use `pnpm run setup`. Setup builds only;
it does not initialize the database or preflight native tools. `pnpm start`
(or `pnpm preview`) starts the built app. The normal dev command
builds and runs the standalone host, not the Cloudflare Vite plugin. Open
`http://127.0.0.1:5297/editor` and complete owner setup with the private token in
`.kinema/host-identity.json`. The normal listener is loopback-only. `/health`
is a readiness probe, not an authenticated playback test.

With `DATABASE_URL` unset, launch initializes the private cluster only when new,
starts it and applies PostgreSQL migrations before listening. State persists in
`KINEMA_DATA_DIR` (default `.kinema` in the repository root for the package
commands; relative to the working directory for direct host invocation). Use the
same directory on every restart; preserve it and all media when upgrading.
There is no manual `createdb`, database login or cloud credential prerequisite.
The existing private PostgreSQL manager is reused rather than introducing a
second SQLite backend. PostgreSQL's installed tools remain an explicit prerequisite.

An explicit `DATABASE_URL` opts into an externally administered PostgreSQL
server. Kinema migrates that database but never initializes, starts or stops its
server. Provision it separately only in this opt-in mode. Do not point the host
at an unrelated database. Environment examples in `.env.example` are optional;
export selected variables in the process environment (or use your service's
protected environment file). Do not assume an arbitrary shell loads that file.

Local upload/import, playback, review and export require neither Mux nor
Cloudflare. AI-assisted requests require the configured online model connection;
Drive import requires authorized Google access. Offline use does not synthesize
model replies or access remote Drive files. See the acceptance ledger for actual
integration evidence rather than treating these commands as a packaging claim.

## Shell and host contract

The local setup page is `kinema-editor://setup/`. Only its main frame in the
setup window can call `window.kinemaEditorShell.invoke(action, origin?)`, with
`host`, `connect`, `roots`, `stop`, or read-only `state`. The result is `{origin?: string,
roots?: string[]}`. This is **not** an extension to the privileged review bridge.
The existing web review/editor interface loads unchanged in a second window with
no preload, no Node integration and no filesystem bridge. Remote servers cannot
invoke native folder selection, launch programs, read local agent keys or access
the old `kinema-local` API. Each server origin has a separate persistent Electron
session. The host must additionally scope application caches by authenticated
identity and revoke device sessions server-side.

**Host on this Mac** starts private PostgreSQL, then the headless host. **Connect
to server** accepts an HTTPS origin only and starts neither PostgreSQL nor media
workers. It uses the server's normal device sign-in. Host switching while hosting
requires stopping the local host explicitly. The Kinema menu always returns to
Host / Connect. Closing the editor/setup windows on Mac leaves hosting active.
Quitting or stopping warns that devices disconnect and work pauses. Sleep cannot
be prevented reliably (especially closing the lid): keep the Mac awake and on
power for long jobs. Resume checks health and exposes a restart action on failure.

The host entry is `apps/host/src/main.ts`, built as `dist/host/main.mjs`.
It must run both in Node on Linux and Electron's Node utility process on Mac;
no renderer or Electron GUI imports belong in that entry. It must accept SIGTERM
and, when `process.parentPort` exists, `{type:"shutdown"}` messages, stop accepting
work, finish/abandon leases safely, close listeners and database pools, then exit.
The shell waits 15 seconds before terminating a nonresponsive child. `/health`
must return 2xx only after migrations and HTTP startup complete; it must not
require owner sign-in and must not disclose secrets. On Mac, its JSON must echo
`{instanceId: process.env.KINEMA_HOST_INSTANCE_ID}` so the shell cannot accidentally
trust a different service occupying the saved port. This instance identifier is
not an authentication credential. Recovery of durable jobs,
leases, events and cancelled work belongs in the host, not the shell.

Environment passed by the Mac shell:

- `DATABASE_URL`: private Unix-socket PostgreSQL connection; dedicated `postgres`
  database and `kinema` bootstrap owner within the private cluster.
- `KINEMA_DATA_DIR`: `userData/editor`, or explicit `KINEMA_DESKTOP_DATA_DIR`.
- `KINEMA_MEDIA_ROOTS`: JSON array of canonical, owner-picked directories.
- `KINEMA_ASSETS_DIR`: bundled `editor-client` directory.
- `KINEMA_BIND=127.0.0.1`, `KINEMA_PORT`, `KINEMA_ORIGIN`: local
  listener and public origin. The port is saved to preserve device sessions;
  if occupied, stop the conflicting process rather than silently changing hosts.
- `KINEMA_FFMPEG`, `KINEMA_FFPROBE`: absolute executable paths.

The host must enforce approved-root containment after resolving every media path
and symlink, not just trust the initial folder list. The renderer never supplies
host filesystem paths. The owner can change roots only while hosting is stopped;
a disconnected root must be selected again. The Mac launch is loopback-only;
remote publishing requires an explicitly configured HTTPS deployment, not opening
the database or an unprotected loopback port to the network.

## Packaging and first launch

Build the host and React client into `dist/host` and `dist/editor-client` first.
Provision the following **real, architecture-matched** runtime tree in `dist`:

```
dist/host/main.mjs
dist/editor-client/index.html
dist/tools/postgres/bin/{postgres,initdb,pg_ctl,psql,pg_dump,pg_restore}
dist/tools/postgres/{lib,share,...}
dist/tools/ffmpeg/bin/{ffmpeg,ffprobe}
```

Forge copies these directories outside ASAR into `Contents/Resources`. PostgreSQL
must include its complete relocatable runtime, shared libraries, extension files
and license notices, not just three executable files. FFmpeg must include needed
libraries, encoders and notices. The host bundle must include runtime dependencies
and migration resources. Forge preflight refuses missing executable/runtime
artifacts; it does not download or manufacture them. The shell never searches PATH
for host tools, even in development. Explicit absolute overrides are available:
`KINEMA_POSTGRES`, `KINEMA_INITDB`, `KINEMA_PG_CTL`, `KINEMA_FFMPEG`,
`KINEMA_FFPROBE`. Developer resources otherwise resolve from the root `dist` tree.
No installer or native signing/notarization proof is implied by this source change.

First launch creates owner-only (0700) state/socket directories, initializes a
UTF-8 database with local socket trust and rejected TCP authentication, and binds
PostgreSQL to no TCP addresses. Only the OS owner can traverse the socket directory.
Do not run the app as root. The initial owner account/session setup remains the
host's responsibility; do not expose bootstrap credentials in the setup page.

Host diagnostics stay in owner-only `host.log`; PostgreSQL diagnostics are in
`postgres.log`. Treat logs as private and rotate/archive them operationally.

The PostgreSQL major version must match `PG_VERSION`; upgrades must not run
`initdb` over an existing cluster. Stop hosting, take a complete backup, use the
PostgreSQL-supported major upgrade/restore procedure into a **new** directory,
verify the library, then switch. Preserve the old directory until verification.
If initialization was interrupted, inspect and back up its directory before any
manual repair. Never delete `postmaster.pid` merely because startup failed. If a
whole-app crash leaves PostgreSQL running, restart the host with the same data
directory: it can adopt that private cluster when no other host owns it. A second
live host for the same directory is rejected. Do not kill another live host or
remove its lock files to force startup. Long data paths use a private owner-only
socket directory under `/tmp`, stable across `TMPDIR` changes; inspect the cluster's
`kinema.conf` for the actual socket location when using administrative tools.

## Linux service

Templates live in `deployment/linux`. Install approved Node, PostgreSQL client/
server and FFmpeg versions separately; no template downloads tools. Create a
non-login `kinema` OS user. Place the built app in root-owned `/opt/kinema`, media
in `/srv/kinema-media` readable by that user, and configuration in
`/etc/kinema/host.env` (root-owned 0600). Leave `DATABASE_URL` unset to let normal service startup manage private
PostgreSQL under `/var/lib/kinema`; make the installed server tools available to
the service via PATH or explicit overrides. If opting into an external database,
configure its role/database separately, localhost/private socket only with SCRAM
authentication, and grant access only to the Kinema database. Use a migration
role separately if policy requires restricting DDL in the serving process.

For a fresh system, `sudo deployment/linux/install.sh --install /absolute/release`
installs the built `dist` tree, creates a restricted non-login user, preserves
existing configuration, and installs the service **without starting it**. It
refuses existing installations/accounts rather than mutating them unexpectedly.
The release must contain staged native tools and migration resources; provision
the installed PostgreSQL tools (not a manually initialized database). This command performs no downloads or package installation.
Review its changes before running it as an administrator.

Alternatively, install `kinema-host.service` under `/etc/systemd/system`, review every path and
then `systemctl daemon-reload && systemctl enable --now kinema-host`. It runs with
no capabilities, a read-only system and approved originals, no home access, and
only `/var/lib/kinema` writable. Add owner-approved read-only media mounts via a
service drop-in; change the JSON root allowlist too. Do not weaken ProtectHome to
make arbitrary home folders visible. PrivateDevices deliberately selects software
encoding; native hardware encoding requires a separate reviewed policy.

Use `journalctl -u kinema-host` for startup diagnostics. Run
`deployment/linux/healthcheck.sh` on the host; investigate failed health checks
before opening network access. Health is not proof of migration correctness,
authenticated playback, or end-to-end editing.

## HTTPS, streaming and devices

The nginx template includes TLS, HTTP redirect, HSTS, streaming responses without
buffering/caching, unbuffered uploads, Range/If-Range forwarding, long-lived
responses and WebSocket upgrade forwarding. Replace example names/certificates,
choose an upload-size budget, validate with `nginx -t`, and restrict the Node port
to loopback. The proxy overwrites forwarded headers; the application must trust
only that proxy, not arbitrary client-provided headers. PostgreSQL is never public.

The **host**, not Electron or nginx alone, must enforce secure/HttpOnly/SameSite
session cookies (with a deliberate loopback development exception), CSRF checks,
trusted origins for HTTP and WebSockets, CSP, authenticated media ranges and
per-device revocation, bounded uploads and application rate limits. A project URL
is not an access grant. Auth-specific rate limiting in nginx is supplemental;
confirm the deployed auth route prefix before enabling public access. Credentials
for model/Drive remain in protected host storage, not the browser or proxy config.

## Backup and restore

1. Stop the host service (or desktop hosting) to freeze writes, imports and jobs.
   Record application version, PostgreSQL major, media roots and migration version.
2. For an externally managed Linux database, run `pg_dump --format=custom --file=database.dump "$DATABASE_URL"`
   using a protected environment/passfile, never credentials pasted into shared
   terminal logs. For a private cluster on either OS, use matching tools and
   `pg_dump -h <socket-directory> -U kinema -d postgres -Fc -f database.dump` while
   its private database alone is running (read the socket directory from the
   cluster's `kinema.conf`). If it is stopped, archive the **entire
   stopped PostgreSQL directory** rather than starting a second server on it.
3. Back up the whole host state (including artifact/object stores and protected
   credential storage) and **all approved original media roots**. Encrypt backups,
   preserve permissions, record file counts/hashes and protect keys separately.
   A SQL dump alone does not restore footage. Never copy a live PostgreSQL data
   directory as an ordinary file backup.
4. Restart the original host only after the consistent snapshot is complete.
5. Restore into an isolated machine or filesystem namespace and a new database
   with matching versions. Preserve the original absolute paths for every media
   root and host-state directory inside that isolated environment: database media,
   root and artifact references contain absolute paths. Restoring bytes beneath a
   different directory alone does not relocate those references. No comprehensive
   path-remapping migration is supplied; do not repair them with a partial SQL
   replacement or silently fall back to the still-mounted original library. Use `pg_restore --exit-on-error --no-owner --dbname=<new database> database.dump`
   under the intended owner. Restore media/state with original ownership. Do not
   point two hosts at writable shared state or overwrite the only good library.
6. Start privately, run health and migration checks, compare counts and media
   fingerprints, sign in with a fresh device, play/seek an original and saved
   revision, inspect replies and restore a sequence. Rotate restored credentials
   and invalidate old device sessions before switching the production origin.

## Acceptance still required

The integration owner must run the host/database tests and desktop typecheck,
then exercise the setup UI in the integrated app. On native Mac: first launch,
missing-binary error, root selection, Host, close/reopen, quit warning, sleep/
resume, app crash recovery, PostgreSQL-major mismatch, join an HTTPS host, and
confirm the remote page has neither desktop bridge and starts no local database.
On Linux: validate the systemd/nginx configuration on the target OS, restart,
second-device sign-in/revocation, authenticated Range/upload/WebSocket behavior,
software encoding and a real backup/restore rehearsal. These are pending until
performed against the assembled runtime; no bundled binary or native proof is
claimed here.

## Standalone build commands

Run with the repository's approved Node runtime (Node 22.18+ with TypeScript
stripping, or newer). No Cloudflare build plugin is loaded:

```
node scripts/editor/generate-routes.ts
node scripts/editor/build.ts client
node scripts/editor/build.ts host
# Or build both, client first:
node scripts/editor/build.ts
KINEMA_TOOLS_SOURCE=/absolute/approved/runtime node scripts/editor/stage-tools.ts darwin arm64
```

Route generation uses the generator already pinned through the TanStack router
plugin and must precede `tsc -b` on a clean checkout. Existing package scripts `editor:routes`, `editor:build`,
`editor:build:client`, `editor:build:host` and `editor:stage-tools` expose these
commands. `pnpm build` builds the standalone client and host; `pnpm start` runs
them with automatic local database startup. Typecheck generates routes first.
The client uses the existing root HTML, React entry, public assets, styles and
routes, emits `dist/editor-client`, and uses same-origin API requests rather than
inheriting a cloud `VITE_API_ORIGIN` from local environment files. The host build
emits `dist/host/main.mjs`, bundles JS dependencies, preserves Node builtins and
rejects Cloudflare runtime imports. The host build copies `apps/host/migrations` into `dist/host/migrations`
and refuses a missing/empty SQL migration tree. Override its source with
`KINEMA_MIGRATIONS_SOURCE` when integrating the database agent's migration path.
The runtime must resolve `./migrations` relative to `import.meta.url` in the built
entry, not the working directory. Do not point this setting at the root SQLite
`migrations` directory; only the PostgreSQL migration tree belongs here.

Tool staging requires complete `postgres/` and `ffmpeg/` subdirectories, checks
executable permissions, platform/architecture headers, PostgreSQL bootstrap data,
and internal relative symlinks, and records SHA-256 hashes. It rejects script
wrappers (including local development wrappers), escaping/absolute symlinks,
universal Mach-O binaries, and replacement of an existing `dist/tools`. It never
downloads or executes supplied binaries. This structural check is not proof of
relocatability: test shared-library resolution, `initdb`, restart, psql, software
encoding and licensing on the target OS before packaging. Stage separately for
each target architecture. Source the full approved runtime, not `.hoplite` test
wrappers.

### Approved-root background indexing

Set `KINEMA_MEDIA_ROOTS` to the JSON array of approved absolute host directories.
To watch one of those directories, set `KINEMA_WATCH_ROOTS` to a JSON array of
`{"id":"stable-root-id","projectId":"existing-project-id","path":"/approved/root"}`.
Each watched path must exactly match an approved root and cannot contain symlinks.
The owner must first create the target project. The host waits for owner setup,
then polls stable files without copying or modifying originals. Root identities
cannot be rebound to another project; use a new ID for a new mapping. Missing or
changed files remain unavailable to saved revisions until explicitly verified
and relinked. A matching filename or moved file never silently replaces them.
Shutdown drains active indexing and maintenance before closing PostgreSQL.

For the approved sandbox publication tooling, run `bash scripts/editor/github-cli.sh`.
It installs the pinned official GitHub CLI only after verifying release checksums;
it does not provision credentials or change repository authorization.

### Optional local speech evidence

For speech evidence, provision an approved OpenAI Whisper CLI-compatible executable and
model on the host, then set both `KINEMA_WHISPER_EXECUTABLE` and
`KINEMA_WHISPER_MODEL` to their absolute paths. Kinema does not download either
or fall back to hosted audio inference. Inspections are bounded to five minutes;
missing configuration or files is reported as unavailable, not silent dialogue.
Actual transcription accuracy remains dependent on the installed model.
