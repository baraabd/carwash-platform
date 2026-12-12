#!/usr/bin/env node
/** Add a verified Prisma musl engine closure to the pristine native donor rootfs. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NATIVE_RECEIPT_PATH,
  readNativeLock,
  verifyNativeRootfs,
} from '../../../ci/native-rootfs.mjs';
import {
  MIGRATION_RECEIPT_PATH,
  assertMigrationRuntimeLock,
  assertMigrationRuntimeReceipt,
  assertSchemaEngineElf,
  parseNativeDependencies,
} from './migration-native-policy.mjs';

export { parseNativeDependencies } from './migration-native-policy.mjs';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function assembleMigrationRuntime({ root, deploy, lockPath, nodeImage }) {
  root = realpathSync(root);
  deploy = realpathSync(deploy);
  assert.notEqual(root, '/');
  const { lock: nativeLock, sha256: nativeLockSha256 } = readNativeLock();
  const bytes = readFileSync(lockPath);
  const lock = assertMigrationRuntimeLock(JSON.parse(bytes), nativeLock);
  assert.ok(
    ['docker.io/library/node', 'node', 'public.ecr.aws/docker/library/node'].includes(
      nodeImage?.split('@')[0],
    ),
  );
  assert.equal(
    nodeImage?.split('@')[1],
    lock.nodeImage.split('@')[1],
    'Migration donor digest differs from lock',
  );
  const nativeReceipt = JSON.parse(readFileSync(path.join(root, NATIVE_RECEIPT_PATH), 'utf8'));
  verifyNativeRootfs({
    root,
    lock: nativeLock,
    lockSha256: nativeLockSha256,
    receipt: nativeReceipt,
  });
  assert.equal(nativeReceipt.profile, 'migration');
  const owner = createRequire(path.join(deploy, 'package.json'));
  assert.equal(owner('prisma/package.json').version, lock.prisma.version);
  const prisma = createRequire(owner.resolve('prisma/package.json'));
  const engines = prisma('@prisma/engines');
  assert.equal(engines.enginesVersion, lock.prisma.engineRevision);
  const engine = realpathSync(
    path.join(engines.getEnginesPath(), 'schema-engine-' + lock.prisma.engineTarget),
  );
  assert.ok(engine.startsWith(deploy + '/node_modules/'), 'Engine escaped owner dependency tree');
  const engineBytes = readFileSync(engine);
  assert.equal(
    hash(engineBytes),
    lock.prisma.engineSha256,
    'Installed schema engine differs from committed checksum',
  );
  assertSchemaEngineElf(engineBytes, nativeLock.nativeLoader);
  const loader = path.join(root, nativeLock.nativeLoader);
  const libraryPath = path.join(root, 'lib') + ':' + path.join(root, 'usr/lib');
  const run = (args) => {
    const result = spawnSync(loader, ['--library-path', libraryPath, ...args], {
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 1024 * 1024,
      env: { PATH: '/usr/local/bin', HOME: '/tmp' },
    });
    assert.equal(result.status, 0, 'Pinned schema engine failed: ' + result.stderr);
    assert.equal(result.stderr.trim(), '', 'Unexpected native loader diagnostic');
    return result.stdout.trim();
  };
  const libraries = parseNativeDependencies(run(['--list', engine]), root, nativeReceipt);
  const receipt = {
    schemaVersion: 3,
    kind: 'carwash-migration-runtime',
    lockSha256: hash(bytes),
    nodeImage: lock.nodeImage,
    nativeRootfs: nativeReceipt,
    schemaEngine: {
      version: lock.prisma.version,
      target: lock.prisma.engineTarget,
      revision: lock.prisma.engineRevision,
      versionOutput: run([engine, '--version']),
      binary: '/migrate/' + path.relative(deploy, engine),
      sha256: hash(engineBytes),
      libraries,
    },
  };
  assertMigrationRuntimeReceipt(receipt, lock, hash(bytes), nativeReceipt);
  writeFileSync(path.join(root, MIGRATION_RECEIPT_PATH), JSON.stringify(receipt, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o644,
  });
  return receipt;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const names = {
    '--root': 'root',
    '--deploy': 'deploy',
    '--lock': 'lockPath',
    '--node-image': 'nodeImage',
  };
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    assert.ok(
      Object.hasOwn(names, argv[index]) && argv[index + 1],
      'Invalid migration assembler argument',
    );
    assert.equal(args[names[argv[index]]], undefined, 'Repeated migration assembler argument');
    args[names[argv[index]]] = argv[index + 1];
  }
  const receipt = assembleMigrationRuntime(args);
  console.log(
    JSON.stringify({
      ok: true,
      lockSha256: receipt.lockSha256,
      engineSha256: receipt.schemaEngine.sha256,
    }),
  );
}
