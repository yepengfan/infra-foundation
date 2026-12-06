import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hostedZoneContextKey } from '../infra/environment.js';
import { FOUNDATION_STACK_NAME, loadFoundationConfig } from '../infra/foundation-config.js';
import { GITHUB_TRUST_STACK_NAME } from '../infra/github-stack.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CDK_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'cdk');
const TSX_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

const TEST_ACCOUNT = '111122223333';
const TEST_REGION = 'ap-southeast-2';
const TEST_HOSTED_ZONE_ID = 'Z0123456789ABCDEFGH';
const { domainName } = loadFoundationConfig(path.join(REPO_ROOT, 'config', 'foundation.json'));

function makeOfflineAwsEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_PROFILE',
    'AWS_DEFAULT_PROFILE',
    'AWS_ACCOUNT_ID',
    'AWS_REGION',
    'CDK_DEFAULT_ACCOUNT',
    'CDK_DEFAULT_REGION',
    'CDK_CONTEXT_JSON',
  ]) {
    delete env[key];
  }
  return {
    ...env,
    AWS_EC2_METADATA_DISABLED: 'true',
    AWS_CONFIG_FILE: '/dev/null',
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
    ...overrides,
  };
}

function writeCdkProject(workDir: string, entrypoint: string, includeHostedZoneContext: boolean) {
  const cdkConfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'cdk.json'), 'utf8')) as Record<string, unknown>;
  const appPath = path.join(REPO_ROOT, 'bin', entrypoint);
  fs.writeFileSync(
    path.join(workDir, 'cdk.json'),
    JSON.stringify({ ...cdkConfig, app: `${JSON.stringify(TSX_BIN)} ${JSON.stringify(appPath)}` }),
  );
  if (includeHostedZoneContext) {
    fs.writeFileSync(
      path.join(workDir, 'cdk.context.json'),
      JSON.stringify({
        [hostedZoneContextKey(TEST_ACCOUNT, TEST_REGION, domainName)]: {
          Id: `/hostedzone/${TEST_HOSTED_ZONE_ID}`,
          Name: `${domainName}.`,
        },
      }),
    );
  }
}

