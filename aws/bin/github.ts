import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { resolveEnvironment } from '../infra/environment.js';
import { loadFoundationConfig } from '../infra/foundation-config.js';
import { loadGitHubConfig } from '../infra/github-config.js';
import { GITHUB_TRUST_STACK_NAME, GitHubTrustStack } from '../infra/github-stack.js';

const foundationConfigPath = fileURLToPath(new URL('../config/foundation.json', import.meta.url));
const githubConfigPath = fileURLToPath(new URL('../config/github.json', import.meta.url));

const app = new App();
// The CDK CLI supplies a default region even when the operator has not selected one.
for (const [context, variable] of [['account', 'AWS_ACCOUNT_ID'], ['region', 'AWS_REGION']] as const) {
  if (app.node.tryGetContext(context) == null && process.env[variable] === undefined) {
    throw new Error(`Set ${variable} or pass -c ${context}=... to synthesize the GitHub trust stack.`);
  }
}
const env = resolveEnvironment(app, process.env);
new GitHubTrustStack(app, GITHUB_TRUST_STACK_NAME, {
  env,
  foundation: loadFoundationConfig(foundationConfigPath),
  github: loadGitHubConfig(env.region, githubConfigPath),
  legacyEnvironmentTrust: app.node.tryGetContext('legacyEnvironmentTrust') === 'true',
});
