import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  authorizeReleaseBuild,
  requireReleaseWorkflow,
  selectReleaseWorkflow,
} from '../../../scripts/production/E/governance/release-workflow-gate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const approvedPublication = {
  eventName: 'workflow_dispatch',
  ref: 'refs/heads/main',
  dispatchPublish: 'true',
  publicationEnabled: 'true',
  repository: 'baraabd/carwash-platform',
  workflowRef:
    'baraabd/carwash-platform/.github/workflows/p07-release-artifacts.yml@refs/heads/main',
};

test('ordinary PR, push and default manual runs require the complete rehearsal', () => {
  for (const eventName of ['pull_request', 'push', 'workflow_dispatch']) {
    for (const ref of ['refs/heads/main', 'refs/heads/develop', 'refs/pull/149/merge']) {
      assert.equal(selectReleaseWorkflow({ eventName, ref }), 'rehearsal');
      assert.deepEqual(
        requireReleaseWorkflow({
          eventName,
          ref,
          selection: 'success',
          rehearse: 'success',
          publish: 'skipped',
        }),
        { accepted: true, mode: 'rehearsal' },
      );
    }
  }
});

test('even both opt-ins cannot publish on automatic events, other branches or another caller', () => {
  for (const change of [
    { eventName: 'push' },
    { eventName: 'pull_request' },
    { ref: 'refs/heads/develop' },
    { ref: 'refs/heads/release' },
    { ref: 'refs/tags/v1' },
    { workflowRef: undefined },
    { workflowRef: 'baraabd/carwash-platform/.github/workflows/other.yml@refs/heads/main' },
    {
      workflowRef:
        'baraabd/carwash-platform/.github/workflows/p07-release-build.yml@refs/heads/main',
    },
    {
      workflowRef:
        'baraabd/carwash-platform/.github/workflows/p07-release-artifacts.yml@refs/heads/develop',
    },
    {
      workflowRef: 'another/repository/.github/workflows/p07-release-artifacts.yml@refs/heads/main',
    },
    { repository: undefined },
    { repository: 'another/repository' },
  ]) {
    const context = { ...approvedPublication, ...change };
    assert.equal(selectReleaseWorkflow(context), 'rehearsal', JSON.stringify(change));
    assert.throws(() => authorizeReleaseBuild({ ...context, requestedPublish: 'true' }));
    assert.deepEqual(authorizeReleaseBuild({ ...context, requestedPublish: 'false' }), {
      authorized: true,
      mode: 'rehearsal',
    });
  }
});

test('both publication opt-ins require the exact lowercase string true', () => {
  for (const key of ['dispatchPublish', 'publicationEnabled']) {
    for (const value of [
      undefined,
      null,
      '',
      'false',
      'TRUE',
      'True',
      '1',
      ' true',
      'true\n',
      true,
      1,
    ]) {
      const context = { ...approvedPublication, [key]: value };
      assert.equal(selectReleaseWorkflow(context), 'rehearsal', `${key}: ${String(value)}`);
      assert.throws(() => authorizeReleaseBuild({ ...context, requestedPublish: 'true' }));
    }
  }
  assert.equal(selectReleaseWorkflow(approvedPublication), 'publication');
  assert.deepEqual(authorizeReleaseBuild({ ...approvedPublication, requestedPublish: 'true' }), {
    authorized: true,
    mode: 'publication',
  });
  assert.throws(() => authorizeReleaseBuild({ ...approvedPublication, requestedPublish: 'false' }));
  for (const requestedPublish of [undefined, '', true, 'TRUE', '1'])
    assert.throws(() => authorizeReleaseBuild({ ...approvedPublication, requestedPublish }));
});

