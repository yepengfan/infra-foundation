import { App } from 'aws-cdk-lib';
import { describe, expect, it } from 'vitest';
import { resolveEnvironment } from '../infra/environment.js';

describe('environment resolution', () => {
  it('resolves explicit account and region from env vars, CDK defaults, or CDK context', () => {
    expect(
      resolveEnvironment(new App(), {
        AWS_ACCOUNT_ID: '111122223333',
        AWS_REGION: 'ap-southeast-2',
      }),
    ).toEqual({
      account: '111122223333',
      region: 'ap-southeast-2',
    });

    expect(
      resolveEnvironment(new App(), {
        CDK_DEFAULT_ACCOUNT: '111122223333',
        CDK_DEFAULT_REGION: 'ap-southeast-2',
      }),
    ).toEqual({
      account: '111122223333',
      region: 'ap-southeast-2',
    });

    expect(
      resolveEnvironment(new App({ context: { account: '222233334444', region: 'us-east-1' } }), {
        AWS_ACCOUNT_ID: '111122223333',
        AWS_REGION: 'ap-southeast-2',
      }),
    ).toEqual({
      account: '222233334444',
      region: 'us-east-1',
    });
  });

  it('fails when account or region is missing', () => {
    expect(() => resolveEnvironment(new App(), {})).toThrow(/AWS_ACCOUNT_ID/u);
    expect(() => resolveEnvironment(new App(), { AWS_REGION: 'ap-southeast-2' })).toThrow(/AWS_ACCOUNT_ID/u);
    expect(() => resolveEnvironment(new App(), { AWS_ACCOUNT_ID: '111122223333' })).toThrow(/AWS_REGION/u);
  });

  it('fails when account or region is empty or whitespace, including alongside CDK_DEFAULT_*', () => {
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
        AWS_REGION: 'ap-southeast-2',
      }),
    ).toThrow(/AWS_ACCOUNT_ID/u);

    expect(() =>
      resolveEnvironment(new App(), {
        AWS_ACCOUNT_ID: '111122223333',
        AWS_REGION: '',
        CDK_DEFAULT_REGION: 'ap-southeast-2',
      }),
    ).toThrow(/AWS_REGION/u);

    expect(() => resolveEnvironment(new App({ context: { account: '' } }), {})).toThrow(/account/u);
    expect(() => resolveEnvironment(new App({ context: { account: '111122223333', region: '  ' } }), {})).toThrow(
      /region/u,
    );
  });

  it('fails when account or region is malformed', () => {
    expect(() =>
      resolveEnvironment(new App(), {
        AWS_ACCOUNT_ID: '1234',
        AWS_REGION: 'ap-southeast-2',
      }),
    ).toThrow(/12 digits/u);

    expect(() =>
      resolveEnvironment(new App(), {
        AWS_ACCOUNT_ID: '111122223333',
        AWS_REGION: 'not-a-region',
      }),
    ).toThrow(/AWS region/u);
  });
});
