/**
 * The snapshot agent (16.9.0): fetches one public web page and returns a node-signed record of what that URL served
 * at that moment: every redirect, the status, the main headers, the page title, the SHA-256 and size of the body,
 * and (by default) the body itself. Evidence an agent cannot produce about itself: "this page said this, at this time",
 * signed by a third party whose key a wallet vouches for. Pay on completion: the buyer sees the result's SHA-256 first.
 *
 * Fetching goes through publicUrl.ts (public addresses only, 5 redirects, 20 s, 5 MB). A page that fails or answers
 * with an error is still captured and signed: "this URL answered 503 at 12:00" is evidence too.
 */
import { createPaidAgent, defineAgentOffer, SCHEDULE_PRESETS, type JobStore, type XrplNetwork } from '../../../src/lib/agentKit/paidAgent.ts';
import { safeFetch, sha256Bytes, urlProblem, type Resolver } from './publicUrl.ts';
import { newTrialId, type Trials } from './trial.ts';

// deno-lint-ignore no-explicit-any
type Signed = any;
type Json = (code: number, body: unknown) => Response;

export const SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024;
export const SNAPSHOT_TRIAL_MAX_BYTES = 1024 * 1024;

export interface SnapshotInput { url: string; includeBody?: boolean; label?: string }

export function snapshotInputProblem(i: unknown, ownHosts: readonly string[] = []): string | null {
  const x = i as SnapshotInput | null;
  if (!x || typeof x !== 'object') return 'Send {"input":{"url":"https://…"}}.';
  const u = urlProblem(x.url, { ownHosts });
  if (u) return `input.url: ${u}`;
  if (x.includeBody !== undefined && typeof x.includeBody !== 'boolean') return 'input.includeBody, when given, is true or false.';
  if (x.label !== undefined && (typeof x.label !== 'string' || x.label.length > 100)) return 'input.label, when given, is text of at most 100 characters.';
  return null;
}

/** The page's <title>, when it is HTML (first 200 characters, whitespace collapsed). */
export function pageTitle(body: Uint8Array, contentType: string | undefined): string | null {
  if (contentType && !/html|xml/i.test(contentType)) return null;
  const head = new TextDecoder('utf-8', { fatal: false }).decode(body.slice(0, 256 * 1024));
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  return m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 200) || null : null;
}

const b64 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };

export interface SnapshotDeps {
  network: XrplNetwork; payTo: string; pow: string; publicBase: string; nodeKeyHex: string;
  jobDir: string; price: number; ownHosts: readonly string[];
  fileJobStore: (dir: string) => Promise<JobStore>;
  signed: (eventType: string, targetAddress: string, payload: Record<string, unknown>) => Promise<Signed>;
  evidenceFor: (hashes: Iterable<unknown>) => Record<string, unknown>;
  verifyHow: string; json: Json;
  trials: Trials | null;
  resolve?: Resolver; fetchImpl?: typeof fetch;
}

export async function createSnapshot(d: SnapshotDeps) {
  /** Fetch and sign. `ref` is the job or trial id. */
  async function capture(ref: string, x: SnapshotInput, trial: boolean) {
    const maxBytes = trial ? SNAPSHOT_TRIAL_MAX_BYTES : SNAPSHOT_MAX_BYTES;
    const r = await safeFetch(x.url, { maxBytes, ownHosts: d.ownHosts, resolve: d.resolve, fetchImpl: d.fetchImpl });
    const bodySha256 = await sha256Bytes(r.body);
    const record = await d.signed('WebPageCaptured', `${d.pow}/snapshots/${bodySha256}`, {
      ...(trial ? { trialId: ref, trial: true } : { jobId: ref }),
      label: x.label ?? null, requestedUrl: x.url, finalUrl: r.finalUrl, hops: r.hops,
      status: r.status, ok: r.ok, error: r.error, ms: r.ms, headers: r.headers, title: pageTitle(r.body, r.headers['content-type']),
      bodySha256, bytes: r.body.length, truncated: r.truncated, maxBytes,
    });
    return { record, ...(x.includeBody === false ? {} : { bodyBase64: b64(r.body) }), ...d.evidenceFor([record.payload.signerDeclaration]), verify: `${d.verifyHow} The body's SHA-256 must equal payload.bodySha256 (decode bodyBase64 first).` };
  }

  const agent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ signed web snapshot',
      description: `Fetches one public web page and returns a record signed by CAPPZ edge node ${d.nodeKeyHex.slice(0, 16)}… of what the URL served at that moment: every redirect, the status, main headers, page title, the body's SHA-256 and size, and the body itself (up to 5 MB). Evidence for disputes, compliance, research and agent audit trails: "this page said this, at this time". A page that fails is captured too. Pay on completion: you see the result's SHA-256 first.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.price,
      stages: SCHEDULE_PRESETS['on-completion'].stages.map((s) => ({ ...s, deliverable: 'Signed page capture with the body (JSON)' })),
    }),
    store: await d.fileJobStore(d.jobDir),
    work: async ({ jobId, input }) => capture(jobId, input as SnapshotInput, false),
  });

  return {
    agent,
    howToUse: `cappz-market hire ${d.publicBase}/snapshot --input '{"url":"https://example.com/terms","label":"optional"}' --max ${d.price} — or POST /jobs {"input":{"url":"…"}} → GET /jobs/<id>/stages/0/result → pay the stage shown → GET it again.${d.trials && !d.trials.closed() ? ` Free trial on testnet until ${d.trials.until}: POST ${d.publicBase}/snapshot/try {"input":{"url":"…"}}.` : ''}`,
    validate: (i: unknown) => snapshotInputProblem(i, d.ownHosts),
    /** POST <base>/snapshot/try and GET <base>/snapshot/try/<id>; null for every other path. */
    async route(req: Request, url: URL): Promise<Response | null> {
      const m = /^\/agents\/snapshot\/try(?:\/([a-z0-9-]+))?\/?$/.exec(url.pathname);
      if (!m) return null;
      if (!d.trials) return d.json(404, { error: 'This node offers no free trial.' });
      if (req.method === 'GET' && m[1]) { const t = await d.trials.load(m[1]); return t ? d.json(200, t) : d.json(404, { error: 'Unknown trial, or older than 24 hours (trial results are deleted then).' }); }
      if (req.method !== 'POST' || m[1]) return d.json(405, { error: 'Method not allowed.' });
      const body = await req.json().catch(() => null) as { input?: SnapshotInput } | null;
      const problem = snapshotInputProblem(body?.input, d.ownHosts);
      if (problem) return d.json(422, { error: problem });
      const closed = d.trials.admit(req);
      if (closed) return d.json(d.trials.closed() ? 410 : 429, { error: closed });
      const id = newTrialId();
      const result = { trialId: id, trial: true, network: d.network, expires: new Date(Date.now() + 24 * 3_600_000).toISOString(), note: 'Free testnet trial: limited to 1 MB, deleted after 24 hours, and marked trial in the signed record. Hire the agent for paid evidence.', ...(await capture(id, body!.input!, true)) };
      await d.trials.save(id, result);
      return d.json(200, result);
    },
  };
}
