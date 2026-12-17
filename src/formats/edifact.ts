import { ParseError } from '../errors';
import { ymd, yymmdd, hm, fromYmd, isoDate } from '../util';
import type { Controls, FormatHandler, HttpResult, LineStatus, PoLine, PurchaseOrder, ScenarioResult } from '../types';

export const contentType = 'application/edifact';

/** segment -> data elements -> components. seg[0][0] is the tag, seg[1] is data element 1, ... */
export type Segment = string[][];

// ---------------------------------------------------------------- tokenizer
export function tokenize(raw: string): Segment[] {
  let t = String(raw).replace(/^\uFEFF/, '').trimStart();
  let d = { comp: ':', elem: '+', rel: '?', term: "'" };
  if (t.startsWith('UNA')) {
    if (t.length < 9) throw new ParseError('UNA service string advice is incomplete');
    d = { comp: t[3], elem: t[4], rel: t[6], term: t[8] };
    t = t.slice(9);
  }
  const segments: Segment[] = [];
  let seg: Segment = [['']];
  const add = (c: string): void => {
    const el = seg[seg.length - 1];
    el[el.length - 1] += c;
  };
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === d.rel) { i++; if (i < t.length) add(t[i]); continue; }
    if (c === d.comp) { seg[seg.length - 1].push(''); continue; }
    if (c === d.elem) { seg.push(['']); continue; }
    if (c === d.term) { segments.push(seg); seg = [['']]; continue; }
    if (c === '\r' || c === '\n') continue;
    add(c);
  }
  return segments;
}

const tag = (s: Segment): string => s[0][0];
const e = (s: Segment, n: number, c = 0): string => (s[n] && s[n][c]) || '';

// ---------------------------------------------------------------- parse (ORDERS)
export function parse(raw: string): PurchaseOrder {
  const segs = tokenize(raw);
  const find = (t: string, pred: (s: Segment) => boolean = () => true): Segment | undefined =>
    segs.find((s) => tag(s) === t && pred(s));

  const unb = find('UNB');
  const unh = find('UNH');
  const bgm = find('BGM');
  if (!unb || !unh) throw new ParseError('UNB/UNH segment missing');
  if (e(unh, 2, 0) !== 'ORDERS') throw new ParseError(`Unsupported message type ${e(unh, 2, 0)} (expected ORDERS)`);
  if (!bgm || !e(bgm, 2)) throw new ParseError('BGM document number (PO number) missing');

  const dtm = find('DTM', (s) => e(s, 1, 0) === '137');
  const cux = find('CUX');
  const nadBY = find('NAD', (s) => e(s, 1) === 'BY');
  const nadSU = find('NAD', (s) => e(s, 1) === 'SU');

  const lines: PoLine[] = [];
  let line: PoLine | null = null;
  for (const s of segs) {
    switch (tag(s)) {
      case 'LIN':
        line = { lineNo: Number(e(s, 1)) || lines.length + 1, sku: e(s, 3, 0), description: '', qty: 0, uom: 'PCE', unitPrice: 0 };
        lines.push(line);
        break;
      case 'PIA':
        if (line && !line.sku) line.sku = e(s, 2, 0);
        break;
      case 'IMD':
        if (line && e(s, 3, 3)) line.description = e(s, 3, 3);
        break;
      case 'QTY':
        if (line && e(s, 1, 0) === '21') {
          line.qty = Number(e(s, 1, 1) || 0);
          line.uom = e(s, 1, 2) || line.uom;
        }
        break;
      case 'PRI':
        if (line && ['AAA', 'AAB'].includes(e(s, 1, 0)) && !line.unitPrice) line.unitPrice = Number(e(s, 1, 1) || 0);
        break;
      case 'UNS':
        line = null;
        break;
    }
  }
  if (!lines.length) throw new ParseError('ORDERS contains no LIN segments');

  return {
    format: 'edifact',
    poNumber: e(bgm, 2),
    orderDate: fromYmd(dtm && e(dtm, 1, 1)) || isoDate(new Date()),
    currency: (cux && e(cux, 1, 1)) || 'USD',
    buyerId: e(unb, 2, 0),
    buyerQualifier: e(unb, 2, 1),
    supplierId: e(unb, 3, 0),
    supplierQualifier: e(unb, 3, 1),
    lines,
    meta: {
      interchangeRef: e(unb, 5),
      messageRef: e(unh, 1),
      buyerNad: nadBY ? e(nadBY, 2, 0) : null,
      supplierNad: nadSU ? e(nadSU, 2, 0) : null
    }
  };
}

