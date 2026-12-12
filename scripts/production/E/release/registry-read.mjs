import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { command } from '../../../ci/runtime.mjs';
import { parseDigestReference } from './manifest.mjs';

const FIELDS = new Set(['Manifest', 'SBOM', 'Provenance', 'Image']);
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];

function manifestNotYetReadable(stderr) {
  // An authentication failure needs operator action, even when a registry also
  // describes the private object as missing. Never retry a different identity.
  if (/unauthorized|authentication required|denied|forbidden|\b(?:401|403)\b/i.test(stderr))
    return false;
  return /manifest[_ ]unknown|blob[_ ]unknown|\b404\b|content at \S+\/(?:manifests|blobs)\/sha256:[a-f0-9]{64} not found/i.test(
    stderr,
  );
}

/**
 * A registry can acknowledge an index push before its attestation manifests are
 * readable. Retry that read for a bounded interval, always at the same digest.
 * Missing evidence still fails after the budget; tags and local evidence are
 * never substituted, and successful responses still undergo normal validation.
 */
export async function readRegistryField(reference, field, { run = command, wait = delay } = {}) {
  assert.ok(parseDigestReference(reference), 'Registry reads require an immutable digest');
  assert.ok(FIELDS.has(field), 'Unsupported registry inspection field');
  const argv = ['buildx', 'imagetools', 'inspect', reference, '--format', `{{json .${field}}}`];
  for (let attempt = 0; ; attempt += 1) {
    const result = await run('docker', [...argv], { capture: true, timeoutMs: 30_000 });
    if (result.code === 0) {
      const value = JSON.parse(result.stdout);
      return value && typeof value === 'object' && 'linux/amd64' in value
        ? value['linux/amd64']
        : value;
    }
    if (attempt === RETRY_DELAYS_MS.length || !manifestNotYetReadable(result.stderr)) {
      throw new Error(
        `Registry ${field} read failed after ${attempt + 1} attempt(s) (${result.code}): ${result.stderr.slice(-4000)}`,
      );
    }
    await wait(RETRY_DELAYS_MS[attempt]);
  }
}
