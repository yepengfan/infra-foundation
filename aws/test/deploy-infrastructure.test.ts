import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const source = 'a'.repeat(40);
const account = '111122223333';
const region = 'ap-southeast-2';
const zone = 'Z0123456789ABCDEFGH';
const stack = 'InfraFoundation';
const trustStack = 'InfraFoundationGitHubTrust';
const staleTrustTemplate = {
  Resources: { PlanRole: { Type: 'AWS::IAM::Role' } },
  Outputs: { HostedZoneId: { Value: zone } },
};
const trustTemplate = {
  ...staleTrustTemplate,
  Resources: { ...staleTrustTemplate.Resources, DeploymentBucket: { Type: 'AWS::S3::Bucket' } },
};
const legacyTrustTemplate = {
  ...trustTemplate,
  Resources: {
    ...trustTemplate.Resources,
    PlanRole: { Type: 'AWS::IAM::Role', Properties: { AssumeRolePolicyDocument: 'legacy subjects' } },
  },
};

const arn = (operation: string) =>
  `arn:aws:cloudformation:${region}:${account}:changeSet/infra-foundation-${operation}-456-1/test-id`;
const change = { Action: 'Modify', LogicalResourceId: 'Mail', ResourceType: 'AWS::Route53::RecordSet', Replacement: 'False' };
const template = {
  Parameters: { DomainRenewalMonth: { Default: '10' }, BudgetAlertEmail: { NoEcho: true } },
  Resources: { Mail: { Type: 'AWS::Route53::RecordSet', Properties: { HostedZoneId: zone } }, Evaluator: { Type: 'AWS::Lambda::Function', Properties: {
    Code: { S3ObjectVersion: 'test-version' },
    Environment: { Variables: { NORMAL_THRESHOLDS_CENTS: '225,375', RENEWAL_THRESHOLDS_CENTS: '2440,2995' } },
  } } },
};
const budgetChange = { ...change, LogicalResourceId: 'Evaluator', ResourceType: 'AWS::Lambda::Function' };
const email = 'private-recipient@example.com';

