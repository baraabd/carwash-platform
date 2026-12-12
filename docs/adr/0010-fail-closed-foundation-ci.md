# ADR 0010 — Fail-closed foundation verification

Status: implemented for review; acceptance is determined by the current-source GitHub run, not this document.

## Context and decision

F001–F008 established real ownership, build, database/broker, authentication, gateway and observability checks. Existing image CI exercised one foundation service. Independent workflows did not provide one explicit fail-closed release decision. Temporary authoring workflows had also reached main; F009 removes three obsolete authoring workflows, not any acceptance workflow.

F009 adds `Foundation release gate` in `f009-foundation.yml`. Every run executes complete static, security, real infrastructure and all current runtime-image gates. A conservative path-aware job accelerates first feedback and orders impacted image targets first; it never substitutes selective coverage for full acceptance. This intentionally prioritizes evidence correctness over maximal CI cost savings.

Runtime targets come from the ownership catalog: ten current service runtimes plus the existing gateway. All workspace builds, including the three browser application boundary packages and nine ownership-only service skeletons, remain covered by F001. Missing app business implementations are not fabricated. An unclassified runtime image or schema causes discovery to fail rather than silently skipping it.

## Integrity and security

- Checkout uses the exact PR head or push SHA with read-only contents permissions and no persisted credentials.
- An aggregate requires all seven job dependencies to succeed and all seventeen distinct stage records to match source SHA, source tree, run ID and attempt. Missing, failed, canceled, skipped, duplicate or dirty-source evidence is rejected.
- Test wrappers additionally require a nonempty complete TAP summary with zero failures, skips, TODOs and cancellations. The negative test creates an actual cross-service import in a disposable fixture and proves the aggregate CLI exits unsuccessfully.
- Gitleaks scans committed source and full fetched Git history. Source scanning uses a clean Git archive, not local secrets or dependency caches. Raw scanner findings are never uploaded as artifacts.
- pnpm audit blocks all low-or-higher advisories, retaining the stricter F001 requirement. Trivy blocks HIGH, CRITICAL and unclassified findings, including unfixed findings, and any detected secret. Scanner/network failures also block. No new allowlist is introduced.
- CodeQL uses a full action commit and its linked tool/query bundle, plus an explicit SARIF result gate for security severity at least 7 or error-level findings. Successful analyzer execution alone is insufficient.
- Security tools are pinned by release URL, archive SHA-256 and extracted binary SHA-256. Node and pnpm retain F002 pins. Existing exact image tags are resolved to digests and the selected digest is used for the build and recorded per image.
- Artifacts contain structured summaries, tool/source identity and filtered CycloneDX inventories. Credentials, `.env.local`, acceptance contexts, raw request data, infrastructure logs and SARIF snippets are not included in F009 artifacts.

## Consequences and operating limits

Each implemented image is independently built, run without external networking, checked for non-root execution, liveness 200, deliberate not-ready 503, absence of root-level credential directories, and clean SIGTERM exit. Its exact image ID is then scanned and inventoried before scoped cleanup. No global Docker cleanup occurs.

Branch/ruleset configuration is separate from source code. A repository administrator must make `Foundation release gate` required and require review for CI changes; the connected integration does not expose administration access. Without that repository setting, a privileged human can still bypass a red check. F009 does not claim otherwise.

No production deployment, automatic merge, full browser application, high availability or load certification is introduced. F010 remains dependent on accepted F009 and identified approved HTML references.

## Historical runtime image correction discovered by the new gate

The first actual F009 container scan rejected the prior Debian 12 Node runtime for operating-system and bundled npm-toolchain advisories. No finding was ignored. The build still uses the exact F002 Node image; deployment now uses the reviewed digest of `gcr.io/distroless/cc-debian13:nonroot`, copies only that build's exact Node binary and the existing production-only `pnpm deploy` tree, and runs as UID/GID 1000. The runtime contains no shell, package manager or Corepack. The final image is rescanned; a clean base alone cannot accept the application image.

The official distroless runtime model and maintained Debian 13 image list are documented in the GoogleContainerTools/distroless repository. The pinned digest was retrieved and scanned in diagnostic run `36350408049`; that diagnostic is not F009 acceptance. The digest is recorded in `scripts/ci/tools.lock.json` and every Dockerfile, including the root compatibility Dockerfile and the generator. Image acceptance additionally verifies the Node version and absence of build tools. JSON-vector health checks replace shell-form health checks because a shell is intentionally absent.

