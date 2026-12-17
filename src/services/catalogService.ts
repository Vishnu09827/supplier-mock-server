import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { XMLParser } from 'fast-xml-parser';
import { query, type ResultSetHeader } from '../models/database';
import config from '../config';
import { xmlEscape, isoTs, uid } from '../util';

type XmlNode = any;

export interface CatalogItem {
  id: number;
  sku: string;
  supplier_part_id: string;
  buyer_part_id: string | null;
  description: string;
  unit_of_measure: string;
  unit_price: number | string;
  currency: string;
  is_active: boolean | number;
}

export interface SelectedCatalogItem {
  item: CatalogItem;
  quantity: number;
}

export interface CatalogPartner {
  id: number;
  buyer_id: string;
  buyer_qualifier: string;
  supplier_id: string;
  supplier_qualifier: string;
  shared_secret: string | null;
  is_active: boolean | number;
}

interface CatalogSession {
  partner_id: number;
  protocol: 'cxml' | 'oci';
  buyer_cookie: string | null;
  return_url: string;
}

export class CatalogRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'CatalogRequestError';
  }
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  removeNSPrefix: true,
  isArray: (name: string) => name === 'Credential'
});

const text = (value: XmlNode): string => {
  if (value == null) return '';
  if (Array.isArray(value)) return text(value[0]);
  return typeof value === 'object' ? String(value['#text'] ?? '') : String(value);
};

const credentials = (value: XmlNode): XmlNode[] => {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
};

function safeReturnUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CatalogRequestError('A valid return URL is required', 400);
  }
  const localhost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  if (url.toString().length > 2000 || url.username || url.password || url.hash ||
      (url.protocol !== 'https:' && !(config.nodeEnv !== 'production' && config.allowLocalHttpCallbacks && localhost && url.protocol === 'http:'))) {
    throw new CatalogRequestError('Return URL must use HTTPS (localhost HTTP is development-only)', 400);
  }
  return url.toString();
}

function publicUrl(path: string): string {
  const base = config.publicBaseUrl.replace(/\/+$/, '');
  return `${base}${path}`;
}

async function authenticatedPartner(buyerId: string, secret: string): Promise<CatalogPartner> {
  const [partner] = await query<CatalogPartner[]>(
    'SELECT TOP (1) id, buyer_id, buyer_qualifier, supplier_id, supplier_qualifier, shared_secret, is_active FROM partners WHERE format = ? AND buyer_id = ?',
    ['cxml', buyerId]
  );
  const savedSecret = partner?.shared_secret || '';
  const supplied = Buffer.from(secret);
  const expected = Buffer.from(savedSecret);
  if (!partner || !partner.is_active || !savedSecret ||
      supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new CatalogRequestError('Invalid partner credentials', 403);
  }
  return partner;
}

async function createSession(
  partner: CatalogPartner,
  protocol: CatalogSession['protocol'],
  buyerCookie: string | null,
  returnUrl: string
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  await query('DELETE FROM punchout_sessions WHERE expires_at < DATEADD(DAY, -1, SYSUTCDATETIME())');
  await query(
    `INSERT INTO punchout_sessions (token_hash, partner_id, protocol, buyer_cookie, return_url, expires_at)
     VALUES (?, ?, ?, ?, ?, DATEADD(MINUTE, 30, SYSUTCDATETIME()))`,
    [tokenHash, partner.id, protocol, buyerCookie, returnUrl]
  );
  return token;
}

async function getSession(token: string, protocol: CatalogSession['protocol']): Promise<CatalogSession> {
  if (!/^[A-Za-z0-9_-]{40,50}$/.test(token)) throw new CatalogRequestError('Catalog session is invalid or expired', 404);
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const [session] = await query<CatalogSession[]>(
    `SELECT partner_id, protocol, buyer_cookie, return_url FROM punchout_sessions
     WHERE token_hash = ? AND protocol = ? AND used_at IS NULL AND expires_at > SYSUTCDATETIME()`,
    [tokenHash, protocol]
  );
  if (!session) throw new CatalogRequestError('Catalog session is invalid or expired', 404);
  return session;
}

