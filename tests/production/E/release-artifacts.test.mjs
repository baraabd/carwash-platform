// P07-E1: release manifest, migration job guards and release workflow policy.
// Pure/static tests; the registry, BuildKit attestations and real PostgreSQL
// behaviour are proven by .github/workflows/p07-release-build.yml on runners.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inventory } from '../../../scripts/ci/policy.mjs';
import {
  canonicalOfficialReference,
  manifestDigest,
  migrationNames,
  migrationSetDigest,
  ownerMigrationSet,
  parseDigestReference,
  repositoryFor,
  validateManifest,
} from '../../../scripts/production/E/release/manifest.mjs';
import {
  assembleParts,
  acquireRuntimeBases,
  imageBuildArguments,
} from '../../../scripts/production/E/release/build-release.mjs';
import {
  JobRefused,
  assertMigrationIdentity,
  assessHistory,
  hardeningSql,
  readMigrationDsn,
  redactor,
} from '../../../infra/release/migrate-job.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');
const D = (c) => `sha256:${c.repeat(64)}`;
const SHA = 'a'.repeat(40);
const REGISTRY = 'ghcr.io/baraabd';

function artifact(target, role, digestChar) {
  const repository = repositoryFor(REGISTRY, target.id, role);
  const a = {
    id: target.id,
    kind: target.kind,
    role,
    repository,
    digest: D(digestChar),
    reference: `${repository}@${D(digestChar)}`,
    platform: 'linux/amd64',
    attestations: {
      sbom: true,
      provenance: true,
      sbomSha256: D('7'),
      provenanceSha256: D('8'),
      registryAttestationManifests: 1,
    },
  };
  if (role === 'migration') {
    a.migrationSet = { digest: D('9'), migrations: ['20260101000000_x'] };
    a.database = target.database;
    a.migrationRole = target.migrationRole;
    a.runtimeRole = target.runtimeRole;
  }
  return a;
}

function validManifest(targets = inventory().targets) {
  const artifacts = [];
  for (const t of targets) {
    artifacts.push(artifact(t, 'runtime', 'b'));
    if (t.kind === 'service' && t.database) artifacts.push(artifact(t, 'migration', 'c'));
  }
  return {
    kind: 'carwash.release-manifest',
    schemaVersion: 1,
    source: {
      repository: 'baraabd/carwash-platform',
      sha: SHA,
      tree: 'b'.repeat(40),
      committedAt: '2026-11-23T00:00:00Z',
      lockfileBlob: 'c'.repeat(40),
      toolsLockBlob: 'd'.repeat(40),
      migrationDockerfileBlob: 'e'.repeat(40),
      configDigest: D('6'),
      dirty: false,
    },
    registry: REGISTRY,
    baseImages: {
      node: `docker.io/library/node@${D('d')}`,
      runtime: `docker.io/library/node@${D('e')}`,
      nativeLibraries: `docker.io/library/node@${D('f')}`,
    },
    artifacts,
  };
}

const codes = (problems) => problems.map((p) => p.code);

test('a complete manifest covering every catalog target validates', () => {
  assert.deepEqual(validateManifest(validManifest(), inventory().targets), []);
});

test('manifest validation rejects malformed records without treating them as an empty successful release', () => {
  const targets = inventory().targets;
  for (const malformed of [null, [], 'manifest'])
    assert.ok(codes(validateManifest(malformed, targets)).includes('MANIFEST_OBJECT_REQUIRED'));
  for (const malformed of [null, [], 0, 'artifact']) {
    const manifest = validManifest();
    manifest.artifacts.push(malformed);
    assert.ok(codes(validateManifest(manifest, targets)).includes('ARTIFACT_OBJECT_REQUIRED'));
  }
  assert.ok(codes(validateManifest(validManifest(), [])).includes('EXPECTED_TARGETS_REQUIRED'));
});

