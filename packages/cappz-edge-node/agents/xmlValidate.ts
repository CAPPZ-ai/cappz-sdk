/**
 * The xml-validate agent (16.7.0): validates an ISO 20022 or FpML message against the official XSD
 * (libxml2 in WebAssembly, src/lib/xml/xsdValidation.ts) and returns a node-signed result. Pay on completion.
 *
 * Schemas: CAPPZ_XSD_DIR, filled once by tools/fetch-xsd.ts (manifest.json + the XSD files). None are
 * shipped with the SDK. No folder, no manifest or no loadable set → the agent is off (the server answers 503)
 * and the other agents run. Every file is checked against the manifest's SHA-256 at start.
 *
 * Privacy: payment messages carry personal data, so the message is validated when the job opens and is
 * never kept. The job log holds only its SHA-256, size, namespace and message type; the outcome waits in
 * memory until the work signs it (normally the same instant; a restart in between loses it, and the
 * buyer opens a new job). Error text has the message's values redacted. Nothing here logs the message.
 */
import { createPaidAgent, defineAgentOffer, SCHEDULE_PRESETS, type JobStore, type XrplNetwork } from '../../../src/lib/agentKit/paidAgent.ts';
import {
  describeSets, detectMessage, findSchemaSet, loadSchemaSets, MAX_MESSAGE_BYTES, sha256Hex, validateMessage, VALIDATOR,
  type LoadedSchemas, type ValidationOutcome,
} from '../../../src/lib/xml/xsdValidation.ts';

// deno-lint-ignore no-explicit-any
type Signed = any;
type Json = (code: number, body: unknown) => Response;

export interface XmlValidateDeps {
  network: XrplNetwork;
  payTo: string;
  pow: string;
  publicBase: string;
  nodeKeyHex: string;
  jobDir: string;
  price: number;
  /** CAPPZ_XSD_DIR; undefined → off. */
  xsdDir: string | undefined;
  fileJobStore: (dir: string) => Promise<JobStore>;
  signed: (eventType: string, targetAddress: string, payload: Record<string, unknown>) => Promise<Signed>;
  evidenceFor: (hashes: Iterable<unknown>) => Record<string, unknown>;
  verifyHow: string;
  json: Json;
}

/** What the job log keeps: no message, no outcome. */
export interface XmlJobInput { messageSha256: string; bytes: number; namespace: string; messageType: string; family: string; fpmlVersion: string | null; schemaSetId: string; ref: string }

/** Read CAPPZ_XSD_DIR: null with the reason when there is nothing to validate against. */
export async function loadXsdDir(dir: string | undefined): Promise<{ schemas: LoadedSchemas | null; why: string }> {
  if (!dir) return { schemas: null, why: 'CAPPZ_XSD_DIR is not set (fetch the schemas once with tools/fetch-xsd.ts)' };
  const root = dir.replace(/[\\/]+$/, '');
  let manifest: Uint8Array;
  try { manifest = await Deno.readFile(`${root}/manifest.json`); }
  catch (e) { return { schemas: null, why: `${root}/manifest.json is unreadable (${(e as Error).message}); run tools/fetch-xsd.ts --out ${root}` }; }
  const schemas = await loadSchemaSets(manifest, (rel) => Deno.readFile(`${root}/${rel.replaceAll('\\', '/')}`));
  for (const p of schemas.problems) console.warn(`[agents] xml-validate: ${p}`);
  if (!schemas.sets.length) return { schemas: null, why: `no schema set in ${root} could be loaded${schemas.problems.length ? ` (${schemas.problems[0]})` : ''}` };
  return { schemas, why: '' };
}

const PENDING_MS = 60 * 60_000;

