import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Script } from 'node:vm';
import { inventory, ROOT } from '../../scripts/ci/policy.mjs';
import { assessUnfilteredImageScan } from '../../scripts/ci/image-security.mjs';
import {
  assertHardenedRuntimeSbom,
  assertNativeKernel,
  assertNativeRuntimeProof,
  HARDENED_NATIVE_IMAGE,
  HARDENED_RUNTIME_IMAGE,
  nativeRuntimeProbeSource,
} from '../../scripts/ci/runtime-hardening.mjs';
import { renderServiceFiles } from '../../scripts/dev/service-template.mjs';
import { imageId, imageScan, nativeProof, nativeSbom } from './f009-native-fixtures.mjs';

test('all runtime images assemble the reviewed musl rootfs from scratch before dropping privileges', () => {
  const files = [
    'Dockerfile',
    ...inventory().targets.map((target) => `${target.path}/Dockerfile`),
  ].map((file) => readFileSync(path.join(ROOT, file), 'utf8'));
  files.push(renderServiceFiles('identity').get('Dockerfile'));
  for (const source of files) {
    assert.ok(source.includes(`ARG RUNTIME_IMAGE=${HARDENED_RUNTIME_IMAGE}`));
    assert.ok(source.includes(`ARG NATIVE_RUNTIME_IMAGE=${HARDENED_NATIVE_IMAGE}`));
    assert.ok(
      source.includes(
        'COPY scripts/ci/native-rootfs.mjs scripts/ci/native-runtime.lock.json /assembly/',
      ),
    );
    assert.ok(source.includes('"--profile", "runtime"'));
    const final = source.slice(source.indexOf('FROM scratch AS runner'));
    assert.ok(final.startsWith('FROM scratch AS runner'));
    assert.ok(final.includes('COPY --from=native_rootfs /runtime-rootfs /'));
    assert.match(final, /^USER 1000:1000$/m);
    assert.doesNotMatch(final, /^RUN /m);
    assert.doesNotMatch(source, /distroless|gcompat|apt-get|apk add|REMOVE_LEGACY_CONVERTERS/);
  }
});

test('musl support gate accepts supported Linux kernels and rejects old or unproven platforms', () => {
  for (const release of [
    '6.12.0',
    '6.12.64+',
    '6.18.2-custom',
    '7.0.9-ajay-7.0.9-nocgroupwb-memcg-lru+',
  ])
    assert.doesNotThrow(() => assertNativeKernel(release, 'linux', 'amd64'));
  for (const release of [
    undefined,
    '',
    '6.12',
    '6.12.0\n',
    '5.99.0',
    '6.11.99',
    'unknown',
    '6.12.0 untrusted',
  ])
    assert.throws(() => assertNativeKernel(release, 'linux', 'amd64'));
  for (const [platform, architecture] of [
    ['darwin', 'amd64'],
    ['linux', 'arm64'],
    ['linux', undefined],
  ])
    assert.throws(() => assertNativeKernel('6.12.0', platform, architecture));
});

test('common runtime proof and migration profile parse independently and bind the actual image', () => {
  for (const profile of ['runtime', 'migration']) {
    assert.doesNotThrow(() => new Script(nativeRuntimeProbeSource(profile)));
    assert.doesNotThrow(() => assertNativeRuntimeProof(nativeProof(profile), imageId, profile));
  }
  assert.throws(() => nativeRuntimeProbeSource('unknown'));
  assert.throws(() => assertNativeRuntimeProof(nativeProof('migration'), imageId));
  assert.throws(() => assertNativeRuntimeProof(undefined, imageId));
  assert.throws(() => assertNativeRuntimeProof(nativeProof(), undefined));
  for (const change of [
    { imageId: `sha256:${'b'.repeat(64)}` },
    { schemaVersion: 2 },
    { profile: 'migration' },
    { lockSha256: '0'.repeat(64) },
    { node: 'v24.21.0' },
    { uid: 0 },
    { architecture: 'arm64' },
    { platform: 'darwin' },
    { kernel: '6.11.99' },
    { openssl: undefined },
  ])
    assert.throws(() => assertNativeRuntimeProof({ ...nativeProof(), ...change }, imageId));
  for (const field of ['crypto', 'tls', 'unicode', 'arabic', 'intl', 'packageInventory'])
    assert.throws(() => assertNativeRuntimeProof({ ...nativeProof(), [field]: false }, imageId));
});

test('rootfs receipt cannot change package records, hashes, aliases, omissions or donor provenance', () => {
  for (const mutate of [
    (receipt) => {
      receipt.packages.pop();
    },
    (receipt) => {
      receipt.packages.push(receipt.packages[0]);
    },
    (receipt) => {
      receipt.packages[0].version = 'unreviewed';
    },
    (receipt) => {
      receipt.packages[0].recordSha256 = '0'.repeat(64);
    },
    (receipt) => {
      receipt.apkDatabase.sha256 = '0'.repeat(64);
    },
    (receipt) => {
      receipt.node.sha256 = '0'.repeat(64);
    },
    (receipt) => {
      receipt.source.indexDigest = `sha256:${'b'.repeat(64)}`;
    },
    (receipt) => {
      receipt.source.manifestDigest = `sha256:${'b'.repeat(64)}`;
    },
    (receipt) => {
      receipt.files[0].sha256 = '0'.repeat(64);
    },
    (receipt) => {
      receipt.files[0].mode = 0o777;
    },
    (receipt) => {
      receipt.files.shift();
    },
    (receipt) => {
      receipt.symlinks[0].target = '/app/other';
    },
    (receipt) => {
      receipt.omittedPackageFiles.push('/lib/ld-musl-x86_64.so.1');
    },
  ]) {
    const proof = nativeProof();
    mutate(proof.receipt);
    assert.throws(() => assertNativeRuntimeProof(proof, imageId));
  }
});

