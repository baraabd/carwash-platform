#!/usr/bin/env node
/**
 * Assemble a minimal musl filesystem without fetching or executing packages.
 * The donor must match the pinned official image's APK database, every retained
 * package file, symlink, and Node binary. Original APK records retain licensing,
 * source-package identities, and file inventories. Only fixed container-managed
 * network files and the unused OS-login shadow file are omitted explicitly.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NATIVE_RECEIPT_PATH = '/usr/share/carwash/native-rootfs.json';
export const NATIVE_LOADER_PATH = '/lib/ld-musl-x86_64.so.1';

const RUNTIME_MOUNT_PATHS = ['/etc/hostname', '/etc/hosts', '/etc/resolv.conf'];
const OMITTED_PATHS = [...RUNTIME_MOUNT_PATHS, '/etc/shadow'];
const RUNTIME_PACKAGES = [
  'alpine-baselayout-data',
  'alpine-keys',
  'alpine-release',
  'ca-certificates-bundle',
  'libgcc',
  'libstdc++',
  'musl',
];
const MIGRATION_PACKAGES = [...RUNTIME_PACKAGES, 'libcrypto3', 'libssl3', 'zlib'].sort();
const SEALED_DIRECTORIES = [
  '/bin',
  '/sbin',
  '/lib',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/usr/local',
  '/opt',
];
const FORBIDDEN_PATHS = [
  '/bin/sh',
  '/bin/ash',
  '/bin/bash',
  '/bin/busybox',
  '/usr/bin/busybox',
  '/sbin/apk',
  '/usr/bin/apk',
  '/usr/bin/apt',
  '/usr/bin/dpkg',
  '/usr/bin/env',
  '/usr/local/bin/npm',
  '/usr/local/bin/npx',
  '/usr/local/bin/yarn',
  '/usr/local/bin/yarnpkg',
  '/usr/local/bin/corepack',
  '/usr/glibc-compat',
  '/lib/ld-linux-x86-64.so.2',
  '/lib64/ld-linux-x86-64.so.2',
  '/lib/libc.so.6',
  '/usr/lib/libc.so.6',
  '/lib/libgcompat.so.0',
  '/usr/lib/libgcompat.so.0',
  '/etc/shadow',
];

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function absoluteFile(value) {
  assert.equal(typeof value, 'string');
  assert.ok(value.startsWith('/') && value !== '/' && !value.includes('\0'));
  assert.equal(path.posix.normalize(value), value, `Noncanonical native path: ${value}`);
  return value;
}

function apkMetadata(record) {
  assert.equal(typeof record, 'string');
  assert.ok(record.endsWith('\n\n') && !record.slice(0, -2).includes('\n\n'));
  const fields = {};
  const payload = [];
  let directory = '';
  for (const line of record.trimEnd().split('\n')) {
    assert.match(line, /^[A-Za-z]:/);
    const key = line[0];
    const value = line.slice(2);
    if ('PVALUo'.includes(key)) {
      assert.equal(fields[key], undefined, `Duplicate APK field ${key}`);
      fields[key] = value;
    }
    if (key === 'F') directory = value;
    if (key === 'R') payload.push(absoluteFile('/' + directory + '/' + value));
  }
  return { fields, payload: payload.sort() };
}

export function nativePackagePurl(pkg, lock) {
  return `pkg:apk/alpine/${encodeURIComponent(pkg.name)}@${pkg.version}?arch=${pkg.architecture}&distro=${lock.distribution.version}`;
}

export function assertNativeLock(lock) {
  assert.equal(lock?.schemaVersion, 1);
  assert.equal(lock.architecture, 'amd64');
  assert.deepEqual(lock.distribution, { id: 'alpine', version: '3.25.0' });
  assert.equal(lock.node?.version, '24.24.0');
  assert.equal(lock.node.path, '/usr/local/bin/node');
  assert.equal(lock.node.licensePath, '/usr/local/LICENSE');
  assert.equal(lock.nativeLoader, NATIVE_LOADER_PATH);
  assert.equal(lock.caBundlePath, '/etc/ssl/certs/ca-certificates.crt');
  assert.deepEqual(lock.runtimeMountPaths, RUNTIME_MOUNT_PATHS);
  assert.deepEqual(lock.omittedPaths, OMITTED_PATHS);
  assert.equal(lock.source?.image, `node:24.24.0-alpine3.25@${lock.source.indexDigest}`);
  for (const key of ['indexDigest', 'manifestDigest'])
    assert.match(lock.source[key], /^sha256:[a-f0-9]{64}$/);
  assert.match(lock.source.revision, /^[a-f0-9]{40}$/);
  assert.equal(lock.source.apkDatabasePath, '/lib/apk/db/installed');
  assert.match(lock.source.apkDatabaseSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(lock.profiles).sort(), ['migration', 'runtime']);
  assert.deepEqual(lock.profiles.runtime, { packages: RUNTIME_PACKAGES });
  assert.deepEqual(lock.profiles.migration, { packages: MIGRATION_PACKAGES });
  assert.deepEqual(
    lock.packages.map((pkg) => pkg.name),
    MIGRATION_PACKAGES,
  );
  const names = new Set(MIGRATION_PACKAGES);
  const paths = new Set();
  for (const file of lock.files) {
    absoluteFile(file.path);
    assert.ok(!paths.has(file.path), `Duplicate native path: ${file.path}`);
    paths.add(file.path);
    assert.match(file.sha256, /^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(file.size) && file.size >= 0);
    assert.ok(Number.isSafeInteger(file.mode) && file.mode >= 0 && file.mode <= 0o777);
    assert.equal(file.mode & 0o022, 0, `Writable native file: ${file.path}`);
    assert.ok(
      file.origin === 'node' ||
        (names.has(file.origin?.slice(4)) && file.origin.startsWith('apk:')),
    );
  }
  for (const link of lock.symlinks) {
    absoluteFile(link.path);
    assert.ok(!paths.has(link.path), `Duplicate native path: ${link.path}`);
    paths.add(link.path);
    assert.equal(typeof link.target, 'string');
    assert.ok(link.target.length > 0 && !link.target.includes('\0'));
    assert.ok(names.has(link.origin?.slice(4)) && link.origin.startsWith('apk:'));
  }
  for (const link of lock.symlinks) {
    const target = path.posix.resolve(path.posix.dirname(link.path), link.target);
    assert.ok(
      target === '/proc/mounts' ||
        paths.has(target) ||
        [...paths].some((file) => file.startsWith(target + '/')),
      `Native symlink has no inventoried target: ${link.path}`,
    );
  }
  assert.equal(
    lock.symlinks.find((link) => link.path === '/etc/mtab')?.target,
    '../proc/mounts',
    'Mount-table source link differs from the original donor',
  );
  for (const pkg of lock.packages) {
    assert.equal(pkg.architecture, 'x86_64');
    assert.match(pkg.version, /^[0-9][A-Za-z0-9_.+~-]*-r[0-9]+$/);
    assert.equal(sha256(pkg.record), pkg.recordSha256, `APK record hash: ${pkg.name}`);
    const { fields, payload } = apkMetadata(pkg.record);
    assert.equal(fields.P, pkg.name);
    assert.equal(fields.V, pkg.version);
    assert.equal(fields.A, pkg.architecture);
    assert.equal(fields.L, pkg.license);
    assert.equal(fields.U, pkg.url);
    assert.equal(fields.o, pkg.origin);
    assert.deepEqual(
      [...lock.files, ...lock.symlinks]
        .filter((file) => file.origin === `apk:${pkg.name}`)
        .map((file) => file.path)
        .sort(),
      payload,
      `Incomplete package payload lock: ${pkg.name}`,
    );
  }
  for (const [location, digest] of [
    [lock.node.path, lock.node.sha256],
    [lock.node.licensePath, lock.node.licenseSha256],
  ]) {
    const file = lock.files.find((entry) => entry.path === location);
    assert.equal(file?.origin, 'node');
    assert.equal(file.sha256, digest);
  }
  assert.ok(
    lock.files.some((file) => file.path === lock.nativeLoader && file.origin === 'apk:musl'),
  );
  assert.ok(
    lock.files.some(
      (file) => file.path === lock.caBundlePath && file.origin === 'apk:ca-certificates-bundle',
    ),
  );
  return lock;
}

export function readNativeLock({
  lockPath = new URL('./native-runtime.lock.json', import.meta.url),
} = {}) {
  const bytes = fs.readFileSync(lockPath);
  const lock = JSON.parse(bytes);
  assertNativeLock(lock);
  return { lock, sha256: sha256(bytes) };
}

function nativeSelection(lock, profile) {
  assert.ok(profile === 'runtime' || profile === 'migration', 'Unknown native rootfs profile');
  const names = new Set(lock.profiles[profile].packages);
  const selected = (file) => file.origin === 'node' || names.has(file.origin.slice(4));
  const sourceFiles = lock.files.filter(selected);
  return {
    packages: lock.packages.filter((pkg) => names.has(pkg.name)),
    sourceFiles,
    files: sourceFiles.filter((file) => !OMITTED_PATHS.includes(file.path)),
    symlinks: lock.symlinks.filter(selected).filter((link) => !OMITTED_PATHS.includes(link.path)),
    omittedPackageFiles: sourceFiles
      .filter((file) => OMITTED_PATHS.includes(file.path))
      .map((file) => file.path),
  };
}

export function expectedNativeReceipt(lock, lockSha256, profile) {
  assertNativeLock(lock);
  assert.match(lockSha256, /^[a-f0-9]{64}$/);
  const selection = nativeSelection(lock, profile);
  const database = selection.packages.map((pkg) => pkg.record).join('');
  const databaseFile = {
    path: lock.source.apkDatabasePath,
    sha256: sha256(database),
    size: Buffer.byteLength(database),
    mode: 0o644,
    origin: 'generated:apk-database',
  };
  return {
    schemaVersion: 1,
    profile,
    distribution: lock.distribution,
    architecture: lock.architecture,
    source: lock.source,
    node: lock.node,
    lockSha256,
    packages: selection.packages.map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      architecture: pkg.architecture,
      license: pkg.license,
      purl: nativePackagePurl(pkg, lock),
      recordSha256: pkg.recordSha256,
    })),
    apkDatabase: { path: databaseFile.path, sha256: databaseFile.sha256 },
    omittedPackageFiles: selection.omittedPackageFiles,
    files: [...selection.files, databaseFile].sort((a, b) => a.path.localeCompare(b.path, 'en')),
    // Docker's init layer always recreates this one link as /proc/mounts:
    // https://github.com/moby/moby/blob/master/daemon/initlayer/setup_unix.go
    // Keep the verified donor spelling as explicit source provenance. Every
    // final link still has one exact required target; there are no exceptions.
    symlinks: selection.symlinks.map((link) =>
      link.path === '/etc/mtab'
        ? { ...link, sourceTarget: link.target, target: '/proc/mounts' }
        : { ...link },
    ),
  };
}

export function assertNativeReceipt(receipt, lock, lockSha256) {
  assert.deepEqual(
    receipt,
    expectedNativeReceipt(lock, lockSha256, receipt?.profile),
    'Native rootfs receipt differs from committed source lock',
  );
  return receipt;
}

function inside(root, file) {
  absoluteFile(file);
  const result = path.resolve(root, '.' + file);
  assert.ok(result.startsWith(root === '/' ? '/' : root + path.sep));
  return result;
}

function regularNativeFile(root, file) {
  const actual = inside(root, file.path);
  const descriptor = fs.openSync(actual, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(descriptor);
    assert.ok(stat.isFile(), `Native file is not regular: ${file.path}`);
    assert.equal(
      fs.realpathSync(actual),
      actual,
      `Native file escaped through a symlink: ${file.path}`,
    );
    assert.equal(stat.size, file.size, `Native file size: ${file.path}`);
    assert.equal(stat.mode & 0o7777, file.mode, `Native file mode: ${file.path}`);
    assert.equal(
      sha256(fs.readFileSync(descriptor)),
      file.sha256,
      `Native file hash: ${file.path}`,
    );
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Hash every retained file as the final nonroot user; there are no hash exemptions. */
export function verifyNativeRootfs({ root = '/', lock, lockSha256, receipt }) {
  root = fs.realpathSync(root);
  receipt ??= JSON.parse(fs.readFileSync(inside(root, NATIVE_RECEIPT_PATH), 'utf8'));
  assertNativeReceipt(receipt, lock, lockSha256);
  for (const file of receipt.files) regularNativeFile(root, file);
  for (const link of receipt.symlinks) {
    const actual = inside(root, link.path);
    assert.ok(fs.lstatSync(actual).isSymbolicLink(), `Native path is not a symlink: ${link.path}`);
    assert.equal(fs.readlinkSync(actual), link.target, `Native symlink target: ${link.path}`);
    assert.equal(
      fs.realpathSync(path.dirname(actual)),
      path.dirname(actual),
      `Native link parent escaped: ${link.path}`,
    );
  }
  for (const file of FORBIDDEN_PATHS)
    assert.equal(
      fs.lstatSync(inside(root, file), { throwIfNoEntry: false }),
      undefined,
      `Forbidden runtime tool/library: ${file}`,
    );
  if (receipt.profile === 'runtime') {
    for (const file of ['/usr/lib/libssl.so.3', '/usr/lib/libcrypto.so.3'])
      assert.equal(
        fs.lstatSync(inside(root, file), { throwIfNoEntry: false }),
        undefined,
        'Runtime must use bundled Node TLS',
      );
  }
  const admitted = new Set([...receipt.files, ...receipt.symlinks].map((file) => file.path));
  const walk = (directory) => {
    const actual = inside(root, directory);
    const stat = fs.lstatSync(actual, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) {
      assert.ok(admitted.has(directory), `Uninventoried native file or alias: ${directory}`);
      return;
    }
    for (const name of fs.readdirSync(actual)) walk(directory + '/' + name);
  };
  for (const directory of SEALED_DIRECTORIES) walk(directory);
  return receipt;
}

