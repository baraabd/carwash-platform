import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ARGON2_COMPATIBILITY,
  assertNativeSbom,
  assertServiceNativeRuntimeProof,
  NATIVE_RUNTIME_PROBE,
} from '../../scripts/ci/native-runtime.mjs';
import { inventory } from '../../scripts/ci/policy.mjs';
import { renderServiceFiles } from '../../scripts/dev/service-template.mjs';
import { imageId, nativeLock, nativeProof, nativeSbom } from './f009-native-fixtures.mjs';

const load = (file) => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const lock = JSON.parse(load('scripts/ci/tools.lock.json'));
const identityProof = () => {
  const proof = nativeProof();
  proof.argon2 = {
    version: ARGON2_COMPATIBILITY.version,
    path: '/app/node_modules/.pnpm/argon2@0.45.2/node_modules/argon2/prebuilds/linux-x64/argon2.musl.node',
    sha256: ARGON2_COMPATIBILITY.addonSha256,
    existingHashVerified: true,
    existingWrongPasswordRejected: true,
    newHashVerified: true,
    newWrongPasswordRejected: true,
  };
  proof.loadedClosure.push({ path: proof.argon2.path, sha256: proof.argon2.sha256 });
  proof.loadedClosure.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return proof;
};

test('complete APK inventory is required even when vulnerability findings are empty', () => {
  assert.equal(assertNativeSbom(nativeSbom()).length, 7);
  for (const missing of [{}, { bomFormat: 'CycloneDX', components: [] }])
    assert.throws(() => assertNativeSbom(missing));
  for (const name of nativeLock.lock.profiles.runtime.packages) {
    const value = nativeSbom();
    value.components = value.components.filter((component) => component.name !== name);
    assert.throws(() => assertNativeSbom(value));
  }
});

test('native APK identity includes exact package revision, architecture and distribution', () => {
  for (const change of [
    (value) => {
      value.components.push(value.components[0]);
    },
    (value) => {
      value.components[0].version = 'unreviewed';
    },
    (value) => {
      value.components[0].purl = value.components[0].purl.replace('x86_64', 'aarch64');
    },
    (value) => {
      value.components[0].purl = value.components[0].purl.replace('3.25.0', '3.24.0');
    },
    (value) => {
      delete value.components[0].purl;
    },
  ]) {
    const value = nativeSbom();
    change(value);
    assert.throws(() => assertNativeSbom(value));
  }
});

test('runtime inventory cannot accidentally add system OpenSSL or a compatibility libc', () => {
  for (const name of ['libssl3', 'libcrypto3', 'glibc', 'gcompat']) {
    const value = nativeSbom();
    value.components.push({
      name,
      version: '1-r0',
      purl: `pkg:apk/alpine/${name}@1-r0?arch=x86_64&distro=3.25.0`,
    });
    assert.throws(() => assertNativeSbom(value));
  }
});

test('every Dockerfile preserves exact offline package and Node provenance in the final rootfs', () => {
  assert.equal(
    lock.nativeLibraries.image,
    `docker.io/library/node@${nativeLock.lock.source.indexDigest}`,
  );
  const files = [
    load('Dockerfile'),
    ...inventory().targets.map((target) => load(target.path + '/Dockerfile')),
    renderServiceFiles('identity').get('Dockerfile'),
  ];
  assert.equal(files.length, 25);
  for (const source of files) {
    assert.ok(source.includes('ARG NATIVE_RUNTIME_IMAGE=' + lock.nativeLibraries.image));
    assert.ok(source.includes('FROM ${NATIVE_RUNTIME_IMAGE} AS native_rootfs'));
    assert.ok(source.includes('COPY --from=runtime_node /usr/local/bin/node /usr/local/bin/node'));
    assert.ok(
      source.includes(
        'COPY scripts/ci/native-rootfs.mjs scripts/ci/native-runtime.lock.json /assembly/',
      ),
    );
    assert.ok(
      source.includes(
        '"--source-root", "/", "--output-root", "/runtime-rootfs", "--profile", "runtime"',
      ),
    );
    assert.ok(source.includes('COPY --from=native_rootfs /runtime-rootfs /'));
    assert.doesNotMatch(source, /COPY --from=builder \/usr\/(?:local\/bin\/node|lib)/);
  }
});

test('identity proof must verify old glibc hashes, fresh musl hashes and both wrong passwords', () => {
  assert.doesNotThrow(() => assertServiceNativeRuntimeProof(identityProof(), imageId, 'identity'));
  for (const field of [
    'existingHashVerified',
    'existingWrongPasswordRejected',
    'newHashVerified',
    'newWrongPasswordRejected',
  ]) {
    const proof = identityProof();
    proof.argon2[field] = false;
    assert.throws(() => assertServiceNativeRuntimeProof(proof, imageId, 'identity'));
  }
  assert.throws(() => assertServiceNativeRuntimeProof(nativeProof(), imageId, 'identity'));
  assert.throws(() => assertServiceNativeRuntimeProof(identityProof(), imageId, 'booking'));
  assert.doesNotThrow(() => assertServiceNativeRuntimeProof(nativeProof(), imageId, 'booking'));
});

test('identity proof rejects glibc, changed, copied or unloaded password addons', () => {
  for (const mutate of [
    (proof) => {
      proof.argon2.version = '0.44.0';
    },
    (proof) => {
      proof.argon2.sha256 = '0'.repeat(64);
    },
    (proof) => {
      proof.argon2.path = proof.argon2.path.replace('argon2.musl.node', 'argon2.glibc.node');
    },
    (proof) => {
      proof.argon2.path = '/tmp/argon2.musl.node';
    },
    (proof) => {
      proof.loadedClosure = proof.nativeClosure;
    },
    (proof) => {
      proof.loadedClosure.push(proof.loadedClosure[0]);
    },
    (proof) => {
      proof.loadedClosure[0].sha256 = '0'.repeat(64);
    },
  ]) {
    const proof = identityProof();
    mutate(proof);
    assert.throws(() => assertServiceNativeRuntimeProof(proof, imageId, 'identity'));
  }
});

test('final image acceptance executes isolated crypto, TLS and actual identity addon checks', () => {
  const source = load('scripts/ci/image.mjs');
  assert.ok(source.includes("step('native-crypto-tls-and-package-inventory'"));
  assert.ok(source.includes('assertServiceNativeRuntimeProof(proof, info.imageId, id)'));
  assert.ok(source.includes('info.nativePackages = assertNativeSbom(sbom)'));
  for (const flag of ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges'])
    assert.ok(source.includes(flag));
  assert.ok(NATIVE_RUNTIME_PROBE.includes('createSecureContext'));
  assert.ok(NATIVE_RUNTIME_PROBE.includes("own('argon2')"));
  assert.ok(NATIVE_RUNTIME_PROBE.includes(ARGON2_COMPATIBILITY.existingHash));
  assert.ok(NATIVE_RUNTIME_PROBE.includes('process.report.getReport()'));
  assert.ok(NATIVE_RUNTIME_PROBE.includes('process.exitCode = 1'));
});
