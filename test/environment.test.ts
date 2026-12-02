import { App } from 'aws-cdk-lib';
import { describe, expect, it } from 'vitest';
import {
  SYNTHETIC_ACCOUNT,
  SYNTHETIC_HOSTED_ZONE_ID,
  SYNTHETIC_REGION,
  ensureOfflineHostedZoneContext,
  hostedZoneContextKey,
  resolveEnvironment,
} from '../infra/environment.js';

const domainName = 'yepengfan.com';

describe('environment resolution', () => {
  it('uses synthetic offline defaults and injects hosted-zone context when no real account is supplied', () => {
    const app = new App();
    const resolved = resolveEnvironment(app, {});
    expect(resolved).toEqual({
      account: SYNTHETIC_ACCOUNT,
      region: SYNTHETIC_REGION,
      synthetic: true,
    });

    ensureOfflineHostedZoneContext(app, resolved, domainName);
    expect(app.node.tryGetContext(hostedZoneContextKey(SYNTHETIC_ACCOUNT, SYNTHETIC_REGION, domainName))).toEqual({
      Id: `/hostedzone/${SYNTHETIC_HOSTED_ZONE_ID}`,
      Name: `${domainName}.`,
    });
  });

  it('requires region and refuses synthetic hosted-zone injection for a target AWS account', () => {
    expect(() => resolveEnvironment(new App(), { AWS_ACCOUNT_ID: '111122223333' })).toThrow(/AWS_REGION/u);

    const app = new App();
    const resolved = resolveEnvironment(app, {
      AWS_ACCOUNT_ID: '111122223333',
      AWS_REGION: 'ap-southeast-2',
    });
    expect(resolved).toEqual({
      account: '111122223333',
      region: 'ap-southeast-2',
      synthetic: false,
    });

    ensureOfflineHostedZoneContext(app, resolved, domainName);
    expect(app.node.tryGetContext(hostedZoneContextKey('111122223333', 'ap-southeast-2', domainName))).toBeUndefined();
  });

  it('prefers CDK context over env vars and falls back to CDK_DEFAULT_* when AWS_* are unset', () => {
    const fromContext = resolveEnvironment(new App({ context: { account: '222233334444', region: 'us-east-1' } }), {
      AWS_ACCOUNT_ID: '111122223333',
      AWS_REGION: 'ap-southeast-2',
    });
    expect(fromContext).toEqual({
      account: '222233334444',
      region: 'us-east-1',
      synthetic: false,
    });

    const fromDefaults = resolveEnvironment(new App(), {
      CDK_DEFAULT_ACCOUNT: '111122223333',
      CDK_DEFAULT_REGION: 'ap-southeast-2',
    });
    expect(fromDefaults).toEqual({
      account: '111122223333',
      region: 'ap-southeast-2',
      synthetic: false,
    });
  });

  it('fails closed on empty AWS_ACCOUNT_ID, AWS_REGION, or CDK context values', () => {
    expect(() =>
      resolveEnvironment(new App(), {
        AWS_ACCOUNT_ID: '',
        CDK_DEFAULT_ACCOUNT: '111122223333',
        CDK_DEFAULT_REGION: 'ap-southeast-2',
      }),
    ).toThrow(/AWS_ACCOUNT_ID/u);

    expect(() => resolveEnvironment(new App(), { AWS_ACCOUNT_ID: '   ' })).toThrow(/AWS_ACCOUNT_ID/u);

    expect(() =>
      resolveEnvironment(new App(), {
        AWS_ACCOUNT_ID: '111122223333',
        AWS_REGION: '',
        CDK_DEFAULT_REGION: 'ap-southeast-2',
      }),
    ).toThrow(/AWS_REGION/u);

    expect(() => resolveEnvironment(new App(), { AWS_REGION: '  ' })).toThrow(/AWS_REGION/u);
    expect(() => resolveEnvironment(new App({ context: { account: '' } }), {})).toThrow(/account/u);
    expect(() => resolveEnvironment(new App({ context: { region: '  ' } }), {})).toThrow(/region/u);
  });

  it('fails closed when ambient AWS credentials are present without an account', () => {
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
});
