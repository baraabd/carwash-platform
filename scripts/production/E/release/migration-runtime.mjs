import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expectedNativeReceipt, readNativeLock } from '../../../ci/native-rootfs.mjs';
import {
  nativeRuntimeProbeSource,
  nativeClosureProbeSource,
  assertNativeRuntimeProof,
} from '../../../ci/runtime-hardening.mjs';
import {
  MIGRATION_RECEIPT_PATH,
  MIGRATION_NATIVE_DEPENDENCIES,
  assertMigrationRuntimeLock as assertLock,
  assertMigrationRuntimeReceipt as assertReceipt,
  assertSchemaEngineElf,
  parseNativeDependencyListing,
  parseNativeDependencies,
} from './migration-native-policy.mjs';

export { MIGRATION_RECEIPT_PATH, parseNativeDependencyListing };
export const MIGRATION_RUNTIME_LOCK_PATH =
  'scripts/production/E/release/migration-runtime.lock.json';
const { lock: nativeLock, sha256: nativeLockSha256 } = readNativeLock();
const nativeReceipt = expectedNativeReceipt(nativeLock, nativeLockSha256, 'migration');
export const assertMigrationRuntimeLock = (lock) => assertLock(lock, nativeLock);
const bytes = readFileSync(new URL('./migration-runtime.lock.json', import.meta.url));
export const MIGRATION_RUNTIME_LOCK = assertMigrationRuntimeLock(JSON.parse(bytes));
export const MIGRATION_RUNTIME_LOCK_SHA256 = createHash('sha256').update(bytes).digest('hex');
export const assertMigrationRuntimeReceipt = (
  receipt,
  lock = MIGRATION_RUNTIME_LOCK,
  sha = MIGRATION_RUNTIME_LOCK_SHA256,
) => {
  assertMigrationRuntimeLock(lock);
  return assertReceipt(receipt, lock, sha, nativeReceipt);
};

export const MIGRATION_RUNTIME_PROBE = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { realpathSync } = fs;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const native = ${nativeRuntimeProbeSource('migration')};
const MIGRATION_NATIVE_DEPENDENCIES = ${JSON.stringify(MIGRATION_NATIVE_DEPENDENCIES)};
${assertReceipt.toString()}
${assertSchemaEngineElf.toString()}
${parseNativeDependencyListing.toString()}
${parseNativeDependencies.toString()}
const lock = ${JSON.stringify(MIGRATION_RUNTIME_LOCK)};
const lockSha256 = ${JSON.stringify(MIGRATION_RUNTIME_LOCK_SHA256)};
const receipt = JSON.parse(fs.readFileSync(${JSON.stringify(MIGRATION_RECEIPT_PATH)}, 'utf8'));
assertMigrationRuntimeReceipt(receipt, lock, lockSha256, native.receipt);
const owner = require('node:module').createRequire('/migrate/package.json');
assert.equal(owner('prisma/package.json').version, lock.prisma.version);
assert.equal(typeof owner('pg').Client, 'function');
const prisma = require('node:module').createRequire(owner.resolve('prisma/package.json'));
const engines = prisma('@prisma/engines');
assert.equal(engines.enginesVersion, lock.prisma.engineRevision);
const engine = fs.realpathSync(path.join(engines.getEnginesPath(), 'schema-engine-' + lock.prisma.engineTarget));
assert.equal(engine, receipt.schemaEngine.binary);
const engineBytes = fs.readFileSync(engine);
assertSchemaEngineElf(engineBytes, '/lib/ld-musl-x86_64.so.1');
assert.equal(crypto.createHash('sha256').update(engineBytes).digest('hex'), receipt.schemaEngine.sha256);
const environment = { PATH: '/usr/local/bin', HOME: '/tmp' };
const listing = spawnSync('/lib/ld-musl-x86_64.so.1', ['--library-path', '/lib:/usr/lib', '--list', engine], { encoding: 'utf8', timeout: 10000, env: environment });
assert.equal(listing.status, 0, 'Final schema engine native listing failed: ' + listing.stderr);
assert.equal(listing.stderr.trim(), '');
assert.deepEqual(parseNativeDependencies(listing.stdout, '/', native.receipt), receipt.schemaEngine.libraries);
const run = spawnSync(engine, ['--version'], { encoding: 'utf8', timeout: 10000, env: environment });
assert.equal(run.status, 0, 'Final schema engine failed: ' + run.stderr);
assert.equal(run.stderr.trim(), '');
assert.equal(run.stdout.trim(), receipt.schemaEngine.versionOutput);
native.nativeClosure = ${nativeClosureProbeSource()};
console.log(JSON.stringify({ schemaVersion: 3, role: 'migration', architecture: 'amd64',
  node: process.version, prisma: lock.prisma.version, uid: process.getuid(), lockSha256,
  receipt, native, schemaEngine: true, nativeClosure: true, fileIntegrity: true }));
`;

/** The exact pulled image must execute both its Node ABI and its Prisma engine. */
export function assertMigrationRuntimeProof(proof, imageId) {
  assert.match(imageId ?? '', /^sha256:[a-f0-9]{64}$/);
  assert.equal(proof?.imageId, imageId, 'Migration proof must name the scanned image');
  assert.equal(proof.role, 'migration');
  assert.equal(proof.schemaVersion, 3);
  assert.equal(proof.architecture, 'amd64');
  assert.equal(proof.node, 'v24.24.0');
  assert.equal(proof.prisma, '7.10.0');
  assert.equal(proof.uid, 1000);
  assert.equal(proof.lockSha256, MIGRATION_RUNTIME_LOCK_SHA256);
  assert.equal(
    proof.native?.imageId,
    undefined,
    'Nested proof must use the scanned outer image identity',
  );
  assertNativeRuntimeProof({ ...proof.native, imageId }, imageId, 'migration');
  assertMigrationRuntimeReceipt(proof.receipt);
  assert.deepEqual(proof.receipt.nativeRootfs, proof.native.receipt);
  for (const field of ['schemaEngine', 'nativeClosure', 'fileIntegrity'])
    assert.equal(proof[field], true, 'Missing migration proof: ' + field);
  return proof;
}
