import test from 'node:test';
import assert from 'node:assert/strict';
import { expectedNativeReceipt, readNativeLock } from '../../../scripts/ci/native-rootfs.mjs';
import { NATIVE_NODE_CLOSURE_PATHS } from '../../../scripts/ci/runtime-hardening.mjs';
import { assessMigrationScan } from '../../../scripts/production/E/release/scan-migration-image.mjs';
import {
  assertSchemaEngineElf,
  parseNativeDependencies,
  parseNativeDependencyListing,
} from '../../../scripts/production/E/release/migration-native-policy.mjs';
import {
  MIGRATION_RUNTIME_LOCK,
  MIGRATION_RUNTIME_LOCK_SHA256,
  assertMigrationRuntimeLock,
  assertMigrationRuntimeProof,
  assertMigrationRuntimeReceipt,
} from '../../../scripts/production/E/release/migration-runtime.mjs';

const imageId = `sha256:${'a'.repeat(64)}`;
const { lock: nativeLock, sha256: nativeLockSha256 } = readNativeLock();
const nativeInventory = () =>
  structuredClone(expectedNativeReceipt(nativeLock, nativeLockSha256, 'migration'));

// Classifier fixtures only. The release gate must execute the real final image.
function receipt() {
  const nativeRootfs = nativeInventory();
  const libraries = [
    ['ld-musl-x86_64.so.1', nativeLock.nativeLoader],
    ['libc.musl-x86_64.so.1', nativeLock.nativeLoader],
    ['libcrypto.so.3', '/usr/lib/libcrypto.so.3'],
    ['libssl.so.3', '/usr/lib/libssl.so.3'],
  ].map(([name, file]) => ({
    name,
    path: file,
    sha256: nativeRootfs.files.find((entry) => entry.path === file).sha256,
  }));
  libraries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return {
    schemaVersion: 3,
    kind: 'carwash-migration-runtime',
    lockSha256: MIGRATION_RUNTIME_LOCK_SHA256,
    nodeImage: MIGRATION_RUNTIME_LOCK.nodeImage,
    nativeRootfs,
    schemaEngine: {
      version: '7.10.0',
      target: 'linux-musl-openssl-3.0.x',
      revision: MIGRATION_RUNTIME_LOCK.prisma.engineRevision,
      versionOutput: `schema-engine-cli ${MIGRATION_RUNTIME_LOCK.prisma.engineRevision}`,
      binary:
        '/migrate/node_modules/.pnpm/@prisma+engines@7.10.0/node_modules/@prisma/engines/schema-engine-linux-musl-openssl-3.0.x',
      sha256: MIGRATION_RUNTIME_LOCK.prisma.engineSha256,
      libraries,
    },
  };
}

function proof() {
  const value = receipt();
  return {
    imageId,
    schemaVersion: 3,
    role: 'migration',
    architecture: 'amd64',
    node: 'v24.24.0',
    prisma: '7.10.0',
    uid: 1000,
    lockSha256: MIGRATION_RUNTIME_LOCK_SHA256,
    receipt: value,
    schemaEngine: true,
    nativeClosure: true,
    fileIntegrity: true,
    native: {
      schemaVersion: 1,
      profile: 'migration',
      receipt: value.nativeRootfs,
      lockSha256: nativeLockSha256,
      node: 'v24.24.0',
      openssl: '3.5.10',
      uid: 1000,
      platform: 'linux',
      architecture: 'amd64',
      kernel: '6.18.64',
      crypto: true,
      tls: true,
      unicode: true,
      arabic: true,
      intl: true,
      packageInventory: true,
      nativeClosure: NATIVE_NODE_CLOSURE_PATHS.map((file) => ({
        path: file,
        sha256: value.nativeRootfs.files.find((entry) => entry.path === file).sha256,
      })).sort((a, b) => a.path.localeCompare(b.path, 'en')),
    },
  };
}

const report = () => ({
  SchemaVersion: 2,
  ArtifactType: 'container_image',
  Metadata: { ImageID: imageId, OS: { Family: 'alpine', Name: '3.25.0' } },
  Results: [
    {
      Target: 'migration (alpine 3.25.0)',
      Class: 'os-pkgs',
      Type: 'alpine',
      Vulnerabilities: [],
      Secrets: [],
    },
  ],
});

