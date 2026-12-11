/**
 * COPE node crystallized.
 * Node ID: v16-10-00-outflow-guard-bitcoin
 * Provenance: m/44'/144'/100'/principles/cope/v1#marketplace
 * governingPrinciple: m/44'/144'/100'/principles/cope/v1
 *
 * Bitcoin leg of the multi-chain outflow guard. The vault is a Taproot output whose internal key is the BIP-341
 * NUMS point H (no one knows its discrete log, so the key path is off) with exactly two script leaves:
 *
 *   (A) routine:  <G> OP_CHECKSIGVERIFY <op1> OP_CHECKSIG <op2> OP_CHECKSIGADD … <opn> OP_CHECKSIGADD <k> OP_NUMEQUAL
 *   (B) recovery: <delay> OP_CHECKSEQUENCEVERIFY OP_DROP <r1> OP_CHECKSIG <r2> OP_CHECKSIGADD … <t> OP_NUMEQUAL
 *
 * The ledger enforces the commitment: every spend either carries the guard's signature with k operators (A), or
 * waits a public relative delay and carries t recovery signatures (B). The guard signs only leaf A, with
 * SIGHASH_DEFAULT/ALL, over inputs that are the vault's current unspent outputs and that no live approval of
 * this leg already covers: a Bitcoin signature never expires, so each input set is signed once (self-spends,
 * which rotate inputs to void an outstanding signature, are the one exception).
 *
 * Setup facts (leg.setup): { operators: x-only hex[] (1..15), perSpend: k, recovery: x-only hex[] (2..15),
 * recoveryThreshold: t (2..len), recoveryDelayBlocks: 144..65535 }. Amounts are integer sats, asset 'native'.
 */
import { secp256k1, schnorr } from '@noble/curves/secp256k1.js';
import { Address, OutScript, Script, SigHash, Transaction, TaprootControlBlock, p2tr, p2tr_ms, taprootNumsKey } from '@scure/btc-signer';
import type { CustomScript } from '@scure/btc-signer';
import { fromHex, toHex } from '../../../identity/canonical.ts';
import { ledgerById, type LedgerDef } from '../ledgers.ts';
import type {
  GuardKeyInfo, GuardReason, LedgerContext, LedgerReader, OutflowAdapter, OutflowApprovalV2, OutflowLeg, OutflowOutput, ParsedOutflow,
  SetupCheck, SetupFinding, ValidatedOutflow,
} from '../types.ts';

export interface BitcoinLegSetup {
  operators: string[];
  perSpend: number;
  recovery: string[];
  recoveryThreshold: number;
  recoveryDelayBlocks: number;
}

/** A vault output the reader saw unspent (Esplora /address/:addr/utxo, mempool included). */
export interface BitcoinUtxo { txid: string; vout: number; value: number }

export interface BitcoinLeaf {
  /** Leaf script (hex, without the leaf version). */
  script: string;
  /** BIP-341 control block (hex). */
  controlBlock: string;
  leafVersion: number;
  /** The PSBT_IN_TAP_LEAF_SCRIPT entry as btc-signer takes it in addInput/updateInput. */
  tapLeafScript: NonNullable<Parameters<Transaction['addInput']>[0]['tapLeafScript']>[number];
}

export interface BitcoinVault {
  address: string;
  /** Output script (hex): OP_1 <32-byte tweaked key>. */
  script: string;
  internalKey: string;
  merkleRoot: string;
  leaves: { routine: BitcoinLeaf; recovery: BitcoinLeaf };
}

const TAPSCRIPT = 0xc0;
const XONLY = /^[0-9a-f]{64}$/;
// Consensus allows 999 keys per tapscript; 15 keeps witnesses small and matches common custody quorums.
const MAX_KEYS = 15;
// Relative delay in blocks (BIP-68 height form: 16 bits). 144 ≈ one day, the shortest break-glass worth watching.
const MIN_DELAY = 144; const MAX_DELAY = 65_535;
// nSequence values that enable no relative timelock (BIP-68 needs bit 31 clear and a value below these).
const OK_SEQUENCE = new Set([0xffff_ffff, 0xffff_fffe, 0xffff_fffd]);
const LOCKTIME_THRESHOLD = 500_000_000;
const PAGE = 25;

