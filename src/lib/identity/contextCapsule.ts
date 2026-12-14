/**
 * COPE node crystallized. Node ID: v16-11-00-context-capsule.
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * A context capsule: what a person chooses to bring into any AI chat — the
 * COPE nodes they work from, a short note, and identity claims they decide to
 * disclose — signed by their own identity wallet key, so any assistant can
 * read it and anyone (or any tool) can verify it.
 *
 *  - The capsule is a compact JWS (ES256K, holder as secp256k1 did:key), with
 *    an audience, a nonce and an expiry. The text a person pastes carries a
 *    readable summary above the signed block; only the signed block counts.
 *  - Identity claims travel as an SD-JWT presentation (sdJwt.ts) whose key
 *    binding names the capsule's audience and nonce: only the disclosures the
 *    holder picked are in it, and it answers this capsule and no other.
 *  - Trust stays visible, never one `verified: true`: the signature proves
 *    who assembled the capsule; COPE references are what the holder names
 *    (not checked against the ledger here); claims carry their own
 *    presentation state (verified by an issuer, or self-asserted).
 *  - When a verifier gives a nonce (`aud`/`nonce`), the capsule answers that
 *    request only. Without one, a pasted capsule can be pasted again until it
 *    expires: keep the expiry short (default one hour).
 *
 * Nothing here touches a ledger: a capsule is shared, not recorded.
 */
import { toBase64Url, fromBase64Url } from './canonical.ts';
import { didKeyFor, parseDidKey } from './didKey.ts';
import { presentSdJwt, signJwt, verifyJwt, verifyPresentation, type PresentationResult } from './sdJwt.ts';

export const CAPSULE_TYP = 'cappz-capsule+jwt';
export const CAPSULE_DEFAULT_AUD = 'ai-chat';
export const CAPSULE_DEFAULT_TTL_MS = 60 * 60 * 1000;
export const CAPSULE_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_NOTE = 4000;
const MAX_COPE = 50;
const BEGIN = '-----BEGIN CAPPZ CONTEXT CAPSULE-----';
const END = '-----END CAPPZ CONTEXT CAPSULE-----';
/** A CAPPZ HD address (COPE nodes live at m/44'/144'/100'/cope/<topic>/<YYYY-MM-DD>; principles and other public nodes are allowed too). */
const HD_PATH = /^m\/44'\/144'\/[0-9]+'(\/[A-Za-z0-9._#'-]+){1,12}$/;

export interface CopeRef { path: string; title?: string; note?: string }

export interface CapsuleBody {
  v: 1;
  /** did:key (secp256k1) of the holder's identity wallet key. */
  holder: string;
  aud: string;
  nonce: string;
  iat: number;
  exp: number;
  /** Marketplace party the holder acts as, if any: its profile's key declaration names the same wallet key. */
  party?: string;
  cope: CopeRef[];
  note?: string;
  /** SD-JWT presentation, key-bound to this capsule's aud + nonce. */
  presentation?: string;
}

export interface CreateCapsuleOptions {
  holderPrivateKey: Uint8Array;
  /** Compressed secp256k1 public key, hex (the identity wallet address). */
  holderPublicKeyHex: string;
  cope?: readonly CopeRef[];
  note?: string;
  party?: string;
  /** An SD-JWT the holder holds (issuer JWT `~` the disclosures to reveal `~`): it is presented to this capsule's aud + nonce. */
  sdJwt?: string;
  aud?: string;
  /** From the verifier when one asked; otherwise random. */
  nonce?: string;
  ttlMs?: number;
  now?: number;
}

const randomNonce = () => toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
const clean = (s: string, max: number) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

export function normalizeCope(refs: readonly CopeRef[]): CopeRef[] {
  if (refs.length > MAX_COPE) throw new Error(`at most ${MAX_COPE} COPE references`);
  return refs.map((r) => {
    const path = String(r.path ?? '').trim();
    if (!HD_PATH.test(path)) throw new Error(`not a CAPPZ HD address: ${path || '(empty)'}`);
    return { path, ...(r.title ? { title: clean(r.title, 200) } : {}), ...(r.note ? { note: clean(r.note, 500) } : {}) };
  });
}

