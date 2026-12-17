import { query } from '../models/database';
import { addDays, isoDate, round2 } from '../util';
import { SCENARIOS } from '../types';
import type { Headers, LineResult, LineStatus, Partner, PurchaseOrder, ResolvedScenario, ScenarioName, ScenarioResult } from '../types';

export { SCENARIOS };

const isScenario = (s: string): s is ScenarioName => (SCENARIOS as readonly string[]).includes(s);

const PREFIX: Record<string, ScenarioName> = {
  REJ: 'reject', PART: 'partial', PRICE: 'price', BACK: 'backorder', MIX: 'mixed',
  DUP: 'duplicate', DELAY: 'delay', TIMEOUT: 'timeout', ERR: 'error500', MAL: 'malformed'
};
const DEFAULT_DELAY: Partial<Record<ScenarioName, number>> = { delay: 5000, timeout: 35000 };

interface ScenarioRule {
  id: number;
  match_type: 'po_prefix' | 'sku';
  match_value: string;
  scenario: string;
  delay_ms: number | null;
}

/**
 * Order of precedence:
 *  1. X-Mock-Scenario header (+ optional X-Mock-Delay-Ms)
 *  2. PO number prefix, e.g. REJ-1001, PART_77, DELAY-5
 *  3. rows in the `scenarios` table (po_prefix / sku), highest priority first
 *  4. partner.default_scenario
 */
export async function resolveScenario(args: { headers?: Headers; po: PurchaseOrder; partner: Partner }): Promise<ResolvedScenario> {
  const { headers = {}, po, partner } = args;
  let name: ScenarioName | null = null;
  let delayMs: number | null = null;
  let source = 'default';

  const hdr = String(headers['x-mock-scenario'] || '').toLowerCase();
  if (isScenario(hdr)) { name = hdr; source = 'header'; }

  if (!name) {
    const m = /^([A-Za-z]+)[-_]/.exec(po.poNumber);
    const byPrefix = m ? PREFIX[m[1].toUpperCase()] : undefined;
    if (byPrefix) { name = byPrefix; source = 'po-prefix'; }
  }

  if (!name) {
    const rules = await query<ScenarioRule[]>(
      'SELECT * FROM scenarios WHERE is_active = 1 AND (partner_id IS NULL OR partner_id = ?) ORDER BY priority DESC, id',
      [partner.id]
    );
    const hit = rules.find((r) =>
      r.match_type === 'po_prefix' ? po.poNumber.startsWith(r.match_value) : po.lines.some((l) => l.sku === r.match_value)
    );
    if (hit && isScenario(hit.scenario)) {
      name = hit.scenario; delayMs = hit.delay_ms || null; source = 'rule#' + hit.id;
    }
  }

  if (!name) {
    name = isScenario(partner.default_scenario) ? partner.default_scenario : 'accept';
    delayMs = partner.default_delay_ms || null;
  }

  const hdrDelay = Number(headers['x-mock-delay-ms']);
  if (headers['x-mock-delay-ms'] !== undefined && Number.isFinite(hdrDelay) && hdrDelay >= 0) delayMs = hdrDelay;
  if (delayMs == null) delayMs = DEFAULT_DELAY[name] ?? 0;

  return { name, delayMs, source };
}

/** Per-line outcome for a scenario. */
export function applyScenario(name: ScenarioName, po: PurchaseOrder): ScenarioResult {
  const ship = isoDate(addDays(new Date(), 14));
  const lines: LineResult[] = po.lines.map((l, i) => {
    const base = { lineNo: l.lineNo, origQty: l.qty, qty: l.qty, backQty: 0, price: l.unitPrice, shipDate: null };
    const kind: ScenarioName = name === 'mixed' ? (['accept', 'reject', 'partial'] as const)[i % 3] : name;
    switch (kind) {
      case 'reject':
      case 'duplicate':
        return { ...base, status: 'reject', qty: 0 };
      case 'partial': {
        const q = Math.floor(l.qty / 2);
        return q < 1 ? { ...base, status: 'reject', qty: 0 } : { ...base, status: 'partial', qty: q };
      }
      case 'price':
        return { ...base, status: 'price', price: round2(l.unitPrice * 1.1) };
      case 'backorder':
        return { ...base, status: 'backorder', qty: 0, backQty: l.qty, shipDate: ship };
      default:
        return { ...base, status: 'accept' };
    }
  });
  const all = (s: LineStatus): boolean => lines.every((l) => l.status === s);
  return { header: all('accept') ? 'accept' : all('reject') ? 'reject' : 'detail', lines };
}
