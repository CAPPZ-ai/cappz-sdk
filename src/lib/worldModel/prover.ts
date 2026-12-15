/**
 * 16.21.0 — the proof level's runner: check, generate, compile with HoTTLean, record. Shared by the CLI
 * (tools/wm-prove.ts) and the prover service (packages/cappz-edge-node/prover/server.ts).
 *
 * Runs on a host with a built HoTTLean checkout (`lake build WorldModels`) and elan on PATH. Not part of
 * `@cappz/sdk/worldmodel` (that one runs in browsers): it spawns `lake` and `git` and reads files.
 *
 * Only an `equivalent` alignment, or a `refines` one without `univalent`, is sent to Lean, and only when
 * every mapped concept has at most MAX_PROOF_FIELDS fields: Lean's kernel check of HoTTLean's typing
 * derivation grows faster than the record (15 fields: about 190 s and 21 GB on a desktop CPU), so a larger
 * concept is refused before any work, with that reason.
 */
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, sha256HexOf } from '../identity/canonical';
import { checkAlignment } from './check';
import { leanCertificateSource, readLeanRun, LEAN_LIBRARY_MODULE, type LeanDeclarationKind } from './lean';
import type { AlignmentReport, SpecRef, WorldModelAlignment, WorldModelSpec } from './types';

export const PROOF_FORMAT = 'cappz-world-model-proof/1';
/** The most fields one mapped concept may have on either side to be sent to Lean. */
export const MAX_PROOF_FIELDS = 15;

export interface ProofRecord {
  format: typeof PROOF_FORMAT;
  /** not-evaluated: Lean printed no verdict (a timeout, a crash): nothing was decided. */
  state: 'proved' | 'rejected' | 'not-evaluated';
  because: string;
  from: SpecRef; to: SpecRef;
  alignmentSha256: string;
  reportSha256: string;
  statement: string;
  lean: { file: string; sourceSha256: string; version: string; toolchain: string; seconds: number; exitCode: number };
  hottlean: { commit: string; library: string; librarySha256: string; libraries: Array<{ module: string; sha256: string }>; model?: string };
  declarations: Array<{ name: string; kind: LeanDeclarationKind; theoryAxioms: string[] | null; leanAxioms: string[] | null }>;
  checkedAt: string;
  recheck: string;
}

export type Provable =
  | { ok: true; report: AlignmentReport; fields: number }
  | { ok: false; because: string; report: AlignmentReport | null };

/** Can this alignment be sent to Lean? Runs the deterministic check; never spawns anything. */
export async function provable(from: WorldModelSpec, to: WorldModelSpec, al: WorldModelAlignment, opts: { univalent?: boolean } = {}): Promise<Provable> {
  let report: AlignmentReport;
  try { report = await checkAlignment(from, to, al); } catch (e) { return { ok: false, because: `These inputs could not be checked: ${(e as Error).message}`, report: null }; }
  if (report.verdict !== 'equivalent' && report.verdict !== 'refines') return { ok: false, because: `The check says ${report.verdict}: ${report.because} Only an equivalent or refining alignment is sent to Lean.`, report };
  if (report.verdict === 'refines' && opts.univalent) return { ok: false, because: `The check says refines: ${report.because} A refinement keeps detail on one side, so its records are not equal: ask without univalent.`, report };
  let fields = 0;
  for (const cId of report.scope) {
    const m = al.concepts.find((x) => x.from === cId);
    const a = from.concepts.find((c) => c.id === m?.from), b = to.concepts.find((c) => c.id === m?.to);
    const n = Math.max(a?.fields.length ?? 0, b?.fields.length ?? 0);
    if (n > MAX_PROOF_FIELDS) return { ok: false, because: `${cId} has ${n} fields; a proof takes at most ${MAX_PROOF_FIELDS} per concept (Lean's check grows faster than the record). Split the concept, or rely on the checked or node-signed level.`, report };
    fields += n;
  }
  return { ok: true, report, fields };
}

export interface RunResult { exitCode: number; output: string; seconds: number }

