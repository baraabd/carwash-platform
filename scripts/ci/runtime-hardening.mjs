import assert from 'node:assert/strict';
import path from 'node:path';
import {
  assertNativeReceipt,
  nativePackagePurl,
  nativeRootfsProbeSource,
  readNativeLock,
} from './native-rootfs.mjs';

const { lock, sha256: lockSha256 } = readNativeLock();

// Node and its native package donor are the same reviewed official artifact.
// The final image is assembled from scratch; this is not its final rootfs.
export const HARDENED_RUNTIME_IMAGE = `docker.io/library/node@${lock.source.indexDigest}`;
export const HARDENED_NATIVE_IMAGE = HARDENED_RUNTIME_IMAGE;
export const NATIVE_NODE_VERSION = `v${lock.node.version}`;
export const NATIVE_LOCK_SHA256 = lockSha256;
export const MINIMUM_NATIVE_KERNEL = '6.12';
export const NATIVE_NODE_CLOSURE_PATHS = Object.freeze(
  [
    lock.node.path,
    lock.nativeLoader,
    '/usr/lib/libgcc_s.so.1',
    path.posix.resolve(
      '/usr/lib',
      lock.symlinks.find((entry) => entry.path === '/usr/lib/libstdc++.so.6').target,
    ),
  ].sort(),
);

// Node 24.24's documented musl x64 support requires Linux >= 6.12. A working
// process on an older kernel does not satisfy this supported-platform gate.
export function assertNativeKernel(release, platform, architecture) {
  assert.equal(platform, 'linux');
  assert.equal(architecture, 'amd64');
  assert.equal(typeof release, 'string');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+._][a-zA-Z0-9._+-]*)?$/.exec(release);
  assert.ok(match, 'Missing or malformed Linux kernel evidence');
  assert.equal(match[0], release, 'Malformed Linux kernel evidence');
  const major = Number(match[1]);
  const minor = Number(match[2]);
  assert.ok([major, minor, Number(match[3])].every(Number.isSafeInteger));
  assert.ok(major > 6 || (major === 6 && minor >= 12), 'Node musl requires Linux >= 6.12');
}

/** Exact hashes for the libraries actually loaded, including the Node ELF. */
export function assertNativeClosure(closure, receipt, additionalNative = []) {
  assert.ok(Array.isArray(closure), 'Missing actual native dependency closure');
  const files = new Map(receipt.files.map((file) => [file.path, file]));
  const expected = NATIVE_NODE_CLOSURE_PATHS.map((file) => {
    assert.ok(files.has(file), `Native closure file absent from receipt: ${file}`);
    return { path: file, sha256: files.get(file).sha256 };
  });
  for (const extra of additionalNative) {
    assert.match(extra.path ?? '', /^\/app\/node_modules\/.+\/argon2\.musl\.node$/);
    assert.match(extra.sha256 ?? '', /^[a-f0-9]{64}$/);
    expected.push({ path: extra.path, sha256: extra.sha256 });
  }
  expected.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  assert.deepEqual(closure, expected, 'Loaded native objects differ from the pinned closure');
}

