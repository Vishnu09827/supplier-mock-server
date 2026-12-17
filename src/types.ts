import type { IncomingHttpHeaders } from 'http';

export type FormatName = 'cxml' | 'x12' | 'edifact';
export type ResponseMode = 'sync' | 'async';

export interface PoLine {
  lineNo: number;
  sku: string;
  description: string;
  qty: number;
  uom: string;
  unitPrice: number;
}

/** Format-specific values that must be echoed back in acknowledgments. */
export interface PoMeta {
  // cXML
  payloadID?: string | null;
  orderDateRaw?: string | null;
  // X12
  isaControl?: string;
  usage?: string;
  gsSender?: string;
  gsReceiver?: string;
  gsControl?: string;
  stControl?: string;
  // EDIFACT
  interchangeRef?: string;
  messageRef?: string;
  buyerNad?: string | null;
  supplierNad?: string | null;
}

/** Normalized purchase order shared by all three formats. */
export interface PurchaseOrder {
  format: FormatName;
  poNumber: string;
  orderDate: string; // YYYY-MM-DD
  currency: string;
  buyerId: string;
  buyerQualifier: string;
  supplierId: string;
  supplierQualifier: string;
  sharedSecret?: string | null;
  lines: PoLine[];
  meta: PoMeta;
}

export interface Partner {
  id: number;
  name: string;
  format: FormatName;
  buyer_id: string;
  buyer_qualifier: string;
  supplier_id: string;
  supplier_qualifier: string;
  shared_secret: string | null;
  callback_url: string | null;
  callback_auth: string | null;
  response_mode: ResponseMode;
  default_scenario: string;
  default_delay_ms: number;
  is_active: number | boolean;
  as2_id?: string | null;
  as2_url?: string | null;
  as2_certificate_path?: string | null;
}

export const SCENARIOS = [
  'accept',    // accept everything as ordered
  'reject',    // reject every line
  'partial',   // confirm half the quantity of each line
  'price',     // confirm full quantity at +10% price
  'backorder', // nothing shipped now, whole qty backordered +14 days
  'mixed',     // line1 accept, line2 reject, line3 partial, repeat
  'duplicate', // behaves as "reject" (also chosen automatically for an already-received PO number)
  'delay',     // accept, but the response is delayed (default 5s)
  'timeout',   // wait 35s, then HTTP 504 (nothing is processed)
  'error500',  // HTTP 500 immediately (nothing is processed)
  'malformed'  // accept, but the outgoing payload is truncated
] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

export type LineStatus = 'accept' | 'reject' | 'partial' | 'price' | 'backorder';
export type HeaderStatus = 'accept' | 'reject' | 'detail';

export interface LineResult {
  lineNo: number;
  status: LineStatus;
  origQty: number;
  qty: number;
  backQty: number;
  price: number;
  shipDate: string | null; // YYYY-MM-DD
}

export interface ScenarioResult {
  header: HeaderStatus;
  lines: LineResult[];
}

export interface ResolvedScenario {
  name: ScenarioName;
  delayMs: number;
  source: string;
}

export interface Controls {
  isa: number;
  gs: number;
  ref: number;
  st: string;
}

export interface HttpResult {
  status: number;
  contentType: string;
  body: string;
  delayMs?: number;
}

export interface FormatHandler {
  contentType: string;
  parse(raw: string): PurchaseOrder;
  /** Synchronous acknowledgment: cXML Response / X12 997 / EDIFACT CONTRL */
  buildAck(po: PurchaseOrder, partner: Partial<Partner>, ctrl: Controls): string;
  /** PO response: cXML ConfirmationRequest / X12 855 / EDIFACT ORDRSP */
  buildResponse(po: PurchaseOrder, partner: Partial<Partner>, result: ScenarioResult, ctrl: Controls): string;
  error(status: number, message: string): HttpResult;
}

export type Headers = IncomingHttpHeaders;
