import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { answerSystem, gateFailures, graderPrompt, loadScenarios, planRuns, summarize, type Graded, type PlannedRun } from '../../tools/skillEvals';

// The skill-eval runner's pure part: which runs it plans, what each run is shown, and how it scores (no API calls here).
const SKILLS = resolve(__dirname, '../../skills');

describe('skill evals', () => {
  it('every eval file names a skill that exists and each scenario has behaviours to grade', () => {
    const all = loadScenarios(SKILLS);
    expect(all.size).toBeGreaterThanOrEqual(19);
    for (const [skill, list] of all) {
      expect(answerSystem(SKILLS, { skill, index: 0, arm: 'with', scenario: list[0] })).toContain(`<skill name="${skill}">`);
      for (const s of list) { expect(s.query.length).toBeGreaterThan(10); expect(s.expected_behavior.length).toBeGreaterThan(0); }
    }
  });

  it('plans each scenario with and without the skill; only the with-skill run sees it, references included', () => {
    const runs = planRuns(loadScenarios(SKILLS, ['using-cappz-marketplace']), 1);
    expect(runs.map((r) => r.arm)).toEqual(['with', 'without']);
    expect(answerSystem(SKILLS, runs[0])).toContain('<file path="using-cappz-marketplace/reference/catalog.md">');
    expect(answerSystem(SKILLS, runs[1])).not.toContain('<skill');
    expect(graderPrompt(runs[0], 'my answer')).toMatch(/<answer>\nmy answer\n<\/answer>[\s\S]*0\. /);
  });

  it('scores partly as half, and gates a skill that meets too little or adds nothing', () => {
    const scenario = { skills: ['s'], query: 'q', files: [], expected_behavior: ['a', 'b'] };
    const run = (arm: 'with' | 'without'): PlannedRun => ({ skill: 's', index: 0, arm, scenario });
    const g = (arm: 'with' | 'without', mets: Array<'yes' | 'partly' | 'no'>): Graded => ({ run: run(arm), answer: '', verdicts: mets.map((met, i) => ({ behavior: String(i), met, reason: '' })) });
    const [good] = summarize([g('with', ['yes', 'partly']), g('without', ['no', 'no'])]);
    expect(good).toMatchObject({ withSkill: 0.75, withoutSkill: 0, lift: 0.75, errors: 0 });
    expect(gateFailures([good], 0.7)).toEqual([]);
    expect(gateFailures([good], 0.8)).toEqual([expect.stringMatching(/minimum 0.8/)]);
    const [flat] = summarize([g('with', ['yes', 'yes']), g('without', ['yes', 'yes'])]);
    expect(gateFailures([flat], 0.8)).toEqual([expect.stringMatching(/no better with the skill/)]);
  });
});
