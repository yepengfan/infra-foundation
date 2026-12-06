import { readFileSync } from 'node:fs';
import { data, Evaluator, Lexer, Parser } from '@actions/expressions';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type Result = 'success' | 'failure' | 'skipped' | 'cancelled';
type Outcome = { result: Result; outputs?: Record<string, string> };
type Job = { if?: string; needs?: string; environment?: string; uses?: string };

const { jobs } = parse(readFileSync(
  new URL('../../.github/workflows/deploy-aws.yml', import.meta.url), 'utf8',
)) as { jobs: Record<string, Job> };

const automatic = {
  event_name: 'workflow_run',
  ref: 'refs/heads/main',
  repository_id: '1480358202',
  event: { workflow_run: { conclusion: 'success', event: 'push', head_branch: 'main', head_repository: { id: 1480358202 } } },
};
const manual = { event_name: 'workflow_dispatch', ref: 'refs/heads/main', event: {} };
const deploy = { deploy: 'true' };
const matchingTrust = { trust_status: 'match' };
const changedPlan = { has_changes: 'true' };
type Run = {
  github?: typeof automatic | typeof manual;
  cancelled?: boolean;
  validation?: Result;
  source?: Outcome;
  trust?: Outcome;
  plan?: Outcome;
};

function eligible(job: Job, github: typeof automatic | typeof manual, outcomes: Record<string, Outcome>, cancelled: boolean) {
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
  github = automatic,
  cancelled = false,
  validation = 'success',
  source = { result: 'success', outputs: deploy },
  trust = { result: 'success', outputs: matchingTrust },
  plan = { result: 'success', outputs: changedPlan },
}: Run = {}) {
  const fixtures: Record<string, Outcome> = {
    'validate-dispatch': { result: validation },
    'check-deployment-source': source,
    'check-deployment-trust': trust,
    plan,
    apply: { result: 'success' },
  };
  const outcomes: Record<string, Outcome> = {};
  const scheduled: string[] = [];
  for (const [name, job] of Object.entries(jobs)) {
    if (eligible(job, github, outcomes, cancelled)) {
      scheduled.push(name);
      outcomes[name] = fixtures[name]!;
    } else {
      outcomes[name] = { result: 'skipped' };
    }
  }
  return scheduled;
}

describe('Deploy AWS job conditions', () => {
  const throughSource = ['check-deployment-source'];
  const throughTrust = [...throughSource, 'check-deployment-trust'];
  const throughPlan = [...throughTrust, 'plan'];

  it('schedules the full automatic path when dispatch validation is skipped', () => {
    expect(simulate()).toEqual([...throughPlan, 'apply']);
    expect(jobs.apply?.environment).toBe('production');
  });

  it('requires same-revision validation for manual deployment on main', () => {
    expect(simulate({ github: manual })).toEqual(['validate-dispatch', ...throughPlan, 'apply']);
    expect(jobs['check-deployment-source']?.needs).toBe('validate-dispatch');
    expect(jobs['validate-dispatch']?.uses).toBe('./.github/workflows/validate-aws.yml');
    expect(simulate({ github: { ...manual, ref: 'refs/heads/feature' } })).toEqual([]);
  });

  it.each(['failure', 'skipped', 'cancelled'] as const)('blocks a %s required gate', result => {
    expect(simulate({ github: manual, validation: result })).toEqual(['validate-dispatch']);
    expect(simulate({ source: { result, outputs: deploy } })).toEqual(throughSource);
    expect(simulate({ trust: { result, outputs: matchingTrust } })).toEqual(throughTrust);
    expect(simulate({ plan: { result, outputs: changedPlan } })).toEqual(throughPlan);
  });

  it('blocks cancelled runs, ineligible pushes and deployments outside AWS scope', () => {
    expect(simulate({ cancelled: true })).toEqual([]);
    expect(simulate({ github: {
      ...automatic,
      event: { workflow_run: { ...automatic.event.workflow_run, conclusion: 'failure' } },
    } })).toEqual([]);
    expect(simulate({ source: { result: 'success', outputs: { deploy: 'false' } } })).toEqual(throughSource);
  });

  it('blocks each downstream job after cancellation, even with successful prerequisites', () => {
    const outcomes: Record<string, Outcome> = {
      'validate-dispatch': { result: 'success' },
      'check-deployment-source': { result: 'success', outputs: deploy },
      'check-deployment-trust': { result: 'success', outputs: matchingTrust },
      plan: { result: 'success', outputs: changedPlan },
    };
    for (const job of ['check-deployment-trust', 'plan', 'apply']) {
      expect(eligible(jobs[job]!, manual, outcomes, true)).toBe(false);
    }
  });

  it('stops after stale or unreadable trust and skips apply for an empty plan', () => {
    expect(simulate({ trust: { result: 'success', outputs: { trust_status: 'stale' } } })).toEqual(throughTrust);
    expect(simulate({ trust: { result: 'failure' } })).toEqual(throughTrust);
    expect(simulate({ plan: { result: 'success', outputs: { has_changes: 'false' } } })).toEqual(throughPlan);
  });
});