export function assembleNativeRootfs({ sourceRoot = '/', outputRoot, profile, lockPath } = {}) {
  const { lock, sha256: lockSha256 } = readNativeLock({ lockPath });
  sourceRoot = fs.realpathSync(sourceRoot);
  assert.equal(typeof outputRoot, 'string');
  outputRoot = path.resolve(outputRoot);
  assert.notEqual(outputRoot, '/');
  assert.notEqual(outputRoot, sourceRoot);
  if (fs.existsSync(outputRoot))
    assert.deepEqual(fs.readdirSync(outputRoot), [], 'Output rootfs must be empty');
  const database = fs.readFileSync(inside(sourceRoot, lock.source.apkDatabasePath));
  assert.equal(
    sha256(database),
    lock.source.apkDatabaseSha256,
    'Source APK database differs from pinned donor',
  );
  const records = new Map(
    database
      .toString('utf8')
      .trimEnd()
      .split('\n\n')
      .map((raw) => {
        const record = raw + '\n\n';
        return [apkMetadata(record).fields.P, record];
      }),
  );
  const selection = nativeSelection(lock, profile);
  // BuildKit has already mounted its own hosts/hostname/resolv.conf over the
  // donor paths. These three fixed, non-copied paths cannot attest image bytes.
  // Every other selected source file, including the omitted shadow file, is
  // checked. No receipt or caller can provide additional exemptions.
  for (const pkg of selection.packages)
    assert.equal(records.get(pkg.name), pkg.record, `Changed donor APK record: ${pkg.name}`);
  for (const file of selection.sourceFiles) {
    if (!RUNTIME_MOUNT_PATHS.includes(file.path)) regularNativeFile(sourceRoot, file);
  }
  for (const link of selection.symlinks) {
    const source = inside(sourceRoot, link.path);
    assert.ok(fs.lstatSync(source).isSymbolicLink());
    assert.equal(fs.readlinkSync(source), link.target, `Changed donor symlink: ${link.path}`);
    assert.equal(fs.realpathSync(path.dirname(source)), path.dirname(source));
  }
  const receipt = expectedNativeReceipt(lock, lockSha256, profile);
  fs.mkdirSync(outputRoot, { recursive: true });
  for (const directory of ['/tmp', '/home/node', '/proc', '/sys', '/dev', '/run'])
    fs.mkdirSync(inside(outputRoot, directory), {
      recursive: true,
      mode: directory === '/tmp' ? 0o1777 : 0o755,
    });
  fs.chmodSync(inside(outputRoot, '/tmp'), 0o1777);
  for (const file of selection.files) {
    const destination = inside(outputRoot, file.path);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(inside(sourceRoot, file.path), destination, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(destination, file.mode);
  }
  for (const link of receipt.symlinks) {
    const destination = inside(outputRoot, link.path);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.symlinkSync(link.target, destination);
  }
  const databasePath = inside(outputRoot, receipt.apkDatabase.path);
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  fs.writeFileSync(databasePath, selection.packages.map((pkg) => pkg.record).join(''), {
    flag: 'wx',
    mode: 0o644,
  });
  const receiptPath = inside(outputRoot, NATIVE_RECEIPT_PATH);
  fs.mkdirSync(path.dirname(receiptPath), { recursive: true });
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o644,
  });
  verifyNativeRootfs({ root: outputRoot, lock, lockSha256, receipt });
  return receipt;
}

