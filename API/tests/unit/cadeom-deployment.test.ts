import { parseEnv } from '../../src/config/env.js';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

const execute = promisify(execFile);
const root = join(process.cwd(), '..');
const renderer = join(root, 'deploy/server/render-runtime-env.mjs');
const releaseVerifier = join(root, 'deploy/server/release-archive.sh');
const installer = join(root, 'deploy/server/install-trusted-deploy');
const receiver = join(root, 'deploy/server/uoa-deploy');
const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(async (path) => rm(path, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'uoa-cadeom-deploy-'));
  temporaryPaths.push(path);
  return path;
}

function privateJwk(): Record<string, unknown> {
  return {
    ...generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' }),
    kid: 'synthetic-signing-key',
  };
}

function runtimeEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SHARED_SECRET: 'synthetic-shared-secret-with-at-least-32-characters',
    ADMIN_ACCESS_TOKEN_SECRET: 'synthetic-#admin-secret-with-at-least-32-characters',
    CONFIG_SIGNING_PRIVATE_JWK: JSON.stringify(privateJwk()),
    POSTGRES_ROOT_PASSWORD: 'root-/+=@:#password',
    UOA_APP_DB_PASSWORD: "app-/+=@:#'password",
    UOA_ADMIN_DB_PASSWORD: 'admin-/+=@:#password',
    ADMIN_REGISTRATION_ENABLED: 'false',
    ENTERPRISE_SSO_KEYRING: JSON.stringify({ current: 'k1', keys: { k1: Buffer.alloc(32, 7).toString('base64') } }),
    EMAIL_PROVIDER: 'disabled',
    ...overrides,
  };
}

function dotenvQuote(value: string): string {
  return JSON.stringify(value);
}

