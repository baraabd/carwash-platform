import assert from 'node:assert/strict';
import { trivyFindings } from './policy.mjs';
import { assertLegacyConverterEvidence } from './runtime-hardening.mjs';

// The refreshed vendor runtime fixes the previously assessed libc findings.
// Historical VEX records do not authorize an exclusion for a different build.
// Preserve the full scan and block every active HIGH, CRITICAL or UNKNOWN.
export function assessUnfilteredImageScan(report, architecture, hardening) {
  const findings = trivyFindings(report);
  // A detached proof from a different build, partial paths, a different base or
  // modified package inventory cannot change the unfiltered verdict.
  if (hardening !== undefined) {
    assertLegacyConverterEvidence(hardening, report.Metadata?.ImageID);
    assert.equal(hardening.architecture, architecture);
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