test('native execution proof rejects omitted, duplicated, changed and foreign loaded objects', () => {
  for (const mutate of [
    (proof) => {
      delete proof.nativeClosure;
    },
    (proof) => {
      proof.nativeClosure.shift();
    },
    (proof) => {
      proof.nativeClosure.push(proof.nativeClosure[0]);
    },
    (proof) => {
      proof.nativeClosure[0].sha256 = '0'.repeat(64);
    },
    (proof) => {
      proof.nativeClosure[0].path = '/lib/x86_64-linux-gnu/libc.so.6';
    },
    (proof) => {
      proof.nativeClosure.push({ path: '/usr/lib/libssl.so.3', sha256: 'a'.repeat(64) });
    },
  ]) {
    const proof = nativeProof();
    mutate(proof);
    assert.throws(() => assertNativeRuntimeProof(proof, imageId));
  }
});

test('a valid musl proof grants no exemption to any unfiltered HIGH, CRITICAL or UNKNOWN', () => {
  const findings = ['HIGH', 'CRITICAL', 'UNKNOWN'].map((Severity) => ({
    VulnerabilityID: 'CVE-2099-99999',
    PkgName: 'musl',
    InstalledVersion: '1.2.6-r7',
    Severity,
  }));
  const result = assessUnfilteredImageScan(imageScan(findings), 'amd64', nativeProof());
  assert.deepEqual(result.unreviewedBlocking, result.findings);
  assert.equal(result.reviewedFindingCount, 0);
  assert.equal(result.findings.length, 3);
});

test('scan provenance rejects detached image, wrong distribution and incomplete architecture', () => {
  for (const mutate of [
    (scan) => {
      scan.Metadata.ImageID = `sha256:${'b'.repeat(64)}`;
    },
    (scan) => {
      delete scan.Metadata.ImageID;
    },
    (scan) => {
      scan.Metadata.OS = { Family: 'debian', Name: '13.8' };
    },
    (scan) => {
      scan.Metadata.OS.Name = '3.24.0';
    },
    (scan) => {
      scan.ArtifactType = 'filesystem';
    },
    (scan) => {
      delete scan.ArtifactType;
    },
  ]) {
    const scan = imageScan();
    mutate(scan);
    assert.throws(() => assessUnfilteredImageScan(scan, 'amd64', nativeProof()));
  }
  for (const architecture of ['arm64', undefined])
    assert.throws(() => assessUnfilteredImageScan(imageScan(), architecture, nativeProof()));
});

test('SBOM profiles require exact musl and CA identities and forbid unintended OS components', () => {
  for (const profile of ['runtime', 'migration'])
    assert.doesNotThrow(() => assertHardenedRuntimeSbom(nativeSbom(profile), profile));
  assert.throws(() => assertHardenedRuntimeSbom(nativeSbom('migration')));
  for (const mutate of [
    (value) => {
      value.components.shift();
    },
    (value) => {
      value.components.push(value.components[0]);
    },
    (value) => {
      value.components[0].version = 'patched-unrecorded';
    },
    (value) => {
      value.components[0].purl = 'pkg:apk/alpine/unrecorded';
    },
    (value) => {
      value.components.push({ name: 'libc6', version: '2.41', purl: 'pkg:deb/debian/libc6@2.41' });
    },
    (value) => {
      value.components.push({ name: 'gcompat' });
    },
    (value) => {
      value.components.push({ name: 'busybox' });
    },
  ]) {
    const value = nativeSbom();
    mutate(value);
    assert.throws(() => assertHardenedRuntimeSbom(value));
  }
});

test('historical glibc VEX retains its original scope and is never applied to the musl runtime', () => {
  const vex = JSON.parse(
    readFileSync(path.join(ROOT, 'security/vex/removed-legacy-converters.openvex.json'), 'utf8'),
  );
  assert.deepEqual(
    vex.statements.map((statement) => statement.vulnerability.name),
    ['CVE-2026-121757', 'CVE-2026-121758', 'CVE-2026-124024'],
  );
  for (const statement of vex.statements) {
    assert.deepEqual(statement.products, [
      { '@id': 'pkg:deb/debian/libc6@2.41-12%2Bdeb13u4?arch=amd64&distro=debian-13.7' },
    ]);
    assert.equal(statement.justification, 'vulnerable_code_not_present');
  }
  const scanner = readFileSync(path.join(ROOT, 'scripts/ci/image-security.mjs'), 'utf8');
  assert.doesNotMatch(scanner, /readFileSync|openvex|assertLegacyConverterEvidence/);
});
