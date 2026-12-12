#!/usr/bin/env node
/** Scan the actual pulled migration digest; runtime-image evidence cannot replace this gate. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command, tool, toolLock, git } from '../../../ci/runtime.mjs';
import { trivyFindings } from '../../../ci/policy.mjs';
import { assertHardenedRuntimeSbom } from '../../../ci/runtime-hardening.mjs';
import {
  MIGRATION_RUNTIME_LOCK,
  MIGRATION_RUNTIME_PROBE,
  assertMigrationRuntimeProof,
} from './migration-runtime.mjs';

export function assessMigrationScan(report, imageId, migrationProof) {
  assert.match(imageId, /^sha256:[0-9a-f]{64}$/);
  assert.equal(
    report?.ArtifactType,
    'container_image',
    'Migration scan must cover a container image',
  );
  assert.equal(report?.Metadata?.ImageID, imageId, 'Scan belongs to a different migration image');
  assert.ok(report.Metadata.OS?.Family, 'Migration OS inventory is missing');
  const findings = trivyFindings(report);
  let secretCount = 0;
  for (const result of report.Results) {
    assert.ok(result.Secrets === undefined || Array.isArray(result.Secrets));
    secretCount += result.Secrets?.length ?? 0;
  }
  if (migrationProof !== undefined) {
    assertMigrationRuntimeProof(migrationProof, imageId);
    assert.equal(report.Metadata.OS.Family, MIGRATION_RUNTIME_LOCK.distribution.id);
    assert.equal(report.Metadata.OS.Name, MIGRATION_RUNTIME_LOCK.distribution.version);
  }
  // The musl rootfs has no active vulnerability exemptions. Every finding remains visible.
  return {
    findings,
    assessments: [],
    secretCount,
    blocking: findings.filter((finding) => finding.blocking),
  };
}

/** Preserve an actual CycloneDX inventory without image environment or scan payloads. */
export function assessMigrationSbom(sbom) {
  const packages = assertHardenedRuntimeSbom(sbom, 'migration');
  assert.match(sbom.specVersion ?? '', /^\d+\.\d+$/);
  assert.ok(Number.isSafeInteger(sbom.version) && sbom.version >= 1);
  assert.ok(sbom.metadata?.component && typeof sbom.metadata.component === 'object');
  const component = (entry) => {
    assert.ok(entry && typeof entry === 'object');
    return Object.fromEntries(
      ['type', 'bom-ref', 'group', 'name', 'version', 'purl', 'hashes', 'licenses']
        .filter((key) => entry[key] !== undefined)
        .map((key) => [key, entry[key]]),
    );
  };
  assert.ok(sbom.dependencies === undefined || Array.isArray(sbom.dependencies));
  const dependencies = (sbom.dependencies ?? []).map((entry) => {
    assert.equal(typeof entry.ref, 'string');
    assert.ok(entry.dependsOn === undefined || Array.isArray(entry.dependsOn));
    assert.ok((entry.dependsOn ?? []).every((dependency) => typeof dependency === 'string'));
    return { ref: entry.ref, dependsOn: entry.dependsOn ?? [] };
  });
  return {
    packages,
    document: {
      bomFormat: sbom.bomFormat,
      specVersion: sbom.specVersion,
      version: sbom.version,
      serialNumber: sbom.serialNumber,
      metadata: { component: component(sbom.metadata.component) },
      components: sbom.components.map(component),
      dependencies,
    },
  };
}

export const MIGRATION_ENGINE_CHECKSUM_URL =
  'https://binaries.prisma.sh/all_commits/0edf323efd1d98336f3f0a68684b56f689b900d3/linux-musl-openssl-3.0.x/schema-engine.sha256';

/** Retrieve the mandatory official checksum without redirects or environment mirrors.
 * Unavailable responses are retained as diagnostics and rejected by the gate.
 * The URL is a reviewed literal; no filesystem contents are sent to a server.
 */
export async function readMigrationVendorChecksum(request = fetch) {
  const url = MIGRATION_ENGINE_CHECKSUM_URL;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await request(url, {
      signal: controller.signal,
      redirect: 'error',
      credentials: 'omit',
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      return { url, status: 'unavailable', httpStatus: response.status, verified: false };
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 1024)
        return { url, status: 'unavailable', reason: 'response-too-large', verified: false };
      chunks.push(Buffer.from(chunk));
    }
    // Prisma publishes sha256sum sidecars whose trailing filename can include
    // a relative platform directory. Match its fetch-engine checksum contract:
    // only the first whitespace-delimited token is the SHA-256. The remaining
    // metadata is never interpreted as a path or used for any I/O.
    const [checksum] = Buffer.concat(chunks).toString('utf8').split(/\s+/);
    if (!/^[a-f0-9]{64}$/i.test(checksum))
      return { url, status: 'unavailable', reason: 'malformed-checksum', verified: false };
    return { url, status: 'available', sha256: checksum.toLowerCase(), verified: false };
  } catch {
    return { url, status: 'unavailable', reason: 'request-failed', verified: false };
  } finally {
    clearTimeout(timeout);
  }
}

/** Bind the final engine bytes to both the committed pin and the official checksum. */
export function verifyMigrationVendorChecksum(evidence, actualSha256) {
  assert.equal(evidence?.url, MIGRATION_ENGINE_CHECKSUM_URL, 'Unexpected checksum source');
  assert.equal(evidence.status, 'available', 'Official schema engine checksum is unavailable');
  assert.equal(
    evidence.sha256,
    MIGRATION_RUNTIME_LOCK.prisma.engineSha256,
    'Official schema engine checksum differs from the committed pin',
  );
  assert.equal(
    actualSha256,
    evidence.sha256,
    'Actual migration schema engine differs from the official revision checksum',
  );
  return { ...evidence, verified: true };
}

