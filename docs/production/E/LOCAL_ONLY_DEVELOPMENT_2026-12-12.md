# Local development and deployment hold

Effective 12 December 2026 (Europe/Stockholm), the owner authorizes source fixes,
GitHub pushes, pull requests and CI verification. Application hosting on Vercel
or Railway requires separate, explicit future approval after the readiness
review. A source push, merge, successful CI run or image publication does not
grant that approval.

## Repository controls

The root `vercel.json` and the files in `apps/admin-web`, `apps/customer-web`
and `apps/operator-web` set `git.deploymentEnabled` to the Boolean `false`.
Vercel documents this value as disabling automatic Git deployments for every
branch. Each application has its own file because Vercel reads configuration
from the project's root directory. Future project linking must preserve this
setting at the configured root.

The P07 release workflow keeps complete artifact verification for pull requests,
pushes, and manual runs with the default input. It builds and pushes into a
disposable loopback registry, reads SBOM/provenance back by digest, scans migration
images, and rehearses migration jobs against disposable PostgreSQL. Rehearsal
receives no GHCR-write or OIDC token. The existing build, unit, integration,
browser and security gates remain required; active `HIGH`, `CRITICAL` and
`UNKNOWN` findings remain blocking.

GHCR publication requires all of the following:

- An explicit `workflow_dispatch` on `refs/heads/main` with `publish: true`.
- Repository variable `CW_RELEASE_PUBLISH_ENABLED` set to the exact lowercase
  string `true`.
- The caller identity
  `${GITHUB_REPOSITORY}/.github/workflows/p07-release-artifacts.yml@refs/heads/main`.

Keep `CW_RELEASE_PUBLISH_ENABLED` absent or `false` during this hold. The reusable
build independently validates publication authorization before registry
operations, and the final gate requires the selected path to succeed while the
other path is skipped. A later opt-in authorizes artifact publication only;
hosting still requires the owner's separate approval.

## Platform readback on 12 December 2026

The platform inspection found these existing resources:

| Platform | Observed state |
| --- | --- |
| Vercel | `carwash-verification` exists, with `link: null` and `rootDirectory: null`. The repository-filtered project listing returned zero connected projects, and Git deployment context showed no carwash repository link. |
| Railway | `carwash-platform` has one environment, `staging`, containing `Postgres`, `Redis`, `RabbitMQ`, and `database-provisioning`. All four have image sources with no repository or branch, are offline, and have no active deployment or pending work. No staged patch or source auto-update schedule was reported. Three existing volumes and the `MediaObjects` bucket remain. |

No provider configuration change or deployment was needed. These are dated
readback observations; the configuration files added here are repository
controls, not evidence that a provider setting was changed. Existing storage
resources are not deleted by this policy.

## Preserve the hold

Before any future source connection, recheck all matching Vercel projects and
Railway environments. Keep Vercel Git connections and deployment hooks inactive,
Railway GitHub autodeploy and PR environments disabled, and application-image
auto-updates disabled. Railway's Wait for CI option delays deployment until
checks finish; it does not enforce this hold. Avoid introducing deployment CLI,
API, hook or infrastructure-apply calls into ordinary CI.

The Vercel Git setting governs Git-triggered deployments. Manual CLI/API calls,
deployment hooks and external image consumers need their own authorization
controls. There is no Railway deployment configuration or apply workflow in this
repository. Adding a Railway config file would not disable its source or PR
triggers; the documented deployment configuration is read after a deployment
has been triggered.

Before hosting is approved, readiness evidence must identify the exact source
commit, immutable artifacts, security results, migration/rollback checks and
required acceptance results. Local or CI success alone is not production
readiness.

## Official references

- [Vercel Git deployment control](https://vercel.com/docs/project-configuration/git-configuration)
- [Vercel project-root configuration](https://vercel.com/docs/project-configuration/vercel-json)
- [Vercel Git connections](https://vercel.com/docs/project-configuration/git-settings)
- [Vercel deployment hooks](https://vercel.com/docs/deploy-hooks)
- [Railway GitHub autodeploy and Wait for CI](https://docs.railway.com/deployments/github-autodeploys)
- [Railway PR environments](https://docs.railway.com/environments)
- [Railway image updates](https://docs.railway.com/services)
- [Railway deployment configuration](https://docs.railway.com/config-as-code/reference)
