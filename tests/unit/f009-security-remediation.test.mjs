import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(
  new URL('../../.github/workflows/f009-foundation.yml', import.meta.url),
  'utf8',
);
const codeqlConfig = readFileSync(
  new URL('../../.github/codeql/f009-codeql-config.yml', import.meta.url),
  'utf8',
);
const imageRunner = readFileSync(new URL('../../scripts/ci/image.mjs', import.meta.url), 'utf8');
const policy = readFileSync(new URL('../../scripts/ci/policy.mjs', import.meta.url), 'utf8');
const identityAcceptance = readFileSync(
  new URL('../../scripts/acceptance-identity.mjs', import.meta.url),
  'utf8',
);
const toolLock = JSON.parse(
  readFileSync(new URL('../../scripts/ci/tools.lock.json', import.meta.url), 'utf8'),
);
const rootDockerfile = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
const vex = JSON.parse(
  readFileSync(new URL('../../security/vex/CVE-2026-97399.openvex.json', import.meta.url), 'utf8'),
);

test('F009 CodeQL excludes only immutable approved HTML authorities', () => {
  assert.match(workflow, /config-file: \.\/\.github\/codeql\/f009-codeql-config\.yml/);
  const ignored = [...codeqlConfig.matchAll(/^ {2}- (.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(ignored, [
    'design/reference/approved/washgo-payments-interactive.html',
    'design/reference/approved/washgo-technician-interactive.html',
    'design/reference/approved/washgo-admin-prototype.html',
    'apps/customer-web/prototype/index.html',
  ]);
  assert.ok(ignored.every((path) => !path.includes('*')));
  assert.ok(
    ignored.every(
      (path) =>
        path.startsWith('design/reference/approved/') ||
        path === 'apps/customer-web/prototype/index.html',
    ),
  );
  assert.doesNotMatch(codeqlConfig, /services\/|packages\/|scripts\/|tests\//);
});

test('F009 VEX is single-CVE, package-and-architecture scoped and justified', () => {
  assert.equal(vex.statements.length, 1);
  const [statement] = vex.statements;
  assert.equal(statement.vulnerability.name, 'CVE-2026-97399');
  assert.deepEqual(statement.products, [{ '@id': 'pkg:deb/debian/libc6?arch=amd64' }]);
  assert.equal(statement.status, 'not_affected');
  assert.equal(statement.justification, 'vulnerable_code_not_present');
  assert.match(statement.impact_statement, /Power8/);
  assert.match(statement.impact_statement, /amd64/);
});

test('F009 keeps UNKNOWN blocking and retires historical runtime VEX after replacing glibc', () => {
  assert.match(policy, /\['HIGH', 'CRITICAL', 'UNKNOWN'\]\.includes\(v\.Severity\)/);
  assert.doesNotMatch(imageRunner, /ignore-unfixed|\.trivyignore/);
  const architectureGuard = imageRunner.indexOf(
    "assert.equal(\n          architecture,\n          'amd64'",
  );
  assert.ok(architectureGuard >= 0, 'Missing amd64 applicability guard');
  assert.doesNotMatch(imageRunner, /'--vex'/);
  assert.match(
    imageRunner,
    /Unreviewed HIGH\/CRITICAL\/UNKNOWN vulnerability must remain blocking/,
  );
});

test('F009 Redis ACL acceptance distinguishes a generated machine credential from user passwords', () => {
  assert.match(identityAcceptance, /redisAclSecret: randomBytes\(32\)\.toString\('base64url'\)/);
  assert.match(
    identityAcceptance,
    /createHash\('sha256'\)\.update\(credentials\.redisAclSecret\)\.digest\('hex'\)/,
  );
  assert.doesNotMatch(identityAcceptance, /passwords\.redis/);
});

test('F009 runtime replaces glibc with a pinned minimal musl rootfs and does not suppress vulnerabilities', () => {
  const nativeLock = JSON.parse(
    readFileSync(new URL('../../scripts/ci/native-runtime.lock.json', import.meta.url), 'utf8'),
  );
  assert.equal(toolLock.runtime.image, `docker.io/library/node@${nativeLock.source.indexDigest}`);
  assert.equal(toolLock.nativeLibraries.image, toolLock.runtime.image);
  assert.equal(nativeLock.node.version, '24.24.0');
  assert.ok(nativeLock.profiles.runtime.packages.includes('musl'));
  assert.ok(
    !nativeLock.profiles.runtime.packages.some((name) =>
      /glibc|libc6|gcompat|libssl|libcrypto|busybox|apk-tools/.test(name),
    ),
  );
  assert.match(rootDockerfile, /^FROM scratch AS runner$/m);
  assert.match(rootDockerfile, /COPY --from=native_rootfs \/runtime-rootfs \//);
  assert.match(rootDockerfile, /native-rootfs\.mjs.*native-runtime\.lock\.json/);
  assert.doesNotMatch(
    rootDockerfile,
    /distroless|gcompat|COPY --from=builder \/usr\/local\/bin\/node/,
  );
  assert.doesNotMatch(rootDockerfile, /ignore-unfixed|trivyignore/);
});