async function makeCommitArchive(): Promise<{ directory: string; archive: string; commit: string; destination: string }> {
  const directory = await temporaryDirectory();
  const repository = join(directory, 'repo');
  await mkdir(repository);
  await execute('git', ['init', '--quiet', repository]);
  await writeFile(join(repository, 'package.json'), '{"name":"synthetic-release"}\n');
  await execute('git', ['-C', repository, 'add', 'package.json']);
  await execute('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'Synthetic release']);
  const archive = join(directory, 'release.tar.gz');
  await execute('git', ['-C', repository, 'archive', '--format=tar.gz', `--output=${archive}`, 'HEAD']);
  const commit = join(directory, 'release-commit');
  const { stdout } = await execute('git', ['-C', repository, 'cat-file', 'commit', 'HEAD']);
  await writeFile(commit, stdout);
  const destination = join(directory, 'extracted');
  await mkdir(destination);
  return { directory, archive, commit, destination };
}

async function appendArchiveMembers(archive: string, repository: string, members: string[]): Promise<void> {
  const tarPath = archive.replace(/\.gz$/, '');
  await execute('bash', ['-c', 'gzip -dc "$1" > "$2"', '_', archive, tarPath]);
  await execute('tar', ['-rf', tarPath, '-C', repository, ...members]);
  await execute('gzip', ['-f', tarPath]);
}

async function verifyArchive(archive: string, commit: string, destination: string, maxBytes = 536870912) {
  return execute('bash', ['-c', `source "$1"; verify_release_archive "$2" "$3" "$4" "$5"`, '_', releaseVerifier, archive, commit, destination, String(maxBytes)]);
}

describe('cadeom runtime environment rendering', () => {
  it.each(['disabled', 'smtp', 'sendgrid'])('boots with %s and no unused mail settings', async (provider) => {
    const directory = await temporaryDirectory();
    const output = join(directory, 'runtime.env');
    const env = runtimeEnv({
      EMAIL_PROVIDER: provider, EMAIL_FROM: 'mail@example.com', EMAIL_REPLY_TO: '',
      SMTP_HOST: 'mail.example.com', SMTP_PORT: '587', SMTP_SECURE: 'false',
      SMTP_USER: 'user', SMTP_PASSWORD: 'synthetic', SENDGRID_API_KEY: 'synthetic',
    });
    await execute(process.execPath, [renderer, 'https://dev-auth.cadeom.com', output, join(directory, 'db.env')], { env });
    const rendered = await readFile(output, 'utf8');
    const values = Object.fromEntries(rendered.trim().split('\n').map((line) => {
      const index = line.indexOf('=');
      return [line.slice(0, index), JSON.parse(line.slice(index + 1))];
    }));
    expect(parseEnv({ ...values, NODE_ENV: 'production' }).EMAIL_PROVIDER).toBe(provider);
    expect('SMTP_PASSWORD' in values).toBe(provider === 'smtp');
    expect('SENDGRID_API_KEY' in values).toBe(provider === 'sendgrid');
    expect('EMAIL_REPLY_TO' in values).toBe(false);
  });

  it('quotes secrets and URL-encodes database passwords', async () => {
    const directory = await temporaryDirectory();
    const output = join(directory, 'runtime.env');
    const dbOutput = join(directory, 'db.env');
    const env = runtimeEnv();
    await execute(process.execPath, [renderer, 'https://dev-auth.cadeom.com', output, dbOutput], { env });
    const rendered = await readFile(output, 'utf8');
    const dbRendered = await readFile(dbOutput, 'utf8');
    const appPassword = env.UOA_APP_DB_PASSWORD!;
    const adminPassword = env.UOA_ADMIN_DB_PASSWORD!;

    expect(rendered).toContain(`DATABASE_URL=${dotenvQuote(`postgresql://uoa_app_login:${encodeURIComponent(appPassword).replaceAll("'", '%27')}@postgres:5432/uoa?connection_limit=3`)}`);
    expect(rendered).toContain(`DATABASE_ADMIN_URL=${dotenvQuote(`postgresql://uoa_admin_login:${encodeURIComponent(adminPassword).replaceAll("'", '%27')}@postgres:5432/uoa?connection_limit=2`)}`);
    expect(rendered).toContain('TRUST_PROXY="loopback,linklocal"');
    expect(rendered).toContain('ENTERPRISE_SSO_CUSTODY_PROVIDER="local"');
    expect(rendered).toContain(`ENTERPRISE_SSO_KEYRING=${dotenvQuote(env.ENTERPRISE_SSO_KEYRING!)}`);
    expect(rendered).not.toContain('CONFIG_SIGNING_PRIVATE_JWK=');
    expect(rendered).not.toContain('POSTGRES_ROOT_PASSWORD');
    expect(rendered).not.toContain('UOA_APP_DB_PASSWORD');
    expect(rendered).not.toContain('UOA_ADMIN_DB_PASSWORD');
    expect(dbRendered).toContain(`POSTGRES_PASSWORD=${dotenvQuote(env.POSTGRES_ROOT_PASSWORD!)}`);
    expect(dbRendered).toContain(`UOA_APP_DB_PASSWORD=${dotenvQuote(env.UOA_APP_DB_PASSWORD!)}`);
    expect(dbRendered).toContain(`UOA_ADMIN_DB_PASSWORD=${dotenvQuote(env.UOA_ADMIN_DB_PASSWORD!)}`);
    expect(dbRendered).not.toContain('SHARED_SECRET');
    expect(dbRendered).not.toContain('ADMIN_ACCESS_TOKEN_SECRET');
    expect(dbRendered).not.toContain('SMTP_PASSWORD');
  });

  it('rejects dollar-bearing secrets instead of letting Compose alter them', async () => {
    const directory = await temporaryDirectory();
    const output = join(directory, 'runtime.env');
    const failure = await execute(process.execPath, [renderer, 'https://dev-auth.cadeom.com', output, join(directory, 'db.env')], {
      env: runtimeEnv({ SHARED_SECRET: 'synthetic-$secret-with-at-least-32-characters' }),
    }).catch((error: unknown) => error as { stderr: string });

    expect(failure.stderr).toContain("SHARED_SECRET contains '$'");
    expect(failure.stderr).not.toContain('synthetic-$secret-with-at-least-32-characters');
  });

  it('rejects a missing or malformed custody keyring without echoing it', async () => {
    const directory = await temporaryDirectory();
    const secret = 'synthetic-keyring-material-that-must-not-leak';
    const bad = [
      '{not json ' + secret,
      JSON.stringify({ current: 'k1', keys: { k1: secret } }),
      JSON.stringify({ current: 'missing', keys: { k1: Buffer.alloc(32, 1).toString('base64') } }),
      JSON.stringify({ current: 'k1', keys: { k1: Buffer.alloc(16, 1).toString('base64') } }),
      JSON.stringify({ current: 'k1', keys: { k1: Buffer.alloc(32, 1).toString('base64') }, extra: secret }),
    ];
    for (const value of bad) {
      const failure = await execute(process.execPath, [renderer, 'https://dev-auth.cadeom.com', join(directory, 'runtime.env'), join(directory, 'db.env')], {
        env: runtimeEnv({ ENTERPRISE_SSO_KEYRING: value }),
      }).catch((error: unknown) => error as { stderr: string });
      expect(failure.stderr).toContain('ENTERPRISE_SSO_KEYRING must be');
      expect(failure.stderr).not.toContain(secret);
    }
    const env = runtimeEnv();
    delete env.ENTERPRISE_SSO_KEYRING;
    const missing = await execute(process.execPath, [renderer, 'https://dev-auth.cadeom.com', join(directory, 'runtime.env'), join(directory, 'db.env')], { env })
      .catch((error: unknown) => error as { stderr: string });
    expect(missing.stderr).toContain('ENTERPRISE_SSO_KEYRING is missing');
  });

  it('does not echo a malformed signing-key fragment', async () => {
    const directory = await temporaryDirectory();
    const output = join(directory, 'runtime.env');
    const fragment = 'synthetic-private-key-fragment-that-must-not-leak';
    const failure = await execute(process.execPath, [renderer, 'https://dev-auth.cadeom.com', output, join(directory, 'db.env')], {
      env: runtimeEnv({ CONFIG_SIGNING_PRIVATE_JWK: `{"kty":"RSA","d":"${fragment}` }),
    }).catch((error: unknown) => error as { stderr: string });

    expect(failure.stderr).toContain('CONFIG_SIGNING_PRIVATE_JWK must be valid JSON');
    expect(failure.stderr).not.toContain(fragment);
  });
});

describe('cadeom release archive verification', () => {
  it('accepts an archive whose commit object and tree match', async () => {
    const { archive, commit, destination } = await makeCommitArchive();
    await expect(verifyArchive(archive, commit, destination)).resolves.toBeDefined();
    expect(await readFile(join(destination, 'package.json'), 'utf8')).toContain('synthetic-release');
  });

  it('rejects forged commit provenance', async () => {
    const { archive, commit, destination } = await makeCommitArchive();
    await writeFile(commit, `${await readFile(commit, 'utf8')}\nforged`);
    await expect(verifyArchive(archive, commit, destination)).rejects.toMatchObject({
      stderr: expect.stringContaining('does not match its provenance object'),
    });
  });

  it.each(['fifo', 'setuid'])('rejects a %s member before extraction', async (kind) => {
    const { directory, archive, commit, destination } = await makeCommitArchive();
    if (kind === 'fifo') await execute('mkfifo', [join(directory, 'repo', 'unsafe-member')]);
    else {
      await writeFile(join(directory, 'repo', 'unsafe-member'), 'unsafe');
      await chmod(join(directory, 'repo', 'unsafe-member'), 0o4755);
    }
    await appendArchiveMembers(archive, join(directory, 'repo'), ['unsafe-member']);

    await expect(verifyArchive(archive, commit, destination)).rejects.toMatchObject({
      stderr: expect.stringContaining('unsafe member types'),
    });
  });

  it('rejects duplicate paths and excessive content before extraction', async () => {
    const first = await makeCommitArchive();
    await appendArchiveMembers(first.archive, join(first.directory, 'repo'), ['package.json', 'package.json']);
    await expect(verifyArchive(first.archive, first.commit, first.destination)).rejects.toMatchObject({
      stderr: expect.stringContaining('unsafe or duplicate path'),
    });

    const second = await makeCommitArchive();
    await writeFile(join(second.directory, 'repo', 'large-file'), 'x'.repeat(2048));
    await appendArchiveMembers(second.archive, join(second.directory, 'repo'), ['large-file']);
    await expect(verifyArchive(second.archive, second.commit, second.destination, 1000)).rejects.toMatchObject({
      stderr: expect.stringContaining('excessive content'),
    });
  });
});

describe('cadeom API rollback after startup migrations', () => {
  const previous = 'a'.repeat(40);

  async function rollback(label: string, revision = previous) {
    // Exercise the receiver function without running the privileged deployment entry point.
    const script = await readFile(receiver, 'utf8');
    const body = script.match(/^rollback_api\(\) \{[\s\S]*?^\}/m)?.[0];
    if (!body) throw new Error('Missing rollback_api');
    return execute('bash', ['-c', `
      set -Eeuo pipefail
      stack=uoa-staging old_sha="$1" label="$2" UOA_RELEASE_SHA=candidate
      env_backup=api-backup env_file=api-env db_env_backup=db-backup db_env_file=db-env
      compose=(docker compose)
      install() { echo "restore $7 $8"; }
      docker() {
        if [[ "$1 $2" == "image inspect" ]]; then
          [[ "$3" == --format && "$4" == *io.unlikeotherai.uoa.refresh-client-digest* && "$5" == "$stack-api:$old_sha" ]] || return 1
          echo "$label"
          [[ "$label" != inspect-failed ]]
        else
          echo "$UOA_RELEASE_SHA $*"
        fi
      }
      ${body}
      rollback_api
    `, '_', revision, label]);
  }

  it.each(['', 'unknown', 'inspect-failed'])('leaves both environments and the API alone for %j', async label => {
    const result = await rollback(label);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Automatic rollback blocked for uoa-staging');
    expect(result.stderr).toContain('Manual intervention required');
  });

  it('has no target on first deployment', async () => {
    const result = await rollback('sha256-v1', '');
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('No previous API revision');
  });

  it('restores only a digest-aware image and its matching environments', async () => {
    await execute('bash', ['-n', receiver]);
    const dockerfile = await readFile(join(root, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('LABEL io.unlikeotherai.uoa.refresh-client-digest="sha256-v1"');
    const result = await rollback('sha256-v1');
    expect(result.stdout.trim().split('\n')).toEqual([
      'restore api-backup api-env', 'restore db-backup db-env',
      `${previous} compose up -d --no-deps --force-recreate api`,
    ]);
  });
});

describe('cadeom forced-command installer', () => {
  it('validates exactly one key before writes and root-owns SSH authority', async () => {
    const script = await readFile(installer, 'utf8');
    await expect(execute('bash', ['-n', installer])).resolves.toBeDefined();
    expect(script.indexOf('mapfile -t public_key_lines')).toBeLessThan(script.indexOf('install -d -o root -g root -m 755 /etc/uoa'));
    expect(script).toContain('The public key file must contain exactly one Ed25519 key.');
    expect(script).toContain('chown "root:$deploy_user" "/home/$deploy_user/.ssh/authorized_keys"');
    expect(script).toContain('chmod 640 "/home/$deploy_user/.ssh/authorized_keys"');
    expect(script).toContain('install -d -o root -g "$deploy_user" -m 750 "/home/$deploy_user/.ssh"');
    expect(script).toContain('printf \'%s\\n\' "${public_key_lines[0]}"');
  });
});
