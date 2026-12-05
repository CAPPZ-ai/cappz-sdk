/**
 * COPE node crystallized. Node ID: v16-07-00-node-agent-card.
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 *
 * One A2A agent card for a whole edge node (served at /.well-known/agent-card.json):
 * every paid agent on this instance as a skill, each with its price, network, payout
 * address, stages and docs, plus the peer instance on the other network. Same card shape,
 * paid-agent extension and skill wording as agentCard.ts's buildAgentCard, and the same
 * detached JWS (EdDSA over the canonical card without `signatures`), so verifyAgentCard
 * checks it. It does not import agentCard.ts: that module pulls agentRequestAuth and the
 * browser storage graph, which the Deno edge node must not load (deno check fails on it);
 * src/test/xml-validate.test.ts keeps the constants and the skill shape equal to
 * buildAgentCard's. The other difference is the signer: a node key
 * lives as a non-extractable WebCrypto key, so signing takes a sign function instead of
 * a seed (Ed25519 is deterministic: the bytes equal signAgentCard's for the same key).
 *
 * Who vouches for the key rides in two places: inside the signed card (extension
 * card-signing-key/v1 with the declaration hash, the declaring wallet's XRPL address and,
 * for an on-ledger declaration, its transaction) and in the signature's unprotected
 * header (keyDeclaration for a wallet-signed declaration, which verifyAgentCard reads).
 */
import type { KeyDeclaration } from '../identity/keyDeclaration';
import { canonicalJson, toBase64Url, utf8 } from '../identity/canonical';

/** Equal to agentCard.ts (A2A_PROTOCOL_VERSION, PAID_AGENT_EXTENSION); a test keeps them so. */
export const NODE_CARD_A2A_VERSION = '0.3.0';
export const NODE_CARD_PAID_EXTENSION = 'https://cappz.ai/ext/paid-agent/v1';

/** The parts of agentCard.ts's types this card uses (structurally equal, so verifyAgentCard takes the card). */
export interface PaidAgentCard { name: string; description: string; network: string; payTo: string; currency: string; issuer: string | null; price: string; stages: Array<{ label: string; kind: string; share: number; amount: string; deliverable?: string }> }
export interface AgentSkill { id: string; name: string; description: string; tags: string[]; examples?: string[]; inputModes?: string[]; outputModes?: string[] }
export interface AgentCard {
  protocolVersion: string; name: string; description: string; url: string; preferredTransport: string; version: string;
  provider?: { organization: string; url: string }; documentationUrl?: string;
  capabilities: { streaming: boolean; pushNotifications: boolean; stateTransitionHistory: boolean; extensions: Array<{ uri: string; description?: string; required?: boolean; params?: Record<string, unknown> }> };
  defaultInputModes: string[]; defaultOutputModes: string[]; skills: AgentSkill[]; supportsAuthenticatedExtendedCard: boolean;
  signatures?: Array<{ protected: string; signature: string; header?: Record<string, unknown> }>;
}

/** The skill buildAgentCard makes for one paid agent (same wording). */
export function paidAgentSkill(p: PaidAgentCard): AgentSkill {
  const slug = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return { id: slug || 'paid-job', name: p.name, description: `${p.description} Price: ${p.price} ${p.currency} per job (${p.stages.map((s) => `${s.label} ${s.amount}`).join(', ')}).`, tags: ['paid', p.currency.toLowerCase(), `xrpl-${p.network}`], inputModes: ['application/json'], outputModes: ['application/json'] };
}

export const NODE_AGENTS_EXTENSION = 'https://cappz.ai/ext/edge-node-agents/v1';
export const CARD_SIGNING_KEY_EXTENSION = 'https://cappz.ai/ext/card-signing-key/v1';

export interface NodeAgentEntry {
  /** Path segment under the base (timestamp, xml-validate, …). */
  id: string;
  card: PaidAgentCard;
  howToUse?: string;
}
export interface NodeSigner {
  publicKeyHex: string;
  /** declaredBy as the agents serve it (signerInfo), or null when no wallet vouches for the key. */
  declaredBy: { xrplAddress: string; walletPublicKey: string | null; declarationHash: string; onLedger?: { network: string; txHash: string }; expiresAt: string; isPayTo: boolean } | null;
  keyDeclaration?: KeyDeclaration;
}
export interface NodeCardInput {
  /** The agents' public base (…/agents). */
  publicBase: string;
  network: string;
  payTo: string;
  version: string;
  agents: NodeAgentEntry[];
  peer?: { base: string; network: string } | null;
  signer: NodeSigner;
  name?: string;
}

