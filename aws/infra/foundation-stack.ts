import { DefaultStackSynthesizer, Duration, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { BudgetAlerts, type BudgetAlertsProps } from './budget-alerts.js';
import { FOUNDATION_CERTIFICATE_TAG, FOUNDATION_SSM_PARAMETERS, FOUNDATION_STACK_NAME, type FoundationConfig } from './foundation-config.js';

export interface InfraFoundationStackProps {
  env: NonNullable<StackProps['env']>;
  config: FoundationConfig;
  budget: BudgetAlertsProps;
}

function createRetainedMailRecords(scope: Construct, zone: route53.IHostedZone, config: FoundationConfig): void {
  const ttl = Duration.seconds(300);
  const records = [
    new route53.MxRecord(scope, 'MailMxRecord', {
      zone,
      ttl,
      values: config.mxRecords.map(({ priority, hostName }) => ({ priority, hostName })),
    }),
    new route53.TxtRecord(scope, 'MailSpfRecord', {
      zone,
      ttl,
      values: [config.spfRecord],
    }),
    new route53.TxtRecord(scope, 'MailDmarcRecord', {
      zone,
      ttl,
      recordName: config.dmarcRecordName,
      values: [config.dmarcRecord],
    }),
  ];

  for (const record of records) {
    record.applyRemovalPolicy(RemovalPolicy.RETAIN);
  }
}

function createFoundationParameters(
  scope: Construct,
  hostedZoneId: string,
  domainName: string,
  certificateArn: string,
): void {
  new ssm.StringParameter(scope, 'HostedZoneIdParameter', {
    parameterName: FOUNDATION_SSM_PARAMETERS.hostedZoneId,
    stringValue: hostedZoneId,
    description: `Route 53 hosted zone ID for ${domainName}`,
    tier: ssm.ParameterTier.STANDARD,
  });

  new ssm.StringParameter(scope, 'HostedZoneNameParameter', {
    parameterName: FOUNDATION_SSM_PARAMETERS.hostedZoneName,
    stringValue: domainName,
    description: 'Primary Route 53 hosted zone domain name',
    tier: ssm.ParameterTier.STANDARD,
  });

  new ssm.StringParameter(scope, 'WildcardCertArnParameter', {
    parameterName: FOUNDATION_SSM_PARAMETERS.wildcardCertArn,
    stringValue: certificateArn,
    description: `ACM certificate ARN for ${domainName} and *.${domainName}`,
    tier: ssm.ParameterTier.STANDARD,
  });
}

/**
 * Shared DNS, ACM certificate, SSM parameters, and monthly spend alerts.
 * Retains DNS records and the certificate on deletion or replacement.
 */
export class InfraFoundationStack extends Stack {
  constructor(scope: Construct, id: string, props: InfraFoundationStackProps) {
    super(scope, id, {
      env: props.env,
      terminationProtection: true,
      // The deployment workflow supplies the versioned Lambda asset directly.
      synthesizer: new DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
      description: 'Shared DNS mail records, apex and wildcard ACM certificate, and SSM foundation parameters',
    });

    const { config } = props;
    const hostedZone = route53.HostedZone.fromLookup(this, 'HostedZone', {
      domainName: config.domainName,
    });

    createRetainedMailRecords(this, hostedZone, config);

    const certificate = new acm.Certificate(this, 'WildcardCertificate', {
      domainName: config.domainName,
      subjectAlternativeNames: [`*.${config.domainName}`],
      validation: acm.CertificateValidation.fromDns(hostedZone),
    });
    certificate.applyRemovalPolicy(RemovalPolicy.RETAIN);
    // Keep the generated template within the execution role's certificate tag allowlist.
    Tags.of(certificate).remove('Name');
    Tags.of(certificate).add(FOUNDATION_CERTIFICATE_TAG, FOUNDATION_STACK_NAME);

    createFoundationParameters(this, hostedZone.hostedZoneId, config.domainName, certificate.certificateArn);
    new BudgetAlerts(this, 'BudgetAlerts', props.budget);
  }
}