const cli = `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const tool = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync('fixture.json', 'utf8'));
const stack = '${stack}';
const value = (flag) => args[args.indexOf(flag) + 1];
const json = (value) => console.log(JSON.stringify(value));
fs.appendFileSync('calls', JSON.stringify({ tool, args }) + '\\n');

switch (tool) {
  case 'npm':
    json({ key: process.env.BUDGET_ASSET_KEY, version: process.env.BUDGET_ASSET_VERSION });
    break;
  case 'npx':
    if (fixture.trustSynthFailed) {
      console.error('private synthesis diagnostics: ${zone}');
      process.exit(1);
    }
    fs.copyFileSync(args.includes('legacyEnvironmentTrust=true') ? 'legacy-trust-template.json' : 'trust-template.json',
      path.join(value('--output'), '${trustStack}.template.json'));
    break;
  case 'git':
    if (args[0] === 'diff') process.exitCode = fixture.samePlatformInputs ? 0 : 1;
    else if (args[0] === 'rev-parse') console.log(fixture.head ?? process.env.SOURCE_SHA);
    break;
  case 'gh': {
    const endpoint = args[1];
    if (endpoint.endsWith('/git/ref/heads/main')) {
      console.log(fixture.main ?? process.env.SOURCE_SHA);
    } else if (endpoint.includes('/actions/workflows/deploy-aws.yml/runs?')) {
      console.log([fixture.latestRun ?? process.env.GITHUB_RUN_ID,
        process.env.GITHUB_RUN_ATTEMPT, process.env.SOURCE_SHA].join(String.fromCharCode(9)));
    } else if (fixture.missingEnvironment && endpoint.endsWith('/' + fixture.missingEnvironment)) {
      process.exitCode = 1;
    } else if (endpoint.includes('/deployment-branch-policies?')) {
      json({
        total_count: 1,
        branch_policies: [{ name: fixture.policyName ?? 'main', type: 'branch' }],
      });
    } else {
      json({
        can_admins_bypass: fixture.adminBypass ?? false,
        deployment_branch_policy: { custom_branch_policies: true },
        protection_rules: [{ type: 'required_reviewers', reviewers:
          (fixture.reviewers ?? ['yepengfan']).map((login) => ({ type: 'User', reviewer: { login } }))
        }],
      });
    }
    break;
  }
  case 'aws':
    if (args[0] === 's3api' && value('--key') === 'locks/infra-foundation') {
      const etag = '"' + 'a'.repeat(32) + '"';
      if (args[1] === 'put-object' && value('--if-none-match') === '*') {
        if (fs.existsSync('deployment-lock')) {
          console.error('(PreconditionFailed)');
          process.exit(1);
        }
        fs.writeFileSync('deployment-lock', etag, { flag: 'wx' });
        console.log(etag);
      } else if (args[1] === 'delete-object' && value('--if-match') === fs.readFileSync('deployment-lock', 'utf8')) {
        fs.unlinkSync('deployment-lock');
      } else process.exitCode = 1;
      break;
    }
    switch (args[1]) {
      case 'put-object': {
        const body = value('--body');
        if (execFileSync('unzip', ['-Z1', body], { encoding: 'utf8' }).trim() !== 'index.mjs') {
          process.exit(1);
        }
        const hash = createHash('sha256').update(fs.readFileSync(body));
        if (value('--bucket') !== 'infra-foundation-assets-${account}-${region}' ||
            value('--expected-bucket-owner') !== '${account}' || value('--if-none-match') !== '*' ||
            value('--key') !== 'lambda/' + hash.copy().digest('hex') + '.zip' ||
            hash.digest('base64') !== value('--checksum-sha256')) process.exit(1);
        fs.writeFileSync('asset.json', JSON.stringify({ key: value('--key'), checksum: value('--checksum-sha256') }));
        break;
      }
      case 'head-object': {
        const asset = JSON.parse(fs.readFileSync('asset.json', 'utf8'));
        if (value('--bucket') !== 'infra-foundation-assets-${account}-${region}' ||
            asset.key !== value('--key') || value('--checksum-mode') !== 'ENABLED' ||
            value('--expected-bucket-owner') !== '${account}') process.exit(1);
        json({ ChecksumSHA256: fixture.invalidChecksum ? 'wrong' : asset.checksum, VersionId: fixture.version ?? 'test-version' });
        break;
      }
      case 'describe-stacks':
        if (value('--stack-name') === '${trustStack}') {
          console.log(fixture.zone ?? '${zone}');
        } else if (args.includes('--query')) {
          console.log(fixture.protected ?? 'True');
        } else if (fixture.stackStatus === 'ABSENT') {
          console.error('(ValidationError): Stack with id ' + stack + ' does not exist');
          process.exitCode = 1;
        } else {
          json({ Stacks: [{ StackStatus: fixture.stackStatus ?? 'UPDATE_COMPLETE', Parameters: fixture.hasRecipient
            ? [{ ParameterKey: 'BudgetAlertEmail', ParameterValue: '****' }] : [] }] });
        }
        break;
      case 'create-change-set':
        if (fixture.createChangeSetFailed) process.exit(1);
        const parameters = value('--parameters').slice(7);
        if ((fs.statSync(parameters).mode & 0o777) !== 0o600) process.exit(1);
        fs.copyFileSync(parameters, 'submitted-parameters.json');
        console.log('arn:aws:cloudformation:${region}:${account}:changeSet/' + value('--change-set-name') + '/test-id');
        break;
      case 'describe-change-set': {
        const operation = ['ABSENT', 'REVIEW_IN_PROGRESS'].includes(fixture.stackStatus) ? 'create' : 'update';
        json({
          Status: 'CREATE_COMPLETE',
          ExecutionStatus: 'AVAILABLE',
          Description: 'repo=123 sha=${source} run=' + process.env.GITHUB_RUN_ID + ' operation=' + operation,
          StackId: 'arn:aws:cloudformation:${region}:${account}:stack/' + stack + '/test-id',
          ChangeSetId: value('--change-set-name'),
          Changes: [{ ResourceChange: { ...(fixture.budgetChange ? ${JSON.stringify(budgetChange)} : ${JSON.stringify(change)}),
            Action: operation === 'create' ? 'Add' : 'Modify' } }],
          Parameters: [{ ParameterKey: 'DomainRenewalMonth', ParameterValue: fixture.month ?? '10' },
            { ParameterKey: 'BudgetAlertEmail', ParameterValue: '${email}' }],
          ...fixture.changeSet,
        });
        break;
      }
      case 'get-template': {
        const isTrust = value('--stack-name') === '${trustStack}';
        if (isTrust && fixture.trustReadFailed) {
          console.error('private AWS diagnostics: ${account}');
          process.exit(1);
        }
        const native = isTrust
          ? (fixture.trustTemplate ?? ${JSON.stringify(trustTemplate)})
          : (fixture.nativeTemplate ?? ${JSON.stringify(template)});
        json(isTrust && fixture.trustObject ? native : JSON.stringify(native));
        break;
      }
      case 'wait':
        process.exitCode = (args[2] === 'change-set-create-complete' && fixture.waitFailed) ? 1 : 0;
        break;
      case 'update-termination-protection':
        if (fixture.terminationProtectionFailed) process.exit(1);
        console.log(JSON.stringify({ StackId: 'arn:aws:cloudformation:${region}:${account}:stack/${stack}/test-id' }));
        break;
      case 'execute-change-set':
        if (fixture.executeError) {
          console.error(fixture.executeError);
          process.exit(1);
        }
        break;
      default:
        process.exitCode = 99;
    }
    break;
}
`;

