# Video providers

## Default local media

The standalone host uses files on disk and installed FFmpeg/ffprobe for media,
with authenticated same-origin playback and range requests. It needs no Mux
account, R2 bucket, provider webhook or `VIDEO_PROVIDER` configuration. Optional
local transcription needs separately supplied Whisper tools/model. See the
[hosting guide](editor-hosting.md).

## Legacy hosted providers (opt-in)

The remainder documents the retained Worker provider interface, not the local
host default. Provider-specific API names remain for compatibility.

The legacy Worker hands encoding, playback, thumbnails, captions and clip renditions to
a hosted video service. The Worker reaches it only through one interface,
`VideoProvider` (`apps/worker/video/provider.ts`), chosen by the `VIDEO_PROVIDER`
var (`apps/worker/video/select.ts`, default `mux`). Mux is the only
implementation so far.

| Piece | File |
| --- | --- |
| The interface and its provider-neutral types | `apps/worker/video/provider.ts` |
| Picking the provider from `VIDEO_PROVIDER` | `apps/worker/video/select.ts` |
| WebVTT parsing and caption formats (provider-neutral) | `apps/worker/video/captions.ts` |
| The webhook route: verify, parse, apply | `apps/worker/webhooks/video.ts` |
| Mux: the provider object | `apps/worker/mux/provider.ts` |
| Mux: every HTTP call to `api.mux.com` (one `MUX_API`, one auth) | `apps/worker/mux/client.ts` |
| Mux: signed playback, thumbnail, storyboard, text-track and MP4 URLs | `apps/worker/mux/tokens.ts` |
| Mux: webhook signature check and event mapping | `apps/worker/mux/webhook-verify.ts` |

## What a provider does

- **Ingest:** create an asset from an R2 presigned URL, with a resolution cap
  (`1080p` or `2160p`) and generated English captions requested at ingest.
- **Status:** read an asset (status, playback id, duration, size, frame rate,
  codec, tracks), and the input video's size.
- **Delete** an asset.
- **Signed URLs:** a playback session (HLS, thumbnail and storyboard tokens,
  capped at a resolution), thumbnails at given times, the storyboard, text
  tracks, and static MP4 renditions.
- **Static MP4 renditions:** read and request one at a resolution.
- **Clips:** create a clip of a range, poll it until its MP4 is ready, delete it.
- **Captions:** request generated captions for an audio track, and fetch a
  text track as cues.
- **Shot detection (optional):** `shots` may be absent. Without it the media
  index samples frames evenly instead of per shot (`apps/worker/media/index/pipeline.ts`).
- **Webhooks:** verify a delivery and parse it into a provider-neutral event
  (`asset`, `index`, `notice` or `ignored`).

`capabilities` says which optional features a provider has (`shots`,
`generatedCaptions`, `clips`, `staticRenditions`, `storyboards`). The web app
doesn't read it yet.

## Adding a provider

1. Implement `VideoProvider` in `apps/worker/<provider>/`, keeping every HTTP call
   in one client module.
2. Add its id to `VideoProviderId` and `VIDEO_PROVIDER_IDS`, and a branch in
   `apps/worker/video/select.ts`.
3. Add its secrets to `.env.example`, then regenerate the Worker's types:
   `pnpm exec wrangler types apps/worker/worker-configuration.d.ts --env-file .env.example --strict-vars=false`.
4. Point its webhook at `/webhooks/mux` (the path is shared; see below), or
   mount `videoWebhookRoutes` at a second path in `apps/worker/app.ts`.
5. Port the web player (below).

## Still named after Mux

These keep their names so the database and the public API don't change. A
later rename to provider-neutral names would go here, each as an
expand/contract change (add the new name, write both, switch readers, then
drop the old one in a later release):

- **D1 columns** (`apps/worker/db/schema*.ts`, `migrations/`):
  `videos.mux_asset_id`, `videos.mux_playback_id`,
  `videos.pending_mux_asset_id`, `videos.mux_input_role`,
  `videos.mux_last_polled_at`, `clips.mux_asset_id`, `clips.mux_playback_id`,
  `proxy_renditions.mux_asset_id`.
- **API fields and codes** (`shared/contract.ts`, `shared/schemas/*.ts`,
  `shared/operations/*.ts`): `muxAssetId` and `muxPlaybackId` on videos and
  clips, the `mux_error` error code, the playback session's token fields
  (described as tokens for `stream.mux.com` / `image.mux.com`), the storage
  report's `mux`,
  `muxMonthly` and `muxAsset` fields (`shared/schemas/storage.ts`), and
  the examples' `image.mux.com` / `stream.mux.com` URLs.
- **Worker internals:** `applyMuxAsset` and `reconcileMuxAssets`
  (`apps/worker/media/process.ts`, `apps/worker/cron.ts`), the `mux` Server-Timing span,
  and some user-facing messages ("The Mux asset no longer exists.").
- **Paths:** the webhook route is `/webhooks/mux`, and conform proxies name a
  rendition `<resolution>.mp4` (`apps/worker/api/conform.ts`), Mux's naming.

## Out of scope: the web player

The web app plays and previews through Mux directly; a second provider needs
these ported:

- `@mux/mux-player-react`: `apps/web/src/components/molecules/player/player-surface.tsx`,
  `player-store.ts`, `storyboard-preview.tsx`, `player-surface.css`,
  `apps/web/src/components/stringouts/stringout-player.tsx`,
  `apps/web/src/components/video/video-page.tsx`, `apps/web/src/components/video/compare-page.tsx`.
- `image.mux.com` / `stream.mux.com` URLs built in the browser:
  `apps/web/src/lib/queries/videos.ts` (thumbnails),
  `apps/web/src/components/molecules/media/media-thumbnail.tsx` (storyboard VTT), and
  the preconnect hosts in `apps/web/src/routes/t/$teamSlug/v/$videoId/index.tsx` and
  `compare.tsx`.
- The desktop app's in-process Mux emulator (`apps/desktop/src/host/mux/`) stands
  in for `api.mux.com`, `image.mux.com` and `stream.mux.com`.
