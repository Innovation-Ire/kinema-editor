# Kinema Editor

Planning draft · [Implementation roadmap and acceptance tests](editor-implementation.md) · [Current Kinema architecture](../ARCHITECTURE.md)

## Product decisions

Kinema Editor is a standalone Mac app that can host projects itself or connect to a Linux service running on a dev box or home server. A project link opens in the browser or the Mac app. Both clients support playback, comments, drawings, prompts and agent replies. Connected devices show the same project history and shared cut.

The first release is for one person using multiple computers. The owner connects their ChatGPT account for Codex on the project host and directs the agent from any signed-in Kinema client. The target model is **GPT-6.3 Astra** with **High** reasoning. The host runs requested edits autonomously and advances the current cut after preview validation. No API key is required.

The host stores source media, project data, discussion and renders. Local import, playback, commenting, saving and export work without Cloudflare, Mux or a model connection. Hosted inference requires internet access. Every saved edit can produce a finished MP4 or an editable timeline for DaVinci Resolve and compatible editors. The workflow below proposes how to implement these decisions.

## Personal access across devices

Use one Kinema owner identity with separate, revocable sessions for the Mac app and each browser. A project URL opens the same project after sign-in. It contains no model credentials and grants no permissions by itself. A new computer signs in to Kinema and can pick up existing threads without a separate model connection. Signing out of one client leaves the others connected.

A project has one active host. For example, with the Linux home server hosting, the owner can start an edit on a Mac, close the Mac and follow up in a browser elsewhere. Only the server needs to stay online. If the Mac itself hosts, it must stay awake. Each client controls its own playhead while sharing revisions, comments and job status.

Keep project roles for future collaboration. A separate reviewer's notes remain ordinary comments until the owner explicitly requests an edit. Multiple devices belonging to the owner all use the same permissions.

## One review session

1. On the Mac, open a project hosted on Linux, link the shoot's Google Drive folder and ask “Make a 30-second cut. Start wide and finish on the interview. Pick the best takes.”
2. The agent inspects local and linked footage, selects shots and ranges, downloads the chosen originals to Linux and replies with a playable first cut. If it cannot identify the interview, it asks which clip to use.
3. On another computer, open the project link in a browser, sign in as the same owner, mark two seconds at 00:12 and request “Lose this pause but keep the laugh” in a comment thread.
4. The host saves the request against version 1. The browser can close while the agent works. If it cannot locate the laugh reliably, the agent asks for a more precise endpoint in the thread.
5. On success, the host publishes version 2 automatically. The agent replies in the original thread with the measured change, a link to the affected section and a comparison with version 1.
6. Reopen that thread on the Mac and say “Keep half a second more.” The next edit uses version 2 as its starting point. Undo and both export options are available from either client.
7. Choose **Export → Editable timeline**, select version 3 and open it in DaVinci Resolve. Relink the camera files or use a package containing the media. Extend a shot, reorder two clips and adjust audio independently. The Kinema version stays intact.

## What triggers the agent

| Action | Proposed behavior |
| --- | --- |
| Comment or drawing | Pin discussion to the current revision and time range. No model call or edit. |
| Ask the agent | Reply in the thread with an answer or a clarifying question. Leave the cut unchanged. |
| Suggestion in a comment | Keep it as discussion until the owner invokes the agent in the thread. |
| Owner requests an edit from any device | Record the revision, range and instructions. Queue the request once and show its status across devices. |
| Agent finishes | Automatically advance the shared cut and reply with a playable comparison. Keep the original note attached to its version. |
| Undo or restore | Restore as a new revision, preserving the discussion and full history. |
| Export | Choose a finished MP4 or an editable timeline. Both use the selected revision even if a newer edit arrives. |

Keep the shared chat beside the player. A person can also ask the agent or request an edit from any timestamped comment thread. Show the selected range in the composer. Plain discussion stays between people unless someone explicitly invokes the agent.

For a comment request, save the originating comment ID, video ID, revision, selected time range and requester. Post clarifications, answers, failures and the final result as **Kinema Agent** in that same thread. Use the existing comment reply relationship (`parentId`) on the original video. A successful edit reply links to the affected time in the new revision and offers a comparison. The original conversation stays on the version the reviewer saw. A follow-up such as “keep half a second more” uses the prior result and the new speaker's permissions. Avoid duplicate replies on retries and never trigger another agent run from the agent's own reply.

## Let the agent choose footage

Link a Google Drive folder under project settings and allow the agent to source footage from it. Choose whether to include subfolders and set download and storage limits. The host can find newly uploaded material while the Mac app and browser are closed. Linking Drive is optional. Local projects can use the same shot selection workflow.

