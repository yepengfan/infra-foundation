import type { App } from 'aws-cdk-lib';
import { z } from 'zod';

export const SYNTHETIC_ACCOUNT = '000000000000';
export const SYNTHETIC_REGION = 'ap-southeast-2';
export const SYNTHETIC_HOSTED_ZONE_ID = 'Z00000000000000000000';

export const awsAccountSchema = z.string().regex(/^\d{12}$/u, 'AWS account ID must be 12 digits');
export const awsRegionSchema = z.string().regex(/^[a-z]{2}-[a-z]+-\d$/u, 'AWS region must look like ap-southeast-2');

export interface ResolvedEnvironment {
  account: string;
  region: string;
  synthetic: boolean;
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
      throw new Error(`${key} is set but empty. Unset it for offline synthetic synthesis, or provide a valid value.`);
    }
    return undefined;
  }
  return trimmed;
}

function syntheticEnvironment(rawRegion: string | undefined): ResolvedEnvironment {
  return {
    account: SYNTHETIC_ACCOUNT,
    region: rawRegion ? awsRegionSchema.parse(rawRegion) : SYNTHETIC_REGION,
    synthetic: true,
  };
}

/**
 * Resolve target AWS account/region from CDK context or environment variables.
 * Uses synthetic offline defaults only when no real account, empty deploy var,
 * or ambient AWS credential is present.
 */
export function resolveEnvironment(app: App, env: NodeJS.ProcessEnv): ResolvedEnvironment {
  const rawAccount =
    readContextValue(app, 'account') ??
    readEnvValue(env, 'AWS_ACCOUNT_ID', true) ??
    readEnvValue(env, 'CDK_DEFAULT_ACCOUNT', false);
  const rawRegion =
    readContextValue(app, 'region') ??
    readEnvValue(env, 'AWS_REGION', true) ??
    readEnvValue(env, 'CDK_DEFAULT_REGION', false);

  if (!rawAccount) {
    if (env.AWS_ACCESS_KEY_ID?.trim() || env.AWS_WEB_IDENTITY_TOKEN_FILE?.trim()) {
      throw new Error(
        'AWS credentials are present in the environment, so offline synthetic synthesis is disabled. Set AWS_ACCOUNT_ID, CDK_DEFAULT_ACCOUNT, or -c account=...',
      );
    }
    return syntheticEnvironment(rawRegion);
  }

  const account = awsAccountSchema.parse(rawAccount);
  if (account === SYNTHETIC_ACCOUNT) {
    return syntheticEnvironment(rawRegion);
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

/** Populate a synthetic hosted-zone lookup entry only for offline synthesis. */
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