async function products(): Promise<CatalogItem[]> {
  return query<CatalogItem[]>(
    'SELECT TOP (500) id, sku, supplier_part_id, buyer_part_id, description, unit_of_measure, unit_price, currency, is_active FROM catalog_items WHERE is_active = 1 ORDER BY sku'
  );
}

function htmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char] || char);
}

export function renderCatalog(items: CatalogItem[], action: string, title: string): string {
  const rows = items.map((item) =>
    `<tr><td>${htmlEscape(item.sku)}</td><td>${htmlEscape(item.description)}</td>` +
    `<td>${Number(item.unit_price).toFixed(2)} ${htmlEscape(item.currency)}</td><td>${htmlEscape(item.unit_of_measure)}</td>` +
    `<td><input type="number" name="qty_${item.id}" min="0" max="9999" value="0" aria-label="Quantity for ${htmlEscape(item.sku)}"></td></tr>`
  ).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>` +
    `<h1>${title}</h1><form method="post" action="${htmlEscape(action)}"><table>` +
    '<thead><tr><th>SKU</th><th>Description</th><th>Price</th><th>Unit</th><th>Quantity</th></tr></thead>' +
    `<tbody>${rows}</tbody></table><button type="submit">Return selected items</button></form></html>`;
}

export async function beginCxmlPunchout(raw: string): Promise<string> {
  let doc: XmlNode;
  try {
    doc = xmlParser.parse(raw.replace(/<!DOCTYPE[^>]*>/i, ''));
  } catch {
    throw new CatalogRequestError('Invalid cXML PunchOutSetupRequest', 400);
  }
  const root = doc.cXML;
  const setup = root?.Request?.PunchOutSetupRequest;
  if (!root || !setup) throw new CatalogRequestError('Request does not contain PunchOutSetupRequest', 400);
  const operation = setup['@_operation'] || 'create';
  if (!['create', 'edit'].includes(String(operation))) throw new CatalogRequestError('Unsupported PunchOut operation', 400);
  const from = credentials(root.Header?.From?.Credential)[0];
  const sender = credentials(root.Header?.Sender?.Credential)[0];
  const buyerId = text(from?.Identity);
  const secret = text(sender?.SharedSecret);
  const browserPostUrl = text(setup.BrowserFormPost?.URL);
  const buyerCookie = text(setup.BuyerCookie);
  if (!buyerId || !secret || !browserPostUrl || !buyerCookie) {
    throw new CatalogRequestError('Buyer identity, shared secret, BuyerCookie, and BrowserFormPost URL are required', 400);
  }
  if (buyerCookie.length > 255) throw new CatalogRequestError('BuyerCookie must be at most 255 characters', 400);
  const partner = await authenticatedPartner(buyerId, secret);
  const returnUrl = safeReturnUrl(browserPostUrl);
  const token = await createSession(partner, 'cxml', buyerCookie, returnUrl);
  const url = `${publicUrl(`/punchout/catalog/${encodeURIComponent(token)}`)}`;
  const x = xmlEscape;
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<cXML payloadID="${uid()}" timestamp="${isoTs(new Date())}"><Response><Status code="200" text="OK"/>` +
    `<PunchOutSetupResponse><StartPage><URL>${x(url)}</URL></StartPage></PunchOutSetupResponse></Response></cXML>`;
}

export async function renderCxmlCatalog(token: string): Promise<string> {
  await getSession(token, 'cxml');
  return renderCatalog(await products(), `/punchout/cart/${encodeURIComponent(token)}`, 'Supplier catalog');
}