/** Spawn and collect, killing the process at the timeout. */
export function runCommand(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<RunResult> {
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

/** The HoTTLean checkout a proof runs against: commit, toolchain, Lean version. */
export async function hottleanInfo(hottleanDir: string): Promise<{ commit: string; toolchain: string; version: string }> {
  const [commit, toolchain, version] = await Promise.all([
    runCommand('git', ['rev-parse', 'HEAD'], hottleanDir, 30_000).then((r) => r.output.trim()),
    readFile(join(hottleanDir, 'lean-toolchain'), 'utf8').then((s) => s.trim()),
    runCommand('lake', ['env', 'lean', '--version'], hottleanDir, 120_000).then((r) => r.output.split('\n').find((l) => l.startsWith('Lean')) ?? r.output.trim()),
  ]);
  return { commit, toolchain, version };
}

export interface ProveOptions {
  univalent?: boolean;
  hottleanDir: string;
  /** Where the generated file is written (and the log when not proved). */
  workDir: string;
  timeoutMs?: number;
}

export type ProveOutcome =
  | { state: 'not-evaluated'; because: string; report: AlignmentReport | null }
  | { state: ProofRecord['state']; record: ProofRecord; source: string; log: string | null };

/** Check, generate, compile, record. The record names everything a third party needs to re-check it. */
export async function proveAlignment(from: WorldModelSpec, to: WorldModelSpec, al: WorldModelAlignment, opts: ProveOptions): Promise<ProveOutcome> {
  const univalent = !!opts.univalent;
  const p = await provable(from, to, al, { univalent });
  if (!p.ok) return { state: 'not-evaluated', because: p.because, report: p.report };
  const report = p.report;
  const { source, declarations, library } = leanCertificateSource(from, to, al, report, { univalent });
  await mkdir(opts.workDir, { recursive: true });
  const base = `${report.alignmentSha256}${univalent ? '.univalent' : ''}`;
  const file = join(opts.workDir, `${base}.lean`);
  await writeFile(file, source);

  // Every WorldModels file the certificate builds on, so a re-checker can confirm the same library.
  const modules = library === LEAN_LIBRARY_MODULE ? [LEAN_LIBRARY_MODULE] : [LEAN_LIBRARY_MODULE, library];
  const [info, libSources] = await Promise.all([
    hottleanInfo(opts.hottleanDir),
    Promise.all(modules.map((m) => readFile(join(opts.hottleanDir, ...m.split('.')) + '.lean', 'utf8'))),
  ]);
  const lean = await runCommand('lake', ['env', 'lean', file], opts.hottleanDir, opts.timeoutMs ?? 600_000);
  const verdict = readLeanRun(lean, declarations);
  const record: ProofRecord = {
    format: PROOF_FORMAT,
    state: verdict.state,
    because: verdict.because,
    from: report.from, to: report.to,
    alignmentSha256: report.alignmentSha256,
    reportSha256: await sha256HexOf(canonicalJson(report)),
    statement: (report.verdict === 'refines'
      ? `Per mapped concept (refines ${report.direction}): the detailed record type is equivalent to the part the other side sees paired with the detail it drops (when it drops any), and that part embeds into the other side's record type (a map with a left inverse, so nothing the other side relies on is lost), given an equivalence for each field's values, or an embedding where an enum's values do not cover the other side's.`
      : 'Per mapped concept: the source record type is equivalent (bi-invertible map, isEquiv₀₀) to the target record type, given an equivalence for each field\'s values.')
      + (univalent ? ' And the two record types are equal (a path in the universe, by set univalence, HoTT0.setUv₀₀), given that every field\'s value type is a set; anything stated about one side\'s records then holds for the other\'s (wm_transport). Set univalence is sound in HoTTLean\'s set-univalent groupoid model and refuted in its plain groupoid model.' : '')
      + ' Field value equivalences (units, enums) and commitments are established by the deterministic check, not by this proof.',
    lean: { file: `${base}.lean`, sourceSha256: await sha256HexOf(source), version: info.version, toolchain: info.toolchain, seconds: lean.seconds, exitCode: lean.exitCode },
    hottlean: {
      commit: info.commit, library, librarySha256: await sha256HexOf(libSources[libSources.length - 1]),
      libraries: await Promise.all(modules.map(async (m, i) => ({ module: m, sha256: await sha256HexOf(libSources[i]) }))),
      ...(univalent ? { model: 'GroupoidModel.SetModel.uHomSeq (setModelHott₀Interp_wf_all)' } : {}),
    },
    declarations: verdict.declarations,
    checkedAt: new Date().toISOString(),
    recheck: `In a HoTTLean checkout at ${info.commit.slice(0, 12)} with the WorldModels library (sha256 above) built: lake env lean ${base}.lean`,
  };
  return { state: record.state, record, source, log: record.state === 'proved' ? null : lean.output };
}