// Serialised into an isolated final-image process. It never writes a diagnostic
// report (which could contain environment data); only selected safe fields leave
// the container. Every actual loaded object must belong to the exact closure.
function inspectNativeClosure(expectedPaths, additionalNative, loaderPath, load) {
  const assert = load('node:assert/strict');
  const fs = load('node:fs');
  const crypto = load('node:crypto');
  const report = process.report.getReport();
  assert.equal(report.header.glibcVersionRuntime, undefined, 'Unexpected glibc runtime');
  assert.equal(report.header.glibcVersionCompiler, undefined, 'Unexpected glibc build');
  assert.ok(Array.isArray(report.sharedObjects));
  const shared = report.sharedObjects.filter((file) => file !== 'linux-vdso.so.1');
  for (const file of shared) assert.ok(file.startsWith('/'), 'Unresolved native object');
  const actualPaths = [
    ...new Set([process.execPath, ...shared].map((file) => fs.realpathSync(file))),
  ].sort();
  const allowed = [...expectedPaths, ...additionalNative.map((file) => file.path)].sort();
  assert.deepEqual(actualPaths, allowed, 'Unexpected or missing loaded native object');
  const executable = fs.readFileSync(process.execPath);
  assert.equal(executable.subarray(0, 4).toString('hex'), '7f454c46');
  assert.equal(executable[4], 2, 'Expected ELF64');
  assert.equal(executable[5], 1, 'Expected little-endian ELF');
  assert.equal(executable.readUInt16LE(18), 62, 'Expected x86-64 ELF');
  const table = Number(executable.readBigUInt64LE(32));
  const width = executable.readUInt16LE(54);
  const count = executable.readUInt16LE(56);
  assert.ok(
    Number.isSafeInteger(table) && width >= 56 && table + width * count <= executable.length,
  );
  const interpreters = [];
  for (let index = 0; index < count; index++) {
    const header = table + width * index;
    if (executable.readUInt32LE(header) !== 3) continue;
    const offset = Number(executable.readBigUInt64LE(header + 8));
    const length = Number(executable.readBigUInt64LE(header + 32));
    assert.ok(
      Number.isSafeInteger(offset) &&
        Number.isSafeInteger(length) &&
        length > 1 &&
        offset + length <= executable.length,
    );
    const interpreter = executable.subarray(offset, offset + length);
    assert.equal(interpreter[interpreter.length - 1], 0);
    interpreters.push(interpreter.subarray(0, -1).toString('utf8'));
  }
  assert.deepEqual(interpreters, [loaderPath], 'Node must execute through the pinned musl loader');
  return actualPaths
    .map((file) => ({
      path: file,
      sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    }))
    .sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

export function nativeClosureProbeSource(additionalNativeExpression = '[]') {
  return `(${inspectNativeClosure.toString()})(${JSON.stringify(NATIVE_NODE_CLOSURE_PATHS)}, ${additionalNativeExpression}, ${JSON.stringify(lock.nativeLoader)}, require)`;
}

/** Common Node/musl proof, also used by the separately built migration image. */
export function nativeRuntimeProbeSource(profile = 'runtime') {
  assert.ok(['runtime', 'migration'].includes(profile));
  return String.raw`(() => {
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const crypto = require('node:crypto');
    const receipt = ${nativeRootfsProbeSource(profile)};
    assert.equal(process.version, ${JSON.stringify(NATIVE_NODE_VERSION)});
    assert.equal(process.execPath, ${JSON.stringify(lock.node.path)});
    assert.equal(process.getuid(), 1000);
    const architecture = process.arch === 'x64' ? 'amd64' : process.arch;
    const kernel = require('node:os').release();
    (${assertNativeKernel.toString()})(kernel, process.platform, architecture);
    require('node:tls').createSecureContext({ ca: fs.readFileSync(${JSON.stringify(lock.caBundlePath)}) });
    const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const input = Buffer.from('native-runtime-check');
    const signature = crypto.sign('sha256', input, keys.privateKey);
    assert.equal(crypto.verify('sha256', input, keys.publicKey, signature), true);
    assert.equal(crypto.verify('sha256', Buffer.from('different-fixture'), keys.publicKey, signature), false);
    const unicodeSample = 'غسيل سيارات WashGo — العربية ١٢٣';
    assert.equal(Buffer.from(unicodeSample, 'utf8').toString('utf8'), unicodeSample);
    assert.equal(new TextDecoder('utf-8', { fatal: true }).decode(new TextEncoder().encode(unicodeSample)), unicodeSample);
    assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.of(0xc0, 0xaf)));
    assert.equal(new Intl.NumberFormat('ar', { useGrouping: false, numberingSystem: 'arab' }).format(123), '١٢٣');
    const parts = new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date('2026-11-22T12:00:00.000Z'));
    assert.equal(parts.find((part) => part.type === 'year').value, '2026');
    assert.equal(parts.find((part) => part.type === 'month').value, '11');
    assert.equal(parts.find((part) => part.type === 'day').value, '22');
    return {
      schemaVersion: 1, profile: ${JSON.stringify(profile)}, receipt,
      lockSha256: ${JSON.stringify(lockSha256)}, node: process.version,
      openssl: process.versions.openssl, uid: process.getuid(), platform: process.platform,
      architecture, kernel, crypto: true, tls: true, unicode: true, arabic: true, intl: true,
      packageInventory: true, nativeClosure: ${nativeClosureProbeSource()},
    };
  })()`;
}

/** A missing proof, changed lock, different image or incomplete closure fails. */
export function assertNativeRuntimeProof(proof, imageId, profile = 'runtime') {
  assert.match(imageId ?? '', /^sha256:[a-f0-9]{64}$/);
  assert.equal(proof?.imageId, imageId, 'Native proof must name the scanned immutable image');
  assert.equal(proof?.schemaVersion, 1);
  assert.equal(proof?.profile, profile);
  assert.equal(proof?.lockSha256, lockSha256);
  assert.equal(proof?.node, NATIVE_NODE_VERSION);
  assert.equal(proof?.uid, 1000);
  assertNativeKernel(proof?.kernel, proof?.platform, proof?.architecture);
  assert.match(proof?.openssl ?? '', /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/);
  assertNativeReceipt(proof?.receipt, lock, lockSha256);
  assert.equal(proof.receipt.profile, profile);
  for (const field of ['crypto', 'tls', 'unicode', 'arabic', 'intl', 'packageInventory'])
    assert.equal(proof?.[field], true, `Missing native runtime proof: ${field}`);
  assertNativeClosure(proof.nativeClosure, proof.receipt);
  return proof;
}

/** Require every real OS package, with no scanner-hidden or foreign inventory. */
export function assertHardenedRuntimeSbom(sbom, profile = 'runtime') {
  assert.equal(sbom?.bomFormat, 'CycloneDX');
  assert.ok(Array.isArray(sbom.components));
  assert.ok(['runtime', 'migration'].includes(profile));
  const expected = lock.profiles[profile].packages.map((name) => {
    const entry = lock.packages.find((pkg) => pkg.name === name);
    return {
      name,
      version: entry.version,
      purl: nativePackagePurl(entry, lock),
    };
  });
  const actualOs = sbom.components.filter((component) =>
    /^pkg:(?:apk|deb|rpm)\//.test(component.purl ?? ''),
  );
  assert.equal(actualOs.length, expected.length, 'Unexpected or missing OS package inventory');
  for (const component of expected) {
    const found = sbom.components.filter((entry) => entry.name === component.name);
    assert.equal(found.length, 1, `Missing or duplicated native SBOM package: ${component.name}`);
    assert.equal(
      found[0].version,
      component.version,
      `Wrong native package version: ${component.name}`,
    );
    assert.equal(found[0].purl, component.purl, `Wrong native package identity: ${component.name}`);
  }
  assert.ok(
    !sbom.components.some((entry) =>
      /^(?:glibc|libc6|gcompat|libc6-compat|busybox|apk-tools)$/.test(entry.name ?? ''),
    ),
    'glibc, compatibility loaders and build tools must be absent',
  );
  return expected;
}