| What the owner requests | What the agent does |
| --- | --- |
| “Build a 45-second trailer from the shoot.” | Choose the takes, in and out points, order and pacing without requiring a shortlist. |
| “Smooth out this jump cut.” | Look for suitable coverage on its own, including in the linked folder if needed. Keep the speaker's audio continuous. |
| “Use the drone shot I just uploaded here.” | Refresh the folder, identify the requested shot and insert it at the comment range. Ask if several takes match equally well. |
| “Use only these three clips.” | Respect the selection and skip other sources. |
| “Try a different angle.” | Resolve the previous choice from the thread and replace just that occurrence. |

Use **Request edit** on a comment to start the work. Once authorized, the agent can search, inspect, import and cut without asking for approval per file. It checks the actual footage and explains its choice in the thread, including the selected source range and a link to the new cut. If it cannot find a suitable shot, it asks for guidance and keeps the previous version playable.

For example, the agent might reply “I covered 00:12–00:15 with the crowd wide from Camera B, 01:04–01:07. It hides the jump while keeping the interview audio. Compare versions 2 and 3.”

Drive access is read-only. Keep verified originals used in saved cuts on the host so those cuts can be restored or exported after Drive disconnects. See [Drive access, shot selection and failure tests](editor-implementation.md#linked-google-drive-footage-and-autonomous-shot-selection).

## Concurrent requests and recovery

Allow simultaneous sessions across devices. Process one edit at a time per sequence. Other edits stay visible in a queue. A clarification releases the queue until the owner responds. Questions and comments remain available during rendering.

Each request records the revision the person saw. When its turn comes, map the original range to the current cut using stable clip identifiers and source frames. If two requests conflict or the target has changed ambiguously, pause the affected request and ask the editor to clarify against the latest cut. Link both versions in the thread.

Persist the request, reply, edit batch and render job under one request ID. Record queued, working, awaiting clarification, rendering, published, cancelled and failed states. Check permission when enqueuing, before tool execution and again in the transaction that advances the shared version. If an editor loses access mid-render, do not publish their result. A failed render leaves the current cut playable. Recover interrupted work on restart without publishing twice. A disconnected client can rejoin the thread and see the result.

## Existing implementation

| Capability | Existing code | Remaining work |
| --- | --- | --- |
| Database and local files | `apps/worker/db/`, `apps/desktop/src/host/` | Port application data and media metadata to PostgreSQL. Retain the filesystem for media bytes. |
| Local media processing | `apps/desktop/src/host/mux/media.ts`, `stream.ts`, `images.ts` | Reuse probing and playback processing for the standalone runtime. |
| Media import | Desktop watcher and API import pipeline | Add a project-scoped Google Drive connector, resumable downloads and verified local copies. |
| Shot selection | Frame, speech and shot search | Inspect local and linked candidates, choose source ranges and record why they were used. |
| Agent tools | `apps/worker/mcp/`, `shared/operations/` | Call scoped inspection, edit and render operations from in-app chat. |
| Rough assemblies | Selects and stringouts | Add editable sequence state independent of shared selects. |
| Timeline interchange | `apps/worker/timeline/` | Add revision-based export with source references, trims, track placement and audio. Preserve existing review exports. |
| Accounts and invitations | `apps/worker/signin/`, `apps/worker/api/invites.ts` | Enforce project roles for both clients and all agent operations. |
| Review and presence | Comments, annotations, video rooms, team rooms | Associate review with sequence revisions and validate reconnect behavior. |
| Frontend | `apps/web/` | Bundle locally and add shared chat, change requests and revision comparisons. |

## Host account and usage

Connect the owner's account using [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) for eligible ChatGPT plan usage. Run inference requests from the owner's Mac or personally controlled Linux host. The owner authorizes Kinema to continue submitted jobs in the background. Every client uses the same host connection and the same plan allowance. Record each action under the owner and label replies as Kinema Agent.

On a Mac host, use the system browser and protected credential storage. On a headless Linux host, follow the [self-hosted VM setup](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms). Complete sign-in locally, provision the protected Kinema session securely and let the remote host manage refresh with its own stable host ID. Keep tokens out of project links, client responses, PostgreSQL and logs. A client connecting to an existing host needs only its Kinema session.

Check Astra High availability for the connected account. If sign-in expires or usage runs out, keep the request and previous cut accessible. Explain the issue in the thread, offer reconnection at the host and avoid duplicate jobs on retry. Do not silently switch model or billing method.

Extract frames, audio measurements and transcripts on the host. Send only relevant text and supported still images. Give the agent narrow project tools. Treat source text and ordinary comments as context. Derive permissions from the authenticated requester and action on every tool call. Limit usage per requester and project, support cancellation and keep the last playable cut accessible if the model connection fails.

## Storage, editing and rendering

Use PostgreSQL for all application data on both hosts, with `psql` for administration. On Mac, manage a private PostgreSQL instance with the app. On Linux, use a persistent server database. Only the host connects to PostgreSQL. Clients joining a project need no database installation.

Keep original files, proxies and renders on disk. A revision records which ranges of which sources play on each track. Trimming a clip leaves the original intact. The agent can insert, split, trim, move and remove clips and set audio levels. Support one picture track, linked source audio and separate music or dialogue in the first release.

Run FFmpeg on the host. Preview, final MP4 and timeline export share one saved revision and the same timing rules. Show progress and allow cancellation. An edit made during rendering creates a newer revision while the running export keeps its original inputs. See the [implementation roadmap](editor-implementation.md) for migrations, timing and publishing checks.

## Continue editing in another application

The first release targets OpenTimelineIO (`.otio`) for DaVinci Resolve and other compatible editors. Let the owner choose a small timeline file for footage already available on the editing computer, or a portable package with the referenced media for moving a project off the Linux host. Estimate the package size before copying media. Export the original clip ranges, track positions, gaps, audio and source timecodes. Keep review markers optional.

An exported sequence should let the editor extend a trimmed shot into unused footage, move a clip and adjust a separate music track. A flattened input can only expose the source ranges Kinema actually knows. Show missing sources, ambiguous relinks and unsupported features before export. See the [format priorities, media handoff and Resolve acceptance test](editor-implementation.md#editable-timeline-export).

## Standalone host and sharing

Use one authoritative host per project. Run the same service for both hosting options. It serves the bundled web client, authenticated API, previews, chat, agent tools and live events. Extract host initialization from Electron IPC and keep native file selection and window management in the Mac app.

| Mode | Project location | Availability |
| --- | --- | --- |
| Host on this Mac | Mac storage or attached drive | The Mac must stay awake with the service running. Closing a window can leave the service active. |
| Host on Linux | Persistent storage on a dev box or home server | The service runs without a desktop session and restarts on boot. Mac and browser clients can disconnect independently. |
| Join a host | The existing host keeps the project | Open a project link in a browser or paste it into the Mac app. The Mac app connects as a client and does not create a second project. |

For Linux projects, import from a configured host directory, transfer footage from the Mac or pull it directly from the linked Google Drive folder. A path on the Mac has no meaning on Linux. Check media availability and FFmpeg capabilities on the host. Support software encoding when hardware acceleration is unavailable. The project link identifies the host and project, and reconnecting fetches the latest authorized revision and missed messages.

Use a persistent HTTPS hostname through a tunnel or reverse proxy. Require a Kinema session for playback, comments and editing. Keep raw downloads restricted. The host must stay awake and remote playback consumes its upload bandwidth.

## What runs locally and what costs money

In the current deployment, Cloudflare Workers runs the API, R2 stores files and Mux handles video encoding and playback. Kinema's rooms and database coordinate review sessions. Shared storage alone cannot resolve competing edits. The existing desktop host already handles local files and media processing, but the standalone design still needs a packaged service, remote authentication, PostgreSQL and the editing workflow.

The proposed standalone path removes the need to pay for R2 storage, Mux processing and Cloudflare hosting. Budget for host disk space, backups, power and upload bandwidth. A portable export can temporarily require a second copy of every original it includes. Google Drive storage and hosted model usage remain subject to the connected accounts' allowances. Actual spend depends on library size, viewing hours, model use and the owner's existing plans.

## Release checks

1. Validate one account connected to a personal host. Start an Astra High request from the Mac app, close the client, read the reply in another computer's browser and confirm the same job ran once.
2. Port persistence to PostgreSQL and package the shared service with the Mac app and as a headless Linux service. Verify local import, playback, persistence and restart without Cloudflare or Mux.
3. Ask the agent in chat to remove the first two seconds of a clip. Check that the editor's request advances the cut automatically, the agent replies with the playable result, undo works and an MP4 exports without modifying the original.
4. Add multi-clip assembly, audio levels, range requests, comparison and restore. Export the same revision to MP4 and an editable Resolve timeline. Verify the cuts line up and the sources can be trimmed again. Check mixed frame rates, missing media, cancellations and render failures.
5. Test both clients against each host. Request an edit from a comment on one computer and ask a question in another thread on the second. Verify correct reply placement, independent playheads, shared revisions and reconnect behavior.
6. Sign out one client, submit conflicting edits from two devices and restart the host during export. Verify revoked sessions cannot issue new requests, stale changes cannot overwrite the current cut and completed work is never duplicated.
7. Give the agent a brief without preselecting footage. Add a new take to the linked Drive folder and request a replacement from a timestamped comment. Verify the chosen frames, explanation and unchanged dialogue. Disconnect Drive and export the saved cut with its originals.
