import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import path from 'node:path';

export const MIGRATION_RECEIPT_PATH = '/usr/share/carwash/migration-runtime.json';
export const MIGRATION_NATIVE_DEPENDENCIES = Object.freeze({
  'ld-musl-x86_64.so.1': '/lib/ld-musl-x86_64.so.1',
  'libc.musl-x86_64.so.1': '/lib/ld-musl-x86_64.so.1',
  'libcrypto.so.3': '/usr/lib/libcrypto.so.3',
  'libgcc_s.so.1': '/usr/lib/libgcc_s.so.1',
  'libssl.so.3': '/usr/lib/libssl.so.3',
  'libstdc++.so.6': '/usr/lib/libstdc++.so.6.0.34',
  'libz.so.1': '/usr/lib/libz.so.1.4',
});

export function assertMigrationRuntimeLock(lock, nativeLock) {
  assert.equal(lock?.schemaVersion, 2);
  assert.equal(lock.architecture, 'amd64');
  assert.deepEqual(lock.distribution, { id: 'alpine', version: '3.25.0' });
  assert.equal(lock.nodeVersion, '24.24.0');
  assert.equal(lock.nativeRuntimeLock, 'scripts/ci/native-runtime.lock.json');
  assert.equal(lock.nodeImage, 'docker.io/library/node@' + nativeLock.source.indexDigest);
  assert.deepEqual(lock.prisma, {
    version: '7.10.0',
    engineTarget: 'linux-musl-openssl-3.0.x',
    engineRevision: '0edf323efd1d98336f3f0a68684b56f689b900d3',
    engineSha256: lock.prisma.engineSha256,
  });
  assert.match(lock.prisma.engineSha256, /^[a-f0-9]{64}$/, 'Missing pinned schema engine checksum');
  assert.deepEqual(lock.distribution, nativeLock.distribution);
  assert.equal(lock.nodeVersion, nativeLock.node.version);
  return lock;
}

/** Refuse a glibc engine, wrong architecture, or a disguised interpreter. */
export function assertSchemaEngineElf(bytes, nativeLoader) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length >= 64, 'Missing schema engine ELF');
  assert.equal(bytes.subarray(0, 4).toString('hex'), '7f454c46');
  assert.equal(bytes[4], 2, 'Schema engine must be ELF64');
  assert.equal(bytes[5], 1, 'Schema engine must be little endian');
  assert.equal(bytes.readUInt16LE(18), 62, 'Schema engine must be x86-64');
  const offset = Number(bytes.readBigUInt64LE(32));
  const size = bytes.readUInt16LE(54);
  const count = bytes.readUInt16LE(56);
  assert.ok(Number.isSafeInteger(offset) && size >= 56 && count > 0);
  assert.ok(offset >= 64 && offset + size * count <= bytes.length, 'Invalid ELF program table');
  const interpreters = [];
  for (let index = 0; index < count; index += 1) {
    const header = offset + size * index;
    if (bytes.readUInt32LE(header) !== 3) continue;
    const start = Number(bytes.readBigUInt64LE(header + 8));
    const length = Number(bytes.readBigUInt64LE(header + 32));
    assert.ok(Number.isSafeInteger(start) && Number.isSafeInteger(length) && length > 1);
    assert.ok(start >= 0 && start + length <= bytes.length, 'Invalid ELF interpreter range');
    const interpreter = bytes.subarray(start, start + length);
    assert.equal(interpreter[interpreter.length - 1], 0);
    assert.ok(!interpreter.subarray(0, -1).includes(0));
    interpreters.push(interpreter.subarray(0, -1).toString('utf8'));
  }
  assert.deepEqual(interpreters, [nativeLoader], 'Schema engine must use the pinned musl loader');
}