test('source configuration, provenance hashes and catalog artifact identities are mandatory', () => {
  const targets = inventory().targets;
  const cases = [
    [(manifest) => delete manifest.source.configDigest, 'SOURCE_CONFIG_DIGEST'],
    [(manifest) => delete manifest.source.toolsLockBlob, 'SOURCE_BLOB'],
    [(manifest) => delete manifest.source.migrationDockerfileBlob, 'SOURCE_BLOB'],
    [
      (manifest) => {
        manifest.source.repository = 'another/repository';
      },
      'SOURCE_REPOSITORY',
    ],
    [
      (manifest) => {
        manifest.source.committedAt = 'not a date';
      },
      'SOURCE_COMMITTED_AT',
    ],
    [
      (manifest) => delete manifest.artifacts[0].attestations.provenanceSha256,
      'ATTESTATION_DIGEST',
    ],
    [
      (manifest) => {
        manifest.artifacts[0].attestations.registryAttestationManifests = 0;
      },
      'ATTESTATION_MANIFESTS',
    ],
    [
      (manifest) => {
        manifest.artifacts[0].kind = 'web-app';
      },
      'TARGET_KIND_MISMATCH',
    ],
    [
      (manifest) => {
        manifest.artifacts[1].database = 'cw_another_owner';
      },
      'MIGRATION_IDENTITY',
    ],
    [
      (manifest) => {
        manifest.artifacts[1].migrationSet.migrations = [];
      },
      'MIGRATION_NAMES',
    ],
    [
      (manifest) => {
        manifest.artifacts[1].migrationSet.migrations.push('20260101000000_x');
      },
      'MIGRATION_NAMES',
    ],
  ];
  for (const [mutate, code] of cases) {
    const manifest = validManifest();
    mutate(manifest);
    assert.ok(codes(validateManifest(manifest, targets)).includes(code), code);
  }
});

test('every catalog database owner needs a migration artifact; others must not have one', () => {
  const targets = inventory().targets;
  const owners = targets.filter((t) => t.kind === 'service' && t.database);
  assert.ok(owners.length >= 19, 'all runtime database owners are covered');
  const m = validManifest();
  m.artifacts = m.artifacts.filter((a) => !(a.id === 'billing' && a.role === 'migration'));
  assert.ok(codes(validateManifest(m, targets)).includes('MIGRATION_ARTIFACT_MISSING'));
  const g = validManifest();
  g.artifacts.push(
    artifact(
      targets.find((t) => t.kind === 'gateway'),
      'migration',
      'e',
    ),
  );
  assert.ok(codes(validateManifest(g, targets)).includes('UNEXPECTED_MIGRATION_ARTIFACT'));
});

test('a tag (floating or not) is never a deployable reference', () => {
  for (const reference of [
    'ghcr.io/baraabd/carwash-booking:latest',
    'ghcr.io/baraabd/carwash-booking:' + SHA,
    'ghcr.io/baraabd/carwash-booking:latest@' + D('b'),
    'ghcr.io/baraabd/carwash-booking@sha256:short',
    'GHCR.io/Baraabd/carwash-booking@' + D('b'),
  ]) {
    assert.equal(parseDigestReference(reference), null, reference);
    const m = validManifest();
    m.artifacts[0].reference = reference;
    assert.ok(codes(validateManifest(m, inventory().targets)).includes('REFERENCE_NOT_BY_DIGEST'));
  }
  assert.deepEqual(parseDigestReference(`localhost:5000/baraabd/carwash-booking@${D('b')}`), {
    repository: 'localhost:5000/baraabd/carwash-booking',
    digest: D('b'),
  });
});

test('an official base image is recorded canonically whatever mirror served it', () => {
  const digest = D('d');
  assert.equal(
    canonicalOfficialReference('node:24.24.0-alpine3.25', digest),
    `docker.io/library/node@${digest}`,
  );
  assert.ok(parseDigestReference(canonicalOfficialReference('node:24', digest)));
  assert.throws(
    () => canonicalOfficialReference('public.ecr.aws/docker/library/node:24', digest),
    /NOT_AN_OFFICIAL_IMAGE/,
  );
  const m = validManifest();
  m.baseImages.node = `node@${digest}`;
  assert.ok(codes(validateManifest(m, inventory().targets)).includes('BASE_IMAGE_NOT_BY_DIGEST'));
});

