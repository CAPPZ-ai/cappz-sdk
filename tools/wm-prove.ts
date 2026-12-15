/**
 * 16.18.0 — prove a world-model alignment with HoTTLean (the proof level of `cappz-market align`).
 * 16.20.0 — also a `refines` alignment (a split and an embedding); records are balanced Σ-trees.
 * 16.21.0 — the runner lives in src/lib/worldModel/prover.ts, shared with the prover service.
 *
 *   npm run wm:prove -- --from mine.json --to theirs.json --alignment alignment.json \
 *     [--univalent] [--hottlean ~/hottlean] [--out ./proofs] [--timeout 600]
 *   npm run wm:prove -- --from a.json --to c.json --alignment a-c.json --via b.json --first a-b.json --second b-c.json
 *
 * With --via (16.21.0): route coherence — the route A→B→C and the direct A→C agree on every record, given that
 * they agree on every field value. All three alignments must check equivalent. Written as <sha>.route-<b>.lean.
 *
 * --univalent also proves, per concept, that the two record types are equal (a path, by set univalence),
 * given that every field's value type is a set. It uses the theory axiom HoTT0.setUv₀₀ (sound in HoTTLean's
 * set-univalent groupoid model); the equivalence alone uses none. Written as <sha>.univalent.lean.
 *
 * Needs a built HoTTLean checkout with the WorldModels library (`lake build WorldModels`), elan on PATH, and
 * 4–21 GB of memory per run (5–15 fields per concept; more is refused). Only an `equivalent` or `refines`
 * alignment is sent to Lean. Writes <out>/<alignmentSha256>.lean and <out>/<alignmentSha256>.proof.json.
 * Re-check with `lake env lean <file>` in a checkout at the recorded commit.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import type { WorldModelAlignment, WorldModelSpec } from '../src/lib/worldModel/index';
import { proveAlignment, proveRouteCoherence } from '../src/lib/worldModel/prover';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}
const need = (name: string) => arg(name) ?? (console.error(`--${name} is required`), process.exit(2));
const expand = (p: string) => resolve(p.replace(/^~(?=\/|$)/, homedir()));
const readJson = async <T>(p: string): Promise<T> => JSON.parse(await readFile(expand(p), 'utf8')) as T;

async function main() {
  const from = await readJson<WorldModelSpec>(need('from'));
  const to = await readJson<WorldModelSpec>(need('to'));
  const al = await readJson<WorldModelAlignment>(need('alignment'));
  const out = expand(arg('out', './wm-proofs')!);
  const opts = {
    univalent: process.argv.includes('--univalent'),
    hottleanDir: expand(arg('hottlean', process.env.HOTTLEAN_DIR ?? '~/hottlean-smoke')!),
    workDir: out,
    timeoutMs: Number(arg('timeout', '600')) * 1000,
  };
  const via = arg('via');
  const r = via
    ? await proveRouteCoherence({ a: from, b: await readJson<WorldModelSpec>(via), c: to, ab: await readJson<WorldModelAlignment>(need('first')), bc: await readJson<WorldModelAlignment>(need('second')), ac: al }, opts)
    : await proveAlignment(from, to, al, opts);
  if (r.state === 'not-evaluated' && !('record' in r)) {
    console.log(JSON.stringify({ state: 'not-evaluated', because: r.because, report: r.report }, null, 2));
    process.exit(1);
  }
  const { record, log } = r as Extract<typeof r, { record: unknown }>;
  const base = record.lean.file.replace(/\.lean$/, '');
  await writeFile(join(out, `${base}.proof.json`), JSON.stringify(record, null, 2) + '\n');
  if (log !== null) await writeFile(join(out, `${base}.lean.log`), log);
  console.log(JSON.stringify(record, null, 2));
  process.exit(record.state === 'proved' ? 0 : 1);
}

main().catch((e) => { console.error((e as Error).stack ?? e); process.exit(2); });
