import { query, nextControl } from '../models/database';
import { xmlEscape, isoTs, uid } from '../util';
import type { Partner, PurchaseOrder, ScenarioResult } from '../types';

const head = (version: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE cXML SYSTEM "http://xml.cxml.org/schemas/cXML/${version}/cXML.dtd">\n`;

function envelope(po: PurchaseOrder, inner: string, version: string): string {
  const x = xmlEscape;
  return `${head(version)}<cXML payloadID="${uid()}" timestamp="${isoTs(new Date())}">` +
    `<Header><From><Credential domain="${x(po.supplierQualifier || 'NetworkID')}"><Identity>${x(po.supplierId)}</Identity></Credential></From>` +
    `<To><Credential domain="${x(po.buyerQualifier || 'NetworkID')}"><Identity>${x(po.buyerId)}</Identity></Credential></To>` +
    `<Sender><Credential domain="${x(po.supplierQualifier || 'NetworkID')}"><Identity>${x(po.supplierId)}</Identity></Credential>` +
    `<UserAgent>Supplier Mock Server</UserAgent></Sender></Header><Request deploymentMode="production">${inner}</Request></cXML>`;
}

function money(value: number, currency: string): string {
  return `<Money currency="${xmlEscape(currency)}">${value.toFixed(2)}</Money>`;
}

export async function buildInvoice(po: PurchaseOrder, version: string, documentNumber?: number): Promise<string> {
  const x = xmlEscape;
  const control = documentNumber ?? await nextControl('invoice');
  const invoiceId = `INV-${po.poNumber}-${control}`;
  const total = po.lines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0);
  const items = po.lines.map((line) =>
    `<InvoiceDetailItem invoiceLineNumber="${line.lineNo}" quantity="${line.qty}">` +
    `<UnitOfMeasure>${x(line.uom || 'EA')}</UnitOfMeasure><UnitPrice>${money(line.unitPrice, po.currency)}</UnitPrice>` +
    `<InvoiceDetailItemReference lineNumber="${line.lineNo}"><ItemID><SupplierPartID>${x(line.sku)}</SupplierPartID></ItemID>` +
    `<Description xml:lang="en">${x(line.description || line.sku)}</Description></InvoiceDetailItemReference>` +
    `<SubtotalAmount>${money(line.qty * line.unitPrice, po.currency)}</SubtotalAmount></InvoiceDetailItem>`
  ).join('');
  const body =
    `<InvoiceDetailRequest><InvoiceDetailRequestHeader invoiceID="${x(invoiceId)}" invoiceDate="${isoTs(new Date())}" ` +
    `purpose="standard" operation="new" invoiceOrigin="supplier"><InvoiceDetailHeaderIndicator/>` +
    `<InvoiceDetailLineIndicator isAccountingInLine="yes"/></InvoiceDetailRequestHeader><InvoiceDetailOrder>` +
    `<InvoiceDetailOrderInfo><OrderReference orderID="${x(po.poNumber)}"><DocumentReference payloadID="${x(po.meta.payloadID || '')}"/>` +
    `</OrderReference></InvoiceDetailOrderInfo>` +
    `${items}<InvoiceDetailSummary><SubtotalAmount>${money(total, po.currency)}</SubtotalAmount>` +
    `<Tax><Money currency="${x(po.currency)}">0.00</Money><Description xml:lang="en">Tax</Description></Tax>` +
    `<GrossAmount>${money(total, po.currency)}</GrossAmount>` +
    `<NetAmount>${money(total, po.currency)}</NetAmount><DueAmount>${money(total, po.currency)}</DueAmount>` +
    `</InvoiceDetailSummary></InvoiceDetailOrder></InvoiceDetailRequest>`;
  return envelope(po, body, version);
}

export async function buildAsn(po: PurchaseOrder, version: string, documentNumber?: number): Promise<string> {
  const x = xmlEscape;
  const control = documentNumber ?? await nextControl('asn');
  const shipmentId = `ASN-${po.poNumber}-${control}`;
  const items = po.lines.map((line) =>
    `<ShipNoticeItem shipNoticeLineNumber="${line.lineNo}" quantity="${line.qty}">` +
    `<UnitOfMeasure>${x(line.uom || 'EA')}</UnitOfMeasure><ItemID><SupplierPartID>${x(line.sku)}</SupplierPartID></ItemID>` +
    `<Description xml:lang="en">${x(line.description || line.sku)}</Description>` +
    `<ShipNoticeItemReference lineNumber="${line.lineNo}"><ItemID><SupplierPartID>${x(line.sku)}</SupplierPartID></ItemID>` +
    `</ShipNoticeItemReference></ShipNoticeItem>`
  ).join('');
  const body =
    `<ShipNoticeRequest><ShipNoticeRequestHeader shipmentID="${x(shipmentId)}" noticeDate="${isoTs(new Date())}" ` +
    `operation="new"/>` +
    `<ShipNoticePortion><OrderReference orderID="${x(po.poNumber)}">` +
    `<DocumentReference payloadID="${x(po.meta.payloadID || '')}"/></OrderReference>${items}</ShipNoticePortion>` +
    `<ShipControl><CarrierIdentifier domain="companyName">Mock Carrier</CarrierIdentifier>` +
    `<ShipmentIdentifier>${x(shipmentId)}</ShipmentIdentifier></ShipControl></ShipNoticeRequest>`;
  return envelope(po, body, version);
}

export interface StoredPurchaseOrder {
  id: number;
  partner_id: number;
  status: string;
  model: string | PurchaseOrder;
  result: string | ScenarioResult;
}

export function confirmedOrder(order: PurchaseOrder, result: ScenarioResult): PurchaseOrder {
  const lines = order.lines.flatMap((line) => {
    const outcome = result.lines.find((candidate) => candidate.lineNo === line.lineNo);
    if (!outcome) throw new Error(`Missing confirmation for PO line ${line.lineNo}`);
    if (outcome.status === 'reject' || outcome.status === 'backorder' || outcome.qty <= 0) return [];
    return [{ ...line, qty: outcome.qty, unitPrice: outcome.price }];
  });
  if (!lines.length) throw new Error('Purchase order has no confirmed quantities to fulfill');
  return { ...order, lines };
}

export async function loadCxmlOrder(id: number): Promise<{ order: PurchaseOrder; partner: Partner } | null> {
  const [row] = await query<StoredPurchaseOrder[]>('SELECT id, partner_id, status, model, result FROM purchase_orders WHERE id = ?', [id]);
  if (!row) return null;
  if (!['accepted', 'changed'].includes(row.status)) throw new Error('Only accepted or changed purchase orders can be fulfilled');
  const [partner] = await query<Partner[]>('SELECT * FROM partners WHERE id = ?', [row.partner_id]);
  if (!partner) throw new Error('Purchase-order partner no longer exists');
  if (partner.format !== 'cxml') throw new Error('Invoices and ASNs are only supported for cXML partners');
  const order = typeof row.model === 'string' ? JSON.parse(row.model) as PurchaseOrder : row.model;
  const result = typeof row.result === 'string' ? JSON.parse(row.result) as ScenarioResult : row.result;
  return { order: confirmedOrder(order, result), partner };
}
