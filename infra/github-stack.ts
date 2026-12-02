import { CfnOutput, DefaultStackSynthesizer, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import type { Construct } from 'constructs';
import type { TargetEnvironment } from './environment.js';
import { FOUNDATION_CERTIFICATE_TAG, FOUNDATION_SSM_PARAMETERS, FOUNDATION_STACK_NAME, type FoundationConfig } from './foundation-config.js';
import type { GitHubConfig } from './github-config.js';

export const GITHUB_TRUST_STACK_NAME = 'InfraFoundationGitHubTrust';

const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
const CLOUDFORMATION_SERVICE = 'cloudformation.amazonaws.com';
const CHANGE_SET_OPERATIONS = ['create', 'update'];
const FOUNDATION_RESOURCE_TYPES = [
  'AWS::CertificateManager::Certificate',
  'AWS::Route53::RecordSet',
  'AWS::SSM::Parameter',
];

interface GitHubTrustStackProps {
  env: TargetEnvironment;
  foundation: FoundationConfig;
  github: GitHubConfig;
}

function executionPolicy(
  stack: Stack,
  hostedZoneId: string,
  { domainName, dmarcRecordName }: FoundationConfig,
): iam.PolicyDocument {
  const zoneArn = `arn:${stack.partition}:route53:::hostedzone/${hostedZoneId}`;
  const namesKey = 'route53:ChangeResourceRecordSetsNormalizedRecordNames';
  const typesKey = 'route53:ChangeResourceRecordSetsRecordTypes';
  const certificateArn = `arn:${stack.partition}:acm:${stack.region}:${stack.account}:certificate/*`;
  const certificateOwner = { [`aws:ResourceTag/${FOUNDATION_CERTIFICATE_TAG}`]: FOUNDATION_STACK_NAME };
  const requestedOwner = { [`aws:RequestTag/${FOUNDATION_CERTIFICATE_TAG}`]: FOUNDATION_STACK_NAME };

  return new iam.PolicyDocument({
    statements: [
      new iam.PolicyStatement({
        actions: ['route53:ChangeResourceRecordSets'],
        resources: [zoneArn],
        conditions: {
          'ForAllValues:StringEquals': {
            [typesKey]: ['MX', 'TXT'],
            [namesKey]: [domainName, `${dmarcRecordName}.${domainName}`],
          },
          Null: { [typesKey]: 'false', [namesKey]: 'false' },
        },
      }),
      new iam.PolicyStatement({
        actions: ['route53:ChangeResourceRecordSets'],
        resources: [zoneArn],
        conditions: {
          'ForAllValues:StringEquals': { [typesKey]: ['CNAME'] },
          // ACM uses an underscore-prefixed label directly under the apex for both names.
          'ForAllValues:StringLike': { [namesKey]: `_*.${domainName}` },
          'ForAllValues:StringNotLike': { [namesKey]: `_*.*.${domainName}` },
          Null: { [typesKey]: 'false', [namesKey]: 'false' },
        },
      }),
      new iam.PolicyStatement({
        actions: ['route53:GetHostedZone', 'route53:ListResourceRecordSets'],
        resources: [zoneArn],
      }),
      new iam.PolicyStatement({
        actions: ['route53:GetChange'],
        resources: [`arn:${stack.partition}:route53:::change/*`],
      }),
      new iam.PolicyStatement({
        actions: ['acm:RequestCertificate'],
        resources: ['*'],
        conditions: {
          StringEquals: { 'aws:RequestedRegion': stack.region, 'acm:ValidationMethod': 'DNS' },
          'ForAllValues:StringEquals': { 'acm:DomainNames': [domainName, `*.${domainName}`] },
          Null: { 'acm:DomainNames': 'false', 'acm:CertificateAuthority': 'true' },
        },
      }),
      // CloudFormation can read the new certificate before the owner tag is visible.
      new iam.PolicyStatement({
        actions: ['acm:DescribeCertificate', 'acm:ListTagsForCertificate'],
        resources: [certificateArn],
        conditions: { StringEqualsIfExists: certificateOwner },
      }),
      // ACM also checks this permission for tagged requests. Allow the initial tag write.
      new iam.PolicyStatement({
        actions: ['acm:AddTagsToCertificate'],
        resources: [certificateArn],
        conditions: {
          StringEqualsIfExists: { ...certificateOwner, ...requestedOwner },
          'ForAllValues:StringEquals': {
            'aws:TagKeys': [
              FOUNDATION_CERTIFICATE_TAG,
              'aws:cloudformation:logical-id',
              'aws:cloudformation:stack-id',
              'aws:cloudformation:stack-name',
            ],
          },
        },
      }),
      // Keep updates owner-scoped and leave deletion of retained certificates to the operator.
      new iam.PolicyStatement({
        actions: ['acm:UpdateCertificateOptions'],
        resources: [certificateArn],
        conditions: { StringEquals: certificateOwner },
      }),
      new iam.PolicyStatement({
        actions: ['acm:RemoveTagsFromCertificate'],
        resources: [certificateArn],
        conditions: {
          StringEquals: certificateOwner,
          'ForAllValues:StringNotEquals': { 'aws:TagKeys': [FOUNDATION_CERTIFICATE_TAG] },
        },
      }),
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter', 'ssm:GetParameters', 'ssm:DeleteParameter', 'ssm:AddTagsToResource', 'ssm:RemoveTagsFromResource'],
        resources: Object.values(FOUNDATION_SSM_PARAMETERS).map(
          (name) => `arn:${stack.partition}:ssm:${stack.region}:${stack.account}:parameter${name}`,
        ),
      }),
    ],
  });
}

