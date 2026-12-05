/**
 * @cappz/sdk/deadman — a dead-man switch on the XRP Ledger and an edge node (16.7.0): check-ins are the owner's
 * own XRPL transactions tagged with a PIN, content is sealed so the node never reads it, and on trigger the node
 * releases trustee-sealed key shares (k of n) and escrow fulfillments. No hosted function, no custody.
 */
export * from '../lib/deadman/deadmanSwitch';
export { splitSecret, combineShares, type Share } from '../lib/deadman/shamir';
