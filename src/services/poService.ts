import { query, nextControl, withTransaction, type ResultSetHeader } from '../models/database';
import config from '../config';
import formats from '../formats';
import { detectFormat } from '../detect';
import { ParseError } from '../errors';
import { resolveScenario, applyScenario } from './scenarioService';
import { createOutbound, schedule } from './outboundService';
import type {
  Controls, FormatName, Headers, HttpResult, Partner, PurchaseOrder, ResolvedScenario, ScenarioName, ScenarioResult
} from '../types';

async function controls(): Promise<Controls> {
  const n = await nextControl('interchange');
  return { isa: n, gs: n, ref: n, st: '0001' };
}

const mangle = (scenario: ScenarioName, s: string): string =>
  scenario === 'malformed' ? s.slice(0, Math.floor(s.length * 0.6)) : s;

export function outboundDestination(partner: Partner): { targetUrl: string | null; transport: 'http' | 'as2' | 'sftp' } {
  if (config.as2.enabled && partner.as2_url) return { targetUrl: partner.as2_url, transport: 'as2' };
  if (config.sftp.enabled) return { targetUrl: null, transport: 'sftp' };
  return { targetUrl: partner.callback_url || null, transport: 'http' };
}

async function resolvePartner(format: FormatName, po: PurchaseOrder, expectedPartnerId?: number): Promise<Partner | null> {
  if (expectedPartnerId !== undefined) {
    const [boundPartner] = await query<Partner[]>(
      'SELECT TOP (1) * FROM partners WHERE id = ? AND format = ? AND buyer_id = ?',
      [expectedPartnerId, format, po.buyerId]
    );
    return boundPartner ?? null;
  }
  const [found] = await query<Partner[]>('SELECT TOP (1) * FROM partners WHERE format = ? AND buyer_id = ?', [format, po.buyerId]);
  if (found || !config.autoCreatePartners) return found ?? null;
  const res = await query<ResultSetHeader>(
    `INSERT INTO partners (name, format, buyer_id, buyer_qualifier, supplier_id, supplier_qualifier, response_mode)
     OUTPUT INSERTED.id AS insertId
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [`auto-${po.buyerId}`, format, po.buyerId, po.buyerQualifier || 'ZZ', po.supplierId, po.supplierQualifier || 'ZZ', config.defaultResponseMode]
  );
  const [created] = await query<Partner[]>('SELECT * FROM partners WHERE id = ?', [res.insertId]);
  console.log(`[partner] auto-created #${created.id} for ${format}/${po.buyerId}`);
  return created;
}

interface PersistArgs {
  partner: Partner;
  po: PurchaseOrder;
  result: ScenarioResult;
  scenario: ScenarioName;
  inboundId: number;
}

async function persistPo({ partner, po, result, scenario, inboundId }: PersistArgs): Promise<number> {
  const status = { accept: 'accepted', reject: 'rejected', detail: 'changed' }[result.header];
  return withTransaction(async (run) => {
    const res = await run<ResultSetHeader>(
      `INSERT INTO purchase_orders (partner_id, po_number, order_date, currency, status, scenario, inbound_message_id, model, result)
       OUTPUT INSERTED.id AS insertId
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [partner.id, po.poNumber, po.orderDate, po.currency, status, scenario, inboundId, JSON.stringify(po), JSON.stringify(result)]
    );
    for (const l of po.lines) {
      const r = result.lines.find((x) => x.lineNo === l.lineNo)!;
      await run(
        'INSERT INTO po_lines (po_id, line_no, sku, description, qty, uom, unit_price, resp_status, resp_qty, resp_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [res.insertId, l.lineNo, l.sku, (l.description || '').slice(0, 255), l.qty, l.uom, l.unitPrice, r.status, r.qty, r.price]
      );
    }
    return res.insertId;
  });
}

async function logInbound(a: {
  format: string;
  headers: Headers;
  raw: string;
  as2?: { from: string; messageId: string };
}): Promise<number> {
  const res = await query<ResultSetHeader>(
    `INSERT INTO inbound_messages (format, headers, raw_payload, as2_from, as2_message_id)
     OUTPUT INSERTED.id AS insertId VALUES (?, ?, ?, ?, ?)`,
    [a.format, JSON.stringify(a.headers), a.raw, a.as2?.from ?? null, a.as2?.messageId ?? null]
  );
  return res.insertId;
}

interface FinishExtra {
  partnerId?: number;
  scenario?: string;
  error?: string;
}

async function finish(inboundId: number, resp: HttpResult, extra: FinishExtra = {}): Promise<HttpResult> {
  await query(
    'UPDATE inbound_messages SET partner_id=?, scenario=?, http_status=?, response_payload=?, error=? WHERE id=?',
    [extra.partnerId ?? null, extra.scenario ?? null, resp.status, resp.body, extra.error ?? null, inboundId]
  );
  return resp;
}

export interface HandleArgs {
  raw: string;
  headers?: Headers;
  forcedFormat?: FormatName | null;
  as2?: { from: string; messageId: string };
  expectedPartnerId?: number;
}

/** Main entry point: parse -> partner -> scenario -> persist -> respond. */
export async function handlePurchaseOrder({
  raw,
  headers = {},
  forcedFormat = null,
  as2,
  expectedPartnerId
}: HandleArgs): Promise<HttpResult> {
  const format = forcedFormat || detectFormat(raw);
  const inboundId = await logInbound({ format: format || 'unknown', headers, raw: raw || '', as2 });

  if (!format) {
    return finish(
      inboundId,
      { status: 400, contentType: 'text/plain', body: 'Unrecognised payload (expected cXML, X12 or EDIFACT)\n' },
      { error: 'unrecognised' }
    );
  }
  const fmt = formats[format];

  // 1. parse
  let po: PurchaseOrder;
  try {
    po = fmt.parse(raw);
  } catch (e) {
    if (e instanceof ParseError)     return finish(inboundId, fmt.error(400, e.message), { error: e.message });
    throw e;
  }

  // 2. partner + auth
  const partner = await resolvePartner(format, po, expectedPartnerId);
  if (!partner) return finish(inboundId, fmt.error(403, `Unknown partner ${po.buyerId}`), { error: 'unknown partner' });
  if (!partner.is_active) return finish(inboundId, fmt.error(403, 'Partner disabled'), { partnerId: partner.id, error: 'disabled' });
  if (format === 'cxml' && partner.shared_secret && partner.shared_secret !== po.sharedSecret) {
    return finish(inboundId, fmt.error(401, 'Invalid SharedSecret'), { partnerId: partner.id, error: 'bad shared secret' });
  }

  // 3. scenario
  let scenario: ResolvedScenario = await resolveScenario({ headers, po, partner });
  const [existing] = await query<{ id: number }[]>('SELECT id FROM purchase_orders WHERE partner_id = ? AND po_number = ?', [
    partner.id,
    po.poNumber
  ]);
  if (existing && scenario.name !== 'error500' && scenario.name !== 'timeout') {
    scenario = { ...scenario, name: 'duplicate', source: 'duplicate-po' };
  }
  console.log(`[po] ${format} ${po.poNumber} from ${po.buyerId} -> scenario=${scenario.name} (${scenario.source}) delay=${scenario.delayMs}ms`);
  const meta: FinishExtra = { partnerId: partner.id, scenario: scenario.name };

  // 4. failure scenarios: nothing is persisted, so the buyer can retry with the same PO number
  if (scenario.name === 'error500') {
    return finish(inboundId, { status: 500, contentType: 'text/plain', body: 'Internal Server Error (mock scenario)\n' }, { ...meta, error: 'scenario error500' });
  }
  if (scenario.name === 'timeout') {
    const resp: HttpResult = { status: 504, contentType: 'text/plain', body: 'Gateway Timeout (mock scenario)\n', delayMs: scenario.delayMs };
    return finish(inboundId, resp, { ...meta, error: 'scenario timeout' });
  }

  // 5. process
  const result = applyScenario(scenario.name, po);
  const poId = existing ? existing.id : await persistPo({ partner, po, result, scenario: scenario.name, inboundId });

  let body: string;
  let delayMs = 0;

  if (format === 'cxml') {
    // cXML: sync <Response>, then async ConfirmationRequest
    body = mangle(scenario.name, fmt.buildAck(po, partner, await controls()));
    const confirmation = mangle(scenario.name, fmt.buildResponse(po, partner, result, await controls()));
    const destination = outboundDestination(partner);
    const id = await createOutbound({ poId, partner, format, kind: 'confirmation', payload: confirmation, ...destination, delayMs: scenario.delayMs });
    if (destination.targetUrl || destination.transport === 'sftp') schedule(id, scenario.delayMs);
    else console.log(`[outbound] #${id} confirmation stored (partner has no callback_url) - resend via /admin/outbound/${id}/resend`);
  } else if (partner.response_mode === 'async') {
    // EDI async: 997/CONTRL now, 855/ORDRSP later to callback_url
    body = mangle(scenario.name, fmt.buildAck(po, partner, await controls()));
    await createOutbound({ poId, partner, format, kind: 'ack', payload: body, status: 'sent' });
    const doc = mangle(scenario.name, fmt.buildResponse(po, partner, result, await controls()));
    const destination = outboundDestination(partner);
    const id = await createOutbound({ poId, partner, format, kind: 'response', payload: doc, ...destination, delayMs: scenario.delayMs });
    if (destination.targetUrl || destination.transport === 'sftp') schedule(id, scenario.delayMs);
    else console.log(`[outbound] #${id} response stored (partner has no callback_url)`);
  } else {
    // EDI sync: 855/ORDRSP straight in the HTTP reply
    body = mangle(scenario.name, fmt.buildResponse(po, partner, result, await controls()));
    await createOutbound({ poId, partner, format, kind: 'response', payload: body, status: 'sent' });
    delayMs = scenario.delayMs;
  }

  return finish(inboundId, { status: 200, contentType: fmt.contentType, body, delayMs }, meta);
}

/** Rebuild the response of an already stored PO as a new outbound message. */
export async function rebuildResponse(poId: number | string): Promise<{ id: number; hasTarget: boolean } | null> {
  const [row] = await query<{ partner_id: number; model: string | PurchaseOrder; result: string | ScenarioResult }[]>(
    'SELECT * FROM purchase_orders WHERE id = ?',
    [poId]
  );
  if (!row) return null;
  const [partner] = await query<Partner[]>('SELECT * FROM partners WHERE id = ?', [row.partner_id]);
  // MySQL returns JSON columns as objects, MariaDB as strings
  const parse = <T>(v: string | T): T => (typeof v === 'string' ? (JSON.parse(v) as T) : v);
  const po = parse<PurchaseOrder>(row.model);
  const result = parse<ScenarioResult>(row.result);
  const payload = formats[po.format].buildResponse(po, partner, result, await controls());
  const destination = outboundDestination(partner);
  const id = await createOutbound({
    poId: Number(poId),
    partner,
    format: po.format,
    kind: po.format === 'cxml' ? 'confirmation' : 'response',
    payload,
    ...destination
  });
  return { id, hasTarget: Boolean(destination.targetUrl) || destination.transport === 'sftp' };
}
