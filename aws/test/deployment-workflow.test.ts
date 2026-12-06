import { readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { data, Evaluator, Lexer, Parser } from '@actions/expressions';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Result = 'success' | 'failure' | 'skipped' | 'cancelled';
type Outcome = { result: Result; outputs?: Record<string, string> };
type Job = { if?: string; needs?: string; environment?: string; uses?: string; concurrency?: unknown };
type Workflow = {
  on: { push?: { branches: string[]; paths: string[] }; pull_request?: { paths: string[] } };
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  jobs: Record<string, Job>;
};

function workflow(name: string) {
  return parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as Workflow;
}

const aws = workflow('deploy-aws');
const gcp = workflow('deploy-gcp');

const automatic = {
  event_name: 'push',
  ref: 'refs/heads/main',
};
const manual = { event_name: 'workflow_dispatch', ref: 'refs/heads/main' };
const deploy = { deploy: 'true' };
const matchingTrust = { trust_status: 'match' };
const changedPlan = { has_changes: 'true' };
type Run = {
  workflow?: Workflow;
  github?: typeof automatic | typeof manual;
  cancelled?: boolean;
  validation?: Result;
  source?: Outcome;
  trust?: Outcome;
  plan?: Outcome;
};

function eligible(jobs: Workflow['jobs'], job: Job, github: typeof automatic, outcomes: Record<string, Outcome>, cancelled: boolean) {
  const needs = job.needs ? { [job.needs]: outcomes[job.needs] } : {};
  // GitHub supplies only direct dependencies in needs, while success() includes ancestors.
  let successful = !cancelled;
  for (let ancestor = job.needs; ancestor; ancestor = jobs[ancestor]!.needs) {
    successful &&= outcomes[ancestor]?.result === 'success';
  }
  const status = (name: string, value: boolean) => ({
    name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(value),
  });
  const functions = [status('success', successful), status('cancelled', cancelled)];
  const condition = (job.if ?? 'true').trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const expression = /\b(?:always|cancelled|failure|success)\s*\(/i.test(condition)
    ? condition : `success() && (${condition})`;
  const { tokens } = new Lexer(expression).lex();
  const ast = new Parser(tokens, ['github', 'needs'], functions).parse();
  const context = JSON.parse(JSON.stringify({ github, needs }), data.reviver) as data.Dictionary;
  const result = new Evaluator(ast, context, new Map(functions.map(fn => [fn.name, fn]))).evaluate();
  return result instanceof data.BooleanData && result.value;
}

function simulate({
  workflow = aws,
  github = automatic,
  cancelled = false,
  validation = 'success',
  source = { result: 'success', outputs: deploy },
  trust = { result: 'success', outputs: matchingTrust },
  plan = { result: 'success', outputs: changedPlan },
}: Run = {}) {
  const fixtures: Record<string, Outcome> = {
    'validate-revision': { result: validation },
    'check-deployment-source': source,
    'check-deployment-trust': trust,
    plan,
    apply: { result: 'success' },
  };
  const outcomes: Record<string, Outcome> = {};
  const scheduled: string[] = [];
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (eligible(workflow.jobs, job, github, outcomes, cancelled)) {
      scheduled.push(name);
      outcomes[name] = fixtures[name]!;
    } else {
      outcomes[name] = { result: 'skipped' };
    }
  }
  return scheduled;
}

describe.each([['AWS', aws, 'aws-production'], ['GCP', gcp, 'gcp-production']] as const)('%s deployment conditions', (platform, workflow, environment) => {
  const throughValidation = ['validate-revision'];
  const throughSource = [...throughValidation, 'check-deployment-source'];
  const throughTrust = [...throughSource, 'check-deployment-trust'];
  const throughPlan = [...throughTrust, 'plan'];

  it('runs the same required validation and protected stages for push and dispatch', () => {
    expect(simulate({ workflow })).toEqual([...throughPlan, 'apply']);
    expect(simulate({ workflow, github: manual })).toEqual([...throughPlan, 'apply']);
    expect(workflow.jobs.apply?.environment).toBe(environment);
  });

  it('requires same-revision validation for manual deployment on main', () => {
    expect(workflow.jobs['check-deployment-source']?.needs).toBe('validate-revision');
    expect(workflow.jobs['validate-revision']?.uses).toBe(`./.github/workflows/validate-${platform.toLowerCase()}.yml`);
    expect(simulate({ workflow, github: { ...manual, ref: 'refs/heads/feature' } })).toEqual([]);
  });

  it('cannot reach deployment stages while the newer revision is still validating', () => {
    const sourceJob = workflow.jobs['check-deployment-source']!;
    expect(eligible(workflow.jobs, sourceJob, automatic, {}, false)).toBe(false);
    expect(eligible(workflow.jobs, sourceJob, automatic, { 'validate-revision': { result: 'success' } }, false)).toBe(true);
  });

  it.each(['failure', 'skipped', 'cancelled'] as const)('blocks a %s required gate', result => {
    expect(simulate({ workflow, github: manual, validation: result })).toEqual(throughValidation);
    expect(simulate({ workflow, validation: result })).toEqual(throughValidation);
    expect(simulate({ workflow, source: { result, outputs: deploy } })).toEqual(throughSource);
    expect(simulate({ workflow, trust: { result, outputs: matchingTrust } })).toEqual(throughTrust);
    expect(simulate({ workflow, plan: { result, outputs: changedPlan } })).toEqual(throughPlan);
  });

  it('blocks cancelled runs and deployments outside platform scope', () => {
    expect(simulate({ workflow, cancelled: true })).toEqual([]);
    expect(simulate({ workflow, source: { result: 'success', outputs: { deploy: 'false' } } })).toEqual(throughSource);
  });

  it('blocks each downstream job after cancellation, even with successful prerequisites', () => {
    const outcomes: Record<string, Outcome> = {
      'validate-revision': { result: 'success' },
      'check-deployment-source': { result: 'success', outputs: deploy },
      'check-deployment-trust': { result: 'success', outputs: matchingTrust },
      plan: { result: 'success', outputs: changedPlan },
    };
    for (const job of ['check-deployment-trust', 'plan', 'apply']) {
      expect(eligible(workflow.jobs, workflow.jobs[job]!, manual, outcomes, true)).toBe(false);
    }
  });

  it('stops after stale or unreadable trust and skips apply for an empty plan', () => {
    if (platform === 'AWS') {
      expect(simulate({ workflow, trust: { result: 'success', outputs: { trust_status: 'stale' } } })).toEqual(throughTrust);
    }
    expect(simulate({ workflow, trust: { result: 'failure' } })).toEqual(throughTrust);
    expect(simulate({ workflow, plan: { result: 'success', outputs: { has_changes: 'false' } } })).toEqual(throughPlan);
  });
});

describe('independent platform routing', () => {
  it('binds the AWS trust check and plan to the same prefixed environment', () => {
    expect(aws.jobs['check-deployment-trust']?.environment).toBe('aws-production-plan');
    expect(aws.jobs.plan?.environment).toBe('aws-production-plan');
  });

  it.each([
    [['aws/bin/github.ts'], [true, false]],
    [['gcp/main.tf'], [false, true]],
    [['aws/bin/github.ts', 'gcp/main.tf'], [true, true]],
    [['README.md', 'aws/README.md', 'gcp/docs/deployment.md'], [false, false]],
    [['.github/scripts/deployment-source.sh'], [true, true]],
  ] as const)('routes %j to only affected platforms', (paths, expected) => {
    function match(patterns: string[]) {
      return paths.some(path => patterns.reduce((included, pattern) => {
        const excluded = pattern.startsWith('!');
        return matchesGlob(path, excluded ? pattern.slice(1) : pattern) ? !excluded : included;
      }, false));
    }
    expect([aws, gcp].map(config => match(config.on.push!.paths))).toEqual(expected);
    expect(['aws', 'gcp'].map(platform => match(workflow(`validate-${platform}`).on.pull_request!.paths))).toEqual(expected);
  });

  it('keeps approval waits outside any GitHub concurrency group', () => {
    for (const workflow of [aws, gcp]) {
      expect(workflow.concurrency).toBeUndefined();
      expect(workflow.jobs.apply?.concurrency).toBeUndefined();
      expect(workflow.jobs.plan?.concurrency).toBeUndefined();
    }
  });
});