test('migration proof binds Node and Prisma to the same Alpine image', () => {
  assert.doesNotThrow(() => assertMigrationRuntimeLock(MIGRATION_RUNTIME_LOCK));
  assert.doesNotThrow(() => assertMigrationRuntimeReceipt(receipt()));
  assert.doesNotThrow(() => assertMigrationRuntimeProof(proof(), imageId));
  assert.deepEqual(assessMigrationScan(report(), imageId, proof()), {
    findings: [],
    assessments: [],
    secretCount: 0,
    blocking: [],
  });
});

test('migration lock refuses mutable donors, other architectures, glibc targets and unreviewed engines', () => {
  for (const mutate of [
    (v) => {
      v.nodeImage = 'node:24.24.0-alpine3.25';
    },
    (v) => {
      v.architecture = 'arm64';
    },
    (v) => {
      v.distribution.id = 'debian';
    },
    (v) => {
      v.distribution.version = '3.24.0';
    },
    (v) => {
      v.nodeVersion = '24.21.0';
    },
    (v) => {
      v.nativeRuntimeLock = '/tmp/unreviewed.lock.json';
    },
    (v) => {
      v.prisma.version = '7.9.0';
    },
    (v) => {
      v.prisma.engineTarget = 'debian-openssl-3.0.x';
    },
    (v) => {
      v.prisma.engineRevision = 'c'.repeat(40);
    },
    (v) => {
      delete v.prisma.engineSha256;
    },
    (v) => {
      v.prisma.engineSha256 = 'unverified';
    },
  ]) {
    const changed = structuredClone(MIGRATION_RUNTIME_LOCK);
    mutate(changed);
    assert.throws(() => assertMigrationRuntimeLock(changed));
  }
});

test('receipts reject rewritten APK inventory and native engine provenance drift', () => {
  for (const mutate of [
    (v) => {
      v.schemaVersion = 2;
    },
    (v) => {
      v.lockSha256 = 'c'.repeat(64);
    },
    (v) => {
      v.nodeImage = `docker.io/library/node@sha256:${'c'.repeat(64)}`;
    },
    (v) => {
      v.nativeRootfs.profile = 'runtime';
    },
    (v) => {
      v.nativeRootfs.packages.pop();
    },
    (v) => {
      v.nativeRootfs.source.apkDatabaseSha256 = 'c'.repeat(64);
    },
    (v) => {
      v.nativeRootfs.files[0].sha256 = 'c'.repeat(64);
    },
    (v) => {
      v.nativeRootfs.symlinks[0].target = '/untracked';
    },
    (v) => {
      v.schemaEngine.version = '7.9.0';
    },
    (v) => {
      v.schemaEngine.target = 'debian-openssl-3.0.x';
    },
    (v) => {
      v.schemaEngine.revision = 'c'.repeat(40);
    },
    (v) => {
      v.schemaEngine.versionOutput += ' unverified';
    },
    (v) => {
      v.schemaEngine.binary = '/migrate/../host/schema-engine-linux-musl-openssl-3.0.x';
    },
    (v) => {
      v.schemaEngine.binary =
        '/migrate/node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x';
    },
    (v) => {
      v.schemaEngine.sha256 = 'unverified';
    },
    (v) => {
      v.schemaEngine.sha256 = 'c'.repeat(64);
    },
    (v) => {
      v.schemaEngine.libraries[0].path = '/host/ld-musl-x86_64.so.1';
    },
    (v) => {
      v.schemaEngine.libraries[0].sha256 = 'c'.repeat(64);
    },
    (v) => {
      v.schemaEngine.libraries.push(v.schemaEngine.libraries[0]);
    },
    (v) => {
      v.schemaEngine.libraries.reverse();
    },
  ]) {
    const changed = receipt();
    mutate(changed);
    assert.throws(() => assertMigrationRuntimeReceipt(changed));
  }
  for (const name of [
    'ld-musl-x86_64.so.1',
    'libc.musl-x86_64.so.1',
    'libssl.so.3',
    'libcrypto.so.3',
  ]) {
    const changed = receipt();
    changed.schemaEngine.libraries = changed.schemaEngine.libraries.filter(
      (library) => library.name !== name,
    );
    assert.throws(() => assertMigrationRuntimeReceipt(changed));
  }
});