export class GitHubTrustStack extends Stack {
  constructor(scope: Construct, id: string, { env, foundation, github }: GitHubTrustStackProps) {
    super(scope, id, {
      env,
      terminationProtection: true,
      synthesizer: new DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
      description: 'GitHub OIDC roles and CloudFormation execution role for InfraFoundation',
    });

    const hostedZone = route53.HostedZone.fromLookup(this, 'HostedZone', { domainName: foundation.domainName });
    const oidcProvider = iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(
      this,
      'GitHubOidcProvider',
      `arn:${this.partition}:iam::${this.account}:oidc-provider/${GITHUB_OIDC_HOST}`,
    );
    const environmentPrincipal = (environment: string) =>
      new iam.FederatedPrincipal(
        oidcProvider.openIdConnectProviderArn,
        {
          StringEquals: {
            [`${GITHUB_OIDC_HOST}:aud`]: 'sts.amazonaws.com',
            [`${GITHUB_OIDC_HOST}:sub`]: `${github.repositorySubject}:environment:${environment}`,
          },
        },
        'sts:AssumeRoleWithWebIdentity',
      );

    const executionRole = new iam.Role(this, 'FoundationExecutionRole', {
      roleName: github.executionRoleName,
      assumedBy: new iam.ServicePrincipal(CLOUDFORMATION_SERVICE),
      inlinePolicies: { ManageFoundationResources: executionPolicy(this, hostedZone.hostedZoneId, foundation) },
    });

    const cloudFormationPrefix = `arn:${this.partition}:cloudformation:${this.region}:${this.account}`;
    const foundationStackArn = `${cloudFormationPrefix}:stack/${FOUNDATION_STACK_NAME}/*`;
    const trustStackArn = `${cloudFormationPrefix}:stack/${GITHUB_TRUST_STACK_NAME}/*`;
    const changeSetNameCondition = {
      'cloudformation:ChangeSetName': CHANGE_SET_OPERATIONS.flatMap((operation) => {
        const name = `infra-foundation-${operation}-*`;
        return [name, `${cloudFormationPrefix}:changeSet/${name}/*`];
      }),
    };
    const stackReads = new iam.PolicyStatement({
      actions: ['cloudformation:DescribeStacks', 'cloudformation:DescribeChangeSet'],
      resources: [foundationStackArn],
    });
    const trustStackOutputs = new iam.PolicyStatement({
      actions: ['cloudformation:DescribeStacks'],
      resources: [trustStackArn],
    });

    const planRole = new iam.Role(this, 'PlanRole', {
      roleName: github.planRoleName,
      assumedBy: environmentPrincipal('production-plan'),
      inlinePolicies: {
        PlanFoundation: new iam.PolicyDocument({
          statements: [
            stackReads,
            trustStackOutputs,
            new iam.PolicyStatement({
              actions: ['cloudformation:GetTemplate'],
              resources: [trustStackArn],
            }),
            new iam.PolicyStatement({
              actions: ['cloudformation:CreateChangeSet'],
              resources: [foundationStackArn],
              conditions: {
                ArnEquals: { 'cloudformation:RoleArn': executionRole.roleArn },
                StringLike: changeSetNameCondition,
                'ForAllValues:StringEquals': { 'cloudformation:ResourceTypes': FOUNDATION_RESOURCE_TYPES },
                Null: { 'cloudformation:ResourceTypes': 'false' },
              },
            }),
            new iam.PolicyStatement({
              actions: ['iam:PassRole'],
              resources: [executionRole.roleArn],
              conditions: { StringEquals: { 'iam:PassedToService': CLOUDFORMATION_SERVICE } },
            }),
          ],
        }),
      },
    });

    const applyRole = new iam.Role(this, 'ApplyRole', {
      roleName: github.applyRoleName,
      assumedBy: environmentPrincipal('production'),
      inlinePolicies: {
        ApplyFoundation: new iam.PolicyDocument({
          statements: [
            stackReads,
            trustStackOutputs,
            new iam.PolicyStatement({
              actions: ['cloudformation:GetTemplate', 'cloudformation:UpdateTerminationProtection'],
              resources: [foundationStackArn],
            }),
            new iam.PolicyStatement({
              actions: ['cloudformation:ExecuteChangeSet'],
              resources: [foundationStackArn],
              conditions: { StringLike: changeSetNameCondition },
            }),
          ],
        }),
      },
    });

    new CfnOutput(this, 'PlanRoleArn', { value: planRole.roleArn });
    new CfnOutput(this, 'ApplyRoleArn', { value: applyRole.roleArn });
    new CfnOutput(this, 'CloudFormationExecutionRoleArn', { value: executionRole.roleArn });
    new CfnOutput(this, 'HostedZoneId', { value: hostedZone.hostedZoneId });
  }
}
