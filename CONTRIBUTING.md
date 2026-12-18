# Contributing

Thanks for helping. This page covers setting up, the checks a change must
pass, and the few rules that keep the codebase consistent. Read
[ARCHITECTURE.md](ARCHITECTURE.md) first for the map.

## Set up

Follow "Run locally" in the [README](README.md). The CLI and the desktop app have
their own setup in [apps/cli/README.md](apps/cli/README.md) and
[apps/desktop/README.md](apps/desktop/README.md).

The default launch uses private PostgreSQL automatically, not local Wrangler/D1.
Do not require `DATABASE_URL`, cloud credentials or manual database creation for
normal setup. Do not silently download native tools or reset persistent state.

## Checks

Every change must pass:

```sh
pnpm build                              # standalone client + host, no cloud credentials
pnpm editor:typecheck                   # standalone host
pnpm editor:test --unit-only            # component checks, not native acceptance
pnpm check                              # web app, retained Worker, shared, scripts
bun test apps/cli                       # the CLI
bun test scripts                        # the setup script, if you touched it
pnpm --dir apps/desktop test            # the desktop app, if you touched it
pnpm --dir apps/desktop exec tsc --noEmit
```

For native integration acceptance, run `pnpm editor:test` with a disposable
PostgreSQL test database via `HOST_TEST_DATABASE_URL`, and installed PostgreSQL
dump/restore tools, FFmpeg and Bun. This explicit **test** database is separate
from automatic normal app startup. Unit-only skips are not end-to-end proof.
See [the acceptance ledger](docs/editor-acceptance.md) for remaining gates.

`scripts/smoke.ts` is a **legacy cloud smoke test**: it uses real R2 and Mux,
creates/deletes test resources, and defaults to the legacy port 5296. Its old
`pnpm dev` comment refers to what is now `pnpm cloud:dev`; it is not a local-core
acceptance test and must not be run expecting offline behavior. Desktop legacy
smoke tests likewise do not establish standalone Host / Connect acceptance.

The repo sets `minimum-release-age` in `.npmrc`: pnpm won't install a package
version published less than a week ago. If an older pnpm stops with
`ERR_PNPM_MISSING_TIME`, its cached metadata predates the setting; update
pnpm, or install once with `--config.cache-dir` pointing at an empty folder.

`pnpm check` runs the type checker, Biome, three design-system lints and the
Vitest suites. If you changed an operation in `shared/operations/`, also run
`bun scripts/gen-docs.ts` and commit the regenerated `docs/api.md` and
`docs/agents.md`.

## Rules

- **Every API endpoint is declared in the registry** (`shared/operations/`)
  with its scopes, schemas, an example and a description, before the route
  exists. `apps/worker/test/registry.test.ts` fails otherwise.
- **Types come from `shared/`.** Don't redefine a request or response shape
  in the Worker, the web app or the CLI.
- **Database changes are migrations.** Standalone PostgreSQL migrations belong
  in `apps/host/migrations`; never apply the root SQLite migrations to PostgreSQL.
  For the retained legacy Worker, change the schema in `apps/worker/db/`,
  run `pnpm cloud:db:generate` (or write the SQL by hand for a data migration), and
  add it as the next numbered file in `migrations/`. Never edit a migration
  that has shipped.
- **UI is composed from the design system.** Use `apps/web/src/components/ui` and
  `apps/web/src/components/kit`; if neither fits, add a variant there rather than a raw
  `<button>` or `<input>`. Use tokens and type roles, never raw sizes or
  colours. The lints enforce this; [docs/design/](docs/design/) explains the
  rules.
- **Comments say why.** Explain decisions and constraints, not what the next
  line does.
- **Tests come with fixes.** A bug fix includes a test that fails without it.

## Commits and pull requests

Commit messages follow `type(area): summary`, for example
`fix(api): videos.list?ids= takes its documented 100 ids`. Types are `feat`,
`fix`, `perf`, `docs`, `chore` and `test`. Keep one change per pull request,
and say in the description what you tested.

Report security problems privately, as [SECURITY.md](SECURITY.md) describes,
not in an issue.
