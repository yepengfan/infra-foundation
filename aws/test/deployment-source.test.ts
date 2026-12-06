import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../.github/scripts/deployment-source.sh', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'platform-deployment-source-'));
const origin = join(scratch, 'origin');
const checkout = join(scratch, 'checkout');
let base: string;
let aws: string;
let gcp: string;
let mixed: string;
let docs: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commit(...paths: string[]) {
  for (const path of paths) writeFileSync(join(origin, path), path);
  git(origin, 'add', '.');
  git(origin, 'commit', '-m', paths.join(', '));
  return git(origin, 'rev-parse', 'HEAD');
}

beforeAll(() => {
  mkdirSync(origin);
  mkdirSync(join(origin, 'aws'));
  mkdirSync(join(origin, 'gcp'));
  git(origin, 'init', '--initial-branch=main', '--template=');
  git(origin, 'config', 'user.name', 'Fixture');
  git(origin, 'config', 'user.email', 'fixture@example.test');
  git(origin, 'config', 'commit.gpgsign', 'false');
  base = commit('README.md');
  aws = commit('aws/resource.ts');
  git(scratch, 'clone', '--depth=1', `file://${origin}`, checkout);
  gcp = commit('gcp/main.tf');
  mixed = commit('aws/second.ts', 'gcp/second.tf');
  docs = commit('aws/README.md', 'gcp/README.md');
  writeFileSync(join(scratch, 'gh'), `#!/usr/bin/env bash
case "$2" in
  */git/ref/heads/main) printf '%s\\n' "$MAIN_SHA" ;;
  */actions/workflows/deploy-aws.yml/runs\\?*) printf '%s\\n' "$LATEST_AWS" ;;
  */actions/workflows/deploy-gcp.yml/runs\\?*) printf '%s\\n' "$LATEST_GCP" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
});

afterAll(() => rmSync(scratch, { force: true, recursive: true }));

function run(mode: 'current' | 'scope', platform: 'aws' | 'gcp', source: string, overrides: Record<string, string> = {}) {
  const output = join(scratch, 'github-output');
  writeFileSync(output, '');
  const result = spawnSync('bash', [script, mode, platform], {
    cwd: mode === 'scope' ? origin : checkout,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${scratch}:${process.env.PATH}`,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REPOSITORY: 'fixture/platform',
      GITHUB_RUN_ID: '1',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: '/dev/null',
      SOURCE_SHA: source,
      MAIN_SHA: source,
      LATEST_AWS: `1\t1\t${source}`,
      LATEST_GCP: `1\t1\t${source}`,
      ...overrides,
    },
  });
  return { ...result, output: readFileSync(output, 'utf8') };
}

describe('deployment source gates against actual Git revisions', () => {
  it.each(['aws', 'gcp'] as const)('classifies exact push ranges and manual %s recovery', platform => {
    expect(run('scope', platform, aws, { BEFORE_SHA: base })).toMatchObject({ status: 0, output: `deploy=${platform === 'aws'}\n` });
    expect(run('scope', platform, gcp, { BEFORE_SHA: aws })).toMatchObject({ status: 0, output: `deploy=${platform === 'gcp'}\n` });
    expect(run('scope', platform, mixed, { BEFORE_SHA: gcp })).toMatchObject({ status: 0, output: 'deploy=true\n' });
    expect(run('scope', platform, docs, { BEFORE_SHA: mixed })).toMatchObject({ status: 0, output: 'deploy=false\n' });
    expect(run('scope', platform, docs, { GITHUB_EVENT_NAME: 'workflow_dispatch' })).toMatchObject({ status: 0, output: 'deploy=true\n' });
  });

  it.each(['aws', 'gcp'] as const)('preserves a %s plan across docs and fences a superseded approval', platform => {
    expect(run('current', platform, mixed, { MAIN_SHA: docs }).status).toBe(0);
    const stale = run('current', platform, aws, { MAIN_SHA: mixed });
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain('inputs differ');

    const newer = `2\t1\t${mixed}`;
    const current = `1\t1\t${mixed}`;
    const plans = platform === 'aws' ? { LATEST_AWS: newer, LATEST_GCP: current } : { LATEST_AWS: current, LATEST_GCP: newer };
    expect(run('current', platform, mixed, plans).stderr).toContain('superseded');
    expect(run('current', platform === 'aws' ? 'gcp' : 'aws', mixed, plans).status).toBe(0);
    const rerun = { [platform === 'aws' ? 'LATEST_AWS' : 'LATEST_GCP']: `1\t2\t${mixed}` };
    expect(run('current', platform, mixed, rerun).stderr).toContain('superseded');
  });

  it('keeps an AWS approval valid after GCP-only changes to main', () => {
    expect(run('current', 'aws', aws, { MAIN_SHA: gcp }).status).toBe(0);
    expect(run('current', 'gcp', aws, { MAIN_SHA: gcp }).stderr).toContain('inputs differ');
  });
});
