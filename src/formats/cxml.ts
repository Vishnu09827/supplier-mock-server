import { XMLParser } from 'fast-xml-parser';
import config from '../config';
import { ParseError } from '../errors';
import { xmlEscape as x, isoTs, isoDate, uid } from '../util';
import type { FormatHandler, HttpResult, LineStatus, PoLine, PurchaseOrder, ScenarioResult } from '../types';

export const contentType = 'text/xml; charset=UTF-8';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  removeNSPrefix: true,
  isArray: (name: string) => name === 'Credential' || name === 'ItemOut'
});

// fast-xml-parser output is dynamic; keep `any` contained to this parsing function.
type XmlNode = any;

const text = (v: XmlNode): string => {
  if (v == null) return '';
  if (Array.isArray(v)) return text(v[0]);
  if (typeof v === 'object') return String(v['#text'] ?? '');
  return String(v);
};

const head = (): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n` +
  `<!DOCTYPE cXML SYSTEM "http://xml.cxml.org/schemas/cXML/${config.cxmlVersion}/cXML.dtd">\n`;

// ---------------------------------------------------------------- parse
export function parse(raw: string): PurchaseOrder {
  const xml = String(raw).replace(/<!DOCTYPE[^>]*>/i, '');
  let doc: XmlNode;
  try {
    doc = parser.parse(xml);
  } catch (e) {
    throw new ParseError('Invalid XML: ' + (e as Error).message);
  }
  const root: XmlNode = doc.cXML;
  if (!root) throw new ParseError('Missing <cXML> root element');
  const orq: XmlNode = root.Request && root.Request.OrderRequest;
  if (!orq) throw new ParseError('Request does not contain an OrderRequest');

  const header: XmlNode = root.Header || {};
  const from: XmlNode[] = (header.From && header.From.Credential) || [];
  const to: XmlNode[] = (header.To && header.To.Credential) || [];
  const sender: XmlNode[] = (header.Sender && header.Sender.Credential) || [];

  const oh: XmlNode = orq.OrderRequestHeader || {};
  const poNumber: string | undefined = oh['@_orderID'];
  if (!poNumber) throw new ParseError('OrderRequestHeader/@orderID is missing');

  const money: XmlNode = oh.Total && oh.Total.Money;
  const lines: PoLine[] = ((orq.ItemOut || []) as XmlNode[]).map((it, i) => {
    const d: XmlNode = it.ItemDetail || {};
    return {
      lineNo: Number(it['@_lineNumber'] || i + 1),
      sku: text(it.ItemID && it.ItemID.SupplierPartID) || text(it.ItemID && it.ItemID.BuyerPartID),
      description: text(d.Description),
      qty: Number(it['@_quantity'] || 0),
      uom: text(d.UnitOfMeasure) || 'EA',
      unitPrice: Number(text(d.UnitPrice && d.UnitPrice.Money) || 0)
    };
  });
  if (!lines.length) throw new ParseError('OrderRequest has no ItemOut');

  const orderDateRaw: string | null = oh['@_orderDate'] || null;
  return {
    format: 'cxml',
    poNumber,
    orderDate: orderDateRaw ? orderDateRaw.slice(0, 10) : isoDate(new Date()),
    currency: (money && money['@_currency']) || 'USD',
    buyerId: text(from[0] && from[0].Identity),
    buyerQualifier: (from[0] && from[0]['@_domain']) || 'NetworkID',
    supplierId: text(to[0] && to[0].Identity),
    supplierQualifier: (to[0] && to[0]['@_domain']) || 'NetworkID',
    sharedSecret: text(sender[0] && sender[0].SharedSecret) || null,
    lines,
    meta: { payloadID: root['@_payloadID'] || null, orderDateRaw }
  };
}

// ---------------------------------------------------------------- builders
const envelope = (inner: string): string =>
  `${head()}<cXML payloadID="${uid()}" timestamp="${isoTs(new Date())}">${inner}</cXML>`;

/** Synchronous reply to the OrderRequest HTTP POST. */
export function buildAck(): string {
  return envelope('<Response><Status code="200" text="OK"/></Response>');
}

/** Protocol-level error (bad XML, bad secret ...). */
export function error(status: number, message: string): HttpResult {
  const names: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 500: 'Internal Server Error' };
  return {
    status,
    contentType,
    body: envelope(`<Response><Status code="${status}" text="${names[status] || 'Error'}">${x(message)}</Status></Response>`)
  };
}

const TYPE: Record<LineStatus, string> = {
  accept: 'accept',
  reject: 'reject',
  partial: 'detail',
  price: 'detail',
  backorder: 'backordered'
};

/** Asynchronous ConfirmationRequest (the cXML "PO response"). */
export function buildResponse(po: PurchaseOrder, _partner: unknown, result: ScenarioResult): string {
  const now = new Date();
  const domainFrom = po.supplierQualifier || 'NetworkID';
  const domainTo = po.buyerQualifier || 'NetworkID';

  const items = result.lines
    .map((r) => {
      const orig = po.lines.find((l) => l.lineNo === r.lineNo);
      const uom = x(orig?.uom || 'EA');
      const qty = r.status === 'accept' || r.status === 'reject' ? r.origQty : r.status === 'backorder' ? r.backQty : r.qty;
      const date = r.shipDate ? ` deliveryDate="${x(r.shipDate)}"` : '';
      const price =
        r.status === 'price' || r.status === 'partial'
          ? `<UnitPrice><Money currency="${x(po.currency)}">${Number(r.price).toFixed(2)}</Money></UnitPrice>`
          : '';
      return (
        `<ConfirmationItem lineNumber="${r.lineNo}" quantity="${r.origQty}">` +
        `<UnitOfMeasure>${uom}</UnitOfMeasure>` +
        `<ConfirmationStatus type="${TYPE[r.status]}" quantity="${qty}"${date}>` +
        `<UnitOfMeasure>${uom}</UnitOfMeasure>${price}</ConfirmationStatus></ConfirmationItem>`
      );
    })
    .join('');

  const inner =
    `<Header>` +
    `<From><Credential domain="${x(domainFrom)}"><Identity>${x(po.supplierId)}</Identity></Credential></From>` +
    `<To><Credential domain="${x(domainTo)}"><Identity>${x(po.buyerId)}</Identity></Credential></To>` +
    `<Sender><Credential domain="${x(domainFrom)}"><Identity>${x(po.supplierId)}</Identity></Credential>` +
    `<UserAgent>Supplier Mock Server</UserAgent></Sender>` +
    `</Header>` +
    `<Request deploymentMode="test"><ConfirmationRequest>` +
    `<ConfirmationHeader type="${result.header}" noticeDate="${isoTs(now)}" confirmID="CONF-${x(po.poNumber)}-${now.getTime()}"/>` +
    `<OrderReference orderID="${x(po.poNumber)}"${po.meta.orderDateRaw ? ` orderDate="${x(po.meta.orderDateRaw)}"` : ''}>` +
    `<DocumentReference payloadID="${x(po.meta.payloadID || '')}"/></OrderReference>` +
    items +
    `</ConfirmationRequest></Request>`;
  return envelope(inner);
}

const handler: FormatHandler = { contentType, parse, buildAck, buildResponse, error };
export default handler;
