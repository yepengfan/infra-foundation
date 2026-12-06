import { App, Aws } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { loadBudgetAlertsConfig } from '../infra/budget-alerts-config.js';
import { hostedZoneContextKey } from '../infra/environment.js';
import { FOUNDATION_STACK_NAME, loadFoundationConfig } from '../infra/foundation-config.js';
import { InfraFoundationStack } from '../infra/foundation-stack.js';
import { loadGitHubConfig } from '../infra/github-config.js';
import { GITHUB_TRUST_STACK_NAME, GitHubTrustStack } from '../infra/github-stack.js';

const ACCOUNT = '111122223333';
const REGION = 'ap-southeast-2';
const ZONE_ID = 'Z0123456789ABCDEFGH';
const REPOSITORY_SUBJECT = 'repo:yepengfan@7143356/infra-foundation@1480358202';
const foundation = loadFoundationConfig('config/foundation.json');
const github = loadGitHubConfig(REGION, 'config/github.json');

const app = new App({
  context: {
    [hostedZoneContextKey(ACCOUNT, REGION, foundation.domainName)]: {
      Id: `/hostedzone/${ZONE_ID}`,
      Name: `${foundation.domainName}.`,
    },
  },
});
const stack = new GitHubTrustStack(app, GITHUB_TRUST_STACK_NAME, {
  env: { account: ACCOUNT, region: REGION },
  foundation,
  github,
});
const foundationStack = new InfraFoundationStack(app, FOUNDATION_STACK_NAME, {
  env: { account: ACCOUNT, region: REGION },
  config: foundation,
  budget: { config: loadBudgetAlertsConfig('config/budget-alerts.json') },
});
const template = Template.fromStack(stack);
const portableAccount = '${AWS::AccountId}';
const arn = (suffix: string): unknown => stack.resolve(`arn:${stack.partition}:${suffix.replace(portableAccount, Aws.ACCOUNT_ID)}`);
const stackArn = (name: string) => arn(`cloudformation:${REGION}:${portableAccount}:stack/${name}/*`);
const [bucketId] = Object.keys(template.findResources('AWS::S3::Bucket'));
const packages = { 'Fn::Join': ['', [{ 'Fn::GetAtt': [bucketId, 'Arn'] }, '/lambda/*.zip']] };
const lock = { 'Fn::Join': ['', [{ 'Fn::GetAtt': [bucketId, 'Arn'] }, '/locks/infra-foundation']] };
const providerArn = arn(`iam::${portableAccount}:oidc-provider/token.actions.githubusercontent.com`);
const changesetNames = [
  'infra-foundation-create-*',
  arn(`cloudformation:${REGION}:${portableAccount}:changeSet/infra-foundation-create-*/*`),
  'infra-foundation-update-*',
  arn(`cloudformation:${REGION}:${portableAccount}:changeSet/infra-foundation-update-*/*`),
];

type Statement = {
  Action: string | string[];
  Effect: string;
  Resource?: unknown;
  Principal?: { Federated?: unknown; Service?: string };
  Condition?: {
    StringEquals?: Record<string, string | string[]>;
    StringEqualsIfExists?: Record<string, string>;
    'ForAllValues:StringEquals'?: Record<string, string[]>;
  };
};
type RoleResource = {
  Properties: {
    RoleName: string;
    ManagedPolicyArns?: unknown;
    AssumeRolePolicyDocument: { Statement: Statement[] };
    Policies: { PolicyDocument: { Statement: Statement[] } }[];
  };
};

function role(name: string) {
  const roles = template.findResources('AWS::IAM::Role') as Record<string, RoleResource>;
  const entry = Object.entries(roles).find(([, role]) => role.Properties.RoleName === name);
  if (!entry) throw new Error(`Missing role: ${name}`);
  const [id, { Properties }] = entry;
  expect(Properties.Policies).toHaveLength(name === github.executionRoleName ? 2 : 1);
  return {
    id,
    trust: Properties.AssumeRolePolicyDocument.Statement,
    statements: Properties.Policies.flatMap(({ PolicyDocument }) => PolicyDocument.Statement),
  };
}

function allow(action: string | string[], resource: unknown, condition?: object) {
  return { Action: action, Effect: 'Allow', Resource: resource, ...(condition && { Condition: condition }) };
}

