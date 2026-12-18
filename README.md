<p align="center">
  <img src="docs/assets/kinema.svg" alt="Kinema" width="304">
</p>

![A reviewer circles a color chart at 00:09:12 in Kinema and asks the editor to match camera B to that frame.](docs/assets/waterfront-review.png)

Kinema is a self-hosted video review room for editors, their teams and the agents they work with. Draw on a frame, leave a note across a stretch of dialogue, then compare the next cut side by side with the last one. Each version keeps its own discussion.

Keep the camera originals alongside the edits. Search for a spoken line or a shot, pull selects and send a stringout back to your editor. Kinema stores the originals in your Cloudflare R2 bucket and uses Mux for encoding and playback.

The [Kinema Editor plan](docs/standalone-editor.md) and [implementation roadmap](docs/editor-implementation.md) cover the proposed standalone Mac and Linux editor, autonomous shot selection from Google Drive and editable timeline export to DaVinci Resolve. The instructions below cover the current review app.

## Deploy Kinema

You'll need [Node.js](https://nodejs.org/) 22.12 or later, [pnpm](https://pnpm.io/installation) 10 and a Cloudflare account with Workers Paid, R2 and a workers.dev subdomain. In [Mux](https://dashboard.mux.com/), go to Settings → Access Tokens and create a token with **Mux Video Read and Write** and **System Write**.

From the repository root, run

```sh
pnpm install --frozen-lockfile
pnpm run setup
```

Sign in to Cloudflare, choose a deployment name and enter the Mux token ID and secret when prompted. The defaults give you a workers.dev address with optional quality checks turned off.

Once setup creates your bucket, open R2 Object Storage → Overview → Manage API tokens. Create an account token with **Object Read & Write** limited to that bucket. Paste its Access Key ID and Secret Access Key into the terminal.

Open the printed `/setup` link and use the one-time token to create the first admin. Create a folder, upload a cut and leave a note on the timeline. Click the note to jump back to that frame.

Run `pnpm run setup` again to update Kinema. The shorter `pnpm setup` runs pnpm's own installer. [Custom domains, quality checks and Cloudflare Access](docs/deploy.md)

## Review a cut with an agent

An agent can read a note together with the frame, drawing, replies and surrounding transcript. Create a scoped key in Settings → API keys and connect your agent to the [MCP server](docs/agents.md#mcp) at `/mcp`. For a first pass, give it a prompt like this

```text
Read the open notes on the latest cut of “Camera test” in Waterfront.
Show me the frame behind each note. Group the changes by picture and
sound, and flag anything you need me to decide before the next pass.
```

If you edit in Cine3, run Cine3 setup with `CINE3_KINEMA=1` and your server URL in `KINEMA_SERVER`. Pass `KINEMA_API_KEY` to Codex or Claude Code through its environment. Your agent can then publish a new version and reply to the original notes from the editing project.

## Start reviewing while the originals upload

On an Apple silicon Mac, the CLI makes a 1080p review copy of each clip with the hardware encoder and sends those copies first. Your team can start picking takes while the originals upload. If the connection drops, `kinema resume` picks up from the last completed part.

Install the [CLI for macOS or Linux](https://github.com/usehoplite/kinema/releases/latest) and FFmpeg. To build the CLI from source on Apple silicon, install [Bun](https://bun.sh/) 1.3 or later and run `pnpm cli:install` from the repository root.

Use your server URL, file and folder ID below. The login prompt takes an API key from Settings → API keys. On Linux, add `--no-proxy` to upload the original directly.

```sh
kinema login --key --server https://kinema.example.com
kinema upload C0040.MP4 --folder f_waterfront
```

The [CLI](apps/cli/README.md) also handles camera metadata, source timecode, checksums and conform maps. [Kinema Desktop](apps/desktop/README.md) can offload camera cards and open local renders for review before you upload them.

## Develop

```sh
pnpm install
cp .env.example .env.local   # set SETUP_TOKEN in .env.local
pnpm db:migrate:local
pnpm dev
```

Open [localhost:5296/setup](http://localhost:5296/setup) to create your account.

<details>
<summary>Local credentials and services</summary>

- Sign in with `pnpm exec wrangler login`. Local search uses Workers AI and the `kinema-media` Vectorize index in your Cloudflare account. Setup creates that index with the default deployment name.
- To skip sign-in locally, set `AUTH_MODE=access` and put your email in `DEV_ACCESS_EMAIL`. Add it to `ADMIN_EMAILS` for admin access. Requests to localhost then act as that user.
- Uploads and playback use R2 and Mux even locally. Set `R2_*` and `MUX_*` in `.env.local`. You can work on folders, comments and the API and run the tests without those credentials.

</details>

Run `pnpm check` before sending a change. The setup tests and docs generator also use Bun. See the [contributing guide](CONTRIBUTING.md) and [architecture](ARCHITECTURE.md).

The [API contract](shared/contract.ts) and [operation registry](shared/operations.ts) are shared across clients. The [agent guide](docs/agents.md) has worked examples for the [HTTP API](docs/api.md), webhooks and live events. Open `/kitchen` in a running instance to browse the UI components.

## License

Kinema is licensed under the [MIT License](LICENSE). It was inspired by [pingdotgg/lawn](https://github.com/pingdotgg/lawn). Files adapted from Lawn credit it at the top.

The waterfront frame comes from Cine3. [Third-party notices](THIRD_PARTY_NOTICES)