test('dirty source, tag base images, missing attestations and digest mismatch are refused', () => {
  const t = inventory().targets;
  const dirty = validManifest();
  dirty.source.dirty = true;
  assert.ok(codes(validateManifest(dirty, t)).includes('SOURCE_NOT_CLEAN'));
  const base = validManifest();
  base.baseImages.node = 'node:24.24.0-alpine3.25';
  assert.ok(codes(validateManifest(base, t)).includes('BASE_IMAGE_NOT_BY_DIGEST'));
  const unattested = validManifest();
  unattested.artifacts[1].attestations.provenance = false;
  assert.ok(codes(validateManifest(unattested, t)).includes('ATTESTATIONS_MISSING'));
  const mismatch = validManifest();
  mismatch.artifacts[0].digest = D('f');
  assert.ok(codes(validateManifest(mismatch, t)).includes('DIGEST_MISMATCH'));
  const moved = validManifest();
  moved.artifacts[0].reference = `ghcr.io/someone-else/carwash-x@${moved.artifacts[0].digest}`;
  assert.ok(codes(validateManifest(moved, t)).includes('REPOSITORY_MISMATCH'));
  const unknown = validManifest();
  unknown.artifacts.push({ ...artifact({ id: 'ghost', kind: 'service' }, 'runtime', 'a') });
  assert.ok(codes(validateManifest(unknown, t)).includes('UNKNOWN_TARGET'));
});

test('assembly refuses parts from different commits or base images and digests the result', () => {
  const targets = inventory().targets;
  const full = validManifest();
  const parts = targets.map((t) => ({
    source: full.source,
    registry: REGISTRY,
    baseImages: full.baseImages,
    artifacts: full.artifacts.filter((a) => a.id === t.id),
  }));
  const manifest = assembleParts(parts, REGISTRY, targets);
  const { manifestDigest: recorded, ...body } = manifest;
  assert.equal(recorded, manifestDigest(body));
  assert.equal(manifestDigest(body), manifestDigest(JSON.parse(JSON.stringify(body))));
  const drifted = structuredClone(parts);
  drifted[3].source = { ...drifted[3].source, sha: 'f'.repeat(40) };
  assert.throws(() => assembleParts(drifted, REGISTRY, targets), /different sources/);
  const rebased = structuredClone(parts);
  rebased[2].baseImages = { node: `node@${D('e')}` };
  assert.throws(() => assembleParts(rebased, REGISTRY, targets), /different base images/);
  assert.throws(() => assembleParts(parts.slice(1), REGISTRY, targets), /invalid/);
});

test('migration set digest is order-independent, content-bound and line-ending proof', () => {
  const a = '100644 blob ' + '1'.repeat(40) + '\tservices/x/prisma/migrations/1_a/migration.sql';
  const b = '100644 blob ' + '2'.repeat(40) + '\tservices/x/prisma/schema.prisma';
  assert.equal(migrationSetDigest(`${a}\n${b}`), migrationSetDigest(`${b}\r\n${a}\n`));
  assert.notEqual(
    migrationSetDigest(`${a}\n${b}`),
    migrationSetDigest(a.replace('1'.repeat(40), '3'.repeat(40)) + `\n${b}`),
  );
  assert.deepEqual(migrationNames(`${a}\n${b}`), ['1_a']);
  assert.throws(() => migrationSetDigest(''), /EMPTY_MIGRATION_SET/);
});

test('owner migration sets read from git match the committed migration directories', () => {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  for (const target of inventory().targets.filter((t) => t.kind === 'service' && t.database)) {
    const set = ownerMigrationSet(root, head, target.path);
    const committed = execFileSync(
      'git',
      ['ls-tree', '--name-only', `${head}:${target.path}/prisma/migrations`],
      { cwd: root, encoding: 'utf8' },
    )
      .split('\n')
      .filter((n) => n && n !== 'migration_lock.toml')
      .sort();
    assert.deepEqual(set.migrations, committed, target.id);
    assert.match(set.digest, /^sha256:[0-9a-f]{64}$/);
  }
});

