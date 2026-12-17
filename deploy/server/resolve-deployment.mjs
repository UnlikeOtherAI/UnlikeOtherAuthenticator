import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const repository = 'cadeom/UnlikeOtherAuthenticator';
const releasers = new Set(['JDJ82', 'richsalt']);
const environments = new Map([['delivery', 'dev'], ['main', 'staging']]);

// Keep the decision outside the job with environment secrets. Check again
// after approval and queueing so an older run cannot roll a branch back.
export function resolveDeployment({ event, payload, actor, ref, sha }, api) {
  assert.equal(payload.repository.full_name, repository);
  assert.equal(payload.repository.default_branch, 'main');
  assert.ok(releasers.has(actor), 'Only cadeom release owners may deploy');
  let branch;
  let candidate;
  let environment;
  if (event === 'workflow_run') {
    const run = payload.workflow_run;
    assert.equal(payload.action, 'completed');
    assert.equal(run.event, 'push');
    assert.equal(run.conclusion, 'success');
    assert.equal(run.head_repository.id, payload.repository.id);
    assert.ok(releasers.has(run.actor.login), 'Push requires a cadeom release owner');
    branch = run.head_branch;
    environment = environments.get(branch);
    assert.ok(environment, 'Unexpected deployment branch');
    candidate = run.head_sha;
  } else if (event === 'workflow_dispatch') {
    assert.equal(ref, 'refs/heads/main');
    environment = payload.inputs.environment;
    assert.ok(['dev', 'staging', 'production'].includes(environment));
    branch = environment === 'dev' ? 'delivery' : 'main';
  } else {
    assert.equal(event, 'release');
    assert.equal(payload.action, 'published');
    assert.equal(payload.release.prerelease, false);
    assert.equal(payload.release.draft, false);
    assert.equal(ref, 'refs/tags/' + payload.release.tag_name);
    environment = 'production';
    branch = 'main';
  }

  if (environment === 'production') {
    const tag = event === 'release' ? payload.release.tag_name : payload.inputs.tag;
    assert.ok(tag, 'A published release tag is required');
    const release = api('releases/tags/' + encodeURIComponent(tag));
    assert.equal(release.tag_name, tag);
    assert.equal(release.draft, false);
    assert.equal(release.prerelease, false);
    assert.ok(releasers.has(release.author.login), 'Unexpected release author');
    candidate = api('commits/' + encodeURIComponent('refs/tags/' + tag)).sha;
    if (event === 'release') {
      assert.equal(release.id, payload.release.id);
      assert.equal(candidate, sha);
    }
    assert.match(candidate, /^[0-9a-f]{40}$/);
    const comparison = api('compare/' + candidate + '...main');
    assert.equal(comparison.merge_base_commit.sha, candidate, 'Release must be on main');
  } else {
    const tip = api('branches/' + branch).commit.sha;
    if (event === 'workflow_run') assert.equal(candidate, tip, 'A newer push superseded this run');
    candidate = tip;
  }
  assert.match(candidate, /^[0-9a-f]{40}$/);
  const { workflow_runs: [ci] } = api('actions/workflows/ci.yml/runs?event=push&branch=' + branch +
    '&head_sha=' + candidate + '&per_page=1');
  assert.ok(ci, 'No push CI run for the selected source');
  assert.equal(ci.repository.id, payload.repository.id);
  assert.equal(ci.head_repository.id, payload.repository.id);
  assert.equal(ci.path, '.github/workflows/ci.yml');
  assert.equal(ci.event, 'push');
  assert.equal(ci.head_branch, branch);
  assert.equal(ci.head_sha, candidate);
  assert.equal(ci.conclusion, 'success');
  if (event === 'workflow_run') assert.equal(ci.id, payload.workflow_run.id);
  return { environment, candidate };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const result = resolveDeployment({
    event: env.GITHUB_EVENT_NAME, payload: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')),
    actor: env.GITHUB_ACTOR, ref: env.GITHUB_REF, sha: env.GITHUB_SHA,
  }, path => JSON.parse(execFileSync('gh', ['api', 'repos/' + repository + '/' + path],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })));
  if (process.argv[2] === 'verify') {
    assert.equal(result.environment, env.DEPLOY_ENVIRONMENT);
    assert.equal(result.candidate, env.DEPLOY_SHA);
  } else {
    appendFileSync(env.GITHUB_OUTPUT, 'environment=' + result.environment + '\nsha=' + result.candidate + '\n');
  }
}