type Call = { tool: string; args: string[] };
let workdir: string;

beforeEach(() => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'foundation-deploy-test-'));
  fs.writeFileSync(path.join(workdir, 'fixture.json'), '{}');
  fs.mkdirSync(path.join(workdir, 'cdk.out'));
  fs.mkdirSync(path.join(workdir, 'config'));
  fs.copyFileSync(path.join(root, 'config/foundation.json'), path.join(workdir, 'config/foundation.json'));
  fs.writeFileSync(path.join(workdir, 'cdk.out', `${stack}.template.json`), JSON.stringify(template));
  fs.writeFileSync(path.join(workdir, 'trust-template.json'), JSON.stringify(trustTemplate));
  fs.writeFileSync(path.join(workdir, 'legacy-trust-template.json'), JSON.stringify(legacyTrustTemplate));
  for (const command of ['aws', 'gh', 'git', 'npx']) {
    fs.writeFileSync(path.join(workdir, command), cli, { mode: 0o700 });
  }
  fs.writeFileSync(path.join(workdir, 'sleep'), '#!/usr/bin/env bash\nrm deployment-lock\n', { mode: 0o700 });
});

afterEach(() => fs.rmSync(workdir, { recursive: true, force: true }));

function configure(overrides: Record<string, unknown>) {
  fs.writeFileSync(path.join(workdir, 'fixture.json'), JSON.stringify(overrides));
}

function calls() {
  const log = path.join(workdir, 'calls');
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Call) : [];
}

function run(script: string, args: string[] = [], overrides: Record<string, string> = {}, cwd = workdir) {
  const result = spawnSync('bash', [path.join(root, 'bin', script), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: `${workdir}:${process.env.PATH}`,
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: '/dev/null',
      AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
      AWS_ACCOUNT_ID: account,
      AWS_REGION: region,
      BUDGET_ALERT_EMAIL: email,
      EXECUTION_ROLE: `arn:aws:iam::${account}:role/infra-foundation-execution`,
      SOURCE_SHA: source,
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'yepengfan/infra-foundation',
      GITHUB_REPOSITORY_OWNER: 'yepengfan',
      GITHUB_REPOSITORY_ID: '123',
      GITHUB_RUN_ID: '456',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_OUTPUT: path.join(workdir, 'output'),
      GITHUB_STEP_SUMMARY: path.join(workdir, 'summary'),
      ...overrides,
    },
  });
  expect(result.error).toBeUndefined();
  return result;
}

const read = (name: string) => fs.readFileSync(path.join(workdir, name), 'utf8');
const plan = () => run('plan-infrastructure.sh', ['plan.json']);
const apply = (digest: string) => run('apply-infrastructure.sh', ['plan.json'], { PLAN_DIGEST: digest });

function assertSafeOutput(content: string) {
  expect(content).not.toContain(account);
  expect(content).not.toContain(zone);
}

function planDigest() {
  return createHash('sha256').update(read('plan.json')).digest('hex');
}