test('the migration job only accepts a mounted secret file, never a plaintext env DSN', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cw-mj-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const one = path.join(dir, 'dsn');
  writeFileSync(one, 'postgresql://u:p@h/db\n');
  const two = path.join(dir, 'two');
  writeFileSync(two, 'postgresql://a\npostgresql://b\n');
  assert.equal(readMigrationDsn({ MIGRATION_DATABASE_URL_FILE: one }), 'postgresql://u:p@h/db');
  const refused = (env) => {
    try {
      readMigrationDsn(env);
    } catch (error) {
      assert.ok(error instanceof JobRefused);
      return error.code;
    }
    return 'ACCEPTED';
  };
  assert.equal(
    refused({ DATABASE_URL: 'x', MIGRATION_DATABASE_URL_FILE: one }),
    'PLAINTEXT_DATABASE_URL_REFUSED',
  );
  assert.equal(refused({}), 'MIGRATION_DATABASE_URL_FILE_REQUIRED');
  assert.equal(
    refused({ MIGRATION_DATABASE_URL_FILE: 'relative/dsn' }),
    'SECRET_FILE_NOT_ABSOLUTE',
  );
  assert.equal(refused({ MIGRATION_DATABASE_URL_FILE: two }), 'SECRET_FILE_MUST_HOLD_ONE_DSN');
  assert.equal(refused({ MIGRATION_DATABASE_URL_FILE: dir }), 'SECRET_FILE_NOT_REGULAR');
});

test('the migration job accepts only its own migration identity, database, schema and TLS', () => {
  const ok =
    'postgresql://cw_booking_migrate:s3cret@db.internal:5432/cw_booking?schema=app&sslmode=verify-full';
  const identity = assertMigrationIdentity(ok, 'booking');
  assert.equal(identity.user, 'cw_booking_migrate');
  assert.equal(identity.appRole, 'cw_booking_app');
  assert.ok(!JSON.stringify(identity).includes('s3cret'));
  const code = (dsn, service = 'booking', opts) => {
    try {
      assertMigrationIdentity(dsn, service, opts);
      return 'ACCEPTED';
    } catch (error) {
      return error.code;
    }
  };
  assert.equal(
    code(ok.replace('cw_booking_migrate', 'cw_booking_app')),
    'NOT_THIS_OWNERS_MIGRATION_IDENTITY',
  );
  assert.equal(
    code(ok.replace('cw_booking_migrate', 'postgres')),
    'NOT_THIS_OWNERS_MIGRATION_IDENTITY',
  );
  assert.equal(code(ok, 'billing'), 'NOT_THIS_OWNERS_MIGRATION_IDENTITY');
  assert.equal(code(ok.replace('/cw_booking?', '/cw_billing?')), 'NOT_THIS_OWNERS_DATABASE');
  assert.equal(code(ok.replace('schema=app', 'schema=public')), 'DSN_SCHEMA_MUST_BE_APP');
  assert.equal(code(ok.replace('&sslmode=verify-full', '')), 'DSN_TLS_REQUIRED');
  assert.equal(code(ok.replace('sslmode=verify-full', 'sslmode=prefer')), 'DSN_TLS_REQUIRED');
  assert.equal(
    code(ok.replace('&sslmode=verify-full', ''), 'booking', { tlsMode: 'disabled-rehearsal' }),
    'ACCEPTED',
  );
  assert.equal(code(ok, 'booking', { tlsMode: 'off' }), 'TLS_MODE_INVALID');
  assert.equal(code(ok.replace(':s3cret', '')), 'DSN_PASSWORD_REQUIRED');
  assert.equal(
    code('mysql://cw_booking_migrate:x@h/cw_booking?schema=app&sslmode=require'),
    'DSN_PROTOCOL',
  );
  assert.equal(code(ok, '../booking'), 'SERVICE_INVALID');
});

test('job output redaction removes the password in raw and encoded form and any DSN', () => {
  const dsn = 'postgresql://cw_x_migrate:p%40ss-w0rd@h:5432/cw_x?schema=app';
  const redact = redactor(dsn);
  const out = redact(`error at ${dsn} using p@ss-w0rd and p%40ss-w0rd; postgres://other:zz@q/r`);
  assert.ok(!out.includes('p@ss-w0rd') && !out.includes('p%40ss-w0rd') && !out.includes('zz@q'));
});

