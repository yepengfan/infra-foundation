import { fileURLToPath } from 'node:url';
import { resolveBudgetSettings } from '../infra/budget-alerts-config.js';
import { awsAccountSchema, awsRegionSchema } from '../infra/environment.js';
import { loadGitHubConfig } from '../infra/github-config.js';

const account = awsAccountSchema.safeParse(process.env.AWS_ACCOUNT_ID);
const region = awsRegionSchema.safeParse(process.env.AWS_REGION);
if (!account.success || !region.success) {
  throw new Error('Set the AWS_ACCOUNT_ID and AWS_REGION repository secrets before enabling deployment.');
}

const job = process.argv[2];
if (job !== 'preflight' && job !== 'plan' && job !== 'apply') {
  throw new Error('Select preflight, plan, or apply.');
}
if (job !== 'apply') {
  try {
    resolveBudgetSettings(process.env);
  } catch {
    throw new Error('Invalid budget settings. Check the renewal month and threshold inputs (aws/docs/github-actions.md).');
  }
}

const configPath = fileURLToPath(new URL('../config/github.json', import.meta.url));
const github = loadGitHubConfig(region.data, configPath);
const roleArn = (name: string) => `arn:aws:iam::${account.data}:role/${name}`;
console.log(`role_arn=${roleArn(job === 'apply' ? github.applyRoleName : github.planRoleName)}`);
if (job === 'plan') {
  console.log(`execution_role=${roleArn(github.executionRoleName)}`);
}
