<p align="center">
  <img src="docs/assets/kinema.svg" alt="Kinema" width="304">
</p>

![A reviewer circles a color chart at 00:09:12 in Kinema and asks the editor to match camera B to that frame.](docs/assets/waterfront-review.png)

Kinema is a self-hosted video review room and editor. Import footage, play and compare cuts, leave timestamped comments and drawings, save revisions, and export video or editable timelines. The default app and service run locally: PostgreSQL stores project data, files stay on your disk, and FFmpeg handles media. No Mux, Cloudflare, R2, Workers, D1, Vectorize, cloud login or cloud credentials are required for the local core.

## Run locally

Install Node.js **22.18 or later**, pnpm 10, PostgreSQL server tools (`initdb`, `pg_ctl`, `postgres`) and FFmpeg (`ffmpeg`, `ffprobe`). Make the native tools available on PATH, or configure explicit paths as described in [.env.example](.env.example). Use a normal, non-root OS account. Installing dependencies requires access to the package registry; running the installed local core does not require internet access. Setup does not download native runtimes or models.

```sh
pnpm install --frozen-lockfile
pnpm run setup
pnpm dev
```

Use **`pnpm run setup`**, not `pnpm setup` (pnpm's own installer). Setup builds the local app only; it does not initialize PostgreSQL or verify native tool availability. Run `pnpm start` afterwards to start that build, or use `pnpm dev` to rebuild and start. Open [http://127.0.0.1:5297/editor](http://127.0.0.1:5297/editor). Complete owner setup using the local setup token; the durable identity and token are stored privately in `.kinema/host-identity.json`. Never share that file or commit it.

Normal host startup automatically initializes a private PostgreSQL cluster on first use, starts it, and applies migrations before accepting requests. There is no `createdb` step and no required `DATABASE_URL`. Subsequent starts reuse the same data, owner identity and project history. Keep `.kinema/` (or your configured `KINEMA_DATA_DIR`) and original media; do not delete them to fix startup. PostgreSQL major-version changes require a backed-up migration, not reinitialization. [Hosting, recovery and backup details](docs/editor-hosting.md).

To build once and run the built app:

```sh
pnpm build
pnpm start
# pnpm preview also starts the built local host
```

Environment configuration is optional. `DATABASE_URL` selects an explicitly managed external PostgreSQL database instead of the private cluster; Kinema applies its migrations but does not create, start or stop that external server. Choose approved local media directories with `KINEMA_MEDIA_ROOTS`. See [.env.example](.env.example) and the [hosting guide](docs/editor-hosting.md) for paths, watches, service deployment and HTTPS. The default listener is loopback-only; do not expose it directly to the internet.

## Offline core and optional connections

Local import, playback, review, saved edits and export do not require a model account. Autonomous model-assisted requests require the configured online ChatGPT/Codex connection; Google Drive import requires Google authorization and internet access. Neither is advertised as offline. Existing local originals remain available without Drive. Optional local speech transcription requires a separately installed Whisper executable and model; missing speech support is reported as unavailable, not generated remotely.

The [product plan](docs/standalone-editor.md) and [implementation specification](docs/editor-implementation.md) state the intended workflow. The [acceptance ledger](docs/editor-acceptance.md) separates tested behavior from remaining real-provider, native and browser gates. A successful source build is **not** proof of a ready-to-distribute Mac package. The [desktop guide](apps/desktop/README.md) explains Host / Connect and the still-required bundled-runtime verification.

## Develop and integrate

[Local agent API](docs/editor-control.md) covers starting Kinema, importing footage, reading timelines, requesting edits and exporting finished cuts.

See [CONTRIBUTING.md](CONTRIBUTING.md) for checks and [ARCHITECTURE.md](ARCHITECTURE.md) for the local host and retained legacy surfaces. The [CLI](apps/cli/README.md), [generated review API](docs/api.md) and [agent reference](docs/agents.md) describe the shared review interface; some provider-specific operations remain legacy-only and are not prerequisites for local editing. Open `/kitchen` to inspect UI components.

The former Cloudflare/Mux deployment remains a separate, explicitly opt-in legacy path. Its credentials, remote provisioning and charges do not apply to the normal local commands. See [legacy deployment](docs/deploy.md) and [video providers](docs/video-providers.md).

## License

Kinema is licensed under the [MIT License](LICENSE). It was inspired by [pingdotgg/lawn](https://github.com/pingdotgg/lawn). Files adapted from Lawn credit it at the top.

The waterfront frame comes from Cine3. [Third-party notices](THIRD_PARTY_NOTICES)