/** The unsigned card: one skill per agent, the node's agents and peer in an extension, the signer in another. */
export function buildNodeAgentCard(i: NodeCardInput): AgentCard {
  const base = i.publicBase.replace(/\/+$/, '');
  const docs = (id: string) => ({ skill: `${base}/${id}/SKILL.md`, card: `${base}/${id}/agent`, guide: `${base}/#try-${id}`, endpoint: `${base}/${id}` });
  const skills: AgentSkill[] = [];
  const agents = i.agents.map((a) => {
    const s = paidAgentSkill(a.card);
    skills.push({ ...s, id: a.id, description: `${s.description} Endpoint: ${base}/${a.id}. How to hire: ${base}/${a.id}/SKILL.md.`, tags: [...s.tags, 'cappz-edge-node'], ...(a.howToUse ? { examples: [a.howToUse] } : {}) });
    return { id: a.id, name: a.card.name, ...docs(a.id), network: a.card.network, payTo: a.card.payTo, currency: a.card.currency, issuer: a.card.issuer, price: a.card.price, stages: a.card.stages.map((st) => ({ label: st.label, kind: st.kind, amount: st.amount })) };
  });
  const d = i.signer.declaredBy;
  const host = new URL(base).host;
  return {
    protocolVersion: NODE_CARD_A2A_VERSION,
    name: i.name ?? `CAPPZ edge node paid agents (${host}, ${i.network})`,
    description: `Pay-per-job agents on a CAPPZ edge node, paid in XRP on the XRP Ledger (${i.network}) to ${i.payTo}. Every result is signed with the node's Ed25519 key ${i.signer.publicKeyHex}. No account and no API key: open a job, pay the stage shown with its destination tag, collect the result.${i.peer ? ` The same agents on ${i.peer.network}: ${i.peer.base}.` : ''}`,
    url: base, preferredTransport: 'HTTP+JSON', version: i.version,
    provider: { organization: `CAPPZ edge node ${host}`, url: `${base}/` },
    documentationUrl: `${base}/llms.txt`,
    capabilities: {
      streaming: false, pushNotifications: false, stateTransitionHistory: true,
      extensions: [
        { uri: NODE_CARD_PAID_EXTENSION, required: true, description: `Each skill is a paid agent at its own endpoint, paid per job in XRP on XRPL ${i.network}: POST <endpoint>/jobs {"input"} → pay the stage shown → GET <endpoint>/jobs/<id>/stages/<n>/result.`, params: { network: i.network, payTo: i.payTo, protocol: 'POST /jobs {"input"} → pay → POST /jobs/<id>/payments {"txHash"} → GET /jobs/<id>/stages/<n>/result' } },
        { uri: NODE_AGENTS_EXTENSION, required: false, description: 'Every agent on this instance with price, stages and docs, and the same agents on the other network.',
          params: { network: i.network, payTo: i.payTo, agents, docs: { guide: `${base}/`, llms: `${base}/llms.txt`, openapi: `${base}/openapi.json`, verifier: `${base}/verify.mjs`, keyDeclarations: `${base}/key-declarations.json` }, peer: i.peer ? { network: i.peer.network, base: i.peer.base, agentCard: `${new URL(i.peer.base).origin}${new URL(i.peer.base).pathname.replace(/\/agents\/?$/, '')}/.well-known/agent-card.json` } : null } },
        { uri: CARD_SIGNING_KEY_EXTENSION, required: false,
          description: d ? `Signed by node key ${i.signer.publicKeyHex}, declared for signing by wallet ${d.xrplAddress}${d.onLedger ? ` on the XRP Ledger (${d.onLedger.network}, tx ${d.onLedger.txHash})` : ''} until ${d.expiresAt}.` : `Signed by node key ${i.signer.publicKeyHex}; no wallet declaration vouches for it yet.`,
          params: { signerPublicKey: i.signer.publicKeyHex, declaredBy: d } },
      ],
    },
    defaultInputModes: ['application/json'], defaultOutputModes: ['application/json'], skills, supportsAuthenticatedExtendedCard: false,
  };
}

/** Sign a card with an Ed25519 sign function (e.g. WebCrypto with the node key); verifyAgentCard checks the result. */
export async function signAgentCardWith(card: AgentCard, publicKeyHex: string, sign: (bytes: Uint8Array) => Promise<Uint8Array>, header?: Record<string, unknown>): Promise<AgentCard> {
  const { signatures: _s, ...rest } = card;
  const prot = toBase64Url(utf8(JSON.stringify({ alg: 'EdDSA', typ: 'JOSE', kid: publicKeyHex.toLowerCase() })));
  const sig = toBase64Url(await sign(utf8(`${prot}.${toBase64Url(utf8(canonicalJson(rest)))}`)));
  return { ...rest, signatures: [{ protected: prot, signature: sig, ...(header && Object.keys(header).length ? { header } : {}) }] };
}

/** Build and sign the node's card; the declaration (wallet-signed) or its on-ledger reference rides in the header. */
export async function nodeAgentCard(i: NodeCardInput, sign: ((bytes: Uint8Array) => Promise<Uint8Array>) | null): Promise<AgentCard> {
  const card = buildNodeAgentCard(i);
  if (!sign) return card;
  const d = i.signer.declaredBy;
  return signAgentCardWith(card, i.signer.publicKeyHex, sign, {
    ...(i.signer.keyDeclaration ? { keyDeclaration: i.signer.keyDeclaration } : {}),
    ...(d ? { signerDeclaration: d.declarationHash } : {}),
  });
}
