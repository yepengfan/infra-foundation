import { readFileSync } from 'node:fs';
import type { App } from 'aws-cdk-lib';
import { z } from 'zod';

export const FOUNDATION_STACK_NAME = 'InfraFoundation';

export const FOUNDATION_SSM_PARAMETERS = {
  hostedZoneId: '/foundation/hosted-zone-id',
  hostedZoneName: '/foundation/hosted-zone-name',
  wildcardCertArn: '/foundation/wildcard-cert-arn',
} as const;

export const SYNTHETIC_ACCOUNT = '000000000000';
export const SYNTHETIC_REGION = 'ap-southeast-2';
export const SYNTHETIC_HOSTED_ZONE_ID = 'Z00000000000000000000';

export const awsAccountSchema = z.string().regex(/^\d{12}$/u, 'AWS account ID must be 12 digits');
export const awsRegionSchema = z.string().regex(/^[a-z]{2}-[a-z]+-\d$/u, 'AWS region must look like ap-southeast-2');

const domainNameSchema = z
  .string()
  .min(3)
  .max(253)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/u, 'Must be a lowercase DNS domain name without trailing dot');

const mxRecordSchema = z.object({
  priority: z.number().int().min(0).max(65535),
  hostName: domainNameSchema,
}).strict();

export const foundationConfigSchema = z.object({
  domainName: domainNameSchema,
  mxRecords: z.array(mxRecordSchema).min(1),
  spfRecord: z.string().startsWith('v=spf1 ').max(255),
  dmarcRecordName: z.string().regex(/^_dmarc$/u),
  dmarcRecord: z.string().startsWith('v=DMARC1;').max(255),
}).strict();

export type FoundationConfig = z.infer<typeof foundationConfigSchema>;

export interface ResolvedEnvironment {
  account: string;
  region: string;
  synthetic: boolean;
}

export function loadFoundationConfig(configPath = 'config/foundation.json'): FoundationConfig {
  return foundationConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')));
}

export function hostedZoneContextKey(account: string, region: string, domainName: string): string {
  return `hosted-zone:account=${account}:domainName=${domainName}:region=${region}`;
}

function contextString(app: App, key: string): string | undefined {
  const value = app.node.tryGetContext(key);
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`CDK context "${key}" must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`CDK context "${key}" is set but empty.`);
  }
  return trimmed;
}

function envString(env: NodeJS.ProcessEnv, key: string, rejectEmpty: boolean): string | undefined {
  const value = env[key];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) {
    if (rejectEmpty) {
      throw new Error(`${key} is set but empty. Unset it for offline synthetic synthesis, or provide a valid value.`);
    }
    return undefined;
  }
  return trimmed;
}

export function resolveEnvironment(app: App, env: NodeJS.ProcessEnv = process.env): ResolvedEnvironment {
  const rawAccount =
    contextString(app, 'account') ??
    envString(env, 'AWS_ACCOUNT_ID', true) ??
    envString(env, 'CDK_DEFAULT_ACCOUNT', false);
  const rawRegion =
    contextString(app, 'region') ??
    envString(env, 'AWS_REGION', true) ??
    envString(env, 'CDK_DEFAULT_REGION', false);

  if (!rawAccount) {
    if (env.AWS_ACCESS_KEY_ID?.trim() || env.AWS_WEB_IDENTITY_TOKEN_FILE?.trim()) {
      throw new Error(
        'AWS credentials are present in the environment, so offline synthetic synthesis is disabled. Set AWS_ACCOUNT_ID, CDK_DEFAULT_ACCOUNT, or -c account=...',
      );
    }
    const region = rawRegion ? awsRegionSchema.parse(rawRegion) : SYNTHETIC_REGION;
    return { account: SYNTHETIC_ACCOUNT, region, synthetic: true };
  }

  const account = awsAccountSchema.parse(rawAccount);
  if (account === SYNTHETIC_ACCOUNT) {
    const region = rawRegion ? awsRegionSchema.parse(rawRegion) : SYNTHETIC_REGION;
    return { account, region, synthetic: true };
  }

  if (!rawRegion) {
    throw new Error('Set AWS_REGION, CDK_DEFAULT_REGION, or -c region=... when synthesizing for a target AWS account.');
  }

  return {
    account,
    region: awsRegionSchema.parse(rawRegion),
    synthetic: false,
  };
}

export function ensureOfflineHostedZoneContext(
  app: App,
  resolved: ResolvedEnvironment,
  domainName: string,
): void {
  if (!resolved.synthetic) return;
  const key = hostedZoneContextKey(resolved.account, resolved.region, domainName);
  if (app.node.tryGetContext(key) === undefined) {
    app.node.setContext(key, {
      Id: `/hostedzone/${SYNTHETIC_HOSTED_ZONE_ID}`,
      Name: `${domainName}.`,
    });
  }
}
