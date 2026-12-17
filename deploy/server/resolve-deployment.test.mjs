import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDeployment } from './resolve-deployment.mjs';

const source = 'a'.repeat(40);
const other = 'b'.repeat(40);
const repository = { id: 1, full_name: 'cadeom/UnlikeOtherAuthenticator', default_branch: 'main' };
const owner = 'richsalt';

function fixture(branch = 'delivery') {
  const ci = {
    id: 81, path: '.github/workflows/ci.yml', repository, head_repository: repository,
    head_sha: source, head_branch: branch, conclusion: 'success', event: 'push', actor: { login: owner },
  };
  const release = { tag_name: 'v1.0', draft: false, prerelease: false, author: { login: owner }, id: 45 };
  const push = { event: 'workflow_run', actor: owner, ref: 'refs/heads/main', sha: other,
    payload: { action: 'completed', repository, workflow_run: structuredClone(ci) } };
  const published = { event: 'release', actor: owner, ref: 'refs/tags/v1.0', sha: source,
    payload: { action: 'published', repository, release: structuredClone(release) } };
  const manual = environment => ({ event: 'workflow_dispatch', actor: 'JDJ82', ref: 'refs/heads/main',
    payload: { repository, inputs: { environment, tag: 'v1.0' } } });
  const routes = {
    ['branches/' + branch]: { commit: { sha: source } },
    'releases/tags/v1.0': release,
    'commits/refs%2Ftags%2Fv1.0': { sha: source },
    ['compare/' + source + '...main']: { merge_base_commit: { sha: source } },
    ['actions/workflows/ci.yml/runs?event=push&branch=' + branch + '&head_sha=' + source + '&per_page=1']:
      { workflow_runs: [ci] },
  };
  const api = path => {
    assert.ok(Object.hasOwn(routes, path), 'Unexpected API request ' + path);
    return routes[path];
  };
  return { push, published, manual, api, routes, ci, release };
}

for (const [branch, environment] of [['delivery', 'dev'], ['main', 'staging']]) {
  test(branch + ' deploys its successful push SHA, independent of the workflow SHA', () => {
    const { push, manual, api } = fixture(branch);
    assert.deepEqual(resolveDeployment(push, api), { environment, candidate: source });
    assert.deepEqual(resolveDeployment(manual(environment), api), { environment, candidate: source });
  });
}

test('only a published release of a verified main commit reaches production', () => {
  const { published, manual, api } = fixture('main');
  assert.deepEqual(resolveDeployment(published, api), { environment: 'production', candidate: source });
  assert.deepEqual(resolveDeployment(manual('production'), api), { environment: 'production', candidate: source });
});

test('rejects PRs, forks, stale pushes, other branches and unauthorised actors', () => {
  for (const changes of [
    { event: 'pull_request' }, { conclusion: 'failure' }, { head_repository: { id: 2 } },
    { head_sha: other }, { head_branch: 'release' }, { actor: { login: 'outsider' } }, { id: 82 },
  ]) {
    const { push, api } = fixture();
    Object.assign(push.payload.workflow_run, changes);
    assert.throws(() => resolveDeployment(push, api));
  }
  const { push, api, manual } = fixture();
  assert.throws(() => resolveDeployment({ ...push, actor: 'outsider' }, api));
  assert.throws(() => resolveDeployment({ ...manual('dev'), ref: 'refs/heads/delivery' }, api));
  assert.throws(() => resolveDeployment(manual('live'), api));
});

test('rechecks the CI identity and exact branch tip after queueing', () => {
  for (const changes of [
    { path: '.github/workflows/other.yml' }, { event: 'pull_request' }, { head_branch: 'main' },
    { conclusion: 'failure' }, { head_repository: { id: 2 } }, { head_sha: other },
  ]) {
    const { ci, push, api } = fixture();
    Object.assign(ci, changes);
    assert.throws(() => resolveDeployment(push, api));
  }
  const { push, api, routes } = fixture();
  routes['branches/delivery'].commit.sha = other;
  assert.throws(() => resolveDeployment(push, api), /superseded/);
});

test('rejects drafts, prereleases, moved tags and releases outside main', () => {
  for (const changes of [{ draft: true }, { prerelease: true }, { author: { login: 'outsider' } }]) {
    const { published, release, api, manual } = fixture('main');
    Object.assign(release, changes);
    assert.throws(() => resolveDeployment(published, api));
    assert.throws(() => resolveDeployment(manual('production'), api));
  }
  const { api, published, routes } = fixture('main');
  assert.throws(() => resolveDeployment({ ...published, sha: other }, api));
  routes['compare/' + source + '...main'].merge_base_commit.sha = other;
  assert.throws(() => resolveDeployment(published, api), /on main/);
});
