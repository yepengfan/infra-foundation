import { App } from 'aws-cdk-lib';
import { ensureOfflineHostedZoneContext, resolveEnvironment } from '../infra/environment.js';
import { FOUNDATION_STACK_NAME, loadFoundationConfig } from '../infra/foundation-config.js';
import { InfraFoundationStack } from '../infra/foundation-stack.js';

const app = new App();
const foundation = loadFoundationConfig('config/foundation.json');
const resolved = resolveEnvironment(app, process.env);
ensureOfflineHostedZoneContext(app, resolved, foundation.domainName);

new InfraFoundationStack(app, FOUNDATION_STACK_NAME, {
  env: { account: resolved.account, region: resolved.region },
  config: foundation,
});