describe.each([
  { entrypoint: 'infrastructure.ts', stackName: FOUNDATION_STACK_NAME, resourceCount: 16 },
  { entrypoint: 'github.ts', stackName: GITHUB_TRUST_STACK_NAME, resourceCount: 6 },
])('CDK entrypoint $entrypoint', { timeout: 60_000 }, ({ entrypoint, stackName, resourceCount }) => {
  it('synthesizes the stack offline with explicit account, region, and zone context', () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-foundation-synth-'));
    const outDir = path.join(workDir, 'cdk.out');
    try {
      writeCdkProject(workDir, entrypoint, true);
      const result = spawnSync(
        CDK_BIN,
        [
          'synth',
          '--no-lookups',
          '--quiet',
          '--output',
          outDir,
          '-c',
          `account=${TEST_ACCOUNT}`,
          '-c',
          `region=${TEST_REGION}`,
        ],
        { cwd: workDir, encoding: 'utf8', env: makeOfflineAwsEnv() },
      );
      expect(result.status, result.stderr).toBe(0);

      const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8')) as {
        artifacts: Record<string, { type: string; properties?: { terminationProtection?: boolean } }>;
      };
      const stacks = Object.entries(manifest.artifacts).filter(([, artifact]) => artifact.type === 'aws:cloudformation:stack');
      expect(stacks.map(([name]) => name)).toEqual([stackName]);
      expect(manifest.artifacts[stackName]?.properties?.terminationProtection).toBe(true);

      const template = JSON.parse(
        fs.readFileSync(path.join(outDir, `${stackName}.template.json`), 'utf8'),
      ) as { Resources: Record<string, { Type: string }> };
      expect(Object.keys(template.Resources)).toHaveLength(resourceCount);
      expect(fs.statSync(path.join(outDir, `${stackName}.template.json`)).size).toBeLessThan(51_200);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  it.each(([
    ['missing account', {}, true, /Set AWS_ACCOUNT_ID/u],
    [
      'empty AWS_ACCOUNT_ID alongside CDK_DEFAULT_ACCOUNT',
      {
        AWS_ACCOUNT_ID: '',
        AWS_REGION: TEST_REGION,
        CDK_DEFAULT_ACCOUNT: TEST_ACCOUNT,
      },
      true,
      /AWS_ACCOUNT_ID is set but empty/u,
    ],
    [
      'missing hosted-zone context for explicit account',
      {
        AWS_ACCOUNT_ID: TEST_ACCOUNT,
        AWS_REGION: TEST_REGION,
      },
      false,
      /Context lookups have been disabled/u,
    ],
  ] satisfies [string, Record<string, string>, boolean, RegExp][]).filter(
    ([, , hasContext]) => hasContext || entrypoint === 'infrastructure.ts',
  ))('fails closed during synth on %s', (_label, envOverrides, includeHostedZoneContext, expectedError) => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-foundation-fail-'));
    try {
      writeCdkProject(workDir, entrypoint, includeHostedZoneContext);
      const result = spawnSync(
        CDK_BIN,
        ['synth', '--no-lookups', '--quiet', '--output', path.join(workDir, 'cdk.out')],
        { cwd: workDir, encoding: 'utf8', env: makeOfflineAwsEnv(envOverrides) },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(expectedError);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });
});

it('requires an explicit region for GitHub trust even when CDK supplies a default', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-foundation-github-fail-'));
  try {
    writeCdkProject(workDir, 'github.ts', true);
    const result = spawnSync(CDK_BIN, ['synth', '--no-lookups', '--quiet'], {
      cwd: workDir,
      encoding: 'utf8',
      env: makeOfflineAwsEnv({ AWS_ACCOUNT_ID: TEST_ACCOUNT }),
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Set AWS_REGION/u);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}, 60_000);

it('loads and validates an external threshold file through the InfraFoundation CDK entrypoint', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-foundation-budget-'));
  const configPath = path.join(workDir, 'thresholds.json');
  const outDir = path.join(workDir, 'cdk.out');
  try {
    writeCdkProject(workDir, 'infrastructure.ts', true);
    const synthesize = () => spawnSync(
      CDK_BIN, ['synth', '--no-lookups', '--quiet', '--output', outDir],
      {
        cwd: workDir,
        encoding: 'utf8',
        env: makeOfflineAwsEnv({
          AWS_ACCOUNT_ID: TEST_ACCOUNT,
          AWS_REGION: TEST_REGION,
          BUDGET_ALERT_CONFIG_FILE: configPath,
        }),
      },
    );

    fs.writeFileSync(configPath, JSON.stringify({ normalUsd: ['2.25', '3.75'], renewalUsd: ['24.40', '29.95'] }));
    const result = synthesize();
    expect(result.status, result.stderr).toBe(0);
    const template = JSON.parse(fs.readFileSync(path.join(outDir, 'InfraFoundation.template.json'), 'utf8')) as {
      Resources: Record<string, { Type: string; Properties: unknown }>;
    };
    const resources = Object.values(template.Resources);
    expect(resources.find(({ Type }) => Type === 'AWS::Budgets::Budget')?.Properties).toMatchObject({
      Budget: { BudgetLimit: { Amount: 29.95, Unit: 'USD' } },
    });
    expect(resources.find(({ Type }) => Type === 'AWS::Lambda::Function')?.Properties).toMatchObject({
      Environment: { Variables: { NORMAL_THRESHOLDS_CENTS: '225,375', RENEWAL_THRESHOLDS_CENTS: '2440,2995' } },
    });

    fs.writeFileSync(configPath, JSON.stringify({ normalUsd: ['3.75', '2.25'], renewalUsd: ['24.40', '29.95'] }));
    const invalid = synthesize();
    expect(invalid.status).not.toBe(0);
    expect(invalid.stderr).toMatch(/The second threshold must exceed the first/u);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}, 60_000);
