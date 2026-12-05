/**
 * The xml-validate agent's routes end to end under Deno (16.7.0), with a tiny self-made schema set in a temporary
 * CAPPZ_XSD_DIR (no official schema is shipped or fetched).
 * Run: deno test --config deno.json --allow-read --allow-write --allow-env packages/cappz-edge-node/agents/xml_validate_test.ts
 * (the validation rules are also tested under Node in src/test/xml-validate.test.ts).
 */
import { createXmlValidate } from './xmlValidate.ts';
import type { JobEvent, JobStore } from '../../../src/lib/agentKit/paidAgent.ts';

const eq = (a: unknown, b: unknown, what: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const sha = async (s: string | Uint8Array) => hex(await crypto.subtle.digest('SHA-256', typeof s === 'string' ? new TextEncoder().encode(s) : s as BufferSource));

function memoryStore(): JobStore & { log: JobEvent[]; results: Map<string, Uint8Array> } {
  const log: JobEvent[] = []; const results = new Map<string, Uint8Array>();
  return {
    log, results,
    async append(e) { log.push(e); }, async events() { return [...log]; }, async eventsFor(id) { return log.filter((e) => e.jobId === id); },
    async paymentUsed(h) { return log.some((e) => e.type === 'StagePaid' && e.txHash === h); },
    async putResult(j, s, b) { results.set(`${j}-${s}`, b); }, async getResult(j, s) { return results.get(`${j}-${s}`) ?? null; },
  };
}

const NS = 'urn:iso:std:iso:20022:tech:xsd:test.001.001.01';
const XSD = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns="${NS}" xmlns:xs="http://www.w3.org/2001/XMLSchema" elementFormDefault="qualified" targetNamespace="${NS}">
  <xs:element name="Document"><xs:complexType><xs:sequence>
    <xs:element name="Nm"><xs:simpleType><xs:restriction base="xs:string"><xs:maxLength value="10"/></xs:restriction></xs:simpleType></xs:element>
    <xs:element name="Amt" type="xs:decimal"/>
  </xs:sequence></xs:complexType></xs:element>
</xs:schema>`;
const SECRET = 'Zebediah Quuxworthy';

async function setup(withSchemas: boolean) {
  const dir = await Deno.makeTempDir({ prefix: 'cappz-xsd-' });
  if (withSchemas) {
    await Deno.mkdir(`${dir}/xsd/iso20022`, { recursive: true });
    await Deno.writeTextFile(`${dir}/xsd/iso20022/test.001.001.01.xsd`, XSD);
    await Deno.writeTextFile(`${dir}/xsd/manifest.json`, JSON.stringify({ v: 1, sets: [{ id: 'test.001.001.01', family: 'iso20022', entry: 'iso20022/test.001.001.01.xsd', files: [{ file: 'iso20022/test.001.001.01.xsd', sha256: await sha(XSD), source: 'self-made test fixture', fetchedAt: new Date().toISOString() }] }] }));
  }
  const stores: Record<string, ReturnType<typeof memoryStore>> = {};
  const json = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code, headers: { 'content-type': 'application/json' } });
  const xv = await createXmlValidate({
    network: 'testnet', payTo: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', pow: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', publicBase: 'https://node.test/agents', nodeKeyHex: 'ab'.repeat(32),
    jobDir: `${dir}/jobs`, price: 0.05, xsdDir: withSchemas ? `${dir}/xsd` : `${dir}/missing`,
    fileJobStore: async (d) => (stores[d] ??= memoryStore()),
    signed: async (eventType, targetAddress, payload) => ({ eventType, targetAddress, payload, txHash: crypto.randomUUID() }),
    evidenceFor: () => ({}), verifyHow: 'test', json,
  });
  const post = (input: unknown) => xv.on ? xv.route(new Request('https://node.test/agents/xml-validate/jobs', { method: 'POST', body: JSON.stringify({ input }) }), new URL('https://node.test/agents/xml-validate/jobs')).then((r) => r!) : Promise.reject(new Error('off'));
  return { dir, xv, store: () => stores[`${dir}/jobs`], post };
}
const settle = () => new Promise((r) => setTimeout(r, 50));

Deno.test('xml-validate: off without schemas, so the other agents can run', async () => {
  const { dir, xv } = await setup(false);
  eq(xv.on, false, 'off');
  if (!/manifest\.json is unreadable/.test(xv.why)) throw new Error(`reason: ${xv.why}`);
  await Deno.remove(dir, { recursive: true });
});

Deno.test('xml-validate: pass, fail with lines, unknown namespace and oversize refused before payment, message never kept', async () => {
  const { dir, xv, store, post } = await setup(true);
  if (!xv.on) throw new Error(xv.why);
  eq(xv.loaded, [{ id: 'test.001.001.01', family: 'iso20022', namespace: NS }], 'loaded sets');

  // Pass: a job opens, the work signs at once, the result waits for payment.
  const good = `<Document xmlns="${NS}">\n  <Nm>Ann</Nm>\n  <Amt>1.50</Amt>\n</Document>`;
  let r = await post({ xml: good });
  eq(r.status, 200, 'valid message opens a job');
  const { job } = await r.json();
  eq(job.terms.price, 0.05, 'price');
  await settle();
  eq((await xv.agent.result(job.jobId, 0)).state, 'payment-required', 'result waits for payment');
  await store().append({ type: 'StagePaid', jobId: job.jobId, at: new Date().toISOString(), stage: 0, txHash: 'A'.repeat(64), delivered: '0.05' });
  const okRes = await xv.agent.result(job.jobId, 0);
  if (okRes.state !== 'released') throw new Error(okRes.state);
  const okDoc = JSON.parse(new TextDecoder().decode(okRes.bytes));
  eq([okDoc.report.eventType, okDoc.report.payload.valid, okDoc.report.payload.messageSha256, okDoc.report.payload.messageType, okDoc.report.payload.errors], ['XmlMessageValidated', true, await sha(good), 'test.001.001.01', []], 'signed pass');
  eq(okDoc.report.payload.schemaSet.manifestSha256, await sha(await Deno.readFile(`${dir}/xsd/manifest.json`)), 'schema set identity = manifest SHA-256');

  // Fail with line numbers; the personal value is not in the error text.
  const bad = `<Document xmlns="${NS}">\n  <Nm>${SECRET}</Nm>\n  <Amt>ten</Amt>\n</Document>`;
  r = await post({ xml: bad });
  eq(r.status, 200, 'invalid message still opens a job (the result says why)');
  const badJob = (await r.json()).job.jobId;
  await settle();
  await store().append({ type: 'StagePaid', jobId: badJob, at: new Date().toISOString(), stage: 0, txHash: 'B'.repeat(64), delivered: '0.05' });
  const badRes = await xv.agent.result(badJob, 0);
  if (badRes.state !== 'released') throw new Error(badRes.state);
  const p = JSON.parse(new TextDecoder().decode(badRes.bytes)).report.payload;
  eq([p.valid, p.errorCount, p.errors.map((e: { line: number }) => e.line)], [false, 2, [2, 3]], 'fail with lines');

  // Unknown namespace: 422 listing what is loaded; no job opened, nothing due.
  const before = store().log.length;
  r = await post({ xml: `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pacs.008.001.08"><x/></Document>` });
  eq(r.status, 422, 'unknown namespace refused');
  const refused = await r.json();
  eq(refused.loaded.map((s: { namespace: string }) => s.namespace), [NS], 'refusal lists loaded schemas');
  eq(store().log.length, before, 'no job opened for an unknown namespace');

  // Oversize (> 1 MB) and DOCTYPE: refused, nothing opened.
  r = await post({ xml: `<Document xmlns="${NS}"><Nm>${'x'.repeat(1024 * 1024)}</Nm></Document>` });
  eq(r.status, 413, 'oversize refused');
  r = await post({ xml: `<!DOCTYPE d [<!ENTITY a "b">]><Document xmlns="${NS}"/>` });
  eq(r.status, 422, 'DOCTYPE refused');
  eq(store().log.length, before, 'nothing opened for refused messages');

  // Not persisted: neither the job log nor any stored result holds the message or its personal value.
  const everything = JSON.stringify(store().log) + [...store().results.values()].map((b) => new TextDecoder().decode(b)).join('');
  for (const needle of [SECRET, '<Nm>', 'Quux']) if (everything.includes(needle)) throw new Error(`"${needle}" was stored`);
  const opened = store().log.filter((e) => e.type === 'JobOpened').map((e) => Object.keys((e as { input: Record<string, unknown> }).input).sort());
  eq(opened[0], ['bytes', 'family', 'fpmlVersion', 'messageSha256', 'messageType', 'namespace', 'ref', 'schemaSetId'], 'job input holds only the hash and the detected type');
  for await (const f of Deno.readDir(dir)) if (f.name !== 'xsd') throw new Error(`unexpected file written: ${f.name}`);
  await Deno.remove(dir, { recursive: true });
});
