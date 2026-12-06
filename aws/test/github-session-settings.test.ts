import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

function runSessionSettings(args: string[], env: Record<string, string | undefined>) {
  return spawnSync('npx', ['--no-install', 'tsx', 'bin/github-session-settings.ts', ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      ...env,
    },
  });
}

describe('bin/github-session-settings.ts', () => {
  it('outputs plan role ARN and execution role ARN', () => {
    const result = runSessionSettings(['plan'], {
      AWS_ACCOUNT_ID: '111122223333',
      AWS_REGION: 'ap-southeast-2',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([
      'role_arn=arn:aws:iam::111122223333:role/infra-foundation-ap-southeast-2-plan',
      'execution_role=arn:aws:iam::111122223333:role/infra-foundation-execution',
    ]);
  });

  it('outputs apply role ARN without execution role', () => {
    const result = runSessionSettings(['apply'], {
      AWS_ACCOUNT_ID: '111122223333',
      AWS_REGION: 'ap-southeast-2',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([
      'role_arn=arn:aws:iam::111122223333:role/infra-foundation-ap-southeast-2-apply',
    ]);
  });

  it.each([
    ['missing account', ['plan'], { AWS_REGION: 'ap-southeast-2' }],
    ['bad account', ['plan'], { AWS_ACCOUNT_ID: '1234', AWS_REGION: 'ap-southeast-2' }],
    ['bad region', ['plan'], { AWS_ACCOUNT_ID: '111122223333', AWS_REGION: 'not-a-region' }],
    ['bad job', ['destroy'], { AWS_ACCOUNT_ID: '111122223333', AWS_REGION: 'ap-southeast-2' }],
  ])('rejects %s', (_label, args, env) => {
    const result = runSessionSettings(args, env);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
  });
});