// ── Networks and addresses ───────────────────────────────────────────────────

type Net = { bech32: string; pubKeyHash: number; scriptHash: number; wif: number };

/** btc-signer network parameters for a bitcoin ledger (the hrp comes from ledgers.ts). */
export function bitcoinNetwork(ledger: LedgerDef): Net {
  if (ledger.family !== 'bitcoin' || !ledger.hrp) throw new Error(`${ledger.id} is not a bitcoin ledger.`);
  return ledger.hrp === 'bc' ? { bech32: 'bc', pubKeyHash: 0x00, scriptHash: 0x05, wif: 0x80 } : { bech32: ledger.hrp, pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef };
}

/** The output script (hex) of an address on this ledger, or null when the address is not valid there. */
export function bitcoinScriptOf(address: string, ledger: LedgerDef): string | null {
  try { return toHex(OutScript.encode(Address(bitcoinNetwork(ledger)).decode(address))); } catch { return null; }
}

/** The address of an output script on this ledger, or null (OP_RETURN, bare multisig, non-standard). */
function addressOfScript(script: Uint8Array, net: Net): string | null {
  try { return Address(net).encode(OutScript.decode(script)); } catch { return null; }
}

const isP2tr = (address: string, ledger: LedgerDef): boolean => {
  try { return Address(bitcoinNetwork(ledger)).decode(address).type === 'tr'; } catch { return false; }
};

const validXOnly = (k: unknown): boolean => {
  if (typeof k !== 'string' || !XONLY.test(k)) return false;
  try { secp256k1.Point.fromHex(`02${k}`); return true; } catch { return false; }
};

// ── Vault ────────────────────────────────────────────────────────────────────

/**
 * Leaf scripts. The operator tail of A and the key tail of B are exactly btc-signer's p2tr_ms (BIP-342
 * CHECKSIG/CHECKSIGADD/NUMEQUAL), so the k-of-n semantics are the library's audited form; A prefixes the guard
 * as a CHECKSIGVERIFY (no valid guard signature, the script aborts), B prefixes the relative delay.
 */
export function bitcoinLeafScripts(setup: BitcoinLegSetup, guardXOnly: string): { routine: Uint8Array; recovery: Uint8Array } {
  const ops = setup.operators.map(fromHex);
  const rec = setup.recovery.map(fromHex);
  const routine = Script.encode([fromHex(guardXOnly), 'CHECKSIGVERIFY', ...Script.decode(p2tr_ms(setup.perSpend, ops).script)]);
  return { routine, recovery: recoveryScript(setup, rec) };
}

const recoveryScript = (setup: BitcoinLegSetup, rec = setup.recovery.map(fromHex)): Uint8Array =>
  Script.encode([setup.recoveryDelayBlocks, 'CHECKSEQUENCEVERIFY', 'DROP', ...Script.decode(p2tr_ms(setup.recoveryThreshold, rec).script)]);

/** The guarded vault for a leg's setup and its guard key: address, output script and both leaves. */
export function bitcoinVault(setup: BitcoinLegSetup, guardXOnly: string, ledger: LedgerDef): BitcoinVault {
  const { routine, recovery } = bitcoinLeafScripts(setup, guardXOnly);
  // Custom leaves are "unknown" output types to btc-signer, hence allowUnknownOutputs for the tree.
  const t = p2tr(taprootNumsKey(), [{ script: routine }, { script: recovery }], bitcoinNetwork(ledger), true);
  const leaf = (s: Uint8Array): BitcoinLeaf => {
    const entry = (t.tapLeafScript ?? []).find(([, sv]) => toHex(sv.subarray(0, -1)) === toHex(s));
    if (!entry) throw new Error('vault: leaf missing from the tree');
    return { script: toHex(s), controlBlock: toHex(TaprootControlBlock.encode(entry[0])), leafVersion: TAPSCRIPT, tapLeafScript: entry };
  };
  return { address: t.address, script: toHex(t.script), internalKey: toHex(t.tapInternalKey), merkleRoot: toHex(t.tapMerkleRoot), leaves: { routine: leaf(routine), recovery: leaf(recovery) } };
}