/** Parse musl's real dependency list, rejecting unresolved or ambiguous entries. */
export function parseNativeDependencyListing(output) {
  assert.ok(typeof output === 'string' && output.trim(), 'Missing native loader output');
  const dependencies = [];
  const names = new Set();
  for (const line of output.trim().split('\n')) {
    const mapped = /^\s*([A-Za-z0-9_.+-]+)\s+=>\s+(\/\S+)\s+\(0x[0-9a-f]+\)\s*$/i.exec(line);
    const direct = /^\s*(\/lib\/ld-musl-x86_64\.so\.1)\s+\(0x[0-9a-f]+\)\s*$/i.exec(line);
    assert.ok(mapped || direct, 'Unresolved or unexpected native dependency: ' + line);
    const file = mapped ? mapped[2] : direct[1];
    assert.equal(path.posix.normalize(file), file, 'Noncanonical native library path');
    const name = mapped ? mapped[1] : path.posix.basename(file);
    assert.ok(
      Object.hasOwn(MIGRATION_NATIVE_DEPENDENCIES, name),
      'Foreign native dependency: ' + name,
    );
    assert.ok(!names.has(name), 'Duplicate native loader dependency');
    names.add(name);
    dependencies.push({ name, path: file });
  }
  assert.ok(names.has('ld-musl-x86_64.so.1'), 'Missing musl interpreter');
  assert.ok(names.has('libc.musl-x86_64.so.1'), 'Missing musl libc mapping');
  return dependencies.sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

/** Only the known interpreter alias is rebased; other host fallbacks are fatal. */
export function parseNativeDependencies(output, root, nativeReceipt, resolveFile = realpathSync) {
  root = path.resolve(root);
  const files = new Map(nativeReceipt.files.map((file) => [file.path, file.sha256]));
  const loader = '/lib/ld-musl-x86_64.so.1';
  return parseNativeDependencyListing(output).map((entry) => {
    const source = entry.path === loader ? path.join(root, loader) : entry.path;
    const actual = resolveFile(source);
    assert.ok(
      root === '/' || actual.startsWith(root + '/'),
      'Native library escaped the assembled rootfs',
    );
    const canonical = root === '/' ? actual : actual.slice(root.length);
    assert.equal(
      canonical,
      MIGRATION_NATIVE_DEPENDENCIES[entry.name],
      'Native library name/path mismatch',
    );
    assert.ok(files.has(canonical), 'Native dependency is outside the pinned package inventory');
    return { name: entry.name, path: canonical, sha256: files.get(canonical) };
  });
}

/** Inventory and engine identity are checked again against the executed image. */
export function assertMigrationRuntimeReceipt(receipt, lock, lockSha256, nativeReceipt) {
  assert.equal(receipt?.schemaVersion, 3);
  assert.equal(receipt.kind, 'carwash-migration-runtime');
  assert.match(lockSha256, /^[a-f0-9]{64}$/);
  assert.equal(receipt.lockSha256, lockSha256);
  assert.equal(receipt.nodeImage, lock.nodeImage);
  assert.deepEqual(receipt.nativeRootfs, nativeReceipt);
  assert.equal(nativeReceipt.profile, 'migration');
  const engine = receipt.schemaEngine;
  assert.equal(engine?.version, lock.prisma.version);
  assert.equal(engine.target, lock.prisma.engineTarget);
  assert.equal(engine.revision, lock.prisma.engineRevision);
  assert.equal(engine.versionOutput, 'schema-engine-cli ' + lock.prisma.engineRevision);
  assert.match(
    engine.binary,
    /^\/migrate\/node_modules\/.+\/schema-engine-linux-musl-openssl-3\.0\.x$/,
  );
  assert.equal(path.posix.normalize(engine.binary), engine.binary);
  assert.equal(
    engine.sha256,
    lock.prisma.engineSha256,
    'Schema engine differs from committed checksum',
  );
  const files = new Map(nativeReceipt.files.map((file) => [file.path, file.sha256]));
  assert.ok(Array.isArray(engine.libraries) && engine.libraries.length > 0);
  const names = new Set();
  for (const library of engine.libraries) {
    assert.match(library.name, /^[A-Za-z0-9_.+-]+$/);
    assert.ok(!names.has(library.name), 'Duplicate engine dependency');
    assert.ok(
      Object.hasOwn(MIGRATION_NATIVE_DEPENDENCIES, library.name),
      'Foreign engine dependency',
    );
    assert.equal(
      library.path,
      MIGRATION_NATIVE_DEPENDENCIES[library.name],
      'Engine library name/path mismatch',
    );
    names.add(library.name);
    assert.ok(files.has(library.path), 'Engine dependency escaped native inventory');
    assert.equal(library.sha256, files.get(library.path), 'Engine dependency hash drift');
  }
  for (const name of [
    'ld-musl-x86_64.so.1',
    'libc.musl-x86_64.so.1',
    'libssl.so.3',
    'libcrypto.so.3',
  ])
    assert.ok(names.has(name), 'Missing engine dependency: ' + name);
  assert.deepEqual(
    engine.libraries.map((entry) => entry.name),
    [...names].sort((a, b) => a.localeCompare(b, 'en')),
  );
  return receipt;
}