describe('GitHub trust stack', () => {
  it('preserves the three named roles and supplies deployment assets and a boundary', () => {
    expect(stack.terminationProtection).toBe(true);
    const resources = Object.values((template.toJSON() as { Resources: Record<string, { Type: string }> }).Resources);
    expect(resources.map(({ Type }) => Type).sort()).toEqual([
      'AWS::IAM::ManagedPolicy', 'AWS::IAM::Role', 'AWS::IAM::Role', 'AWS::IAM::Role',
      'AWS::S3::Bucket', 'AWS::S3::BucketPolicy',
    ]);
    const roles = Object.values(template.findResources('AWS::IAM::Role')) as RoleResource[];
    for (const { Properties } of roles) {
      expect(Properties.ManagedPolicyArns).toBeUndefined();
    }
    expect(roles.map(({ Properties }) => Properties.RoleName).sort()).toEqual([
      'infra-foundation-ap-southeast-2-apply',
      'infra-foundation-ap-southeast-2-plan',
      'infra-foundation-execution',
    ]);
    template.hasOutput('HostedZoneId', { Value: { Ref: 'ExistingHostedZoneId' } });
  });

  it.each([
    [github.planRoleName, 'production-plan', 'production'],
    [github.applyRoleName, 'production', 'production-plan'],
  ])('trusts only the repository and environment for %s', (name, environment, otherEnvironment) => {
    const { trust } = role(name);
    const audience = 'token.actions.githubusercontent.com:aud';
    const subject = 'token.actions.githubusercontent.com:sub';
    const expectedSubjects = [environment, `aws-${environment}`]
      .map(name => `${REPOSITORY_SUBJECT}:environment:${name}`);
    expect(trust).toEqual([{
      Action: 'sts:AssumeRoleWithWebIdentity',
      Effect: 'Allow',
      Principal: { Federated: providerArn },
      Condition: { StringEquals: { [audience]: 'sts.amazonaws.com', [subject]: expectedSubjects } },
    }]);

    // Each condition above uses exact StringEquals, so these subjects fail to match.
    const trustedSubjects = trust[0]?.Condition?.StringEquals?.[subject];
    const rejectedSubjects = [
      `${REPOSITORY_SUBJECT}:environment:${otherEnvironment}`,
      `${REPOSITORY_SUBJECT}:environment:aws-${otherEnvironment}`,
      `${REPOSITORY_SUBJECT}:environment:preview`,
      `${REPOSITORY_SUBJECT}:ref:refs/heads/main`,
      `repo:yepengfan@7143356/another-repository@222:environment:${environment}`,
      `repo:yepengfan@7143356/infra-foundation@222:environment:${environment}`,
    ];
    expect(rejectedSubjects.filter(value => trustedSubjects?.includes(value))).toEqual([]);
  });

  it('can reproduce the legacy trust template without changing the role or other policies', () => {
    const legacy = new GitHubTrustStack(new App(), GITHUB_TRUST_STACK_NAME, {
      env: { account: ACCOUNT, region: REGION },
      foundation,
      github,
      legacyEnvironmentTrust: true,
    });
    const expected = structuredClone(template.toJSON());
    const resources = expected.Resources as Record<string, RoleResource>;
    for (const name of [github.planRoleName, github.applyRoleName]) {
      const condition = resources[role(name).id]!.Properties.AssumeRolePolicyDocument.Statement[0]!.Condition!;
      const equals = condition.StringEquals!;
      const key = 'token.actions.githubusercontent.com:sub';
      equals[key] = (equals[key] as string[])[0]!;
    }
    expect(Template.fromStack(legacy).toJSON()).toEqual(expected);
  });

  it('lets plan create foundation change sets using only the foundation execution role', () => {
    const { statements } = role(github.planRoleName);
    const executionRoleArn = { 'Fn::GetAtt': [role(github.executionRoleName).id, 'Arn'] };
    expect(statements).toEqual([
      allow(['cloudformation:DescribeStacks', 'cloudformation:DescribeChangeSet'], stackArn('InfraFoundation')),
      allow('cloudformation:DescribeStacks', stackArn('InfraFoundationGitHubTrust')),
      allow('cloudformation:GetTemplate', stackArn('InfraFoundationGitHubTrust')),
      allow('cloudformation:CreateChangeSet', stackArn('InfraFoundation'), {
        ArnEquals: { 'cloudformation:RoleArn': executionRoleArn },
        StringLike: { 'cloudformation:ChangeSetName': changesetNames },
        Null: { 'cloudformation:ImportResourceTypes': 'true', 'cloudformation:TemplateUrl': 'true' },
      }),
      allow('iam:PassRole', executionRoleArn, {
        StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' },
      }),
      allow('s3:GetObject', packages),
      allow('s3:PutObject', packages, { StringEquals: { 's3:if-none-match': '*' } }),
      allow('s3:GetObject', lock),
      allow('s3:PutObject', lock, { StringEquals: { 's3:if-none-match': '*' } }),
      allow('s3:DeleteObject', lock, { Null: { 's3:if-match': 'false' }, StringNotEquals: { 's3:if-match': '*' } }),
    ]);
  });

  it('lets apply inspect and execute foundation change sets and set termination protection', () => {
    expect(role(github.applyRoleName).statements).toEqual([
      allow(['cloudformation:DescribeStacks', 'cloudformation:DescribeChangeSet'], stackArn('InfraFoundation')),
      allow('cloudformation:DescribeStacks', stackArn('InfraFoundationGitHubTrust')),
      allow('cloudformation:GetTemplate', stackArn('InfraFoundationGitHubTrust')),
      allow(['cloudformation:GetTemplate', 'cloudformation:UpdateTerminationProtection'], stackArn('InfraFoundation')),
      allow('s3:GetObject', packages),
      allow('cloudformation:ExecuteChangeSet', stackArn('InfraFoundation'), {
        StringLike: { 'cloudformation:ChangeSetName': changesetNames },
      }),
      allow('s3:GetObject', lock),
      allow('s3:PutObject', lock, { StringEquals: { 's3:if-none-match': '*' } }),
      allow('s3:DeleteObject', lock, { Null: { 's3:if-match': 'false' }, StringNotEquals: { 's3:if-match': '*' } }),
    ]);
  });

  it('preserves the CloudFormation DNS, ACM and Parameter Store actions', () => {
    const { trust, statements } = role(github.executionRoleName);
    expect(trust).toEqual([{
      Action: 'sts:AssumeRole',
      Effect: 'Allow',
      Principal: { Service: 'cloudformation.amazonaws.com' },
    }]);

    const zone = { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':route53:::hostedzone/', { Ref: 'ExistingHostedZoneId' }]] };
    const names = 'route53:ChangeResourceRecordSetsNormalizedRecordNames';
    const types = 'route53:ChangeResourceRecordSetsRecordTypes';
    const certificate = arn(`acm:${REGION}:${portableAccount}:certificate/*`);
    const resourceTag = { 'aws:ResourceTag/infra-foundation:stack': 'InfraFoundation' };
    const requestTag = { 'aws:RequestTag/infra-foundation:stack': 'InfraFoundation' };
    expect(statements.slice(0, 10)).toEqual([
      allow('route53:ChangeResourceRecordSets', zone, {
        'ForAllValues:StringEquals': { [types]: ['MX', 'TXT'], [names]: ['yepengfan.com', '_dmarc.yepengfan.com'] },
        Null: { [types]: 'false', [names]: 'false' },
      }),
      allow('route53:ChangeResourceRecordSets', zone, {
        'ForAllValues:StringEquals': { [types]: ['CNAME'] },
        'ForAllValues:StringLike': { [names]: '_*.yepengfan.com' },
        'ForAllValues:StringNotLike': { [names]: '_*.*.yepengfan.com' },
        Null: { [types]: 'false', [names]: 'false' },
      }),
      allow(['route53:GetHostedZone', 'route53:ListResourceRecordSets'], zone),
      allow('route53:GetChange', arn('route53:::change/*')),
      allow('acm:RequestCertificate', '*', {
        StringEquals: { 'aws:RequestedRegion': REGION, 'acm:ValidationMethod': 'DNS' },
        'ForAllValues:StringEquals': { 'acm:DomainNames': ['yepengfan.com', '*.yepengfan.com'] },
        Null: { 'acm:DomainNames': 'false', 'acm:CertificateAuthority': 'true' },
      }),
      allow(['acm:DescribeCertificate', 'acm:ListTagsForCertificate'], certificate, {
        StringEqualsIfExists: resourceTag,
      }),
      allow('acm:AddTagsToCertificate', certificate, {
        StringEqualsIfExists: { ...resourceTag, ...requestTag },
        'ForAllValues:StringEquals': {
          'aws:TagKeys': [
            'infra-foundation:stack',
            'aws:cloudformation:logical-id',
            'aws:cloudformation:stack-id',
            'aws:cloudformation:stack-name',
          ],
        },
      }),
      allow('acm:UpdateCertificateOptions', certificate, {
        StringEquals: resourceTag,
      }),
      allow('acm:RemoveTagsFromCertificate', certificate, {
        StringEquals: resourceTag,
        'ForAllValues:StringNotEquals': { 'aws:TagKeys': ['infra-foundation:stack'] },
      }),
      allow(
        ['ssm:PutParameter', 'ssm:GetParameters', 'ssm:DeleteParameter', 'ssm:AddTagsToResource', 'ssm:RemoveTagsFromResource'],
        ['hosted-zone-id', 'hosted-zone-name', 'wildcard-cert-arn'].map(
          (name) => arn(`ssm:${REGION}:${portableAccount}:parameter/foundation/${name}`),
        ),
      ),
    ]);
  });

  it('allows issuance and tagging of the synthesized foundation certificate', () => {
    const certificates = Template.fromStack(foundationStack).findResources('AWS::CertificateManager::Certificate');
    const [resource] = Object.values(certificates) as {
      Properties: {
        DomainName: string;
        SubjectAlternativeNames: string[];
        ValidationMethod: string;
        Tags: { Key: string; Value: string }[];
      };
    }[];
    if (!resource) throw new Error('Missing synthesized foundation certificate');
    const { Properties: certificate } = resource;
    const { statements } = role(github.executionRoleName);
    const request = statements.find(({ Action }) => Action === 'acm:RequestCertificate');
    const tag = statements.find(({ Action }) => Action === 'acm:AddTagsToCertificate');

    expect(request?.Condition?.StringEquals?.['acm:ValidationMethod']).toBe(certificate.ValidationMethod);
    expect(request?.Condition?.['ForAllValues:StringEquals']?.['acm:DomainNames']).toEqual(
      expect.arrayContaining([certificate.DomainName, ...certificate.SubjectAlternativeNames]),
    );
    expect(tag?.Condition?.['ForAllValues:StringEquals']?.['aws:TagKeys']).toEqual(
      expect.arrayContaining(certificate.Tags.map(({ Key }) => Key)),
    );
    for (const { Key, Value } of certificate.Tags) {
      const allowedValue = tag?.Condition?.StringEqualsIfExists?.[`aws:RequestTag/${Key}`];
      if (allowedValue !== undefined) expect(allowedValue).toBe(Value);
    }
  });

  it('limits IAM writes to the named evaluator role and requires its managed boundary', () => {
    const { statements } = role(github.executionRoleName);
    const runtimeRole = arn(`iam::${portableAccount}:role/infra-foundation-budget-${REGION}-runtime`);
    const boundary = arn(`iam::${portableAccount}:policy/infra-foundation-${REGION}-budget-boundary`);
    const iamStatements = statements.filter(({ Action }) => [Action].flat().some((action) => action.startsWith('iam:')));
    expect(iamStatements.length).toBeGreaterThan(0);
    expect(iamStatements.every(({ Resource }) => JSON.stringify(Resource) === JSON.stringify(runtimeRole))).toBe(true);
    expect(iamStatements).toContainEqual(allow(['iam:CreateRole', 'iam:PutRolePermissionsBoundary'], runtimeRole, {
      ArnEquals: { 'iam:PermissionsBoundary': boundary },
    }));
    expect(iamStatements).toContainEqual(allow('iam:PassRole', runtimeRole, {
      StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' },
    }));
    expect(iamStatements.flatMap(({ Action }) => Action)).not.toContain('iam:DeleteRolePermissionsBoundary');
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      VersioningConfiguration: { Status: 'Enabled' },
    });
  });
});
