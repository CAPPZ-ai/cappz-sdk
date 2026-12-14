/**
 * COPE node crystallized. Node ID: v16-15-00-attestation-signer.
 * Provenance: m/44'/144'/100'/principles/cope/v1#local-first
 *
 * Who stands behind a reputation attestation's key? (16.15.0)
 *
 * A connector run by anyone (`cappz-market connector`) signs reputation attestations with
 * its own Ed25519 attestation key. That key is trusted when an XRPL account declared it for
 * purpose 'attestation' in a cappz/keyz AccountSet (packages/cappz-edge-node/agents/ledgerKeyz.ts,
 * the same rules as an edge node's key), the declaration is not revoked or expired, and the
 * attestation names that declaration. The signature, the declaration and the account are
 * reported separately: a valid signature by an undeclared key is "signed, unbound", never
 * "verified".
 */
import { verifyReputation, type ReputationCheckState, type SignedReputation } from './reputationAttestation';
import { checkAnchor, parseAnchorRef, xrplRpc, type Rpc } from '../../../packages/cappz-edge-node/agents/ledgerKeyz';

export const ATTESTATION_PURPOSE = 'attestation';

export type SignerState = 'declared' | 'revoked' | 'expired' | 'not-yet' | 'invalid' | 'no-declaration' | 'unreadable';

export interface AttestationCheck {
  /** The signature and freshness of the attestation itself. */
  signature: { state: ReputationCheckState; because: string };
  /** Whether an XRPL account declared the signing key for attestations, and which. */
  signer: { state: SignerState; account: string | null; declaration: string | null; until?: string; because: string };
  /** One line for a person; never says "verified" unless both parts hold. */
  summary: string;
}

/** Check an attestation's signature and its signer's ledger declaration (`expectAccount`: the account you expect behind it). */
export async function checkAttestationSigner(signed: SignedReputation, o: { expectAccount?: string; rpc?: Rpc; now?: number } = {}): Promise<AttestationCheck> {
  const now = o.now ?? Date.now();
  const raw = verifyReputation(signed, undefined, new Date(now).toISOString());
  const sigOk = raw.state === 'verified-unbound';
  const signature = sigOk ? { state: raw.state, because: 'the signature verifies over this attestation, which is current' } : raw;
  const ref = signed?.signerDeclaration ?? null;
  let signer: AttestationCheck['signer'];
  const anchor = parseAnchorRef(ref);
  if (!ref) signer = { state: 'no-declaration', account: null, declaration: null, because: 'the attestation names no ledger declaration of its key' };
  else if (!anchor) signer = { state: 'invalid', account: null, declaration: ref, because: 'the declaration reference is not xrpl:<network>:<hash>' };
  else {
    try {
      const st = await checkAnchor(anchor, signed.signature.publicKey.toLowerCase(), ATTESTATION_PURPOSE, o.rpc ?? xrplRpc, now);
      const account = st.state === 'declared' || st.state === 'revoked' ? st.account : st.tx?.account ?? null;
      signer = { state: st.state, account, declaration: ref, ...(st.state === 'declared' ? { until: st.until } : {}), because: st.because };
      if (st.state === 'declared' && o.expectAccount && st.account !== o.expectAccount) signer = { ...signer, state: 'invalid', because: `declared by ${st.account}, not ${o.expectAccount}` };
    } catch (e) { signer = { state: 'unreadable', account: null, declaration: ref, because: `the ledger could not be read: ${(e as Error).message}` }; }
  }
  const summary = !sigOk ? `Not usable: ${signature.because}.`
    : signer.state === 'declared' ? `Signed by a key that ${signer.account} declared for attestations (until ${signer.until}): that account stands behind these facts.`
    : `Signed, but the signer is not bound to an account (${signer.because}).`;
  return { signature, signer, summary };
}