describe('check-deployment-source', { timeout: 20_000 }, () => {
  it.each(['', 'aws-'])('checks and emits only the selected pair (%s)', prefix => {
    configure({ missingEnvironment: prefix ? 'production-plan' : 'aws-production-plan' });
    const result = run('check-deployment-gate.sh', ['--emit-environments'], { AWS_DEPLOYMENT_ENVIRONMENT_PREFIX: prefix });
    expect(result.status, result.stderr).toBe(0);
    expect(read('output')).toBe(`plan_environment=${prefix}production-plan\napply_environment=${prefix}production\n`);
    expect(calls().filter(({ tool, args }) => tool === 'gh' && args[1]?.includes('/environments/'))
      .map(({ args }) => args[1]?.split('/environments/')[1])).toEqual([
      `${prefix}production-plan`, `${prefix}production-plan/deployment-branch-policies?per_page=100`,
      `${prefix}production`, `${prefix}production/deployment-branch-policies?per_page=100`,
    ]);
    expect(calls().some(({ tool }) => tool === 'aws')).toBe(false);
  });

  it.each([
    { missingEnvironment: 'aws-production-plan' },
    { missingEnvironment: 'aws-production' },
    { policyName: '*' },
    { reviewers: ['yepengfan', 'another-reviewer'] },
    { adminBypass: true },
  ])('rejects unsafe prefixed settings before selecting an environment (%o)', fixture => {
    configure(fixture);
    const result = run('check-deployment-gate.sh', ['--emit-environments'], { AWS_DEPLOYMENT_ENVIRONMENT_PREFIX: 'aws-' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('aws-production-plan and aws-production');
    expect(fs.existsSync(path.join(workdir, 'output'))).toBe(false);
    expect(calls().some(({ tool }) => tool === 'aws')).toBe(false);
  });

  it.each([
    { main: 'b'.repeat(40) },
    { head: 'b'.repeat(40) },
    { missingEnvironment: 'production-plan' },
    { missingEnvironment: 'production' },
    { policyName: '*' },
    { reviewers: ['yepengfan', 'another-reviewer'] },
    { adminBypass: true },
  ])('rejects unsafe deployment settings before contacting AWS (%o)', (fixture) => {
    configure(fixture);
    expect(run('check-deployment-gate.sh').status).not.toBe(0);
    expect(calls().some(({ tool }) => tool === 'aws')).toBe(false);
  });
});

describe('check-deployment-trust', { timeout: 30_000 }, () => {
  it.each([
    ['', trustTemplate, 'match'],
    ['', legacyTrustTemplate, 'match'],
    ['aws-', trustTemplate, 'match'],
    ['aws-', legacyTrustTemplate, 'stale'],
    ['', staleTrustTemplate, 'stale'],
    ['aws-', staleTrustTemplate, 'stale'],
  ] as const)('checks the exact deployed trust for prefix %s with template %j', (prefix, deployedTemplate, status) => {
    configure({ trustTemplate: deployedTemplate });
    const env = { AWS_DEPLOYMENT_ENVIRONMENT_PREFIX: prefix, VALIDATE_RUN_ID: '789' };
    const result = run('check-foundation.sh', ['preflight'], env);
    expect(result.status, result.stderr).toBe(0);
    expect(read('output')).toBe(`trust_status=${status}\n`);
    expect(run('check-foundation.sh', [], env).status).toBe(status === 'match' ? 0 : 1);
    const fallback = calls().some(({ tool, args }) => tool === 'npx' && args.includes('legacyEnvironmentTrust=true'));
    expect(fallback).toBe(prefix === '' && deployedTemplate !== trustTemplate);
  });

  it('resolves context through the trust stack and compares the deployed IAM template', () => {
    const result = run('resolve-hosted-zone-context.sh');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(`::add-mask::${zone}`);
    expect(JSON.parse(read('cdk.context.json'))).toEqual({
      [`hosted-zone:account=${account}:domainName=yepengfan.com:region=${region}`]:
        { Id: `/hostedzone/${zone}`, Name: 'yepengfan.com.' },
    });
    expect(run('check-foundation.sh').status).toBe(0);

    configure({ trustTemplate: staleTrustTemplate });
    const mismatch = run('check-foundation.sh');
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr).toContain('Apply the IAM foundation');
    assertSafeOutput(mismatch.stderr);
  });

  it.each([false, true])('passes a matching template from AWS as a string or object (%s)', (trustObject) => {
    configure({ trustObject });
    const result = run('check-foundation.sh', ['preflight']);
    expect(result.status, result.stderr).toBe(0);
    expect(read('output')).toBe('trust_status=match\n');
    expect(read('summary')).toContain('matches the reviewed revision');
    expect(calls().filter(({ tool }) => tool === 'aws').map(({ args }) => args[1])).toEqual(['get-template']);
  });

  it('skips the deployment when the deployed trust stack has the pre-budget template', () => {
    configure({ trustTemplate: staleTrustTemplate });
    const result = run('check-foundation.sh', ['preflight'], { VALIDATE_RUN_ID: '789' });
    expect(result.status, result.stderr).toBe(0);
    expect(read('output')).toBe('trust_status=stale\n');
    const summary = read('summary');
    const repo = 'https://github.com/yepengfan/infra-foundation';
    expect(summary).toContain('Deployment skipped');
    expect(summary).toContain('InfraFoundationGitHubTrust-template');
    expect(summary).toContain(`${repo}/actions/runs/789#artifacts`);
    expect(summary).toContain(`${repo}/blob/${source}/aws/docs/github-actions.md#update-the-trust-stack-in-the-aws-console`);
    expect(summary).toContain(`${repo}/actions/runs/456`);
    expect(summary).toContain(`${repo}/actions/workflows/deploy-aws.yml`);
    assertSafeOutput(summary + result.stdout + result.stderr);
    expect(calls().filter(({ tool }) => tool === 'aws').map(({ args }) => args[1])).toEqual(['get-template']);
  });

  it.each([
    [{ trustReadFailed: true }, 'Could not read the deployed IAM foundation'],
    [{ trustSynthFailed: true }, 'Could not synthesize the expected IAM foundation'],
    [{ trustTemplate: 'not a JSON template' }, 'Could not compare'],
    [{ trustTemplate: { Resources: {} } }, 'Could not compare'],
  ])('fails preflight on uncertainty (%o)', (fixture, message) => {
    configure(fixture);
    const result = run('check-foundation.sh', ['preflight'], { VALIDATE_RUN_ID: '789' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(fs.existsSync(path.join(workdir, 'output'))).toBe(false);
    expect(read('summary')).toContain(message);
    assertSafeOutput(read('summary'));
    assertSafeOutput(result.stdout + result.stderr);
  });

  it('fails on missing hosted-zone output without printing the AWS response', () => {
    configure({ zone: 'None' });
    const result = run('resolve-hosted-zone-context.sh');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('HostedZoneId output');
    expect(fs.existsSync(path.join(workdir, 'cdk.context.json'))).toBe(false);
  });
});

describe('CloudFormation plan and apply', { timeout: 30_000 }, () => {
  it.each([
    { createChangeSetFailed: true },
    { waitFailed: true, changeSet: { Status: 'CREATE_IN_PROGRESS' } },
  ])('releases the lock after an unsuccessful change-set plan (%o)', fixture => {
    configure(fixture);
    expect(plan().status).toBe(1);
    expect(fs.existsSync(path.join(workdir, 'deployment-lock'))).toBe(false);
  });

  it.each([
    [{ terminationProtectionFailed: true }, false],
    [{ executeError: 'An error occurred (InvalidChangeSetStatus) when calling the ExecuteChangeSet operation: invalid' }, false],
    [{ executeError: 'An error occurred (Throttling) when calling the ExecuteChangeSet operation: rate exceeded' }, false],
    [{ executeError: 'aws: [ERROR]: An error occurred (Throttling) when calling the ExecuteChangeSet operation (reached max retries: 0): Fixture rate exceeded' }, false],
    [{ executeError: '{"Code":"Throttling","Message":"Fixture rate exceeded"}' }, false],
    [{ executeError: 'An error occurred (ValidationError) when calling the ExecuteChangeSet operation: stack is updating' }, false],
    [{ executeError: 'An error occurred (Throttling) when calling the ExecuteChangeSet operation (reached max retries: 1): uncertain' }, true],
    [{ executeError: 'Connection closed before a response was received' }, true],
  ] as const)('retains the lock only when apply could have reached CloudFormation (%o)', (fixture, retained) => {
    expect(plan().status).toBe(0);
    configure(fixture);
    expect(apply(planDigest()).status).toBe(1);
    expect(fs.existsSync(path.join(workdir, 'deployment-lock'))).toBe(retained);
  });

  it('plans and applies newer B while A waits and makes A inert', () => {
    expect(plan().status).toBe(0);
    const aDigest = planDigest();
    fs.renameSync(path.join(workdir, 'plan.json'), path.join(workdir, 'a.json'));
    expect(fs.existsSync(path.join(workdir, 'deployment-lock'))).toBe(false);
    const newer = { GITHUB_RUN_ID: '457' };
    expect(run('plan-infrastructure.sh', ['plan.json'], newer).status).toBe(0);
    expect(run('apply-infrastructure.sh', ['plan.json'], { ...newer, PLAN_DIGEST: planDigest() }).status).toBe(0);
    configure({ latestRun: '457' });
    expect(run('apply-infrastructure.sh', ['a.json'], { PLAN_DIGEST: aDigest }).stderr).toContain('superseded');
    const mutations = calls().filter(({ args }) => args[1] === 'execute-change-set');
    expect(mutations).toHaveLength(1);
    expect(mutations[0]?.args.join(' ')).toContain('infra-foundation-update-457-1/');
  });

  it('waits for the executing apply to release the lock before inspecting stack state', () => {
    fs.writeFileSync(path.join(workdir, 'deployment-lock'), 'previous apply');
    expect(plan().status).toBe(0);
    const awsCalls = calls().filter(({ tool }) => tool === 'aws').map(({ args }) => args[1]);
    expect(awsCalls.slice(0, 3)).toEqual(['put-object', 'put-object', 'describe-stacks']);
    expect(awsCalls.at(-1)).toBe('delete-object');
  });

  it('requires a new plan when a prior execution invalidates the approved change set', () => {
    expect(plan().status).toBe(0);
    fs.writeFileSync(path.join(workdir, 'deployment-lock'), 'previous apply');
    configure({ changeSet: { ExecutionStatus: 'OBSOLETE' } });
    const result = apply(planDigest());
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('reviewed change set is no longer available');
    expect(calls().some(({ args }) => args[1] === 'execute-change-set')).toBe(false);
    expect(fs.existsSync(path.join(workdir, 'deployment-lock'))).toBe(false);
  });

  it.each([
    ['create', 'ABSENT', 'Add'],
    ['update', 'UPDATE_COMPLETE', 'Modify'],
  ])('plans %s and executes only the approved ARN', (operation, stackStatus, action) => {
    configure({ stackStatus });
    const planned = plan();
    expect(planned.status, planned.stderr).toBe(0);
    expect(read('output')).toContain(`plan_digest=${planDigest()}`);
    expect(read('output')).toContain('has_changes=true');
    const summary = read('summary');
    expect(summary).toContain(`| ${action} | Mail | AWS::Route53::RecordSet | False |`);
    const recoveryUrl = `https://github.com/yepengfan/infra-foundation/blob/${source}/aws/docs/recovery.md`;
    expect(summary.split('\n').filter((line) => line.startsWith('> '))).toEqual(operation === 'create'
      ? [`> **CREATE:** Leave existing DNS records in place. [Post-deploy checks and recovery](${recoveryUrl})`]
      : []);
    expect(calls().map(({ args }) => args[1])).not.toContain('execute-change-set');
    assertSafeOutput(read('summary') + read('plan.json') + planned.stdout + planned.stderr);

    const applied = apply(planDigest());
    expect(applied.status, applied.stderr).toBe(0);
    expect(calls().filter(({ args }) => args[1] === 'execute-change-set')).toEqual([
      { tool: 'aws', args: ['cloudformation', 'execute-change-set', '--change-set-name', arn(operation),
        '--client-request-token', `infra-foundation-${operation}-456-1`] },
    ]);
    expect(calls().some(({ args }) => args.includes(`stack-${operation}-complete`))).toBe(true);
    expect(read('summary')).toContain('termination protection enabled');
    assertSafeOutput(applied.stdout + applied.stderr);
  });

  it('reports no changes and produces no approval artifact for an empty update', () => {
    configure({
      waitFailed: true,
      changeSet: { Status: 'FAILED', StatusReason: "The submitted information didn't contain changes." },
    });
    expect(plan().status).toBe(0);
    expect(read('output')).toBe('has_changes=false\n');
    expect(fs.existsSync(path.join(workdir, 'plan.json'))).toBe(false);
  });

  it('rejects a stale revision before creating the change set', () => {
    configure({ main: 'b'.repeat(40) });
    const result = plan();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('current main revision');
    expect(calls().map(({ args }) => args[1])).not.toContain('create-change-set');
  });

  it('rejects unsupported resource types before contacting AWS', () => {
    const unexpected = { ...template, Resources: { ...template.Resources, Bucket: { Type: 'AWS::S3::Bucket' } } };
    fs.writeFileSync(path.join(workdir, 'cdk.out', `${stack}.template.json`), JSON.stringify(unexpected));
    expect(plan().stderr).toContain('unsupported resources or transforms');
    expect(calls()).toEqual([]);
  });

  it.each([
    { ...change, Action: 'Remove' },
    { ...change, Replacement: 'Conditional' },
    { ...change, ResourceType: 'AWS::IAM::Role' },
  ])('refuses to publish a plan with an unsafe change (%o)', (resourceChange) => {
    configure({ changeSet: { Changes: [{ ResourceChange: resourceChange }] } });
    expect(plan().status).not.toBe(0);
    expect(fs.existsSync(path.join(workdir, 'plan.json'))).toBe(false);
  });

  it('rejects a tampered artifact before AWS calls', () => {
    expect(plan().status).toBe(0);
    const approved = planDigest();
    fs.appendFileSync(path.join(workdir, 'plan.json'), ' ');
    const originalCalls = calls();
    const result = apply(approved);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('plan digest mismatch');
    expect(calls()).toEqual(originalCalls);
  });

  it.each([
    [{ main: 'b'.repeat(40) }, 'current main revision'],
    [{ latestRun: '457' }, 'superseded this one'],
    [{ nativeTemplate: { Resources: {} } }, 'CloudFormation template differs'],
    [{ changeSet: { ExecutionStatus: 'OBSOLETE' } }, 'no longer available'],
    [{ changeSet: { Description: 'unbound change set' } }, 'no longer available'],
  ])('rejects an invalid approved change set without executing (%o)', (fixture, message) => {
    expect(plan().status).toBe(0);
    configure(fixture);
    const result = apply(planDigest());
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(message);
    expect(calls().map(({ args }) => args[1])).not.toContain('execute-change-set');
  });

  it('requires a fresh change set after a rerun before contacting AWS', () => {
    expect(plan().status).toBe(0);
    const originalCalls = calls();
    const result = run('apply-infrastructure.sh', ['plan.json'], {
      PLAN_DIGEST: planDigest(), GITHUB_RUN_ATTEMPT: '2',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Reviewed plan does not match this deployment run');
    expect(calls()).toEqual(originalCalls);
  });

  it('rejects a different Lambda package version before contacting AWS', () => {
    expect(plan().status).toBe(0);
    const changed = structuredClone(template);
    changed.Resources.Evaluator.Properties.Code.S3ObjectVersion = 'another-version';
    fs.writeFileSync(path.join(workdir, 'cdk.out', `${stack}.template.json`), JSON.stringify(changed));
    const originalCalls = calls();
    const result = apply(planDigest());
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Synthesized template differs');
    expect(calls()).toEqual(originalCalls);
  });
});

describe('budget alerts in the foundation deployment', { timeout: 30_000 }, () => {
  const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' };

  it('checks the dispatched AWS revision against current main after same-run validation', () => {
    expect(run('check-deployment-gate.sh', [], dispatch).status).toBe(0);
    expect(run('check-deployment-gate.sh', [], { ...dispatch, GITHUB_REF: 'refs/heads/topic' }).status).not.toBe(0);
    configure({ main: 'b'.repeat(40) });
    expect(run('check-deployment-gate.sh', [], dispatch).stderr).toContain('current main revision');
  });

  it('publishes a deterministic ZIP from the workflow working directory and verifies it again at apply', () => {
    const checkout = path.join(workdir, 'checkout');
    const awsDir = path.join(checkout, 'aws');
    const runtime = path.join(awsDir, 'lambda', 'budget-alerts');
    fs.mkdirSync(runtime, { recursive: true });
    const mockBin = path.join(workdir, 'bin');
    fs.mkdirSync(mockBin);
    for (const command of ['aws', 'npx', 'npm']) fs.writeFileSync(path.join(mockBin, command), cli, { mode: 0o700 });
    fs.writeFileSync(path.join(runtime, 'index.mjs'), 'export function handler() {}');
    fs.copyFileSync(path.join(workdir, 'fixture.json'), path.join(awsDir, 'fixture.json'));
    fs.mkdirSync(path.join(awsDir, 'config'));
    fs.copyFileSync(path.join(root, 'config/foundation.json'), path.join(awsDir, 'config/foundation.json'));
    fs.copyFileSync(path.join(workdir, 'trust-template.json'), path.join(awsDir, 'trust-template.json'));
    fs.copyFileSync(path.join(workdir, 'legacy-trust-template.json'), path.join(awsDir, 'legacy-trust-template.json'));
    for (const args of [['init', '--quiet'], ['add', 'aws/lambda/budget-alerts/index.mjs']]) {
      expect(spawnSync('git', args, { cwd: checkout }).status).toBe(0);
    }
    const tree = spawnSync('git', ['write-tree'], { cwd: checkout, encoding: 'utf8' });
    expect(tree.status).toBe(0);
    const options = { SOURCE_SHA: tree.stdout.trim(), PATH: `${mockBin}:${process.env.PATH}` };
    fs.writeFileSync(path.join(awsDir, 'fixture.json'), JSON.stringify({ trustTemplate: staleTrustTemplate }));
    expect(run('synthesize-infrastructure.sh', ['plan'], options, awsDir).status).not.toBe(0);
    expect(fs.readFileSync(path.join(awsDir, 'calls'), 'utf8')).not.toContain('put-object');
    fs.writeFileSync(path.join(awsDir, 'fixture.json'), '{}');
    const plan = run('synthesize-infrastructure.sh', ['plan'], options, awsDir);
    expect(plan.status, plan.stderr).toBe(0);
    const apply = run('synthesize-infrastructure.sh', ['apply'], options, awsDir);
    expect(apply.status, apply.stderr).toBe(0);
    fs.writeFileSync(path.join(awsDir, 'fixture.json'), JSON.stringify({ trustTemplate: staleTrustTemplate }));
    expect(run('synthesize-infrastructure.sh', ['apply'], options, awsDir).stderr).toContain('Apply the IAM foundation');
    const awsCalls = fs.readFileSync(path.join(awsDir, 'calls'), 'utf8');
    expect(awsCalls.match(/"put-object"/gu)).toHaveLength(1);
    expect(awsCalls.match(/"head-object"/gu)).toHaveLength(2);
    fs.writeFileSync(path.join(awsDir, 'fixture.json'), '{"invalidChecksum":true}');
    expect(run('synthesize-infrastructure.sh', ['apply'], options, awsDir).status).not.toBe(0);
  });

  it.each([
    ['ABSENT', false],
    ['REVIEW_IN_PROGRESS', false],
    ['UPDATE_COMPLETE', false],
    ['UPDATE_COMPLETE', true],
  ])('keeps the recipient private from %s with existing recipient %s', (stackStatus, hasRecipient) => {
    configure({ stackStatus, hasRecipient, budgetChange: true });
    const operation = stackStatus === 'UPDATE_COMPLETE' ? 'update' : 'create';
    const planned = run('plan-infrastructure.sh', ['plan.json'], { BUDGET_ALERT_EMAIL: hasRecipient ? '' : email });
    expect(planned.status, planned.stderr).toBe(0);
    expect(read('output')).toContain(`plan_digest=${planDigest()}`);
    expect(JSON.parse(read('submitted-parameters.json'))).toEqual([
      { ParameterKey: 'BudgetAlertEmail', ...(hasRecipient ? { UsePreviousValue: true } : { ParameterValue: email }) },
      { ParameterKey: 'DomainRenewalMonth', ParameterValue: '10' },
    ]);
    const changeSet = `infra-foundation-${operation}-456-1/test-id`;
    expect(JSON.parse(read('plan.json'))).toMatchObject({ stack, operation, changeSet });
    expect(read('summary')).toContain('UTC renewal month: 10');
    expect(read('summary')).toContain('Normal thresholds: $2.25, $3.75');
    expect(read('summary')).toContain('Renewal thresholds: $24.40, $29.95');
    const create = calls().find(({ args }) => args[1] === 'create-change-set');
    expect(create?.args).toContain('CAPABILITY_NAMED_IAM');
    expect(create?.args).not.toContain('--resource-types');
    expect(calls().some(({ args }) => args[1] === 'execute-change-set')).toBe(false);
    expect(read('plan.json') + read('summary') + planned.stdout + planned.stderr + JSON.stringify(calls())).not.toContain(email);

    configure({ stackStatus, month: '11' });
    const options = { PLAN_DIGEST: planDigest() };
    expect(run('apply-infrastructure.sh', ['plan.json'], options).status).not.toBe(0);
    expect(calls().some(({ args }) => args[1] === 'execute-change-set')).toBe(false);

    configure({ stackStatus });
    const applied = run('apply-infrastructure.sh', ['plan.json'], options);
    expect(applied.status, applied.stderr).toBe(0);
    expect(calls().filter(({ args }) => args[1] === 'execute-change-set').map(({ args }) => args[args.indexOf('--change-set-name') + 1]))
      .toEqual([`arn:aws:cloudformation:${region}:${account}:changeSet/${changeSet}`]);
    expect(applied.stdout + applied.stderr + read('summary')).not.toContain(email);
  });

  it('refuses the first update without a recipient', () => {
    const result = run('plan-infrastructure.sh', ['plan.json'], { BUDGET_ALERT_EMAIL: '' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('production-plan');
    expect(calls().some(({ args }) => args[1] === 'create-change-set')).toBe(false);
  });

  it.each(['', 'invalid'])('requires a configured recipient in the prefixed verification even when AWS has a stored value (%j)', recipient => {
    configure({ hasRecipient: true });
    const result = run('plan-infrastructure.sh', ['plan.json'], {
      AWS_DEPLOYMENT_ENVIRONMENT_PREFIX: 'aws-',
      VERIFY_PREFIXED_ENVIRONMENTS: 'true',
      BUDGET_ALERT_EMAIL: recipient,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('BUDGET_ALERT_EMAIL secret in aws-production-plan');
    expect(calls().some(({ tool }) => tool === 'aws')).toBe(false);
  });
});
