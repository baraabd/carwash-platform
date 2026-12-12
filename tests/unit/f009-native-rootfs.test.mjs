import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assembleNativeRootfs,
  assertNativeLock,
  assertNativeReceipt,
  nativePackagePurl,
  readNativeLock,
  verifyNativeRootfs,
} from '../../scripts/ci/native-rootfs.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Small integrity fixtures, deliberately not executable ELF files. Real donor
 * binaries are checked separately by the final-image runtime/security gates.
 */
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-native-rootfs-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourceRoot = path.join(directory, 'source');
  const outputRoot = path.join(directory, 'runtime');
  const lockPath = path.join(directory, 'native-runtime.lock.json');
  const lock = structuredClone(readNativeLock().lock);
  for (const file of lock.files) {
    const bytes = Buffer.from(`integrity fixture for ${file.path}\n`);
    file.sha256 = digest(bytes);
    file.size = bytes.length;
    const target = path.join(sourceRoot, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { mode: file.mode });
    fs.chmodSync(target, file.mode);
  }
  for (const link of lock.symlinks) {
    const target = path.join(sourceRoot, link.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(link.target, target);
  }
  lock.node.sha256 = lock.files.find((file) => file.path === lock.node.path).sha256;
  lock.node.licenseSha256 = lock.files.find((file) => file.path === lock.node.licensePath).sha256;
  const database = lock.packages.map((pkg) => pkg.record).join('');
  const databasePath = path.join(sourceRoot, lock.source.apkDatabasePath);
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  fs.writeFileSync(databasePath, database);
  lock.source.apkDatabaseSha256 = digest(database);
  fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n');
  const lockSha256 = digest(fs.readFileSync(lockPath));
  const build = (profile = 'runtime') =>
    assembleNativeRootfs({ sourceRoot, outputRoot, profile, lockPath });
  const verify = (receipt) => verifyNativeRootfs({ root: outputRoot, lock, lockSha256, receipt });
  return { directory, sourceRoot, outputRoot, lockPath, lock, lockSha256, build, verify };
}

for (const profile of ['runtime', 'migration']) {
  test(`offline ${profile} assembly retains complete native inventory and original APK licensing records`, (t) => {
    const f = fixture(t);
    const receipt = f.build(profile);
    const expectedNames = f.lock.profiles[profile].packages;
    assert.deepEqual(
      receipt.packages.map((pkg) => pkg.name),
      expectedNames,
    );
    assert.equal(
      fs.readFileSync(path.join(f.outputRoot, receipt.apkDatabase.path), 'utf8'),
      f.lock.packages
        .filter((pkg) => expectedNames.includes(pkg.name))
        .map((pkg) => pkg.record)
        .join(''),
    );
    assert.deepEqual(f.verify(receipt), receipt);
    assert.equal(
      receipt.files.some((file) => file.path === f.lock.node.licensePath),
      true,
    );
    assert.deepEqual(receipt.omittedPackageFiles, ['/etc/hostname', '/etc/hosts', '/etc/shadow']);
    for (const absent of f.lock.omittedPaths)
      assert.equal(
        fs.lstatSync(path.join(f.outputRoot, absent), { throwIfNoEntry: false }),
        undefined,
      );
    assert.equal(fs.statSync(path.join(f.outputRoot, 'tmp')).mode & 0o7777, 0o1777);
    assert.equal(
      receipt.packages.some((pkg) => pkg.name === 'libssl3'),
      profile === 'migration',
    );
    assert.equal(
      nativePackagePurl(
        receipt.packages.find((pkg) => pkg.name === 'libstdc++'),
        f.lock,
      ),
      'pkg:apk/alpine/libstdc%2B%2B@15.2.0-r9?arch=x86_64&distro=3.25.0',
    );
  });
}

test('BuildKit-managed network files may differ but cannot be copied or extend omissions', (t) => {
  const f = fixture(t);
  for (const file of f.lock.runtimeMountPaths)
    fs.writeFileSync(path.join(f.sourceRoot, file), 'container network mount\n');
  const receipt = f.build();
  f.verify(receipt);
  assert.equal(
    receipt.files.some((file) => f.lock.runtimeMountPaths.includes(file.path)),
    false,
  );
  const forged = structuredClone(f.lock);
  forged.omittedPaths.push('/usr/local/bin/node');
  assert.throws(() => assertNativeLock(forged));
});

