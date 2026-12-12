# PR #152 dependency and native-runtime remediation

> Superseded native-runtime candidate: the follow-up [PR #153 native image repair](../production/E/PR153_NATIVE_RUNTIME_2026-12-12.md) replaces the Debian runtime/migration foundations below with supported official musl inputs and retires the active migration converter assessment. The dependency fixes and historical observations remain valid for their stated source.

Observation date: 12 December 2026 (Europe/Stockholm).

## Why the post-merge gates failed

The merge commit `f4e754c0ea476cc44f1cf7884ccb08a529a77311` retained the
dependency versions reviewed in November. The current dependency database
reported a critical/high `cross-spawn` issue, two high React Router issues and
a high `minimatch` issue. The runtime and migration scans also reported new
glibc findings published on 8 December. Earlier successful scans do not certify
these dependencies against the later advisories.

## Applied vendor fixes

| Component | Previous | Selected exact version |
| --- | --- | --- |
| `cross-spawn` | `7.0.6` | `7.1.1` |
| `minimatch` | `11.0.1` | `11.0.10` |
| `react-router-dom` and resolved `react-router` | `7.18.4` | `7.18.5` |
| Runtime glibc | `2.41-12+deb13u4` | `2.41-12+deb13u6` |
| Migration glibc | `2.36-9+deb12u14` | `2.36-9+deb12u15` |

`minimatch` 11.0.7 fixes the initially reported high issue, but a fresh audit of
that intermediate candidate also reported moderate and low issues. Version
11.0.10 fixes those findings. The final lockfile was produced by pnpm 10.32.1
under Node 24.21.0, installed with `--frozen-lockfile`, and audited successfully:
zero info, low, moderate, high or critical findings at this observation.

Primary package advisories:

- [cross-spawn command injection](https://github.com/moxystudio/node-cross-spawn/security/advisories/GHSA-w3gc-668g-rf8f)
- [React Router deserialization](https://github.com/remix-run/react-router/security/advisories/GHSA-qhgm-jj2j-75wj)
- [minimatch compile time](https://github.com/isaacs/minimatch/security/advisories/GHSA-cf2h-pxjq-68xw)
- [minimatch cache retention](https://github.com/isaacs/minimatch/security/advisories/GHSA-hqmv-qgp3-jx75)
- [minimatch cache integrity](https://github.com/isaacs/minimatch/security/advisories/GHSA-3924-r96c-gp9w)

## Immutable native inputs

The official registry manifests and downloaded layer bytes were checked against
their SHA-256 digests. The runtime remains Debian 13 without system OpenSSL;
the migration image remains the separate Debian 12/OpenSSL 3.0 rootfs.

| Input | SHA-256 digest |
| --- | --- |
| `gcr.io/distroless/base-nossl-debian13:nonroot` index | `a6d287ece9070d33e24682f426e24c95f3ee30ca5a5ffc0826d6be87aba0441b` |
| Runtime amd64 manifest | `38a6bba8619abdfe8e2c907c3aad46e711088a07773fa56288b1664b9555a3b7` |
| `gcr.io/distroless/cc-debian13:nonroot` index | `147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd` |
| Native donor amd64 manifest | `c1d567fe26771fdc8e105374fd74518b8c0b0835854e50002155f8bf0c5b3136` |
| Migration `libc6_2.36-9+deb12u15_amd64.deb` | `292f3899f35d62b04d97a519d099ed474bcf8208b4c2a367a80ed577810c2064` |

The runtime package inventory reports glibc `2.41-12+deb13u6`, Debian `13.8`,
and the unchanged native ABI packages `libgcc-s1`/`libstdc++6` `14.2.0-19`.
The migration archive digest also matches the `libc6` stanza in the official
[Bookworm security package index](https://security.debian.org/debian-security/dists/bookworm-security/main/binary-amd64/Packages.xz).
Its control fields, original checksums, copyright, loader, libc and converter
configuration hashes were extracted from those verified bytes. The runtime
proofs and SBOM expectations now require these exact package identities.

Debian's [glibc tracker](https://security-tracker.debian.org/tracker/source-package/glibc)
and [CVE-2026-136270 record](https://security-tracker.debian.org/tracker/CVE-2026-136270)
identify the supported vendor fixes for the newly reported privilege-escalation
issue. Runtime u6 also fixes the older converter and Power8 findings previously
covered by narrowly scoped VEX records. Those historical JSON records are
preserved, but the active runtime scan no longer passes `--vex` or exempts them.

The migration assessment is narrowed to the existing
`CVE-2026-124024` IBM1390/IBM1399 converter case. It requires the updated u15
archive and retained-file fingerprints, execution of the final image and
image-bound proof that those modules are absent. A proof whose inventory
contradicts an asserted absent path now fails immediately. This is not a claim
that the upstream Bookworm package is free of that vulnerability. The older
`CVE-2026-121758` assessment is retired because u15 contains its vendor fix.

## Residual blockers remain enforced

The following findings are still reported as unfixed for both selected Debian
packages by the vendor tracker at this observation:

| Finding | Affected code | Vendor state |
| --- | --- | --- |
| [CVE-2026-145112](https://security-tracker.debian.org/tracker/CVE-2026-145112) | `regcomp`/`regexec` allocation-failure handling inside libc | Unfixed |
| [CVE-2026-146837](https://security-tracker.debian.org/tracker/CVE-2026-146837) | `catopen` processing of the `LANG` environment inside libc | Unfixed |
| [CVE-2026-146838](https://security-tracker.debian.org/tracker/CVE-2026-146838) | CP1255/CP1258 conversion and `MB_CUR_MAX` | Upstream fix exists; not fixed in the selected Debian packages |

The [upstream advisory publication](https://www.openwall.com/lists/oss-security/2026/12/08/8)
describes their affected functions and available fix commits. The first two
functions are part of libc itself and cannot be removed as standalone converter
files. No new VEX exclusion, severity downgrade, ignore rule, scanner change,
custom libc patch or platform replacement is applied by this repair. The
existing `HIGH,CRITICAL,UNKNOWN` policy continues to block these findings.

Regression tests explicitly require the active unfixed findings to remain
blocking in runtime and migration scans. Frozen installation, the package
build and classifier/provenance unit tests are local evidence only. Container
execution, SBOM collection, current database scans and migration rehearsals
must run on the new candidate in CI. This document does not certify publication,
hosted acceptance or production readiness.
