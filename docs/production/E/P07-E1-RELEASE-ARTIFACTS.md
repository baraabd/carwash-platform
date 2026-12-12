# P07-E1 — Immutable release artifacts, SBOM/provenance and separate migration jobs

Lane E · parent task P07-E (staging, artifacts, migrations, backup/restore, governance).
Status (2026-12-12): **local development only; automatic external publication is
disabled.** Every final source still requires its own CI rehearsal. A future
approved release requires separate manual GHCR publication evidence. Earlier runs
do not certify changed source. Artifact verification is separate from hosting
deployment and release-candidate approval.

## What this adds

| Path                                                                   | Purpose                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `infra/release/Dockerfile.migrate`                                     | One-shot migration job image per database owner. Contains only the owner's `prisma/` directory, the pinned Prisma CLI and `migrate-job.mjs`; no application code. Install layer is shared across owners (`ARG SERVICE` is declared after it). Runs as uid 1000, npm/corepack/yarn removed. |
| `infra/release/migrate-job.mjs`                                        | Fail-closed job entry point (see below).                                                                                                                                                                                                                                                   |
| `scripts/production/E/release/manifest.mjs`                            | Release manifest schema, validation, migration-set digest, canonical manifest digest.                                                                                                                                                                                                      |
| `scripts/production/E/release/build-release.mjs`                       | `build` one catalog target (runtime + migration image) with BuildKit SPDX SBOM and `mode=max` SLSA provenance, push, read the attestations back **from the registry**; `assemble` all parts into `release-manifest.json`; `local-registry` for PR rehearsal.                               |
| `scripts/production/E/release/verify-release.mjs`                      | Verifies a manifest (or one part) against the registry by digest: digest, platform, revision label, attestation presence and hashes, provenance names the source commit, migration-set digest recomputed from git, `docker pull <repo>@<digest>`.                                          |
| `scripts/production/E/release/rehearse-migration-job.mjs`              | Runs the **published** migration image by digest against a real PostgreSQL 16 provisioned by `infra/postgres/provision.sh`.                                                                                                                                                                |
| `.github/workflows/p07-release-artifacts.yml`, `p07-release-build.yml` | PR, push and default manual run: complete loopback rehearsal with a read-only token. GHCR publication and signed provenance require the explicit manual and repository opt-ins below. |
| `tests/production/E/release-artifacts.test.mjs`                        | Pure/static tests (18 incl. existing CI coverage guard).                                                                                                                                                                                                                                   |

## Local development and publication policy

Pull requests and pushes to `main` or `develop`, and ordinary manual runs, build
every catalog image, push to a disposable loopback registry, verify SBOM and
provenance, pull by digest, scan migration images, and rehearse migrations against
real PostgreSQL. All existing CI, security and acceptance requirements remain
enabled. These workflows do not deploy to Vercel or Railway.

The repository variable `CW_RELEASE_PUBLISH_ENABLED` must remain absent or
`false` during local development. A future approved GHCR publication requires
**both** the repository variable set to the exact lowercase string `true` and a
manual `P07 release artifacts` run on `main` with the boolean `publish` input
selected. The input defaults to `false`. Push events cannot publish, even if the
repository variable is enabled. Publication requires the approved caller workflow
reference, so another workflow cannot authorize it through `inputs.publish` alone.

A read-only policy job selects the path using strict JavaScript comparisons;
GitHub expression string equality is case-insensitive. The reusable build
independently checks the original dispatch event, caller, branch and repository
variable before emitting a build matrix or performing registry operations. A
requested mode that differs from this policy fails. Registry selection, login and
attestation steps consume the authorized mode. `Release artifacts verified`
requires a successful selector, a successful selected path, and a skipped
unselected path; missing, failed, cancelled or skipped required work cannot pass.

An explicitly enabled GHCR publication creates release artifacts only. Hosting
deployment and production authorization still require their own accepted evidence
and owner approval. See the [local development policy](LOCAL_ONLY_DEVELOPMENT_2026-12-12.md).

## Artifact model

For every catalog runtime target (19 services, `api-gateway`, 3 web apps):

- runtime image `<registry>/carwash-<id>@sha256:…` built from the target's **own** Dockerfile,
  the same file the F009 image gate scans;
- for each of the 19 database owners, `<registry>/carwash-<id>-migrate@sha256:…`.

Every image build arg naming an image is a digest: Node base resolved once per run
(`public.ecr.aws/docker/library/node@sha256:…` or Docker Hub), runtime and native donor
from `scripts/ci/tools.lock.json`. The pushed tag is the full commit SHA and is never
read by a deployment; `validateManifest` rejects any reference that is not
`repository@sha256:<64 hex>` (including `name:tag@digest`).

`release-manifest.json` binds: source SHA/tree/commit time, `pnpm-lock.yaml`,
`tools.lock.json` and `Dockerfile.migrate` blob ids, base image digests, every artifact
digest, SBOM/provenance hashes, and each owner's migration set
(sha256 over git blob ids of `prisma/migrations/**` + `schema.prisma`, line-ending proof).
`manifestDigest` is sha256 of the canonical JSON. Assembly refuses parts built from a
different commit, different base images or a different registry, and refuses
incomplete coverage. The build refuses a context that differs from the commit
(modified or untracked files under the build inputs).

