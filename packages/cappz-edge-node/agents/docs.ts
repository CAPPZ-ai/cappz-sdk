/**
 * Docs the paid agents serve (15.43.0): templates in ./docs filled with the
 * instance's live values, so a person, an agent and the marketplace card all
 * read the same price, network, payout address and signer the agent uses.
 *
 *   <base>/                guide for people (try-it forms, in-browser verifier)
 *   <base>/llms.txt        one page for agents
 *   <base>/<agent>/SKILL.md  an Agent Skill per agent
 *   <base>/verify.mjs      offline verifier (Node 20+ or Deno, no dependencies)
 *
 * Pure: no I/O, so tests can check every template's placeholders.
 */

export interface DocSettings {
  publicBase: string;
  network: 'mainnet' | 'testnet' | 'devnet';
  payTo: string;
  nodePublicKeyHex: string;
  timestampPrice: number;
  webhookPrice: number;
  webhookDays: number;
  /** Fair draw (15.47.0); defaults 0.1 XRP, 30 days, 120 s. */
  drawPrice?: number;
  drawMaxDays?: number;
  drawMinLeadSeconds?: number;
  /** Vault check and vault guard (15.49.0); defaults 1 XRP, 10 XRP per 30 days. */
  vaultCheckPrice?: number;
  vaultGuardPrice?: number;
  vaultGuardDays?: number;
  /** Quantum key exposure check (16.2.0); default 1 XRP. */
  keyExposurePrice?: number;
  /** ISO 20022 / FpML validation (16.7.0); default 0.05 XRP. */
  xmlValidatePrice?: number;
  /** World-model alignment check (16.19.0); default 0.05 XRP. */
  alignPrice?: number;
  /** World-model alignment proof (16.21.0); default 0.5 XRP. */
  provePrice?: number;
  /** Dead-man switch (16.7.0); default 1 XRP per 30 days. */
  deadmanPrice?: number;
  deadmanMonthPrice?: number;
  /** Sealed store (16.5.0); defaults 0.025 XRP per GB per 30 days, 7 days' grace, 50 GB sold in all, 256 MB objects. */
  sealedPricePerGb?: number;
  sealedDays?: number;
  sealedGraceDays?: number;
  sealedMaxGb?: number;
  sealedMaxObjectMb?: number;
  /** Wakeup, snapshot, monitor (16.9.0); defaults 0.01 XRP per call (30 days), 0.05 XRP per page, 0.05 XRP per day. */
  wakeupPrice?: number;
  wakeupMaxDays?: number;
  snapshotPrice?: number;
  monitorPricePerDay?: number;
  /** Outflow guard, watch, delegation exposure (16.10.0); defaults 10 XRP per leg per 30 days, 0.1 XRP per leg-day, 1 XRP. */
  outflowGuardPricePerLeg?: number;
  outflowGuardDays?: number;
  outflowWatchPricePerLegDay?: number;
  delegationExposurePrice?: number;
  /** Ledgers this instance reads (ids), for the outflow agents. */
  outflowLedgers?: string[];
  /** End of the free testnet trial (ISO), '' when none. */
  trialUntil?: string;
  /** The same agents on the other network ('' when there is none). */
  peerBase?: string;
}

/** Webhook stage shares: deposit opens the endpoint, the rest pays for the bundle. */
export const WEBHOOK_DEPOSIT_SHARE = 0.3;