/** A CommonJS expression with the reviewed lock embedded, for `node -e` inside the final image. */
export function nativeRootfsProbeSource(profile = 'runtime') {
  const { lock, sha256: lockSha256 } = readNativeLock();
  assert.ok(profile === 'runtime' || profile === 'migration');
  const constants = {
    NATIVE_RECEIPT_PATH,
    NATIVE_LOADER_PATH,
    RUNTIME_MOUNT_PATHS,
    OMITTED_PATHS,
    RUNTIME_PACKAGES,
    MIGRATION_PACKAGES,
    SEALED_DIRECTORIES,
    FORBIDDEN_PATHS,
  };
  const declarations = Object.entries(constants)
    .map(([name, value]) => `const ${name} = ${JSON.stringify(value)};`)
    .join('\n');
  const functions = [
    sha256,
    absoluteFile,
    apkMetadata,
    nativePackagePurl,
    assertNativeLock,
    nativeSelection,
    expectedNativeReceipt,
    assertNativeReceipt,
    inside,
    regularNativeFile,
    verifyNativeRootfs,
  ]
    .map((fn) => fn.toString())
    .join('\n');
  return `(() => {
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
${declarations}
${functions}
const lock = ${JSON.stringify(lock)};
const receipt = verifyNativeRootfs({ root: '/', lock, lockSha256: ${JSON.stringify(lockSha256)} });
assert.equal(receipt.profile, ${JSON.stringify(profile)});
return receipt;
})()`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = {};
  const names = {
    '--source-root': 'sourceRoot',
    '--output-root': 'outputRoot',
    '--profile': 'profile',
    '--lock': 'lockPath',
  };
  for (let index = 0; index < args.length; index += 2) {
    assert.ok(
      Object.hasOwn(names, args[index]) && args[index + 1],
      'Usage: native-rootfs.mjs --source-root / --output-root /runtime-rootfs --profile runtime|migration',
    );
    assert.equal(options[names[args[index]]], undefined, 'Repeated option');
    options[names[args[index]]] = args[index + 1];
  }
  const receipt = assembleNativeRootfs(options);
  console.log(
    JSON.stringify({
      ok: true,
      profile: receipt.profile,
      lockSha256: receipt.lockSha256,
      packages: receipt.packages.length,
      files: receipt.files.length,
      symlinks: receipt.symlinks.length,
    }),
  );
}