## Migration job contract (`migrate-job.mjs`)

| Rule                                                                                                                                  | Failure code                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| DSN only from `MIGRATION_DATABASE_URL_FILE` (absolute, regular file, one line, ≤4 KiB)                                                | `PLAINTEXT_DATABASE_URL_REFUSED`, `MIGRATION_DATABASE_URL_FILE_REQUIRED`, `SECRET_FILE_*`  |
| User must be `cw_<svc>_migrate`, database `cw_<svc>`, `schema=app`, password present                                                  | `NOT_THIS_OWNERS_MIGRATION_IDENTITY`, `NOT_THIS_OWNERS_DATABASE`, `DSN_SCHEMA_MUST_BE_APP` |
| TLS `sslmode` ∈ require/verify-ca/verify-full unless `MIGRATION_DB_TLS=disabled-rehearsal` (recorded in evidence)                     | `DSN_TLS_REQUIRED`                                                                         |
| Session `current_user`/`current_database()` re-checked after connect                                                                  | `SESSION_IDENTITY_MISMATCH`                                                                |
| Applied migration checksum must equal the image's file                                                                                | `APPLIED_MIGRATION_MODIFIED`                                                               |
| Failed/running or rolled-back migration rows stop the job                                                                             | `FAILED_OR_RUNNING_MIGRATION`, `ROLLED_BACK_MIGRATION_PRESENT`                             |
| Database contains a migration this image does not know (older job vs newer schema)                                                    | `DATABASE_AHEAD_OF_IMAGE`                                                                  |
| After deploy: owner-executed hardening (history table and schema CREATE revoked from runtime role; configuration history append-only) | —                                                                                          |
| Deployed schema must equal `schema.prisma` (`prisma migrate diff --from-config-datasource --to-schema --exit-code`)                   | `schemaDrift: DRIFT`                                                                       |

Exit codes: 0 pass, 1 failed, 3 refused before connecting. Child output is redacted
(password raw and URL-encoded, any `postgres://` URL). Hardening needs no superuser:
the migration role owns the database, schema and tables it grants on.

## Real-dependency rehearsal per owner (runs in CI, not on this workstation)

`rehearse-migration-job.mjs` runs the image **by digest** with `--read-only`,
`--cap-drop ALL`, `no-new-privileges`, uid 1000 and an internal-only Docker network, and
requires every case to PASS: `refuse-plaintext-env`, `refuse-runtime-identity`,
`refuse-missing-tls`, `deploy` (applied == manifest migration set, no drift),
`deploy-idempotent`, `runtime-ddl-denied` (CREATE TABLE in app/public, CREATE SCHEMA,
ALTER, DROP, TRUNCATE, CREATE FUNCTION, read `_prisma_migrations`, `SET ROLE` to the
migration role), `runtime-dml-allowed`, `detect-database-ahead`, `detect-schema-drift`,
`verify-after-repair`, `job-sandbox`. Across the 19 matrix jobs this covers all-owner
runtime DDL denial and deployed-schema drift detection.

## Evidence on this PR

Recorded in the PR body after the workflow run: run id, per-target pass/fail, the
rehearsal manifest digest. Evidence artifacts (`p07-release-rehearsal-*`) hold every
part, SBOM, provenance, verify report and migration-job report for 90 days.

## Not proven here / remaining blockers

- **GHCR publication** remains disabled during local development. A future
  explicitly enabled manual `main` run must succeed before its source has a
  published release. Package visibility/retention on GHCR is an owner setting.
- Staging deployment by digest, sanitized config revisions, TLS/DNS/object storage
  wiring: P07-E2. Populated upgrade, backup/restore, broker/Redis/object recovery,
  alerts, RPO/RTO: P07-E3. Governance and CodeQL disposition: P07-E4. RC freeze: P07-E5.
- Only `linux/amd64` is built (the reviewed CVE VEX applies to amd64 only).
- The migration job's final stage is `scratch`, assembled from checksum-pinned
  Debian 12 packages and an immutable Node donor by `infra/release/Dockerfile.migrate`;
  it contains the native Prisma/OpenSSL runtime without a shell or package manager.
  See the [migration runtime record](S10-TRANSPORT-AND-MIGRATION-2026-11-27.md).
- P07-E1-B1's missing migration-scan gate is implemented in
  `.github/workflows/p07-release-build.yml`: every immutable migration image runs
  `scan-migration-image.mjs` before its real PostgreSQL rehearsal. The gate retains
  unfiltered findings and requires native-image proof; only individually bound
  code-absence assessments can clear their exact occurrences. It uses no CVE
  ignore list. Final-source scan and rehearsal results remain required; ordinary
  F009 runtime-image passes cannot substitute for them.
- BuildKit provenance is unsigned in the loopback rehearsal; Sigstore-signed GitHub
  attestations exist only for the GHCR publication.
