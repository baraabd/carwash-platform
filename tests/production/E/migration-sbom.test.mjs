import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  assessMigrationSbom,
  readMigrationVendorChecksum,
} from '../../../scripts/production/E/release/scan-migration-image.mjs';
import { nativeSbom } from '../../unit/f009-native-fixtures.mjs';

function completeSbom() {
  return {
    ...nativeSbom('migration'),
    specVersion: '1.7',
    version: 1,
    serialNumber: 'urn:uuid:00000000-0000-4000-8000-000000000001',
    metadata: {
      component: { type: 'container', name: 'migration-image', 'bom-ref': 'migration-image' },
    },
    dependencies: [{ ref: 'migration-image', dependsOn: [] }],
  };
}

test('migration SBOM requires all ten exact APK identities including OpenSSL and zlib', () => {
  const result = assessMigrationSbom(completeSbom());
  assert.equal(result.packages.length, 10);
  for (const name of ['musl', 'libssl3', 'libcrypto3', 'zlib'])
    assert.ok(result.packages.some((entry) => entry.name === name));
  for (const mutate of [
    (sbom) => {
      sbom.components = sbom.components.filter((entry) => entry.name !== 'libssl3');
    },
    (sbom) => {
      sbom.components.push(sbom.components[0]);
    },
    (sbom) => {
      sbom.components[0].version = 'unreviewed';
    },
    (sbom) => {
      sbom.components[0].purl = sbom.components[0].purl.replace('x86_64', 'aarch64');
    },
    (sbom) => {
      sbom.components[0].purl = sbom.components[0].purl.replace('3.25.0', '3.24.0');
    },
    (sbom) => {
      sbom.components.push({ name: 'glibc', purl: 'pkg:apk/alpine/glibc@1-r0' });
    },
    (sbom) => {
      delete sbom.metadata;
    },
  ]) {
    const sbom = completeSbom();
    mutate(sbom);
    assert.throws(() => assessMigrationSbom(sbom));
  }
});

test('retained CycloneDX excludes image properties, environment and scanner payloads', () => {
  const sbom = completeSbom();
  sbom.metadata.component.properties = [{ name: 'env', value: 'PRIVATE_FIXTURE_SENTINEL' }];
  sbom.metadata.component.environment = ['PRIVATE_FIXTURE_SENTINEL'];
  sbom.components[0].properties = [{ name: 'payload', value: 'PRIVATE_FIXTURE_SENTINEL' }];
  sbom.dependencies[0].payload = 'PRIVATE_FIXTURE_SENTINEL';
  sbom.rawScan = { Secrets: [{ Match: 'PRIVATE_FIXTURE_SENTINEL' }] };
  const { document } = assessMigrationSbom(sbom);
  assert.equal(document.bomFormat, 'CycloneDX');
  assert.equal(document.components.length, 10);
  assert.deepEqual(document.dependencies, [{ ref: 'migration-image', dependsOn: [] }]);
  assert.ok(!JSON.stringify(document).includes('PRIVATE_FIXTURE_SENTINEL'));
});

test('vendor checksum diagnostic is confined to the locked official URL and rejects redirects', async () => {
  const checksum = 'a'.repeat(64);
  const result = await readMigrationVendorChecksum(async (url, options) => {
    assert.equal(
      url,
      'https://binaries.prisma.sh/all_commits/0edf323efd1d98336f3f0a68684b56f689b900d3/linux-musl-openssl-3.0.x/schema-engine.sha256',
    );
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.signal.aborted, false);
    return new globalThis.Response(checksum + '  schema-engine\n');
  });
  assert.equal(result.status, 'available');
  assert.equal(result.sha256, checksum);
  assert.equal(result.verified, false, 'Fetching a checksum alone does not verify image bytes');
});

test('unavailable, malformed or oversized checksum responses cannot claim verification or retain bodies', async () => {
  const responses = [
    () => new globalThis.Response('PRIVATE_FIXTURE_SENTINEL', { status: 403 }),
    () => new globalThis.Response('PRIVATE_FIXTURE_SENTINEL'),
    () => new globalThis.Response('x'.repeat(1025)),
    () => {
      throw new Error('PRIVATE_FIXTURE_SENTINEL');
    },
  ];
  for (const response of responses) {
    const result = await readMigrationVendorChecksum(async () => response());
    assert.equal(result.status, 'unavailable');
    assert.equal(result.verified, false);
    assert.equal(result.sha256, undefined);
    assert.ok(!JSON.stringify(result).includes('PRIVATE_FIXTURE_SENTINEL'));
  }
});

test('actual immutable image SBOM and any available vendor checksum are enforced before acceptance', () => {
  const source = readFileSync(
    new URL('../../../scripts/production/E/release/scan-migration-image.mjs', import.meta.url),
    'utf8',
  );
  assert.match(source, /assertHardenedRuntimeSbom\(sbom, 'migration'\)/);
  assert.match(source, /'cyclonedx'[\s\S]*?image\.Id/);
  assert.match(source, /assert\.equal\(sbomScan\.code, 0/);
  assert.match(
    source,
    /migrationProof\.receipt\.schemaEngine\.sha256,\s*evidence\.vendorEngineChecksum\.sha256/,
  );
  assert.ok(
    source.indexOf('const sbom = assessMigrationSbom') < source.indexOf('evidence.accepted = true'),
  );
  assert.ok(
    source.indexOf('Migration image has blocking vulnerabilities') <
      source.indexOf('evidence.accepted = true'),
  );
  assert.ok(
    source.indexOf('Migration image contains a secret finding') <
      source.indexOf('evidence.accepted = true'),
  );
  assert.doesNotMatch(source, /ignore-unfixed|trivyignore|'--vex'/);
});
