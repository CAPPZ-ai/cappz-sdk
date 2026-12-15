/**
 * 16.21.0 — the prover service's entry (Deno). See server.ts for what it does.
 *
 *   CAPPZ_PROVER_TOKEN=… HOTTLEAN_DIR=~/hottlean deno run --config deno.json \
 *     --allow-net=127.0.0.1 --allow-env --allow-run=lake,git --allow-read --allow-write=<work dir> \
 *     packages/cappz-edge-node/prover/main.ts
 *
 * A systemd user unit that starts it at boot: cappz-prover.service (next to this file).
 */
import { hottleanInfo } from '../../../src/lib/worldModel/prover.ts';
import { createProver, type ProverSettings } from './server.ts';

const env = (k: string, d?: string) => Deno.env.get(k) ?? d;
const expand = (p: string) => p.replace(/^~(?=\/|$)/, env('HOME', '.')!);

const token = env('CAPPZ_PROVER_TOKEN');
if (!token) { console.error('Set CAPPZ_PROVER_TOKEN (at least 32 characters).'); Deno.exit(2); }
const settings: ProverSettings = {
  token, hottleanDir: expand(env('HOTTLEAN_DIR', '~/hottlean')!), workDir: expand(env('CAPPZ_PROVER_WORKDIR', '~/.cappz/prover/work')!),
  maxQueue: Number(env('CAPPZ_PROVER_QUEUE', '4')), timeoutMs: Number(env('CAPPZ_PROVER_TIMEOUT_S', '900')) * 1000,
};
const prover = createProver(settings);
const info = await hottleanInfo(settings.hottleanDir);
const port = Number(env('CAPPZ_PROVER_PORT', '8620')), hostname = env('CAPPZ_PROVER_HOST', '127.0.0.1')!;
console.log(`[prover] HoTTLean ${info.commit.slice(0, 12)} (${info.version}); listening on ${hostname}:${port}`);
Deno.serve({ port, hostname, onListen: () => undefined }, (req) => prover.handle(req));
