import assert from 'node:assert/strict';
import {
  assertHardenedRuntimeSbom,
  assertNativeClosure,
  assertNativeRuntimeProof,
  nativeClosureProbeSource,
  nativeRuntimeProbeSource,
} from './runtime-hardening.mjs';

// This package is fixed by pnpm-lock.yaml. The existing PHC fixture was produced
// and verified with the previous glibc addon, before moving the runtime to musl.
// It is public test data, never a user credential or production password hash.
export const ARGON2_COMPATIBILITY = Object.freeze({
  version: '0.45.2',
  addonSha256: '143e145f409c78f211f5694af72610f96c0adb067ca38b7737ac342d02e23623',
  plaintext: 'native-runtime-compatibility-fixture',
  existingHash:
    '$argon2id$v=19$m=8192,t=2,p=1$Y2Fyd2FzaC1tdXNsLXYxISE$Lu4pmNEBbuI9+hV4ltNJxrpFoMR3tFRvH8pA9NnnQHs',
});

/** Missing or foreign native package inventory is a failure, not a clean scan. */
export function assertNativeSbom(sbom) {
  return assertHardenedRuntimeSbom(sbom, 'runtime');
}

export function assertServiceNativeRuntimeProof(proof, imageId, serviceId) {
  assertNativeRuntimeProof(proof, imageId);
  if (serviceId !== 'identity') {
    assert.equal(proof.argon2, null);
    assertNativeClosure(proof.loadedClosure, proof.receipt);
    return proof;
  }
  const addon = proof.argon2;
  assert.equal(addon?.version, ARGON2_COMPATIBILITY.version);
  assert.match(
    addon?.path ?? '',
    /^\/app\/node_modules\/.+\/argon2\/prebuilds\/linux-x64\/argon2\.musl\.node$/,
  );
  assert.equal(addon?.sha256, ARGON2_COMPATIBILITY.addonSha256);
  for (const field of [
    'existingHashVerified',
    'existingWrongPasswordRejected',
    'newHashVerified',
    'newWrongPasswordRejected',
  ])
    assert.equal(addon?.[field], true, `Missing Argon2 compatibility proof: ${field}`);
  assertNativeClosure(proof.loadedClosure, proof.receipt, [addon]);
  return proof;
}

// Executed inside the final immutable image without a network or writable rootfs.
// Requiring the actual service's security-kit ensures the deployed dependency,
// its selected musl addon and the previously persisted hash format are exercised.
export const NATIVE_RUNTIME_PROBE = String.raw`
(async () => {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const nativeRuntime = ${nativeRuntimeProbeSource()};
  let argon2Proof = null;
  if (process.argv[1] === 'identity') {
    const own = require('node:module').createRequire(require.resolve('@carwash/security-kit'));
    const argon2 = own('argon2');
    const packagePath = own.resolve('argon2/package.json');
    const version = JSON.parse(fs.readFileSync(packagePath, 'utf8')).version;
    assert.equal(version, ${JSON.stringify(ARGON2_COMPATIBILITY.version)});
    const addonPath = fs.realpathSync(path.join(path.dirname(packagePath), 'prebuilds/linux-x64/argon2.musl.node'));
    assert.match(addonPath, /^\/app\/node_modules\/.+\/argon2\/prebuilds\/linux-x64\/argon2\.musl\.node$/);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(addonPath)).digest('hex');
    assert.equal(sha256, ${JSON.stringify(ARGON2_COMPATIBILITY.addonSha256)});
    assert.equal(await argon2.verify(${JSON.stringify(ARGON2_COMPATIBILITY.existingHash)}, ${JSON.stringify(ARGON2_COMPATIBILITY.plaintext)}), true);
    assert.equal(await argon2.verify(${JSON.stringify(ARGON2_COMPATIBILITY.existingHash)}, 'different-fixture'), false);
    const hash = await argon2.hash('native-runtime-check', { type: argon2.argon2id, memoryCost: 8192, timeCost: 2, parallelism: 1 });
    assert.equal(await argon2.verify(hash, 'native-runtime-check'), true);
    assert.equal(await argon2.verify(hash, 'different-fixture'), false);
    argon2Proof = { version, path: addonPath, sha256, existingHashVerified: true,
      existingWrongPasswordRejected: true, newHashVerified: true, newWrongPasswordRejected: true };
  }
  const loadedClosure = ${nativeClosureProbeSource('argon2Proof ? [argon2Proof] : []')};
  console.log(JSON.stringify({ ...nativeRuntime, argon2: argon2Proof, loadedClosure }));
})().catch((error) => {
  console.error('NATIVE_RUNTIME_PROBE_FAILED: ' + String(error?.message ?? 'unknown failure').slice(0, 1000));
  process.exitCode = 1;
});
`;
