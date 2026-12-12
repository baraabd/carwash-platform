import { expectedNativeReceipt, readNativeLock } from '../../scripts/ci/native-rootfs.mjs';
import {
  NATIVE_NODE_CLOSURE_PATHS,
  NATIVE_NODE_VERSION,
} from '../../scripts/ci/runtime-hardening.mjs';

export const imageId = `sha256:${'a'.repeat(64)}`;
export const nativeLock = readNativeLock();

// These are validator inputs, not evidence that an image has run successfully.
export function nativeProof(profile = 'runtime') {
  const receipt = expectedNativeReceipt(nativeLock.lock, nativeLock.sha256, profile);
  const nativeClosure = NATIVE_NODE_CLOSURE_PATHS.map((file) => ({
    path: file,
    sha256: receipt.files.find((entry) => entry.path === file).sha256,
  })).sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return {
    schemaVersion: 1,
    imageId,
    profile,
    receipt: structuredClone(receipt),
    lockSha256: nativeLock.sha256,
    node: NATIVE_NODE_VERSION,
    openssl: '3.5.4',
    uid: 1000,
    platform: 'linux',
    architecture: 'amd64',
    kernel: '6.12.0',
    crypto: true,
    tls: true,
    unicode: true,
    arabic: true,
    intl: true,
    packageInventory: true,
    nativeClosure,
    argon2: null,
    loadedClosure: structuredClone(nativeClosure),
  };
}

export function nativeSbom(profile = 'runtime') {
  return {
    bomFormat: 'CycloneDX',
    components: nativeProof(profile).receipt.packages.map(({ name, version, purl }) => ({
      name,
      version,
      purl,
    })),
  };
}

export function imageScan(findings = []) {
  return {
    SchemaVersion: 2,
    ArtifactType: 'container_image',
    Metadata: { ImageID: imageId, OS: { Family: 'alpine', Name: '3.25.0' } },
    Results: [{ Vulnerabilities: findings }],
  };
}
