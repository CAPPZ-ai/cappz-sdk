// @vitest-environment node
// ISO 20022 / FpML validation (16.7.0, src/lib/xml/xsdValidation.ts) with a tiny self-made schema in the shape of an
// ISO 20022 message (no official schema is shipped or fetched), and the edge node's signed A2A card (nodeAgentCard.ts).
import { describe, expect, it } from 'vitest';
import { detectMessage, findSchemaSet, loadSchemaSets, redactValues, sha256Hex, validateMessage, type SchemaManifest } from '../lib/xml/xsdValidation';
import { buildNodeAgentCard, nodeAgentCard, NODE_AGENTS_EXTENSION, NODE_CARD_A2A_VERSION, NODE_CARD_PAID_EXTENSION, paidAgentSkill } from '../lib/marketplace/nodeAgentCard';
import { A2A_PROTOCOL_VERSION, buildAgentCard, PAID_AGENT_EXTENSION, verifyAgentCard } from '../lib/marketplace/agentCard';
import { createPaidAgent, SCHEDULE_PRESETS } from '../lib/agentKit/paidAgent';

const NS = 'urn:iso:std:iso:20022:tech:xsd:test.001.001.01';
const MAIN = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns="${NS}" xmlns:xs="http://www.w3.org/2001/XMLSchema" elementFormDefault="qualified" targetNamespace="${NS}">
  <xs:include schemaLocation="types.xsd"/>
  <xs:element name="Document" type="Document"/>
  <xs:complexType name="Document"><xs:sequence>
    <xs:element name="Nm" type="Max10Text"/>
    <xs:element name="Amt" type="xs:decimal"/>
  </xs:sequence></xs:complexType>
</xs:schema>`;
const TYPES = `<?xml version="1.0" encoding="UTF-8"?>
<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="${NS}" elementFormDefault="qualified">
  <xs:simpleType name="Max10Text"><xs:restriction base="xs:string"><xs:maxLength value="10"/></xs:restriction></xs:simpleType>
</xs:schema>`;
const enc = new TextEncoder();

async function fixture() {
  const files: Record<string, Uint8Array> = { 'test/test.001.001.01.xsd': enc.encode(MAIN), 'test/types.xsd': enc.encode(TYPES) };
  const manifest: SchemaManifest = { v: 1, generatedAt: '2026-12-04T00:00:00Z', sets: [{ id: 'test.001.001.01', family: 'iso20022', entry: 'test/test.001.001.01.xsd', files: await Promise.all(Object.entries(files).map(async ([file, b]) => ({ file, sha256: await sha256Hex(b), source: 'self-made test fixture', fetchedAt: '2026-12-04T00:00:00Z' }))) }] };
  const bytes = enc.encode(JSON.stringify(manifest));
  return { files, manifest, bytes, load: () => loadSchemaSets(bytes, async (f) => { const b = files[f]; if (!b) throw new Error(`missing ${f}`); return b; }) };
}

describe('xsd validation (libxml2 WASM)', () => {
  it('detects ISO 20022 and FpML messages, refuses a DOCTYPE and a missing namespace', () => {
    const iso = detectMessage(`<?xml version="1.0"?>\n<!-- c --><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pacs.008.001.08"><x/></Document>`);
    expect(iso).toMatchObject({ family: 'iso20022', messageType: 'pacs.008.001.08', rootElement: 'Document' });
    const fp = detectMessage(`<fpml:requestConfirmation xmlns:fpml="http://www.fpml.org/FpML-5/confirmation" fpmlVersion="5-13"/>`);
    expect(fp).toMatchObject({ family: 'fpml', fpmlVersion: '5-13', view: 'confirmation', messageType: 'FpML 5-13 confirmation view requestConfirmation' });
    expect(detectMessage('<!DOCTYPE x [<!ENTITY a "b">]><x xmlns="u"/>')).toMatch(/DOCTYPE/);
    expect(detectMessage('<Document><a/></Document>')).toMatch(/no namespace/);
    expect(detectMessage('hello')).toMatch(/Not XML/);
  });

  it('loads a set only when every file matches its SHA-256, and finds it by namespace', async () => {
    const f = await fixture();
    const ok = await f.load();
    expect(ok.problems).toEqual([]);
    expect(ok.manifestSha256).toBe(await sha256Hex(f.bytes));
    expect(ok.sets.map((s) => [s.id, s.namespace, s.entry])).toEqual([['test.001.001.01', NS, 'test.001.001.01.xsd']]);
    f.files['test/types.xsd'] = enc.encode(TYPES + ' ');
    const tampered = await f.load();
    expect(tampered.sets).toEqual([]);
    expect(tampered.problems[0]).toMatch(/types\.xsd has SHA-256/);
    expect(findSchemaSet(ok.sets, detectMessage(`<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pacs.008.001.08"/>`) as never)).toBeNull();
  });

  it('passes a valid message, fails an invalid one with lines (values redacted) and a malformed one with line and column', async () => {
    const { sets } = await (await fixture()).load();
    const good = await validateMessage(sets[0], `<Document xmlns="${NS}">\n  <Nm>Ann</Nm>\n  <Amt>1.50</Amt>\n</Document>`);
    expect(good).toEqual({ valid: true, errors: [], truncated: false });
    const bad = await validateMessage(sets[0], `<Document xmlns="${NS}">\n  <Nm>Zebediah O'Quux</Nm>\n  <Amt>ten</Amt>\n</Document>`);
    expect(bad.valid).toBe(false);
    expect(bad.errors.map((e) => [e.line, e.kind])).toEqual([[2, 'schema'], [3, 'schema']]);
    expect(JSON.stringify(bad)).not.toMatch(/Zebediah|Quux|ten'/);
    expect(bad.errors[1].message).toMatch(/Amt.*redacted.*xs:decimal/);
    const broken = await validateMessage(sets[0], `<Document xmlns="${NS}">\n  <Nm>Ann</Nm>\n  <Amt>1</Amt></Doc>\n`);
    expect(broken.valid).toBe(false);
    expect(broken.errors[0]).toMatchObject({ line: 3, kind: 'parser' });
    expect(broken.errors[0].column).toBeGreaterThan(10);
  });

  it('redacts quoted values in libxml2 messages and keeps names', () => {
    expect(redactValues("Element '{u}IBAN': [facet 'pattern'] The value 'GB82 WEST' is not accepted by the pattern '[A-Z]{2}'."))
      .toBe("Element '{u}IBAN': [facet 'pattern'] The value <9 chars redacted> is not accepted by the pattern '[A-Z]{2}'.");
    expect(redactValues("Element '{u}Amt': 'O'Brien' is not a valid value of the atomic type 'xs:decimal'."))
      .toBe("Element '{u}Amt': <7 chars redacted> is not a valid value of the atomic type 'xs:decimal'.");
  });
});