test('missing, skipped, failed or cancelled selector or required work never turns the gate green', () => {
  for (const publication of [false, true]) {
    const success = {
      ...approvedPublication,
      dispatchPublish: publication ? 'true' : 'false',
      selection: 'success',
      rehearse: publication ? 'skipped' : 'success',
      publish: publication ? 'success' : 'skipped',
    };
    assert.deepEqual(requireReleaseWorkflow(success), {
      accepted: true,
      mode: publication ? 'publication' : 'rehearsal',
    });
    for (const state of [undefined, 'skipped', 'failure', 'cancelled', 'neutral', 'pending']) {
      assert.throws(() => requireReleaseWorkflow({ ...success, selection: state }));
      assert.throws(() =>
        requireReleaseWorkflow({ ...success, [publication ? 'publish' : 'rehearse']: state }),
      );
    }
    for (const state of [undefined, 'success', 'failure', 'cancelled', 'neutral', 'pending'])
      assert.throws(() =>
        requireReleaseWorkflow({ ...success, [publication ? 'rehearse' : 'publish']: state }),
      );
  }
  for (const eventName of [undefined, 'workflow_call', 'schedule', 'pull_request_target'])
    assert.throws(() => selectReleaseWorkflow({ ...approvedPublication, eventName }));
  for (const ref of [undefined, '', 'main'])
    assert.throws(() => selectReleaseWorkflow({ ...approvedPublication, ref }));
});