test('a glibc dependency cannot disguise itself as an inventoried musl file', () => {
  const changed = receipt();
  const loader = changed.schemaEngine.libraries.find(
    (entry) => entry.name === 'ld-musl-x86_64.so.1',
  );
  changed.schemaEngine.libraries.push({ ...loader, name: 'libc.so.6' });
  changed.schemaEngine.libraries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  assert.throws(() => assertMigrationRuntimeReceipt(changed));
});

test('foreign, partial, root-user and unsupported-kernel proofs cannot authorize scans', () => {
  for (const mutate of [
    (v) => {
      v.imageId = `sha256:${'c'.repeat(64)}`;
    },
    (v) => {
      v.schemaVersion = 2;
    },
    (v) => {
      v.role = 'runtime';
    },
    (v) => {
      v.architecture = 'arm64';
    },
    (v) => {
      v.node = 'v24.21.0';
    },
    (v) => {
      v.prisma = '7.9.0';
    },
    (v) => {
      v.uid = 0;
    },
    (v) => {
      v.lockSha256 = 'c'.repeat(64);
    },
    (v) => {
      v.native.profile = 'runtime';
    },
    (v) => {
      v.native.uid = 0;
    },
    (v) => {
      v.native.kernel = '6.11.99';
    },
    (v) => {
      v.native.lockSha256 = 'c'.repeat(64);
    },
    (v) => {
      v.native.nativeClosure.pop();
    },
    (v) => {
      v.native.nativeClosure[0].sha256 = 'c'.repeat(64);
    },
    (v) => {
      v.native.nativeClosure.push({ path: '/lib/libc.so.6', sha256: 'c'.repeat(64) });
    },
    ...['schemaEngine', 'nativeClosure', 'fileIntegrity'].map((field) => (v) => {
      v[field] = false;
    }),
    ...['crypto', 'tls', 'unicode', 'arabic', 'intl', 'packageInventory'].map((field) => (v) => {
      v.native[field] = false;
    }),
  ]) {
    const changed = proof();
    mutate(changed);
    assert.throws(() => assessMigrationScan(report(), imageId, changed));
  }
});

