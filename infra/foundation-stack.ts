import { DefaultStackSynthesizer, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { FOUNDATION_SSM_PARAMETERS, type FoundationConfig } from './foundation-config.js';

export interface InfraFoundationStackProps {
  env: NonNullable<StackProps['env']>;
  config: FoundationConfig;
}

/**
 * Long-lived shared DNS, ACM certificate, and SSM foundation stack.
 * Uses only native asset-free CloudFormation resources and retains DNS records
 * and the certificate on deletion or replacement.
 */
export class InfraFoundationStack extends Stack {
  public readonly hostedZoneId: string;
  public readonly certificateArn: string;

  constructor(scope: Construct, id: string, props: InfraFoundationStackProps) {
    super(scope, id, {
      env: props.env,
      terminationProtection: true,
      // Native CloudFormation receives this asset-free template directly without CDK bootstrap.
      synthesizer: new DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
      description: 'Shared DNS mail records, apex and wildcard ACM certificate, and SSM foundation parameters',
    });

    const { config } = props;

    const hostedZone = route53.HostedZone.fromLookup(this, 'HostedZone', {
      domainName: config.domainName,
    });
    this.hostedZoneId = hostedZone.hostedZoneId;

    const mxRecord = new route53.MxRecord(this, 'MailMxRecord', {
      zone: hostedZone,
      values: config.mxRecords.map(({ priority, hostName }) => ({ priority, hostName })),
    });
    mxRecord.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const spfRecord = new route53.TxtRecord(this, 'MailSpfRecord', {
      zone: hostedZone,
      values: [config.spfRecord],
    });
    spfRecord.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const dmarcRecord = new route53.TxtRecord(this, 'MailDmarcRecord', {
      zone: hostedZone,
      recordName: config.dmarcRecordName,
      values: [config.dmarcRecord],
    });
    dmarcRecord.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const certificate = new acm.Certificate(this, 'WildcardCertificate', {
      domainName: config.domainName,
      subjectAlternativeNames: [`*.${config.domainName}`],
      validation: acm.CertificateValidation.fromDns(hostedZone),
    });
    certificate.applyRemovalPolicy(RemovalPolicy.RETAIN);
    this.certificateArn = certificate.certificateArn;

    new ssm.StringParameter(this, 'HostedZoneIdParameter', {
      parameterName: FOUNDATION_SSM_PARAMETERS.hostedZoneId,
      stringValue: hostedZone.hostedZoneId,
      description: `Route 53 hosted zone ID for ${config.domainName}`,
      tier: ssm.ParameterTier.STANDARD,
    });

    new ssm.StringParameter(this, 'HostedZoneNameParameter', {
      parameterName: FOUNDATION_SSM_PARAMETERS.hostedZoneName,
      stringValue: config.domainName,
      description: 'Primary Route 53 hosted zone domain name',
      tier: ssm.ParameterTier.STANDARD,
    });

    new ssm.StringParameter(this, 'WildcardCertArnParameter', {
      parameterName: FOUNDATION_SSM_PARAMETERS.wildcardCertArn,
      stringValue: certificate.certificateArn,
      description: `ACM certificate ARN for ${config.domainName} and *.${config.domainName}`,
      tier: ssm.ParameterTier.STANDARD,
    });
  }
}
