# Contributing

Thanks for helping. This page covers setting up, the checks a change must
pass, and the few rules that keep the codebase consistent. Read
[ARCHITECTURE.md](ARCHITECTURE.md) first for the map.

## Set up

Follow "Develop" in the [README](README.md). The CLI and the desktop app have
their own setup in [apps/cli/README.md](apps/cli/README.md) and
[apps/desktop/README.md](apps/desktop/README.md).

## Checks

Every change must pass:

```sh
pnpm check                              # web app, Worker, shared, scripts
bun test apps/cli                       # the CLI
bun test scripts                        # the setup script, if you touched it
pnpm --dir apps/desktop test            # the desktop app, if you touched it
pnpm --dir apps/desktop exec tsc --noEmit
```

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
- **Database changes are migrations.** Change the schema in `apps/worker/db/`,
  run `pnpm db:generate` (or write the SQL by hand for a data migration), and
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
