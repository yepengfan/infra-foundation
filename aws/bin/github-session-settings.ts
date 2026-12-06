import { fileURLToPath } from 'node:url';
import { awsAccountSchema, awsRegionSchema } from '../infra/environment.js';
import { loadGitHubConfig } from '../infra/github-config.js';

const account = awsAccountSchema.safeParse(process.env.AWS_ACCOUNT_ID);
const region = awsRegionSchema.safeParse(process.env.AWS_REGION);
if (!account.success || !region.success) {
  throw new Error('Set the AWS_ACCOUNT_ID and AWS_REGION repository secrets before enabling deployment.');
}

const job = process.argv[2];
if (job !== 'plan' && job !== 'apply') {
  throw new Error('Select plan or apply.');
}

const configPath = fileURLToPath(new URL('../config/github.json', import.meta.url));
const github = loadGitHubConfig(region.data, configPath);
const roleArn = (name: string) => `arn:aws:iam::${account.data}:role/${name}`;
const budget = process.env.DEPLOY_TARGET === 'budget';

console.log(`role_arn=${roleArn(budget ? `infra-foundation-budget-${region.data}-${job}`
  : job === 'plan' ? github.planRoleName : github.applyRoleName)}`);
if (job === 'plan') {
  console.log(`execution_role=${roleArn(budget ? `infra-foundation-budget-${region.data}-execution` : github.executionRoleName)}`);
}
