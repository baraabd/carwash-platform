import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** GitHub expression string equality ignores case; publication opt-ins must not. */
export function selectReleaseWorkflow({
  eventName,
  ref,
  dispatchPublish,
  publicationEnabled,
  repository,
  workflowRef,
}) {
  assert.ok(['pull_request', 'push', 'workflow_dispatch'].includes(eventName), 'Unknown event');
  assert.ok(typeof ref === 'string' && ref.startsWith('refs/'), 'Missing source ref');
  const approvedCaller =
    typeof repository === 'string' &&
    /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repository) &&
    workflowRef === `${repository}/.github/workflows/p07-release-artifacts.yml@refs/heads/main`;
  return eventName === 'workflow_dispatch' &&
    ref === 'refs/heads/main' &&
    dispatchPublish === 'true' &&
    publicationEnabled === 'true' &&
    approvedCaller
    ? 'publication'
    : 'rehearsal';
}

/** A reusable-workflow input cannot authorize publication on its own. */
export function authorizeReleaseBuild({ requestedPublish, ...context }) {
  assert.ok(['true', 'false'].includes(requestedPublish), 'Missing or invalid build publish input');
  const mode = selectReleaseWorkflow(context);
  assert.equal(
    requestedPublish === 'true',
    mode === 'publication',
    'Release build request does not match the authorized verification path',
  );
  return { authorized: true, mode };
}

/** A skipped/cancelled selector or selected path cannot satisfy the gate. */
export function requireReleaseWorkflow({ selection, rehearse, publish, ...context }) {
  const mode = selectReleaseWorkflow(context);
  assert.equal(selection, 'success', 'The release-artifact policy selection did not succeed');
  const publication = mode === 'publication';
  const selected = publication ? publish : rehearse;
  const excluded = publication ? rehearse : publish;
  assert.equal(selected, 'success', 'The selected release-artifact path did not succeed');
  assert.equal(excluded, 'skipped', 'An unselected release-artifact path was executed');
  return { accepted: true, mode };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const context = {
      eventName: process.env.GITHUB_EVENT_NAME,
      ref: process.env.GITHUB_REF,
      dispatchPublish: process.env.DISPATCH_PUBLISH,
      publicationEnabled: process.env.RELEASE_PUBLISH_ENABLED,
      repository: process.env.GITHUB_REPOSITORY,
      workflowRef: process.env.GITHUB_WORKFLOW_REF,
    };
    const command = process.argv[2];
    let result;
    if (command === '--select' || command === '--authorize-build') {
      result =
        command === '--select'
          ? { mode: selectReleaseWorkflow(context) }
          : authorizeReleaseBuild({ ...context, requestedPublish: process.env.BUILD_PUBLISH });
      assert.ok(process.env.GITHUB_OUTPUT, 'Missing workflow output file');
      appendFileSync(process.env.GITHUB_OUTPUT, `mode=${result.mode}\n`);
    } else {
      assert.equal(command, undefined, 'Unknown release-workflow command');
      result = requireReleaseWorkflow({
        ...context,
        selection: process.env.SELECTION_RESULT,
        rehearse: process.env.REHEARSAL_RESULT,
        publish: process.env.PUBLISH_RESULT,
      });
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