function setupProblem(s: Partial<BitcoinLegSetup> | undefined): string | null {
  if (!s || typeof s !== 'object') return 'setup is required.';
  const keys = (v: unknown, min: number, what: string) => {
    if (!Array.isArray(v) || v.length < min || v.length > MAX_KEYS || v.some((k) => !validXOnly(k))) return `setup.${what}: ${min} to ${MAX_KEYS} x-only secp256k1 public keys (64 lower-case hex).`;
    if (new Set(v).size !== v.length) return `setup.${what}: a key appears twice.`;
    return null;
  };
  const o = keys(s.operators, 1, 'operators'); if (o) return o;
  if (!Number.isInteger(s.perSpend) || s.perSpend! < 1 || s.perSpend! > s.operators!.length) return `setup.perSpend: 1 to ${s.operators!.length} operators per spend.`;
  const r = keys(s.recovery, 2, 'recovery'); if (r) return r;
  // t ≥ 2: one stolen recovery key alone never breaks glass.
  if (!Number.isInteger(s.recoveryThreshold) || s.recoveryThreshold! < 2 || s.recoveryThreshold! > s.recovery!.length) return `setup.recoveryThreshold: 2 to ${s.recovery!.length}.`;
  if (!Number.isInteger(s.recoveryDelayBlocks) || s.recoveryDelayBlocks! < MIN_DELAY || s.recoveryDelayBlocks! > MAX_DELAY) return `setup.recoveryDelayBlocks: ${MIN_DELAY} to ${MAX_DELAY} blocks (the public wait before break-glass).`;
  return null;
}

// ── Guard key ────────────────────────────────────────────────────────────────

/** The guard's secp256k1 secret: the seed as a big-endian integer mod n (never zero). */
function guardSecret(seed: Uint8Array): Uint8Array {
  const n = secp256k1.Point.CURVE().n;
  const d = BigInt(`0x${toHex(seed.slice(0, 32))}`) % n;
  if (d === 0n) throw new Error('guard seed reduces to zero mod n.');
  return fromHex(d.toString(16).padStart(64, '0'));
}

// ── PSBT plumbing ────────────────────────────────────────────────────────────