function selectedProducts(body: Record<string, unknown>, items: CatalogItem[]): Array<{ item: CatalogItem; quantity: number }> {
  const quantities = Object.entries(body)
    .map(([key, value]) => {
      const match = /^qty_(\d+)$/.exec(key);
      if (!match) return null;
      const quantity = Number(value);
      if (!Number.isInteger(quantity) || quantity < 0 || quantity > 9999) {
        throw new CatalogRequestError('Item quantities must be whole numbers from 0 to 9999', 400);
      }
      return { id: Number(match[1]), quantity };
    })
    .filter((entry): entry is { id: number; quantity: number } => entry !== null && entry.quantity > 0);
  if (!quantities.length || quantities.length > 100) throw new CatalogRequestError('Select between 1 and 100 catalog items', 400);
  if (new Set(quantities.map(({ id }) => id)).size !== quantities.length) {
    throw new CatalogRequestError('Each catalog item may only be selected once', 400);
  }
  const itemById = new Map(items.map((item) => [item.id, item]));
  return quantities.map(({ id, quantity }) => {
    const item = itemById.get(id);
    if (!item) throw new CatalogRequestError('A selected catalog item is unavailable', 400);
    return { item, quantity };
  });
}

async function consumeSession(token: string, protocol: CatalogSession['protocol']): Promise<CatalogSession> {
  const session = await getSession(token, protocol);
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const result = await query<ResultSetHeader>(
    `UPDATE punchout_sessions SET used_at = SYSUTCDATETIME()
     WHERE token_hash = ? AND used_at IS NULL AND expires_at > SYSUTCDATETIME()`,
    [tokenHash]
  );
  if (result.affectedRows !== 1) throw new CatalogRequestError('Catalog session has already been used', 409);
  return session;
}

