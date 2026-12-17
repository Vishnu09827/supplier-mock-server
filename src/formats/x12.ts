import { ParseError } from '../errors';
import { ymd, yymmdd, hm, fromYmd, isoDate } from '../util';
import type { Controls, FormatHandler, HttpResult, LineResult, LineStatus, PoLine, PurchaseOrder, ScenarioResult } from '../types';

export const contentType = 'application/edi-x12';
const EL = '*', SUB = '>', TERM = '~';

const padR = (s: unknown, n: number): string => String(s ?? '').padEnd(n).slice(0, n);
const padN = (n: number, l: number): string => String(n).padStart(l, '0').slice(-l);

// ---------------------------------------------------------------- parse (850)
export function parse(raw: string): PurchaseOrder {
  const t = String(raw).replace(/^\uFEFF/, '').trimStart();
  if (!t.startsWith('ISA')) throw new ParseError('Not an X12 interchange (ISA missing)');
  if (t.length < 106) throw new ParseError('ISA segment is shorter than 106 characters');

  const el = t[3];
  const term = t[105];
  const segs: string[][] = t
    .split(term)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.split(el));

  const find = (tag: string): string[] | undefined => segs.find((s) => s[0] === tag);
  const isa = find('ISA')!;
  const gs = find('GS');
  const st = find('ST');
  const beg = find('BEG');
  if (!gs || !st) throw new ParseError('GS/ST segment missing');
  if (st[1] !== '850') throw new ParseError(`Unsupported transaction set ${st[1]} (expected 850)`);
  if (!beg || !beg[3]) throw new ParseError('BEG03 (PO number) missing');
  const cur = find('CUR');

  const lines: PoLine[] = [];
  let line: PoLine | null = null;
  for (const s of segs) {
    if (s[0] === 'PO1') {
      // PO106/PO107...: qualifier/value pairs start at index 6
      const ids: Record<string, string> = {};
      for (let i = 6; i + 1 < s.length; i += 2) ids[s[i]] = s[i + 1];
      line = {
        lineNo: Number(s[1]) || lines.length + 1,
        qty: Number(s[2] || 0),
        uom: s[3] || 'EA',
        unitPrice: Number(s[4] || 0),
        sku: ids.VP || ids.BP || ids.SK || ids.UP || ids.IN || Object.values(ids)[0] || '',
        description: ''
      };
      lines.push(line);
    } else if (s[0] === 'PID' && line && s[1] === 'F' && s[5]) {
      line.description = s[5];
    } else if (s[0] === 'CTT' || s[0] === 'SE') {
      line = null;
    }
  }
  if (!lines.length) throw new ParseError('850 contains no PO1 segments');

  return {
    format: 'x12',
    poNumber: beg[3],
    orderDate: fromYmd(beg[5]) || isoDate(new Date()),
    currency: (cur && cur[2]) || 'USD',
    buyerId: (isa[6] || '').trim(),
    buyerQualifier: (isa[5] || 'ZZ').trim(),
    supplierId: (isa[8] || '').trim(),
    supplierQualifier: (isa[7] || 'ZZ').trim(),
    lines,
    meta: {
      isaControl: isa[13],
      usage: isa[15] || 'T',
      gsSender: gs[2],
      gsReceiver: gs[3],
      gsControl: gs[6],
      stControl: st[2]
    }
  };
}

// ---------------------------------------------------------------- builders
/** Wraps inner segments (without ST/SE) into ST..SE + GS/GE + ISA/IEA, with sender/receiver swapped. */
function wrap(po: PurchaseOrder, ctrl: Controls, fgCode: string, stId: string, inner: string[]): string {
  const now = new Date();
  const body = [`ST${EL}${stId}${EL}${ctrl.st}`, ...inner];
  body.push(`SE${EL}${body.length + 1}${EL}${ctrl.st}`);

  const isaCtrl = padN(ctrl.isa, 9);
  const segs = [
    `ISA${EL}00${EL}${padR('', 10)}${EL}00${EL}${padR('', 10)}${EL}${padR(po.supplierQualifier, 2)}${EL}${padR(po.supplierId, 15)}` +
      `${EL}${padR(po.buyerQualifier, 2)}${EL}${padR(po.buyerId, 15)}${EL}${yymmdd(now)}${EL}${hm(now)}${EL}U${EL}00401${EL}${isaCtrl}${EL}0${EL}${po.meta.usage || 'T'}${EL}${SUB}`,
    `GS${EL}${fgCode}${EL}${po.meta.gsReceiver || po.supplierId}${EL}${po.meta.gsSender || po.buyerId}${EL}${ymd(now)}${EL}${hm(now)}${EL}${ctrl.gs}${EL}X${EL}004010`,
    ...body,
    `GE${EL}1${EL}${ctrl.gs}`,
    `IEA${EL}1${EL}${isaCtrl}`
  ];
  return segs.join(TERM + '\n') + TERM + '\n';
}

/** 997 Functional Acknowledgment (accepted). */
export function buildAck(po: PurchaseOrder, _partner: unknown, ctrl: Controls): string {
  return wrap(po, ctrl, 'FA', '997', [
    `AK1${EL}PO${EL}${po.meta.gsControl}`,
    `AK2${EL}850${EL}${po.meta.stControl}`,
    `AK5${EL}A`,
    `AK9${EL}A${EL}1${EL}1${EL}1`
  ]);
}

const ACK_CODE: Record<LineStatus, string> = { accept: 'IA', reject: 'IR', partial: 'IQ', price: 'IP', backorder: 'IB' };
const BAK02: Record<ScenarioResult['header'], string> = { accept: 'AD', reject: 'RD', detail: 'AC' };

/** 855 Purchase Order Acknowledgment. */
export function buildResponse(po: PurchaseOrder, _partner: unknown, result: ScenarioResult, ctrl: Controls): string {
  const inner: string[] = [
    `BAK${EL}00${EL}${BAK02[result.header]}${EL}${po.poNumber}${EL}${(po.orderDate || isoDate(new Date())).replace(/-/g, '')}`,
    `CUR${EL}SE${EL}${po.currency}`
  ];
  for (const r of result.lines as LineResult[]) {
    const orig = po.lines.find((l) => l.lineNo === r.lineNo);
    const uom = orig?.uom || 'EA';
    // PO1 carries the (possibly changed) price, ACK carries the line status
    const price = r.status === 'price' || r.status === 'partial' ? r.price : orig?.unitPrice ?? 0;
    inner.push(`PO1${EL}${r.lineNo}${EL}${r.origQty}${EL}${uom}${EL}${Number(price).toFixed(2)}${EL}${EL}VP${EL}${orig?.sku || ''}`);
    const qty = r.status === 'backorder' ? r.backQty : r.status === 'reject' ? r.origQty : r.qty;
    let ack = `ACK${EL}${ACK_CODE[r.status]}${EL}${qty}${EL}${uom}`;
    if (r.shipDate) ack += `${EL}017${EL}${r.shipDate.replace(/-/g, '')}`;
    inner.push(ack);
  }
  inner.push(`CTT${EL}${result.lines.length}`);
  return wrap(po, ctrl, 'PR', '855', inner);
}

export function error(status: number, message: string): HttpResult {
  return { status, contentType: 'text/plain; charset=UTF-8', body: `ERROR ${status}: ${message}\n` };
}

const handler: FormatHandler = { contentType, parse, buildAck, buildResponse, error };
export default handler;
