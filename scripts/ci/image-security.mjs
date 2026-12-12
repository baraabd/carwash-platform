import assert from 'node:assert/strict';
import { trivyFindings } from './policy.mjs';
import { assertNativeRuntimeProof } from './runtime-hardening.mjs';

// The musl rootfs removes glibc as a component. Historical glibc VEX records
// cannot authorize an exclusion in this image or a different build.
// Preserve the full scan and block every active HIGH, CRITICAL or UNKNOWN.
export function assessUnfilteredImageScan(report, architecture, hardening) {
  const findings = trivyFindings(report);
  // A detached proof from a different build, partial paths, a different base or
  // modified package inventory cannot change the unfiltered verdict.
  if (hardening !== undefined) {
    assertNativeRuntimeProof(hardening, report.Metadata?.ImageID);
    assert.equal(hardening.architecture, architecture);
    assert.equal(report.ArtifactType, 'container_image');
    assert.equal(report.Metadata.OS?.Family, hardening.receipt.distribution.id);
    assert.equal(report.Metadata.OS?.Name, hardening.receipt.distribution.version);
  }
  const secretCount = report.Results.reduce((sum, result) => {
    assert.ok(result.Secrets === undefined || Array.isArray(result.Secrets));
    return sum + (result.Secrets?.length ?? 0);
  }, 0);
  return {
    findings,
    secretCount,
    unreviewedBlocking: findings.filter((finding) => finding.blocking),
    reviewedFindingCount: 0,
  };
}