describe('edge node agent card (A2A, signed by the node key)', () => {
  it('lists every agent with price, network, docs and the peer, and verifies', async () => {
    const k = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const pub = Array.from(new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey)), (b) => b.toString(16).padStart(2, '0')).join('');
    const mk = (name: string, price: number) => createPaidAgent({ offer: { name, description: `${name} agent.`, payTo: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', network: 'testnet', currency: 'XRP', price, stages: SCHEDULE_PRESETS['on-completion'].stages }, work: async () => ({}) });
    const input = {
      publicBase: 'https://node.example.com/testnet/agents', network: 'testnet', payTo: 'rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH', version: '16.7.0',
      agents: [{ id: 'timestamp', card: mk('CAPPZ signed timestamp', 0.05).card() }, { id: 'xml-validate', card: mk('CAPPZ XML validation', 0.05).card() }],
      peer: { base: 'https://node.example.com/agents', network: 'mainnet' },
      signer: { publicKeyHex: pub, declaredBy: null },
    };
    const card = await nodeAgentCard(input, async (b) => new Uint8Array(await crypto.subtle.sign('Ed25519', k.privateKey, b as BufferSource)));
    expect(card.skills.map((s) => s.id)).toEqual(['timestamp', 'xml-validate']);
    // Kept equal to agentCard.ts, which the Deno node cannot import (see nodeAgentCard.ts).
    expect([NODE_CARD_A2A_VERSION, NODE_CARD_PAID_EXTENSION]).toEqual([A2A_PROTOCOL_VERSION, PAID_AGENT_EXTENSION]);
    expect(paidAgentSkill(input.agents[0].card)).toEqual(buildAgentCard({ url: 'https://x', version: '1', paid: input.agents[0].card }).skills[0]);
    const ext = card.capabilities.extensions.find((e) => e.uri === NODE_AGENTS_EXTENSION)!.params as { agents: Array<{ id: string; price: string; skill: string; network: string }>; peer: { agentCard: string } };
    expect(ext.agents.map((a) => [a.id, a.price, a.network, a.skill])).toEqual([
      ['timestamp', '0.05', 'testnet', 'https://node.example.com/testnet/agents/timestamp/SKILL.md'],
      ['xml-validate', '0.05', 'testnet', 'https://node.example.com/testnet/agents/xml-validate/SKILL.md'],
    ]);
    expect(ext.peer.agentCard).toBe('https://node.example.com/.well-known/agent-card.json');
    expect(await verifyAgentCard(card, { expectedPublicKey: pub })).toMatchObject({ state: 'published-key', kid: pub });
    expect((await verifyAgentCard({ ...card, description: 'edited' })).state).toBe('bad-signature');
    expect((await verifyAgentCard(buildNodeAgentCard(input))).state).toBe('not-signed');
  });
});
