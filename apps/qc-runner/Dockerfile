# syntax=docker/dockerfile:1
# Kinema QC runner: pinned static ffmpeg + ffprobe 9.1 and a tiny Bun HTTP
# server (server.ts) that runs the checks in shared/qc.ts. One container per
# QC run (apps/worker/qc/container.ts); it exits after reporting.
#
# wrangler deploy builds it from the repo root (wrangler.jsonc
# image_build_context "."), so it can copy shared/qc.ts. By hand:
#   docker build --platform linux/amd64 -f apps/qc-runner/Dockerfile -t kinema-qc-runner .
#
# Local development (wrangler dev doesn't start containers here):
#   docker run --rm -p 8787:8080 -e QC_EXIT_AFTER_JOB=0 kinema-qc-runner
# then in .dev.vars: QC_RUNNER_URL=http://localhost:8787 and
# QC_CALLBACK_ORIGIN=http://host.docker.internal:5296 (the dev server, as the
# container sees it).

# ffmpeg 9.1 static build (multi-arch manifest pinned by digest).
FROM mwader/static-ffmpeg:9.1-1@sha256:52d9dd0ea1d6521e6205634f27bb187860b1c5a4bb8f7f1279aded27184ae138 AS ffmpeg

FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b
COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
WORKDIR /app
COPY shared/qc.ts shared/qc.ts
COPY apps/qc-runner/server.ts apps/qc-runner/server.ts
USER bun
ENV PORT=8080
EXPOSE 8080
CMD ["bun", "apps/qc-runner/server.ts"]