/** Builds and signs a capsule (compact JWS). */
export async function createContextCapsule(o: CreateCapsuleOptions): Promise<string> {
  const now = o.now ?? Date.now();
  const ttl = o.ttlMs ?? CAPSULE_DEFAULT_TTL_MS;
  if (!(ttl > 0) || ttl > CAPSULE_MAX_TTL_MS) throw new Error(`a capsule lives between 1 ms and ${CAPSULE_MAX_TTL_MS / 86_400_000} days`);
  const holder = didKeyFor('secp256k1', o.holderPublicKeyHex);
  const aud = clean(o.aud ?? CAPSULE_DEFAULT_AUD, 200) || CAPSULE_DEFAULT_AUD;
  const nonce = clean(o.nonce ?? randomNonce(), 200) || randomNonce();
  let presentation: string | undefined;
  if (o.sdJwt) {
    const parts = o.sdJwt.trim().split('~').filter(Boolean);
    if (!parts.length || parts[0].split('.').length !== 3) throw new Error('sdJwt must be an issuer JWT followed by ~disclosures~');
    presentation = await presentSdJwt(parts[0], parts.slice(1), o.holderPrivateKey, aud, nonce, now);
  }
  const body: CapsuleBody = {
    v: 1, holder, aud, nonce, iat: Math.floor(now / 1000), exp: Math.floor((now + ttl) / 1000),
    ...(o.party ? { party: clean(o.party, 96) } : {}),
    cope: normalizeCope(o.cope ?? []),
    ...(o.note ? { note: clean(o.note, MAX_NOTE) } : {}),
    ...(presentation ? { presentation } : {}),
  };
  return signJwt({ typ: CAPSULE_TYP, kid: holder }, body as unknown as Record<string, unknown>, o.holderPrivateKey);
}

export type CapsuleState = 'valid' | 'expired' | 'not-yet-valid' | 'bad-signature' | 'audience-mismatch' | 'nonce-mismatch' | 'malformed';

export interface CapsuleVerdict {
  state: CapsuleState;
  because: string;
  body?: CapsuleBody;
  /** Who assembled it: the holder's key signed it (the only thing the signature proves). */
  holder?: string;
  /** COPE references are named by the holder; this check does not look them up on the ledger. */
  cope: { refs: CopeRef[]; checked: 'named-by-holder' };
  /** Identity claims, with their own state; null when the capsule discloses none. */
  claims: (PresentationResult & { holderMatches: boolean }) | null;
}

/** Pulls the signed block out of pasted text (or takes a bare JWS). */
export function extractCapsule(text: string): string | null {
  const t = text.trim();
  const i = t.indexOf(BEGIN); const j = t.indexOf(END);
  const inner = i >= 0 && j > i ? t.slice(i + BEGIN.length, j) : t;
  const jws = inner.replace(/\s+/g, '');
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jws) ? jws : null;
}

