# PR #153: native image repair — 12 December 2026

## Observed failure and scope

The complete check set for `d86a667f6bc0142476e3dc2a5892c789cd1f33e0`
finished with 86 successful, 44 failed and two skipped check runs. The failures
were the runtime/migration image scans and their aggregate gates; the business
acceptance workflow completed successfully. The unresolved glibc findings were
not waived. [PR](https://github.com/baraabd/carwash-platform/pull/153),
[F009 run](https://github.com/baraabd/carwash-platform/actions/runs/48946837994),
[release run](https://github.com/baraabd/carwash-platform/actions/runs/48946838020).

The repair replaces that native component, updates Node to the official
24.24.0 security release and retains the complete security/ownership/CI gates.
The earlier booking-recovery, ACL, admin-date and local-development repairs
remain part of this PR. No approved UI artifact or database migration is rewritten.

## Locked sources and final images

- Official donor tag: `node:24.24.0-alpine3.25`.
- OCI index: `sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4`.
- linux/amd64 manifest: `sha256:f20c179292581ef2924be1cd1ccbde34a37d485fe5fa4abeca0cb703c3b20b53`.
- Node binary SHA-256: `4b59b8e3f3fc8e01b0ae306bc62a5e1ab33f5dd3b37e48de6af0da6a75b7d5aa`.
- Native package and payload identities: `scripts/ci/native-runtime.lock.json`.
- Prisma 7.10 engine target: `linux-musl-openssl-3.0.x`; engine revision:
  `0edf323efd1d98336f3f0a68684b56f689b900d3`.

Both final image roles start from scratch. Runtime keeps seven actual APK
packages; migration keeps ten and the owner's Prisma dependencies. The source
APK records and licensing metadata are retained intact, while the receipt
explicitly identifies fixed omitted container-network and OS-login files.
Every retained file, mode, symlink, package identity and actual native loaded
object is verified. See [ADR 0010](../../adr/0010-fail-closed-foundation-ci.md).

## Local prototype evidence and limits

The checksum-pinned Trivy 0.74 binary scanned both assembled native rootfs
profiles using its downloaded vulnerability database. Both had zero reported
vulnerabilities across all severities at the observation. Trivy recognized
Alpine 3.25.0 and the exact APK package identities. Its static EOL table warned
that it did not yet list 3.25; a separate synthetic older-musl package control
was detected as HIGH by Alpine Secdb, establishing that Alpine vulnerability
analysis actually ran. The control was not an application artifact.

The actual pinned musl Node binary executed locally as UID 1000. Rootfs hashing,
CA/TLS setup, Arabic/Intl and Argon2 verification of an old glibc-created hash
passed. These are native-rootfs prototype results, not Docker-image acceptance.
The host has no Docker daemon; final application scans, isolation, service
health, database migration rehearsals and complete browser/business acceptance
must run on the new exact source revision in GitHub Actions.

No vulnerability exemptions remain in the active runtime or migration scan
path. No provider deployment is enabled. Normal branch/PR verification continues
to use the disposable loopback registry; persistent release publication retains
its independent manual opt-in. The 14 required GitHub checks remain required.

## Support and release boundary

The exact Node 24.24 platform policy supports musl x64 at Tier 2 on Linux kernel
6.12 or newer. Local Linux container hosts must meet that requirement. This
candidate does not certify external Stripe, provider payouts or hosted release
acceptance. Merge requires the final CI source to pass; old source results and
prototype scans cannot replace that decision.


## Candidate verification before the first full image run

On the exact Node 24.24.0 / pnpm 10.32.1 toolchain, the complete local unit gate
passed **656/656**, and the complete Production E suite passed **390/390**,
with no failures or skips. Repository ESLint, formatting, toolchain verification
(49 checks), and the unchanged design-reference guard (10 artifacts) passed.
These counts describe distinct scopes, not a unique combined-test total.

The first image run must obtain the musl Prisma engine through the ordinary
locked Prisma installer. This environment receives HTTP 403 from Prisma's
public binary CDN, so it cannot independently retrieve that platform's official
checksum locally. The first CI candidate records the actual engine hash and a
bounded official-checksum diagnostic. A vendor-verified hash must be committed
and enforced before final merge; an unavailable diagnostic is not verification.


## First complete-container observations and follow-up

Candidate `b8b18c1622abadda915ad5edf4ad8f73a2496f0e` successfully built both the
Customer runtime and its owner migration image. The migration assembler
executed the actual musl schema engine and recorded SHA-256
`9a930656cac0928da66597d1b249e45a2e18cf5a3e20641baaaa4158358644d0`.
[Customer build/probe job](https://github.com/baraabd/carwash-platform/actions/runs/48977594295/job/150644132979).

Final container probes exposed Docker's initialization of `/etc/mtab` as the
absolute link `/proc/mounts`, whereas the authentic donor stores the equivalent
relative target `../proc/mounts`. The assembler now verifies the original donor
link and derives the one canonical Docker target, recording `sourceTarget` in
the receipt. Final-image verification remains exact for every symlink; no
additional target is tolerated. [Moby initialization source](https://github.com/moby/moby/blob/master/daemon/initlayer/setup_unix.go).

The first CodeQL analysis found `js/file-system-race` in native file validation.
The repair opens the file once with `O_RDONLY | O_NOFOLLOW`, validates the same
descriptor with `fstat`, hashes through that descriptor and closes it in a
`finally` block. It does not suppress the alert. The nonblocking checksum-URL
dataflow is also removed by using the exact reviewed public URL as a literal.
[CodeQL job](https://github.com/baraabd/carwash-platform/actions/runs/48977594204/job/150642614404).

The observed engine fingerprint is now a committed build/probe requirement.
The release image gate additionally requires a successful bounded HTTPS read
of the exact official checksum URL and agreement between that response, the
committed pin and the actual engine bytes. An unavailable or malformed response
fails acceptance. Vendor authenticity must therefore be established by the
follow-up CI run; the first failed native probe did not reach that check.

The follow-up passed the complete local unit gate **663/663** and Production E
suite **391/391**, with no failures or skips. Focused descriptor/symlink/engine
regressions, ESLint, formatting and design integrity passed before publishing
the next complete-container candidate.


## Checksum sidecar compatibility from the second container run

Candidate `56c9b0db0b435b6f3049eab6b58832662a11eeb2` passed the actual Booking,
Admin-web and Billing native/runtime/security/SBOM gates and CodeQL reported
zero findings. The Customer migration probe also passed its complete file,
Node, TLS, Arabic, library and schema-engine checks. Its subsequent mandatory
vendor-checksum check received HTTP 200 but rejected the sidecar's format.
[Customer job](https://github.com/baraabd/carwash-platform/actions/runs/48979290114/job/150650430612).

The publisher's exact-revision build workflow uses `sha256sum` on filenames
returned by `find .`, so the checksum line includes a relative platform path.
The custom filename restriction was incompatible with that documented output.
The parser now follows Prisma 7.10's own `fetchChecksum` contract: validate the
first whitespace-delimited token as exactly 64 hexadecimal digits and normalize
its case. Trailing publisher metadata is never interpreted as a filesystem path
or used for I/O. The 1,024-byte limit, fixed HTTPS URL, redirect refusal, timeout,
mandatory availability, committed engine pin and actual-byte equality remain.
[Publisher workflow at the pinned revision](https://github.com/prisma/prisma-engines/blob/0edf323efd1d98336f3f0a68684b56f689b900d3/.github/workflows/build-engines.yml).

Regression cases cover bare digests, GNU checksum lines with platform-relative
paths, binary-mode markers, CRLF and uppercase hex, plus invalid HTML/JSON,
short tokens and unexpected leading whitespace. The corrected source still
requires its complete GitHub verification and real vendor match before merge.

The complete Production E suite passed **392/392** after this parser correction,
with zero failures/skips. ESLint, formatting, focused native/checksum security
regressions and all ten unchanged design artifacts also passed.