/** Request path below /agents → template file and content type. */
export const DOC_FILES: Readonly<Record<string, { file: string; type: string }>> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/llms.txt': { file: 'llms.txt', type: 'text/plain; charset=utf-8' },
  '/timestamp/SKILL.md': { file: 'timestamp.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/webhook/SKILL.md': { file: 'webhook.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/draw/SKILL.md': { file: 'draw.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/vault-check/SKILL.md': { file: 'vault-check.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/vault-guard/SKILL.md': { file: 'vault-guard.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/key-exposure/SKILL.md': { file: 'key-exposure.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/sealed-store/SKILL.md': { file: 'sealed-store.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/xml-validate/SKILL.md': { file: 'xml-validate.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/align/SKILL.md': { file: 'align.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/prove/SKILL.md': { file: 'prove.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/deadman/SKILL.md': { file: 'deadman.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/wakeup/SKILL.md': { file: 'wakeup.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/snapshot/SKILL.md': { file: 'snapshot.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/monitor/SKILL.md': { file: 'monitor.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/outflow-guard/SKILL.md': { file: 'outflow-guard.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/outflow-watch/SKILL.md': { file: 'outflow-watch.SKILL.md', type: 'text/markdown; charset=utf-8' },
  '/delegation-exposure/SKILL.md': { file: 'delegation-exposure.SKILL.md', type: 'text/markdown; charset=utf-8' },
  /** A draw's public page (also served at /draw/draws/<jobId> to browsers). */
  '/draw/view': { file: 'draw.html', type: 'text/html; charset=utf-8' },
  '/verify.mjs': { file: 'verify.mjs', type: 'text/javascript; charset=utf-8' },
};

const round = (n: number) => Number(n.toFixed(6)).toString();

export function docVars(s: DocSettings): Record<string, string> {
  return {
    BASE: s.publicBase, HOST: new URL(s.publicBase).host,
    AGENT_CARD: `${s.publicBase.replace(/\/+$/, '').replace(/\/agents$/, '')}/.well-known/agent-card.json`, NETWORK: s.network, PAYTO: s.payTo, NODE: s.nodePublicKeyHex,
    DAYS: String(s.webhookDays), TS_PRICE: round(s.timestampPrice), WH_PRICE: round(s.webhookPrice),
    WH_DEPOSIT: round(s.webhookPrice * WEBHOOK_DEPOSIT_SHARE), WH_REST: round(s.webhookPrice * (1 - WEBHOOK_DEPOSIT_SHARE)),
    PEER_BASE: s.peerBase ?? '', PEER_NETWORK: s.network === 'mainnet' ? 'testnet' : 'mainnet',
    DRAW_PRICE: round(s.drawPrice ?? 0.1), DRAW_MAX_DAYS: String(s.drawMaxDays ?? 30),
    DRAW_LEAD: String(Math.round((s.drawMinLeadSeconds ?? 120) / 60 * 10) / 10),
    VC_PRICE: round(s.vaultCheckPrice ?? 1), VG_PRICE: round(s.vaultGuardPrice ?? 10), VG_DAYS: String(s.vaultGuardDays ?? 30),
    KE_PRICE: round(s.keyExposurePrice ?? 1), XV_PRICE: round(s.xmlValidatePrice ?? 0.05), AL_PRICE: round(s.alignPrice ?? 0.05), PV_PRICE: round(s.provePrice ?? 0.5), DM_PRICE: round(s.deadmanPrice ?? 1), DM_MONTH_PRICE: round(s.deadmanMonthPrice ?? 0.25),
    SS_PRICE: round(s.sealedPricePerGb ?? 0.025), SS_DAYS: String(s.sealedDays ?? 30), SS_GRACE: String(s.sealedGraceDays ?? 7),
    WU_PRICE: round(s.wakeupPrice ?? 0.01), WU_MAX_DAYS: String(s.wakeupMaxDays ?? 30), SN_PRICE: round(s.snapshotPrice ?? 0.05), MO_PRICE: round(s.monitorPricePerDay ?? 0.05),
    TRIAL: s.trialUntil ? `Free trial (testnet, no wallet, until ${s.trialUntil.slice(0, 10)}): POST the input to the agent's /try (one wake-up within 10 minutes, one page up to 1 MB, or a 30-minute monitor), marked trial, deleted after 24 hours.` : (s.network === 'mainnet' && s.peerBase ? 'A free trial may run on the testnet instance: see its SKILL.md.' : 'No free trial on this instance.'),
    OG_PRICE: round(s.outflowGuardPricePerLeg ?? 10), OG_DAYS: String(s.outflowGuardDays ?? 30), OW_PRICE: round(s.outflowWatchPricePerLegDay ?? 0.1), DE_PRICE: round(s.delegationExposurePrice ?? 1),
    LEDGERS: (s.outflowLedgers ?? []).join(', ') || 'none configured on this instance',
    SS_MAX_GB: String(s.sealedMaxGb ?? 50), SS_MAX_OBJECT_MB: String(Math.floor(s.sealedMaxObjectMb ?? 256)),
  };
}

/** Fills {{NAME}} placeholders; an unknown name is left as written so a test can catch it. */
export function renderDoc(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (m, k: string) => vars[k] ?? m);
}

/** Placeholders a template uses that vars does not define. */
export function unfilled(template: string, vars: Record<string, string>): string[] {
  return [...new Set([...template.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((m) => m[1]).filter((k) => !(k in vars)))];
}