test('history assessment fails closed on modified, failed, rolled-back or newer migrations', () => {
  const local = [
    { name: '1_a', checksum: 'x1' },
    { name: '2_b', checksum: 'x2' },
  ];
  const row = (name, checksum, extra = {}) => ({
    migration_name: name,
    checksum,
    finished_at: '2026-10-11T00:00:00Z',
    rolled_back_at: null,
    ...extra,
  });
  assert.deepEqual(assessHistory(local, [row('1_a', 'x1')], 'before'), {
    applied: ['1_a'],
    pending: ['2_b'],
    problems: [],
  });
  assert.deepEqual(codes(assessHistory(local, [row('1_a', 'x1')], 'after').problems), [
    'MIGRATIONS_NOT_APPLIED',
  ]);
  assert.deepEqual(codes(assessHistory(local, [row('1_a', 'zz')], 'before').problems), [
    'APPLIED_MIGRATION_MODIFIED',
  ]);
  assert.deepEqual(codes(assessHistory(local, [row('3_c', 'x3')], 'before').problems), [
    'DATABASE_AHEAD_OF_IMAGE',
  ]);
  assert.deepEqual(
    codes(assessHistory(local, [row('1_a', 'x1', { finished_at: null })], 'before').problems),
    ['FAILED_OR_RUNNING_MIGRATION'],
  );
  assert.deepEqual(
    codes(
      assessHistory(local, [row('1_a', 'x1', { rolled_back_at: '2026-10-11T00:00:00Z' })], 'before')
        .problems,
    ),
    ['ROLLED_BACK_MIGRATION_PRESENT'],
  );
});

test('owner hardening removes history access and DDL from the runtime role only', () => {
  const sql = hardeningSql('configuration');
  assert.match(
    sql,
    /REVOKE ALL ON TABLE app\._prisma_migrations FROM PUBLIC, "cw_configuration_app"/,
  );
  assert.match(sql, /REVOKE CREATE ON SCHEMA app FROM PUBLIC, "cw_configuration_app"/);
  assert.match(sql, /REVOKE UPDATE, DELETE, TRUNCATE/);
  assert.doesNotMatch(sql, /GRANT (?!CONNECT)/);
});