export async function createXmlValidate(d: XmlValidateDeps) {
  const { schemas, why } = await loadXsdDir(d.xsdDir);
  if (!schemas) return { on: false as const, why };
  const loaded = describeSets(schemas.sets);
  /** Outcomes waiting for their work to sign them, by a random reference; memory only. */
  const pending = new Map<string, { at: number; outcome: ValidationOutcome; schemaSet: { id: string; entry: string; entrySha256: string } }>();
  const sweep = () => { for (const [k, v] of pending) if (Date.now() - v.at > PENDING_MS) pending.delete(k); };

  const agent = createPaidAgent({
    offer: defineAgentOffer({
      name: 'CAPPZ ISO 20022 / FpML message validation',
      description: `Validates one ISO 20022 (pacs, pain, camt, head, …) or FpML message against the official XSD with libxml2, and returns a result signed by CAPPZ edge node ${d.nodeKeyHex.slice(0, 16)}…: pass or fail, the message's SHA-256, its namespace and message type, the schema set's identity (SHA-256 of the schema manifest) and every error with its line. The message is validated when the job opens and never stored: the node keeps its hash and the result only. Up to 1 MB. Pay on completion.`,
      payTo: d.payTo, network: d.network, currency: 'XRP', price: d.price,
      stages: SCHEDULE_PRESETS['on-completion'].stages.map((s) => ({ ...s, deliverable: 'Signed validation result (JSON)' })),
    }),
    store: await d.fileJobStore(d.jobDir),
    work: async ({ jobId, input }) => {
      const x = input as XmlJobInput;
      const p = pending.get(x.ref);
      if (!p) throw new Error('This node does not keep messages, and this job\'s validation result was lost (the agents restarted before it was signed). Open a new job with the message.');
      const report = await d.signed('XmlMessageValidated', `${d.pow}/xml-validate/${x.messageSha256}`, {
        jobId, valid: p.outcome.valid, messageSha256: x.messageSha256, bytes: x.bytes,
        namespace: x.namespace, messageType: x.messageType, family: x.family, fpmlVersion: x.fpmlVersion,
        schemaSet: { manifestSha256: schemas.manifestSha256, id: p.schemaSet.id, entry: p.schemaSet.entry, entrySha256: p.schemaSet.entrySha256 },
        errorCount: p.outcome.errors.length, errorsTruncated: p.outcome.truncated, errors: p.outcome.errors,
        validator: VALIDATOR, messageStored: false,
      });
      pending.delete(x.ref);
      return { report, ...d.evidenceFor([report.payload.signerDeclaration]), verify: d.verifyHow };
    },
  });

  const loadedList = () => ({ schemaSet: schemas.manifestSha256, loaded });
  /** Every check that runs before a job exists (so before any payment). */
  async function open(body: unknown): Promise<{ code: number; body: unknown }> {
    const xml = (body as { input?: { xml?: unknown } } | null)?.input?.xml;
    if (typeof xml !== 'string' || !xml.trim()) return { code: 422, body: { error: 'Send {"input":{"xml":"<the message as text>"}} (UTF-8, at most 1 MB).' } };
    const bytes = new TextEncoder().encode(xml).length;
    if (bytes > MAX_MESSAGE_BYTES) return { code: 413, body: { error: `The message is ${bytes} bytes; the limit is ${MAX_MESSAGE_BYTES} (1 MB).` } };
    const m = detectMessage(xml);
    if (typeof m === 'string') return { code: 422, body: { error: m } };
    const set = findSchemaSet(schemas!.sets, m);
    if (!set) return { code: 422, body: { error: `No schema for ${m.namespace}${m.fpmlVersion ? ` (fpmlVersion ${m.fpmlVersion})` : ''} is loaded on this node, so nothing was opened and nothing is due.`, detected: { namespace: m.namespace, messageType: m.messageType }, ...loadedList() } };
    let outcome: ValidationOutcome;
    try { outcome = await validateMessage(set, xml); }
    catch (e) { console.error(`[agents] xml-validate: schema set ${set.id}: ${(e as Error).message}`); return { code: 503, body: { error: `The schema set for ${m.namespace} is broken on this node; nothing was opened. The operator has been told.` } }; }
    sweep();
    const ref = crypto.randomUUID();
    pending.set(ref, { at: Date.now(), outcome, schemaSet: { id: set.id, entry: set.entry, entrySha256: set.entrySha256 } });
    const input: XmlJobInput = { messageSha256: await sha256Hex(xml), bytes, namespace: m.namespace, messageType: m.messageType, family: m.family, fpmlVersion: m.fpmlVersion, schemaSetId: set.id, ref };
    return { code: 200, body: await agent.openJob(input) };
  }

  return {
    on: true as const, why: '', agent, schemas, loaded,
    howToUse: `cappz-market hire ${d.publicBase}/xml-validate --input '{"xml":"<Document xmlns=\\"urn:iso:std:iso:20022:tech:xsd:pacs.008.001.08\\">…</Document>"}' --max ${d.price} — or POST /jobs {"input":{"xml":"…"}} → pay the stage shown → GET /jobs/<id>/stages/0/result. Loaded schemas: GET ${d.publicBase}/xml-validate/schemas`,
    /** POST <base>/xml-validate/jobs and GET <base>/xml-validate/schemas; null for every other path (the generic routes serve them). */
    async route(req: Request, url: URL): Promise<Response | null> {
      if (url.pathname === '/agents/xml-validate/schemas' && req.method === 'GET') return d.json(200, { ...loadedList(), validator: VALIDATOR, maxBytes: MAX_MESSAGE_BYTES });
      if (url.pathname.replace(/\/$/, '') !== '/agents/xml-validate/jobs' || req.method !== 'POST') return null;
      if (Number(req.headers.get('content-length') ?? 0) > 3 * MAX_MESSAGE_BYTES) return d.json(413, { error: `The message is limited to 1 MB.` });
      const raw = await req.text();
      if (raw.length > 3 * MAX_MESSAGE_BYTES) return d.json(413, { error: `The message is limited to 1 MB.` });
      let body: unknown = null; try { body = JSON.parse(raw); } catch { /* answered below */ }
      const r = await open(body);
      return d.json(r.code, r.body);
    },
  };
}
