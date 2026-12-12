import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isOfficialLibraryImage,
  officialImagePullCandidates,
  pullImageWithMirrors,
} from '../../scripts/lib/image-references.mjs';

async function withEnv(values, fn) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('official image mirrors prefer Docker Hub locally and a mirror in CI', async () => {
  await withEnv(
    {
      CI: undefined,
      CW_PREFER_OFFICIAL_IMAGE_MIRROR: undefined,
      CW_OFFICIAL_IMAGE_MIRRORS: undefined,
    },
    async () => {
      assert.deepEqual(officialImagePullCandidates('postgres:16.10-alpine'), [
        'postgres:16.10-alpine',
        'public.ecr.aws/docker/library/postgres:16.10-alpine',
      ]);
    },
  );

  await withEnv({ CI: 'true', CW_PREFER_OFFICIAL_IMAGE_MIRROR: undefined }, async () => {
    assert.deepEqual(officialImagePullCandidates('node:24.24.0-alpine3.25'), [
      'public.ecr.aws/docker/library/node:24.24.0-alpine3.25',
      'node:24.24.0-alpine3.25',
    ]);
  });
});

test('non-official images are never remapped to the official library mirror', () => {
  assert.equal(isOfficialLibraryImage('gcr.io/distroless/base-nossl-debian13@sha256:abc'), false);
  assert.deepEqual(
    officialImagePullCandidates(
      'chrislusf/seaweedfs@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d',
    ),
    ['chrislusf/seaweedfs@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d'],
  );
});

test('mirror pulls are tagged back to the canonical image name', async () => {
  await withEnv({ CI: 'true', CW_PREFER_OFFICIAL_IMAGE_MIRROR: undefined }, async () => {
    const calls = [];
    const result = await pullImageWithMirrors('postgres:16.10-alpine', async (args) => {
      calls.push(args);
      return { code: 0, outcome: 'exited', stdout: '', stderr: '' };
    });

    assert.equal(result.pullReference, 'public.ecr.aws/docker/library/postgres:16.10-alpine');
    assert.deepEqual(calls, [
      ['pull', 'public.ecr.aws/docker/library/postgres:16.10-alpine'],
      ['tag', 'public.ecr.aws/docker/library/postgres:16.10-alpine', 'postgres:16.10-alpine'],
    ]);
  });
});

const digest = `sha256:${'a'.repeat(64)}`;
const mirror = 'public.ecr.aws/docker/library';
const canonical = `docker.io/library/node@${digest}`;
const mirrored = `${mirror}/node@${digest}`;
const mirrorEnv = {
  CW_PREFER_OFFICIAL_IMAGE_MIRROR: 'true',
  CW_OFFICIAL_IMAGE_MIRRORS: mirror,
};
const ok = (stdout = '') => ({ code: 0, outcome: 'exited', stdout, stderr: '' });

test('only explicit Docker Hub library references gain canonical mirror normalization', async () => {
  await withEnv(mirrorEnv, async () => {
    for (const suffix of [':24.24.0-alpine3.25', `@${digest}`]) {
      const reference = `docker.io/library/node${suffix}`;
      assert.equal(isOfficialLibraryImage(reference), true);
      assert.deepEqual(officialImagePullCandidates(reference), [
        `${mirror}/node${suffix}`,
        reference,
      ]);
    }
    for (const reference of [
      `docker.io/user/node@${digest}`,
      `docker.io/library.evil/node@${digest}`,
      `docker.io/library/node/other@${digest}`,
      `docker.io/node@${digest}`,
      `registry-1.docker.io/library/node@${digest}`,
      `example.com/library/node@${digest}`,
    ]) {
      assert.equal(isOfficialLibraryImage(reference), false);
      assert.deepEqual(officialImagePullCandidates(reference), [reference]);
    }
  });
});

test('immutable canonical pulls verify the acquired mirror digest without tag resolution', async () => {
  await withEnv(mirrorEnv, async () => {
    const calls = [];
    const result = await pullImageWithMirrors(canonical, async (args) => {
      calls.push(args);
      return args[0] === 'image' ? ok(JSON.stringify([mirrored])) : ok();
    });
    assert.equal(result.reference, canonical);
    assert.equal(result.pullReference, mirrored);
    assert.deepEqual(calls, [
      ['pull', mirrored],
      ['image', 'inspect', '--format', '{{json .RepoDigests}}', mirrored],
    ]);
  });
});

test('immutable mirror rate limits retain the exact digest when falling back to Docker Hub', async () => {
  await withEnv(mirrorEnv, async () => {
    const calls = [];
    const result = await pullImageWithMirrors(canonical, async (args) => {
      calls.push(args);
      if (args[0] === 'image') return ok(JSON.stringify([`node@${digest}`]));
      return args[1] === mirrored
        ? { code: 1, outcome: 'exited', stdout: '', stderr: 'toomanyrequests' }
        : ok();
    });
    assert.equal(result.pullReference, canonical);
    assert.deepEqual(calls, [
      ['pull', mirrored],
      ['pull', canonical],
      ['image', 'inspect', '--format', '{{json .RepoDigests}}', canonical],
    ]);
  });
});

for (const [name, inventory] of [
  ['different content digest', [`${mirror}/node@sha256:${'b'.repeat(64)}`]],
  ['same digest in an unrelated repository', [`${mirror}/unrelated@${digest}`]],
  ['ambiguous digest reference', [`${mirror}/node@${digest}@${digest}`]],
  ['missing digest identity', []],
  ['non-array inventory', { digest }],
]) {
  test(`immutable mirror pull rejects ${name} without trying another identity`, async () => {
    await withEnv(mirrorEnv, async () => {
      const calls = [];
      await assert.rejects(
        pullImageWithMirrors(canonical, async (args) => {
          calls.push(args);
          return args[0] === 'image' ? ok(JSON.stringify(inventory)) : ok();
        }),
        /pulled digest inventory|Pulled image digest does not match/,
      );
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0], ['pull', mirrored]);
      assert.equal(calls[1][0], 'image');
    });
  });
}

test('immutable pulls reject malformed digest inputs before any registry request', async () => {
  const calls = [];
  await assert.rejects(
    pullImageWithMirrors('docker.io/library/node@sha256:invalid', async (args) => {
      calls.push(args);
      return ok();
    }),
    /Invalid pinned image digest/,
  );
  assert.deepEqual(calls, []);
});

test('an unverifiable local immutable image remains a failure after successful acquisition', async () => {
  await withEnv(mirrorEnv, async () => {
    await assert.rejects(
      pullImageWithMirrors(canonical, async (args) =>
        args[0] === 'image' ? { code: 1, stdout: '', stderr: 'inspection failed' } : ok(),
      ),
      /Cannot verify pulled immutable image/,
    );
  });
});