test('workflow CLI emits only authorized modes and refuses publish input bypass before outputs', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cw-release-policy-'));
  const output = path.join(directory, 'output');
  const script = path.join(root, 'scripts/production/E/governance/release-workflow-gate.mjs');
  const run = (command, overrides = {}) => {
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [script, ...(command ? [command] : [])], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: approvedPublication.eventName,
        GITHUB_REF: approvedPublication.ref,
        GITHUB_REPOSITORY: approvedPublication.repository,
        GITHUB_WORKFLOW_REF: approvedPublication.workflowRef,
        DISPATCH_PUBLISH: 'true',
        RELEASE_PUBLISH_ENABLED: 'true',
        BUILD_PUBLISH: 'true',
        SELECTION_RESULT: 'success',
        REHEARSAL_RESULT: 'skipped',
        PUBLISH_RESULT: 'success',
        GITHUB_OUTPUT: output,
        ...overrides,
      },
    });
    return { ...result, output: readFileSync(output, 'utf8') };
  };
  try {
    for (const command of ['--select', '--authorize-build']) {
      const result = run(command);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.output, 'mode=publication\n');
      assert.equal(JSON.parse(result.stdout).mode, 'publication');
    }
    for (const overrides of [
      { GITHUB_EVENT_NAME: 'push' },
      { GITHUB_EVENT_NAME: 'pull_request' },
      { DISPATCH_PUBLISH: '' },
      { RELEASE_PUBLISH_ENABLED: '' },
      { RELEASE_PUBLISH_ENABLED: 'TRUE' },
      { GITHUB_REF: 'refs/heads/develop' },
      {
        GITHUB_WORKFLOW_REF: 'baraabd/carwash-platform/.github/workflows/other.yml@refs/heads/main',
      },
    ]) {
      const selection = run('--select', overrides);
      assert.equal(selection.status, 0, selection.stderr);
      assert.equal(selection.output, 'mode=rehearsal\n');
      const denied = run('--authorize-build', overrides);
      assert.equal(denied.status, 1);
      assert.equal(denied.output, '', 'Unauthorized reuse must emit no build mode');
      assert.equal(denied.stdout, '');
      const gate = run(undefined, overrides);
      assert.equal(gate.status, 1, 'Publication cannot satisfy an ordinary rehearsal run');
      const rehearsal = run('--authorize-build', { ...overrides, BUILD_PUBLISH: 'false' });
      assert.equal(rehearsal.status, 0, rehearsal.stderr);
      assert.equal(rehearsal.output, 'mode=rehearsal\n');
    }
    assert.equal(run().status, 0);
    assert.equal(run(undefined, { SELECTION_RESULT: 'skipped' }).status, 1);
    assert.equal(run('--unknown').status, 1);
    assert.equal(run('--select', { GITHUB_OUTPUT: '' }).status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('workflow wiring defaults to rehearsal and independently guards reusable registry operations', () => {
  const caller = readFileSync(
    path.join(root, '.github/workflows/p07-release-artifacts.yml'),
    'utf8',
  );
  assert.match(
    caller,
    /workflow_dispatch:\n {4}inputs:\n {6}publish:[\s\S]*?type: boolean\n {8}required: false\n {8}default: false/,
  );
  const jobs = caller.split('\njobs:')[1];
  const policy = jobs.split('\n  rehearse:')[0];
  assert.match(policy, /release-workflow-gate\.mjs --select/);
  assert.doesNotMatch(policy, /:\s*write/);
  assert.match(
    caller,
    /rehearse:\n {4}needs: policy\n {4}if: \$\{\{ needs\.policy\.outputs\.mode == 'rehearsal' \}\}/,
  );
  assert.match(
    caller,
    /publish:\n {4}needs: policy\n {4}if: \$\{\{ needs\.policy\.outputs\.mode == 'publication' \}\}/,
  );
  assert.match(caller, /if: always\(\)\n {4}needs: \[policy, rehearse, publish\]/);
  assert.match(caller, /SELECTION_RESULT: \$\{\{ needs\.policy\.result \}\}/);
  const build = readFileSync(path.join(root, '.github/workflows/p07-release-build.yml'), 'utf8');
  for (const source of [policy, caller.split('\n  gate:')[1], build.split('\n  build:')[0]]) {
    assert.match(source, /DISPATCH_PUBLISH: \$\{\{ github\.event\.inputs\.publish \}\}/);
    assert.match(source, /RELEASE_PUBLISH_ENABLED: \$\{\{ vars\.CW_RELEASE_PUBLISH_ENABLED \}\}/);
  }
  assert.match(build, /mode: \$\{\{ steps\.authorization\.outputs\.mode \}\}/);
  assert.match(build, /BUILD_PUBLISH: \$\{\{ inputs\.publish \}\}/);
  assert.ok(
    build.indexOf('release-workflow-gate.mjs --authorize-build') <
      build.indexOf('name: Catalog runtime targets'),
  );
  assert.match(build, /build:\n {4}needs: plan/);
  assert.match(build, /assemble:\n {4}needs: \[plan, build\]/);
  assert.doesNotMatch(build, /(?:if|REGISTRY):[^\n]*inputs\.publish/);
  for (const step of build.split(/\n {6}- /).slice(1)) {
    if (/uses: (?:docker\/login-action|actions\/attest-build-provenance)@/.test(step))
      assert.match(step, /if: \$\{\{ needs\.plan\.outputs\.mode == 'publication'/);
  }
  assert.match(
    build,
    /REGISTRY: \$\{\{ needs\.plan\.outputs\.mode == 'publication' && format\('ghcr\.io\/\{0\}', github\.repository_owner\) \|\| 'localhost:5000\/baraabd' \}\}/,
  );
  for (const required of [
    'build-release.mjs build',
    'verify-release.mjs --part',
    'scan-migration-image.mjs',
    'rehearse-migration-job.mjs',
    'build-release.mjs assemble',
  ])
    assert.ok(build.includes(required), `Full rehearsal retains ${required}`);
});

test('artifact and recovery rehearsals run on every main/develop PR and use the actual head', () => {
  for (const name of ['p07-release-artifacts.yml', 'p07-recovery-drill.yml']) {
    const source = readFileSync(path.join(root, '.github/workflows', name), 'utf8');
    const header = source.split('\njobs:')[0];
    assert.match(header, /pull_request:\n {4}branches: \[main, develop\]/);
    assert.doesNotMatch(header, /paths(?:-ignore)?:/);
    assert.match(
      source,
      /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/,
    );
  }
  const build = readFileSync(path.join(root, '.github/workflows/p07-release-build.yml'), 'utf8');
  const checkouts = build.split(/uses: actions\/checkout@[a-f0-9]{40}/).slice(1);
  assert.equal(checkouts.length, 3);
  for (const checkout of checkouts)
    assert.match(
      checkout.split(/\n {6}- /)[0],
      /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/,
    );
});