export function renderFormPost(url: string, fields: Array<[string, string]>, title: string): string {
  const inputs = fields.map(([name, value]) =>
    `<input type="hidden" name="${htmlEscape(name)}" value="${htmlEscape(value)}">`
  ).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>` +
    `<h1>${title}</h1><form method="post" action="${htmlEscape(url)}">${inputs}` +
    '<button type="submit">Continue to purchasing system</button></form></html>';
}

export function buildPunchoutOrderMessage(
  partner: CatalogPartner,
  buyerCookie: string,
  selected: SelectedCatalogItem[]
): string {
  const items = selected.map(({ item, quantity }, index) =>
    `<ItemIn quantity="${quantity}" lineNumber="${index + 1}"><ItemID><SupplierPartID>${xmlEscape(item.supplier_part_id)}</SupplierPartID>` +
    `${item.buyer_part_id ? `<BuyerPartID>${xmlEscape(item.buyer_part_id)}</BuyerPartID>` : ''}</ItemID>` +
    `<ItemDetail><UnitPrice><Money currency="${xmlEscape(item.currency)}">${Number(item.unit_price).toFixed(2)}</Money></UnitPrice>` +
    `<Description xml:lang="en">${xmlEscape(item.description)}</Description><UnitOfMeasure>${xmlEscape(item.unit_of_measure)}</UnitOfMeasure>` +
    `<Classification domain="SupplierPartID">${xmlEscape(item.sku)}</Classification></ItemDetail></ItemIn>`
  ).join('');
  const total = selected.reduce((sum, { item, quantity }) => sum + Number(item.unit_price) * quantity, 0);
  const currency = selected[0].item.currency;
  return `<?xml version="1.0" encoding="UTF-8"?><cXML payloadID="${uid()}" timestamp="${isoTs(new Date())}">` +
    `<Header><From><Credential domain="${xmlEscape(partner.supplier_qualifier)}"><Identity>${xmlEscape(partner.supplier_id)}</Identity></Credential></From>` +
    `<To><Credential domain="${xmlEscape(partner.buyer_qualifier)}"><Identity>${xmlEscape(partner.buyer_id)}</Identity></Credential></To>` +
    `<Sender><Credential domain="${xmlEscape(partner.supplier_qualifier)}"><Identity>${xmlEscape(partner.supplier_id)}</Identity></Credential>` +
    `<UserAgent>Supplier Mock Server</UserAgent></Sender></Header><Message><PunchOutOrderMessage>` +
    `<BuyerCookie>${xmlEscape(buyerCookie)}</BuyerCookie><PunchOutOrderMessageHeader operationAllowed="edit">` +
    `<Total><Money currency="${xmlEscape(currency)}">${total.toFixed(2)}</Money></Total></PunchOutOrderMessageHeader>${items}` +
    `</PunchOutOrderMessage></Message></cXML>`;
}

export function buildOciFormFields(selected: SelectedCatalogItem[]): Array<[string, string]> {
  const fields: Array<[string, string]> = [];
  selected.forEach(({ item, quantity }, index) => {
    const row = index + 1;
    fields.push(
      [`NEW_ITEM-DESCRIPTION[${row}]`, item.description],
      [`NEW_ITEM-MATNR[${row}]`, item.supplier_part_id],
      [`NEW_ITEM-QUANTITY[${row}]`, String(quantity)],
      [`NEW_ITEM-UNIT[${row}]`, item.unit_of_measure],
      [`NEW_ITEM-PRICE[${row}]`, Number(item.unit_price).toFixed(2)],
      [`NEW_ITEM-CURRENCY[${row}]`, item.currency],
      [`NEW_ITEM-VENDORMAT[${row}]`, item.sku]
    );
    if (item.buyer_part_id) fields.push([`NEW_ITEM-EXT_PRODUCT_ID[${row}]`, item.buyer_part_id]);
  });
  fields.push(['~OkCode', 'ADDI'], ['~TARGET', '_top']);
  return fields;
}

export async function completeCxmlCart(token: string, body: Record<string, unknown>): Promise<string> {
  const session = await getSession(token, 'cxml');
  const selected = selectedProducts(body, await products());
  if (new Set(selected.map(({ item }) => item.currency)).size !== 1) {
    throw new CatalogRequestError('All selected cXML items must use the same currency', 400);
  }
  const partner = await query<CatalogPartner[]>(
    'SELECT id, buyer_id, buyer_qualifier, supplier_id, supplier_qualifier, shared_secret, is_active FROM partners WHERE id = ?',
    [session.partner_id]
  ).then((rows) => rows[0]);
  if (!partner) throw new CatalogRequestError('Catalog partner is no longer available', 403);
  const cxml = buildPunchoutOrderMessage(partner, session.buyer_cookie || '', selected);
  const consumed = await consumeSession(token, 'cxml');
  return renderFormPost(consumed.return_url, [['cXML-urlencoded', cxml]], 'Return PunchOut cart');
}

export async function beginOciLogin(body: Record<string, unknown>): Promise<{ token: string; catalogHtml: string }> {
  const buyerId = String(body.USERNAME || '');
  const password = String(body.PASSWORD || '');
  const hookUrl = String(body.HOOK_URL || '');
  if (!buyerId || !password || !hookUrl) throw new CatalogRequestError('USERNAME, PASSWORD, and HOOK_URL are required', 400);
  const partner = await authenticatedPartner(buyerId, password);
  const returnUrl = safeReturnUrl(hookUrl);
  const token = await createSession(partner, 'oci', null, returnUrl);
  return { token, catalogHtml: await renderOciCatalog(token) };
}

export async function renderOciCatalog(token: string): Promise<string> {
  await getSession(token, 'oci');
  return renderCatalog(await products(), `/oci/cart/${encodeURIComponent(token)}`, 'OCI supplier catalog');
}

export async function completeOciCart(token: string, body: Record<string, unknown>): Promise<string> {
  const session = await getSession(token, 'oci');
  const selected = selectedProducts(body, await products());
  const fields = buildOciFormFields(selected);
  const consumed = await consumeSession(token, 'oci');
  return renderFormPost(consumed.return_url, fields, 'Return OCI cart');
}