async function run(partFile, reportFile) {
  assert.ok(partFile && reportFile, '--part and --report are required');
  const part = JSON.parse(readFileSync(partFile, 'utf8'));
  assert.equal(part.source.sha, git('rev-parse', 'HEAD'));
  assert.equal(part.source.tree, git('rev-parse', 'HEAD^{tree}'));
  assert.equal(part.baseImages?.migrationNode, MIGRATION_RUNTIME_LOCK.nodeImage);
  const artifacts = part.artifacts.filter((artifact) => artifact.role === 'migration');
  assert.equal(artifacts.length, 1, 'This gate requires exactly one owner migration artifact');
  const artifact = artifacts[0];
  assert.equal(artifact.reference, `${artifact.repository}@${artifact.digest}`);
  assert.match(artifact.digest, /^sha256:[0-9a-f]{64}$/);
  const directory = mkdtempSync(path.join(tmpdir(), 'cw-migration-scan-'));
  const evidence = {
    schemaVersion: 1,
    sourceSha: part.source.sha,
    sourceTree: part.source.tree,
    target: artifact.id,
    role: 'migration',
    reference: artifact.reference,
    scannerVersion: toolLock.tools.trivy.version,
    accepted: false,
  };
  try {
    const inspected = await command('docker', ['image', 'inspect', artifact.reference], {
      capture: true,
    });
    assert.equal(inspected.code, 0, 'Migration image must first be pulled by its immutable digest');
    const [image] = JSON.parse(inspected.stdout);
    assert.ok(image.RepoDigests.includes(artifact.reference));
    assert.equal(image.Config.Labels['org.opencontainers.image.revision'], part.source.sha);
    assert.equal(image.Config.Labels['io.washgo.release.role'], 'migration');
    assert.equal(image.Config.Labels['io.washgo.release.target'], artifact.id);
    evidence.imageId = image.Id;
    assert.equal(image.Architecture, 'amd64', 'Migration ABI proof requires linux/amd64');
    const probe = await command(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--user',
        '1000:1000',
        '--entrypoint',
        '/usr/local/bin/node',
        artifact.reference,
        '-e',
        MIGRATION_RUNTIME_PROBE,
      ],
      { capture: true, timeoutMs: 30000 },
    );
    if (probe.code !== 0) {
      // This isolated probe has no secret mounts, database credentials or
      // network. Keep its bounded diagnostic, never a raw Trivy secret log.
      evidence.nativeProbeFailure = {
        exitCode: probe.code,
        diagnostic: probe.stderr.trim().slice(-6000),
      };
      assert.fail(
        `Migration native runtime/metadata proof failed (exit ${probe.code}): ${evidence.nativeProbeFailure.diagnostic}`,
      );
    }
    const migrationProof = { ...JSON.parse(probe.stdout.trim()), imageId: image.Id };
    assertMigrationRuntimeProof(migrationProof, image.Id);
    evidence.migrationRuntime = migrationProof;
    evidence.vendorEngineChecksum = await readMigrationVendorChecksum();
    evidence.vendorEngineChecksum = verifyMigrationVendorChecksum(
      evidence.vendorEngineChecksum,
      migrationProof.receipt.schemaEngine.sha256,
    );
    console.log(
      JSON.stringify({ event: 'migration-engine-checksum', ...evidence.vendorEngineChecksum }),
    );
    const output = path.join(directory, 'raw.json');
    const scanned = await command(
      tool('trivy'),
      [
        'image',
        '--scanners',
        'vuln,secret',
        '--format',
        'json',
        '--output',
        output,
        '--exit-code',
        '0',
        '--severity',
        'HIGH,CRITICAL,UNKNOWN',
        '--timeout',
        '10m',
        artifact.reference,
      ],
      { capture: true, timeoutMs: 720000 },
    );
    assert.equal(
      scanned.code,
      0,
      'Migration image scanner failed; incomplete scanning is not acceptance',
    );
    const assessment = assessMigrationScan(
      JSON.parse(readFileSync(output, 'utf8')),
      image.Id,
      migrationProof,
    );
    Object.assign(evidence, assessment);
    const sbomOutput = path.join(directory, 'sbom.json');
    const sbomScan = await command(
      tool('trivy'),
      ['image', '--format', 'cyclonedx', '--output', sbomOutput, '--timeout', '10m', image.Id],
      { capture: true, timeoutMs: 720000 },
    );
    assert.equal(sbomScan.code, 0, 'Migration SBOM generation failed');
    const sbom = assessMigrationSbom(JSON.parse(readFileSync(sbomOutput, 'utf8')));
    const sbomBytes = `${JSON.stringify(sbom.document, null, 2)}\n`;
    const sbomFile = reportFile.replace(/\.json$/, '') + '-sbom.json';
    writeFileSync(sbomFile, sbomBytes);
    evidence.sbom = {
      file: path.basename(sbomFile),
      imageId: image.Id,
      sha256: createHash('sha256').update(sbomBytes).digest('hex'),
      componentCount: sbom.document.components.length,
      packages: sbom.packages,
    };
    assert.equal(assessment.secretCount, 0, 'Migration image contains a secret finding');
    assert.deepEqual(assessment.blocking, [], 'Migration image has blocking vulnerabilities');
    evidence.accepted = true;
  } finally {
    // Persist only redacted inventory/counts, never secret matches or raw scan logs.
    writeFileSync(
      reportFile,
      `${JSON.stringify({ ...evidence, scannedAt: new Date().toISOString() }, null, 2)}\n`,
    );
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const option = (name) => {
    const index = process.argv.indexOf(`--${name}`);
    return index < 0 ? undefined : process.argv[index + 1];
  };
  run(option('part'), option('report')).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
