/**
 * Runs the skill evaluations (skills/evals) on a model, with and without each skill, and grades every expected
 * behaviour. It calls the Claude API and costs money, so it prints the plan and stops unless --yes is given.
 *
 *   npx vite-node tools/run-skill-evals.ts                                  # plan only: runs, calls, rough cost
 *   npx vite-node tools/run-skill-evals.ts --yes                            # every skill
 *   npx vite-node tools/run-skill-evals.ts --yes --skill supervising-cappz-agents,confirming-payees --limit 1
 *   options: --model claude-opus-5-5 (the agent) · --grader claude-opus-5-5 · --min 0.8 · --out report.json
 *
 * Credentials: `ant auth login` (or ANTHROPIC_API_KEY). Exit 1 when a skill fails the gate (see skillEvals.ts).
 */
import Anthropic from '@anthropic-ai/sdk';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GRADER_SYSTEM, GRADE_SCHEMA, answerSystem, gateFailures, graderPrompt, loadScenarios, planRuns, summarize, type Graded, type PlannedRun, type Verdict } from './skillEvals';

const SKILLS = fileURLToPath(new URL('../skills/', import.meta.url));
const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const flag = (name: string) => process.argv.includes(`--${name}`);

const model = arg('model') ?? 'claude-opus-5-5';
const grader = arg('grader') ?? 'claude-opus-5-5';
const minWith = Number(arg('min') ?? '0.8');
const runs = planRuns(loadScenarios(SKILLS, arg('skill')?.split(',')), arg('limit') ? Number(arg('limit')) : undefined);
const skills = new Set(runs.map((r) => r.skill)).size;

// Rough, at Claude Opus 5.5 list prices ($4 in / $20 out per million tokens): the agent reads ~8k tokens with a skill
// loaded (~0.5k without) and writes ~1.5k (thinking included); the grader reads ~2k and writes ~0.5k.
const IN = 4e-6, OUT = 20e-6;
const estimate = runs.reduce((usd, r) => usd + (r.arm === 'with' ? 8000 : 500) * IN + 1500 * OUT + 2000 * IN + 500 * OUT, 0);
console.log(`${runs.length} runs (${skills} skills, with and without each), ${runs.length * 2} API calls: agent ${model}, grader ${grader}. Rough cost: about $${estimate.toFixed(2)}.`);
if (!flag('yes')) { console.log('Nothing was run. Add --yes to run it.'); process.exit(0); }

const client = new Anthropic({ maxRetries: 2 });
const fallback = (m: string) => (/^claude-(opus|sonnet|fable)-/.test(m) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {});
const textOf = (res: { content: Array<{ type: string; text?: string }> }) => res.content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');

async function answer(run: PlannedRun): Promise<string> {
  const res = await client.beta.messages.create({
    model, max_tokens: 16000, ...fallback(model), output_config: { effort: 'medium' },
    system: [{ type: 'text', text: answerSystem(SKILLS, run), cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: run.scenario.query }],
  } as never) as unknown as { stop_reason: string; content: Array<{ type: string; text?: string }> };
  if (res.stop_reason === 'refusal') throw new Error('the agent model declined');
  return textOf(res);
}

async function grade(run: PlannedRun, text: string): Promise<Graded['verdicts']> {
  const res = await client.beta.messages.create({
    model: grader, max_tokens: 8000, ...fallback(grader), output_config: { effort: 'low', format: { type: 'json_schema', schema: GRADE_SCHEMA } },
    system: [{ type: 'text', text: GRADER_SYSTEM, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: graderPrompt(run, text) }],
  } as never) as unknown as { stop_reason: string; content: Array<{ type: string; text?: string }> };
  if (res.stop_reason !== 'end_turn') throw new Error(`the grader stopped: ${res.stop_reason}`);
  const parsed = JSON.parse(textOf(res)) as { results: Array<{ id: number; met: Verdict; reason: string }> };
  return run.scenario.expected_behavior.map((behavior, i) => {
    const r = parsed.results.find((x) => x.id === i);
    return { behavior, met: r?.met ?? 'no', reason: r?.reason ?? 'not graded' };
  });
}

const graded: Graded[] = [];
const queue = [...runs];
await Promise.all(Array.from({ length: Number(arg('parallel') ?? '4') }, async () => {
  for (let run = queue.shift(); run; run = queue.shift()) {
    try { const a = await answer(run); graded.push({ run, answer: a, verdicts: await grade(run, a) }); }
    catch (e) {
      const reason = e instanceof Anthropic.APIError ? `API ${e.status}: ${e.message}` : (e as Error).message;
      graded.push({ run, answer: '', verdicts: [], error: reason });
    }
    process.stdout.write(`${graded.length}/${runs.length}\r`);
  }
}));

const scores = summarize(graded);
console.table(scores);
const out = arg('out');
if (out) { writeFileSync(out, JSON.stringify({ model, grader, at: new Date().toISOString(), scores, graded: graded.map((g) => ({ skill: g.run.skill, scenario: g.run.index, arm: g.run.arm, error: g.error, verdicts: g.verdicts, answer: g.answer })) }, null, 2)); console.log(`wrote ${out}`); }
const failures = gateFailures(scores, minWith);
for (const f of failures) console.log(`FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
