import { readFileSync } from 'node:fs';
import { z } from 'zod';

const githubConfigSchema = z
  .object({
    repositorySubject: z.string().regex(/^repo:[a-zA-Z0-9_.-]+@\d+\/[a-zA-Z0-9_.-]+@\d+$/u),
  })
  .strict();

export function loadGitHubConfig(region: string, configPath: string) {
  const config = githubConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')));
  return {
    ...config,
    planRoleName: `infra-foundation-${region}-plan`,
    applyRoleName: `infra-foundation-${region}-apply`,
    executionRoleName: 'infra-foundation-execution',
  };
}

export type GitHubConfig = ReturnType<typeof loadGitHubConfig>;
