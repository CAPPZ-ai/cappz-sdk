/**
 * 16.18.0 — prove a world-model alignment with HoTTLean (the proof level of `cappz-market align`).
 *
 *   npm run wm:prove -- --from mine.json --to theirs.json --alignment alignment.json \
 *     [--hottlean ~/hottlean] [--out ./proofs] [--timeout 600]
 *
 * Needs a built HoTTLean checkout with the WorldModels library (`lake build WorldModels`), elan on
 * PATH, and about 4 GB of memory per run. Runs the deterministic check first: only an `equivalent`
 * alignment is sent to Lean. Writes <out>/<alignmentSha256>.lean and <out>/<alignmentSha256>.proof.json.
 *
 * The proof record names everything a third party needs to re-check it: the generated file and its
 * SHA-256, the HoTTLean commit and toolchain, and the WorldModels library file's SHA-256. Re-check
 * with `lake env lean <file>` in a checkout at that commit.
 */
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { canonicalJson, sha256HexOf } from '../src/lib/identity/canonical';
import { checkAlignment, leanCertificateSource, readLeanRun, LEAN_LIBRARY_MODULE, type WorldModelAlignment, type WorldModelSpec } from '../src/lib/worldModel/index';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}
const need = (name: string) => arg(name) ?? (console.error(`--${name} is required`), process.exit(2));
const expand = (p: string) => resolve(p.replace(/^~(?=\/|$)/, homedir()));
const readJson = async <T>(p: string): Promise<T> => JSON.parse(await readFile(expand(p), 'utf8')) as T;

function run(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<{ exitCode: number; output: string; seconds: number }> {
  return new Promise((done) => {
    const t0 = Date.now();
    const p = spawn(cmd, args, { cwd, env: process.env });
    let output = '';
    p.stdout.on('data', (d) => { output += d; });
    p.stderr.on('data', (d) => { output += d; });
    const timer = setTimeout(() => { output += `\n[wm-prove] timed out after ${timeoutMs / 1000}s\n`; p.kill('SIGKILL'); }, timeoutMs);
    p.on('close', (code) => { clearTimeout(timer); done({ exitCode: code ?? -1, output, seconds: (Date.now() - t0) / 1000 }); });
    p.on('error', (e) => { clearTimeout(timer); done({ exitCode: -1, output: `${output}\n${e.message}`, seconds: (Date.now() - t0) / 1000 }); });
  });
}

async function main() {
  const from = await readJson<WorldModelSpec>(need('from'));
  const to = await readJson<WorldModelSpec>(need('to'));
  const al = await readJson<WorldModelAlignment>(need('alignment'));
  const hott = expand(arg('hottlean', process.env.HOTTLEAN_DIR ?? '~/hottlean-smoke')!);
  const out = expand(arg('out', './wm-proofs')!);
  const timeoutMs = Number(arg('timeout', '600')) * 1000;

  const report = await checkAlignment(from, to, al);
  if (report.verdict !== 'equivalent') {
    console.log(JSON.stringify({ state: 'not-evaluated', because: `The check says ${report.verdict}: ${report.because} Only an equivalent alignment is sent to Lean.`, report }, null, 2));
    process.exit(1);
  }
  const { source, declarations } = leanCertificateSource(from, to, al, report);
  await mkdir(out, { recursive: true });
  const file = join(out, `${report.alignmentSha256}.lean`);
  await writeFile(file, source);

  const lib = join(hott, ...LEAN_LIBRARY_MODULE.split('.')) + '.lean';
  const [commit, toolchain, libSource, version] = await Promise.all([
    run('git', ['rev-parse', 'HEAD'], hott, 30_000).then((r) => r.output.trim()),
    readFile(join(hott, 'lean-toolchain'), 'utf8').then((s) => s.trim()),
    readFile(lib, 'utf8'),
    run('lake', ['env', 'lean', '--version'], hott, 120_000).then((r) => r.output.split('\n').find((l) => l.startsWith('Lean')) ?? r.output.trim()),
  ]);
  const lean = await run('lake', ['env', 'lean', file], hott, timeoutMs);
  const verdict = readLeanRun(lean, declarations);
  const record = {
    format: 'cappz-world-model-proof/1',
    state: verdict.state,
    because: verdict.because,
    from: report.from, to: report.to,
    alignmentSha256: report.alignmentSha256,
    reportSha256: await sha256HexOf(canonicalJson(report)),
    statement: 'Per mapped concept: the source record type is equivalent (bi-invertible map, isEquiv₀₀) to the target record type, given an equivalence for each field\'s values. Field value equivalences (units, enums) and commitments are established by the deterministic check, not by this proof.',
    lean: { file: `${report.alignmentSha256}.lean`, sourceSha256: await sha256HexOf(source), version, toolchain, seconds: lean.seconds, exitCode: lean.exitCode },
    hottlean: { commit, library: LEAN_LIBRARY_MODULE, librarySha256: await sha256HexOf(libSource) },
    declarations: verdict.declarations,
    checkedAt: new Date().toISOString(),
    recheck: `In a HoTTLean checkout at ${commit.slice(0, 12)} with the WorldModels library (sha256 above) built: lake env lean ${report.alignmentSha256}.lean`,
  };
  await writeFile(join(out, `${report.alignmentSha256}.proof.json`), JSON.stringify(record, null, 2) + '\n');
  if (verdict.state !== 'proved') await writeFile(join(out, `${report.alignmentSha256}.lean.log`), lean.output);
  console.log(JSON.stringify(record, null, 2));
  process.exit(verdict.state === 'proved' ? 0 : 1);
}

main().catch((e) => { console.error((e as Error).stack ?? e); process.exit(2); });
