import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { loadBudgetAlertsConfig } from '../infra/budget-alerts-config.js';
import { hostedZoneContextKey } from '../infra/environment.js';
import {
  FOUNDATION_CERTIFICATE_TAG,
  FOUNDATION_SSM_PARAMETERS,
  FOUNDATION_STACK_NAME,
  foundationConfigSchema,
  loadFoundationConfig,
} from '../infra/foundation-config.js';
import { InfraFoundationStack } from '../infra/foundation-stack.js';

const TEST_ACCOUNT = '111122223333';
const TEST_REGION = 'ap-southeast-2';
const TEST_HOSTED_ZONE_ID = 'Z0123456789ABCDEFGH';
const config = loadFoundationConfig('config/foundation.json');

function synthFoundation(account = TEST_ACCOUNT, region = TEST_REGION, zoneId = TEST_HOSTED_ZONE_ID) {
  const app = new App({
    context: {
      [hostedZoneContextKey(account, region, config.domainName)]: {
        Id: `/hostedzone/${zoneId}`,
        Name: `${config.domainName}.`,
      },
    },
  });
  const stack = new InfraFoundationStack(app, FOUNDATION_STACK_NAME, {
    env: { account, region },
    config,
    budget: {
      config: loadBudgetAlertsConfig('config/budget-alerts.json'),
      deploymentAsset: { key: 'lambda/code.zip', version: 'test-version' },
    },
  });
  return { stack, template: Template.fromStack(stack) };
}

describe('InfraFoundationStack', () => {
  it('enables terminationProtection, uses no CDK bootstrap, and creates no hosted zone', () => {
    const { stack, template } = synthFoundation();
    expect(stack.terminationProtection).toBe(true);
    template.resourceCountIs('AWS::Route53::HostedZone', 0);

    const json = template.toJSON() as {
      Parameters?: Record<string, unknown>;
      Rules?: Record<string, unknown>;
      Resources: Record<string, { Type: string }>;
    };
    expect(json.Parameters?.BootstrapVersion).toBeUndefined();
    expect(json.Rules?.CheckBootstrapVersion).toBeUndefined();
    expect(Object.values(json.Resources).map((r) => r.Type).sort()).toEqual([
      'AWS::Budgets::Budget',
      'AWS::CertificateManager::Certificate',
      'AWS::DynamoDB::Table',
      'AWS::Events::Rule',
      'AWS::IAM::Role',
      'AWS::Lambda::Function',
      'AWS::Lambda::Permission',
      'AWS::Logs::LogGroup',
      'AWS::Route53::RecordSet',
      'AWS::Route53::RecordSet',
      'AWS::Route53::RecordSet',
      'AWS::SNS::Subscription',
      'AWS::SNS::Topic',
      'AWS::SSM::Parameter',
      'AWS::SSM::Parameter',
      'AWS::SSM::Parameter',
    ]);
  });

  it('creates retained MX, SPF, and DMARC records with a 300-second TTL', () => {
    const { template } = synthFoundation();
    template.resourceCountIs('AWS::Route53::RecordSet', 3);

    template.hasResource('AWS::Route53::RecordSet', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        HostedZoneId: TEST_HOSTED_ZONE_ID,
        Name: 'yepengfan.com.',
        Type: 'MX',
        TTL: '300',
        ResourceRecords: ['10 mx1.improvmx.com', '20 mx2.improvmx.com'],
      },
    });

    template.hasResource('AWS::Route53::RecordSet', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        HostedZoneId: TEST_HOSTED_ZONE_ID,
        Name: 'yepengfan.com.',
        Type: 'TXT',
        TTL: '300',
        ResourceRecords: ['"v=spf1 include:spf.improvmx.com include:_spf.google.com ~all"'],
      },
    });

    template.hasResource('AWS::Route53::RecordSet', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        HostedZoneId: TEST_HOSTED_ZONE_ID,
        Name: '_dmarc.yepengfan.com.',
        Type: 'TXT',
        TTL: '300',
        ResourceRecords: ['"v=DMARC1; p=none"'],
      },
    });
  });

  it('creates an apex and wildcard DNS-validated ACM certificate with RemovalPolicy.RETAIN', () => {
    const { template } = synthFoundation();
    template.resourceCountIs('AWS::CertificateManager::Certificate', 1);

    template.hasResource('AWS::CertificateManager::Certificate', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        DomainName: 'yepengfan.com',
        SubjectAlternativeNames: ['*.yepengfan.com'],
        Tags: Match.arrayWith([{ Key: FOUNDATION_CERTIFICATE_TAG, Value: FOUNDATION_STACK_NAME }]),
        ValidationMethod: 'DNS',
        DomainValidationOptions: Match.arrayWith([
          Match.objectLike({
            DomainName: 'yepengfan.com',
            HostedZoneId: TEST_HOSTED_ZONE_ID,
          }),
        ]),
      },
    });
  });

  it('publishes all three foundation values to SSM Parameter Store with no CloudFormation exports', () => {
    const { template } = synthFoundation();
    const certLogicalIds = Object.keys(template.findResources('AWS::CertificateManager::Certificate'));
    expect(certLogicalIds).toHaveLength(1);
    const certLogicalId = certLogicalIds[0]!;

    template.resourceCountIs('AWS::SSM::Parameter', 3);

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: FOUNDATION_SSM_PARAMETERS.hostedZoneId,
      Type: 'String',
      Tier: 'Standard',
      Value: TEST_HOSTED_ZONE_ID,
    });

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: FOUNDATION_SSM_PARAMETERS.hostedZoneName,
      Type: 'String',
      Tier: 'Standard',
      Value: 'yepengfan.com',
    });

    template.hasResourceProperties('AWS::SSM::Parameter', {
      Name: FOUNDATION_SSM_PARAMETERS.wildcardCertArn,
      Type: 'String',
      Tier: 'Standard',
      Value: { Ref: certLogicalId },
    });

    const outputs = (template.toJSON() as { Outputs?: Record<string, { Export?: unknown }> }).Outputs ?? {};
    for (const output of Object.values(outputs)) {
      expect(output.Export).toBeUndefined();
    }
  });
});

describe('foundation configuration schema', () => {
  it('validates config/foundation.json and rejects malformed values', () => {
    expect(foundationConfigSchema.parse(config)).toEqual(config);
    expect(() => foundationConfigSchema.parse({ ...config, domainName: 'Yepengfan.com.' })).toThrow();
    expect(() => foundationConfigSchema.parse({ ...config, spfRecord: 'invalid' })).toThrow();
    expect(() => foundationConfigSchema.parse({ ...config, dmarcRecordName: 'dmarc' })).toThrow();
    expect(() => foundationConfigSchema.parse({ ...config, mxRecords: [] })).toThrow();
    expect(() => foundationConfigSchema.parse({ ...config, extra: true })).toThrow();
  });
});
