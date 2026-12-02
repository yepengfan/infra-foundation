import { App } from 'aws-cdk-lib';
import {
  FOUNDATION_STACK_NAME,
  ensureOfflineHostedZoneContext,
  loadFoundationConfig,
  resolveEnvironment,
} from '../infra/foundation-config.js';
import { InfraFoundationStack } from '../infra/foundation-stack.js';

const app = new App();
const foundation = loadFoundationConfig();
const resolved = resolveEnvironment(app);
ensureOfflineHostedZoneContext(app, resolved, foundation.domainName);

new InfraFoundationStack(app, FOUNDATION_STACK_NAME, {
  env: { account: resolved.account, region: resolved.region },
  config: foundation,
});