export async function verifyContextCapsule(input: string, expect: { now?: number; aud?: string; nonce?: string; revokedAttestations?: ReadonlySet<string> } = {}): Promise<CapsuleVerdict> {
  const none = { cope: { refs: [] as CopeRef[], checked: 'named-by-holder' as const }, claims: null };
  const jws = extractCapsule(input);
  if (!jws) return { state: 'malformed', because: 'no capsule found in the text', ...none };
  let unverified: CapsuleBody;
  try { unverified = JSON.parse(new TextDecoder().decode(fromBase64Url(jws.split('.')[1]))) as CapsuleBody; } catch { return { state: 'malformed', because: 'the capsule body is unreadable', ...none }; }
  const key = typeof unverified?.holder === 'string' ? parseDidKey(unverified.holder) : null;
  if (!key || key.algorithm !== 'secp256k1') return { state: 'malformed', because: 'the holder is not a secp256k1 did:key', ...none };
  const signed = await verifyJwt(jws, key.publicKeyHex);
  if (!signed || signed.header.typ !== CAPSULE_TYP) return { state: 'bad-signature', because: 'the holder key did not sign this capsule (or it was changed after signing)', ...none };
  const body = signed.payload as unknown as CapsuleBody;
  let refs: CopeRef[];
  try { refs = normalizeCope(Array.isArray(body.cope) ? body.cope : []); } catch (e) { return { state: 'malformed', because: (e as Error).message, ...none }; }
  const base = { body, holder: body.holder, cope: { refs, checked: 'named-by-holder' as const } };
  const now = Math.floor((expect.now ?? Date.now()) / 1000);
  let claims: CapsuleVerdict['claims'] = null;
  if (body.presentation) {
    const r = await verifyPresentation(body.presentation, { aud: body.aud, nonce: body.nonce, now: expect.now, maxAgeSec: Math.max(0, Number(body.exp) - Number(body.iat)) + 120, revokedAttestations: expect.revokedAttestations });
    // The claims must be bound to the same key that signed the capsule.
    const holderMatches = !!r.subject && r.subject === body.holder;
    claims = { ...r, holderMatches };
  }
  if (body.v !== 1 || typeof body.exp !== 'number' || typeof body.iat !== 'number') return { state: 'malformed', because: 'the capsule has no version or validity window', ...base, claims };
  if (body.iat > now + 300) return { state: 'not-yet-valid', because: 'the capsule is dated in the future', ...base, claims };
  if (body.exp <= now) return { state: 'expired', because: `the capsule expired ${new Date(body.exp * 1000).toISOString()}`, ...base, claims };
  if (expect.aud !== undefined && body.aud !== expect.aud) return { state: 'audience-mismatch', because: `made for ${body.aud}, not ${expect.aud}`, ...base, claims };
  if (expect.nonce !== undefined && body.nonce !== expect.nonce) return { state: 'nonce-mismatch', because: 'it answers another request', ...base, claims };
  const claimText = claims ? (claims.holderMatches ? `; claims: ${claims.state}` : '; claims: bound to a different key than the capsule (ignore them)') : '';
  return { state: 'valid', because: `signed by ${body.holder.slice(0, 24)}…, valid until ${new Date(body.exp * 1000).toISOString()}${expect.nonce ? ', answers your nonce' : ', no verifier nonce (a copy can be pasted again until it expires)'}${claimText}`, ...base, claims };
}

/** The text a person pastes into a chat: a readable summary, then the signed block. */
export function formatCapsule(jws: string, claims: Record<string, unknown> = {}): string {
  const body = JSON.parse(new TextDecoder().decode(fromBase64Url(jws.split('.')[1]))) as CapsuleBody;
  const lines = [
    'CAPPZ context capsule — what I chose to share with this assistant.',
    `Holder: ${body.holder}${body.party ? ` (marketplace party ${body.party})` : ''}`,
    `Valid until ${new Date(body.exp * 1000).toISOString()} · audience ${body.aud}`,
    'Only the signed block below counts; verify it with: npx -y @cappz/market verify-capsule "<paste>"',
  ];
  if (body.note) lines.push('', 'Note:', body.note);
  if (body.cope.length) lines.push('', 'COPE nodes I work from (named by me, look them up before relying on them):', ...body.cope.map((c) => `- ${c.path}${c.title ? ` — ${c.title}` : ''}${c.note ? `: ${c.note}` : ''}`));
  const names = Object.keys(claims);
  if (body.presentation) lines.push('', `Disclosed identity claims${names.length ? `: ${names.map((n) => `${n} = ${JSON.stringify(claims[n])}`).join(', ')}` : ' (in the signed block)'}.`);
  const wrapped = jws.match(/.{1,76}/g) ?? [jws];
  lines.push('', BEGIN, ...wrapped, END);
  return lines.join('\n') + '\n';
}

export const capsuleBodyOf = (jws: string): CapsuleBody => JSON.parse(new TextDecoder().decode(fromBase64Url(jws.split('.')[1]))) as CapsuleBody;