// ---------------------------------------------------------------- builders
type El = string | number | string[];
const esc = (s: unknown): string => String(s ?? '').replace(/([?+:'])/g, '?$1');
const S = (t: string, ...els: El[]): string =>
  t + els.map((el) => '+' + (Array.isArray(el) ? el.map(esc).join(':') : esc(el))).join('') + "'";
const party = (id: string, q: string): string[] => (q ? [id, q] : [id]);

function wrap(po: PurchaseOrder, ctrl: Controls, msgHeader: string[], inner: string[]): string {
  const now = new Date();
  const ref = String(ctrl.ref);
  const msgRef = '1';
  const body = [S('UNH', msgRef, msgHeader), ...inner];
  body.push(S('UNT', body.length + 1, msgRef));
  return (
    "UNA:+.? '\n" +
    [
      S('UNB', ['UNOC', '3'], party(po.supplierId, po.supplierQualifier), party(po.buyerId, po.buyerQualifier), [yymmdd(now), hm(now)], ref),
      ...body,
      S('UNZ', 1, ref)
    ].join('\n') +
    '\n'
  );
}

/** CONTRL syntax acknowledgment (accepted). */
export function buildAck(po: PurchaseOrder, _partner: unknown, ctrl: Controls): string {
  return wrap(po, ctrl, ['CONTRL', 'D', '3', 'UN'], [
    S('UCI', po.meta.interchangeRef ?? '', party(po.buyerId, po.buyerQualifier), party(po.supplierId, po.supplierQualifier), 7)
  ]);
}

const RESP_CODE: Record<ScenarioResult['header'], string> = { accept: '29', detail: '4', reject: '27' }; // 1225
const LIN_ACTION: Record<LineStatus, string> = { accept: '5', partial: '6', price: '6', backorder: '6', reject: '7' }; // 1229

/** ORDRSP purchase order response. */
export function buildResponse(po: PurchaseOrder, _partner: unknown, result: ScenarioResult, ctrl: Controls): string {
  const now = new Date();
  const inner: string[] = [
    S('BGM', '231', `ACK${ctrl.ref}`, RESP_CODE[result.header]),
    S('DTM', ['137', ymd(now), '102']),
    S('RFF', ['ON', po.poNumber]),
    S('NAD', 'BY', [po.meta.buyerNad || po.buyerId, '', '9']),
    S('NAD', 'SU', [po.meta.supplierNad || po.supplierId, '', '9']),
    S('CUX', ['2', po.currency, '9'])
  ];
  for (const r of result.lines) {
    const orig = po.lines.find((l) => l.lineNo === r.lineNo);
    const uom = orig?.uom || 'PCE';
    inner.push(S('LIN', r.lineNo, LIN_ACTION[r.status], [orig?.sku || '', 'VN']));
    inner.push(S('QTY', ['21', String(r.origQty), uom]));
    if (r.status === 'backorder') inner.push(S('QTY', ['83', String(r.backQty), uom]));
    else if (r.status !== 'reject') inner.push(S('QTY', ['113', String(r.qty), uom]));
    const price = r.status === 'price' || r.status === 'partial' ? r.price : orig?.unitPrice ?? 0;
    inner.push(S('PRI', ['AAA', Number(price).toFixed(2)]));
    if (r.shipDate) inner.push(S('DTM', ['69', r.shipDate.replace(/-/g, ''), '102']));
  }
  inner.push(S('UNS', 'S'));
  return wrap(po, ctrl, ['ORDRSP', 'D', '96A', 'UN'], inner);
}

export function error(status: number, message: string): HttpResult {
  return { status, contentType: 'text/plain; charset=UTF-8', body: `ERROR ${status}: ${message}\n` };
}

const handler: FormatHandler = { contentType, parse, buildAck, buildResponse, error };
export default handler;
