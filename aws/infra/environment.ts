import type { App } from 'aws-cdk-lib';
import { z } from 'zod';

export const awsAccountSchema = z.string().regex(/^\d{12}$/u, 'AWS account ID must be 12 digits');
export const awsRegionSchema = z.string().regex(/^[a-z]{2}-[a-z]+-\d$/u, 'AWS region must look like ap-southeast-2');

export interface TargetEnvironment {
  account: string;
  region: string;
}

export function hostedZoneContextKey(account: string, region: string, domainName: string): string {
  return `hosted-zone:account=${account}:domainName=${domainName}:region=${region}`;
}

function readContextValue(app: App, key: string): string | undefined {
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

function readEnvValue(env: NodeJS.ProcessEnv, key: string, rejectEmpty: boolean): string | undefined {
  const value = env[key];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) {
    if (rejectEmpty) {
      throw new Error(`${key} is set but empty.`);
    }
    return undefined;
  }
  return trimmed;
}

/** Resolve required AWS account and region from CDK context or environment variables. */
export function resolveEnvironment(app: App, env: NodeJS.ProcessEnv): TargetEnvironment {
  const rawAccount =
    readContextValue(app, 'account') ??
    readEnvValue(env, 'AWS_ACCOUNT_ID', true) ??
    readEnvValue(env, 'CDK_DEFAULT_ACCOUNT', false);
  if (!rawAccount) {
    throw new Error('Set AWS_ACCOUNT_ID, CDK_DEFAULT_ACCOUNT, or -c account=... to a 12-digit AWS account ID.');
  }

  const rawRegion =
    readContextValue(app, 'region') ??
    readEnvValue(env, 'AWS_REGION', true) ??
    readEnvValue(env, 'CDK_DEFAULT_REGION', false);
  if (!rawRegion) {
    throw new Error('Set AWS_REGION, CDK_DEFAULT_REGION, or -c region=... to a valid AWS region.');
  }

  return {
    account: awsAccountSchema.parse(rawAccount),
    region: awsRegionSchema.parse(rawRegion),
  };
}
