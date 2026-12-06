import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

  it.each([['plan', 'PlanRole', 'production-plan'], ['apply', 'ApplyRole', 'production']])(
    'uses the budget bootstrap role and immutable OIDC subject for %s', (job, logicalId, environment) => {
      const { Resources } = JSON.parse(readFileSync(new URL('../config/budget-deployment.json', import.meta.url), 'utf8'));
      const { repositorySubject } = JSON.parse(readFileSync(new URL('../config/github.json', import.meta.url), 'utf8'));
      const role = Resources[logicalId].Properties;
      expect(role.AssumeRolePolicyDocument.Statement[0]).toMatchObject({
        Action: 'sts:AssumeRoleWithWebIdentity',
        Condition: { StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': `${repositorySubject}:environment:${environment}`,
        } },
      });
      const arn = (id: string) => `arn:aws:iam::111122223333:role/${
        Resources[id].Properties.RoleName['Fn::Sub'].replace('${AWS::Region}', 'ap-southeast-2')}`;
      const result = runSessionSettings([job], {
        AWS_ACCOUNT_ID: '111122223333', AWS_REGION: 'ap-southeast-2', DEPLOY_TARGET: 'budget',
      });
      expect(result.status, result.stderr).toBe(0);
      const expected = [`role_arn=${arn(logicalId)}`];
      if (job === 'plan') expected.push(`execution_role=${arn('ExecutionRole')}`);
      expect(result.stdout.trim().split('\n')).toEqual(expected);
    },
  );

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
