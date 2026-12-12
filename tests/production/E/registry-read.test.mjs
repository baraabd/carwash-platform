import assert from 'node:assert/strict';
import test from 'node:test';
import { readRegistryField } from '../../../scripts/production/E/release/registry-read.mjs';
import { registryAttestations } from '../../../scripts/production/E/release/build-release.mjs';

const digest = `sha256:${'a'.repeat(64)}`;
const reference = `ghcr.io/baraabd/carwash-identity@${digest}`;
const missing = {
  code: 1,
  stdout: '',
  stderr: `ERROR: failed to copy: httpReadSeeker: failed open: content at https://ghcr.io/v2/baraabd/carwash-identity/manifests/sha256:${'b'.repeat(64)} not found: not found`,
};
const ok = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });

test('registry read recovers an acknowledged push whose attestation is temporarily missing', async () => {
  const calls = [];
  const waits = [];
  const sbom = { SPDX: { spdxVersion: 'SPDX-2.3', packages: [] } };
  const responses = [missing, missing, ok({ 'linux/amd64': sbom })];
  const result = await readRegistryField(reference, 'SBOM', {
    run: async (...args) => {
      calls.push(args);
      return responses.shift();
    },
    wait: async (ms) => waits.push(ms),
  });
  assert.deepEqual(result, sbom);
  assert.deepEqual(waits, [1_000, 2_000]);
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.deepEqual(call, [
      'docker',
      ['buildx', 'imagetools', 'inspect', reference, '--format', '{{json .SBOM}}'],
      { capture: true, timeoutMs: 30_000 },
    ]);
  }
});

test('permanently missing registry evidence exhausts a finite budget and fails closed', async () => {
  let calls = 0;
  const waits = [];
  await assert.rejects(
    readRegistryField(reference, 'Provenance', {
      run: async () => {
        calls += 1;
        return missing;
      },
      wait: async (ms) => waits.push(ms),
    }),
    /Registry Provenance read failed after 6 attempt\(s\)/,
  );
  assert.equal(calls, 6);
  assert.deepEqual(waits, [1_000, 2_000, 4_000, 8_000, 16_000]);
});

test('authentication, command errors and malformed registry JSON are never hidden by retries', async () => {
  for (const response of [
    { code: 1, stdout: '', stderr: '401 Unauthorized: manifest unknown' },
    { code: 1, stdout: '', stderr: '403 Forbidden: not found (404)' },
    { code: 1, stdout: '', stderr: 'permission denied: manifest unknown' },
    { code: 1, stdout: '', stderr: 'unknown flag: --format' },
    { code: 0, stdout: '<html>bad response</html>', stderr: '' },
  ]) {
    let calls = 0;
    await assert.rejects(
      readRegistryField(reference, 'Manifest', {
        run: async () => {
          calls += 1;
          return response;
        },
        wait: async () => assert.fail('This error must not be retried'),
      }),
    );
    assert.equal(calls, 1);
  }
});

test('registry retries cannot replace an immutable reference with a tag or arbitrary field', async () => {
  for (const [image, field] of [
    ['ghcr.io/baraabd/carwash-identity:latest', 'SBOM'],
    [reference, 'Unknown'],
    [`ghcr.io/baraabd/carwash-identity:latest@${digest}`, 'SBOM'],
  ]) {
    await assert.rejects(
      readRegistryField(image, field, {
        run: async () => assert.fail('Invalid registry input must not run a command'),
      }),
    );
  }
});

test('release attestation readback keeps registry evidence and digest checks intact after retry', async () => {
  const fields = [];
  let pending = true;
  const index = {
    digest,
    manifests: [
      { platform: { os: 'linux', architecture: 'amd64' } },
      { annotations: { 'vnd.docker.reference.type': 'attestation-manifest' } },
    ],
  };
  const sbom = { SPDX: { spdxVersion: 'SPDX-2.3' } };
  const provenance = { SLSA: { subject: [{ digest: { sha256: 'a'.repeat(64) } }] } };
  const labels = { 'org.opencontainers.image.revision': 'c'.repeat(40) };
  const result = await registryAttestations(reference, {
    run: async (_command, argv) => {
      assert.equal(argv[3], reference);
      const field = argv[5];
      fields.push(field);
      if (field === '{{json .Manifest}}') return ok(index);
      if (field === '{{json .SBOM}}' && pending) {
        pending = false;
        return missing;
      }
      if (field === '{{json .SBOM}}') return ok({ 'linux/amd64': sbom });
      if (field === '{{json .Provenance}}') return ok({ 'linux/amd64': provenance });
      assert.equal(field, '{{json .Image}}');
      return ok({ 'linux/amd64': { config: { Labels: labels } } });
    },
    wait: async () => {},
  });
  assert.deepEqual(result, {
    indexDigest: digest,
    platforms: ['linux/amd64'],
    attestationManifests: 1,
    sbom,
    provenance,
    labels,
  });
  assert.deepEqual(fields, [
    '{{json .Manifest}}',
    '{{json .SBOM}}',
    '{{json .SBOM}}',
    '{{json .Provenance}}',
    '{{json .Image}}',
  ]);
});