for (const [label, mutate] of [
  ['native bytes', (f) => fs.appendFileSync(path.join(f.sourceRoot, f.lock.node.path), 'tamper')],
  [
    'source APK database',
    (f) =>
      fs.appendFileSync(path.join(f.sourceRoot, f.lock.source.apkDatabasePath), 'P:untracked\n\n'),
  ],
  [
    'omitted shadow source bytes',
    (f) => fs.appendFileSync(path.join(f.sourceRoot, 'etc/shadow'), 'unexpected account'),
  ],
  [
    'source library alias',
    (f) => {
      const link = path.join(f.sourceRoot, 'usr/lib/libstdc++.so.6');
      fs.unlinkSync(link);
      fs.symlinkSync('libgcc_s.so.1', link);
    },
  ],
  [
    'source path through outside directory',
    (f) => {
      const native = path.join(f.sourceRoot, 'usr/lib');
      const outside = path.join(f.directory, 'outside');
      fs.renameSync(native, outside);
      fs.symlinkSync(outside, native);
    },
  ],
]) {
  test(`changed ${label} fail before producing a rootfs`, (t) => {
    const f = fixture(t);
    mutate(f);
    assert.throws(() => f.build());
    assert.equal(fs.existsSync(f.outputRoot), false);
  });
}

for (const [label, mutate] of [
  [
    'retained binary',
    (f) => fs.appendFileSync(path.join(f.outputRoot, f.lock.nativeLoader), 'tamper'),
  ],
  ['writable binary mode', (f) => fs.chmodSync(path.join(f.outputRoot, f.lock.node.path), 0o777)],
  [
    'library symlink',
    (f) => {
      const link = path.join(f.outputRoot, 'lib/libc.musl-x86_64.so.1');
      fs.unlinkSync(link);
      fs.symlinkSync('/host/libc.so.6', link);
    },
  ],
  [
    'hidden native ELF',
    (f) =>
      fs.writeFileSync(
        path.join(f.outputRoot, 'usr/lib/.untracked'),
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      ),
  ],
  [
    'untracked tool alias',
    (f) => fs.symlinkSync('node', path.join(f.outputRoot, 'usr/local/bin/innocent-name')),
  ],
  [
    'foreign APK record',
    (f) =>
      fs.appendFileSync(
        path.join(f.outputRoot, f.lock.source.apkDatabasePath),
        'P:glibc\nV:2.41\n\n',
      ),
  ],
  [
    'OS-login credentials',
    (f) => fs.writeFileSync(path.join(f.outputRoot, 'etc/shadow'), 'root:*:\n'),
  ],
]) {
  test(`final ${label} cannot pass the original receipt`, (t) => {
    const f = fixture(t);
    const receipt = f.build();
    mutate(f);
    assert.throws(() => f.verify(receipt));
  });
}

test('receipt cannot relabel a migration profile, omit a vulnerable package, or rewrite locked hashes', (t) => {
  const f = fixture(t);
  const receipt = f.build();
  for (const mutate of [
    (copy) => {
      copy.profile = 'migration';
    },
    (copy) => {
      copy.packages = copy.packages.filter((pkg) => pkg.name !== 'musl');
    },
    (copy) => {
      copy.files[0].sha256 = '0'.repeat(64);
    },
    (copy) => {
      copy.source.apkDatabaseSha256 = '0'.repeat(64);
    },
  ]) {
    const forged = structuredClone(receipt);
    mutate(forged);
    assert.throws(() => assertNativeReceipt(forged, f.lock, f.lockSha256));
  }
});

test('package file coverage and symlink targets cannot escape the reviewed lock', () => {
  const original = readNativeLock().lock;
  const missing = structuredClone(original);
  missing.files = missing.files.filter((file) => file.path !== '/etc/protocols');
  assert.throws(() => assertNativeLock(missing), /Incomplete package payload lock/);
  const escape = structuredClone(original);
  escape.symlinks[0].target = '/outside/not-inventoried';
  assert.throws(() => assertNativeLock(escape), /no inventoried target/);
});

test('assembler never overwrites an existing nonempty destination', (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.outputRoot);
  fs.writeFileSync(path.join(f.outputRoot, 'keep'), 'existing work');
  assert.throws(() => f.build(), /must be empty/);
  assert.equal(fs.readFileSync(path.join(f.outputRoot, 'keep'), 'utf8'), 'existing work');
});
