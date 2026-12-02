import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
  FOUNDATION_SSM_PARAMETERS,
  FOUNDATION_STACK_NAME,
  SYNTHETIC_ACCOUNT,
  SYNTHETIC_HOSTED_ZONE_ID,
  SYNTHETIC_REGION,
  ensureOfflineHostedZoneContext,
  foundationConfigSchema,
  hostedZoneContextKey,
  loadFoundationConfig,
  resolveEnvironment,
} from '../infra/foundation-config.js';
import { InfraFoundationStack } from '../infra/foundation-stack.js';

const config = loadFoundationConfig();

function synthFoundation(account = SYNTHETIC_ACCOUNT, region = SYNTHETIC_REGION, zoneId = SYNTHETIC_HOSTED_ZONE_ID) {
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
  });
  return { app, stack, template: Template.fromStack(stack) };
}

describe('InfraFoundationStack', () => {
  it('enables terminationProtection and stays asset-free without CDK bootstrap rules', () => {
    const { stack, template } = synthFoundation();
    expect(stack.terminationProtection).toBe(true);
    expect(stack.hostedZoneId).toBe(SYNTHETIC_HOSTED_ZONE_ID);

    const json = template.toJSON() as {
      Parameters?: Record<string, unknown>;
      Rules?: Record<string, unknown>;
      Resources: Record<string, { Type: string }>;
    };
    expect(json.Parameters?.BootstrapVersion).toBeUndefined();
    expect(json.Rules?.CheckBootstrapVersion).toBeUndefined();
    expect(Object.values(json.Resources).map((r) => r.Type).sort()).toEqual([
      'AWS::CertificateManager::Certificate',
      'AWS::Route53::RecordSet',
      'AWS::Route53::RecordSet',
      'AWS::Route53::RecordSet',
      'AWS::SSM::Parameter',
      'AWS::SSM::Parameter',
      'AWS::SSM::Parameter',
    ]);
  });

  it('uses HostedZone.fromLookup and never creates a hosted zone resource', () => {
    const { template } = synthFoundation();
    template.resourceCountIs('AWS::Route53::HostedZone', 0);
  });

  it('creates MX, SPF, and DMARC records with RemovalPolicy.RETAIN', () => {
    const { template } = synthFoundation();
    template.resourceCountIs('AWS::Route53::RecordSet', 3);

    template.hasResource('AWS::Route53::RecordSet', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        HostedZoneId: SYNTHETIC_HOSTED_ZONE_ID,
        Name: 'yepengfan.com.',
        Type: 'MX',
        ResourceRecords: ['10 mx1.improvmx.com', '20 mx2.improvmx.com'],
      },
    });

    template.hasResource('AWS::Route53::RecordSet', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        HostedZoneId: SYNTHETIC_HOSTED_ZONE_ID,
        Name: 'yepengfan.com.',
        Type: 'TXT',
        ResourceRecords: ['"v=spf1 include:spf.improvmx.com include:_spf.google.com ~all"'],
      },
    });

    template.hasResource('AWS::Route53::RecordSet', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        HostedZoneId: SYNTHETIC_HOSTED_ZONE_ID,
        Name: '_dmarc.yepengfan.com.',
        Type: 'TXT',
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
        ValidationMethod: 'DNS',
        DomainValidationOptions: Match.arrayWith([
          Match.objectLike({
            DomainName: 'yepengfan.com',
            HostedZoneId: SYNTHETIC_HOSTED_ZONE_ID,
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
      Value: SYNTHETIC_HOSTED_ZONE_ID,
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

describe('foundation configuration and environment resolution', () => {
  it('validates config/foundation.json and rejects malformed values', () => {
    expect(foundationConfigSchema.parse(config)).toEqual(config);
    expect(() => foundationConfigSchema.parse({ ...config, domainName: 'Yepengfan.com.' })).toThrow();
    expect(() => foundationConfigSchema.parse({ ...config, spfRecord: 'invalid' })).toThrow();
    expect(() => foundationConfigSchema.parse({ ...config, dmarcRecordName: 'dmarc' })).toThrow();
    expect(() => foundationConfigSchema.parse({ ...config, mxRecords: [] })).toThrow();
    expect(() => foundationConfigSchema.parse({ ...config, extra: true })).toThrow();
  });

  it('uses synthetic offline defaults only when no real AWS account is supplied', () => {
    const offlineApp = new App();
    const offline = resolveEnvironment(offlineApp, {});
    expect(offline).toEqual({
      account: SYNTHETIC_ACCOUNT,
      region: SYNTHETIC_REGION,
      synthetic: true,
    });
    ensureOfflineHostedZoneContext(offlineApp, offline, config.domainName);
    expect(
      offlineApp.node.tryGetContext(hostedZoneContextKey(SYNTHETIC_ACCOUNT, SYNTHETIC_REGION, config.domainName)),
    ).toEqual({
      Id: `/hostedzone/${SYNTHETIC_HOSTED_ZONE_ID}`,
      Name: `${config.domainName}.`,
    });
  });

  it('requires region and refuses synthetic hosted zone injection for a target AWS account', () => {
    expect(() => resolveEnvironment(new App(), { AWS_ACCOUNT_ID: '111122223333' })).toThrow(/AWS_REGION/u);

    const targetApp = new App();
    const target = resolveEnvironment(targetApp, {
      AWS_ACCOUNT_ID: '111122223333',
      AWS_REGION: 'ap-southeast-2',
    });
    expect(target).toEqual({
      account: '111122223333',
      region: 'ap-southeast-2',
      synthetic: false,
    });
    ensureOfflineHostedZoneContext(targetApp, target, config.domainName);
    expect(
      targetApp.node.tryGetContext(hostedZoneContextKey('111122223333', 'ap-southeast-2', config.domainName)),
    ).toBeUndefined();
  });

  it('prefers CDK context account and region over environment variables', () => {
    const app = new App({ context: { account: '222233334444', region: 'us-east-1' } });
    const resolved = resolveEnvironment(app, { AWS_ACCOUNT_ID: '111122223333', AWS_REGION: 'ap-southeast-2' });
    expect(resolved).toEqual({
      account: '222233334444',
      region: 'us-east-1',
      synthetic: false,
    });
  });

  it('fails closed when AWS_ACCOUNT_ID or AWS_REGION is set to empty or whitespace (including alongside CDK_DEFAULT_*)', () => {
    expect(() =>
      resolveEnvironment(new App(), {
        AWS_ACCOUNT_ID: '',
        CDK_DEFAULT_ACCOUNT: '111122223333',
        CDK_DEFAULT_REGION: 'ap-southeast-2',
      }),
    ).toThrow(/AWS_ACCOUNT_ID/u);

    expect(() =>
      resolveEnvironment(new App(), {
        AWS_ACCOUNT_ID: '   ',
      }),
    ).toThrow(/AWS_ACCOUNT_ID/u);

    expect(() =>
      resolveEnvironment(new App(), {
        AWS_ACCOUNT_ID: '111122223333',
        AWS_REGION: '',
        CDK_DEFAULT_REGION: 'ap-southeast-2',
      }),
    ).toThrow(/AWS_REGION/u);

    expect(() =>
      resolveEnvironment(new App(), {
        AWS_REGION: '  ',
      }),
    ).toThrow(/AWS_REGION/u);
  });

  it('fails closed when CDK context account or region is empty or when AWS credentials exist without an account', () => {
    expect(() => resolveEnvironment(new App({ context: { account: '' } }), {})).toThrow(/account/u);
    expect(() => resolveEnvironment(new App({ context: { region: '  ' } }), {})).toThrow(/region/u);
    expect(() =>
      resolveEnvironment(new App(), {
        AWS_ACCESS_KEY_ID: 'ASIAEXAMPLE000000000',
        AWS_REGION: 'ap-southeast-2',
      }),
    ).toThrow(/credentials/u);
    expect(() =>
      resolveEnvironment(new App(), {
        AWS_WEB_IDENTITY_TOKEN_FILE: '/tmp/token',
      }),
    ).toThrow(/credentials/u);
  });

  it('uses CDK_DEFAULT_ACCOUNT and CDK_DEFAULT_REGION when AWS_ACCOUNT_ID and AWS_REGION are unset', () => {
    const resolved = resolveEnvironment(new App(), {
      CDK_DEFAULT_ACCOUNT: '111122223333',
      CDK_DEFAULT_REGION: 'ap-southeast-2',
    });
    expect(resolved).toEqual({
      account: '111122223333',
      region: 'ap-southeast-2',
      synthetic: false,
    });
  });
});