The layer guard now checks the **last USER in the final runtime stage**, accepting only the established named user or the explicit unprivileged UID/GID. Regression tests reject root overrides. Service-template hashes were intentionally updated for these Docker-only changes, not for any approved HTML or visual reference. All earlier design locks remain unchanged.

## 12 December 2026: replace the native runtime with supported musl

PR #153 supersedes the earlier distroless/glibc runtime and separate Debian
migration rootfs. The last glibc candidate remained blocked by actual native
image findings. Removing converters did not resolve the remaining catalog and
converter vulnerabilities. No severity change, scanner exclusion, vulnerability
suppression or custom glibc fork is accepted.

Node is now pinned to the official **24.24.0** security release, pnpm remains
**10.32.1**, and the official `node:24.24.0-alpine3.25` donor is locked by its
OCI index and linux/amd64 manifest digests. The same donor supplies the Node
binary and native libraries. The three recorded image roles remain distinct
provenance inputs even though their reviewed immutable source agrees. Official
mirror fallback must preserve both the digest and acquired repository identity.

A pristine donor stage assembles a scratch rootfs before dependency installation.
`scripts/ci/native-runtime.lock.json` locks the Node binary and license, full
source APK database, original selected APK records, package payload hashes,
file modes, symlinks, source revision and platform. The runtime has seven APK
packages and uses Node's bundled OpenSSL. Migration adds `libcrypto3`, `libssl3`
and `zlib`, plus the owner's pinned Prisma 7.10 musl engine. No shell, package
manager, BusyBox, glibc or glibc compatibility loader is retained. All final
processes retain UID/GID 1000 and the owner-specific migration credential rules.

The original APK records retain their file inventory, license and source fields.
The receipt explicitly records the fixed omission of Docker-managed host/network
files and the unused OS-login shadow file. Every retained file is hashed as the
final unprivileged user. The three runtime-mounted network paths cannot be
compared to donor-layer bytes in a Docker RUN; they are neither copied nor
claimed as verified final files. Shadow is verified in the donor, then omitted.

The actual final-image probes verify the supported kernel, exact Node/engine
ABI, loaded native closure, APK records, retained bytes, TLS, UTF-8, Arabic/ICU,
and Argon2 compatibility with an old glibc-produced hash. Migration additionally
executes the exact Rust schema engine and repeats its dependency closure check.
Authentic final-image SBOMs and complete image scans remain required. Every HIGH,
CRITICAL or UNKNOWN finding and every secret still blocks acceptance.

Node 24.24 documents musl x64 as Tier 2 on Linux kernel **6.12 or newer** with
musl **1.2.5 or newer**. Linux container hosts must satisfy that boundary; this
does not change native Windows development into a Linux environment. Local
Docker installations must supply a supported Linux VM/WSL kernel for these
images. No hosted deployment is enabled by this architecture change.

Acceptance is the complete CI result for the final candidate. The earlier
local tests, rootfs-only scans and previous PR source do not certify new full
application images or a production launch.

Primary references:

- [Node 24.24.0 release](https://nodejs.org/en/blog/release/v24.24.0)
- [December 2026 security releases](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases)
- [Exact Node 24.24 platform support](https://github.com/nodejs/node/blob/v24.24.0/BUILDING.md)
- [Official Node image source](https://github.com/nodejs/docker-node/tree/b2c4882ec26580c99b471818debd76e04aac40d7)
- [Alpine release support](https://alpinelinux.org/releases/)
- [Prisma Docker deployment and musl compatibility](https://www.prisma.io/docs/guides/v7/deployment/docker)


### Final-container normalization and file descriptor integrity

Docker initializes `/etc/mtab` as `/proc/mounts`. The donor's equivalent relative
link is verified unchanged at assembly input; the one derived absolute target
is recorded alongside its original `sourceTarget` in the receipt. Every final
symlink still requires its exact recorded target. The donor package lock and
original APK records are not rewritten to hide this derivation.

Retained-file checks open with `O_NOFOLLOW`, validate metadata with `fstat` and
hash that same descriptor. This removes the check/read race reported by the
actual candidate's CodeQL run. The Prisma engine's observed SHA-256 is committed
and enforced during build and final execution; acceptance also requires the
exact official checksum endpoint to return a matching value. No unavailable
checksum response can satisfy that gate.
