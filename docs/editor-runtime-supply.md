# Proposed Mac runtime supply (not delivered)

> This is the native **packaging supply** contract, not a prerequisite to run
> the source checkout. Normal local launch uses already installed PostgreSQL
> and FFmpeg tools and automatically manages its persistent database. See the
> [README](../README.md). No source acquisition, Mac build/signing or distribution
> is authorized by these instructions; the acceptance gates below remain separate.


Approval is pending for all source acquisition, compilation and execution below.
The existing approval covers Debian PostgreSQL 15.18 binaries, not Mac source
builds. This document authorizes nothing. The offline PostgreSQL recipe below can be
reviewed and fixture-tested without acquiring or executing upstream sources.
Actual native execution still requires separately granted approval.
Existing packaging completeness checks remain mandatory.

## Pinned candidate inputs

| Input | Source | SHA-256 |
| --- | --- | --- |
| PostgreSQL 15.18 | https://ftp.postgresql.org/pub/source/v15.18/postgresql-15.18.tar.bz2 | `11df0df97fe3ea4ba9a791faaf39cee1d2fe571e78885b5b55d8517d27c323b4` |
| FFmpeg 5.1.9 | https://ffmpeg.org/releases/ffmpeg-5.1.9.tar.xz | `d9b593bb2ba93d4b50f74177e0cdcd41747e708596367deed0c30348a71dd176` |
| x264 0.164 r3095 / baee400 | https://deb.debian.org/debian/pool/main/x/x264/x264_0.164.3095+gitbaee400.orig.tar.gz | `8b237e94b08c196a1da22f2f25875f10be4cff3648df4eeff21e00da8f683fc2` |