test('migration image: no app code, install shared across owners, non-root, no package managers', () => {
  const dockerfile = read('infra/release/Dockerfile.migrate');
  assert.ok(
    dockerfile.indexOf('pnpm install --frozen-lockfile') <
      dockerfile.indexOf('ARG SERVICE\nRUN test'),
  );
  assert.match(dockerfile, /^USER 1000:1000$/m);
  assert.match(dockerfile, /FROM scratch AS job/);
  assert.doesNotMatch(dockerfile, /FROM \$\{NODE_IMAGE\} AS job/);
  assert.match(dockerfile, /COPY --from=builder --chown=0:0 \/migration-rootfs\/ \//);
  const engineTarget = 'ENV PRISMA_CLI_BINARY_TARGETS=linux-musl-openssl-3.0.x';
  assert.ok(dockerfile.includes(engineTarget));
  assert.ok(
    dockerfile.indexOf(engineTarget) < dockerfile.indexOf('pnpm install --frozen-lockfile'),
  );
  assert.match(dockerfile, /schema-engine-linux-musl-openssl-3\.0\.x.*fs\.constants\.X_OK/);
  assert.match(
    dockerfile,
    /COPY scripts\/ci\/native-rootfs\.mjs scripts\/ci\/native-runtime\.lock\.json/,
  );
  const nativeStage = dockerfile
    .split('FROM ${NODE_IMAGE} AS native_rootfs\n')[1]
    ?.split('FROM ${NODE_IMAGE} AS builder')[0];
  assert.ok(nativeStage, 'Migration rootfs must be assembled from the pristine donor');
  assert.match(
    nativeStage,
    /--source-root \/ --output-root \/migration-rootfs --profile migration/,
  );
  assert.doesNotMatch(nativeStage, /pnpm|COPY (?:packages|services)|\/deploy/);
  assert.match(dockerfile, /COPY --from=native_rootfs \/migration-rootfs\/ \/migration-rootfs\//);
  assert.match(
    dockerfile,
    /COPY[^\n]*scripts\/production\/E\/release\/migration-native-policy\.mjs/,
  );
  assert.match(dockerfile, /RUN node scripts\/production\/E\/release\/migration-rootfs\.mjs/);
  assert.doesNotMatch(dockerfile, /MIGRATION_RUNTIME_IMAGE|MIGRATION_NATIVE_IMAGE/);
  assert.match(
    dockerfile,
    /ENTRYPOINT \["\/usr\/local\/bin\/node", "\/migrate\/migrate-job\.mjs"\]/,
  );
  assert.doesNotMatch(dockerfile, /COPY[^\n]*\/deploy\/dist/);
  assert.doesNotMatch(dockerfile, /:latest/);
  const ignore = read('infra/release/Dockerfile.migrate.dockerignore');
  assert.match(ignore, /^!infra\/release\/migrate-job\.mjs$/m);
  assert.match(ignore, /^!scripts\/production\/E\/release\/migration-rootfs\.mjs$/m);
  assert.match(ignore, /^!scripts\/production\/E\/release\/migration-runtime\.lock\.json$/m);
  assert.match(ignore, /^!scripts\/production\/E\/release\/migration-native-policy\.mjs$/m);
  assert.match(ignore, /^!scripts\/ci\/native-rootfs\.mjs$/m);
  assert.match(ignore, /^!scripts\/ci\/native-runtime\.lock\.json$/m);
  assert.match(ignore, /^\.env$/m);
});

test('release workflows: SHA-pinned actions, no floating tags, rehearsal has no write token', () => {
  const files = readdirSync(path.join(root, '.github/workflows')).filter((f) =>
    f.startsWith('p07-release'),
  );
  assert.deepEqual(files.sort(), ['p07-release-artifacts.yml', 'p07-release-build.yml']);
  for (const file of files) {
    const text = read(`.github/workflows/${file}`);
    for (const [, ref] of text.matchAll(/uses: ([^\s]+)/g)) {
      if (ref.startsWith('./')) continue;
      assert.match(ref, /@[0-9a-f]{40}$/, `${file}: ${ref} must be pinned to a commit`);
    }
    assert.doesNotMatch(text, /:latest\b/);
    if (text.includes('actions/setup-node')) assert.match(text, /node-version-file: \.nvmrc/);
  }
  const caller = read('.github/workflows/p07-release-artifacts.yml');
  const rehearse = /rehearse:\n([\s\S]*?)\n {2}publish:/.exec(caller)[1];
  assert.doesNotMatch(rehearse, /:\s*write/);
  assert.match(rehearse, /publish: false/);
  const publish = caller.split('\n  publish:')[1].split('\n  gate:')[0];
  assert.match(publish, /needs: policy/);
  assert.match(publish, /needs\.policy\.outputs\.mode == 'publication'/);
  assert.match(publish, /publish: true/);
  const build = read('.github/workflows/p07-release-build.yml');
  assert.doesNotMatch(build.split('\njobs:')[0], /^permissions:/m);
  assert.match(build, /release-workflow-gate\.mjs --authorize-build/);
  assert.match(build, /--provenance=mode=max|verify-release\.mjs --part/);
});

test('the build pins every image build arg by digest and records only the pushed digest', () => {
  const source = read('scripts/production/E/release/build-release.mjs');
  assert.match(source, /'--provenance=mode=max'/);
  assert.match(source, /'--sbom=true'/);
  assert.match(source, /reference: canonicalOfficialReference\(tag, digest\)/);
  assert.match(source, /migrationNode: migrationLock\.nodeImage/);
  assert.match(source, /containerimage\.digest/);
  assert.match(source, /assertCleanSource\(\)/);
});

test('runtime and migration builds receive their own immutable image inputs', () => {
  const inputs = {
    target: { id: 'booking' },
    nodeBase: {
      reference: `docker.io/library/node@${D('a')}`,
      pullReference: `public.ecr.aws/docker/library/node@${D('a')}`,
    },
    migrationBase: {
      reference: `docker.io/library/node@${D('b')}`,
      pullReference: `public.ecr.aws/docker/library/node@${D('b')}`,
    },
    toolLock: {
      runtime: { image: `docker.io/library/node@${D('c')}` },
      nativeLibraries: { image: `docker.io/library/node@${D('d')}` },
    },
    runtimeBases: {
      runtime: {
        reference: `docker.io/library/node@${D('c')}`,
        pullReference: `public.ecr.aws/docker/library/node@${D('c')}`,
      },
      nativeLibraries: {
        reference: `docker.io/library/node@${D('d')}`,
        pullReference: `public.ecr.aws/docker/library/node@${D('d')}`,
      },
    },
  };
  assert.deepEqual(imageBuildArguments({ ...inputs, role: 'runtime' }), [
    '--build-arg',
    `NODE_IMAGE=${inputs.nodeBase.pullReference}`,
    '--build-arg',
    `RUNTIME_IMAGE=${inputs.runtimeBases.runtime.pullReference}`,
    '--build-arg',
    `NATIVE_RUNTIME_IMAGE=${inputs.runtimeBases.nativeLibraries.pullReference}`,
  ]);
  assert.deepEqual(imageBuildArguments({ ...inputs, role: 'migration' }), [
    '--build-arg',
    `NODE_IMAGE=${inputs.migrationBase.pullReference}`,
    '--build-arg',
    'SERVICE=booking',
  ]);
  const direct = structuredClone(inputs);
  direct.migrationBase.pullReference = `node@${D('b')}`;
  assert.equal(
    imageBuildArguments({ ...direct, role: 'migration' })[1],
    `NODE_IMAGE=node@${D('b')}`,
  );
  for (const [role, mutate] of [
    [
      'runtime',
      (value) => {
        value.nodeBase.pullReference = 'node:24';
      },
    ],
    [
      'migration',
      (value) => {
        value.migrationBase.pullReference = 'node:24';
      },
    ],
    [
      'migration',
      (value) => {
        value.migrationBase.pullReference = `node@${D('e')}`;
      },
    ],
    [
      'runtime',
      (value) => {
        value.toolLock.runtime.image = 'runtime:latest';
      },
    ],
    [
      'runtime',
      (value) => {
        value.toolLock.nativeLibraries.image = 'native:latest';
      },
    ],
    [
      'runtime',
      (value) => {
        delete value.runtimeBases;
      },
    ],
    [
      'runtime',
      (value) => {
        value.nodeBase.pullReference = `example.com/library/node@${D('a')}`;
      },
    ],
    [
      'migration',
      (value) => {
        value.migrationBase.pullReference = `public.ecr.aws/docker/library/other@${D('b')}`;
      },
    ],
    ...['runtime', 'nativeLibraries'].flatMap((name) => [
      [
        'runtime',
        (value) => {
          value.runtimeBases[name].pullReference = 'node:24';
        },
      ],
      [
        'runtime',
        (value) => {
          value.runtimeBases[name].pullReference = `public.ecr.aws/docker/library/node@${D('e')}`;
        },
      ],
      [
        'runtime',
        (value) => {
          value.runtimeBases[name].reference = `docker.io/library/node@${D('e')}`;
          value.runtimeBases[name].pullReference = `public.ecr.aws/docker/library/node@${D('e')}`;
        },
      ],
      [
        'runtime',
        (value) => {
          const digest = value.runtimeBases[name].reference.split('@')[1];
          value.runtimeBases[name].pullReference =
            `public.ecr.aws/docker/library/unrelated@${digest}`;
        },
      ],
    ]),
  ]) {
    const changed = structuredClone(inputs);
    mutate(changed);
    assert.throws(() => imageBuildArguments({ ...changed, role }));
  }
  assert.throws(() => imageBuildArguments({ ...inputs, role: 'unrecognized' }));
});

async function withOfficialMirror(fn) {
  const values = {
    CW_PREFER_OFFICIAL_IMAGE_MIRROR: 'true',
    CW_OFFICIAL_IMAGE_MIRRORS: 'public.ecr.aws/docker/library',
  };
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, values);
    await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('release donor acquisition passes verified mirror identities into immutable build arguments', async () => {
  await withOfficialMirror(async () => {
    const toolLock = {
      runtime: { image: `docker.io/library/node@${D('c')}` },
      nativeLibraries: { image: `docker.io/library/node@${D('d')}` },
    };
    const calls = [];
    const bases = await acquireRuntimeBases(toolLock, async (argv) => {
      calls.push(argv);
      return {
        code: 0,
        stdout: argv[0] === 'image' ? JSON.stringify([argv.at(-1)]) : '',
        stderr: '',
      };
    });
    const mirror = 'public.ecr.aws/docker/library/node';
    assert.deepEqual(bases, {
      runtime: { reference: toolLock.runtime.image, pullReference: `${mirror}@${D('c')}` },
      nativeLibraries: {
        reference: toolLock.nativeLibraries.image,
        pullReference: `${mirror}@${D('d')}`,
      },
    });
    assert.deepEqual(calls, [
      ['pull', `${mirror}@${D('c')}`],
      ['image', 'inspect', '--format', '{{json .RepoDigests}}', `${mirror}@${D('c')}`],
      ['pull', `${mirror}@${D('d')}`],
      ['image', 'inspect', '--format', '{{json .RepoDigests}}', `${mirror}@${D('d')}`],
    ]);
    assert.deepEqual(
      imageBuildArguments({
        target: { id: 'booking' },
        role: 'runtime',
        nodeBase: bases.runtime,
        runtimeBases: bases,
        toolLock,
      }),
      [
        '--build-arg',
        `NODE_IMAGE=${mirror}@${D('c')}`,
        '--build-arg',
        `RUNTIME_IMAGE=${mirror}@${D('c')}`,
        '--build-arg',
        `NATIVE_RUNTIME_IMAGE=${mirror}@${D('d')}`,
      ],
    );
    assert.equal(bases.runtime.reference, toolLock.runtime.image);
    assert.equal(bases.nativeLibraries.reference, toolLock.nativeLibraries.image);
  });
});

test('identical release donor roles share one verified pull and preserve immutable fallback', async () => {
  await withOfficialMirror(async () => {
    const reference = `docker.io/library/node@${D('c')}`;
    const calls = [];
    const bases = await acquireRuntimeBases(
      { runtime: { image: reference }, nativeLibraries: { image: reference } },
      async (argv) => {
        calls.push(argv);
        if (argv[0] === 'pull' && argv[1].startsWith('public.ecr.aws/'))
          return { code: 1, stdout: '', stderr: 'toomanyrequests' };
        return {
          code: 0,
          stdout: argv[0] === 'image' ? JSON.stringify([`node@${D('c')}`]) : '',
          stderr: '',
        };
      },
    );
    assert.deepEqual(bases.runtime, { reference, pullReference: reference });
    assert.deepEqual(bases.nativeLibraries, bases.runtime);
    assert.notEqual(bases.nativeLibraries, bases.runtime);
    assert.deepEqual(calls, [
      ['pull', `public.ecr.aws/docker/library/node@${D('c')}`],
      ['pull', reference],
      ['image', 'inspect', '--format', '{{json .RepoDigests}}', reference],
    ]);
  });
});

test('release donor acquisition rejects a successful mirror response with different content', async () => {
  await withOfficialMirror(async () => {
    const reference = `docker.io/library/node@${D('c')}`;
    const calls = [];
    await assert.rejects(
      acquireRuntimeBases(
        { runtime: { image: reference }, nativeLibraries: { image: reference } },
        async (argv) => {
          calls.push(argv);
          return {
            code: 0,
            stdout:
              argv[0] === 'image'
                ? JSON.stringify([`public.ecr.aws/docker/library/node@${D('d')}`])
                : '',
            stderr: '',
          };
        },
      ),
      /Pulled image digest does not match pinned reference/,
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], 'pull');
    assert.equal(calls[1][0], 'image');
  });
});

test('release tool lock names the authenticated musl source and exact runtime package versions', () => {
  const tools = JSON.parse(read('scripts/ci/tools.lock.json'));
  const native = JSON.parse(read('scripts/ci/native-runtime.lock.json'));
  const reference = `docker.io/library/node@${native.source.indexDigest}`;
  for (const name of ['runtime', 'nativeLibraries']) {
    assert.equal(tools[name].image, reference);
    assert.equal(
      tools[name].sourceTag,
      `node:${native.node.version}-alpine${native.distribution.version.replace(/\.0$/, '')}`,
    );
    assert.equal(tools[name].platform, 'linux/amd64');
    assert.deepEqual(tools[name].distribution, native.distribution);
    assert.equal(tools[name].nativeRuntimeLock, 'scripts/ci/native-runtime.lock.json');
    assert.equal(tools[name].profile, 'runtime');
  }
  assert.deepEqual(tools.nativeLibraries.packages, native.profiles.runtime.packages);
  assert.deepEqual(
    tools.nativeLibraries.packageVersions,
    Object.fromEntries(
      native.packages
        .filter((pkg) => native.profiles.runtime.packages.includes(pkg.name))
        .map((pkg) => [pkg.name, pkg.version]),
    ),
  );
  assert.equal(tools.runtime.sourceManifestDigest, native.source.manifestDigest);
  assert.equal(Object.hasOwn(tools.nativeLibraries, 'packageVersion'), false);
});
