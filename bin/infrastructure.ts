import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { resolveEnvironment } from '../infra/environment.js';
import { FOUNDATION_STACK_NAME, loadFoundationConfig } from '../infra/foundation-config.js';
import { InfraFoundationStack } from '../infra/foundation-stack.js';

const configPath = fileURLToPath(new URL('../config/foundation.json', import.meta.url));
const app = new App();
const foundation = loadFoundationConfig(configPath);
const env = resolveEnvironment(app, process.env);

new InfraFoundationStack(app, FOUNDATION_STACK_NAME, {
  env,
  config: foundation,
});
