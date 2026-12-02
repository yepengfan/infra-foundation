import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FOUNDATION_STACK_NAME } from '../infra/foundation-config.js';

const offlineAwsEnv = {
  ...process.env,
  AWS_EC2_METADATA_DISABLED: 'true',
  AWS_ACCESS_KEY_ID: '',
  AWS_SECRET_ACCESS_KEY: '',
  AWS_SESSION_TOKEN: '',
  AWS_PROFILE: '',
  AWS_DEFAULT_PROFILE: '',
  AWS_ACCOUNT_ID: '',
  AWS_REGION: '',
  CDK_DEFAULT_ACCOUNT: '',
  CDK_DEFAULT_REGION: '',
  AWS_CONFIG_FILE: '/dev/null',
  AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
};

describe('CDK entrypoint', { timeout: 60_000 }, () => {
  it('synthesizes InfraFoundation completely offline with terminationProtection enabled', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-foundation-synth-'));
    try {
      const result = spawnSync(
        'npx',
        ['--no-install', 'cdk', 'synth', '--no-lookups', '--quiet', '--output', outDir],
        { encoding: 'utf8', env: offlineAwsEnv },
      );
      expect(result.status, result.stderr).toBe(0);

      const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8')) as {
        artifacts: Record<string, { type: string; properties?: { terminationProtection?: boolean } }>;
      };
      expect(manifest.artifacts[FOUNDATION_STACK_NAME]?.type).toBe('aws:cloudformation:stack');
      expect(manifest.artifacts[FOUNDATION_STACK_NAME]?.properties?.terminationProtection).toBe(true);
      expect(fs.existsSync(path.join(outDir, `${FOUNDATION_STACK_NAME}.template.json`))).toBe(true);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
