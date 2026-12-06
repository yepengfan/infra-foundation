import { Aws, CfnOutput, CfnParameter, DefaultStackSynthesizer, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { budgetAssetBucketName, budgetExecutionPermissions, budgetResources, evaluatorPermissions } from './budget-deployment.js';
import type { TargetEnvironment } from './environment.js';
import { FOUNDATION_CERTIFICATE_TAG, FOUNDATION_SSM_PARAMETERS, FOUNDATION_STACK_NAME, type FoundationConfig } from './foundation-config.js';
import type { GitHubConfig } from './github-config.js';

export const GITHUB_TRUST_STACK_NAME = 'InfraFoundationGitHubTrust';

const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
const CLOUDFORMATION_SERVICE = 'cloudformation.amazonaws.com';
const CHANGE_SET_OPERATIONS = ['create', 'update'];
interface GitHubTrustStackProps {
  env: TargetEnvironment;
  foundation: FoundationConfig;
  github: GitHubConfig;
  legacyEnvironmentTrust?: boolean;
}

function executionPolicy(
  stack: Stack,
  hostedZoneId: string,
  { domainName, dmarcRecordName }: FoundationConfig,
): iam.PolicyDocument {
  const zoneArn = `arn:${stack.partition}:route53:::hostedzone/${hostedZoneId}`;
  const namesKey = 'route53:ChangeResourceRecordSetsNormalizedRecordNames';
  const typesKey = 'route53:ChangeResourceRecordSetsRecordTypes';
  const certificateArn = `arn:${stack.partition}:acm:${stack.region}:${Aws.ACCOUNT_ID}:certificate/*`;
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
          (name) => `arn:${stack.partition}:ssm:${stack.region}:${Aws.ACCOUNT_ID}:parameter${name}`,
        ),
      }),
    ],
  });
}

export class GitHubTrustStack extends Stack {
  constructor(scope: Construct, id: string, { env, foundation, github, legacyEnvironmentTrust }: GitHubTrustStackProps) {
    super(scope, id, {
      env,
      terminationProtection: true,
      synthesizer: new DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
      description: 'GitHub OIDC roles and CloudFormation execution role for InfraFoundation',
    });

    // The owner supplies the current output value in the console. The template needs no private context.
    const hostedZoneId = new CfnParameter(this, 'ExistingHostedZoneId', {
      type: 'String',
      allowedPattern: 'Z[A-Z0-9]+',
      description: 'Use the existing HostedZoneId output of InfraFoundationGitHubTrust.',
    }).valueAsString;
    const oidcProvider = iam.OpenIdConnectProvider.fromOpenIdConnectProviderArn(
      this,
      'GitHubOidcProvider',
      `arn:${this.partition}:iam::${Aws.ACCOUNT_ID}:oidc-provider/${GITHUB_OIDC_HOST}`,
    );
    const environmentPrincipal = (environment: string) => {
      const subject = (name: string) => `${github.repositorySubject}:environment:${name}`;
      return new iam.FederatedPrincipal(
        oidcProvider.openIdConnectProviderArn,
        {
          StringEquals: {
            [`${GITHUB_OIDC_HOST}:aud`]: 'sts.amazonaws.com',
            [`${GITHUB_OIDC_HOST}:sub`]: legacyEnvironmentTrust
              ? subject(environment)
              : [subject(environment), subject(`aws-${environment}`)],
          },
        },
        'sts:AssumeRoleWithWebIdentity',
      );
    };

    const assets = new s3.Bucket(this, 'BudgetDeploymentAssets', {
      bucketName: budgetAssetBucketName(Aws.ACCOUNT_ID, this.region),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const packageArn = assets.arnForObjects('lambda/*.zip');
    const deploymentLock = assets.arnForObjects('locks/infra-foundation');
    const deploymentLockAccess = [
      new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [deploymentLock] }),
      new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [deploymentLock],
        conditions: { StringEquals: { 's3:if-none-match': '*' } } }),
      new iam.PolicyStatement({ actions: ['s3:DeleteObject'], resources: [deploymentLock],
        conditions: { Null: { 's3:if-match': 'false' }, StringNotEquals: { 's3:if-match': '*' } } }),
    ];
    const { names, arns } = budgetResources(this.region, Aws.ACCOUNT_ID, this.partition);
    new iam.ManagedPolicy(this, 'BudgetEvaluatorBoundary', {
      managedPolicyName: names.boundary,
      statements: evaluatorPermissions(arns),
    });
    const executionRole = new iam.Role(this, 'FoundationExecutionRole', {
      roleName: github.executionRoleName,
      assumedBy: new iam.ServicePrincipal(CLOUDFORMATION_SERVICE),
      inlinePolicies: {
        ManageFoundationResources: executionPolicy(this, hostedZoneId, foundation),
        ManageBudgetAlertResources: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ actions: ['s3:GetObject', 's3:GetObjectVersion'], resources: [packageArn] }),
            ...budgetExecutionPermissions(arns, Aws.ACCOUNT_ID, this.region, this.partition),
          ],
        }),
      },
    });

    const cloudFormationPrefix = `arn:${this.partition}:cloudformation:${this.region}:${Aws.ACCOUNT_ID}`;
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
    const packageRead = new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [packageArn],
    });

    const planRole = new iam.Role(this, 'PlanRole', {
      roleName: github.planRoleName,
      maxSessionDuration: Duration.hours(2),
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
                Null: { 'cloudformation:ImportResourceTypes': 'true', 'cloudformation:TemplateUrl': 'true' },
              },
            }),
            new iam.PolicyStatement({
              actions: ['iam:PassRole'],
              resources: [executionRole.roleArn],
              conditions: { StringEquals: { 'iam:PassedToService': CLOUDFORMATION_SERVICE } },
            }),
            packageRead,
            new iam.PolicyStatement({
              actions: ['s3:PutObject'],
              resources: [packageArn],
              conditions: { StringEquals: { 's3:if-none-match': '*' } },
            }),
            ...deploymentLockAccess,
          ],
        }),
      },
    });

    const applyRole = new iam.Role(this, 'ApplyRole', {
      roleName: github.applyRoleName,
      maxSessionDuration: Duration.hours(2),
      assumedBy: environmentPrincipal('production'),
      inlinePolicies: {
        ApplyFoundation: new iam.PolicyDocument({
          statements: [
            stackReads,
            trustStackOutputs,
            new iam.PolicyStatement({ actions: ['cloudformation:GetTemplate'], resources: [trustStackArn] }),
            new iam.PolicyStatement({
              actions: ['cloudformation:GetTemplate', 'cloudformation:UpdateTerminationProtection'],
              resources: [foundationStackArn],
            }),
            packageRead,
            new iam.PolicyStatement({
              actions: ['cloudformation:ExecuteChangeSet'],
              resources: [foundationStackArn],
              conditions: { StringLike: changeSetNameCondition },
            }),
            ...deploymentLockAccess,
          ],
        }),
      },
    });

    new CfnOutput(this, 'PlanRoleArn', { value: planRole.roleArn });
    new CfnOutput(this, 'ApplyRoleArn', { value: applyRole.roleArn });
    new CfnOutput(this, 'CloudFormationExecutionRoleArn', { value: executionRole.roleArn });
    new CfnOutput(this, 'HostedZoneId', { value: hostedZoneId });
  }
}