function elf(interpreters = [nativeLock.nativeLoader]) {
  const strings = interpreters.map((name) => Buffer.from(name + '\0'));
  const tableSize = 56 * strings.length;
  const bytes = Buffer.alloc(
    64 + tableSize + strings.reduce((sum, value) => sum + value.length, 0),
  );
  bytes.write('7f454c46', 0, 'hex');
  bytes[4] = 2;
  bytes[5] = 1;
  bytes[6] = 1;
  bytes.writeUInt16LE(3, 16);
  bytes.writeUInt16LE(62, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeBigUInt64LE(64n, 32);
  bytes.writeUInt16LE(64, 52);
  bytes.writeUInt16LE(56, 54);
  bytes.writeUInt16LE(strings.length, 56);
  let position = 64 + tableSize;
  for (const [index, value] of strings.entries()) {
    const header = 64 + index * 56;
    bytes.writeUInt32LE(3, header);
    bytes.writeBigUInt64LE(BigInt(position), header + 8);
    bytes.writeBigUInt64LE(BigInt(value.length), header + 32);
    value.copy(bytes, position);
    position += value.length;
  }
  return bytes;
}

test('ELF parser requires exactly the supported musl x64 interpreter', () => {
  assert.doesNotThrow(() => assertSchemaEngineElf(elf(), nativeLock.nativeLoader));
  for (const bytes of [
    Buffer.alloc(20),
    Buffer.alloc(120),
    elf(['/lib64/ld-linux-x86-64.so.2']),
    elf(['/lib/../lib/ld-musl-x86_64.so.1']),
    elf([nativeLock.nativeLoader, nativeLock.nativeLoader]),
    elf(['/lib/ld-musl\0-x86_64.so.1']),
  ])
    assert.throws(() => assertSchemaEngineElf(bytes, nativeLock.nativeLoader));
  for (const mutate of [
    (b) => {
      b[4] = 1;
    },
    (b) => {
      b[5] = 2;
    },
    (b) => {
      b.writeUInt16LE(183, 18);
    },
    (b) => {
      b.writeBigUInt64LE(0xffffffffffffffffn, 32);
    },
    (b) => {
      b.writeUInt16LE(0, 54);
    },
    (b) => {
      b.writeUInt16LE(0, 56);
    },
    (b) => {
      b.writeUInt32LE(1, 64);
    },
    (b) => {
      b.writeBigUInt64LE(BigInt(b.length), 72);
    },
    (b) => {
      b.writeBigUInt64LE(0n, 96);
    },
    (b) => {
      b[b.length - 1] = 1;
    },
  ]) {
    const bytes = elf();
    mutate(bytes);
    assert.throws(() => assertSchemaEngineElf(bytes, nativeLock.nativeLoader));
  }
});

function listing(prefix = '') {
  return (
    `${nativeLock.nativeLoader} (0x7000)\n` +
    `libcrypto.so.3 => ${prefix}/usr/lib/libcrypto.so.3 (0x7100)\n` +
    `libssl.so.3 => ${prefix}/usr/lib/libssl.so.3 (0x7200)\n` +
    `libc.musl-x86_64.so.1 => ${nativeLock.nativeLoader} (0x7300)\n`
  );
}

test('musl parser requires resolved, canonical and unique mappings', () => {
  assert.deepEqual(
    parseNativeDependencyListing(listing()).map((entry) => entry.name),
    ['ld-musl-x86_64.so.1', 'libc.musl-x86_64.so.1', 'libcrypto.so.3', 'libssl.so.3'],
  );
  for (const invalid of [
    '',
    'linux-vdso.so.1 (0x7000)',
    'libssl.so.3 => not found',
    listing().replace('/usr/lib/libssl.so.3', 'relative/libssl.so.3'),
    listing().replace('/usr/lib/libssl.so.3', '/usr/lib/../lib/libssl.so.3'),
    listing() + 'libssl.so.3 => /usr/lib/libssl.so.3 (0x7400)\n',
    listing() + 'unrecognized loader warning\n',
    listing().replace(/^.+\n/, ''),
    listing().replace(/^libc\.musl[^\n]+\n/m, ''),
    listing().replace(nativeLock.nativeLoader, '/tmp/ld-musl-x86_64.so.1'),
    listing() + 'libc.so.6 => /usr/lib/libc.so.6 (0x7500)\n',
  ])
    assert.throws(() => parseNativeDependencyListing(invalid));
});

test('dependency closure rejects host fallback, escaping aliases and untracked libraries', () => {
  const native = nativeInventory();
  assert.deepEqual(
    parseNativeDependencies(listing('/rootfs'), '/rootfs', native, (file) => file),
    receipt().schemaEngine.libraries,
  );
  for (const invalid of [
    listing(),
    listing('/rootfs').replace('/rootfs/usr/lib/libssl.so.3', '/rootfs-host/usr/lib/libssl.so.3'),
    listing('/rootfs').replace('/rootfs/usr/lib/libssl.so.3', '/rootfs/tmp/libssl.so.3'),
  ])
    assert.throws(() => parseNativeDependencies(invalid, '/rootfs', native, (file) => file));
  assert.throws(() =>
    parseNativeDependencies(listing('/rootfs'), '/rootfs', native, () => '/host/libcrypto.so.3'),
  );
  const output = listing('/rootfs') + 'libz.so.1 => /rootfs/usr/lib/libz.so.1 (0x7600)\n';
  const resolved = parseNativeDependencies(output, '/rootfs', native, (file) =>
    file === '/rootfs/usr/lib/libz.so.1' ? '/rootfs/usr/lib/libz.so.1.4' : file,
  );
  assert.equal(resolved.find((entry) => entry.name === 'libz.so.1').path, '/usr/lib/libz.so.1.4');
});

test('migration scan refuses absent, stale, malformed or foreign OS evidence', () => {
  for (const mutate of [
    (v) => {
      v.Results = [];
    },
    (v) => {
      v.ArtifactType = 'filesystem';
    },
    (v) => {
      v.Metadata.ImageID = `sha256:${'c'.repeat(64)}`;
    },
    (v) => {
      delete v.Metadata.OS;
    },
    (v) => {
      v.Metadata.OS.Family = 'debian';
    },
    (v) => {
      v.Metadata.OS.Name = '3.24.4';
    },
    (v) => {
      v.Results[0].Secrets = {};
    },
  ]) {
    const changed = report();
    mutate(changed);
    assert.throws(() => assessMigrationScan(changed, imageId, proof()));
  }
  assert.throws(() => assessMigrationScan({}, imageId));
  assert.throws(() => assessMigrationScan(report(), imageId, null));
});
