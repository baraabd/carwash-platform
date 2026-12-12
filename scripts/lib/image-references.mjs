import assert from 'node:assert/strict';

const DEFAULT_OFFICIAL_LIBRARY_MIRRORS = ['public.ecr.aws/docker/library'];

function truthy(value) {
  if (value === undefined || value === null || value === '') return false;
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase());
}

function configuredMirrors() {
  return (process.env.CW_OFFICIAL_IMAGE_MIRRORS ?? DEFAULT_OFFICIAL_LIBRARY_MIRRORS.join(','))
    .split(',')
    .map((value) => value.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function shouldPreferMirror() {
  if (process.env.CW_PREFER_OFFICIAL_IMAGE_MIRROR !== undefined) {
    return truthy(process.env.CW_PREFER_OFFICIAL_IMAGE_MIRROR);
  }
  return truthy(process.env.CI);
}

function officialLibraryReference(reference) {
  if (typeof reference !== 'string') return null;
  const normalized = reference.startsWith('docker.io/library/')
    ? reference.slice('docker.io/library/'.length)
    : reference;
  const withoutDigest = normalized.split('@')[0];
  if (withoutDigest.includes('/')) return null;
  const name = withoutDigest.replace(/:[^:]+$/, '');
  return /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(name) ? normalized : null;
}

export function isOfficialLibraryImage(reference) {
  return officialLibraryReference(reference) !== null;
}

export function officialImagePullCandidates(reference) {
  const official = officialLibraryReference(reference);
  if (official === null) return [reference];

  const mirrored = configuredMirrors().map((mirror) => `${mirror}/${official}`);
  const ordered = shouldPreferMirror() ? [...mirrored, reference] : [reference, ...mirrored];
  return [...new Set(ordered)];
}

function successful(result) {
  return result?.code === 0 && (result.outcome === undefined || result.outcome === 'exited');
}

function summarizeFailure({ image, result }) {
  const status = `code=${result?.code ?? 'unknown'} outcome=${result?.outcome ?? 'exited'}`;
  const detail = String(result?.stderr || result?.stdout || '')
    .trim()
    .slice(-1000);
  return `${image} (${status})${detail ? `: ${detail}` : ''}`;
}

function imageRepository(reference) {
  return reference
    .split('@')[0]
    .replace(/:[^:/]+$/, '')
    .replace(/^docker\.io\/(?:library\/)?/, '')
    .replace(/^library\//, '');
}

async function assertPulledDigest(image, digest, docker, options) {
  const inspected = await docker(['image', 'inspect', '--format', '{{json .RepoDigests}}', image], {
    ...options,
    capture: true,
  });
  assert.ok(successful(inspected), `Cannot verify pulled immutable image: ${image}`);
  const references = JSON.parse(inspected.stdout);
  assert.ok(Array.isArray(references), `Invalid pulled digest inventory: ${image}`);
  assert.ok(
    references.some(
      (reference) =>
        typeof reference === 'string' &&
        /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(reference) &&
        reference.endsWith(`@${digest}`) &&
        imageRepository(reference) === imageRepository(image),
    ),
    `Pulled image digest does not match pinned reference: ${image}`,
  );
}

export async function pullImageWithMirrors(reference, docker, options = {}) {
  const failures = [];
  const quiet = options.quiet ?? false;
  const tagCanonical = options.tagCanonical ?? true;
  const candidates = officialImagePullCandidates(reference);
  const digest = reference.includes('@') ? reference.slice(reference.indexOf('@') + 1) : null;
  if (digest !== null) assert.match(digest, /^sha256:[a-f0-9]{64}$/, 'Invalid pinned image digest');

  for (const image of candidates) {
    const result = await docker(['pull', ...(quiet ? ['--quiet'] : []), image], options);
    if (!successful(result)) {
      failures.push({ image, result });
      continue;
    }

    // A successful pull must expose the requested immutable identity locally.
    // Content mismatches stop here; they never trigger a mutable tag lookup.
    if (digest !== null) await assertPulledDigest(image, digest, docker, options);

    if (image !== reference && tagCanonical && !reference.includes('@')) {
      const tagged = await docker(['tag', image, reference], options);
      if (!successful(tagged)) {
        failures.push({ image: `${image} -> ${reference}`, result: tagged });
        continue;
      }
    }

    return {
      reference,
      pullReference: image,
      mirrored: image !== reference,
      result,
    };
  }

  const result = failures.at(-1)?.result;
  const error = new Error(
    `IMAGE_PULL_FAILED: ${reference}\n${failures.map(summarizeFailure).join('\n')}`,
  );
  error.result = result;
  throw error;
}

/** Resolve once, then acquire the same immutable image through official mirrors. */
export async function pullPinnedOfficialImage(tag, docker) {
  assert.match(tag, /^[a-z0-9][a-z0-9._-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
  const failures = [];
  for (const candidate of officialImagePullCandidates(tag)) {
    const result = await docker(
      ['buildx', 'imagetools', 'inspect', candidate, '--format', '{{json .Manifest}}'],
      { capture: true, timeoutMs: 300_000 },
    );
    if (!successful(result)) {
      failures.push(`${candidate}: ${String(result.stderr ?? '').slice(-1000)}`);
      continue;
    }
    const { digest } = JSON.parse(result.stdout);
    assert.match(digest, /^sha256:[0-9a-f]{64}$/, `Invalid digest for ${candidate}`);
    const reference = `${tag.replace(/:[^:]+$/, '')}@${digest}`;
    const pulled = await pullImageWithMirrors(reference, docker, {
      capture: true,
      timeoutMs: 300_000,
      tagCanonical: false,
    });
    return pulled.pullReference;
  }
  throw new Error(`Cannot resolve ${tag} to a digest:\n${failures.join('\n')}`);
}