PostgreSQL's digest is published in the [official sidecar](https://ftp.postgresql.org/pub/source/v15.18/postgresql-15.18.tar.bz2.sha256).
FFmpeg's digest is corroborated by [pinned Homebrew metadata](https://github.com/Homebrew/homebrew-core/blob/d60feb67e5d9e0f279be47ad5dde0f70ba7d0189/Formula/f/ffmpeg@5.rb),
not yet independently checked against acquired bytes. Verify its [detached signature](https://ffmpeg.org/releases/ffmpeg-5.1.9.tar.xz.asc)
against the [official release key](https://ffmpeg.org/ffmpeg-devel.asc), fingerprint
`FCF986EA15E6E293A5644F10B4322F04D67658D8`, before accepting that digest.
The x264 archive is Debian's upstream-source distribution, not an official
VideoLAN release archive; its digest comes from the [Debian source descriptor](https://deb.debian.org/debian/pool/main/x/x264/x264_0.164.3095+gitbaee400-3.dsc).
Verify that descriptor's signature with an approved Debian keyring and match the
archive to upstream commit `baee400fa9ced6f5481a728138fed6e867b0ff7f` before building.
The upstream repository is https://code.videolan.org/videolan/x264.git.
No Debian packaging patches or unpinned Homebrew dependency graph are proposed.

## Build contract after approval

Build natively and separately on macOS arm64 and x86_64; no universal binaries.
Candidate toolchain: preinstalled Xcode 16.4 with recorded SDK/clang versions,
GNU make >=3.81, shell, tar/xz/bzip2, ar/ranlib, shasum, otool,
install_name_tool and codesign. Verify availability rather than downloading tools.
Record runner image version and deployment target. The shared `apps/desktop/runtime-targets.json` records macOS 12.0 as the
minimum deployment target and Electron 43.9.1; Forge uses the same value for
`LSMinimumSystemVersion`. This follows the [Electron 38+ support floor](https://www.electronjs.org/blog/electron-38-0).
It is a build policy, not proof of compatibility on every supported OS.
Signature verification additionally requires approved GPG/keyring tooling.
FFmpeg's x264 discovery may require pkg-config/pkgconf: inspect and pin that
build-tool input before implementing the recipe; do not silently install it.

- PostgreSQL: disable readline and zlib; leave ICU, SSL, LDAP, GSSAPI, LZ4 and
  ZSTD off. The official PG15 release archive does not require Flex/Bison for
  ordinary compilation. Install the complete bin/lib/share tree, including
  psql, pg_dump and pg_restore. No new third-party runtime libraries are intended.
- x264: build static PIC library only, with CLI, OpenCL and assembly disabled.
  This avoids optional input libraries and a new NASM supply on Intel. This is
  a correctness-first software baseline, not a performance-qualified release.
- FFmpeg: build ffmpeg/ffprobe, static libraries, `--enable-gpl --enable-libx264`,
  disable shared libraries, external-library autodetection, documentation and
  assembly. Restrict pkg-config lookup to the staged x264 prefix. Do not enable
  nonfree/version3 features or copy Homebrew's broad codec dependency graph.
  Retain built-in AAC and the existing application's required filters/demuxers.

Static here means FFmpeg/x264 libraries, not a fully static macOS executable.
Only Apple system dylibs/frameworks may remain external. PostgreSQL's Darwin
libraries embed installation paths: rewrite each bundled dylib ID/reference to
loader-relative paths, then inspect every Mach-O dependency recursively. Reject
build-prefix, Homebrew and missing dependencies. Sign after all binary rewriting.
Copy license notices, exact source archives, build commands and modifications
with the release materials; hash final signed assets for staging.

## Compatibility and acceptance gates

Use PG15 to match tested storage. Fresh installs initialize PG15; existing PG15
minor versions require the relevant release-note repair checks. Other-major
clusters must fail closed, never be reinitialized. Back up before changes.
The desktop launcher disables PostgreSQL TCP (`listen_addresses=''`), rejects
host authentication, and passes an owner-only Unix socket URL. Its SSL-free
runtime is not a proposed remote PostgreSQL deployment. With zlib disabled,
backup/restore procedures must explicitly use uncompressed dumps.

Move the complete tree to a different path containing spaces and make the build
prefix unavailable. On each architecture prove initdb/start/SQL/dump/restore/stop,
FFmpeg/ffprobe startup, libx264/AAC encode and decode, generated proxy playback,
sequence rendering and the repository's native media tests. Run with sanitized
PATH/library variables. Confirm missing capabilities fail before packaging.
A source version match does not reproduce Debian's codec configuration or prove
Mac compatibility. Record any performance loss from disabled assembly.

## License and approval boundary

PostgreSQL uses the PostgreSQL License: preserve its copyright, permission and
disclaimers. x264 is GPL-2.0-or-later; enabling libx264 makes this FFmpeg build GPL,
not LGPL-only. See https://ffmpeg.org/legal.html and
https://www.videolan.org/developers/x264.html. Owner/legal review must approve
redistribution and corresponding-source delivery, including exact build scripts
and modifications. Assess codec patent obligations separately; this is not legal
clearance for the application or binaries.

Required approvals: acquire the three exact candidate sources and authenticity
metadata; compile/execute them on both Mac architectures; relocate/ad-hoc sign;
and distribute the GPL-covered tools and corresponding sources. Missing GPG or
pkg-config tooling needs a separate pinned proposal. No CI settings, dependency
manifests, source downloads or native builds are changed by this document.

## Repository-owned staging recipe and manifest boundary

The existing `apps/desktop/scripts/prepare-package.mjs` is the package entrypoint:
first build client/host assets, then run `scripts/editor/stage-tools.ts darwin
<arm64|x64>` against the absolute approved `KINEMA_TOOLS_SOURCE`. It does not
fetch or compile sources. Staging requires real thin Mach-O executables of the
requested architecture, the PostgreSQL bin/lib/share layout and FFmpeg tools;
it rejects escaping/absolute symlinks and refuses to overwrite an existing stage.
The staged `dist/tools/manifest.json` contains `platform`, `arch` and a `files`
map of relative regular-file paths to SHA-256 digests. This inventories supplied
bytes, not authenticity, license clearance or successful relocation.

Before an approved source-build recipe can replace manual provisioning, its
release provenance manifest must additionally record exact source URLs/digests,
authenticity-verification evidence, compiler/SDK/build-tool versions, deployment
target, configure arguments, dependency inspection results, license/source-bundle
locations, relocation/signing steps and per-architecture acceptance results.
Those fields are a required future release record, not claims made by the current
staging manifest. GPG/keyring and pkg-config supply and source/license authorization remain
unresolved inputs for the FFmpeg dependency chain. PostgreSQL has a separately
pinned offline build recipe; its native execution/relocation results remain
pending, and it does not supply FFmpeg or complete the desktop package.

## Offline PostgreSQL recipe

`scripts/editor/postgres-runtime.ts` accepts a locally supplied official archive;
it contains no acquisition command. The default operation prints a command plan
without creating a build directory or executing native tools:

```sh
pnpm editor:postgres-runtime --archive /approved/postgresql-15.18.tar.bz2 \
  --work /tmp/kinema-pg-build --arch arm64 --deployment-target 12.0
pnpm editor:test:postgres-runtime
```

Use a fresh whitespace-free build directory. The recipe deliberately relocates
its output to `<work>/relocated runtime/postgres`, with the original install
prefix absent, before auditing and smoke testing. The requested native
architecture must match the Mac, and the deployment target must match the shared
Forge runtime target. `--electron-info` is required for `--execute` (optional for planning) and accepts local XML Info.plist
metadata for the pinned Electron version as an additional compatibility check.

Actual execution requires **both** `--execute` and the explicit acknowledgement
`KINEMA_POSTGRES_BUILD_APPROVAL=approved-postgresql-15.18-build-relocate-sign-smoke`.
Setting that variable is not authorization; only set it after the owner approves
source execution, compilation, relocation, ad-hoc signing and native smoke.
No approval for these actions has been granted by this document.

Execution verifies the pinned source checksum before extraction, rejects archive
links/traversal/special files, uses a sanitized build environment, configures the
minimal dependency set, and stages bin/lib/share. It rewrites bundled dylib IDs
and dependencies to loader-relative paths, rejects non-system unresolved links,
audits thin Mach-O architecture and deployment target, and signs after mutation.
The build manifest records inputs, toolchain, environment, dependency audit and
file hashes; smoke remains pending until private-socket SQL and uncompressed
dump/restore pass with the relocated tools. Failure to stop a started cluster
preserves its data/logs rather than deleting a live cluster.

Only command-construction, validation and CLI planning fixtures have run on
Linux. The official archive was not acquired/extracted; no configure, make,
install_name_tool, codesign or PostgreSQL Mac smoke command was executed.
The output is only the PostgreSQL subtree. FFmpeg supply and complete desktop
staging/packaging remain separate requirements.

## Offline FFmpeg input verification and command construction

`scripts/editor/ffmpeg-runtime.ts` now constructs the FFmpeg 5.1.9 / x264 r3095
Mac build plan from an explicit local manifest. Its default remains read-only. A separately guarded execution pipeline is described
below; no approved production trust policy is configured. Default planning reads
only the manifest/configuration; optional
`--verify-inputs` additionally hashes regular local files without running them.
Planning and input-hashing modes run no archive extraction, signature tool,
configure script, compiler or binary.

```sh
pnpm editor:ffmpeg-runtime --manifest /approved/ffmpeg-inputs.json \
  --work /tmp/kinema-ffmpeg-build --arch arm64 --deployment-target 12.0
# Read-only local integrity checks, after supplying all inputs:
pnpm editor:ffmpeg-runtime --manifest /approved/ffmpeg-inputs.json \
  --work /tmp/kinema-ffmpeg-build --arch arm64 --deployment-target 12.0 --verify-inputs
pnpm editor:test:ffmpeg-runtime
```

The manifest requires:

- `archives.ffmpeg` and `archives.x264`: local archive paths checked against the
  candidate hashes above, not a newly invented digest.
- `tools`: entries for `shell`, `clang`, `make`, `ar`, `ranlib`, `pkgConfig`,
  `gpgv`, `tar`, `mv`, `otool`, `codesign`.
- `evidence`: entries for `ffmpegSignature`, `ffmpegKeyring`, `debianDescriptor`,
  `debianKeyring`, `x264UpstreamMatch`, `sdkIdentity`.
- Every tool/evidence entry has `path`, `sha256`, `identity`, `provenance`.
  Paths are absolute, shell-safe and whitespace-free; SHA-256 values are lowercase
  hexadecimal. These supplied hashes identify bytes, **not approved trust pins**.
- `sdk` (local SDK directory), `runnerIdentity`, and `sourceDateEpoch` (numeric
  string). The SDK identity document is inventoried; its contents do not verify
  the SDK tree. Full runner/tool/SDK dependency closure remains external evidence.

The plan constructs isolated signature-check commands, source listing/extraction
commands requiring member validation, static PIC x264 without CLI/OpenCL/assembly,
FFmpeg with GPL/libx264 and without autodetection/shared libraries/assembly/docs,
and pkg-config lookup restricted to the staged x264 directory. It records an
explicit replacement environment, moves the install prefix to a path with spaces,
and constructs dependency/deployment audits, ad-hoc signing and h264/AAC
encode/probe/decode commands. Static libraries are linked into the executables;
non-system dylibs/rpaths are rejected, not silently copied or rewritten.

Pure helpers validate archive listings, signature-status shape/signer,
Debian descriptor archive binding, and thin Mach-O/system-only dependency output.
They validate supplied data, **not its authenticity or actual native results**.
FFmpeg's [official download instructions](https://ffmpeg.org/download.html) bind
its detached signature to the compressed `.tar.xz` archive, with the fingerprint
above. Both archive signatures, the Debian signer/keyring and upstream x264
commit match still require independent verification using approved tooling.
No GPG/keyring or pkg-config binary/version is silently selected or fetched:
those exact local versions, hashes, origin and transitive dependencies must be
supplied and approved before any native executor can safely consume this plan.

This is reproducible command construction, not a turnkey approved native build
or a claim of bit-for-bit reproducibility. Fresh directories, valid native
Electron compatibility evidence, unavailable build prefixes during relocation
proof, actual codec/application tests on both Mac architectures, final signed
hashes, GPL notices/corresponding sources and redistribution approval remain
release gates. The existing staging/package entrypoint is unchanged and still
requires complete, approved runtime trees.


## Authenticated execution integration and missing trust anchors

The execution pipeline is authored separately in `scripts/editor/ffmpeg-execution.ts`.
Production execution remains fail-closed: no independently approved repository
trust policy is populated. Supplied manifest hashes or an environment acknowledgment
cannot populate that policy or authorize their own tools. The policy must be a
reviewed repository change after approval, never a CLI-supplied override.

Exact missing approval evidence for that policy is:

- A digest of the complete approved input manifest binding every tool version,
  local path, hash and origin, including GPG `gpgv` and its runtime libraries,
  the matching binary FFmpeg release-key keyring, and the Debian archive keyring.
  No GPG release version or binary supply has been approved. The expected FFmpeg
  primary fingerprint is already pinned; a user-written status record is not proof.
- The independently approved primary signer fingerprint for
  `x264_0.164.3095+gitbaee400-3.dsc` from the exact Debian URL above. A generic
  Debian keyring is not a signer pin. Its authenticated plaintext must bind the
  exact `.orig.tar.gz` name/hash/size; a separately approved evidence artifact must
  establish correspondence to upstream commit `baee400fa9ced6f5481a728138fed6e867b0ff7f`.
- Exact approved `pkg-config`/`pkgconf` implementation, version, binary hash,
  upstream origin and dependent libraries. Neither a Homebrew installation nor
  arbitrary `/usr/local/bin/pkg-config` is accepted as implicit supply.
- Approved native Xcode/SDK/tool versions and contents for each architecture,
  including shell, clang, make, ar, ranlib, tar, mv, otool and codesign. Xcode 16.4
  is a proposal, not an approved or inspected toolchain. An SDK identity text
  file alone does not establish its contents.
- Explicit permission to run source verification tools, extraction, compilation,
  relocation, ad-hoc signing and codec smoke. The acknowledgment is a guard only.
  Distribution remains a separate GPL/patent/corresponding-source approval.

No source, keyring, tool binary or native operation was acquired/executed to
populate these missing anchors. Until independently reviewed anchors are present,
requesting execution must fail before creating its work directory or invoking a
tool. Offline fixtures can exercise ordering with synthetic injected adapters;
they do not establish native compilation or authentic upstream signatures.

When a future reviewed policy is populated, `--execute --electron-info <path>`
selects the pipeline; `--sign` additionally selects ad-hoc signing. The execution
acknowledgment is `KINEMA_FFMPEG_BUILD_APPROVAL=approved-ffmpeg-5.1.9-build-relocate-smoke`,
or `approved-ffmpeg-5.1.9-build-relocate-sign-smoke` when signing is requested.
Neither value grants permission or bypasses the absent repository policy.

The executor binds original manifest bytes to the policy digest, verifies all
local inputs and approved execution-closure files, checks pinned Electron plist
bytes/version/minimum, and hashes a sorted SDK file inventory before creating
any directory. Paths must be canonical and nonsymlinked (on macOS use canonical
`/private/tmp`, not the `/tmp` alias); SDK symlinks currently fail closed and need
an explicitly reviewed supply layout, not an audit bypass. All source/build work
is contained in an absent owner-only directory separate from inputs.

It captures real GPG status from the verification commands, validates the pinned
FFmpeg and Debian primary signers, binds authenticated descriptor output to the
archive digest/size, then validates both listings before either extraction.
Only then does it compile, relocate, isolate original source/x264 prefixes,
audit both Mach-O executables and optionally sign. Probe JSON must contain the
expected h264/AAC streams, geometry, pixel format, sample rate, positive frame
counts/size and bounded duration; decode must exit successfully before a final
manifest is written. These paths have only run against synthetic injected
adapters, never a native toolchain. They do not verify application-level media
behavior or confer distribution clearance.

GPG verification uses `gpgv --output` to recover authenticated clearsigned text
and a dedicated explicit keyring/status channel, as documented by
https://www.gnupg.org/documentation/manuals/gnupg/gpgv.html. `gpgv` trusts its keyring
and does not independently establish current key expiry/revocation status; the
reviewed keyring/signer approval must include that assessment. Rejecting adverse
status records does not replace independently reviewed key validity.

## Read-only verification-tool supply investigation

The sandbox already contains Debian `gpg`/`gpgv` 2.2.40-1.1+deb12u2 and
`debian-archive-keyring` 2023.3+deb12u2. Local inventory of `/usr/bin/gpgv`
has SHA-256 `e82416f3ae002b63c0731f311519c55fc9e7d3c8bdadbd64239833298f09a2cf`;
this is observed inventory, not an approved Mac tool or independent provenance.
The archive keyring authenticates archive metadata, not automatically a developer's
signed source descriptor. The bounded read-only investigation identified:

- Developer keyring candidate [debian-keyring_2022.12.24_all.deb](https://deb.debian.org/debian/pool/main/d/debian-keyring/debian-keyring_2022.12.24_all.deb),
  metadata-reported SHA-256 `d7a415d181dfff22b6bad62d493181cc38dbde484d4c50de92c065b58d4a4071`.
- The [exact x264 descriptor](https://deb.debian.org/debian/pool/main/x/x264/x264_0.164.3095+gitbaee400-3.dsc)
  declares issuer fingerprint `42627E841D9967DA83E1FA9021936B36600FCD89`.
  This is unverified signature metadata, not a trusted primary-signer pin.
  The [Debian maintainer profile](https://nm.debian.org/person/sramacher/)
  lists `F78CBA07817BB149A11D339069F2FC516EA71993`; their relationship has not
  been verified. Neither value populates the production trust policy.
- Portable implementation candidate [pkgconf 1.8.1 source](https://deb.debian.org/debian/pool/main/p/pkgconf/pkgconf_1.8.1.orig.tar.xz),
  descriptor-reported SHA-256 `644361ada2942be05655d4452eb018791647c31bba429b287f1f68deb2dc6840`.
  This is a source candidate, not authenticated Mac binary supply.

The minimum next acquisition proposal is the exact developer-keyring package,
x264 descriptor, FFmpeg release key and detached signature, and matching signed
Debian archive metadata binding the package digest, in an isolated workspace.
Existing-tool key inspection and signature verification require separate explicit
authorization. The chain to establish is archive metadata → keyring package digest
→ developer keyring → verified descriptor signer/primary relationship → source
digest, with independent expiry/revocation assessment. Older keyring metadata alone
does not establish current validity. No package/source/key was downloaded or
verification tool executed in this investigation. This proposal does not authorize
Mac source acquisition/builds, native GPG/pkgconf supply, SDK execution, signing,
packaging or GPL redistribution, and no authenticated Mac dependency closure was
established.