const b64 = {
  encode: (b: Uint8Array) => { let s = ''; for (const x of b) s += String.fromCharCode(x); return btoa(s); },
  decode: (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

/** The finalizer for leaf A: guard signature plus exactly k operator signatures (NUMEQUAL fails on more). */
function routineFinalizer(setup: BitcoinLegSetup): CustomScript {
  return {
    encode(ops) {
      if (!ops) return undefined;
      // <G> CHECKSIGVERIFY followed by the operator p2tr_ms tail.
      if (ops.length < 4 || !(ops[0] instanceof Uint8Array) || ops[1] !== 'CHECKSIGVERIFY') return undefined;
      const tail = toHex(Script.encode(ops.slice(2)));
      if (tail !== toHex(p2tr_ms(setup.perSpend, setup.operators.map(fromHex)).script)) return undefined;
      return { type: 'cappz_guard_routine', guard: ops[0] };
    },
    decode: () => undefined,
    finalizeTaproot(script, parsed, sigs) {
      const find = (k: Uint8Array) => sigs.find(([s]) => toHex(s.pubKey) === toHex(k))?.[1];
      const g = find(parsed.guard as Uint8Array);
      if (!g) return undefined;
      const picked: Uint8Array[] = []; let n = 0;
      for (const op of setup.operators) {
        const s = n < setup.perSpend ? find(fromHex(op)) : undefined;
        if (s) n++;
        picked.push(s ?? new Uint8Array(0)); // an empty signature adds 0 under BIP-342 CHECKSIGADD
      }
      if (n !== setup.perSpend) return undefined;
      // The witness is a stack: the last item is consumed first, so the guard's signature goes last, op1's next.
      return [...picked.reverse(), g, script];
    },
  };
}

const txOpts = (setup?: BitcoinLegSetup) => ({ allowUnknownOutputs: true, ...(setup ? { customScripts: [routineFinalizer(setup)] } : {}) });

const loadPsbt = (u: unknown, setup?: BitcoinLegSetup): Transaction => {
  const s = (u as { psbt?: unknown } | null)?.psbt;
  if (typeof s !== 'string' || !s) throw new Error('unsigned.psbt: a base64 PSBT is required.');
  return Transaction.fromPSBT(b64.decode(s), txOpts(setup));
};

const outpoint = (txid: string, vout: number) => `${txid}:${vout}`;

/** The routine leaf's guard key if `script` is leaf A of `setup` (any guard), else null. */
function routineGuardOf(script: Uint8Array, setup: BitcoinLegSetup): string | null {
  const ops = Script.decode(script);
  if (ops.length < 4 || !(ops[0] instanceof Uint8Array) || ops[0].length !== 32 || ops[1] !== 'CHECKSIGVERIFY') return null;
  return toHex(Script.encode(ops.slice(2))) === toHex(p2tr_ms(setup.perSpend, setup.operators.map(fromHex)).script) ? toHex(ops[0]) : null;
}

// ── Adapter ──────────────────────────────────────────────────────────────────

const setupOf = (leg: OutflowLeg) => leg.setup as unknown as BitcoinLegSetup;

export const bitcoinAdapter: OutflowAdapter = {
  family: 'bitcoin',
  units(asset, value) {
    if (asset !== 'native') throw new Error(`Bitcoin legs carry only the native coin, not ${asset}.`);
    if (!/^\d+$/.test(String(value))) throw new Error(`${value} is not a whole number of sats.`);
    return BigInt(value);
  },
  legProblem(leg, ledger) {
    if (!isP2tr(leg.account, ledger)) return `account must be a Taproot (bech32m, ${ledger.hrp}1p…) address on ${ledger.label}.`;
    for (const d of leg.destinations) if (bitcoinScriptOf(d.address, ledger) === null) return `destination ${d.address} is not a valid ${ledger.label} address.`;
    for (const l of leg.limits) if (l.asset !== 'native') return `asset ${l.asset}: Bitcoin legs limit only 'native' (sats).`;
    if (!/^\d+$/.test(leg.maxFee)) return 'maxFee: whole sats.';
    return setupProblem(setupOf(leg));
  },
  async guardIdentity(seed): Promise<GuardKeyInfo> {
    const x = toHex(schnorr.getPublicKey(guardSecret(seed)));
    return { id: x, publicKey: x };
  },
  async parse(leg, ledger, unsigned, ctx): Promise<ParsedOutflow> {
    const reasons: GuardReason[] = [];
    const no = (code: string, message: string) => { if (!reasons.some((r) => r.code === code)) reasons.push({ code, message }); };
    const setup = setupOf(leg);
    const net = bitcoinNetwork(ledger);
    const vaultScript = bitcoinScriptOf(leg.account, ledger);
    const tx = loadPsbt(unsigned);
    const recovery = toHex(recoveryScript(setup));

    if (![1, 2, 3].includes(tx.version)) no('tx-version', `Transaction version ${tx.version} is not 1, 2 or 3; an unknown version may gain meaning the guard never checked.`);
    // One clock: a height. A future lock just parks a signature that never expires; bound it like other ledgers' expiry.
    if (tx.lockTime >= LOCKTIME_THRESHOLD) no('locktime-time', 'nLockTime is a timestamp; the guard accepts only 0 or a block height.');
    else if (tx.lockTime > ctx.height + leg.maxValidityAhead) no('locktime-ahead', `nLockTime ${tx.lockTime} is more than ${leg.maxValidityAhead} blocks past the tip ${ctx.height}.`);

    const utxos = Array.isArray(ctx.utxos) ? (ctx.utxos as BitcoinUtxo[]) : null;
    const unspent = new Map((utxos ?? []).map((u) => [outpoint(u.txid, u.vout), u]));
    const inputs: string[] = []; let inSum = 0n; let routineGuard: string | null = null;
    for (let i = 0; i < tx.inputsLength; i++) {
      const inp = tx.getInput(i);
      const op = outpoint(toHex(inp.txid!), inp.index!);
      inputs.push(op);
      const wu = inp.witnessUtxo;
      if (!wu || toHex(wu.script) !== vaultScript) { no('foreign-input', `Input ${op} does not spend the vault's output script (or carries no witnessUtxo); the guard signs only the vault's own coins.`); continue; }
      inSum += wu.amount;
      const leaves = inp.tapLeafScript ?? [];
      if (leaves.some(([, sv]) => toHex(sv.subarray(0, -1)) === recovery)) no('wrong-leaf', `Input ${op} offers the recovery leaf; the guard signs only the routine leaf (recovery needs no guard, only its delay).`);
      for (const [, sv] of leaves) {
        const g = sv[sv.length - 1] === TAPSCRIPT ? routineGuardOf(sv.subarray(0, -1), setup) : null;
        if (!g) { no('wrong-leaf', `Input ${op} carries a leaf that is not the vault's routine leaf (guard + ${setup.perSpend}-of-${setup.operators.length} operators).`); continue; }
        // The leaf commits to the vault only if (setup, its guard) rebuild the vault address.
        if (routineGuard !== g) {
          if (bitcoinVault(setup, g, ledger).script !== vaultScript) no('wrong-leaf', `Input ${op}: the routine leaf does not belong to this vault.`);
          routineGuard = g;
        }
      }
      if (!leaves.length) no('wrong-leaf', `Input ${op} carries no routine leaf to sign.`);
      // NONE/SINGLE leave outputs unsigned and ANYONECANPAY leaves inputs open: someone could change the payee or
      // amounts after the guard signed. DEFAULT/ALL commit to every input amount, script and output.
      if (inp.sighashType !== undefined && inp.sighashType !== SigHash.DEFAULT && inp.sighashType !== SigHash.ALL) no('sighash', `Input ${op} asks for sighash ${inp.sighashType}; only DEFAULT or ALL fix every input and output, so nothing can change after the guard signs.`);
      if (!OK_SEQUENCE.has(inp.sequence ?? 0xffff_ffff)) no('sequence', `Input ${op} has nSequence ${inp.sequence}, which enables a relative timelock (or is non-standard); the routine path needs none.`);
      if (inp.finalScriptWitness || inp.finalScriptSig) no('input-final', `Input ${op} is already finalized.`);
      if (utxos) {
        const u = unspent.get(op);
        if (!u) no('input-not-unspent', `Input ${op} is not among the vault's current unspent outputs (spent, unconfirmed elsewhere, or never the vault's).`);
        // Taproot sighashes commit to every input amount, so a lie only yields an invalid signature; still, the fee cap must be truthful.
        else if (BigInt(u.value) !== wu.amount) no('input-value-mismatch', `Input ${op} claims ${wu.amount} sats; the ledger says ${u.value}.`);
      }
    }
    if (!utxos) no('input-not-unspent', 'The ledger context lists no unspent outputs, so the inputs cannot be checked.');

    const outputs: OutflowOutput[] = []; let outSum = 0n; let change = 0n; let opReturns = 0;
    for (let i = 0; i < tx.outputsLength; i++) {
      const o = tx.getOutput(i);
      const script = o.script!; const amount = o.amount!;
      outSum += amount;
      if (script[0] === 0x6a) {
        opReturns++;
        if (amount > 0n) no('op-return-value', `Output ${i} burns ${amount} sats in an OP_RETURN.`);
        continue;
      }
      if (toHex(script) === vaultScript) { change += amount; continue; }
      const addr = addressOfScript(script, net);
      if (!addr) { no('nonstandard-output', `Output ${i} pays a script with no ${ledger.label} address.`); continue; }
      outputs.push({ destination: addr, asset: 'native', amount: amount.toString() });
    }
    const fee = inSum - outSum;
    if (fee < 0n) no('negative-fee', `Outputs (${outSum} sats) exceed inputs (${inSum} sats).`);
    const kind: ParsedOutflow['kind'] = tx.outputsLength > 0 && !outputs.length && !reasons.some((r) => r.code === 'nonstandard-output') ? 'self' : 'outflow';

    // A Bitcoin signature never expires: while an approved transaction can still confirm, its inputs are not
    // signed again (two outstanding outflows over one input set). A self-spend may reuse them: rotating inputs
    // back into the vault is how an outstanding signature is voided.
    if (kind !== 'self') {
      const taken = new Set((ctx.liveApprovals ?? []).flatMap((a) => (a.replay.kind === 'inputs' ? a.replay.value.split(',') : [])));
      const dup = inputs.filter((x) => taken.has(x));
      if (dup.length) no('inputs-already-approved', `Input(s) ${dup.join(', ')} are already in a live approval. A Bitcoin signature never expires, so the guard signs each input set once; spend or rotate them first.`);
    }

    return {
      intentHash: tx.id,
      account: reasons.some((r) => r.code === 'foreign-input') ? '' : leg.account,
      kind, outputs, fee: (fee < 0n ? 0n : fee).toString(),
      replay: { kind: 'inputs', value: [...inputs].sort().join(',') },
      expires: { kind: 'never', value: null },
      reasons,
      facts: { inputs, version: tx.version, lockTime: tx.lockTime, changeSats: change.toString(), opReturns, routineGuard },
    };
  },
  async cosign(leg, ledger, unsigned, parsed, seed) {
    const setup = setupOf(leg);
    const tx = loadPsbt(unsigned);
    if (tx.id !== parsed.intentHash) throw new Error('cosign: the PSBT is not the transaction that was approved.');
    const secret = guardSecret(seed);
    const me = toHex(schnorr.getPublicKey(secret));
    for (let i = 0; i < tx.inputsLength; i++) {
      for (const [, sv] of tx.getInput(i).tapLeafScript ?? []) {
        if (routineGuardOf(sv.subarray(0, -1), setup) !== me) throw new Error(`cosign: input ${i}'s routine leaf names another guard; this vault is not this guard's.`);
      }
      tx.signIdx(secret, i, [SigHash.DEFAULT, SigHash.ALL]);
    }
    void ledger;
    return { psbt: b64.encode(tx.toPSBT()), txid: tx.id };
  },
  checkSetup(leg, ledger, guard, facts): SetupCheck {
    const setup = setupOf(leg);
    const f = (facts ?? undefined) as { utxos?: BitcoinUtxo[]; balanceSats?: number } | undefined;
    const findings: SetupFinding[] = [];
    const sp = setupProblem(setup);
    if (sp) return { state: 'unknown', findings: [{ code: 'bad-setup', blocking: true, message: sp }], facts: f };
    if (setup.operators.includes(guard.id) || setup.recovery.includes(guard.id)) findings.push({ code: 'key-overlap', blocking: true, message: 'The guard key is also an operator or recovery key; the guard would be co-signing with itself.' });
    const both = setup.operators.filter((k) => setup.recovery.includes(k));
    if (both.length) findings.push({ code: 'operator-is-recovery', blocking: false, message: `${both.length} key(s) are both operator and recovery keys; a stolen one weakens both paths.` });
    const vault = bitcoinVault(setup, guard.id, ledger);
    if (vault.address !== leg.account) {
      const funded = (f?.balanceSats ?? 0) > 0;
      findings.push({ code: 'address-mismatch', blocking: true, message: `The account ${leg.account} is not this guard's vault for the declared setup (expected ${vault.address}); its scripts cannot be vouched for${funded ? ', and it holds funds' : ''}.` });
      return { state: funded ? 'guard-bypassable' : 'not-set-up', findings, facts: f };
    }
    if (!f) findings.push({ code: 'unread', blocking: false, message: 'The vault balance could not be read; the commitment itself was checked.' });
    findings.push({ code: 'commitment', blocking: false, message: `A Taproot script commitment the ledger enforces: the key path is the unspendable NUMS point, so the only spend paths are the routine leaf (guard + ${setup.perSpend}-of-${setup.operators.length} operators) and recovery (${setup.recoveryThreshold}-of-${setup.recovery.length} after ${setup.recoveryDelayBlocks} blocks).` });
    return { state: findings.some((x) => x.blocking) ? 'guard-bypassable' : 'guard-load-bearing', findings, facts: f };
  },
  approvalLive(a: OutflowApprovalV2, ctx: LedgerContext) {
    if (!Array.isArray(ctx.utxos) || a.replay.kind !== 'inputs') return true;
    const unspent = new Set((ctx.utxos as BitcoinUtxo[]).map((u) => outpoint(u.txid, u.vout)));
    const spentBy = (ctx.spentBy ?? {}) as Record<string, string>;
    // Live while it can still confirm (every input unspent) or while it is the transaction that spent them
    // (in the mempool or just confirmed, before reconciliation counts it): no gap in the window.
    return a.replay.value.split(',').every((op) => unspent.has(op) || spentBy[op] === a.intentHash);
  },
};

/**
 * An unsigned PSBT spending the given vault UTXOs back to the vault (containment: once it confirms, any
 * outstanding signature over those inputs is void). Signed by the guard as a self-spend, then by k operators.
 */
export function bitcoinSelfSpendPsbt(leg: OutflowLeg, ledger: LedgerDef, guardXOnly: string, utxos: BitcoinUtxo[], feeSats: number | bigint): string {
  const setup = setupOf(leg);
  const vault = bitcoinVault(setup, guardXOnly, ledger);
  if (vault.address !== leg.account) throw new Error('The leg account is not this guard\'s vault for the declared setup.');
  if (!utxos.length) throw new Error('No inputs to rotate.');
  const tx = new Transaction(txOpts());
  let sum = 0n;
  for (const u of utxos) {
    tx.addInput({ txid: u.txid, index: u.vout, witnessUtxo: { script: fromHex(vault.script), amount: BigInt(u.value) }, tapLeafScript: [vault.leaves.routine.tapLeafScript], sequence: 0xffff_fffd });
    sum += BigInt(u.value);
  }
  const out = sum - BigInt(feeSats);
  // 330 sats: the P2TR dust limit at the default relay fee.
  if (out < 330n) throw new Error(`After a ${feeSats}-sat fee the vault output would be ${out} sats, below dust.`);
  tx.addOutput({ script: fromHex(vault.script), amount: out });
  return b64.encode(tx.toPSBT());
}

/**
 * Finalize a PSBT that carries the guard's and at least k operators' leaf-A signatures: the raw transaction (hex)
 * and its txid. Throws when the signatures do not satisfy leaf A (for example, operators without the guard).
 */
export function bitcoinFinalizeRoutine(psbt: string, setup: BitcoinLegSetup): { hex: string; txid: string } {
  const tx = loadPsbt({ psbt }, setup);
  tx.finalize();
  return { hex: toHex(tx.extract()), txid: tx.id };
}

// ── Reader (Esplora REST) ────────────────────────────────────────────────────

export type EsploraHttp = (path: string, init?: RequestInit) => Promise<Response>;

interface EsploraTx {
  txid: string; fee?: number;
  vin: Array<{ txid: string; vout: number; prevout?: { scriptpubkey: string; value: number } | null; witness?: string[] }>;
  vout: Array<{ scriptpubkey: string; scriptpubkey_address?: string; value: number }>;
  status?: { confirmed?: boolean; block_height?: number; block_hash?: string; block_time?: number };
}

/** Which leaf a script-path witness used: 'routine', 'recovery', or a description of anything else. */
function spendPath(witness: string[] | undefined, setup: BitcoinLegSetup, recoveryHex: string): string {
  let w = witness ?? [];
  // BIP-341: with two or more items, a last item starting 0x50 is the annex, not the control block.
  if (w.length >= 2 && w[w.length - 1].startsWith('50')) w = w.slice(0, -1);
  if (w.length < 2) return 'key-path spend (impossible with the NUMS internal key: the vault is not what the policy describes)';
  const script = w[w.length - 2].toLowerCase();
  if (script === recoveryHex) return 'recovery';
  try { if (routineGuardOf(fromHex(script), setup)) return 'routine'; } catch { /* not a script */ }
  return 'unknown script-path spend';
}

/** A vault-spending Esplora transaction → a validated outflow; null when it only paid the vault. */
export function bitcoinValidatedFrom(leg: OutflowLeg, ledger: LedgerDef, tx: EsploraTx): ValidatedOutflow | null {
  const setup = setupOf(leg);
  const vault = bitcoinScriptOf(leg.account, ledger);
  const spends = tx.vin.filter((v) => v.prevout?.scriptpubkey === vault);
  if (!spends.length) return null;
  const recoveryHex = toHex(recoveryScript(setup));
  const outputs: OutflowOutput[] = [];
  for (const o of tx.vout) {
    if (o.scriptpubkey === vault) continue;
    if (o.scriptpubkey.startsWith('6a') && o.value === 0) continue;
    outputs.push({ destination: o.scriptpubkey_address ?? (o.scriptpubkey.startsWith('6a') ? 'OP_RETURN' : `script:${o.scriptpubkey}`), asset: 'native', amount: String(o.value) });
  }
  const paths = spends.map((v) => spendPath(v.witness, setup, recoveryHex));
  const odd = paths.find((p) => p !== 'routine');
  return {
    legId: leg.id, txid: tx.txid, height: tx.status?.block_height ?? 0,
    at: tx.status?.block_time ? new Date(tx.status.block_time * 1000).toISOString() : '',
    // The segwit txid excludes witnesses, so it equals the unsigned transaction's id the guard approved.
    intentHash: tx.txid, success: true, outputs, fee: String(tx.fee ?? 0), self: !outputs.length,
    ...(odd ? { governance: odd === 'recovery' ? `recovery-path spend: ${setup.recoveryThreshold}-of-${setup.recovery.length} recovery keys after ${setup.recoveryDelayBlocks} blocks` : odd } : {}),
  };
}

const ledgerOf = (leg: OutflowLeg): LedgerDef => { const l = ledgerById(leg.ledger); if (!l || l.family !== 'bitcoin') throw new Error(`${leg.ledger} is not a bitcoin ledger.`); return l; };

/** Bitcoin reader over an Esplora-compatible REST API (self-hosted electrs/esplora; mempool-style APIs match). */
export function bitcoinReader(http: EsploraHttp, opts: { maxPages?: number } = {}): LedgerReader {
  const maxPages = opts.maxPages ?? 40;
  const get = async <T>(path: string, text = false): Promise<T> => {
    const r = await http(path);
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return (text ? await r.text() : await r.json()) as T;
  };
  const tip = async () => { const h = Number((await get<string>('/blocks/tip/height', true)).trim()); if (!Number.isInteger(h)) throw new Error('tip height unreadable'); return h; };
  const utxosOf = async (addr: string): Promise<BitcoinUtxo[]> =>
    (await get<Array<{ txid: string; vout: number; value: number }>>(`/address/${addr}/utxo`)).map((u) => ({ txid: u.txid, vout: u.vout, value: u.value }));
  return {
    async context(leg) {
      const [height, utxos, mempool, recent] = await Promise.all([
        tip(), utxosOf(leg.account), get<EsploraTx[]>(`/address/${leg.account}/txs/mempool`), get<EsploraTx[]>(`/address/${leg.account}/txs/chain`),
      ]);
      // Which transaction spent each recently spent vault output, so an approval in flight stays counted.
      const spentBy: Record<string, string> = {};
      for (const t of [...mempool, ...recent]) for (const v of t.vin) spentBy[outpoint(v.txid, v.vout)] ??= t.txid; // newest first
      return { height, time: new Date().toISOString(), utxos, spentBy };
    },
    async setupFacts(leg) {
      const utxos = await utxosOf(leg.account);
      return { utxos, balanceSats: utxos.reduce((n, u) => n + u.value, 0) };
    },
    async outflows(leg, sinceHeight) {
      const head = await tip();
      const txs: ValidatedOutflow[] = [];
      let last: string | null = null; let complete = false;
      for (let page = 0; page < maxPages; page++) {
        const rows: EsploraTx[] = await get<EsploraTx[]>(`/address/${leg.account}/txs/chain${last ? `/${last}` : ''}`);
        let reached = false;
        for (const t of rows) {
          if ((t.status?.block_height ?? 0) <= sinceHeight) { reached = true; break; }
          const v = bitcoinValidatedFrom(leg, ledgerOf(leg), t);
          if (v && !v.at && t.status?.block_hash) v.at = new Date((await get<{ timestamp: number }>(`/block/${t.status.block_hash}`)).timestamp * 1000).toISOString();
          if (v) txs.push(v);
        }
        if (reached || rows.length < PAGE) { complete = true; break; }
        last = rows[rows.length - 1].txid;
      }
      // Newest first from the API; oldest first for the report.
      return { txs: txs.reverse(), head, complete };
    },
  };
}
